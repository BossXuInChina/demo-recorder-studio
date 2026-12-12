import XCTest
import Foundation
import CoreImage
@testable import StudioCore

private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

final class LanBridgeTests: XCTestCase {
    var temp: URL!
    var repo: URL!

    override func setUpWithError() throws {
        temp = FileManager.default.temporaryDirectory.appendingPathComponent("native-lan-tests-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: true)
        repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    }

    override func tearDownWithError() throws {
        if let temp { try? FileManager.default.removeItem(at: temp) }
    }

    private func httpRequest(_ urlString: String, method: String = "GET", headers: [String: String] = [:], body: Data? = nil) async throws -> (HTTPURLResponse, Data) {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        let session = URLSession(configuration: config, delegate: NoRedirectDelegate(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        var req = URLRequest(url: URL(string: urlString)!)
        req.httpMethod = method
        for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }
        req.httpBody = body
        let (data, response) = try await session.data(for: req)
        return (response as! HTTPURLResponse, data)
    }

    private func json(_ data: Data) throws -> JSONObject {
        try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? JSONObject)
    }

    func testQRSVGAndHTMLScriptInjection() throws {
        let url = "http://192.168.1.50:54321/pair?t=abc123XYZ"
        let svg = MobileQR.svg(for: url)
        XCTAssertTrue(svg.hasPrefix("<svg xmlns=\"http://www.w3.org/2000/svg\""))
        XCTAssertTrue(svg.hasSuffix("</svg>"))
        // Must be pure ASCII for browser btoa(state.qr)
        XCTAssertTrue(svg.unicodeScalars.allSatisfy { $0.value < 128 })

        // Parse the emitted SVG modules back into a bitmap and decode with Apple's CIDetectorTypeQRCode!
        let vbRegex = try NSRegularExpression(pattern: #"viewBox="0 0 (\d+) (\d+)""#)
        let vbMatch = try XCTUnwrap(vbRegex.firstMatch(in: svg, range: NSRange(svg.startIndex..., in: svg)))
        let size = Int(svg[Range(vbMatch.range(at: 1), in: svg)!])!
        XCTAssertGreaterThanOrEqual(size, 29)
        let modRegex = try NSRegularExpression(pattern: #"M(\d+) (\d+)h1v1h-1z"#)
        var modules = Set<Int>()
        for m in modRegex.matches(in: svg, range: NSRange(svg.startIndex..., in: svg)) {
            let x = Int(svg[Range(m.range(at: 1), in: svg)!])!
            let y = Int(svg[Range(m.range(at: 2), in: svg)!])!
            modules.insert(y * size + x)
        }
        XCTAssertGreaterThan(modules.count, 100)
        // Render 8x scaled bitmap (top-down CGContext) and decode with CIDetector
        let scale = 8
        let px = size * scale
        var pixels = [UInt8](repeating: 255, count: px * px)
        for y in 0..<size {
            for x in 0..<size where modules.contains(y * size + x) {
                for dy in 0..<scale {
                    for dx in 0..<scale {
                        pixels[(y * scale + dy) * px + (x * scale + dx)] = 0
                    }
                }
            }
        }
        let provider = try XCTUnwrap(CGDataProvider(data: Data(pixels) as CFData))
        let cg = try XCTUnwrap(CGImage(width: px, height: px, bitsPerComponent: 8, bitsPerPixel: 8, bytesPerRow: px,
                                       space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGBitmapInfo(rawValue: 0),
                                       provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent))
        let detector = try XCTUnwrap(CIDetector(ofType: CIDetectorTypeQRCode, context: nil, options: [CIDetectorAccuracy: CIDetectorAccuracyHigh]))
        let features = detector.features(in: CIImage(cgImage: cg)).compactMap { $0 as? CIQRCodeFeature }
        XCTAssertEqual(features.first?.messageString, url)

        let injected = LanBridge.injectRecorderScripts("<!doctype html><!-- <head> --><html data-x=\"a>b\"><head><title>Hi</title></head>", scripts: "<script>ok</script>")
        XCTAssertEqual(injected, "<!doctype html><!-- <head> --><html data-x=\"a>b\"><head><script>ok</script><title>Hi</title></head>")
    }

    func testBrowserPairingUploadMountSessionRestartAndSSE() async throws {
        let store = try StudioStore(root: temp)
        let room = try store.createRoom("测试室")
        let roomId = room["id"] as! String
        var committed: [String] = []
        let bridge = try LanBridge(
            root: temp,
            store: store,
            webRoot: repo.appendingPathComponent("mobile-web", isDirectory: true),
            recorderCoreURL: repo.appendingPathComponent("shared/recorder-core.js"),
            bind: "127.0.0.1",
            getInterfaces: { [NetworkAddress(name: "lo0", address: "127.0.0.1")] },
            getContext: {
                let current = (try? store.room(roomId)) ?? room
                return LanContext(roomId: roomId, room: current, demos: (current["demos"] as? [JSONObject]) ?? [])
            },
            onCommitted: { id in committed.append(id) }
        )
        defer { _ = bridge.stop() }

        let status = try bridge.start()
        XCTAssertEqual(status["running"] as? Bool, true)
        let pairUrl = try XCTUnwrap(status["pairUrl"] as? String)
        XCTAssertFalse(pairUrl.isEmpty)
        XCTAssertTrue((status["qr"] as? String ?? "").hasPrefix("<svg "))
        let parsedPair = try XCTUnwrap(URL(string: pairUrl))
        let origin = "http://\(parsedPair.host!):\(parsedPair.port!)"

        // Pair browser device
        let (pairRes, _) = try await httpRequest(pairUrl, headers: ["User-Agent": "iPhone"])
        XCTAssertEqual(pairRes.statusCode, 303)
        let setCookie = try XCTUnwrap(pairRes.value(forHTTPHeaderField: "Set-Cookie"))
        XCTAssertTrue(setCookie.contains("HttpOnly; SameSite=Strict"))
        let deviceCookie = String(setCookie.split(separator: ";").first!)

        // Single-use pairing token must fail second time
        let (reuseRes, _) = try await httpRequest(pairUrl)
        XCTAssertEqual(reuseRes.statusCode, 403)

        // Unauthenticated bootstrap fails with 401
        let (unauthRes, _) = try await httpRequest(origin + "/api/bootstrap")
        XCTAssertEqual(unauthRes.statusCode, 401)

        // Bootstrap succeeds with cookie
        let (bootRes, bootData) = try await httpRequest(origin + "/api/bootstrap", headers: ["Cookie": deviceCookie])
        XCTAssertEqual(bootRes.statusCode, 200)
        let boot = try json(bootData)
        let demoOrigin = try XCTUnwrap(boot["demoOrigin"] as? String)
        XCTAssertNotEqual(demoOrigin, origin)
        XCTAssertEqual(boot["platform"] as? String, "iPhone")
        XCTAssertEqual(boot["deviceCode"] as? String, "M1")

        // Cross-origin POST rejected with 403
        let (csrfRes, _) = try await httpRequest(origin + "/api/sessions/start", method: "POST", headers: [
            "Cookie": deviceCookie, "Origin": demoOrigin, "X-Studio-Request": "companion", "Content-Type": "application/json"
        ], body: Data("{}".utf8))
        XCTAssertEqual(csrfRes.statusCode, 403)

        // Path traversal upload rejected with 400
        let (badUpRes, _) = try await httpRequest(origin + "/api/demos/upload?name=..%2Fx.html", method: "POST", headers: [
            "Cookie": deviceCookie, "Origin": origin, "X-Studio-Request": "companion", "Content-Type": "application/octet-stream"
        ], body: Data("x".utf8))
        XCTAssertEqual(badUpRes.statusCode, 400)

        // Valid HTML upload
        let (upRes, upData) = try await httpRequest(origin + "/api/demos/upload?name=" + "原型.html".addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed)!, method: "POST", headers: [
            "Cookie": deviceCookie, "Origin": origin, "X-Studio-Request": "companion", "Content-Type": "application/octet-stream"
        ], body: Data("<head><title>手机原型</title></head><body><button>Hi</button></body>".utf8))
        XCTAssertEqual(upRes.statusCode, 200)
        let demo = try XCTUnwrap(((try json(upData))["demos"] as? [JSONObject])?.first)
        let demoId = try XCTUnwrap(demo["id"] as? String)

        // Start session
        let startedAt = Int64(Date().timeIntervalSince1970 * 1000)
        let startBody = try JSONSerialization.data(withJSONObject: [
            "demoId": demoId, "startedAt": startedAt,
            "device": ["dpr": 2, "orientation": "portrait", "safeArea": [0, 0, 0, 0]]
        ])
        let (startRes, startData) = try await httpRequest(origin + "/api/sessions/start", method: "POST", headers: [
            "Cookie": deviceCookie, "Origin": origin, "X-Studio-Request": "companion", "Content-Type": "application/json"
        ], body: startBody)
        XCTAssertEqual(startRes.statusCode, 200)
        let startJSON = try json(startData)
        let meta = try XCTUnwrap(startJSON["meta"] as? JSONObject)
        let sessionId = try XCTUnwrap(meta["sessionId"] as? String)
        let mountUrl = try XCTUnwrap(startJSON["demoMountUrl"] as? String)

        // Mount demo on separate Demo origin
        let (mountRes, mountData) = try await httpRequest(mountUrl, headers: ["Cookie": deviceCookie])
        XCTAssertEqual(mountRes.statusCode, 200)
        XCTAssertTrue(String(decoding: mountData, as: UTF8.self).contains("data-reset=\"true\""))
        let runCookie = String(try XCTUnwrap(mountRes.value(forHTTPHeaderField: "Set-Cookie")).split(separator: ";").first!)
        // Mount token is single-use
        let (remountRes, _) = try await httpRequest(mountUrl, headers: ["Cookie": deviceCookie])
        XCTAssertEqual(remountRes.statusCode, 403)

        // Fetch mounted HTML and verify recorder script injection
        let entryPath = try XCTUnwrap(try store.snapshotEntries(demo["versionId"] as! String).first?["path"] as? String)
        let (docRes, docData) = try await httpRequest(demoOrigin + "/" + entryPath.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed)!,
                                                      headers: ["Cookie": "\(deviceCookie); \(runCookie)"])
        XCTAssertEqual(docRes.statusCode, 200)
        XCTAssertTrue(String(decoding: docData, as: UTF8.self).contains("<head><script src=\"/__studio/recorder-core.js\"></script>"))

        // Out-of-order steps + server restart persistence + atomic finish + idempotent receipt
        func stepRow(_ seq: Int) -> JSONObject {
            ["seq": seq, "event": ["type": "activate", "at": startedAt + Int64(seq), "via": "touch", "target": "步骤 \(seq)", "demoKey": demoId], "step": ["dpr": 2]]
        }
        let base = origin + "/api/sessions/" + sessionId
        let postHeaders = ["Cookie": deviceCookie, "Origin": origin, "X-Studio-Request": "companion", "Content-Type": "application/json"]

        let (step2Res, step2Data) = try await httpRequest(base + "/steps", method: "POST", headers: postHeaders,
                                                          body: try JSONSerialization.data(withJSONObject: ["rows": [stepRow(2), stepRow(2)]]))
        XCTAssertEqual(step2Res.statusCode, 200)
        XCTAssertEqual((try json(step2Data))["ackSeq"] as? Int, 0)
        XCTAssertEqual((try json(step2Data))["count"] as? Int, 1)

        // Finish with missing step 1 rejected 409
        let (earlyFinish, _) = try await httpRequest(base + "/finish", method: "POST", headers: postHeaders,
                                                     body: try JSONSerialization.data(withJSONObject: ["rows": [stepRow(3)], "endedAt": startedAt + 5, "lastSeq": 3]))
        XCTAssertEqual(earlyFinish.statusCode, 409)

        // Stop & restart bridge — same port reused, draft preserved
        _ = bridge.stop()
        let restarted = try bridge.start()
        let restartedOrigin = "http://\(URL(string: restarted["pairUrl"] as! String)!.host!):\(URL(string: restarted["pairUrl"] as! String)!.port!)"
        XCTAssertEqual(restartedOrigin, origin)

        let (step12Res, step12Data) = try await httpRequest(base + "/steps", method: "POST", headers: postHeaders,
                                                            body: try JSONSerialization.data(withJSONObject: ["rows": [stepRow(1), stepRow(2)]]))
        XCTAssertEqual(step12Res.statusCode, 200)
        XCTAssertEqual((try json(step12Data))["ackSeq"] as? Int, 2)

        // Finish commits atomically and queues rebuild
        let finishBody = try JSONSerialization.data(withJSONObject: [
            "rows": [stepRow(3)], "lastSeq": 3, "endedAt": startedAt + 20, "interruptions": [[startedAt + 8, startedAt + 10]]
        ])
        let (finRes, finData) = try await httpRequest(base + "/finish", method: "POST", headers: postHeaders, body: finishBody)
        XCTAssertEqual(finRes.statusCode, 200)
        let receipt = try json(finData)
        XCTAssertEqual(receipt["committed"] as? Bool, true)
        XCTAssertEqual(receipt["count"] as? Int, 3)
        XCTAssertEqual(committed, [sessionId])
        XCTAssertEqual(try store.pendingRebuild(), sessionId)

        // Idempotent finish retry returns identical receipt
        let (retryRes, retryData) = try await httpRequest(base + "/finish", method: "POST", headers: postHeaders, body: finishBody)
        XCTAssertEqual(retryRes.statusCode, 200)
        XCTAssertEqual((try json(retryData))["count"] as? Int, 3)

        // Live SSE command delivery
        let eventsKey = try XCTUnwrap(boot["eventsKey"] as? String)
        let sseConfig = URLSessionConfiguration.ephemeral
        sseConfig.httpShouldSetCookies = false
        let sseSession = URLSession(configuration: sseConfig)
        defer { sseSession.invalidateAndCancel() }
        var sseReq = URLRequest(url: URL(string: origin + "/api/events?key=" + eventsKey)!)
        sseReq.setValue(deviceCookie, forHTTPHeaderField: "Cookie")
        let (bytes, sseResp) = try await sseSession.bytes(for: sseReq)
        XCTAssertEqual((sseResp as? HTTPURLResponse)?.statusCode, 200)
        var iter = bytes.lines.makeAsyncIterator()
        _ = try await iter.next() // retry: 1200
        _ = try await iter.next() // : connected
        // Send start command via SSE
        try bridge.command(["code": "M1", "type": "start", "demoId": demoId])
        var received = ""
        while let line = try await iter.next() {
            received += line
            if received.contains("\"type\":\"start\"") { break }
        }
        XCTAssertTrue(received.contains(demoId))
        sseSession.invalidateAndCancel()

        // Remove device revokes credentials
        try bridge.removeDevice("M1")
        let (revokedRes, _) = try await httpRequest(origin + "/api/bootstrap", headers: ["Cookie": deviceCookie])
        XCTAssertEqual(revokedRes.statusCode, 401)
    }

    func testHarmonyNativePairingSnapshotsRangeAndOfflineBatchCommit() async throws {
        let store = try StudioStore(root: temp)
        let room = try store.createRoom("鸿蒙室")
        let roomId = room["id"] as! String
        let sampleHTML = temp.appendingPathComponent("harmony-demo.html")
        let htmlBytes = Data("<head><title>鸿蒙原型</title></head><body><button id=\"go\">开始</button></body>".utf8)
        try htmlBytes.write(to: sampleHTML)
        let demo = try XCTUnwrap(try store.importDemos([sampleHTML], roomId: roomId).first)
        let versionId = demo["versionId"] as! String

        var committed: [String] = []
        let bridge = try LanBridge(
            root: temp,
            store: store,
            webRoot: repo.appendingPathComponent("mobile-web", isDirectory: true),
            recorderCoreURL: repo.appendingPathComponent("shared/recorder-core.js"),
            bind: "127.0.0.1",
            getInterfaces: { [NetworkAddress(name: "lo0", address: "127.0.0.1")] },
            getContext: {
                let current = (try? store.room(roomId)) ?? room
                return LanContext(roomId: roomId, room: current, demos: (current["demos"] as? [JSONObject]) ?? [])
            },
            onCommitted: { committed.append($0) }
        )
        defer { _ = bridge.stop() }
        let st = try bridge.start()
        let pairURL = URL(string: st["pairUrl"] as! String)!
        let token = URLComponents(url: pairURL, resolvingAgainstBaseURL: false)!.queryItems!.first(where: { $0.name == "t" })!.value!
        let origin = "http://\(pairURL.host!):\(pairURL.port!)"

        // Native pair
        let (pRes, pData) = try await httpRequest(origin + "/api/native/pair", method: "POST",
                                                  headers: ["Content-Type": "application/json"],
                                                  body: try JSONSerialization.data(withJSONObject: ["token": token]))
        XCTAssertEqual(pRes.statusCode, 200)
        let paired = try json(pData)
        XCTAssertEqual(paired["deviceCode"] as? String, "M1")
        let secret = try XCTUnwrap(paired["secret"] as? String)
        let auth = ["Authorization": "Bearer " + secret]

        // Manifest & Range download
        let (mRes, mData) = try await httpRequest(origin + "/api/native/snapshots/\(versionId)/manifest", headers: auth)
        XCTAssertEqual(mRes.statusCode, 200)
        let manifest = try json(mData)
        let firstFile = try XCTUnwrap((manifest["files"] as? [JSONObject])?.first)
        let filePath = firstFile["path"] as! String
        let fileRoute = origin + "/api/native/snapshots/\(versionId)/files/" + filePath.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed)!

        let (headRes, headBody) = try await httpRequest(fileRoute, method: "HEAD", headers: auth)
        XCTAssertEqual(headRes.statusCode, 200)
        XCTAssertEqual(headRes.value(forHTTPHeaderField: "Content-Length"), String(htmlBytes.count))
        XCTAssertTrue(headBody.isEmpty)

        let (rangeRes, rangeBody) = try await httpRequest(fileRoute, headers: auth.merging(["Range": "bytes=2-7"]) { _, n in n })
        XCTAssertEqual(rangeRes.statusCode, 206)
        XCTAssertEqual(rangeRes.value(forHTTPHeaderField: "Content-Range"), "bytes 2-7/\(htmlBytes.count)")
        XCTAssertEqual(rangeBody, htmlBytes.subdata(in: 2..<8))

        let (badRangeRes, _) = try await httpRequest(fileRoute, headers: auth.merging(["Range": "bytes=999-1000"]) { _, n in n })
        XCTAssertEqual(badRangeRes.statusCode, 416)

        // Offline 3-step batch upload & commit
        let rawBytes = Data("<head><title>离线包</title></head><main>ok</main>".utf8)
        let rawHash = sha(rawBytes)
        let rawDemoId = UUID().uuidString.lowercased()
        let sessionId = UUID().uuidString.lowercased()
        let report: JSONObject = [
            "schemaVersion": 4, "demoId": "offline.html", "sessionTitle": "离线访谈-001",
            "startedAt": "2026-12-02T00:00:00.000Z", "endedAt": "2026-12-02T00:00:10.000Z",
            "events": [["type": "activate", "at": 1764633601000, "via": "touch", "target": "确定", "view": "首页", "viewportW": 390, "viewportH": 844, "demoKey": rawDemoId]]
        ]
        let reportText = String(decoding: try StudioReport.transform("normalized", report), as: UTF8.self)
        let traceObj: JSONObject = [
            "version": 1, "sessionId": sessionId,
            "device": ["dpr": 2, "orientation": "portrait", "safeArea": [0, 0, 0, 0]],
            "steps": [["index": 0, "type": "activate", "dpr": 2]], "interruptions": []
        ]
        let traceText = String(decoding: try JSONSerialization.data(withJSONObject: traceObj, options: [.withoutEscapingSlashes]), as: UTF8.self)
        let rawRef: JSONObject = [
            "id": rawDemoId, "originalFileName": "offline.html", "rawFileSha256": rawHash,
            "selectedEntryId": "offline.html", "entryPath": "offline.html", "size": rawBytes.count
        ]
        let spec: JSONObject = [
            "id": sessionId, "title": "离线访谈-001", "count": 1,
            "digest": sha(Data(reportText.utf8)), "traceDigest": sha(Data(traceText.utf8)),
            "rawDemos": [rawRef]
        ]

        let (prepRes, prepData) = try await httpRequest(origin + "/api/native/batches/prepare", method: "POST",
                                                        headers: auth.merging(["Content-Type": "application/json"]) { _, n in n },
                                                        body: try JSONSerialization.data(withJSONObject: ["sessions": [spec]]))
        XCTAssertEqual(prepRes.statusCode, 200)
        let prep = try json(prepData)
        let batchId = try XCTUnwrap(prep["batchId"] as? String)
        XCTAssertEqual((prep["missingRaw"] as? [JSONObject])?.count, 1)

        let (putRes, _) = try await httpRequest(origin + "/api/native/batches/\(batchId)/raw/\(rawHash)", method: "PUT",
                                                headers: auth.merging(["Content-Type": "application/octet-stream"]) { _, n in n },
                                                body: rawBytes)
        XCTAssertEqual(putRes.statusCode, 200)

        let commitBody = try JSONSerialization.data(withJSONObject: [
            "title": "离线访谈-001", "digest": sha(Data(reportText.utf8)), "traceDigest": sha(Data(traceText.utf8)),
            "rawDemos": [rawRef], "report": reportText, "trace": traceText
        ])
        let (comRes, comData) = try await httpRequest(origin + "/api/native/batches/\(batchId)/sessions/\(sessionId)/commit", method: "POST",
                                                      headers: auth.merging(["Content-Type": "application/json"]) { _, n in n },
                                                      body: commitBody)
        XCTAssertEqual(comRes.statusCode, 200)
        XCTAssertEqual((try json(comData))["committed"] as? Bool, true)
        XCTAssertEqual(committed, [sessionId])
        let opened = try store.openSession(sessionId)
        XCTAssertEqual((opened["demos"] as? [JSONObject])?.count, 1)
    }
}
