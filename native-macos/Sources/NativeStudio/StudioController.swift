import AppKit
import WebKit
import StudioCore
import UniformTypeIdentifiers

@MainActor
final class StudioController: NSObject, WKNavigationDelegate, WKScriptMessageHandlerWithReply, NSWindowDelegate {
    let window: StudioWindow
    let content = FlippedStudioContent()
    let titleDrag = TitleDragArea()
    let host: HostWebView
    private(set) var appearance: StudioAppearance
    private var backdrop: NSView?
    private var appliedAppearance: StudioAppearance?
    private var appliedOpaque: Bool?
    let store: StudioStore
    let schemes: StudioSchemes
    let qa: NativeQA?
    let ioQueue = DispatchQueue(label:"studio.archive-operations", qos:.userInitiated)
    let journalQueue = DispatchQueue(label:"studio.recording-journal", qos:.userInitiated)
    var journal: DesktopJournal?
    private var recoveryNotice: String?
    private var publishedRecording: (id:String,count:Int)?
    private let mobileContextLock = NSLock()
    private var mobileContextSnapshot = LanContext(roomId: nil, room: nil, demos: [])
    var mobile: LanBridge?
    private var rebuildLoopActive = false
    var guest: GuestEngine?
    var archivedPreview: (window:NSWindow,guest:GuestEngine)?
    var state = StudioController.fresh()
    var events: [JSONObject] = []
    var captureDiagnostics: [Int:JSONObject] = [:]
    var desktopSteps: [JSONObject] = []
    var rooms: [JSONObject] = [], quick: [JSONObject] = [], used: [JSONObject] = []
    var roomID: String?, recordingID: String?
    var finalization: Task<Void,Error>?
    var bounds: CGRect?
    var fullOwned = false, failedArchive = false, actionBusy = false, batchBusy = false
    private var enteringFullscreen = false, restoreOnEnter = false
    private var posted = false
    private var closeRequests: [(Bool) -> Void] = []
    private var pendingDrop: (urls:[URL], when:Date)?
    var lastDirectory: URL?

    static func fresh() -> JSONObject {
        ["phase":"empty", "title":"", "sessionTitle":"", "rooms":[], "roomId":NSNull(), "defaultRoomId":NSNull(), "quickDemos":[],
         "suggestedTitle":"访谈-001", "entryId":"", "entries":[], "startedAt":NSNull(), "endedAt":NSNull(),
         "error":"", "previewReady":false, "demoFullscreen":false, "windowFullscreen":false]
    }

