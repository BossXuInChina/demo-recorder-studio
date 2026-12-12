import AppKit
import StudioCore
import XCTest
@testable import NativeStudio

final class ReplayTests: XCTestCase {
    private func resources(in temp: URL) throws -> URL {
        let files = FileManager.default
        let package = URL(fileURLWithPath:#filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let scripts = temp.appendingPathComponent("Scripts")
        try files.copyItem(at:package.appendingPathComponent("Resources"),to:scripts)
        let shared = package.deletingLastPathComponent().appendingPathComponent("shared")
        for name in ["recorder-core.js","desktop-recorder.js","desktop-replay.js"] {
            try files.copyItem(at:shared.appendingPathComponent(name),to:scripts.appendingPathComponent(name))
        }
        return scripts
    }

    private func assertBackground(_ png: Data, _ rgb: [Int], file: StaticString = #filePath, line: UInt = #line) throws {
        let image = try XCTUnwrap(NSBitmapImageRep(data:png),file:file,line:line)
        var samples = [Int](repeating:0,count:image.samplesPerPixel)
        image.getPixel(&samples,atX:image.pixelsWide-12,y:image.pixelsHigh-12)
        for (actual, expected) in zip(samples,rgb) {
            XCTAssertEqual(actual,expected,accuracy:5,file:file,line:line)
        }
    }

    @MainActor
    func testRapidDesktopClicksKeepLivePixelsAndReplayTheWholeBurst() async throws {
        _ = NSApplication.shared
        let files = FileManager.default
        let temp = files.temporaryDirectory.appendingPathComponent("native-burst-replay-"+UUID().uuidString)
        try files.createDirectory(at:temp,withIntermediateDirectories:false)
        defer { try? files.removeItem(at:temp) }
        let scripts = try resources(in:temp)
        let demo = temp.appendingPathComponent("index.html")
        try Data("""
            <!doctype html><meta charset="utf-8"><title>快速点击</title>
            <style>html{background:#252525}button{position:absolute;left:20px;top:20px;width:66px;height:32px}
            #save{left:110px}</style>
            <main data-recorder-view="快速点击">
              <button id="add" aria-pressed="false">Add</button><button id="save">Save</button>
            </main>
            <script>
              const colors = ['#2050b0','#602010','#b06020','#208050','#8820a0'];
              const paint = color => {document.documentElement.style.background = color;};
              let hits = 0;
              document.querySelector('#add').onclick = event => {
                event.target.setAttribute('aria-pressed',String(++hits % 2 === 1));
                paint(colors[hits-1]);
              };
              document.querySelector('#save').onclick = () => paint('#209090');
            </script>
            """.utf8).write(to:demo)
        let store = try StudioStore(root:temp.appendingPathComponent("profile"))
        let ref = try XCTUnwrap(try store.importDemos([demo]).first)
        let version = try XCTUnwrap(ref["versionId"] as? String)
        let schemes = StudioSchemes(store:store,resources:temp)
        let (configuration,url) = try schemes.demoConfiguration(version:version,path:"index.html")
        let guest = try GuestEngine(configuration:configuration,entryURL:url,scripts:scripts)
        let surface = GuestOffscreenSurface(guest.webView,size:CGSize(width:390,height:500))
        defer { guest.close(); surface.close() }
        var events: [JSONObject] = [], liveFrames: [Int:Data] = [:], statuses: [Int:FrameCaptureStatus] = [:]
        var steps: [JSONObject] = []
        guest.onEvent = { event, raw in
            var item = event
            item["demoKey"] = ref["id"]
            if let raw, let step = DesktopTrace.step(events.count,event:item,version:version,raw:raw) {
                steps.append(step)
            }
            events.append(item)
            return events.count-1
        }
        guest.onFrame = { index,png in liveFrames[index] = png }
        guest.onCaptureStatus = { index,status in statuses[index] = status }
        try await guest.load()
        try await guest.setRecording(true)
        try guest.clickForQA(x:50,y:35)
        try await Task.sleep(for:.milliseconds(100))
        try guest.clickForQA(x:140,y:35)
        try await Task.sleep(for:.milliseconds(480))
        for index in 0..<4 {
            if index > 0 { try await Task.sleep(for:.milliseconds(160)) }
            try guest.clickForQA(x:50,y:35)
        }
        try await Task.sleep(for:.milliseconds(450))
        await guest.flushAndDrain()
        XCTAssertEqual(events.compactMap { $0["target"] as? String },["Add","Save","Add"])
        let burst = try XCTUnwrap(events.last)
        XCTAssertEqual(burst["repeatCount"] as? Int,4)
        XCTAssertGreaterThan(try XCTUnwrap(burst["burstMs"] as? Int),0)
        XCTAssertEqual(burst["result"] as? String,"连续点击 4 次 · 已选中")
        let gaps = try XCTUnwrap(steps.last?["burstGapsMs"] as? [Int])
        XCTAssertEqual(gaps.count,3)
        XCTAssertEqual(gaps.reduce(0,+),burst["burstMs"] as? Int)
        XCTAssertNil(burst["burstGapsMs"])
        XCTAssertEqual(liveFrames.keys.sorted(),[0,1,2],String(describing:statuses))
        let colors = [[32,80,176],[32,144,144],[136,32,160]]
        for (index,color) in colors.enumerated() { try assertBackground(XCTUnwrap(liveFrames[index]),color) }

        let at = try XCTUnwrap(events.first?["at"] as? Double)
        let start = ISO8601DateFormatter().string(from:Date(timeIntervalSince1970:at/1000-1))
        let draft = try store.beginSession(roomId:nil,name:"连续点击",entry:ref,startedAt:start)
        try store.finishSession(draft.id,report:["schemaVersion":4,"demoId":"快速点击","startedAt":start,"events":events],desktopSteps:steps)
        let replay = ReplayEngine(store:store,schemes:schemes,scripts:scripts)
        let output = try await replay.rebuild([draft.id],chooseDemos:{ nil },progress:{ _ in })
        XCTAssertEqual(output?["addedFrames"] as? Int,3,String(describing:output))
        let saved = try store.openSession(draft.id)
        XCTAssertEqual(saved["reconstructed"] as? [Int],[0,1,2])
        XCTAssertTrue((saved["replayIssues"] as? [JSONObject] ?? []).isEmpty)
        for (index,color) in colors.enumerated() { try assertBackground(XCTUnwrap(store.frame(draft.id,index:index)?.data),color) }
    }

    @MainActor
    func testBurstTimingAndUnverifiedCounterDoNotProduceMisleadingFrames() async throws {
        _ = NSApplication.shared
        let files = FileManager.default
        let temp = files.temporaryDirectory.appendingPathComponent("native-counter-"+UUID().uuidString)
        try files.createDirectory(at:temp,withIntermediateDirectories:false)
        defer { try? files.removeItem(at:temp) }
        let scripts = try resources(in:temp)
        let demo = temp.appendingPathComponent("index.html")
        try Data("""
            <!doctype html><title>计数</title><button style="width:180px;height:120px" aria-expanded="false">Add</button>
            <script>
              let hits=0, doubles=0, last=-1000;
              const button=document.querySelector("button");
              button.ondblclick=()=>doubles++;
              button.onclick=()=>{
                const now=performance.now();
                if (now-last<110) return;
                last=now;
                ++hits;
                button.setAttribute('aria-expanded',String(hits===4 && doubles===1));
                if (hits===8 && doubles===1) document.documentElement.style.background='#208050';
              };
            </script>
            """.utf8).write(to:demo)
        let store = try StudioStore(root:temp.appendingPathComponent("profile"))
        let ref = try XCTUnwrap(try store.importDemos([demo]).first)
        let version = try XCTUnwrap(ref["versionId"] as? String), key = try XCTUnwrap(ref["id"] as? String)
        let start = "2026-12-01T00:00:00.000Z"
        let draft = try store.beginSession(roomId:nil,name:"连点交互",entry:ref,startedAt:start)
        let results = ["连续点击 4 次 · 已展开","连续点击 4 次 · 已收起","连续点击 4 次","连续点击 4 次 · 已收起"]
        let events: [JSONObject] = results.enumerated().map { index,result in
            ["type":"activate","via":"mouse","view":"演示页面","viewportW":390,"viewportH":500,"demoKey":key,
             "at":1764547200000+index*800,"target":"按钮","x":65,"y":40,"repeatCount":4,"burstMs":540,"result":result]
        }
        let raw: JSONObject = ["burstGapsMs":[150,170,220],"burstDoubleClicks":[2]]
        let step = try XCTUnwrap(DesktopTrace.step(0,event:events[0],version:version,raw:raw))
        let report: JSONObject = ["schemaVersion":4,"demoId":"计数","startedAt":start,"events":events]
        try store.finishSession(draft.id,report:report,desktopSteps:[step])
        let schemes = StudioSchemes(store:store,resources:temp)
        let engine = ReplayEngine(store:store,schemes:schemes,scripts:scripts)
        let result = try await engine.rebuild([draft.id],chooseDemos:{ nil },progress:{ _ in })
        XCTAssertEqual(result?["addedFrames"] as? Int,2,String(describing:result))
        XCTAssertEqual(result?["unavailable"] as? Int,2)
        let saved = try store.openSession(draft.id)
        XCTAssertEqual(saved["reconstructed"] as? [Int],[0,1])
        try assertBackground(XCTUnwrap(store.frame(draft.id,index:1)?.data),[32,128,80])
        let diagnostics = try XCTUnwrap(saved["frameDiagnostics"] as? [JSONObject])
        let replay = diagnostics.compactMap { $0["replay"] as? JSONObject }
        XCTAssertEqual(replay.count,4)
        XCTAssertNil(replay[0]["estimatedBurstTiming"])
        XCTAssertEqual(replay[1]["estimatedBurstTiming"] as? Bool,true)
        XCTAssertEqual(replay[2]["status"] as? String,"step_unreproducible")
        XCTAssertTrue((replay[2]["reason"] as? String)?.contains("连点重演结果未核实") == true)
        XCTAssertEqual(replay[3]["blockedByStep"] as? Int,2)
        XCTAssertNil(try store.frame(draft.id,index:2))
        XCTAssertNil(try store.frame(draft.id,index:3))
    }

    @MainActor
    func testBlankTapKeepsOffscreenWebKitReplayRunning() async throws {
        _ = NSApplication.shared
        let files = FileManager.default
        let temp = files.temporaryDirectory.appendingPathComponent("native-replay-"+UUID().uuidString,isDirectory:true)
        try files.createDirectory(at:temp,withIntermediateDirectories:false)
        defer { try? files.removeItem(at:temp) }
        let scripts = try resources(in:temp)
        let demo = temp.appendingPathComponent("index.html")
        try Data("""
            <!doctype html><title>概览</title>
            <main style="position:fixed;inset:0">
              <div style="position:absolute;left:0;top:0;width:80px;height:100px"></div>
              <button style="position:absolute;left:110px;top:20px" aria-expanded="false"
                onclick="this.setAttribute('aria-expanded','true')">继续</button>
            </main>
            """.utf8).write(to:demo)
        let store = try StudioStore(root:temp.appendingPathComponent("profile",isDirectory:true))
        let ref = try XCTUnwrap(try store.importDemos([demo]).first)
        let start = "2026-12-01T00:00:00.000Z"
        let draft = try store.beginSession(roomId:nil,name:"离屏回放",entry:ref,startedAt:start)
        let common: JSONObject = ["type":"activate","via":"mouse","view":"演示页面","viewportW":390,"viewportH":500]
        let blank = common.merging(["at":1764547200000,"target":"页面元素","result":"","x":0,"y":40]) { _, rhs in rhs }
        let named = common.merging(["at":1764547200320,"target":"继续","result":"已展开","x":130,"y":30]) { _, rhs in rhs }
        try store.finishSession(draft.id,report:["schemaVersion":4,"demoId":"概览","startedAt":start,"events":[blank,named]])
        let schemes = StudioSchemes(store:store,resources:temp)
        let replay = ReplayEngine(store:store,schemes:schemes,scripts:scripts)
        let result = try await replay.rebuild([draft.id],chooseDemos:{
            XCTFail("The saved snapshot should resolve without a picker.")
            return nil
        },progress:{ _ in })
        XCTAssertEqual(result?["addedFrames"] as? Int,1,String(describing:result))
        let saved = try store.openSession(draft.id)
        XCTAssertEqual(saved["reconstructed"] as? [Int],[1])
        let issues = try XCTUnwrap(saved["replayIssues"] as? [JSONObject])
        XCTAssertEqual(issues.first?["start"] as? Int,0)
        XCTAssertEqual(issues.first?["end"] as? Int,0)
        XCTAssertTrue((issues.first?["reason"] as? String)?.contains("没有可独立核验的操作结果") == true)
    }

    @MainActor
    func testCrossDocumentLinkReplaysWithSourceAndDestinationFrames() async throws {
        _ = NSApplication.shared
        let files = FileManager.default
        let temp = files.temporaryDirectory.appendingPathComponent("native-document-replay-" + UUID().uuidString)
        let folder = temp.appendingPathComponent("demo")
        try files.createDirectory(at:folder,withIntermediateDirectories:true)
        defer { try? files.removeItem(at:temp) }
        let scripts = try resources(in:temp)
        try Data("""
            {"id":"document-replay","title":"跨页导览","htmlPath":"index.html"}
            """.utf8).write(to:folder.appendingPathComponent("demo.json"))
        try Data("""
            <!doctype html><title>跨页导览</title><style>html{background:#e03060}</style>
            <main data-recorder-view="Demo Fixture Source">
              <a style="position:absolute;left:20px;top:20px" data-track-id="fixture-next"
                data-recorder-label="下一测试环节" href="./next.html">Next</a>
            </main>
            """.utf8).write(to:folder.appendingPathComponent("index.html"))
        try Data("""
            <!doctype html><title>下一环节</title><style>html{background:#3070ce}</style>
            <main data-recorder-view="Demo Fixture Destination">
              <button style="position:absolute;left:20px;top:20px" data-track-id="fixture-expand" aria-expanded="false"
                onclick="this.setAttribute('aria-expanded','true')">展开</button>
            </main>
            """.utf8).write(to:folder.appendingPathComponent("next.html"))
        let store = try StudioStore(root:temp.appendingPathComponent("profile"))
        let ref = try XCTUnwrap(try store.importDemos([folder]).first)
        let start = "2026-12-08T00:00:00.000Z"
        let draft = try store.beginSession(roomId:nil,name:"跨文档回放",entry:ref,startedAt:start)
        let common: JSONObject = ["viewportW":390,"viewportH":500,"pageSource":"annotation"]
        let click = common.merging(["at":1796688000000,"type":"activate","via":"mouse","target":"下一测试环节",
            "view":"Demo Fixture Source","pageId":"page-0u3jum9","x":35,"y":29,"result":"离开当前页面"]) { _, rhs in rhs }
        let arrival = common.merging(["at":1796688000300,"type":"navigate","via":"unknown","target":"页面",
            "view":"Demo Fixture Source","pageId":"page-0u3jum9","nextView":"Demo Fixture Destination",
            "nextPageId":"page-09q1dxw","nextPageSource":"annotation","result":"进入Demo Fixture Destination"]) { _, rhs in rhs }
        let expand = common.merging(["at":1796688000710,"type":"activate","via":"mouse","target":"fixture-expand",
            "view":"Demo Fixture Destination","pageId":"page-09q1dxw","x":35,"y":29,"result":"已展开"]) { _, rhs in rhs }
        try store.finishSession(draft.id,report:["schemaVersion":4,"demoId":"document-replay","startedAt":start,
            "events":[click,arrival,expand]])
        let replay = ReplayEngine(store:store,schemes:StudioSchemes(store:store,resources:temp),scripts:scripts)
        let output = try await replay.rebuild([draft.id],chooseDemos:{ nil },progress:{ _ in })
        XCTAssertEqual(output?["addedFrames"] as? Int,3,String(describing:output))
        let saved = try store.openSession(draft.id)
        XCTAssertEqual(saved["reconstructed"] as? [Int],[0,1,2])
        XCTAssertTrue((saved["replayIssues"] as? [JSONObject] ?? []).isEmpty)
        try assertBackground(XCTUnwrap(store.frame(draft.id,index:0)?.data),[224,48,96])
        try assertBackground(XCTUnwrap(store.frame(draft.id,index:1)?.data),[48,112,206])
    }

    @MainActor
    func testOffscreenHubRecordsSettledSpaArrivalAndReplaysBothReports() async throws {
        _ = NSApplication.shared
        let files = FileManager.default
        let temp = files.temporaryDirectory.appendingPathComponent("native-hub-replay-"+UUID().uuidString)
        let folder = temp.appendingPathComponent("demo")
        try files.createDirectory(at:folder,withIntermediateDirectories:true)
        defer { try? files.removeItem(at:temp) }
        let scripts = try resources(in:temp)
        let hubPath = "demos/Web端-示例汇总/html/index.html"
        let workbenchPath = "demos/Web端-示例工作台/html/index.html"
        func write(_ relative: String, _ html: String) throws {
            let url = folder.appendingPathComponent(relative)
            try files.createDirectory(at:url.deletingLastPathComponent(),withIntermediateDirectories:true)
            try Data(html.utf8).write(to:url)
        }
        try write("demo.json", """
            {"id":"fixture-hub","title":"Web端-示例汇总","htmlPath":"\(hubPath)"}
            """)
        try write(hubPath, """
            <!doctype html><meta charset="utf-8"><title>Test Hub</title>
            <style>html{background:#e03060} a{position:absolute;left:20px;top:20px}</style>
            <main data-recorder-view="Test Hub">
              <a data-recorder-label="Pre-commissioning and delivery"
                 href="../../Web端-示例工作台/html/index.html">Pre-commissioning</a>
            </main>
            """)
        try write(workbenchPath, """
            <!doctype html><meta charset="utf-8"><title>Workspace</title><script defer src="./boot.js"></script>
            <div id="root"></div>
            """)
        try write("demos/Web端-示例工作台/html/boot.js", """
            history.replaceState(null, '', '#/');
            document.addEventListener('DOMContentLoaded', () => {
              document.documentElement.style.background = '#3070ce';
              document.getElementById('root').innerHTML = `
                <a hidden style="position:absolute;left:20px;top:20px" data-track-id="demo-shell-brand-home"
                   href="../../Web端-示例汇总/html/index.html">Return to Demo Hub</a>`;
              location.hash = '#/sites';
              requestAnimationFrame(() => { document.querySelector('[data-track-id=demo-shell-brand-home]').hidden = false; });
            });
            """)

        let store = try StudioStore(root:temp.appendingPathComponent("profile"))
        let ref = try XCTUnwrap(try store.importDemos([folder]).first)
        let version = try XCTUnwrap(ref["versionId"] as? String)
        let schemes = StudioSchemes(store:store,resources:temp)
        let (configuration,url) = try schemes.demoConfiguration(version:version,path:hubPath)
        let guest = try GuestEngine(configuration:configuration,entryURL:url,scripts:scripts)
        let surface = GuestOffscreenSurface(guest.webView,size:CGSize(width:390,height:500))
        defer { guest.close(); surface.close() }
        var arrivals: [JSONObject] = [], initialPages: [JSONObject] = [], liveFrames: [Int:Data] = [:]
        guest.onEvent = { event, _ in arrivals.append(event); return arrivals.count-1 }
        guest.onPage = { initialPages.append($0) }
        guest.onFrame = { index, png in liveFrames[index] = png }
        try await guest.load()
        try await guest.setRecording(true)
        XCTAssertTrue(arrivals.isEmpty)
        func follow(_ selector: String, frame: Int) async throws {
            let requested = try await guest.webView.studioCall("""
                const link = document.querySelector(selector);
                if (!link?.getClientRects().length) return false;
                setTimeout(() => link.click(),0);
                return true;
                """,arguments:["selector":selector])
            XCTAssertEqual(requested as? Bool,true)
            let deadline = ContinuousClock.now + .seconds(5)
            while liveFrames[frame] == nil && ContinuousClock.now < deadline {
                try await Task.sleep(for:.milliseconds(20))
            }
        }
        try await follow("a[data-recorder-label]",frame:0)
        try assertBackground(XCTUnwrap(liveFrames[0]),[48,112,206])
        XCTAssertEqual(arrivals.map { $0["nextPageId"] as? String },["page-1nbwoet"])
        try await follow("a[data-track-id=demo-shell-brand-home]",frame:1)
        try assertBackground(XCTUnwrap(liveFrames[1]),[224,48,96])
        await guest.flushAndDrain()
        XCTAssertEqual(arrivals.compactMap { $0["target"] as? String },["页面","页面"])
        let destination = try XCTUnwrap(arrivals.first)
        let home = try XCTUnwrap(arrivals.last)
        XCTAssertEqual(initialPages.count,1)
        XCTAssertEqual(initialPages.first?["pageId"] as? String,destination["pageId"] as? String)
        XCTAssertEqual(home["nextPageId"] as? String,destination["pageId"] as? String)

        let at = try XCTUnwrap(destination["at"] as? Double)
        let start = ISO8601DateFormatter().string(from:Date(timeIntervalSince1970:at/1000-1))
        func activation(_ navigation: JSONObject, _ target: String) -> JSONObject {
            var action = navigation
            ["nextView","nextPageId","nextPageSource"].forEach { action[$0] = nil }
            action.merge(["at":(navigation["at"] as? Double ?? at)-44,"type":"activate","via":"mouse",
                          "target":target,"x":35,"y":29,"result":"离开当前页面"]) { _, new in new }
            return action
        }
        let precommissioning = activation(destination,"Pre-commissioning and delivery")
        let brand = activation(home,"demo-shell-brand-home")
        let initial = destination.merging(["at":at-22,"nextView":"页面 05YOE0F","nextPageId":"page-05yoe0f",
                                           "nextPageSource":"route","result":"进入页面 05YOE0F"]) { _, new in new }
        let redirect = destination.merging(["target":"页面导航","view":"页面 05YOE0F","pageId":"page-05yoe0f",
                                            "pageSource":"route"]) { _, new in new }
        let replay = ReplayEngine(store:store,schemes:schemes,scripts:scripts)
        for legacy in [false,true] {
            let events = legacy ? [precommissioning,initial,redirect,brand,home] : [precommissioning,destination,brand,home]
            let expected = legacy ? [0,2,3,4] : [0,1,2,3]
            let draft = try store.beginSession(roomId:nil,name:"离屏 Hub 往返",entry:ref,startedAt:start)
            try store.finishSession(draft.id,report:["schemaVersion":4,"demoId":"fixture-hub","startedAt":start,"events":events])
            let output = try await replay.rebuild([draft.id],chooseDemos:{ nil },progress:{ _ in })
            XCTAssertEqual(output?["addedFrames"] as? Int,4,String(describing:output))
            XCTAssertEqual(output?["unavailable"] as? Int,legacy ? 1 : 0,String(describing:output))
            XCTAssertEqual(output?["failed"] as? Int,0,String(describing:output))
            let saved = try store.openSession(draft.id)
            XCTAssertEqual(saved["reconstructed"] as? [Int],expected)
            let issues = try XCTUnwrap(saved["replayIssues"] as? [JSONObject])
            XCTAssertEqual(issues.compactMap { $0["start"] as? Int },legacy ? [1] : [])
            if legacy {
                XCTAssertEqual(issues.first?["end"] as? Int,1)
                XCTAssertEqual(issues.first?["reason"] as? String,"第 2 步：页面已自动重定向至后续页面")
            }
            let backgrounds = [[224,48,96],[48,112,206],[48,112,206],[224,48,96]]
            for (index,rgb) in zip(expected,backgrounds) {
                try assertBackground(XCTUnwrap(store.frame(draft.id,index:index)?.data),rgb)
            }
        }
    }

    func testFrameRequestsRejectFullQueueWithoutDiscardingLatestAcceptedFrame() throws {
        var queue = LiveFrameRequests()
        let first = try XCTUnwrap(queue.reserve(0).ticket)
        XCTAssertTrue(queue.ownPixels(first))
        let second = try XCTUnwrap(queue.reserve(1).ticket)
        XCTAssertEqual(queue.invalidate(),[1])
        XCTAssertFalse(queue.canRead(second))
        XCTAssertTrue(queue.canWrite(first))
        let third = try XCTUnwrap(queue.reserve(2).ticket)
        let last = try XCTUnwrap(queue.reserve(3).ticket)
        XCTAssertFalse(queue.canRead(third))
        XCTAssertNil(queue.reserve(4).ticket)
        XCTAssertTrue(queue.canRead(last))
        XCTAssertTrue(queue.ownPixels(last))
        queue.finish(first)
        XCTAssertEqual(queue.expire(),[3])
        XCTAssertFalse(queue.canWrite(last))
        XCTAssertTrue(queue.isEmpty)
    }

    @MainActor
    func testGuestCaptureBridgePreservesReasonsAndDetectsMissingSurface() async throws {
        _ = NSApplication.shared
        let temp = FileManager.default.temporaryDirectory.appendingPathComponent("native-empty-frame-"+UUID().uuidString)
        try FileManager.default.createDirectory(at:temp,withIntermediateDirectories:false)
        defer { try? FileManager.default.removeItem(at:temp) }
        let scripts = try resources(in:temp)
        let store = try StudioStore(root:temp.appendingPathComponent("profile"))
        let demo = temp.appendingPathComponent("index.html")
        try Data("<title>录制视口</title><button>确定</button>".utf8).write(to:demo)
        let ref = try XCTUnwrap(try store.importDemos([demo]).first)
        let version = try XCTUnwrap(ref["versionId"] as? String)
        let schemes = StudioSchemes(store:store,resources:temp)
        let (configuration,url) = try schemes.demoConfiguration(version:version,path:"index.html")
        let guest = try GuestEngine(configuration:configuration,entryURL:url,scripts:scripts)
        defer { guest.close() }
        try await guest.load()
        try await guest.setRecording(true)
        var captured: [Int:FrameCaptureStatus] = [:]
        var events: [JSONObject] = []
        guest.onEvent = { event,trace in
            XCTAssertNil(trace)
            events.append(event)
            return events.count-1
        }
        guest.onCaptureStatus = { index,status in captured[index] = status }
        // These are the callback payloads emitted by the shared collector when
        // the next action or a document navigation interrupts stabilization.
        _ = try await guest.webView.studioCall("""
            for (const [target,cause] of [['确定','interrupted'],['继续','navigating']]) {
              const event={type:'activate',target,at:Date.now(),view:'演示页面'};
              window.webkit.messageHandlers.guestRecorder.postMessage({type:'event',args:[event,false,false,cause,null]});
            }
            return true;
            """,world:GuestEngine.recorderWorld)
        guest.webView.setFrameSize(.zero)
        guest.capture(index:2)
        await guest.flushAndDrain()
        XCTAssertEqual(events.compactMap { $0["target"] as? String },["确定","继续"])
        XCTAssertEqual(captured,[0:.interrupted,1:.navigating,2:.emptyOrFailed])
    }

    @MainActor
    func testWebKitUsesStableIdentitiesForDriftAndRefusesDuplicateOrOccludedControls() async throws {
        _ = NSApplication.shared
        let temp = FileManager.default.temporaryDirectory.appendingPathComponent("native-drift-"+UUID().uuidString)
        try FileManager.default.createDirectory(at:temp,withIntermediateDirectories:false)
        defer { try? FileManager.default.removeItem(at:temp) }
        let scripts = try resources(in:temp)
        let demo = temp.appendingPathComponent("index.html")
        try Data("""
            <!doctype html><meta charset="utf-8"><title>定位验证</title>
            <style>
            body{margin:0} main{position:absolute;inset:0} button{position:absolute;width:80px;height:24px}
            .scroller{position:absolute;left:20px;top:145px;width:100px;height:100px;overflow:auto}
            .scroller:nth-of-type(2){left:175px} .scroller>div{height:400px}
            section{position:absolute;left:0;top:275px;width:340px;height:100px}
            </style>
            <main>
            <button data-track-id="historical-button" style="left:22px;top:53px" aria-expanded="false">继续</button>
            <button style="left:155px;top:97px" aria-expanded="false">确定</button>
            <div class="scroller"><div></div></div><div class="scroller"><div></div></div>
            <section>
              <button style="left:22px;top:17px" aria-expanded="false">确定</button>
              <button style="left:145px;top:17px" aria-expanded="false">确定</button>
            </section>
            <button data-track-id="hidden-by-modal" style="left:145px;top:415px" aria-expanded="false">继续</button>
            <div role="dialog" aria-modal="true" style="position:absolute;left:125px;top:390px;width:125px;height:70px;background:white"></div>
            </main>
            <script>addEventListener('click',e=>e.target.closest('button')?.setAttribute('aria-expanded','true'))</script>
            """.utf8).write(to:demo)
        let store = try StudioStore(root:temp.appendingPathComponent("profile"))
        let ref = try XCTUnwrap(try store.importDemos([demo]).first)
        let version = try XCTUnwrap(ref["versionId"] as? String), key = try XCTUnwrap(ref["id"] as? String)
        let start = "2026-12-01T00:00:00.000Z"
        let draft = try store.beginSession(roomId:nil,name:"漂移定位",entry:ref,startedAt:start)
        let common: JSONObject = ["type":"activate","via":"mouse","view":"演示页面","viewportW":390,"viewportH":500,"demoKey":key,"result":"已展开"]
        let inputs: [JSONObject] = [
            ["at":1764547200000,"target":"historical-button","x":42,"y":33],
            ["at":1764547200200,"target":"按钮","x":142,"y":73],
            ["at":1764547200400,"target":"滚动区域","type":"scroll","deltaX":0,"deltaY":88,"result":"滚动位置已改变"],
            ["at":1764547200600,"target":"按钮","x":40,"y":264],
            ["at":1764547200800,"target":"hidden-by-modal","x":125,"y":414],
        ]
        let events = inputs.map { common.merging($0) { _,new in new } }
        let scope: JSONObject = ["tag":"main","role":"","type":"","attrs":JSONObject(),"path":"main:1"]
        let section: JSONObject = ["tag":"section","role":"","type":"","attrs":JSONObject(),"path":"main:1/section:1"]
        let button: JSONObject = ["tag":"button","attrs":JSONObject(),"text":"确定","path":"button:1",
                                  "rect":[125,68,80,24],"rx":0.2,"ry":0.2,"scope":scope]
        let duplicate = button.merging(["scope":section]) { _,new in new }
        let scroll: JSONObject = ["tag":"div","path":"div:2","axis":"y","chain":[String](),"rect":[175,145,100,100],
                                  "from":[0,0],"to":[0,88],"ratio":[1,4],"scope":scope]
        let trace = [
            DesktopTrace.step(1,event:events[1],version:version,raw:["anchor":button]),
            DesktopTrace.step(2,event:events[2],version:version,raw:["scrollAnchor":scroll]),
            DesktopTrace.step(3,event:events[3],version:version,raw:["anchor":duplicate]),
        ].compactMap { $0 }
        XCTAssertEqual(trace.count,3)
        func report(_ events: [JSONObject]) -> JSONObject {
            ["schemaVersion":4,"demoId":"定位验证","startedAt":start,"events":events]
        }
        try store.finishSession(draft.id,report:report(events),desktopSteps:trace)
        let schemes = StudioSchemes(store:store,resources:temp)
        let replay = ReplayEngine(store:store,schemes:schemes,scripts:scripts)
        let result = try await replay.rebuild([draft.id],chooseDemos:{ nil },progress:{ _ in })
        XCTAssertEqual(result?["addedFrames"] as? Int,3,String(describing:result))
        let saved = try store.openSession(draft.id)
        XCTAssertEqual(saved["reconstructed"] as? [Int],[0,1,2])
        let diagnostics = try XCTUnwrap(saved["frameDiagnostics"] as? [JSONObject])
        XCTAssertEqual((diagnostics[3]["replay"] as? JSONObject)?["status"] as? String,"step_unreproducible")
        XCTAssertEqual((diagnostics[4]["replay"] as? JSONObject)?["blockedByStep"] as? Int,3)

        let occluded = try store.beginSession(roomId:nil,name:"被遮挡",entry:ref,startedAt:start)
        try store.finishSession(occluded.id,report:report([events[4]]))
        let blocked = try await replay.rebuild([occluded.id],chooseDemos:{ nil },progress:{ _ in })
        XCTAssertEqual(blocked?["addedFrames"] as? Int,0)
        XCTAssertEqual(try store.openSession(occluded.id)["reconstructed"] as? [Int],[])
    }

    @MainActor
    func testOffscreenWebKitReplaysMobileSessionAndCapturesReconstructedFrames() async throws {
        _ = NSApplication.shared
        let temp = FileManager.default.temporaryDirectory.appendingPathComponent("native-mobile-replay-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: temp, withIntermediateDirectories: false)
        defer { try? FileManager.default.removeItem(at: temp) }
        let scripts = try resources(in: temp)
        let demo = temp.appendingPathComponent("mobile.html")
        try Data("""
            <!doctype html><meta charset="utf-8"><title>移动原型</title>
            <style>
            body{margin:0;font-family:sans-serif}
            #panel{height:120px;overflow:auto;border:1px solid #ccc}
            #panel>div{height:400px}
            </style>
            <main data-recorder-view="首页">
              <button id="go" aria-expanded="false">展开</button>
              <input id="note" type="text" />
              <div id="panel"><div></div></div>
            </main>
            <script>
            document.getElementById('go').addEventListener('click', e => e.currentTarget.setAttribute('aria-expanded', 'true'));
            </script>
            """.utf8).write(to: demo)
        let store = try StudioStore(root: temp.appendingPathComponent("mobile-profile"))
        let ref = try XCTUnwrap(try store.importDemos([demo]).first)
        let key = try XCTUnwrap(ref["id"] as? String)
        let sessionId = UUID().uuidString.lowercased()
        let start = "2026-12-02T00:00:00.000Z"
        // Use JS recorder-core's exact token() for id anchors
        func tokenHash(_ value: String) -> String {
            var h: UInt32 = 2166136261
            for u in value.utf16 {
                h ^= UInt32(u)
                h = h &* 16777619
            }
            return String(h, radix: 36)
        }
        let pageId = "page-" + String(repeating: "0", count: max(0, 7 - tokenHash("annotation:首页").count)) + tokenHash("annotation:首页")
        let report: JSONObject = [
            "schemaVersion": 4, "demoId": ref["entryId"]!, "sessionTitle": "移动补图-001",
            "startedAt": start, "endedAt": "2026-12-02T00:00:10.000Z",
            "events": [
                ["type":"activate","at":1764633601000,"via":"touch","target":"展开","view":"首页","pageId":pageId,"result":"已展开","x":20,"y":12,"viewportW":390,"viewportH":600,"demoKey":key],
                ["type":"input","at":1764633602000,"via":"touch","target":"输入框","view":"首页","pageId":pageId,"viewportW":390,"viewportH":600,"demoKey":key],
                ["type":"scroll","at":1764633603000,"via":"touch","target":"滚动区域","view":"首页","pageId":pageId,"viewportW":390,"viewportH":600,"demoKey":key],
                ["type":"activate","at":1764633604000,"via":"touch","target":"展开","view":"首页","pageId":pageId,"result":"已展开","x":20,"y":12,"viewportW":390,"viewportH":600,"demoKey":key]
            ]
        ]
        let trace: JSONObject = [
            "version": 1, "sessionId": sessionId, "allowSampleInputs": true,
            "device": ["dpr": 2, "orientation": "portrait", "safeArea": [0, 0, 0, 0]],
            "steps": [
                ["index": 0, "type": "activate", "dpr": 2, "anchor": ["by": "id", "tag": "button", "role": "", "key": tokenHash("go")]],
                ["index": 1, "type": "input", "dpr": 2, "anchor": ["by": "id", "tag": "input", "role": "", "key": tokenHash("note")],
                 "inputMeta": ["kind": "text", "length": 4, "sample": "TEST"]],
                ["index": 2, "type": "scroll", "dpr": 2, "anchor": ["by": "id", "tag": "div", "role": "", "key": tokenHash("panel")],
                 "scroll": ["from": [0, 0], "to": [0, 90]]],
                // Step 3 simulates soft keyboard visualViewport mismatch -> should be honestly skipped without faking frame
                ["index": 3, "type": "activate", "dpr": 2, "anchor": ["by": "id", "tag": "button", "role": "", "key": tokenHash("go")],
                 "visualViewport": [390, 320, 1, 0, 0]]
            ],
            "interruptions": []
        ]
        try store.commitMobile(id: sessionId, report: report, trace: trace, roomId: nil, demos: [ref], provenance: "recorded")
        let schemes = StudioSchemes(store: store, resources: temp)
        let replay = ReplayEngine(store: store, schemes: schemes, scripts: scripts)
        let result = try await replay.rebuild([sessionId], automatic: true, chooseDemos: { () -> [JSONObject]? in nil }, progress: { _ in })
        XCTAssertEqual(result?["addedFrames"] as? Int, 3, String(describing: result))
        let saved = try store.openSession(sessionId)
        XCTAssertEqual(saved["reconstructed"] as? [Int], [0, 1, 2])
        XCTAssertEqual(saved["shareOmitFrom"] as? Int, 1)
    }
}
