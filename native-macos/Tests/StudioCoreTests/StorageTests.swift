import Foundation
import XCTest
import SQLite3
@testable import StudioCore

final class StorageTests: XCTestCase {
    let png = Data(base64Encoded:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGM4ocADAAKoAPWIFWfYAAAAAElFTkSuQmCC")!
    let start = "2026-12-01T00:00:00.000Z"
    var temp: URL!
    var repo: URL { URL(fileURLWithPath:#filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent() }
    override func setUpWithError() throws {
        temp = FileManager.default.temporaryDirectory.appendingPathComponent("native-studio-tests-"+UUID().uuidString,isDirectory:true).resolvingSymlinksInPath()
        try FileManager.default.createDirectory(at:temp,withIntermediateDirectories:false)
    }
    override func tearDownWithError() throws {
        if let temp { try FileManager.default.removeItem(at:temp) }
    }
    func testSummaryPreferenceSurvivesReopeningTheProfile() throws {
        let store = try StudioStore(root:temp)
        XCTAssertFalse(try store.summaryCollapsed())
        try store.setSummaryCollapsed(true)
        let reopened = try StudioStore(root:temp)
        XCTAssertTrue(try reopened.summaryCollapsed())
        try reopened.setSummaryCollapsed(false)
        XCTAssertFalse(try store.summaryCollapsed())
    }

    func testFrameDiagnosticsAndPrivateTracePersistWithoutChangingReportSchema() throws {
        let store = try StudioStore(root:temp)
        let input = child(try directory("source"),"index.html")
        try Data("<title>原型</title><button>确定</button>".utf8).write(to:input)
        let ref = try XCTUnwrap(try store.importDemos([input]).first)
        let draft = try store.beginSession(roomId:nil,name:"双层诊断",entry:ref,startedAt:start)
        let causes: [FrameCaptureStatus] = [.interrupted,.navigating,.queueFull,.emptyOrFailed,.drainTimeout,.superseded,.mobileTraceOnly,.importedWithoutFrame]
        let events: [JSONObject] = (0...causes.count).map { i in
            ["at":1764547200000+i,"type":"activate","target":"确定","view":"详情","demoKey":string(ref,"id")]
        }
        let report: JSONObject = ["schemaVersion":4,"demoId":"原型","startedAt":start,"events":events]
        let capture: [JSONObject] = causes.enumerated().map { index,status in ["index":index,"capture":["status":status.rawValue]] }
        let anchor: JSONObject = ["tag":"button","attrs":["id":"PRIVATE-ANCHOR"],"text":"确定","path":"button:1",
                                  "rect":[12,26,80,24],"rx":0.5,"ry":0.5,"value":"PRIVATE-INPUT"]
        let step = try XCTUnwrap(DesktopTrace.step(0,event:events[0],version:string(ref,"versionId"),raw:["anchor":anchor]))
        try store.finishSession(draft.id,report:report,frameDiagnostics:capture,desktopSteps:[step])
        let raw = try Data(contentsOf:child(try store.sessionDir(draft.id),"session.json"))
        let trace = store.desktopReplayTrace(draft.id,report:report)
        XCTAssertEqual(trace.count,1)
        XCTAssertFalse(String(decoding:try jsonData(trace),as:UTF8.self).contains("PRIVATE-INPUT"))
        var wrong = report; var shifted = events; shifted[0]["at"] = 1; wrong["events"] = shifted
        XCTAssertTrue(store.desktopReplayTrace(draft.id,report:wrong).isEmpty)
        XCTAssertTrue(try store.writeFrame(draft.id,index:1,data:png))
        try store.mergeFrameDiagnostics(draft.id,updates:[
            ["index":1,"replay":["status":"step_unreproducible","reason":"未能确认原操作控件"]],
            ["index":2,"replay":["status":"blocked_upstream","blockedByStep":1,"blockedReason":"未能确认原操作控件"]],
            ["index":3,"replay":["status":"step_unreproducible","reason":"/Users/example/PRIVATE-INPUT"]]
        ])
        let opened = try store.openSession(draft.id), steps = list(opened,"frameDiagnostics")
        XCTAssertEqual(steps.count,events.count)
        let statuses = steps.map { string($0["capture"] as? JSONObject ?? [:],"status") }
        var expected = causes.map(\.rawValue); expected[1] = "captured"; expected.append("unknown_legacy")
        XCTAssertEqual(statuses,expected)
        XCTAssertEqual((steps[2]["replay"] as? JSONObject)?["blockedByStep"] as? Int,1)
        XCTAssertEqual((steps[1]["replay"] as? JSONObject)?["status"] as? String,"step_unreproducible")
        let markdown = String(decoding:try StudioReport.export(report,format:"md",media:opened),as:UTF8.self)
        XCTAssertTrue(markdown.contains("本步无现场图（截图队列已满）；补图止于第 2 步"))
        XCTAssertFalse(markdown.contains("PRIVATE-INPUT"))
        XCTAssertFalse(markdown.contains("/Users/"))
        XCTAssertEqual(try Data(contentsOf:child(try store.sessionDir(draft.id),"session.json")),raw)
        XCTAssertFalse(String(decoding:try StudioReport.export(report,format:"json",media:opened),as:UTF8.self).contains("frameDiagnostics"))
        let share = try directory("share")
        XCTAssertEqual(try store.exportSessions([draft.id],to:share)["exported"] as? Int,1)
        let files = try FileManager.default.subpathsOfDirectory(atPath:share.path)
        XCTAssertFalse(files.contains { $0.contains("desktop-trace") })
        let manifest = try XCTUnwrap(files.first { $0.hasSuffix("studio-archive.json") })
        let metadata = try String(contentsOf:child(share,manifest),encoding:.utf8)
        XCTAssertFalse(metadata.contains("PRIVATE-INPUT"))
        XCTAssertFalse(metadata.contains("PRIVATE-ANCHOR"))
        let recipient = try StudioStore(root:try directory("recipient"))
        XCTAssertEqual(try recipient.importSessions(share)["imported"] as? Int,1)
        let restored = try recipient.openSession(draft.id)
        XCTAssertEqual((list(restored,"frameDiagnostics")[2]["replay"] as? JSONObject)?["blockedByStep"] as? Int,1)
        XCTAssertTrue(recipient.desktopReplayTrace(draft.id,report:report).isEmpty)
    }

    func testSessionFolderValidatesIDAndDirectory() throws {
        let store = try StudioStore(root: temp)
        let id = UUID().uuidString.lowercased()
        let dir = store.sessionsRoot.appendingPathComponent(id)
        XCTAssertThrowsError(try store.sessionFolder("../outside"))
        XCTAssertThrowsError(try store.sessionFolder(id))
        try FileManager.default.createDirectory(at:dir,withIntermediateDirectories:false)
        XCTAssertEqual(try store.sessionFolder(id).path,dir.path)
        try FileManager.default.removeItem(at:dir)
        try Data().write(to:dir)
        XCTAssertThrowsError(try store.sessionFolder(id))
        try FileManager.default.removeItem(at:dir)
        let outside = try directory("outside")
        try FileManager.default.createSymbolicLink(at:dir,withDestinationURL:outside)
        XCTAssertThrowsError(try store.sessionFolder(id))
        try FileManager.default.createDirectory(at:outside.appendingPathComponent(id),withIntermediateDirectories:false)
        try FileManager.default.moveItem(at:store.sessionsRoot,to:temp.appendingPathComponent("moved"))
        try FileManager.default.createSymbolicLink(at:store.sessionsRoot,withDestinationURL:outside)
        XCTAssertThrowsError(try store.sessionFolder(id))
    }

    func testRoomReimportKeepsEntryIDsAndHistoricalBindings() throws {
        let source = try directory("multi")
        try Data(#"[{"id":"a","htmlPath":"a.html"},{"id":"b","htmlPath":"b.html"}]"#.utf8).write(to:child(source,"catalog.json"))
        for id in ["a","b"] { try Data("<title>\(id)</title>".utf8).write(to:child(source,id+".html")) }
        let store = try StudioStore(root:child(temp,"profile"))
        let room = try XCTUnwrap(try store.createRoom("共用")["id"] as? String)
        let demos = try store.importDemos([source],roomId:room)
        XCTAssertEqual(demos.map { string($0,"entryId") },["a","b"])
        XCTAssertEqual(Set(demos.map { string($0,"versionId") }).count,1)
        let original = demos[0], originalID = string(original,"id")
        let draft = try store.beginSession(roomId:room,name:"历史访谈",entry:original,startedAt:start)
        let step: JSONObject = ["type":"activate","at":1764547200000,"view":"概览","target":"按钮","demoKey":originalID]
        try store.finishSession(draft.id,report:["schemaVersion":4,"demoId":"原型","startedAt":start,"events":[step]])
        try store.renameDemo(originalID,roomId:room,alias:"自定义名称")
        let reopened = try StudioStore(root:store.root)
        let repeated = try reopened.importDemos([source],roomId:room)
        XCTAssertEqual(repeated.map { string($0,"id") },demos.map { string($0,"id") })
        XCTAssertEqual(string(repeated[0],"alias"),"自定义名称")
        XCTAssertEqual(try list(reopened.room(room),"demos").count,2)
        let saved = try reopened.openSession(draft.id)
        XCTAssertEqual(string(list(saved,"demos")[0],"id"),originalID)
        XCTAssertEqual(string(list(saved["report"] as? JSONObject ?? [:],"events")[0],"demoKey"),originalID)
    }

    func testDefaultRoomAndBatchDissolveShareSQLiteWithElectron() throws {
        let input = child(try directory("demo"),"index.html")
        try Data("<title>访谈原型</title>".utf8).write(to:input)
        let fixture = try node("""
        const {w,a}=storage(root),one=w.createRoom('甲').id,two=w.createRoom('乙').id,keep=w.createRoom('保留').id;
        const [demo]=await w.addDemos(one,[args[0]]);
        const sessions=[];
        for(const room of [one,two,keep]) {
          const id=await a.create({title:'历史会话',startedAt:'2026-12-01T00:00:00.000Z'});
          w.bindSession(id,room,[demo]);
          await a.finish(id,{schemaVersion:4,demoId:'访谈原型',startedAt:'2026-12-01T00:00:00.000Z',events:[]});
          sessions.push(id);
        }
        w.setDefaultRoom(one);
        return {one,two,keep,sessions,demo:demo.id};
        """,[input.path])
        let one = string(fixture,"one"), two = string(fixture,"two"), keep = string(fixture,"keep")
        let sessions = try XCTUnwrap(fixture["sessions"] as? [String])
        let store = try StudioStore(root:temp)
        XCTAssertEqual(try store.getDefaultRoom(),one)
        XCTAssertThrowsError(try store.setDefaultRoom("quick"))
        XCTAssertThrowsError(try store.setDefaultRoom(uid()))
        try store.setDefaultRoom(two)
        _ = try node("""
        const {w}=storage(root);
        assert.equal(w.getDefaultRoom(),args[0]);
        w.setDefaultRoom(null);
        return {};
        """,[two])
        XCTAssertNil(try store.getDefaultRoom())
        try store.setDefaultRoom(two)
        for invalid in [[],[one,"quick"],[one,"invalid"],[one,uid()]] {
            XCTAssertThrowsError(try store.deleteRooms(invalid))
        }
        XCTAssertEqual(try store.listRooms().map { string($0,"id") },[one,two,keep])
        XCTAssertEqual(try store.sessionInfo(sessions[0])["roomId"] as? String,one)
        try store.deleteRooms([one,two,one])
        _ = try node("""
        const {w,a}=storage(root),[keep,demo,...sessions]=args;
        assert.equal(w.getDefaultRoom(),null);
        assert.deepEqual(w.listRooms().map(r=>r.id),[keep]);
        for(const [index,id] of sessions.entries()) {
          const session=await a.open(id);
          assert.equal(session.roomId,index===2?keep:null);
          assert.equal(session.demos[0].id,demo);
          assert.equal(session.demos[0].available,true);
        }
        w.setDefaultRoom(keep);
        w.deleteRoom(keep);
        return {};
        """,[keep,string(fixture,"demo")]+sessions)
        XCTAssertNil(try store.getDefaultRoom())
        XCTAssertTrue(try store.listRooms().isEmpty)
        XCTAssertTrue(try store.sessionInfo(sessions[2])["roomId"] is NSNull)
    }

    func testDemoBatchTransferOrderingAndRemovalInteroperateWithElectron() throws {
        let bundle = try directory("bundle"), revision = try directory("revision")
        for (folder,entries) in [(bundle,["a","b"]),(revision,["a"])] {
            let catalog = entries.map { ["id":$0,"htmlPath":$0+".html"] }
            try jsonData(catalog).write(to:child(folder,"catalog.json"))
            for id in entries { try Data("<title>\(id) \(folder.lastPathComponent)</title>".utf8).write(to:child(folder,id+".html")) }
        }
        let fixture = try node("""
        const {w}=storage(root), source=w.createRoom('来源').id, target=w.createRoom('接收').id;
        const [a,b,c]=await w.addDemos(source,args);
        const [retained,second]=await w.addDemos(target,[args[0]]);
        w.removeDemo(target,second.id);
        w.renameDemo(target,retained.id,'目标别名');
        w.reorderDemos(source,[c.id,c.id]);
        const session=require('node:crypto').randomUUID();
        w.bindSession(session,source,[a,b,c],'recorded');
        return {source,target,a:a.id,b:b.id,c:c.id,retained:retained.id,session};
        """,[bundle.path,revision.path])
        let a = string(fixture,"a"), b = string(fixture,"b"), c = string(fixture,"c")
        let source = string(fixture,"source"), target = string(fixture,"target"), kept = string(fixture,"retained")
        let store = try StudioStore(root:temp)
        let demoIDs: ([JSONObject]) -> [String] = { $0.map { string($0,"id") } }
        XCTAssertEqual(try demoIDs(list(store.room(source),"demos")),[c,a,b])
        XCTAssertThrowsError(try store.reorderDemos(source,orderedIds:[b,uid()]))
        XCTAssertThrowsError(try store.removeDemos(source,demoIds:[]))
        XCTAssertThrowsError(try store.removeDemos(source,demoIds:[a," "]))
        XCTAssertEqual(try demoIDs(list(store.reorderDemos(source,orderedIds:[b,b]),"demos")),[b,c,a])
        XCTAssertThrowsError(try store.transferDemos(source,to:source,demoIds:[b],mode:"copy"))
        XCTAssertThrowsError(try store.transferDemos(source,to:target,demoIds:[b,uid()],mode:"move"))
        XCTAssertThrowsError(try store.transferDemos(source,to:target,demoIds:[b],mode:"combine"))
        XCTAssertNil(try store.transferDemos(source,to:target,demoIds:[a,b,b],mode:"copy"))
        let copied = try list(store.room(target),"demos")
        XCTAssertEqual(copied.map { string($0,"entryId") },["a","b"])
        XCTAssertEqual(string(copied[0],"id"),kept)
        XCTAssertEqual(string(copied[0],"alias"),"目标别名")
        let newID = string(copied[1],"id")
        XCTAssertFalse([a,b,c].contains(newID))
        let suggested = uid()
        try store.bindSession(suggested,roomId:target,demos:[copied[1]])
        XCTAssertEqual(try store.suggestedDirectory([suggested])?.path,temp.path)
        _ = try node("""
        const {w}=storage(root),[source,target,a,b,c,kept,copy]=args;
        const ids=room=>w.listRooms().find(r=>r.id===room).demos.map(d=>d.id);
        assert.deepEqual(ids(source),[b,c,a]);
        assert.deepEqual(ids(target),[kept,copy]);
        w.transferDemos(source,target,[a,c],'move');
        assert.deepEqual(ids(source),[b]);
        assert.deepEqual(ids(target).slice(0,2),[kept,copy]);
        w.removeDemos(target,[copy]);
        return {};
        """,[source,target,a,b,c,kept,newID])
        let targetDemos = try list(store.room(target),"demos")
        XCTAssertEqual(targetDemos.map { string($0,"entryId") },["a","a"])
        XCTAssertNotEqual(string(targetDemos[0],"versionId"),string(targetDemos[1],"versionId"))
        XCTAssertTrue(try list(store.removeDemos(source,demoIds:[b]),"demos").isEmpty)
        let history = try store.sessionInfo(string(fixture,"session"))
        XCTAssertEqual(history["roomId"] as? String,source)
        XCTAssertEqual(demoIDs(list(history,"demos")),[a,b,c])
        XCTAssertTrue(list(history,"demos").allSatisfy { $0["available"] as? Bool == true })
    }

    func testTransientDemoTransfersShareDeduplicationAndDoNotPersistQuickDemos() throws {
        let store = try StudioStore(root:temp)
        let aFile = child(try directory("sources"),"a.html"), bFile = child(aFile.deletingLastPathComponent(),"b.html")
        try Data("<title>甲</title>".utf8).write(to:aFile)
        try Data("<title>乙</title>".utf8).write(to:bFile)
        let source = string(try store.createRoom("来源"),"id"), target = string(try store.createRoom("接收"),"id")
        let batch = try store.importDemos([aFile,bFile],roomId:source)
        let quick = try store.importDemos([aFile])
        let ids = batch.map { string($0,"id") }
        let copied = try XCTUnwrap(store.transferDemos(source,to:nil,demoIds:ids,mode:"move",quickDemos:quick))
        XCTAssertEqual(string(copied[0],"id"),string(quick[0],"id"))
        XCTAssertEqual(string(copied[1],"versionId"),string(batch[1],"versionId"))
        XCTAssertNotEqual(string(copied[1],"id"),ids[1])
        XCTAssertTrue(try list(store.room(source),"demos").isEmpty)
        let reordered = try StudioStore.reorderDemoRefs(copied,orderedIds:[string(copied[1],"id")])
        let orderedIDs = reordered.map { string($0,"id") }
        XCTAssertEqual(orderedIDs,[string(copied[1],"id"),string(copied[0],"id")])
        XCTAssertNil(try store.transferDemos(nil,to:target,demoIds:orderedIDs,mode:"copy",quickDemos:reordered))
        let remaining = try XCTUnwrap(store.transferDemos(nil,to:target,demoIds:orderedIDs,mode:"move",quickDemos:reordered))
        XCTAssertTrue(remaining.isEmpty)
        XCTAssertEqual(try list(store.room(target),"demos").map { string($0,"alias") },["乙","甲"])
        XCTAssertTrue(try list(store.room(nil),"demos").isEmpty)
    }

    func testSnapshotFolderExportSummaryAndPlainNote() throws {
        let store = try StudioStore(root:child(temp,"profile"))
        let source = try directory("prototype")
        let html = Data("<!doctype html><title>冻结原型</title><script src='app.js'></script>".utf8)
        let script = Data("document.body.dataset.demo='original'".utf8)
        try html.write(to:child(source,"index.html"))
        try script.write(to:child(source,"app.js"))
        let demo = try XCTUnwrap(try store.importDemos([source]).first)
        let version = string(demo,"versionId")
        let folder = try store.demoSnapshotFolder(version)
        XCTAssertEqual(folder.path,child(store.versionsRoot,version+"/files").path)
        XCTAssertThrowsError(try store.demoSnapshotFolder("../outside"))
        XCTAssertThrowsError(try store.demoSnapshotFolder(String(repeating:"0",count:64)))
        XCTAssertThrowsError(try store.exportDemoSnapshot(version,alias:"原型",to:folder))
        let destination = try directory("export")
        let exported = try store.exportDemoSnapshot(version,alias:"冻结/原型",to:destination)
        let second = try store.exportDemoSnapshot(version,alias:"冻结/原型",to:destination)
        XCTAssertNotEqual(string(exported,"folder"),string(second,"folder"))
        let exportedFolder = child(destination,string(exported,"folder"))
        XCTAssertEqual(try Set(FileManager.default.contentsOfDirectory(atPath:exportedFolder.path)),["app.js","index.html"])
        XCTAssertEqual(try Data(contentsOf:child(exportedFolder,"index.html")),html)
        try Data().write(to:child(exportedFolder,"app.js"))
        XCTAssertEqual(try Data(contentsOf:child(folder,"app.js")),script)

        let first = try store.beginSession(roomId:nil,name:"第一场",entry:demo,startedAt:start).id
        let linked = try store.beginSession(roomId:nil,name:"第二场",entry:demo,startedAt:start).id
        let unlinked = try store.beginSession(roomId:nil,name:"第三场",entry:demo,startedAt:start).id
        var missing = demo
        missing["id"] = UUID().uuidString.lowercased()
        missing["versionId"] = String(repeating:"f",count:64)
        try store.bindSession(first,roomId:nil,demos:[demo,missing],provenance:"associated")
        try store.bindSession(unlinked,roomId:nil,demos:[],provenance:nil)
        let raw: JSONObject = ["schemaVersion":4,"demoId":"原型","startedAt":start,"events":[]]
        for id in [first,linked,unlinked] { try store.finishSession(id,report:raw) }
        let summary = try store.sessionExportSummary([first,linked,unlinked,first])
        XCTAssertEqual(summary.compactMapValues { $0 as? Int },["sessionCount":3,"versionCount":1,"prototypeBytes":html.count+script.count,
            "perSessionPrototypeBytes":2*(html.count+script.count),"unlinkedCount":1,"missingVersionCount":1])
        XCTAssertEqual(string(summary,"suggestedFolderName"),archiveFolderName(3,title:nil,roomName:nil))
        let note = child(try store.sessionFolder(first),"关联原型说明.txt")
        let content = try String(contentsOf:note,encoding:.utf8)
        for text in ["录制后补充关联","冻结原型",String(version.prefix(8)),version,"index.html","作战室/versions/"+version+"/files"] {
            XCTAssertTrue(content.contains(text),text)
        }
        let outside = child(temp,"outside.txt")
        try Data("outside".utf8).write(to:outside)
        try FileManager.default.removeItem(at:note)
        try FileManager.default.createSymbolicLink(at:note,withDestinationURL:outside)
        _ = try store.sessionFolder(first)
        XCTAssertEqual(try kind(info(note)),S_IFREG)
        XCTAssertEqual(try info(note).st_nlink,1)
        XCTAssertEqual(try String(contentsOf:outside,encoding:.utf8),"outside")
        let archiveRoot = try directory("archive")
        XCTAssertEqual(try store.exportSessions([first,linked,unlinked],to:archiveRoot)["exportedVersions"] as? Int,1)
        let archive = try XCTUnwrap(FileManager.default.contentsOfDirectory(at:archiveRoot,includingPropertiesForKeys:nil).first)
        for session in try FileManager.default.contentsOfDirectory(at:child(archive,"访谈记录"),includingPropertiesForKeys:nil) {
            XCTAssertEqual(try Set(FileManager.default.contentsOfDirectory(atPath:session.path)),["截图","session.json","行为报告.md","关联原型说明.txt"])
        }
        let moved = child(temp,"displaced")
        try FileManager.default.moveItem(at:folder,to:moved)
        try FileManager.default.createSymbolicLink(at:folder,withDestinationURL:moved)
        XCTAssertThrowsError(try store.demoSnapshotFolder(version))
        XCTAssertThrowsError(try store.exportDemoSnapshot(version,alias:"原型",to:destination))
        XCTAssertEqual(try store.sessionExportSummary([first])["missingVersionCount"] as? Int,2)
    }

    func testMobileArchivesExportRedactedAndRoundTripWithElectronAndRejectTampered() throws {
        let store = try StudioStore(root:child(temp,"profile"))
        let invalidZip = child(temp,"broken.drsession")
        try Data("not-a-zip".utf8).write(to:invalidZip)
        XCTAssertThrowsError(try store.importSessions(invalidZip))
        let invalidPortable = try directory("collection/shared")
        try jsonData(["format":"demo-recorder-studio","version":1,"mobileExtensionVersion":99,"rooms":[],"sessions":[],"versions":[]]).write(to:child(invalidPortable,"studio-archive.json"))
        XCTAssertThrowsError(try store.importSessions(invalidPortable))

        let demo = child(try directory("demo"),"index.html")
        try Data("<title>Demo</title>".utf8).write(to:demo)
        let ref = try XCTUnwrap(try store.importDemos([demo]).first)
        let sessionID = UUID().uuidString.lowercased()
        let report: JSONObject = [
            "schemaVersion": 4, "demoId": ref["entryId"]!, "sessionTitle": "手机访谈-001",
            "startedAt": start, "endedAt": "2026-12-02T00:01:00.000Z",
            "events": [
                ["type":"activate","at":1764633601000,"via":"touch","target":"开始","view":"首页","viewportW":390,"viewportH":844,"demoKey":ref["id"]!],
                ["type":"input","at":1764633602000,"via":"touch","target":"输入框","view":"首页","viewportW":390,"viewportH":844,"demoKey":ref["id"]!]
            ]
        ]
        let trace: JSONObject = [
            "version": 1, "sessionId": sessionID, "allowSampleInputs": true,
            "device": ["dpr": 2, "orientation": "portrait", "safeArea": [0, 0, 0, 0]],
            "steps": [
                ["index": 0, "type": "activate", "dpr": 2],
                ["index": 1, "type": "input", "dpr": 2, "inputMeta": ["kind": "text", "length": 4, "sample": "ABCD"]]
            ],
            "interruptions": []
        ]
        try store.commitMobile(id: sessionID, report: report, trace: trace, roomId: nil, demos: [ref], provenance: "recorded")
        XCTAssertTrue(try store.writeFrame(sessionID, index: 0, data: png, reconstructed: true))
        XCTAssertTrue(try store.writeFrame(sessionID, index: 1, data: png, reconstructed: true))

        let opened = try store.openSession(sessionID)
        XCTAssertEqual(opened["shareOmitFrom"] as? Int, 1)
        let summary = try store.sessionExportSummary([sessionID])
        XCTAssertEqual(summary["sessionCount"] as? Int, 1)
        XCTAssertEqual(summary["versionCount"] as? Int, 1)

        let destination = try directory("share")
        let exported = try store.exportSessions([sessionID], to: destination, includeDemos: true)
        XCTAssertEqual(exported["exported"] as? Int, 1)
        let archiveFolder = try XCTUnwrap(FileManager.default.contentsOfDirectory(at: destination, includingPropertiesForKeys: nil).first)
        let manifest = try jsonObject(Data(contentsOf: child(archiveFolder, "studio-archive.json")))
        XCTAssertEqual(manifest["mobileExtensionVersion"] as? Int, 1)
        XCTAssertEqual(string(list(manifest,"sessions")[0],"folder"),".")
        XCTAssertEqual(try files.contentsOfDirectory(atPath:child(archiveFolder,"截图").path),["step-01-unknown.reconstructed.png"])
        let markdown = try String(contentsOf:child(archiveFolder,"行为报告.md"),encoding:.utf8)
        XCTAssertTrue(markdown.contains("分享时已隐藏可能含模拟输入的画面"))
        XCTAssertFalse(markdown.contains("ABCD"))
        let traceBytes = try Data(contentsOf:child(archiveFolder,MobileTrace.filename))
        XCTAssertEqual(sha(traceBytes),string(list(manifest,"sessions")[0],"traceDigest"))
        XCTAssertFalse(String(decoding:traceBytes,as:UTF8.self).contains("ABCD"))

        // Import exported mobile archive into a fresh Native profile and verify privacy redaction (step 1 frame & sample stripped).
        let second = try StudioStore(root: child(temp, "profile-second"))
        let imported = try second.importSessions(archiveFolder)
        XCTAssertEqual(imported["imported"] as? Int, 1)
        XCTAssertEqual(imported["mobileIds"] as? [String], [sessionID])
        let restored = try second.openSession(sessionID)
        XCTAssertNil(restored["shareOmitFrom"])
        XCTAssertEqual(restored["frames"] as? [Int], [0])
        let restoredSteps = ((restored["mobileTrace"] as? JSONObject)?["steps"] as? [JSONObject]) ?? []
        XCTAssertNil((restoredSteps.last?["inputMeta"] as? JSONObject)?["sample"])

        // Also verify Electron can import Native's exported mobile archive without error!
        let electronCheck = try node("""
        const {a}=storage(p.join(root,'electron-mobile'));
        const res=await a.importFolder(args[0]);
        const opened=await a.open(args[1]);
        return {res, frames:opened.frames, hasTrace:!!opened.mobileTrace, sample:opened.mobileTrace?.steps?.[1]?.inputMeta?.sample ?? null};
        """, [archiveFolder.path, sessionID])
        XCTAssertEqual((electronCheck["res"] as? JSONObject)?["imported"] as? Int, 1)
        XCTAssertEqual(electronCheck["frames"] as? [Int], [0])
        XCTAssertEqual(electronCheck["hasTrace"] as? Bool, true)
        XCTAssertTrue(electronCheck["sample"] is NSNull)
    }

    func directory(_ name: String) throws -> URL {
        let url = temp.appendingPathComponent(name,isDirectory:true)
        try FileManager.default.createDirectory(at:url,withIntermediateDirectories:true)
        return url
    }
    @discardableResult
    func runTool(_ binary: String, _ arguments: [String]) throws -> Data {
        let task = Process(), out = Pipe(), err = Pipe()
        task.executableURL = URL(fileURLWithPath:binary)
        task.currentDirectoryURL = repo
        task.arguments = arguments
        task.standardOutput = out
        task.standardError = err
        try task.run()
        let output = out.fileHandleForReading.readDataToEndOfFile()
        let error = err.fileHandleForReading.readDataToEndOfFile()
        task.waitUntilExit()
        if task.terminationStatus != 0 { throw NSError(domain:"interop",code:Int(task.terminationStatus),userInfo:[NSLocalizedDescriptionKey:String(decoding:error,as:UTF8.self)]) }
        return output
    }
    // Both sides execute the actual stable Electron persistence modules in a
    // temporary userData. Node is a test fixture generator, never an app dependency.
    func node(_ script: String, _ args: [String] = []) throws -> JSONObject {
        let bootstrap = """
        const p=require('node:path'),fs=require('node:fs/promises'),assert=require('node:assert/strict');
        const {createWorkspaces}=require('./src/workspaces.cjs'),{createArchive}=require('./src/archive.cjs');
        const {normalizeReport,toMarkdown}=require('./src/report.cjs');
        const [root,...args]=process.argv.slice(1);
        function storage(at){const w=createWorkspaces(p.join(at,'作战室'));return {w,a:createArchive(p.join(at,'访谈会话'),w)}}
        (async()=>{\(script)})().then(result=>process.stdout.write(JSON.stringify(result))).catch(e=>{console.error(e);process.exitCode=1});
        """
        return try jsonObject(runTool("/usr/bin/env",["node","-e",bootstrap,temp.path]+args))
    }
    func testElectronDatabaseAndPortableArchivesInBothDirections() throws {
        let demo = try directory("picked/assets/lazy").deletingLastPathComponent().deletingLastPathComponent()
        let entry = child(demo,"index.html")
        try Data("<!doctype html><title>原型 &amp; 详情</title><script src='main.js'></script>".utf8).write(to:entry)
        try Data("import('./assets/lazy/模块.js')".utf8).write(to:child(demo,"main.js"))
        try Data("console.log('local')".utf8).write(to:child(demo,"assets/lazy/模块.js"))
        try Data("ignore".utf8).write(to:child(demo,"private.txt"))
        let electronData = try directory("electron"), exports = try directory("electron-share")
        let fixture = try node("""
        const {w,a}=storage(args[0]),room=w.createRoom('产品组'),[demo]=await w.addDemos(room.id,[args[1]]);
        const startedAt='2026-12-01T00:00:00.000Z',e={at:Date.parse(startedAt)+300,type:'activate',via:'mouse',view:'演示页面',target:'详情',result:''};
        const {id,title}=await w.beginSession(room.id,'产品组',title=>a.create({title,entryId:demo.entryId,startedAt}));
        const burst={...e,demoKey:demo.id,repeatCount:4,burstMs:470,result:'连续点击 4 次 · 已选中'};
        w.bindSession(id,room.id,[demo]); const report=normalizeReport({schemaVersion:4,demoId:demo.alias,sessionTitle:title,startedAt,endedAt:startedAt,events:[burst,{...e,at:e.at+500},e]});
        const step=require('./src/desktop-trace.cjs').collectDesktopStep(0,burst,demo.versionId,{burstGapsMs:[120,150,200],burstDoubleClicks:[2]});
        await a.finish(id,report,{desktopSteps:[step]}); const png=Buffer.from(args[3],'base64');
        await a.putFrame(id,0,png);await a.putReconstructedFrame(id,1,png);
        await a.setPageHints(id,[{index:1,view:'详情',pageId:'page-1234abc',pageSource:'breadcrumb'}]);
        await a.setReplayIssues(id,[{start:2,end:2,reason:'无法核对'}]);
        await a.markLongshotExported(id,{at:startedAt,pages:1,missing:1});
        assert.equal((await a.exportFolders([id],args[2])).exported,1);
        return {id,room:room.id,version:demo.versionId,markdown:toMarkdown(report)};
        """,[electronData.path,entry.path,exports.path,png.base64EncodedString()])
        let id = string(fixture,"id"), version = string(fixture,"version"), roomID = string(fixture,"room")
        let store = try StudioStore(root:electronData)
        XCTAssertEqual(try store.listRooms().count,1)
        XCTAssertEqual(try store.listSessions().first?["frameCount"] as? Int,2)
        XCTAssertEqual(try store.openSession(id)["reconstructed"] as? [Int],[1])
        let saved = try store.openSession(id), report = try XCTUnwrap(saved["report"] as? JSONObject)
        let step = try XCTUnwrap(store.desktopReplayTrace(id,report:report).first)
        XCTAssertEqual(step["burstGapsMs"] as? [Int],[120,150,200])
        XCTAssertEqual(step["burstDoubleClicks"] as? [Int],[2])
        let burst = try XCTUnwrap(list(report,"events").first)
        for invalid in [[120,150,201],[470],[-1,271,200],[451,10,9]] {
            XCTAssertNil(DesktopTrace.step(0,event:burst,version:version,raw:["burstGapsMs":invalid]))
        }
        XCTAssertNil(DesktopTrace.step(0,event:burst,version:version,raw:["burstGapsMs":[true,269,200] as [Any]]))
        XCTAssertNil(DesktopTrace.step(0,event:burst,version:version,raw:["burstGapsMs":[120,150,200],"burstDoubleClicks":[2,2]])?["burstDoubleClicks"])
        let markdown = try StudioReport.markdown(report)
        XCTAssertEqual(markdown,fixture["markdown"] as? String)
        XCTAssertTrue(markdown.contains("连续点击 4 次（0.47 秒） | 鼠标 | 详情 | 已选中"))
        XCTAssertEqual(markdown.components(separatedBy:"连续点击 4 次").count,2)
        func assertBurst(in report: JSONObject) {
            XCTAssertEqual(report["schemaVersion"] as? Int,4)
            XCTAssertEqual(list(report,"events").first?["repeatCount"] as? Int,4)
            XCTAssertEqual(list(report,"events").first?["burstMs"] as? Int,470)
            XCTAssertNil(list(report,"events").last?["repeatCount"])
            XCTAssertNil(list(report,"events").last?["burstMs"])
        }
        assertBurst(in: report)
        XCTAssertEqual(try StudioReport.eventsWithHints(saved)[1]["view"] as? String,"详情")
        XCTAssertEqual(list(saved,"replayIssues").first?["reason"] as? String,"无法核对")
        XCTAssertEqual(try store.frame(id,index:1)?.data,png)
        XCTAssertEqual(try store.importDemos([entry]).first?["versionId"] as? String,version)
        XCTAssertEqual(try store.snapshotEntries(version).first?["title"] as? String,"原型 & 详情")
        XCTAssertThrowsError(try store.snapshotData(version,path:"private.txt"))
        let recipient = try StudioStore(root:directory("native"))
        let imported = try recipient.importSessions(exports)
        XCTAssertEqual(imported["imported"] as? Int,1)
        XCTAssertEqual(imported["addedFrames"] as? Int,2)
        XCTAssertEqual(imported["failed"] as? Int,0)
        XCTAssertEqual(try recipient.importSessions(exports)["skipped"] as? Int,1)
        let received = try recipient.openSession(id)
        XCTAssertTrue(recipient.desktopReplayTrace(id,report:report).isEmpty)
        assertBurst(in: try XCTUnwrap(received["report"] as? JSONObject))
        XCTAssertEqual(list(received,"demos").first?["available"] as? Bool,true)
        XCTAssertEqual(received["roomId"] as? String,roomID)
        let native = try recipient.beginSession(roomId:roomID,name:"",entry:try XCTUnwrap(list(received,"demos").first),startedAt:start)
        XCTAssertEqual(native.title,"产品组-002")
        XCTAssertEqual(try recipient.listSessions().count,1)
        XCTAssertTrue(try recipient.writeFrame(native.id,index:0,data:png,reconstructed:true))
        XCTAssertTrue(try recipient.writeFrame(native.id,index:0,data:png))
        XCTAssertFalse(try recipient.writeFrame(native.id,index:0,data:png))
        XCTAssertFalse(try recipient.writeFrame(native.id,index:0,data:png,reconstructed:true))
        var next = report
        next["sessionTitle"] = native.title
        try recipient.finishSession(native.id,report:next,desktopSteps:[step])
        try recipient.finishSession(native.id,report:next)
        var different = next
        different["events"] = []
        XCTAssertThrowsError(try recipient.finishSession(native.id,report:different))
        _ = try recipient.renameSession(native.id,title:"访谈 A/B")
        let nativeShare = try directory("native-share")
        XCTAssertEqual(try recipient.exportSessions([id,native.id],to:nativeShare)["failed"] as? Int,0)
        let remote = try node("""
        const {w,a}=storage(args[0]),r=await a.open(args[1]);assert.equal(r.title,'访谈 A/B');assert.equal(r.report.sessionTitle,r.title);
        const trace=await a.desktopReplayTrace(args[1],r.report);
        assert.deepEqual(trace.steps[0].burstGapsMs,[120,150,200]);assert.deepEqual(trace.steps[0].burstDoubleClicks,[2]);
        assert.deepEqual(r.frames,[0]);assert.deepEqual(r.reconstructed,[]);assert.equal(w.getNaming(args[2]).nextNumber,3);
        const pack=await w.openPack(r.demos[0].versionId);assert.equal(String(await pack.read('assets/lazy/模块.js')),"console.log('local')");
        const {a:reader}=storage(p.join(root,'second-electron')),stats=await reader.importFolder(args[3]);
        const restored=await reader.open(args[4]);assert.equal(restored.replayIssues[0].reason,'无法核对');assert.deepEqual(restored.reconstructed,[1]);
        assert.equal(await reader.desktopReplayTrace(args[1],(await reader.open(args[1])).report),null);
        for (const {report} of [restored,await reader.open(args[1])]) {
          assert.equal(report.schemaVersion,4);assert.equal(report.events[0].repeatCount,4);assert.equal(report.events[0].burstMs,470);
          assert.ok(!Object.hasOwn(report.events[1],'repeatCount') && !Object.hasOwn(report.events[1],'burstMs'));
        }
        return stats;
        """,[recipient.root.path,native.id,roomID,nativeShare.path,id])
        XCTAssertEqual(remote["imported"] as? Int,2)
        XCTAssertEqual(remote["addedFrames"] as? Int,3)
        XCTAssertEqual(remote["failed"] as? Int,0)
        try recipient.moveSessions([id],roomId:nil)
        XCTAssertTrue(try recipient.openSession(id)["roomId"] is NSNull)
        try recipient.deleteRoom(roomID)
        XCTAssertTrue(try recipient.listRooms().isEmpty)
        XCTAssertEqual(try recipient.deleteSessions([native.id,"../other"])["deleted"] as? Int,1)
        XCTAssertEqual(try recipient.listSessions().count,1)
    }

    func testQuickSuggestionUsesActiveDemoUntilAnExplicitPrefixIsSaved() throws {
        let store = try StudioStore(root:child(temp,"profile"))
        let input = child(try directory("demo"),"index.html")
        try Data("<title>落地版 A/B</title>".utf8).write(to:input)
        let demo = try XCTUnwrap(try store.importDemos([input]).first)
        let alias = string(demo,"alias")
        XCTAssertEqual(try store.suggestedTitle(nil),"访谈-001")
        XCTAssertEqual(try store.suggestedTitle(nil,activeDemoAlias:alias),"落地版 A-B-001")
        let initial = try store.beginSession(roomId:nil,name:"落地版 A-B-001",entry:demo,startedAt:start)
        XCTAssertEqual(initial.title,"落地版 A-B-001")
        XCTAssertEqual(try store.getNaming(nil).prefix,"访谈")
        XCTAssertEqual(try store.suggestedTitle(nil,activeDemoAlias:"新原型"),"新原型-002")
        let chosen = try store.reserveSessionTitle(roomId:nil,name:"手动填写-002",activeDemoAlias:"新原型") { _ in uid() }
        XCTAssertEqual(chosen.title,"手动填写-002")
        let reopened = try StudioStore(root:store.root)
        XCTAssertEqual(try reopened.suggestedTitle(nil,activeDemoAlias:"任意原型"),"手动填写-003")
        let room = try store.createRoom("指定作战室")
        XCTAssertEqual(try store.suggestedTitle(string(room,"id"),activeDemoAlias:"任意原型"),"指定作战室-001")
        XCTAssertEqual(archiveName(" ..Cafe\u{0301} / Demo.1.. "),"Café - Demo.1")
        XCTAssertEqual(archiveName("CON.txt"),"_CON.txt")
        XCTAssertEqual(archiveName("..",fallback:"原型"),"原型")
        XCTAssertLessThanOrEqual(archiveName(String(repeating:"𠀀",count:100)).utf8.count,232)
        let date = try XCTUnwrap(Calendar.current.date(from:DateComponents(year:2026,month:12,day:8,hour:0,minute:1)))
        let longName = archiveFolderName(2,title:nil,roomName:String(repeating:"𠀀",count:100),date:date)
        XCTAssertTrue(longName.hasSuffix("-2026-12-08"))
        XCTAssertEqual(archiveName(longName),longName)
    }

    func testReadableArchiveLayoutsInteroperateWithElectronAndStandaloneSession() throws {
        let store = try StudioStore(root:child(temp,"origin"))
        let room = try store.createRoom("1202/测试"), roomID = string(room,"id")
        let demos = try ["甲","乙"].map { name -> JSONObject in
            let url = child(try directory(name),"index.html")
            try Data("<title>原型 \(name)</title><button>确定</button>".utf8).write(to:url)
            let demo = try XCTUnwrap(try store.importDemos([url],roomId:roomID).first)
            return demo
        }
        let title = "会话 A/B.1", leaf = "会话 A-B.1", alias = "落地/版 v.1", prototype = "落地-版 v.1"
        let version = string(demos[0],"versionId"), otherVersion = string(demos[1],"versionId")
        let ids = try [demos,[demos[0]]].map { linked -> String in
            let draft = try store.beginSession(roomId:roomID,name:"旧名称",entry:linked[0],startedAt:start)
            try store.bindSession(draft.id,roomId:roomID,demos:linked)
            try store.finishSession(draft.id,report:["schemaVersion":4,"demoId":"原型","startedAt":start,"events":
                [["type":"activate","at":1764547200000,"view":"概览","target":"确定","demoKey":demos[0]["id"]!]]])
            XCTAssertTrue(try store.writeFrame(draft.id,index:0,data:png,reconstructed:linked.count == 2))
            _ = try store.renameSession(draft.id,title:title)
            return draft.id
        }
        for demo in demos { try store.renameDemo(string(demo,"id"),roomId:roomID,alias:alias) }
        let summary = try store.sessionExportSummary(ids)
        XCTAssertEqual(string(summary,"suggestedFolderName"),archiveFolderName(2,title:nil,roomName:string(room,"name")))
        XCTAssertGreaterThan(summary["perSessionPrototypeBytes"] as? Int ?? 0,summary["prototypeBytes"] as? Int ?? 0)
        XCTAssertEqual(string(try store.sessionExportSummary([ids[0]]),"suggestedFolderName"),leaf)

        for layout in ["single","shared","per-session"] {
            let selection = layout == "single" ? [ids[0]] : ids
            let to = try directory("out-"+layout), forwarded = try directory("forwarded-"+layout)
            let expectedName = layout == "single" ? leaf : "交付 "+layout
            if layout == "single" { try ensureDirectory(child(to,leaf)) }
            let result = try store.exportSessions(selection,to:to,folderName:layout == "single" ? nil : expectedName,demoLayout:layout)
            XCTAssertEqual(result["exported"] as? Int,selection.count)
            XCTAssertEqual(result["exportedVersions"] as? Int,2)
            let root = child(to,expectedName+(layout == "single" ? " (2)" : ""))
            let manifest = try jsonObject(Data(contentsOf:child(root,"studio-archive.json")))
            let sessions = list(manifest,"sessions"), prefix = layout == "shared" ? "访谈记录/" : ""
            XCTAssertEqual(string(manifest,"demoLayout"),layout)
            XCTAssertEqual(sessions.map { string($0,"folder") },layout == "single" ? ["."] : [prefix+leaf,prefix+leaf+" (2)"])
            let session = layout == "single" ? root : child(root,string(sessions[0],"folder"))
            let report = try jsonObject(Data(contentsOf:child(session,"session.json")))
            XCTAssertEqual(string(report,"sessionTitle"),title)
            XCTAssertTrue(try String(contentsOf:child(session,"行为报告.md"),encoding:.utf8).hasPrefix("# "+title+" · 行为报告"))
            XCTAssertTrue(try String(contentsOf:child(session,"行为报告.md"),encoding:.utf8).contains("确定"))
            let metadata = layout == "per-session" ? sessions[0] : manifest
            let sources = try XCTUnwrap(metadata["versionSources"] as? [String:JSONObject])
            let protoRoot = layout == "per-session" ? session : root
            XCTAssertEqual(sources[version]?["files"] as? String,"原型/"+prototype)
            XCTAssertEqual(sources[otherVersion]?["files"] as? String,"原型/"+prototype+" (v2)")
            for (id,source) in sources {
                XCTAssertEqual(try sha(Data(contentsOf:child(protoRoot,string(source,"manifest")))),id)
                XCTAssertTrue(files.fileExists(atPath:child(protoRoot,string(source,"files")+"/index.html").path))
            }
            if layout == "shared" {
                let note = try String(contentsOf:child(session,"关联原型说明.txt"),encoding:.utf8)
                XCTAssertTrue(note.contains("../../原型/"+prototype))
                XCTAssertTrue(note.contains(version.prefix(8)))
            }
            let second = try StudioStore(root:directory("import-"+layout))
            let imported = try second.importSessions(root)
            XCTAssertEqual(imported["imported"] as? Int,selection.count)
            XCTAssertEqual(imported["skipped"] as? Int,0)
            XCTAssertEqual(imported["addedFrames"] as? Int,selection.count)
            XCTAssertEqual(try second.openSession(ids[0])["reconstructed"] as? [Int],[0])

            let interop = try node("""
            const [bundle,out,layout,...ids]=args, {a}=storage(p.join(root,'electron-'+layout));
            const manifest=JSON.parse(await fs.readFile(p.join(bundle,'studio-archive.json')));
            const imported=await a.importFolder(bundle);
            assert.equal(imported.imported,ids.length);assert.equal(imported.skipped,0);assert.equal(imported.addedFrames,ids.length);
            assert.equal((await a.open(ids[0])).report.sessionTitle,'会话 A/B.1');
            const sent=await a.exportFolders(ids,out,{demoLayout:layout,folderName:'已转发'});
            assert.equal(sent.exported,ids.length);
            if(layout==='per-session'){
              const split=p.join(root,'split-native'),{a:reader}=storage(p.join(root,'electron-split'));
              await fs.cp(p.join(bundle,manifest.sessions[0].folder),split,{recursive:true});
              const result=await reader.importFolder(split);
              assert.equal(result.imported,1);assert.equal((await reader.open(ids[0])).demos.filter(d=>d.available).length,2);
            }
            return sent;
            """,[root.path,forwarded.path,layout]+selection)
            XCTAssertEqual(interop["exportedVersions"] as? Int,2)
            let nodeBundle = child(forwarded,"已转发"), nodeRecipient = try StudioStore(root:directory("node-import-"+layout))
            XCTAssertEqual(try nodeRecipient.importSessions(nodeBundle)["imported"] as? Int,selection.count)
            XCTAssertEqual(try nodeRecipient.openSession(ids[0])["reconstructed"] as? [Int],[0])
            if layout == "per-session" {
                let nodeManifest = try jsonObject(Data(contentsOf:child(nodeBundle,"studio-archive.json")))
                let standalone = child(temp,"split-electron")
                try files.moveItem(at:child(nodeBundle,string(list(nodeManifest,"sessions")[0],"folder")),to:standalone)
                let reader = try StudioStore(root:directory("import-split"))
                XCTAssertEqual(try reader.importSessions(standalone)["imported"] as? Int,1)
                XCTAssertEqual(try list(reader.openSession(ids[0]),"demos").filter { $0["available"] as? Bool == true }.count,2)
            }
        }
    }

    func testLegacyPortableV1WithOriginalPrototypeAndScreenshots() throws {
        let demo = child(try directory("demo"),"index.html")
        try Data("<title>旧归档原型</title>".utf8).write(to:demo)
        let destination = try directory("old-share")
        let fixture = try node("""
        const [dest,input,png]=args,{a,w}=storage(p.join(root,'legacy-origin'));
        const [demo]=await w.importDemos([input]),startedAt='2026-12-01T00:00:00.000Z';
        const id=await a.create({title:'旧归档',startedAt});w.bindSession(id,null,[demo]);
        const report=normalizeReport({schemaVersion:4,demoId:'Demo',startedAt,events:[{type:'activate',at:Date.parse(startedAt),view:'cart'}]});
        await a.finish(id,report);
        const version=demo.versionId,folder='旧归档-2026-12-01T00-00-00-abcd1234',session=p.join(dest,'sessions',folder);
        const crypto=require('node:crypto'),digest=crypto.createHash('sha256').update(JSON.stringify(report)).digest('hex');
        await fs.mkdir(p.join(session,'screenshots'),{recursive:true});
        await fs.writeFile(p.join(session,'screenshots','step-01-cart.png'),Buffer.from(png,'base64'));
        await fs.writeFile(p.join(session,'session.json'),JSON.stringify(report,null,2));
        await fs.cp(p.join(root,'legacy-origin','作战室','versions',version),p.join(dest,'demos',version),{recursive:true});
        const legacy={format:'demo-recorder-studio',version:1,versions:[version],rooms:[],sessions:[
          {id,title:'旧归档',folder,digest,roomId:null,provenance:'recorded',demos:[demo]}
        ]};
        await fs.writeFile(p.join(dest,'studio-archive.json'),JSON.stringify(legacy));
        const {a:reader}=storage(p.join(root,'legacy-received'));
        assert.equal((await reader.importFolder(dest)).addedFrames,1);
        return {id,version};
        """,[destination.path,demo.path,png.base64EncodedString()])
        let receiver = try StudioStore(root:directory("legacy-native"))
        let received = try receiver.importSessions(destination)
        XCTAssertEqual(received["imported"] as? Int,1)
        XCTAssertEqual(received["addedFrames"] as? Int,1)
        XCTAssertEqual(try receiver.frame(string(fixture,"id"),index:0)?.data,png)
        XCTAssertEqual(try receiver.snapshotData(string(fixture,"version"),path:"index.html"),Data("<title>旧归档原型</title>".utf8))
    }

    func testLegacyReportAndMarkdownSanitization() throws {
        let legacy: JSONObject = ["schemaVersion":3,"meta":["startTime":start,"endTime":start,"demoId":"sample-members"],
          "events":[["seq":9,"type":"tap","ts":240,"pointerType":"touch","page":["view":"members","historySnapshot":["members"],"subState":["private":"secret-value"]],
                     "target":["trackId":"members","label":"email@example.org"]]]]
        let source = try directory("older"), json = child(source,"session.json"), screenshots = try directory("older/screenshots")
        try jsonData(legacy).write(to:json); try png.write(to:child(screenshots,"step-09-members.png"))
        let store = try StudioStore(root:directory("store")), id = try store.importReport(json)
        let saved = try store.openSession(id), report = try XCTUnwrap(saved["report"] as? JSONObject)
        XCTAssertEqual(saved["frames"] as? [Int],[0])
        XCTAssertNotNil(try store.legacyReport(id))
        let data = try StudioReport.export(report,format:"json")
        let normalized = try StudioReport.normalize(jsonObject(data))
        XCTAssertEqual(try StudioReport.markdown(report),try StudioReport.markdown(normalized))
        XCTAssertFalse(String(decoding:data,as:UTF8.self).contains("secret-value"))
        XCTAssertFalse(String(decoding:data,as:UTF8.self).contains("email@"))
        let expected = try node("""
        const raw=JSON.parse(await fs.readFile(args[0])),report=normalizeReport(raw);
        const id=require('node:crypto').createHash('sha256').update(JSON.stringify(raw,(_,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.keys(x).sort().map(k=>[k,x[k]])):x)).digest('hex');
        return {id,md:toMarkdown(report),json:JSON.stringify(report,null,2)+'\\n'};
        """,[json.path])
        XCTAssertEqual(id,expected["id"] as? String)
        XCTAssertEqual(String(decoding:data,as:UTF8.self),expected["json"] as? String)
        XCTAssertEqual(try StudioReport.markdown(report),expected["md"] as? String)
        XCTAssertThrowsError(try StudioReport.normalize(["schemaVersion":4,"startedAt":"bad","events":[]]))
        XCTAssertThrowsError(try store.frame("../other",index:0))
        XCTAssertThrowsError(try store.writeFrame(id,index:30000,data:png))
        var bad = png
        bad[42] ^= 1
        XCTAssertThrowsError(try store.writeFrame(id,index:1,data:bad))
    }
    func testImporterDirectoryHTMLAndZIPBoundaries() throws {
        let disk = try directory("source"), store = try StudioStore(root:directory("data"))
        let file = child(disk,"index.html"), neighbour = child(disk,"private.js")
        try Data("<title>入口</title><script>let t='<script src=fake.js>'</script><script src='main.js'></script>".utf8).write(to:file)
        try Data("0".utf8).write(to:child(disk,"main.js")); try Data("private".utf8).write(to:neighbour)
        let single = try XCTUnwrap(store.importDemos([file]).first), version = string(single,"versionId")
        XCTAssertThrowsError(try store.snapshotData(version,path:"private.js"))
        let folder = try XCTUnwrap(store.importDemos([disk]).first)
        XCTAssertEqual(try store.snapshotData(string(folder,"versionId"),path:"private.js"),Data("private".utf8))
        try files.createSymbolicLink(at:child(disk,"alias"),withDestinationURL:neighbour)
        XCTAssertThrowsError(try store.importDemos([disk]))
        try files.createSymbolicLink(at:child(disk,"assets"),withDestinationURL:disk)
        XCTAssertThrowsError(try store.importDemos([file]))
        XCTAssertThrowsError(try store.snapshotData(version,path:"../private.js"))
        let remote = child(temp,"remote.html")
        try Data("<script src='https://invalid.example/app.js'></script>".utf8).write(to:remote)
        XCTAssertThrowsError(try store.importDemos([remote]))
        let script = #"""
        import pathlib, sys, zipfile, struct, zlib
        root=pathlib.Path(sys.argv[1])
        def write(name, resources):
            with zipfile.ZipFile(root/(name+'.zip'),'w',zipfile.ZIP_DEFLATED) as archive:
                for key,value in resources: archive.writestr(key,value)
        html='<title>页面</title><link rel="stylesheet" href="assets/test.css">'
        write('good',[('包/index.html',html),('包/assets/test.css','body{}'),('包/demo.json','{"id":"stable","htmlPath":"index.html","title":"别名","surface":"desktop"}')])
        old=zipfile.ZipInfo('alias.html')
        alt=b'\x01'+struct.pack('<I',zlib.crc32(b'alias.html'))+'中文入口.html'.encode()
        old.extra=struct.pack('<HH',0x7075,len(alt))+alt
        write('unicode',[(old,'<title>旧压缩包</title>')])
        write('traversal',[('index.html','<html/>'),('../escape','outside')])
        link=zipfile.ZipInfo('assets/sneaky'); link.create_system=3;link.external_attr=0o120777<<16
        write('symlink',[('index.html','<html/>'),(link,'../../outside')])
        write('conflict',[('index.html','<html/>'),('assets','file'),('assets/x.js','x')])
        write('duplicate',[('index.html','<html/>'),('index.html','<html/>')])
        write('corrupt',[('index.html',html)])
        f=root/'corrupt.zip';data=bytearray(f.read_bytes());n=data.index(b'PK\x01\x02');data[n+16]^=1;f.write_bytes(data)
        """#
        try runTool("/usr/bin/python3",["-c",script,temp.path])
        let zip = try XCTUnwrap(store.importDemos([child(temp,"good.zip")]).first)
        XCTAssertEqual(zip["entryId"] as? String,"stable")
        XCTAssertEqual(zip["alias"] as? String,"别名")
        XCTAssertEqual(try store.snapshotData(string(zip,"versionId"),path:"包/assets/test.css"),Data("body{}".utf8))
        let oracle = try node("const {w}=storage(p.join(root,'zip-ref'));const [one]=await w.importDemos([args[0]]);return one;",[child(temp,"good.zip").path])
        XCTAssertEqual(oracle["versionId"] as? String,zip["versionId"] as? String)
        let named = try XCTUnwrap(store.importDemos([child(temp,"unicode.zip")]).first)
        XCTAssertEqual(named["entryId"] as? String,"中文入口.html")
        let zipOracle = try node("const {w}=storage(p.join(root,'zip-ref'));const [one]=await w.importDemos([args[0]]);return one;",[child(temp,"unicode.zip").path])
        XCTAssertEqual(named["versionId"] as? String,zipOracle["versionId"] as? String)
        for name in ["traversal","symlink","conflict","duplicate","corrupt"] { XCTAssertThrowsError(try store.importDemos([child(temp,name+".zip")]),name) }
        XCTAssertFalse(files.fileExists(atPath:child(temp,"escape").path))
    }
    func testIndependentConnectionsNumberAndPublishAtomically() async throws {
        let root = try directory("shared"), first = try StudioStore(root:root), second = try StudioStore(root:root)
        let roomID = string(try first.createRoom("两台录制器"),"id")
        let entry: JSONObject = ["id":uid(),"versionId":String(repeating:"a",count:64),"entryId":"index.html","alias":"Demo"]
        let input: JSONObject = ["schemaVersion":4,"demoId":"测试","startedAt":start,"endedAt":start,"events":[]]
        let timestamp = start
        let previous = try files.contentsOfDirectory(atPath:first.sessionsRoot.path)
        XCTAssertThrowsError(try first.beginSession(roomId:roomID,name:"访谈",entry:[:],startedAt:timestamp))
        XCTAssertEqual(try files.contentsOfDirectory(atPath:first.sessionsRoot.path),previous)
        XCTAssertEqual(try first.room(roomID)["nextNumber"] as? Int,1)
        let names = try await withThrowingTaskGroup(of:String.self) { group in
            for i in 0..<8 {
                let connection = i.isMultiple(of:2) ? first : second
                group.addTask {
                    let session = try connection.beginSession(roomId:roomID,name:"访谈",entry:entry,startedAt:timestamp)
                    try connection.finishSession(session.id,report:input)
                    return session.title
                }
            }
            var names = Set<String>()
            for try await name in group { names.insert(name) }
            return names
        }
        XCTAssertEqual(names,Set((1...8).map { String(format:"访谈-%03d",$0) }))
        XCTAssertEqual(try first.room(roomID)["nextNumber"] as? Int,9)
        XCTAssertEqual(try second.listSessions().count,8)
        XCTAssertEqual(try first.run("PRAGMA busy_timeout").first?["timeout"] as? Int,3000)
        XCTAssertEqual(try second.run("PRAGMA journal_mode").first?["journal_mode"] as? String,"wal")
        let columns = ["rooms":["id","name","prefix","next","demos"],"sessions":["id","room","demos","provenance"],
                       "versions":["id"],"sources":["id","dir"]]
        for (table,names) in columns {
            XCTAssertEqual(try first.run("PRAGMA table_info("+table+")").compactMap{$0["name"] as? String},names)
        }
        let external = try directory("loose"), json = child(external,"report.json")
        var loose = input; loose["demoId"] = "独立报告"
        try jsonData(loose).write(to:json)
        async let a = first.importReport(json), b = second.importReport(json)
        let both = try await [a,b]
        XCTAssertEqual(both.first,both.last)
        XCTAssertEqual(try first.listSessions().count,9)
        XCTAssertEqual(try first.deleteSessions(both)["deleted"] as? Int,1)
        XCTAssertEqual(try second.listSessions().count,8)
    }

    func testTamperedArchiveAndSymlinkedFrozenAssetsAreRejected() throws {
        let root = try directory("origin"), store = try StudioStore(root:root), demo = try directory("demo")
        try Data("<title>Demo</title><script src='ui.js'></script>".utf8).write(to:child(demo,"index.html"))
        try Data("let color=1".utf8).write(to:child(demo,"ui.js"))
        let ref = try XCTUnwrap(store.importDemos([demo]).first), version = string(ref,"versionId")
        let entry = try store.beginSession(roomId:nil,name:"",entry:ref,startedAt:start)
        try store.finishSession(entry.id,report:["schemaVersion":4,"startedAt":start,"endedAt":start,"demoId":"Demo","events":[]])
        let destination = try directory("exported")
        XCTAssertEqual(try store.exportSessions([entry.id],to:destination)["exported"] as? Int,1)
        let folder = try XCTUnwrap(try files.contentsOfDirectory(at:destination,includingPropertiesForKeys:nil).first)
        let marker = child(folder,"studio-archive.json")
        let manifest = try jsonObject(Data(contentsOf:marker))
        let sources = try XCTUnwrap(manifest["versionSources"] as? [String:JSONObject])
        let source = try XCTUnwrap(sources[version])
        let file = child(folder,string(source,"files")+"/ui.js")
        let other = try StudioStore(root:directory("receiver"))
        let sourceManifest = child(folder,string(source,"manifest"))
        let original = try Data(contentsOf:sourceManifest)
        try (original + Data("\n".utf8)).write(to:sourceManifest)
        XCTAssertThrowsError(try other.importSessions(folder))
        try original.write(to:sourceManifest)
        for (field,value) in [("files","原型/../越界"),("files","原型/\u{85}控制"),("manifest","/tmp/快照.json")] {
            var tampered = manifest, changed = source
            changed[field] = value
            tampered["versionSources"] = [version:changed]
            try jsonData(tampered).write(to:marker)
            XCTAssertThrowsError(try other.importSessions(folder))
        }
        for (field,value) in [("folder","../越界"),("screenshotsDir","../截图")] {
            var tampered = manifest, items = list(manifest,"sessions")
            items[0][field] = value
            tampered["sessions"] = items
            try jsonData(tampered).write(to:marker)
            XCTAssertThrowsError(try other.importSessions(folder))
        }
        try jsonData(manifest).write(to:marker)
        for url in [child(folder,"截图"),child(folder,string(source,"files")),sourceManifest,marker] {
            let displaced = child(temp,"displaced")
            try files.moveItem(at:url,to:displaced)
            try files.createSymbolicLink(at:url,withDestinationURL:displaced)
            XCTAssertThrowsError(try other.importSessions(folder))
            try files.removeItem(at:url)
            try files.moveItem(at:displaced,to:url)
        }
        try Data("let color=2".utf8).write(to:file)
        XCTAssertThrowsError(try other.importSessions(folder))
        XCTAssertTrue(try other.listSessions().isEmpty)
        XCTAssertThrowsError(try other.snapshotEntries(version))
        try files.removeItem(at:file); try files.createSymbolicLink(at:file,withDestinationURL:child(demo,"ui.js"))
        XCTAssertThrowsError(try other.importSessions(folder))
        let frozen = child(store.versionsRoot,version+"/files/ui.js")
        try files.removeItem(at:frozen)
        try files.createSymbolicLink(at:frozen,withDestinationURL:child(demo,"ui.js"))
        XCTAssertThrowsError(try store.snapshotData(version,path:"ui.js"))
        XCTAssertThrowsError(try store.exportSessions([entry.id],to:destination))
        XCTAssertEqual(try files.contentsOfDirectory(atPath:destination.path).count,1)
    }
}