    init(store: StudioStore, resources: URL, qa: NativeQA?) throws {
        appearance = StudioAppearance.load(from: store.root)
        self.store = store; self.qa = qa
        schemes = StudioSchemes(store:store, resources:resources)
        let config = schemes.hostExportConfiguration()
        let bridge = try String(contentsOf:schemes.native.appendingPathComponent("host-bridge.js"), encoding:.utf8)
        config.userContentController.addUserScript(WKUserScript(source:bridge,injectionTime:.atDocumentStart,forMainFrameOnly:true))
        qa?.install(in:config.userContentController)
        host = HostWebView(frame:.zero,configuration:config)
        let style: NSWindow.StyleMask = qa == nil ? [.titled,.closable,.miniaturizable,.resizable,.fullSizeContentView] : [.borderless]
        window = StudioWindow(contentRect:NSRect(x:0,y:0,width:1440,height:940), styleMask:style,backing:.buffered,defer:false)
        super.init()
        host.configuration.userContentController.addScriptMessageHandler(self, contentWorld:.page, name:"studio")
        host.navigationDelegate = self
        window.delegate = self; window.offscreen = qa != nil; window.isReleasedWhenClosed = false
        if qa != nil { window.canHide = false; window.hidesOnDeactivate = false }
        window.title = "原型行为分析"; window.titleVisibility = .hidden; window.titlebarAppearsTransparent = true
        if qa == nil {
            window.toolbar = NSToolbar(identifier:"studio.unified")
            window.toolbarStyle = .unified
        }
        window.contentMinSize = NSSize(width:940,height:650)
        window.contentView = content
        host.frame = content.bounds; host.autoresizingMask = [.width,.height]
        content.addSubview(host)
        content.addSubview(titleDrag)
        applyAppearance()
        NSWorkspace.shared.notificationCenter.addObserver(self, selector: #selector(accessibilityChanged),
            name: NSWorkspace.accessibilityDisplayOptionsDidChangeNotification, object: nil)
        window.handleEscape = { [weak self] in
            guard let self, self.state["demoFullscreen"] as? Bool == true else { return false }
            self.leaveFullscreen(); return true
        }
        host.receiveDrop = { [weak self] urls in
            guard let self else { return }
            self.pendingDrop = (urls,Date())
            // File paths come only from the AppKit pasteboard. The shared UI still owns its
            // busy/library/recording rules and the entire import interaction.
            self.host.callAsyncJavaScript("""
              const dt = new DataTransfer();
              for (const name of names) dt.items.add(new File([],name));
              window.dispatchEvent(new DragEvent('drop',{bubbles:true,cancelable:true,dataTransfer:dt}));
              """, arguments:["names":urls.map(\.lastPathComponent)], in:nil, in:.page) { _ in }
        }
        roomID = try store.getDefaultRoom()
        try refreshRooms()
        if roomID != nil { actionBusy = true; state["loading"] = true }
        let mobileWeb = resources.appendingPathComponent("mobile-web", isDirectory: true)
        let recorderCore = schemes.native.appendingPathComponent("recorder-core.js")
        if FileManager.default.fileExists(atPath: mobileWeb.appendingPathComponent("index.html").path) &&
           FileManager.default.fileExists(atPath: recorderCore.path) {
            mobile = try LanBridge(
                root: store.root,
                store: store,
                webRoot: mobileWeb,
                recorderCoreURL: recorderCore,
                getContext: { [weak self] in
                    guard let self else { return LanContext(roomId: nil, room: nil, demos: []) }
                    return self.currentMobileContext()
                },
                onImported: { [weak self] group, added in
                    Task { @MainActor [weak self] in
                        guard let self else { return }
                        if group == nil { self.quick += added }
                        try? self.refreshRooms()
                        if group == self.roomID, self.phase == "empty", let first = added.first, !self.actionBusy {
                            try? await self.showDemo(first)
                        }
                        self.publish()
                    }
                },
                onCommitted: { [weak self] id in
                    Task { @MainActor [weak self] in
                        guard let self else { return }
                        self.deliver("library", [id])
                        self.scheduleRebuilds()
                    }
                },
                onChanged: { [weak self] in
                    Task { @MainActor [weak self] in
                        self?.deliver("mobile", NSNull())
                    }
                },
                onNaming: { [weak self] in
                    Task { @MainActor [weak self] in
                        guard let self else { return }
                        try? self.refreshRooms()
                        self.publish()
                    }
                }
            )
        }
        // Queue recovery ahead of library reads and rebuild jobs without blocking
        // the window on a large interrupted recording.
        ioQueue.async { [weak self,store] in
            try? store.recoverMobileImports()
            guard let recovered = try? store.recoverDesktopRecordings(), !recovered.isEmpty else { return }
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.recoveryNotice = "已找回 \(recovered.count) 场中断的访谈，共 \(recovered.values.reduce(0,+)) 步，可在会话库查看。"
                self.publish()
                self.deliver("library",Array(recovered.keys))
            }
        }
    }

    private func currentMobileContext() -> LanContext {
        mobileContextLock.lock()
        defer { mobileContextLock.unlock() }
        return mobileContextSnapshot
    }

    private func syncMobileContext() {
        let group = rooms.first { $0["id"] as? String == roomID }
        let roomInfo: JSONObject? = group.map { g in
            ["id": g["id"] ?? "", "name": g["name"] ?? "", "prefix": g["prefix"] ?? "", "nextNumber": g["nextNumber"] ?? 1]
        }
        let snapshot = LanContext(roomId: roomID, room: roomInfo, demos: refs, activeDemoAlias: activeDemoAlias)
        mobileContextLock.lock()
        mobileContextSnapshot = snapshot
        mobileContextLock.unlock()
    }

    func notifyMobileRoomUpdated() {
        syncMobileContext()
        mobile?.roomUpdated()
    }

    func scheduleRebuilds() {
        guard !rebuildLoopActive, !batchBusy, qa == nil else { return }
        rebuildLoopActive = true
        Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.rebuildLoopActive = false }
            while !self.batchBusy {
                let nextID = try? await self.dataWork { try $0.pendingRebuild() }
                guard let id = nextID else { break }
                self.batchBusy = true
                let status: String
                do {
                    let result = try await self.rebuildAutomatic([id])
                    if result?["waitingForDemo"] as? Bool == true { status = "waiting" }
                    else if (result?["failed"] as? Int ?? 0) > 0 { status = "failed" }
                    else { status = "done" }
                } catch {
                    status = "failed"
                }
                self.batchBusy = false
                _ = try? await self.dataWork { try $0.finishRebuild(id, status: status) }
                self.deliver("framesChanged", [:])
                self.deliver("library", [id])
                self.settleClose()
            }
        }
    }

    func shutdownMobile() {
        _ = mobile?.stop()
    }

    func setAppearance(_ next: StudioAppearance) throws {
        try next.save(to: store.root)
        appearance = next
        applyAppearance()
    }

    @objc private func accessibilityChanged() {
        applyAppearance()
        syncTransparencyPreference()
    }

    private func syncTransparencyPreference() {
        let reduce = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
        host.evaluateJavaScript("document.documentElement.dataset.reducedTransparency = '\(reduce)'")
    }

    private func glassCornerRadius() -> CGFloat {
        (qa != nil || window.styleMask.contains(.fullScreen)) ? 0 : 26
    }

    private func syncGlassCornerRadius() {
        if #available(macOS 26.0, *), let glass = backdrop as? NSGlassEffectView {
            glass.cornerRadius = glassCornerRadius()
        }
    }

    private func applyAppearance() {
        let paper = NSColor(srgbRed: 246/255, green: 245/255, blue: 240/255, alpha: 1)
        let opaque = appearance.theme == .paper || NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
        guard appliedOpaque != opaque || (!opaque && appliedAppearance != appearance) else {
            syncGlassCornerRadius()
            return
        }
        appliedOpaque = opaque
        appliedAppearance = appearance
        backdrop?.removeFromSuperview()
        backdrop = nil
        window.isOpaque = opaque
        window.backgroundColor = opaque ? paper : .clear
        host.setValue(opaque, forKey: "drawsBackground")
        host.underPageBackgroundColor = opaque ? paper : .clear
        guard !opaque else { return }

        let clear = appearance.intensity == .clear
        let view: NSView
        if #available(macOS 26.0, *), appearance.theme == .glass {
            let glass = NSGlassEffectView(frame: content.bounds)
            glass.style = clear ? .clear : .regular
            glass.tintColor = paper.withAlphaComponent(clear ? 0.22 : 0.34)
            glass.cornerRadius = glassCornerRadius()
            view = glass
        } else {
            let effect = NSVisualEffectView(frame: content.bounds)
            effect.blendingMode = .behindWindow
            effect.state = .active
            effect.material = clear ? .hudWindow : (appearance.theme == .glass ? .popover : .underWindowBackground)
            view = effect
        }
        view.appearance = NSAppearance(named: .aqua)
        view.autoresizingMask = [.width, .height]
        content.addSubview(view, positioned: .below, relativeTo: host)
        backdrop = view
    }

    func show() {
        if qa != nil {
            window.setFrameOrigin(NSPoint(x:-32000,y:-32000))
            // LaunchServices can start a background application hidden. Its sole QA window
            // is beyond all screens, refuses key/main status and still needs real paint ticks.
            NSApp.unhideWithoutActivation()
            window.orderFrontRegardless()
        } else {
            if let visible = window.screen?.visibleFrame {
                window.setContentSize(NSSize(width:min(1440,visible.width), height:min(940,visible.height)))
            }
            window.center(); window.makeKeyAndOrderFront(nil); NSApp.activate(ignoringOtherApps:true)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.targetFrame?.isMainFrame == true && action.request.url == StudioSchemes.host && !action.shouldPerformDownload ? .allow : .cancel)
    }
    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        syncTransparencyPreference()
        scheduleRebuilds()
        if state["loading"] as? Bool == true {
            Task { [weak self] in
                guard let self else { return }
                do { try await self.reconcileRoomMutation(previewChanged:true) }
                catch { self.state["error"] = error.localizedDescription }
                self.state.removeValue(forKey:"loading")
                self.actionBusy = false
                self.publish(); self.settleClose()
                self.qa?.run(in:self.host,guest:{ [weak self] in self?.guest?.webView })
            }
        } else {
            qa?.run(in:host,guest:{ [weak self] in self?.guest?.webView })
        }
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler reply: @escaping (Any?,String?) -> Void) {
        guard message.webView === host, message.frameInfo.isMainFrame, message.frameInfo.request.url == StudioSchemes.host,
              let body = message.body as? JSONObject, let method = body["method"] as? String,
              let args = body["args"] as? [Any] else { reply(nil,"无效的宿主请求。"); return }
        Task { @MainActor in
            do { let value = try await dispatch(method,args); reply(value ?? NSNull(),nil) }
            catch { reply(nil,error.localizedDescription) }
        }
    }

    func dataWork<T>(_ operation: @escaping (StudioStore) throws -> T) async throws -> T {
        let store = self.store
        return try await withCheckedThrowingContinuation { next in
            ioQueue.async { next.resume(with:Result { try operation(store) }) }
        }
    }

    var refs: [JSONObject] {
        guard let roomID else { return quick }
        return rooms.first { $0["id"] as? String == roomID }?["demos"] as? [JSONObject] ?? []
    }
    var phase: String { state["phase"] as? String ?? "empty" }
    var activeDemoAlias: String? {
        guard !["empty","review"].contains(phase), let id = state["entryId"] as? String else { return nil }
        return refs.first { $0["id"] as? String == id }?["alias"] as? String
    }
    var full: Bool { state["demoFullscreen"] as? Bool == true }
    var snapshot: JSONObject {
        var result = state
        result["events"] = events
        result["recoveryNotice"] = recoveryNotice
        return result
    }
    // Notifications include the previous tail because a late page description
    // may revise the most recent switch. Explicit getState reads never advance it.
    func notificationSnapshot() -> JSONObject {
        guard phase == "recording", let start = state["startedAt"] as? String else {
            publishedRecording = nil
            return snapshot
        }
        defer { publishedRecording = (start,events.count) }
        guard let prior = publishedRecording, prior.id == start, prior.count <= events.count else { return snapshot }
        let offset = max(0,prior.count-1)
        var result = state
        result["eventOffset"] = offset
        result["eventCount"] = events.count
        result["events"] = Array(events.dropFirst(offset))
        result["recoveryNotice"] = recoveryNotice
        return result
    }
    func refreshRooms() throws {
        rooms = try store.listRooms()
        state["rooms"] = rooms; state["roomId"] = roomID as Any? ?? NSNull()
        state["defaultRoomId"] = (try store.getDefaultRoom()) as Any? ?? NSNull()
        state["quickDemos"] = quick
        state["suggestedTitle"] = try store.suggestedTitle(roomID,activeDemoAlias:activeDemoAlias)
        state["entries"] = refs.map { ref in var entry = ref; entry["title"] = ref["alias"]; return entry }
        syncMobileContext()
    }

    func publish() {
        guard !posted else { return }
        posted = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }; self.posted = false; self.deliver("state",self.notificationSnapshot())
        }
    }
    func deliver(_ kind: String, _ value: Any) {
        host.callAsyncJavaScript("window.__studioDeliver(kind,value); return true;",
                                 arguments:["kind":kind,"value":value],in:nil,in:.page) { _ in }
    }

    func applyBounds() {
        guard let view = guest?.webView else { return }
        guard let bounds else { view.isHidden = true; return }
        if full {
            view.frame = content.bounds; view.isHidden = false
        } else if !["empty","review"].contains(phase) {
            let rect = bounds.intersection(content.bounds)
            guard !rect.isNull && !rect.isEmpty else { view.isHidden = true; return }
            view.frame = rect
            view.isHidden = false
        } else { view.isHidden = true }
    }
    func windowDidResize(_ notification: Notification) {
        guard (notification.object as? NSWindow) === window else { return }
        host.frame = content.bounds
        backdrop?.frame = content.bounds
        applyBounds()
    }
    func enterFullscreen() {
        guard let view = guest?.webView, !full else { return }
        state["demoFullscreen"] = true
        fullOwned = qa == nil && !window.styleMask.contains(.fullScreen)
        if fullOwned { enteringFullscreen = true; window.toggleFullScreen(nil) }
        applyBounds(); window.makeFirstResponder(view); publish()
    }
    func leaveFullscreen(restore: Bool = true) {
        guard full else { return }
        state["demoFullscreen"] = false
        if restore && fullOwned {
            if enteringFullscreen { restoreOnEnter = true }
            else if window.styleMask.contains(.fullScreen) { window.toggleFullScreen(nil) }
        }
        fullOwned = false; applyBounds(); window.makeFirstResponder(host); publish()
    }
    func windowWillEnterFullScreen(_ notification: Notification) {
        if qa == nil { window.toolbar = nil }
        titleDrag.isHidden = true
        if #available(macOS 26.0, *), let glass = backdrop as? NSGlassEffectView { glass.cornerRadius = 0 }
    }
    func windowDidEnterFullScreen(_ notification: Notification) {
        enteringFullscreen = false
        if qa == nil { window.toolbar = nil }
        state["windowFullscreen"] = true; titleDrag.isHidden = true
        host.frame = content.bounds; backdrop?.frame = content.bounds
        syncGlassCornerRadius()
        applyBounds(); publish()
        if restoreOnEnter { restoreOnEnter = false; window.toggleFullScreen(nil) }
    }
    func windowWillExitFullScreen(_ notification: Notification) {
        if qa == nil {
            window.toolbar = NSToolbar(identifier:"studio.unified")
            window.toolbarStyle = .unified
            if #available(macOS 26.0, *), let glass = backdrop as? NSGlassEffectView { glass.cornerRadius = 26 }
        }
    }
    func windowDidExitFullScreen(_ notification: Notification) {
        enteringFullscreen = false; restoreOnEnter = false
        if qa == nil && window.toolbar == nil {
            window.toolbar = NSToolbar(identifier:"studio.unified")
            window.toolbarStyle = .unified
        }
        state["windowFullscreen"] = false; titleDrag.isHidden = false
        host.frame = content.bounds; backdrop?.frame = content.bounds
        syncGlassCornerRadius()
        leaveFullscreen(restore:false); applyBounds(); publish()
    }

    func takeDrop(_ names: [String]) throws -> [URL] {
        // Some macOS versions send the drop directly to WKContentView. In that case
        // WebKit supplies the trusted File list and AppKit owns the matching URLs.
        let recent = pendingDrop.flatMap { Date().timeIntervalSince($0.when) < 2 ? $0.urls : nil }
        pendingDrop = nil
        let actual = recent ?? (NSPasteboard(name:.drag).readObjects(forClasses:[NSURL.self],
            options:[.urlReadingFileURLsOnly:true]) as? [URL] ?? [])
        guard !names.isEmpty, actual.map(\.lastPathComponent) == names else { throw AppFailure("未取得拖入的本地文件，请重新拖入。") }
        return actual
    }

    func pick(title: String, dirs: Bool, files: Bool, many: Bool = false, types: [String] = [], initial: URL? = nil) async -> [URL] {
        if let qa { return qa.takeDialogPath().map { [$0] } ?? [] }
        let panel = NSOpenPanel()
        panel.title = title; panel.canChooseDirectories = dirs; panel.canChooseFiles = files
        panel.allowsMultipleSelection = many; panel.canCreateDirectories = dirs; panel.directoryURL = initial
        if !types.isEmpty { panel.allowedContentTypes = types.compactMap { UTType(filenameExtension:$0) } }
        return await panel.beginSheetModal(for:window) == .OK ? panel.urls : []
    }
    func saveFile(_ name: String) async -> URL? {
        if let qa { return qa.takeDialogPath() }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = name
        if let type = UTType(filenameExtension:(name as NSString).pathExtension) { panel.allowedContentTypes = [type] }
        return await panel.beginSheetModal(for:window) == .OK ? panel.url : nil
    }
    func folder(_ title: String, initial: URL? = nil) async -> URL? {
        await pick(title:title,dirs:true,files:false,initial:initial).first
    }
    func confirm(_ text: String, accept: String) async -> Bool {
        if qa != nil { return false }
        let alert = NSAlert()
        alert.messageText = text; alert.addButton(withTitle:"留下"); alert.addButton(withTitle:accept)
        return await alert.beginSheetModal(for:window) == .alertSecondButtonReturn
    }
    var mayClose: Bool { !actionBusy && !batchBusy && finalization == nil && recordingID == nil && !failedArchive }
    func requestClose(_ done: @escaping (Bool) -> Void) {
        if mayClose { done(true); return }
        closeRequests.append(done)
        settleClose()
    }
    func settleClose() {
        guard !closeRequests.isEmpty, !actionBusy, !batchBusy, finalization == nil else { return }
        let pending = closeRequests; closeRequests = []
        actionBusy = true
        Task {
            var allowed = true
            if phase == "recording" {
                allowed = await confirm("正在录制，保存本次访谈并退出？",accept:"保存并退出")
                if allowed {
                    do { try await finishRecording() }
                    catch { state["error"] = error.localizedDescription; publish(); allowed = false }
                }
            } else if failedArchive {
                allowed = await confirm("当前录制尚未归档，确定退出？",accept:"退出")
                if allowed { failedArchive = false; recordingID = nil }
            }
            actionBusy = false; pending.forEach { $0(allowed) }; settleClose()
        }
    }
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        if sender !== window { return true }
        if mayClose { return true }
        requestClose { allowed in if allowed { sender.close() } }
        return false
    }
    func windowWillClose(_ notification: Notification) {
        guard let sender = notification.object as? NSWindow else { return }
        if sender === window {
            shutdownMobile()
            archivedPreview?.window.close()
        } else if let preview = archivedPreview, sender === preview.window {
            preview.guest.close()
            archivedPreview = nil
        }
    }
}
