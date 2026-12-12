import AppKit
import ImageIO
import StudioCore
import UniformTypeIdentifiers
import XCTest
@testable import NativeStudio

final class LongshotTests: XCTestCase {
    private func fixturePNG() throws -> Data {
        let color = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
        let canvas = try XCTUnwrap(CGContext(data: nil, width: 1440, height: 2520, bitsPerComponent: 8,
            bytesPerRow: 1440 * 4, space: color, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue))
        canvas.setFillColor(red: 19.0 / 255, green: 167.0 / 255, blue: 226.0 / 255, alpha: 1)
        canvas.fill(CGRect(x: 0, y: 0, width: 1440, height: 2520))
        canvas.setFillColor(red: 1, green: 1, blue: 1, alpha: 1)
        for y in stride(from: 140, to: 2500, by: 160) {
            canvas.fill(CGRect(x: 80, y: y, width: 250, height: 5))
        }
        let output = NSMutableData()
        let dest = try XCTUnwrap(CGImageDestinationCreateWithData(output, UTType.png.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(dest, try XCTUnwrap(canvas.makeImage()), nil)
        XCTAssertTrue(CGImageDestinationFinalize(dest))
        return output as Data
    }

    private func checkPNG(_ file: URL, width: Int, height: Int, imagePoint: CGPoint? = nil) throws {
        let data = try Data(contentsOf: file, options: .mappedIfSafe)
        func ihdr(_ offset: Int) -> Int { data[offset..<(offset+4)].reduce(0) { ($0 << 8) | Int($1) } }
        XCTAssertEqual(ihdr(16), width)
        XCTAssertEqual(ihdr(20), height)
        let source = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
        let image = try XCTUnwrap(CGImageSourceCreateImageAtIndex(source, 0, nil))
        let color = try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB))
        func pixel(_ point: CGPoint) throws -> [UInt8] {
            let cropped = try XCTUnwrap(image.cropping(to: CGRect(origin: point, size: CGSize(width: 1, height: 1))))
            var bytes = [UInt8](repeating: 0, count: 4)
            try bytes.withUnsafeMutableBytes { storage in
                let context = try XCTUnwrap(CGContext(data: storage.baseAddress, width: 1, height: 1,
                    bitsPerComponent: 8, bytesPerRow: 4, space: color,
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
                context.draw(cropped, in: CGRect(x: 0, y: 0, width: 1, height: 1))
            }
            return bytes
        }
        XCTAssertEqual(try pixel(.zero), [247, 246, 241, 255], "页面含完整背景")
        if let imagePoint { XCTAssertEqual(try pixel(imagePoint), [19, 167, 226, 255], "卡片保留原始 PNG 像素") }
        print("\(file.lastPathComponent) \(width)×\(height)")
    }

    @MainActor
    func testWebKitExportsBothWidthsAndSplitsTallPages() async throws {
        _ = NSApplication.shared
        let files = FileManager.default
        let temp = files.temporaryDirectory.appendingPathComponent("native-longshot-" + UUID().uuidString)
        try files.createDirectory(at: temp, withIntermediateDirectories: false)
        defer { try? files.removeItem(at: temp) }
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        try files.copyItem(at: repo.appendingPathComponent("ui"), to: temp.appendingPathComponent("ui"))
        let store = try StudioStore(root: temp.appendingPathComponent("profile"))
        XCTAssertEqual(try store.panoramicWidth(), 1920)
        try store.setPanoramicWidth(3840)
        XCTAssertEqual(try StudioStore(root: store.root).panoramicWidth(), 3840)
        XCTAssertThrowsError(try store.setPanoramicWidth(1520))

        let demo = temp.appendingPathComponent("index.html")
        try Data("<title>长图验证</title>".utf8).write(to: demo)
        let ref = try XCTUnwrap(try store.importDemos([demo]).first)
        let start = "2026-12-07T01:00:00.000Z", original = try fixturePNG()
        func record(_ count: Int) throws -> String {
            let draft = try store.beginSession(roomId: nil, name: "\(count) 步竖屏", entry: ref, startedAt: start)
            let events: [JSONObject] = (0..<count).map { i in
                ["type": "activate", "via": "touch", "view": "页面 \(i / 4)", "target": "继续 \(i + 1)",
                 "at": 1_796_605_200_000 + 1000 * i, "viewportW": 400, "viewportH": 700]
            }
            for i in 0..<(count == 6 ? count : 1) { try store.writeFrame(draft.id, index: i, data: original) }
            try store.finishSession(draft.id, report: ["schemaVersion": 4, "demoId": "长图验证", "startedAt": start, "events": events])
            return draft.id
        }
        let short = try record(6), tall = try record(120)
        let schemes = StudioSchemes(store: store, resources: temp)
        let engine = LongshotEngine(store: store, schemes: schemes)
        var failures: [String] = []
        func progress(_ event: JSONObject) {
            if event["state"] as? String == "failed" { failures.append(event["detail"] as? String ?? "未知错误") }
        }
        func single(_ id: String, width: Int, height: Int, point: CGPoint, name: String) async throws -> URL {
            let file = temp.appendingPathComponent(name)
            let result = try await engine.export([id], width: width, pickFile: { _ in file }, pickFolder: {
                XCTFail("预期单页长图")
                return nil
            }, progress: progress)
            XCTAssertEqual(result?["exported"] as? Int, 1, failures.joined(separator: "\n"))
            XCTAssertEqual(result?["failed"] as? Int, 0)
            try checkPNG(file, width: width, height: height, imagePoint: point)
            return file
        }
        func scale(_ height: Int, _ width: Int) -> Int { Int((Double(height) * Double(width) / 1520).rounded()) }
        let hd = try await single(short, width: 1920, height: scale(1231, 1920), point: CGPoint(x: 202, y: 1144), name: "WebKit-1920.png")
        let uhd = try await single(short, width: 3840, height: scale(1231, 3840), point: CGPoint(x: 404, y: 2289), name: "WebKit-3840.png")
        let tallHD = try await single(tall, width: 1920, height: scale(16344, 1920), point: CGPoint(x: 232, y: 3534),
            name: "WebKit-120steps-1920.png")
        let directory = temp.appendingPathComponent("pages")
        try files.createDirectory(at: directory, withIntermediateDirectories: false)
        let result = try await engine.export([tall], width: 3840, pickFile: { _ in
            XCTFail("4K 长图需要按整行拆为两页")
            return nil
        }, pickFolder: { directory }, progress: progress)
        XCTAssertEqual(result?["exported"] as? Int, 1, failures.joined(separator: "\n"))
        XCTAssertEqual(result?["failed"] as? Int, 0)
        let folder = try XCTUnwrap(try files.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil).first)
        let pages = try files.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil).sorted { $0.path < $1.path }
        XCTAssertEqual(pages.count, 2)
        // The first page has 16 full five-card rows, and the continuation carries the other 8.
        try checkPNG(try XCTUnwrap(pages.first), width: 3840, height: scale(11760, 3840), imagePoint: CGPoint(x: 465, y: 7069))
        try checkPNG(try XCTUnwrap(pages.last), width: 3840, height: scale(4704, 3840))
        XCTAssertFalse(files.fileExists(atPath: store.root.appendingPathComponent(".native-thumbnails-v1").path))

        let saved = temp.appendingPathComponent("WebKit-preview-3840.png")
        let payload: JSONObject = ["archiveId": short, "width": 3840, "missing": 0,
            "pages": [try Data(contentsOf: uhd).base64EncodedString()]]
        let preview = try await engine.save(payload, pickFile: { _ in saved }, pickFolder: { nil })
        XCTAssertNotNil(preview)
        XCTAssertEqual(try Data(contentsOf: saved), try Data(contentsOf: uhd))
        try await checkNativeToolbar(store: store, resources: temp, repo: repo, id: short)

        if let output = ProcessInfo.processInfo.environment["STUDIO_LONGSHOT_ARTIFACTS"] {
            let target = URL(fileURLWithPath: output).appendingPathComponent("WebKit")
            try files.createDirectory(at: target, withIntermediateDirectories: true)
            for file in [hd, uhd, tallHD] { try files.copyItem(at: file, to: target.appendingPathComponent(file.lastPathComponent)) }
            try files.copyItem(at: folder, to: target.appendingPathComponent("WebKit-120steps-3840"))
        }
    }

