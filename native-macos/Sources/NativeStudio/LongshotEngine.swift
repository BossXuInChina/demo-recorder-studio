import AppKit
import ImageIO
import StudioCore
import WebKit

private let panoramicLimit = 192 * 1024 * 1024
private let panoramicBatchLimit = 2 * panoramicLimit
private let panoramicBatchPages = 512
private let defaultPanoramicWidth = 1920
private let pngMagic = Data([137, 80, 78, 71, 13, 10, 26, 10])
private let pngIHDR = Data([0, 0, 0, 13, 73, 72, 68, 82])

func validatedPanoramicWidth(_ value: Any?) throws -> Int {
    guard let value else { return defaultPanoramicWidth }
    guard let width = value as? Int, width == defaultPanoramicWidth || width == 3840 else {
        throw GuestFailure.message("长图宽度必须为 1920 或 3840 像素。")
    }
    return width
}

private func photoSize(_ bytes: Data) -> [String: Int]? {
    guard let source = CGImageSourceCreateWithData(bytes as CFData, [kCGImageSourceShouldCache: false] as CFDictionary),
          let values = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
          let width = values[kCGImagePropertyPixelWidth] as? Int, let height = values[kCGImagePropertyPixelHeight] as? Int,
          width > 0, height > 0 else { return nil }
    return ["width": width, "height": height]
}

private func encodedPanoramicSize(_ base64: String) throws -> Int {
    let length = base64.utf8.count
    guard length >= 44, length % 4 == 0, length <= ((panoramicLimit + 2) / 3) * 4 else {
        throw GuestFailure.message("全景长图太大或 PNG 格式无效。")
    }
    let padding = base64.hasSuffix("==") ? 2 : base64.hasSuffix("=") ? 1 : 0
    let size = length / 4 * 3 - padding
    guard (33...panoramicLimit).contains(size) else { throw GuestFailure.message("全景长图太大或 PNG 格式无效。") }
    return size
}

private func decodePanoramic(_ base64: String, width: Int, height: Int? = nil) throws -> Data {
    let size = try encodedPanoramicSize(base64)
    let invalid = GuestFailure.message("全景长图太大或 PNG 格式无效。")
    guard let data = Data(base64Encoded: base64), data.count == size,
          data.starts(with: pngMagic), data[8..<16].elementsEqual(pngIHDR) else { throw invalid }
    let actualWidth = data[16..<20].reduce(0) { ($0 << 8) | Int($1) }
    let actualHeight = data[20..<24].reduce(0) { ($0 << 8) | Int($1) }
    guard actualWidth == width, (1...min(30_000, 115_000_000 / width)).contains(actualHeight),
          height == nil || height == actualHeight else { throw invalid }
    return data
}

