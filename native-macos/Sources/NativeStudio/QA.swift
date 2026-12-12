import AppKit
import Foundation
import WebKit
import ScreenCaptureKit

/// Opt-in control for the packaged application's offscreen acceptance run. Everything it reads or
/// writes lives beside an explicitly supplied, disposable profile. The guest never gets this handler.
@MainActor
final class NativeQA: NSObject, WKScriptMessageHandlerWithReply {
    private let directory: URL
    private let script: URL
    private let output: URL
    private let waitForSampler: Bool
    private var nextDialog: URL?
    private weak var host: WKWebView?
    private var findGuest: (() -> WKWebView?)?
    private var started = false
    private var lastStep = "starting"

    private static func problem(_ text: String) -> NSError {
        NSError(domain: "StudioQA", code: 1, userInfo: [NSLocalizedDescriptionKey: text])
    }

    // Use POSIX paths for comparisons. Foundation can display the same URL as either /var
    // or /private/var depending on whether the last component already exists.
    private static func physical(_ input: URL) -> URL {
        let url = input.standardizedFileURL
        if let bytes = realpath(url.path, nil) {
            defer { free(bytes) }
            return URL(fileURLWithPath: String(cString: bytes))
        }
        let parent = url.deletingLastPathComponent()
        guard parent.path != url.path else { return url }
        return physical(parent).appendingPathComponent(url.lastPathComponent)
    }

    init?(arguments: [String]) throws {
        func value(_ key: String) -> String? {
            if let flag = arguments.first(where: { $0.hasPrefix(key + "=") }) {
                return String(flag.dropFirst(key.count + 1))
            }
            guard let index = arguments.firstIndex(of: key), arguments.indices.contains(index + 1) else { return nil }
            return arguments[index + 1]
        }
        guard arguments.contains(where: { $0 == "--qa-script" || $0.hasPrefix("--qa-script=") }) else { return nil }
        guard let file = value("--qa-script"), let result = value("--qa-output"), let profile = value("--user-data-dir") else {
            throw Self.problem("QA requires --qa-script, --qa-output, and --user-data-dir.")
        }
        func canonical(_ p: String) -> URL { Self.physical(URL(fileURLWithPath: p)) }
        let run = canonical(profile).deletingLastPathComponent()
        guard [FileManager.default.temporaryDirectory.path, "/private/tmp"].map(canonical).contains(where: { run.path.hasPrefix($0.path + "/") }),
              canonical(file).path.hasPrefix(run.path + "/"), canonical(result).path.hasPrefix(run.path + "/") else {
            throw Self.problem("QA requires an isolated temporary directory containing the profile, script, and result.")
        }
        self.directory = run
        self.script = canonical(file)
        self.output = canonical(result)
        self.waitForSampler = arguments.contains("--qa-wait-for-sampler")
        super.init()
    }

