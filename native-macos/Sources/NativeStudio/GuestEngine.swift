import AppKit
import Foundation
import ImageIO
import StudioCore
import UniformTypeIdentifiers
import WebKit

enum GuestFailure: LocalizedError {
    case message(String)
    var errorDescription: String? { if case let .message(message) = self { return message }; return nil }
}

@MainActor
final class GuestPageDriver: NSObject, WKNavigationDelegate, WKUIDelegate {
    let entry: URL
    private var initialNavigation: WKNavigation?
    private var continuation: CheckedContinuation<Void, Error>?
    private var watchdog: Task<Void, Never>?
    var onFinish: (() -> Void)?
    var onTerminate: (() -> Void)?

    init(entry: URL) { self.entry = entry }

    func load(in webView: WKWebView) async throws {
        guard continuation == nil else { throw GuestFailure.message("此页面正在打开。") }
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            self.continuation = continuation
            self.initialNavigation = webView.load(URLRequest(url: entry))
            self.watchdog = Task { [weak self, weak webView] in
                try? await Task.sleep(nanoseconds: 15_000_000_000)
                guard !Task.isCancelled, self?.continuation != nil else { return }
                webView?.stopLoading()
                self?.settle(.failure(GuestFailure.message("离线页面加载超时。")))
            }
        }
    }

    private func settle(_ result: Result<Void, Error>) {
        watchdog?.cancel()
        watchdog = nil
        initialNavigation = nil
        let pending = continuation
        continuation = nil
        pending?.resume(with: result)
    }

    func close() { settle(.failure(CancellationError())) }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if navigation === initialNavigation { settle(.success(())) }
        onFinish?()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        if navigation === initialNavigation { settle(.failure(error)) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        if navigation === initialNavigation { settle(.failure(error)) }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        settle(.failure(GuestFailure.message("离线页面进程已退出。")))
        onTerminate?()
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let frame = action.targetFrame, !action.shouldPerformDownload, let url = action.request.url else {
            decisionHandler(.cancel)
            return
        }
        let internalPage = url.scheme == entry.scheme && url.host == entry.host && url.user == nil && url.password == nil && url.port == nil
        let localFrame = !frame.isMainFrame && ["about", "data", "blob"].contains(url.scheme ?? "")
        decisionHandler(internalPage || localFrame ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(response.canShowMIMEType ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        completionHandler(nil)
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping (WKPermissionDecision) -> Void) { decisionHandler(.deny) }
}

// A borderless, nonactivating surface keeps WebKit's compositor available even
// when no user window is open. AppKit must not constrain it onto a display.
@MainActor
private final class GuestOffscreenWindow: NSWindow {
    // As in the offscreen QA window, keep WebKit's paint ticks available to the Demo.
    override var occlusionState: NSWindow.OcclusionState { .visible }
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

@MainActor
final class GuestOffscreenSurface {
    let window: NSWindow
    let webView: WKWebView

    init(_ webView: WKWebView, size: CGSize) {
        self.webView = webView
        self.window = GuestOffscreenWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless],
                                          backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.isExcludedFromWindowsMenu = true
        window.collectionBehavior = [.transient, .ignoresCycle]
        window.ignoresMouseEvents = true
        window.hasShadow = false
        window.contentView = webView
        resize(size)
        window.orderBack(nil)
    }

    func resize(_ size: CGSize) {
        let minX = NSScreen.screens.map { $0.frame.minX }.min() ?? 0
        window.setFrame(NSRect(x: minX - size.width - 4096, y: 0, width: size.width, height: size.height), display: false)
        webView.frame = NSRect(origin: .zero, size: size)
        webView.layoutSubtreeIfNeeded()
    }

    func close() {
        window.orderOut(nil)
        window.contentView = nil
        window.close()
    }
}

@MainActor
private final class GuestWebView: WKWebView {
    var importFiles: ((NSPasteboard) -> Bool)?

    private func isFileDrop(_ sender: NSDraggingInfo) -> Bool {
        importFiles != nil && sender.draggingPasteboard.canReadObject(forClasses: [NSURL.self], options: [.urlReadingFileURLsOnly: true])
    }

    override func draggingEntered(_ sender: NSDraggingInfo) -> NSDragOperation {
        isFileDrop(sender) ? .copy : super.draggingEntered(sender)
    }

    override func draggingUpdated(_ sender: NSDraggingInfo) -> NSDragOperation {
        isFileDrop(sender) ? .copy : super.draggingUpdated(sender)
    }

    override func prepareForDragOperation(_ sender: NSDraggingInfo) -> Bool {
        isFileDrop(sender) || super.prepareForDragOperation(sender)
    }

    override func performDragOperation(_ sender: NSDraggingInfo) -> Bool {
        if isFileDrop(sender), let importFiles { return importFiles(sender.draggingPasteboard) }
        return super.performDragOperation(sender)
    }
}

struct LiveFrameRequests {
    private struct Request {
        let index: Int
        var superseded = false
        var ownsPixels = false
    }
    private var pending: [UUID:Request] = [:]
    var isEmpty: Bool { pending.isEmpty }

    mutating func reserve(_ index: Int) -> (ticket: UUID?, superseded: [Int]) {
        guard pending.count < 4 else { return (nil,[]) }
        let superseded = invalidate()
        let ticket = UUID()
        pending[ticket] = Request(index:index)
        return (ticket,superseded)
    }

    mutating func invalidate() -> [Int] {
        let stale = pending.filter { !$0.value.ownsPixels && !$0.value.superseded }
        for ticket in stale.keys { pending[ticket]?.superseded = true }
        return stale.values.map(\.index)
    }

    func canRead(_ ticket: UUID) -> Bool { pending[ticket]?.superseded == false }
    func canWrite(_ ticket: UUID) -> Bool { pending[ticket]?.ownsPixels == true }

    mutating func ownPixels(_ ticket: UUID) -> Bool {
        guard canRead(ticket) else { return false }
        pending[ticket]?.ownsPixels = true
        return true
    }

    mutating func finish(_ ticket: UUID) { pending[ticket] = nil }

    mutating func expire() -> [Int] {
        let unfinished = pending.values.filter { !$0.superseded }.map(\.index)
        pending.removeAll()
        return unfinished
    }
}

@MainActor
final class GuestEngine: NSObject, WKScriptMessageHandler {
    private struct PreparedFrame {
        let id: Int
        let request = UUID()
        var image: CGImage?
    }

    static let recorderWorld = WKContentWorld.world(name: "NativeStudioRecorder")
    let webView: WKWebView
    let scripts: URL
    private let navigation: GuestPageDriver
    private var recording = false
    private var closed = false
    private var departure: [String: Any]?
    private var fullscreenEscapeAt: Double?
    private var frames = LiveFrameRequests()
    private var preparedFrame: PreparedFrame?
    private var preparingFrame = false
    private var flushToken: String?
    private var flushAck: CheckedContinuation<Void, Never>?
    var onDropFiles: ((NSPasteboard) -> Bool)? {
        didSet {
            guard let view = webView as? GuestWebView else { return }
            view.importFiles = onDropFiles
            if onDropFiles != nil && !view.registeredDraggedTypes.contains(.fileURL) {
                view.registerForDraggedTypes(view.registeredDraggedTypes + [.fileURL])
            }
        }
    }
    var onEvent: ((JSONObject,JSONObject?) -> Int?)?
    var onCaptureStatus: ((Int,FrameCaptureStatus) -> Void)?
    var onFrame: ((Int, Data) throws -> Void)?
    var onPage: (([String: Any]) -> Void)?
    var onEscape: (() -> Bool)?
    var onTerminated: (() -> Void)?
    var onCaptureError: ((Error) -> Void)?

    init(configuration: WKWebViewConfiguration, entryURL: URL, scripts: URL) throws {
        self.scripts = scripts
        navigation = GuestPageDriver(entry: entryURL)
        let recorder = try ["recorder-core.js","desktop-recorder.js","guest-recorder.js"].map {
            try String(contentsOf:scripts.appendingPathComponent($0),encoding:.utf8)
        }.joined(separator:"\n;\n")
        configuration.userContentController.addUserScript(WKUserScript(source: recorder, injectionTime: .atDocumentStart,
                                                                       forMainFrameOnly: true, in: Self.recorderWorld))
        // Resource rules do not observe ICE, and the Demo never needs peer or
        // device permission prompts. Apply before authored JS in every frame.
        let offline = try String(contentsOf: scripts.appendingPathComponent("guest-offline.js"), encoding: .utf8)
        configuration.userContentController.addUserScript(WKUserScript(source: offline, injectionTime: .atDocumentStart,
                                                                       forMainFrameOnly: false, in: .page))
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        if #available(macOS 14.0, *) { configuration.preferences.inactiveSchedulingPolicy = .none }
        configuration.mediaTypesRequiringUserActionForPlayback = .all
        webView = GuestWebView(frame: NSRect(x: 0, y: 0, width: 800, height: 600), configuration: configuration)
        webView.setValue(true, forKey: "drawsBackground")
        webView.underPageBackgroundColor = .white
        webView.allowsMagnification = true
        super.init()
        // The caller explicitly closes guests on switch, process termination and shutdown.
        configuration.userContentController.add(self, contentWorld: Self.recorderWorld, name: "guestRecorder")
        webView.navigationDelegate = navigation
        webView.uiDelegate = navigation
        navigation.onFinish = { [weak self] in self?.resumeDocument() }
        navigation.onTerminate = { [weak self] in
            self?.finishFlush()
            self?.onTerminated?()
        }
    }

    // Content rules also cover network-bearing subresources, embedded frames
    // and user-authored styles that never invoke a navigation delegate.
    private static var contentRuleTask: Task<WKContentRuleList, Error>?
    private static func offlineRules() async throws -> WKContentRuleList {
        if let existing = contentRuleTask { return try await existing.value }
        let task = Task<WKContentRuleList, Error> {
            let rules = ["^https?:", "^wss?:", "^ftp:", "^file:"].map { ["trigger": ["url-filter": $0], "action": ["type": "block"]] }
            let source = String(decoding: try JSONSerialization.data(withJSONObject: rules), as: UTF8.self)
            let cache = FileManager.default.temporaryDirectory.appendingPathComponent("native-studio-content-rules", isDirectory: true)
            try FileManager.default.createDirectory(at: cache, withIntermediateDirectories: true)
            guard let store = WKContentRuleListStore(url: cache) else { throw GuestFailure.message("无法打开离线资源规则目录。") }
            return try await withCheckedThrowingContinuation { done in
                store.compileContentRuleList(forIdentifier: "native-demo-offline-v1", encodedContentRuleList: source) { rules, error in
                    if let rules { done.resume(returning: rules) }
                    else { done.resume(throwing: error ?? GuestFailure.message("无法启用离线资源隔离。")) }
                }
            }
        }
        contentRuleTask = task
        do { return try await task.value }
        catch { contentRuleTask = nil; throw error }
    }

    func load() async throws {
        let rules = try await Self.offlineRules()
        webView.configuration.userContentController.add(rules)
        try await navigation.load(in: webView)
    }

    private func resumeDocument() {
        guard recording, !closed else { return }
        Task { [weak self] in
            guard let self, self.recording, !self.closed else { return }
            // A late navigation acknowledgement must never re-enable a stopped session.
            _ = try? await self.webView.studioCall("globalThis.setStudioRecording(true,true)", world: Self.recorderWorld, seconds: 2)
        }
    }

    func setRecording(_ enabled: Bool) async throws {
        guard !closed else { throw CancellationError() }
        recording = enabled
        if !enabled { departure = nil; preparedFrame = nil }
        do {
            _ = try await webView.studioCall("globalThis.setStudioRecording(enabled)", arguments: ["enabled": enabled],
                                             world: Self.recorderWorld, seconds: 2)
        } catch {
            recording = false
            departure = nil
            throw error
        }
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard !closed, message.webView === webView, message.frameInfo.isMainFrame,
              let origin = message.frameInfo.request.url, origin.scheme == navigation.entry.scheme, origin.host == navigation.entry.host,
              let payload = message.body as? [String: Any], let kind = payload["type"] as? String,
              let args = payload["args"] as? [Any] else { return }
        if kind == "ready" { resumeDocument(); return }
        if kind == "escape" {
            if onEscape?() == true { fullscreenEscapeAt = args.first as? Double }
            return
        }
        if kind == "drop-files" { _ = onDropFiles?(NSPasteboard(name: .drag)); return }
        if kind == "flushed", let token = args.first as? String, token == flushToken { finishFlush(); return }
        guard recording else { return }
        switch kind {
        case "event":
            guard let event = args.first as? [String: Any],
                  let type = event["type"] as? String,
                  ["activate", "scroll", "input", "drag", "zoom", "navigate", "keydown"].contains(type) else { return }
            if let at = fullscreenEscapeAt, type == "keydown", event["at"] as? Double == at {
                fullscreenEscapeAt = nil
                return
            }
            let trace = args.indices.contains(4) ? args[4] as? JSONObject : nil
            if let index = onEvent?(event,trace) {
                if args.count < 2 || args[1] as? Bool == true {
                    let frameID = args.indices.contains(5) && args[2] as? Bool == true ? args[5] as? Int : nil
                    capture(index:index,preparedID:frameID)
                } else {
                    let cause = args.indices.contains(3) ? args[3] as? String : nil
                    onCaptureStatus?(index,cause == "navigating" ? .navigating : .interrupted)
                }
            }
        case "prepare":
            if let id = args.first as? Int { prepareFrame(id) }
        case "activity":
            for index in frames.invalidate() { onCaptureStatus?(index,.superseded) }
        case "departed":
            preparedFrame = nil
            for index in frames.invalidate() { onCaptureStatus?(index,.navigating) }
            departure = args.first as? [String: Any]
        case "arrived":
            guard let page = args.first as? [String: Any] else { return }
            let prior = departure
            departure = nil
            if var event = prior, page["pageId"] as? String != event["pageId"] as? String || page["view"] as? String != event["view"] as? String {
                let view = page["view"] as? String ?? "演示页面"
                event.merge(["type": "navigate", "at": Date().timeIntervalSince1970 * 1000, "via": "unknown",
                             "target": "页面", "result": "进入" + view, "nextView": view]) { _, new in new }
                event["nextPageId"] = page["pageId"]
                event["nextPageSource"] = page["pageSource"]
                if let index = onEvent?(event,nil) { capture(index: index) }
            } else {
                onPage?(page)
            }
        default: break
        }
    }

    private func prepareFrame(_ id: Int) {
        guard !preparingFrame, !closed else { return }
        let frame = PreparedFrame(id:id)
        preparedFrame = frame
        preparingFrame = true
        Task { [weak self] in
            guard let self else { return }
            defer { self.preparingFrame = false }
            guard self.preparedFrame?.request == frame.request else { return }
            if let image = try? await self.snapshotImage(), self.preparedFrame?.request == frame.request {
                self.preparedFrame?.image = image
            }
        }
    }

    func capture(index: Int, preparedID: Int? = nil) {
        guard !closed else { return }
        let reservation = frames.reserve(index)
        guard let ticket = reservation.ticket else { onCaptureStatus?(index,.queueFull); return }
        for stale in reservation.superseded { onCaptureStatus?(stale,.superseded) }
        let preparedImage = preparedFrame?.id == preparedID ? preparedFrame?.image : nil
        preparedFrame = nil
        if preparedImage != nil { _ = frames.ownPixels(ticket) }
        Task { [weak self] in
            guard let self else { return }
            defer { self.frames.finish(ticket) }
            do {
                guard !self.closed else { return }
                let image: CGImage
                if let preparedImage { image = preparedImage }
                else {
                    guard self.frames.canRead(ticket) else { return }
                    image = try await self.snapshotImage()
                    guard !self.closed, self.frames.ownPixels(ticket) else { return }
                }
                // Immutable pixels remain tied to this step while encoding finishes.
                let data = try await self.encodePNG(image)
                guard !self.closed, self.frames.canWrite(ticket) else { return }
                try self.onFrame?(index,data)
                self.onCaptureStatus?(index,.captured)
            } catch {
                if !self.closed, self.frames.canRead(ticket) {
                    self.onCaptureStatus?(index,.emptyOrFailed)
                    self.onCaptureError?(error)
                }
            }
        }
    }

    func snapshotPNG() async throws -> Data {
        let image = try await snapshotImage()
        return try await encodePNG(image)
    }

    private func snapshotImage() async throws -> CGImage {
        let rect = webView.bounds
        guard rect.width >= 1, rect.height >= 1 else { throw GuestFailure.message("当前预览没有可截图的尺寸。") }
        let config = WKSnapshotConfiguration()
        config.rect = rect
        config.afterScreenUpdates = true
        let backing = webView.window?.backingScaleFactor ?? 1
        let scale = min(1, 1440 / (rect.width * backing), 1600 / (rect.height * backing))
        config.snapshotWidth = NSNumber(value: Double(rect.width * scale))
        let image: NSImage = try await boundedGuestCall(seconds: 6) { done in
            webView.takeSnapshot(with: config) { image, error in
                if let image { done(.success(image)) }
                else { done(.failure(error ?? GuestFailure.message("WebKit 未返回可保存的步骤画面。"))) }
            }
        }
        guard let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            throw GuestFailure.message("WebKit 未返回可保存的步骤画面。")
        }
        return cg
    }

    private func encodePNG(_ cg: CGImage) async throws -> Data {
        return try await Task.detached(priority: .userInitiated) {
            let buffer = NSMutableData()
            guard let destination = CGImageDestinationCreateWithData(buffer, UTType.png.identifier as CFString, 1, nil) else {
                throw GuestFailure.message("无法创建 PNG 编码器。")
            }
            CGImageDestinationAddImage(destination, cg, nil)
            guard CGImageDestinationFinalize(destination) else { throw GuestFailure.message("步骤画面编码失败。") }
            return buffer as Data
        }.value
    }

    private func finishFlush() {
        flushToken = nil
        let waiter = flushAck
        flushAck = nil
        waiter?.resume()
    }

    func flushAndDrain() async {
        if recording && !closed {
            let token = UUID().uuidString
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                finishFlush()
                flushAck = continuation
                flushToken = token
                webView.callAsyncJavaScript("globalThis.flushStudioRecorder(token)", arguments: ["token": token], in: nil,
                                            in: Self.recorderWorld) { [weak self] result in
                    if case .failure = result, self?.flushToken == token { self?.finishFlush() }
                }
                Task { [weak self] in
                    try? await Task.sleep(nanoseconds: 1_200_000_000)
                    if self?.flushToken == token { self?.finishFlush() }
                }
            }
            try? await setRecording(false)
        }
        let deadline = ContinuousClock.now + .seconds(8)
        while !frames.isEmpty && ContinuousClock.now < deadline {
            try? await Task.sleep(nanoseconds: 10_000_000)
        }
        for index in frames.expire() { onCaptureStatus?(index,.drainTimeout) }
    }

    func clickForQA(x: CGFloat, y: CGFloat) throws {
        guard let window = webView.window, let content = window.contentView else { throw GuestFailure.message("QA 预览尚未挂入窗口。") }
        let point = webView.convert(NSPoint(x: x, y: webView.isFlipped ? y : webView.bounds.height - y), to: nil)
        guard let target = content.hitTest(content.convert(point, from: nil)), target === webView || target.isDescendant(of: webView) else {
            throw GuestFailure.message("QA 点击坐标未命中 Demo。")
        }
        for type: NSEvent.EventType in [.leftMouseDown, .leftMouseUp] {
            guard let event = NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                                                 timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                                 context: nil, eventNumber: 0, clickCount: 1, pressure: 1) else {
                throw GuestFailure.message("无法创建 QA 鼠标事件。")
            }
            if type == .leftMouseDown { target.mouseDown(with: event) }
            else { target.mouseUp(with: event) }
        }
    }

    func close() {
        guard !closed else { return }
        closed = true
        recording = false
        preparedFrame = nil
        _ = frames.expire()
        finishFlush()
        navigation.close()
        webView.stopLoading()
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "guestRecorder", contentWorld: Self.recorderWorld)
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        webView.removeFromSuperview()
    }
}
