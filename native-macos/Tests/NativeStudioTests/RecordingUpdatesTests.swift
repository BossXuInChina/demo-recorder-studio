import AppKit
import StudioCore
import XCTest
@testable import NativeStudio

final class RecordingUpdatesTests: XCTestCase {
    @MainActor
    func testControllerStartupQueuesRecoveryBeforeFirstLibraryRead() async throws {
        _ = NSApplication.shared
        let files = FileManager.default
        let tmp = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let store = try StudioStore(root:tmp.appendingPathComponent("profile"))
        defer { try? files.removeItem(at:tmp) }
        let package = URL(fileURLWithPath:#filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        try files.createSymbolicLink(at:tmp.appendingPathComponent("Native"),withDestinationURL:package.appendingPathComponent("Resources"))
        let demo = tmp.appendingPathComponent("page.html")
        try Data("<title>恢复</title>".utf8).write(to:demo)
        let entry = try XCTUnwrap(try store.importDemos([demo]).first)
        let draft = try store.beginSession(roomId:nil,name:"中断",entry:entry,startedAt:"2026-12-01T00:00:00.000Z")
        let rows = """
        {"version":1,"id":"\(draft.id)","pid":2147483647,"demoId":"测试 A"}
        {"index":0,"event":{"type":"activate","at":1796083200010,"target":"保存"}}

        """
        try Data(rows.utf8).write(to:store.sessionsRoot.appendingPathComponent(draft.id+"/desktop-journal.jsonl"))
        let host = try StudioController(store:store,resources:tmp,qa:nil)
        let sessions = try await host.dispatch("listSessions",[]) as? [JSONObject]
        XCTAssertEqual(sessions?.first?["recovered"] as? Bool,true)
        let view = try await host.archivedView(draft.id)
        XCTAssertEqual(view["recovered"] as? Bool,true)
        host.resetState()
        XCTAssertTrue((host.snapshot["recoveryNotice"] as? String)?.contains("1 步") == true)
    }

    @MainActor
    func testOffscreenControllerWritesEventsBeforeStopAndDrainsJournal() async throws {
        _ = NSApplication.shared
        let files = FileManager.default
        let tmp = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let store = try StudioStore(root:tmp.appendingPathComponent("profile"))
        defer { try? files.removeItem(at:tmp) }
        let package = URL(fileURLWithPath:#filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        let native = tmp.appendingPathComponent("Native")
        try files.copyItem(at:package.appendingPathComponent("Resources"),to:native)
        for name in ["recorder-core.js","desktop-recorder.js"] {
            try files.copyItem(at:package.deletingLastPathComponent().appendingPathComponent("shared/"+name),
                               to:native.appendingPathComponent(name))
        }
        let demo = tmp.appendingPathComponent("index.html")
        try Data("<!doctype html><title>测试页</title><button style='width:100px;height:50px'>Save</button>".utf8).write(to:demo)
        let host = try StudioController(store:store,resources:tmp,qa:nil)
        defer { host.closeGuest() }
        host.quick = try store.importDemos([demo])
        host.bounds = CGRect(x:0,y:0,width:480,height:320)
        try await host.showDemo(XCTUnwrap(host.quick.first))
        try await host.beginRecording("回归")
        let id = try XCTUnwrap(host.recordingID)
        let journal = store.sessionsRoot.appendingPathComponent(id+"/desktop-journal.jsonl")
        let guest = try XCTUnwrap(host.guest)
        let surface = GuestOffscreenSurface(guest.webView,size:CGSize(width:480,height:320))
        defer { surface.close() }
        let step: JSONObject = ["at":1796083200010,"type":"input","target":"表单","value":"PRIVATE-CONTENT"]
        let index = try XCTUnwrap(guest.onEvent?(step,nil))
        guest.onCaptureStatus?(index,.navigating)
        await withCheckedContinuation { next in host.journalQueue.async { next.resume() } }
        let raw = try String(contentsOf:journal,encoding:.utf8)
        XCTAssertTrue(raw.contains("navigating"))
        XCTAssertFalse(raw.contains("PRIVATE-CONTENT"))
        XCTAssertEqual(host.phase,"recording")
        XCTAssertTrue(try store.listSessions().isEmpty)
        let clicked = expectation(description:"WebKit captured the button click")
        let receive = guest.onEvent
        guest.onEvent = { event,trace in
            let result = receive?(event,trace)
            if event["target"] as? String == "Save" { clicked.fulfill() }
            return result
        }
        try guest.clickForQA(x:35,y:28)
        await fulfillment(of:[clicked],timeout:3)
        try await host.finishRecording()
        XCTAssertFalse(files.fileExists(atPath:journal.path))
        XCTAssertEqual(host.phase,"stopped")
        XCTAssertEqual(host.events.last?["target"] as? String,"Save")
        XCTAssertEqual(try store.listSessions().first?["count"] as? Int,host.events.count)
    }

    @MainActor
    func testRecordingDeltaIncludesLateSwitchAndLeavesExplicitReadsIndependent() async throws {
        _ = NSApplication.shared
        let files = FileManager.default
        let tmp = files.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let store = try StudioStore(root:tmp)
        defer { try? files.removeItem(at:tmp) }
        let package = URL(fileURLWithPath:#filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        try files.createSymbolicLink(at:tmp.appendingPathComponent("Native"),withDestinationURL:package.appendingPathComponent("Resources"))
        let host = try StudioController(store:store,resources:tmp,qa:nil)
        host.state["phase"] = "recording"
        host.state["startedAt"] = "2026-12-01T00:00:00.000Z"
        let click: JSONObject = ["type":"activate","target":"保存","at":1796083200010]
        host.events = Array(repeating:click,count:29998)
        host.events.append(["type":"switch","view":"演示页面","at":1796083200020])
        let initial = host.notificationSnapshot()
        XCTAssertNil(initial["eventOffset"])
        XCTAssertEqual((initial["events"] as? [JSONObject])?.count,29999)
        host.events[29998]["view"] = "设置"
        host.events.append(click)
        let explicit = try await host.dispatch("getState",[]) as? JSONObject
        XCTAssertEqual((explicit?["events"] as? [JSONObject])?.count,30000)
        XCTAssertNil(explicit?["eventOffset"])
        let update = host.notificationSnapshot()
        XCTAssertEqual(update["eventCount"] as? Int,30000)
        XCTAssertEqual(update["eventOffset"] as? Int,29998)
        XCTAssertEqual((update["events"] as? [JSONObject])?.count,2)
        XCTAssertEqual((update["events"] as? [JSONObject])?.first?["view"] as? String,"设置")
        XCTAssertLessThan(try JSONSerialization.data(withJSONObject:update).count,4096)
        host.state["startedAt"] = "2026-12-01T00:01:00.000Z"
        XCTAssertNil(host.notificationSnapshot()["eventOffset"])
        host.state["phase"] = "stopped"
        let final = host.notificationSnapshot()
        XCTAssertNil(final["eventOffset"])
        XCTAssertEqual((final["events"] as? [JSONObject])?.count,30000)
        let missing = UUID().uuidString.lowercased()
        do {
            _ = try await host.dispatch("exportReport",["json",missing])
            XCTFail("A missing archive must reject the request")
        } catch {
            XCTAssertFalse(host.actionBusy)
        }
    }
}
