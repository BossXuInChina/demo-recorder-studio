import AppKit
import WebKit
import StudioCore

@main
enum NativeStudioApp {
    @MainActor static func main() {
        let application = NSApplication.shared
        let qa = CommandLine.arguments.contains { $0 == "--qa-script" || $0.hasPrefix("--qa-script=") }
        application.setActivationPolicy(qa ? .prohibited : .regular)
        let delegate = StudioApplication()
        application.delegate = delegate
        // WebKit can start its content process while AppKit finishes launching.
        // Keep presentation and activation in the normal application delegate callback.
        delegate.prepare()
        withExtendedLifetime(delegate) { application.run() }
    }
}

@MainActor
private final class StudioApplication: NSObject, NSApplicationDelegate {
    private var studio: StudioController?

    func prepare() {
        let arguments = CommandLine.arguments
        do {
            let qa = try NativeQA(arguments: arguments)
            let root = try Self.dataDirectory(arguments)
            let store = try StudioStore(root:root)
            guard let resources = Bundle.main.resourceURL,
                  FileManager.default.fileExists(atPath:resources.appendingPathComponent("ui/index.html").path) else {
                throw AppFailure("请运行打包后的原型行为分析-Native.app。")
            }
            let controller = try StudioController(store:store, resources:resources, qa:qa)
            self.studio = controller
            controller.host.load(URLRequest(url:StudioSchemes.host))
        } catch {
            let message = error.localizedDescription
            FileHandle.standardError.write(Data(("原型行为分析："+message+"\n").utf8))
            if !arguments.contains(where:{ $0.hasPrefix("--qa-") }) {
                let alert = NSAlert(); alert.messageText = "无法启动原型行为分析"; alert.informativeText = message; alert.runModal()
            }
            exit(1)
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard let studio else { return }
        if studio.qa == nil { installMenu() }
        studio.show()
    }

    private static func dataDirectory(_ args: [String]) throws -> URL {
        if let flag = args.first(where:{ $0 == "--user-data-dir" || $0.hasPrefix("--user-data-dir=") }) {
            let path: String?
            if flag == "--user-data-dir", let index = args.firstIndex(of:flag), args.indices.contains(index+1) {
                path = args[index+1]
            } else { path = flag.components(separatedBy:"=").dropFirst().joined(separator:"=") }
            guard let path, !path.isEmpty, !path.hasPrefix("--") else { throw AppFailure("请提供有效的数据目录。") }
            return URL(fileURLWithPath:path, isDirectory:true).standardizedFileURL
        }
        let fm = FileManager.default
        let support = try fm.url(for:.applicationSupportDirectory, in:.userDomainMask, appropriateFor:nil, create:false)
        let current = support.appendingPathComponent("原型行为分析"), legacy = support.appendingPathComponent("Demo 录制台")
        func hasData(_ root: URL) -> Bool {
            ["作战室","访谈会话"].contains { fm.fileExists(atPath:root.appendingPathComponent($0).path) }
        }
        return !hasData(current) && hasData(legacy) ? legacy : current
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    func applicationWillTerminate(_ notification: Notification) {
        studio?.shutdownMobile()
    }
    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let studio else { return .terminateNow }
        if studio.mayClose { return .terminateNow }
        studio.requestClose { allowed in NSApp.reply(toApplicationShouldTerminate:allowed) }
        return .terminateLater
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if !hasVisibleWindows { studio?.window.makeKeyAndOrderFront(nil) }
        return true
    }

    private func installMenu() {
        let bar = NSMenu()
        func menu(_ title: String) -> NSMenu {
            let item = NSMenuItem()
            let menu = NSMenu(title:title); item.submenu = menu; bar.addItem(item)
            return menu
        }
        let app = menu("原型行为分析")
        app.addItem(withTitle:"关于原型行为分析", action:#selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent:"")
        app.addItem(.separator())
        app.addItem(withTitle:"隐藏原型行为分析", action:#selector(NSApplication.hide(_:)), keyEquivalent:"h")
        app.addItem(withTitle:"退出原型行为分析", action:#selector(NSApplication.terminate(_:)), keyEquivalent:"q")
        let edit = menu("编辑")
        for (title, action, key) in [("撤销","undo:","z"),("重做","redo:","Z"),("剪切","cut:","x"),("复制","copy:","c"),("粘贴","paste:","v"),("全选","selectAll:","a")] {
            edit.addItem(withTitle:title, action:Selector(action), keyEquivalent:key)
        }
        let window = menu("窗口")
        window.addItem(withTitle:"最小化", action:#selector(NSWindow.performMiniaturize(_:)), keyEquivalent:"m")
        window.addItem(withTitle:"关闭", action:#selector(NSWindow.performClose(_:)), keyEquivalent:"w")
        NSApp.windowsMenu = window
        NSApp.mainMenu = bar
    }
}