private func suggestedPanoramicName(_ title: String) -> String {
    let name = title.replacingOccurrences(of: #"[\x00-\x1f<>:"/\\|?*]"#, with: "_", options: .regularExpression)
        .replacingOccurrences(of: #"^\.+"#, with: "", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
    return (name.isEmpty ? "访谈" : String(name.prefix(80))) + "-全景复盘.png"
}

private func panoramicDirectoryName(_ title: String, _ startedAt: String) -> String {
    let label = title.replacingOccurrences(of: #"[^\p{L}\p{N}_.-]+"#, with: "_", options: .regularExpression)
        .replacingOccurrences(of: #"^\.+"#, with: "", options: .regularExpression)
    let date = String(startedAt.prefix(19)).replacingOccurrences(of: #"[^0-9-]"#, with: "-", options: .regularExpression)
    return (label.isEmpty ? "访谈" : String(label.prefix(45))) + "-" + date + "-" + UUID().uuidString.prefix(8).lowercased()
}

private func panoramicCompletion(_ pages: Int, _ missing: Int) -> String {
    let saved = pages == 1 ? "已保存全景长图。" : "已保存 \(pages) 页长图。"
    return missing > 0 ? saved + "其中 \(missing) 步保留缺图说明。" : saved
}

@MainActor
private final class LongshotCanvas: NSObject, WKScriptMessageHandlerWithReply {
    private static let url = URL(string: "studioapp://app/export-canvas.html")!
    let webView: WKWebView
    let surface: GuestOffscreenSurface
    let navigation: GuestPageDriver
    private let frames: FramePipeline
    private var session: String?
    private var present = Set<Int>()
    private var plannedWidth = defaultPanoramicWidth
    private var plannedHeights: [Int] = []

    init(schemes: StudioSchemes) {
        let config = schemes.hostExportConfiguration()
        frames = schemes.frames
        self.webView = WKWebView(frame: .zero, configuration: config)
        self.surface = GuestOffscreenSurface(webView, size: CGSize(width: 64, height: 64))
        self.navigation = GuestPageDriver(entry: Self.url)
        super.init()
        config.userContentController.addScriptMessageHandler(self, contentWorld: .page, name: "nativeExportFrame")
        webView.navigationDelegate = navigation
        webView.uiDelegate = navigation
    }

    func open() async throws { try await navigation.load(in: webView) }

    func plan(id: String, saved: JSONObject, width: Int) async throws -> (title: String, pages: Int) {
        plannedWidth = try validatedPanoramicWidth(width)
        session = id
        let available = saved["frames"] as? [Int] ?? []
        present = Set(available)
        var report = saved["report"] as? JSONObject ?? [:]
        report["events"] = try StudioReport.eventsWithHints(saved)
        report["sessionTitle"] = saved["title"]
        for key in ["origin", "frames", "reconstructed", "replayIssues", "frameDiagnostics"] { report[key] = saved[key] }
        // Prefer an actual original header, including historical reports with no recorded viewport.
        let pipeline = frames
        let size = await Task.detached(priority: .userInitiated) { () -> [String: Int]? in
            for index in available {
                if let frame = try? pipeline.resource(id: id, index: index), let size = photoSize(frame.data) { return size }
            }
            return nil as [String: Int]?
        }.value
        let input: Any = size.map { $0 as Any } ?? NSNull()
        let payload = try await webView.studioCall("""
            globalThis.exportModel = PanoramicSheet.preparePanoramicSheet(report, size, {width});
            return {title: exportModel.title, heights: exportModel.slices.map(slice => slice.height)};
            """, arguments: ["report": report, "size": input, "width": plannedWidth])
        guard let plan = payload as? JSONObject, let heights = plan["heights"] as? [Int], !heights.isEmpty,
              let title = plan["title"] as? String else { throw GuestFailure.message("全景导出画布未能规划长图。") }
        plannedHeights = heights
        return (title, heights.count)
    }

    func render(_ page: Int) async throws -> (data: Data, missing: Int, reasons: [String]) {
        let width = plannedWidth, height = plannedHeights[page]
        let output = try await webView.studioCall("""
            const sheet = await PanoramicSheet.buildPanoramicPage(exportModel, page, async index => {
              const frame = await window.webkit.messageHandlers.nativeExportFrame.postMessage(index);
              return frame && PanoramicSheet.createPanoramicThumb(frame.src, frame.reconstructed).catch(() => null);
            });
            const absent = sheet.rows.filter(row => !row.image);
            const canvas = await PanoramicSheet.drawPanoramicSheet(sheet);
            try {
              const png = await PanoramicSheet.encodePanoramicPng(canvas);
              return {png, missing: absent.length, reasons: [...new Set(absent.map(row => row.missingReason))].slice(0, 2)};
            } finally { canvas.width = canvas.height = 1; }
            """, arguments: ["page": page], seconds: 120)
        guard let value = output as? JSONObject, let png = value["png"] as? String else { throw GuestFailure.message("WebKit 未生成全景 PNG。") }
        let data = try await Task.detached(priority: .userInitiated) { try decodePanoramic(png, width: width, height: height) }.value
        return (data, value["missing"] as? Int ?? 0, value["reasons"] as? [String] ?? [])
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.webView === webView, message.frameInfo.isMainFrame, message.frameInfo.request.url == Self.url,
              let id = session, let index = message.body as? Int, present.contains(index) else {
            replyHandler(nil, "无效的导出画面请求。")
            return
        }
        let pipeline = frames
        Task {
            let result: JSONObject? = await Task.detached(priority: .userInitiated) {
                guard let frame = try? pipeline.resource(id: id, index: index) else { return nil }
                return ["src": "data:image/png;base64," + frame.data.base64EncodedString(), "reconstructed": frame.reconstructed]
            }.value
            // null explicitly preserves missing/corrupt-frame explanations in the unchanged renderer.
            replyHandler(result.map { $0 as Any } ?? NSNull(), nil)
        }
    }

    func close() {
        session = nil
        navigation.close()
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "nativeExportFrame", contentWorld: .page)
        webView.stopLoading()
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        surface.close()
    }
}

@MainActor
final class LongshotEngine {
    private let store: StudioStore
    private let schemes: StudioSchemes

    init(store: StudioStore, schemes: StudioSchemes) { self.store = store; self.schemes = schemes }

    /// Render to a hidden sibling before replacing a file or publishing a whole multi-page folder.
    private func write(title: String, started: String, pages: Int, file: URL?, directory: URL?,
                       render: (Int) async throws -> Data) async throws {
        let unique = panoramicDirectoryName(title, started)
        if pages == 1 {
            guard let target = file ?? directory?.appendingPathComponent(unique + ".png") else {
                throw GuestFailure.message("请选择长图保存位置。")
            }
            let data = try await render(0)
            try await Task.detached(priority: .utility) { try data.write(to: target, options: .atomic) }.value
            return
        }
        guard let directory else { throw GuestFailure.message("请选择分页长图保存目录。") }
        let stage = directory.appendingPathComponent(".studio-longshots-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: stage, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: stage) }
        for page in 0..<pages {
            let target = stage.appendingPathComponent(String(format: "%02d-访谈长图.png", page + 1))
            let data = try await render(page)
            try await Task.detached(priority: .utility) { try data.write(to: target, options: .withoutOverwriting) }.value
        }
        try FileManager.default.moveItem(at: stage, to: directory.appendingPathComponent(unique, isDirectory: true))
    }

    private func completion(_ id: String, pages: Int, missing: Int) -> String {
        let detail = panoramicCompletion(pages, missing)
        do { try store.markLongshotExported(id, pages: pages, missing: missing); return detail }
        catch { return detail + "本次导出记录未能写入会话库。" }
    }

    func save(_ payload: JSONObject, pickFile: (String) async -> URL?,
              pickFolder: () async -> URL?) async throws -> JSONObject? {
        guard let id = payload["archiveId"] as? String, let pages = payload["pages"] as? [String],
              (1...panoramicBatchPages).contains(pages.count) else {
            throw GuestFailure.message("全景图页数据无效。")
        }
        let width = try validatedPanoramicWidth(payload["width"])
        var length = 0
        for encoded in pages {
            length += try encodedPanoramicSize(encoded)
            guard length <= panoramicBatchLimit else { throw GuestFailure.message("全景 PNG 批量数据超过 384 MiB。") }
        }
        let saved = try store.openSession(id), report = saved["report"] as? JSONObject ?? [:]
        guard let count = (report["events"] as? [JSONObject])?.count, let missing = payload["missing"] as? Int,
              (0...count).contains(missing) else { throw GuestFailure.message("缺图步数无效。") }
        let reportedTitle = (payload["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = reportedTitle.flatMap { $0.isEmpty ? nil : $0 } ?? saved["title"] as? String ?? "访谈"
        let file = pages.count == 1 ? await pickFile(suggestedPanoramicName(title)) : nil
        let directory = pages.count > 1 ? await pickFolder() : nil
        guard file != nil || directory != nil else { return nil }
        try await write(title: title, started: report["startedAt"] as? String ?? "", pages: pages.count, file: file, directory: directory) { index in
            try await Task.detached(priority: .userInitiated) { try decodePanoramic(pages[index], width: width) }.value
        }
        return ["detail": completion(id, pages: pages.count, missing: missing)]
    }

    func export(_ ids: [String], width: Int = defaultPanoramicWidth, pickFile: (String) async -> URL?, pickFolder: () async -> URL?,
                progress: (JSONObject) -> Void) async throws -> JSONObject? {
        _ = try validatedPanoramicWidth(width)
        let canvas = LongshotCanvas(schemes: schemes)
        defer { canvas.close() }
        try await canvas.open()
        var directory: URL?
        if ids.count > 1 {
            directory = await pickFolder()
            guard directory != nil else { return nil }
        }
        var exported = 0, failed = 0
        for id in ids {
            func notify(_ state: String, _ detail: String) { progress(["task": "longshot", "id": id, "state": state, "detail": detail]) }
            notify("running", "正在读取步骤和截图。")
            do {
                let saved = try store.openSession(id), report = saved["report"] as? JSONObject ?? [:]
                let plan = try await canvas.plan(id: id, saved: saved, width: width)
                var file: URL?
                if ids.count == 1 {
                    if plan.pages == 1 { file = await pickFile(suggestedPanoramicName(plan.title)) }
                    else { directory = await pickFolder() }
                    guard file != nil || directory != nil else { return nil }
                }
                var missing = 0, reasons: [String] = []
                try await write(title: plan.title, started: report["startedAt"] as? String ?? "", pages: plan.pages,
                                file: file, directory: directory) { page in
                    notify("running", "正在生成第 \(page + 1) / \(plan.pages) 页。")
                    let output = try await canvas.render(page)
                    missing += output.missing
                    for reason in output.reasons where reasons.count < 2 && !reasons.contains(reason) { reasons.append(reason) }
                    return output.data
                }
                exported += 1
                notify("done", completion(id, pages: plan.pages, missing: missing) + reasons.joined(separator: " "))
            } catch { failed += 1; notify("failed", error.localizedDescription) }
        }
        return ["exported": exported, "failed": failed]
    }
}