    @MainActor
    private func checkNativeToolbar(store: StudioStore, resources: URL, repo: URL, id: String) async throws {
        try FileManager.default.createSymbolicLink(at: resources.appendingPathComponent("Native"),
            withDestinationURL: repo.appendingPathComponent("native-macos/Resources"))
        let studio = try StudioController(store: store, resources: resources, qa: nil)
        let driver = GuestPageDriver(entry: StudioSchemes.host)
        studio.host.navigationDelegate = driver
        defer {
            studio.host.stopLoading()
            studio.host.navigationDelegate = nil
            driver.close()
            studio.window.orderOut(nil)
        }
        try await driver.load(in: studio.host)
        let width = try await studio.host.studioCall("""
            const report = await window.studio.openSession(id);
            showArchivedReport(report, 'library');
            document.querySelector('#show-panoramic').click();
            await document.fonts.ready;
            return document.querySelector('.panoramic-width').value;
            """, arguments: ["id": id])
        XCTAssertEqual(width as? String, "3840")
        let snaps = try await studio.host.studioCall("""
            const result = [];
            for (const theme of ['paper', 'frosted', 'glass', 'paper']) {
              const radio = document.querySelector('#appearance-dialog [name=theme][value='+theme+']');
              radio.click();
              let saved = await window.studio.getAppearance();
              for (let attempt = 0; saved.theme !== theme && attempt < 20; attempt++) {
                await new Promise(resolve => setTimeout(resolve, 10));
                saved = await window.studio.getAppearance();
              }
              if (saved.theme !== theme || document.documentElement.dataset.theme !== theme) throw Error('外观未切换');
              result.push([...document.querySelectorAll('.panoramic-bar, .panoramic-width, .panoramic-tools button:not([hidden])')]
                .map(el => { const {x,y,width,height} = el.getBoundingClientRect(); return [x,y,width,height]; }));
            }
            const width = document.querySelector('.panoramic-width');
            width.value = '1920';
            width.dispatchEvent(new Event('change'));
            await window.studio.getState();
            return result;
            """)
        let rects = try XCTUnwrap(snaps as? [[[Double]]])
        let first = try XCTUnwrap(rects.first)
        XCTAssertTrue(first.allSatisfy { $0[2] > 0 && $0[3] > 0 })
        XCTAssertEqual(rects, Array(repeating: first, count: 4), "所有外观的全景工具栏几何一致")
        XCTAssertEqual(try store.panoramicWidth(), 1920)
        try await driver.load(in: studio.host)
        let reloaded = try await studio.host.studioCall("return document.querySelector('.panoramic-width').value;")
        XCTAssertEqual(reloaded as? String, "1920")
    }
}
