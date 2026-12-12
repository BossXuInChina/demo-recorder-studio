import AppKit
import StudioCore
import XCTest
@testable import NativeStudio

final class HomeTests: XCTestCase {
    @MainActor
    func testGoHomeGuardsRecordingAndKeepsArchivedKeyboardSession() async throws {
        _ = NSApplication.shared
        let files = FileManager.default
        let temp = files.temporaryDirectory.appendingPathComponent("native-home-"+UUID().uuidString, isDirectory:true)
        try files.createDirectory(at:temp,withIntermediateDirectories:false)
        defer { try? files.removeItem(at:temp) }
        let package = URL(fileURLWithPath:#filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        try files.createSymbolicLink(at:temp.appendingPathComponent("Native"),
                                     withDestinationURL:package.appendingPathComponent("Resources"))
        let demo = temp.appendingPathComponent("index.html")
        try Data("<!doctype html><title>概览</title>".utf8).write(to:demo)
        let store = try StudioStore(root:temp.appendingPathComponent("profile",isDirectory:true))
        let imported = try store.importDemos([demo],roomId:nil)
        let entry = try XCTUnwrap(imported.first)
        let room = try store.createRoom("键盘验收",demos:[entry])
        let roomID = try XCTUnwrap(room["id"] as? String)
        let start = "2026-12-01T00:00:00.000Z"
        let step: JSONObject = ["type":"keydown","via":"keyboard","at":1764547200550,
                                "target":"按键 W","view":"概览","result":"长按 0.6 秒"]
        let draft = try store.beginSession(roomId:roomID,name:"键盘录制",entry:entry,startedAt:start)
        try store.finishSession(draft.id,report:["schemaVersion":4,"demoId":"键盘 Demo","startedAt":start,"events":[step]])

        let studio = try StudioController(store:store,resources:temp,qa:nil)
        studio.roomID = roomID; studio.quick = imported
        studio.state["phase"] = "recording"; studio.events = [step]
        do {
            _ = try await studio.dispatch("goHome",[])
            XCTFail("Leaving during a recording should fail")
        } catch {
            XCTAssertTrue(error.localizedDescription.contains("请先结束"))
        }
        XCTAssertEqual(studio.phase,"recording")
        XCTAssertEqual(studio.roomID,roomID)

        studio.state["phase"] = "stopped"
        let home = try await studio.dispatch("goHome",[]) as? JSONObject
        XCTAssertEqual(home?["phase"] as? String,"empty")
        XCTAssertTrue(home?["roomId"] is NSNull)
        XCTAssertTrue(studio.quick.isEmpty)
        XCTAssertTrue(studio.events.isEmpty)
        XCTAssertEqual(studio.rooms.first?["id"] as? String,roomID)
        let archived = try store.openSession(draft.id)
        XCTAssertEqual(archived["roomId"] as? String,roomID)
        let report = try XCTUnwrap(archived["report"] as? JSONObject)
        let events = try XCTUnwrap(report["events"] as? [JSONObject])
        XCTAssertEqual(events.first?["target"] as? String,"按键 W")
        XCTAssertEqual(events.first?["result"] as? String,"长按 0.6 秒")
        XCTAssertTrue(try StudioReport.markdown(report).contains("键盘操作 | 键盘 | 按键 W | 长按 0.6 秒"))
    }
}