    func install(in controller: WKUserContentController) {
        controller.addScriptMessageHandler(self, contentWorld: .page, name: "nativeQA")
        let source = """
        window.__qaErrors=[];
        addEventListener('error', e => {
          const msg=e.message || ('Failed resource '+(e.target?.currentSrc || e.target?.src || e.target?.href || 'unknown'));
          window.__qaErrors.push(msg+(e.lineno?' @'+e.lineno+':'+e.colno:''));
        },true);
        addEventListener('unhandledrejection', e=>window.__qaErrors.push(String(e.reason?.stack || e.reason)));
        """
        controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    func takeDialogPath() -> URL? { defer { nextDialog = nil }; return nextDialog }

    func run(in webView: WKWebView, guest: @escaping () -> WKWebView?) {
        guard !started, webView.url?.scheme == "studioapp" else { return }
        started = true
        host = webView
        findGuest = guest
        Task { @MainActor in
            do {
                let body = try String(contentsOf: script, encoding: .utf8)
                let value = try await webView.callAsyncJavaScript(body, arguments: [:], in: nil, contentWorld: .page)
                let errors = try await webView.evaluateJavaScript("window.__qaErrors || []") as? [String] ?? []
                guard errors.isEmpty else { throw Self.problem(errors.joined(separator: "\n")) }
                if (value as? String) == "__qaReloadHost" {
                    started = false
                    webView.reload()
                    return
                }
                try await finish(["ok":true, "result":value ?? NSNull(), "errors":errors, "lastStep":lastStep], code: 0)
            } catch {
                let ns = error as NSError
                let errors = (try? await webView.evaluateJavaScript("window.__qaErrors || []")) as? [String] ?? []
                let detail = ns.userInfo["WKJavaScriptExceptionMessage"] ?? ns.userInfo["WKJavaScriptExceptionMessageErrorKey"]
                let info = [ns.localizedDescription, detail.map(String.init(describing:))].compactMap { $0 }.joined(separator: " · ")
                try? await finish(["ok":false, "error":info, "errors":errors, "lastStep":lastStep], code: 1)
                Darwin.exit(1)
            }
        }
    }

    private func finish(_ result: [String:Any], code: Int32) async throws {
        let data = try JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted,.sortedKeys])
        try data.write(to: output, options: .atomic)
        if waitForSampler && code == 0 {
            let ack = output.appendingPathExtension("ack")
            let deadline = ProcessInfo.processInfo.systemUptime + 15
            while !FileManager.default.fileExists(atPath: ack.path) && ProcessInfo.processInfo.systemUptime < deadline {
                try await Task.sleep(nanoseconds: 20_000_000)
            }
        }
        Darwin.exit(code)
    }

    private func relativeURL(_ value: Any?) throws -> URL {
        guard let relative = value as? String, !relative.isEmpty, !relative.hasPrefix("/"),
              !relative.split(separator: "/").contains("..") else { throw Self.problem("Expected a relative path in the temp run.") }
        let candidate = Self.physical(directory.appendingPathComponent(relative))
        guard candidate.path.hasPrefix(directory.path + "/") else { throw Self.problem("Invalid QA path.") }
        return candidate
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage, replyHandler reply: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.scheme == "studioapp", message.webView === host,
              let args = message.body as? [String:Any], let action = args["action"] as? String else { reply(nil,"Invalid QA request."); return }
        Task { @MainActor in
            do {
                switch action {
                case "dialog": nextDialog = try relativeURL(args["path"]); reply(true,nil)
                case "exists": reply(FileManager.default.fileExists(atPath: try relativeURL(args["path"]).path),nil)
                case "mark": lastStep = String((args["name"] as? String ?? "").prefix(200)); reply(true,nil)
                case "guestInfo":
                    guard let view = findGuest?() else { reply(NSNull(),nil); return }
                    let value = try await view.evaluateJavaScript("({url:location.href,ready:document.readyState,status:document.querySelector('#status')?.textContent || '',button:!!document.querySelector('#next'),background:getComputedStyle(document.body).backgroundColor,studio:typeof window.studio,qaBridge:!!window.webkit?.messageHandlers?.nativeQA})")
                    reply(value,nil)
                case "drop":
                    let file = try relativeURL(args["path"])
                    let board = NSPasteboard.withUniqueName()
                    defer { board.releaseGlobally() }
                    guard board.writeObjects([file as NSURL]), let host = host as? HostWebView else { throw Self.problem("Could not prepare QA pasteboard.") }
                    reply(host.receiveFiles(from: board),nil)
                case "resizeWindow":
                    guard let window = host?.window, let width = args["width"] as? Int,
                          let height = args["height"] as? Int, (940...3840).contains(width),
                          (650...2160).contains(height) else { throw Self.problem("Invalid QA window size.") }
                    window.setContentSize(NSSize(width: width, height: height))
                    reply(true,nil)
                case "windowInfo":
                    guard let host, let window = host.window else { reply(NSNull(),nil); return }
                    reply(["appHidden":NSApp.isHidden,"windowVisible":window.isVisible,"occlusion":window.occlusionState.rawValue,"screen":window.screen != nil,"hostHidden":host.isHiddenOrHasHiddenAncestor,"rect":NSStringFromRect(window.frame),"visibleRect":NSStringFromRect(host.visibleRect)],nil)
                case "click":
                    let view = args["scope"] as? String == "host" ? host : findGuest?()
                    guard let view else { throw Self.problem("No QA click target.") }
                    try await click(args["selector"] as? String ?? "", in:view); reply(true,nil)
                case "hostKey":
                    guard let host else { throw Self.problem("No host QA key target.") }
                    try sendKey(args["key"] as? String ?? "",in:host,down:nil); reply(true,nil)
                case "guestKey":
                    guard let guest = findGuest?() else { throw Self.problem("No guest QA key target.") }
                    try sendKey(args["key"] as? String ?? "",in:guest,down:args["down"] as? Bool); reply(true,nil)
                case "windowSnapshot":
                    guard #available(macOS 14.4, *), let window = host?.window else {
                        throw Self.problem("Window capture requires macOS 14.4 or later.")
                    }
                    try await snapshotWindow(window, output: relativeURL(args["path"]), background: relativeURL(args["background"]))
                    reply(true,nil)
                case "snapshot":
                    guard let host else { throw Self.problem("No host view attached.") }
                    let file = try relativeURL(args["path"])
                    let config = WKSnapshotConfiguration()
                    config.afterScreenUpdates = true
                    let image: NSImage = try await boundedGuestCall(seconds:6) { done in
                        host.takeSnapshot(with:config) { image,error in
                            if let image { done(.success(image)) }
                            else { done(.failure(error ?? Self.problem("WebKit did not return a snapshot."))) }
                        }
                    }
                    guard let cg = image.cgImage(forProposedRect:nil,context:nil,hints:nil),
                          let png = NSBitmapImageRep(cgImage:cg).representation(using:.png,properties:[:]) else {
                        throw Self.problem("Could not encode the host snapshot.")
                    }
                    try png.write(to:file,options:.atomic); reply(true,nil)
                case "escape":
                    guard let window = findGuest?()?.window,
                          let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53) else { throw Self.problem("No guest window for Escape.") }
                    // QA has no key window. Deliver the real key event to the same NSWindow
                    // sendEvent override AppKit uses for the foreground application.
                    window.sendEvent(event); reply(true,nil)
                default: reply(nil,"Unknown QA action.")
                }
            } catch { reply(nil,error.localizedDescription) }
        }
    }

    /// Capture only this app and an isolated reference window, so transparent pixels
    /// are composited against known colors without including the user's desktop.
    @available(macOS 14.4, *)
    private func snapshotWindow(_ window: NSWindow, output: URL, background: URL) async throws {
        guard let screen = NSScreen.main, let image = NSImage(contentsOf: background) else {
            throw Self.problem("Missing QA capture display or test background.")
        }
        let original = window.frame.origin
        let frame = NSRect(origin: screen.frame.origin, size: window.frame.size)
        let reference = NSWindow(contentRect: frame, styleMask: .borderless, backing: .buffered, defer: false)
        reference.level = NSWindow.Level(rawValue: window.level.rawValue - 1)
        reference.isReleasedWhenClosed = false
        let picture = NSImageView(frame: NSRect(origin: .zero, size: frame.size))
        picture.image = image
        picture.imageScaling = .scaleAxesIndependently
        reference.contentView = picture
        window.orderBack(nil)
        window.setFrameOrigin(frame.origin)
        reference.order(.below, relativeTo: window.windowNumber)
        defer { window.setFrameOrigin(original); reference.close() }
        try await Task.sleep(nanoseconds: 300_000_000)

        let available = try await SCShareableContent.currentProcess
        let ids = [CGWindowID(window.windowNumber), CGWindowID(reference.windowNumber)]
        let layers = available.windows.filter { ids.contains($0.windowID) }
        let screenID = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber
        guard layers.count == 2, let display = available.displays.first(where: { $0.displayID == screenID?.uint32Value }),
              let own = layers.first(where: { $0.windowID == ids[0] }) else {
            throw Self.problem("QA windows unavailable for capture.")
        }
        let filter = SCContentFilter(display: display, including: layers)
        let config = SCStreamConfiguration()
        config.sourceRect = own.frame.offsetBy(dx: -display.frame.minX, dy: -display.frame.minY)
        config.width = Int(frame.width * screen.backingScaleFactor)
        config.height = Int(frame.height * screen.backingScaleFactor)
        config.ignoreShadowsDisplay = true
        config.showsCursor = false
        let captured = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
        guard let png = NSBitmapImageRep(cgImage: captured).representation(using: .png, properties: [:]) else {
            throw Self.problem("Could not encode the window image.")
        }
        try png.write(to: output, options: .atomic)
    }

    private func sendKey(_ key: String, in view: WKWebView, down: Bool?) throws {
        let keys: [String:(UInt16,String)] = ["Tab":(48,"\t"),"Escape":(53,"\u{1b}"),"Enter":(36,"\r"),
            "ArrowRight":(124,"\u{f703}"),"W":(13,"w"),"Shift":(56,""),"V":(9,"v"),"Space":(49," ")]
        guard let window = view.window as? StudioWindow, let (code,characters) = keys[key] else {
            throw Self.problem("Invalid QA key.")
        }
        if let responder = window.firstResponder as? NSView, responder === view || responder.isDescendant(of:view) {
            // Preserve the focused WebKit control when repeating input in this view.
        } else { window.makeFirstResponder(view) }
        if !window.qaKeyFocus {
            // Enable WebKit's focus selectors in QA without making the offscreen app active.
            window.qaKeyFocus = true
            NotificationCenter.default.post(name:NSWindow.didBecomeKeyNotification,object:window)
        }
        let presses = down.map { [$0] } ?? [true,false]
        for pressed in presses {
            let type: NSEvent.EventType = key == "Shift" ? .flagsChanged : pressed ? .keyDown : .keyUp
            let modifiers: NSEvent.ModifierFlags = key == "Shift" && pressed ? [.shift] : []
            guard let event = NSEvent.keyEvent(with:type,location:.zero,modifierFlags:modifiers,timestamp:ProcessInfo.processInfo.systemUptime,
                                               windowNumber:window.windowNumber,context:nil,characters:characters,
                                               charactersIgnoringModifiers:characters,isARepeat:false,keyCode:code) else {
                throw Self.problem("Could not generate QA keyboard input.")
            }
            window.sendEvent(event)
        }
    }

    private func click(_ selector: String, in view: WKWebView) async throws {
        guard let window = view.window else { throw Self.problem("No QA view attached.") }
        let script = """
        const el=document.querySelector(selector); if (!el) return null;
        const r=el.getBoundingClientRect(); return [r.x+r.width/2,r.y+r.height/2];
        """
        guard let xy = try await view.callAsyncJavaScript(script, arguments: ["selector":selector], in: nil, contentWorld: .page) as? [NSNumber], xy.count == 2 else { throw Self.problem("QA control missing.") }
        let point = NSPoint(x:xy[0].doubleValue,y:view.isFlipped ? xy[1].doubleValue : view.bounds.height - xy[1].doubleValue)
        let windowPoint = view.convert(point,to:nil)
        guard let content = window.contentView, let target = content.hitTest(content.superview?.convert(windowPoint,from:nil) ?? windowPoint), target === view || target.isDescendant(of:view) else { throw Self.problem("QA control did not pass AppKit hit testing at \(windowPoint), view \(view.frame).") }
        window.makeFirstResponder(target)
        for (i,type) in [NSEvent.EventType.leftMouseDown,.leftMouseUp].enumerated() {
            guard let event = NSEvent.mouseEvent(with:type,location:windowPoint,modifierFlags:[],timestamp:ProcessInfo.processInfo.systemUptime,windowNumber:window.windowNumber,context:nil,eventNumber:i+1,clickCount:1,pressure:i==0 ? 1 : 0) else { throw Self.problem("Could not generate AppKit input.") }
            if i == 0 { target.mouseDown(with:event) } else { target.mouseUp(with:event) }
        }
    }
}
