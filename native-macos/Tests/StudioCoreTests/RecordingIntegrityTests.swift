import XCTest
import Foundation
@testable import StudioCore

extension StorageTests {
    private func integrityFixture() throws -> (StudioStore, JSONObject) {
        let store = try StudioStore(root:temp)
        let input = child(try directory("integrity-demo"),"index.html")
        try Data("<title>首页</title><button>保存</button>".utf8).write(to:input)
        let entry = try XCTUnwrap(try store.importDemos([input]).first)
        return (store,entry)
    }

    private func sampleReport(_ title: String) -> JSONObject {
        ["schemaVersion":4,"startedAt":start,"demoId":"首页","sessionTitle":title,
         "events":[["at":1796083200010,"type":"activate","target":"保存"]]]
    }

    func testDesktopJournalRoundTripAcrossElectronAndSwift() throws {
        let (store,entry) = try integrityFixture()
        // The short-lived Node child exits without committing a session. Its real
        // PID is gone when Swift attempts recovery.
        let fixture = try node("""
        const a = createArchive(p.join(root,'访谈会话'));
        const metadata = {startedAt:args[0],title:'跨端访谈',demoId:'首页'};
        const id = await a.create(metadata), journal = await a.startJournal(id,metadata);
        const event = {type:'activate',target:'保存',at:Date.parse(args[0]),demoKey:'first'};
        journal.append(0,event);
        journal.capture(0,'navigating');
        journal.append(1,{...event,type:'switch',demoKey:'second'});
        journal.append(1,{...event,type:'switch',demoKey:'second',view:'第二页'});
        await journal.close();
        return {id};
        """,[start])
        let id = string(fixture,"id")
        XCTAssertEqual(try store.recoverDesktopRecordings(),[id:2])
        let saved = try store.openSession(id)
        let report = try XCTUnwrap(saved["report"] as? JSONObject)
        XCTAssertEqual(list(report,"events").last?["view"] as? String,"第二页")
        XCTAssertEqual((list(saved,"frameDiagnostics").first?["capture"] as? JSONObject)?["status"] as? String,"navigating")

        let draft = try store.beginSession(roomId:nil,name:"原生版中断",entry:entry,startedAt:start)
        let event: JSONObject = ["at":1796083200010,"type":"activate","target":"保存","demoKey":string(entry,"id")]
        try draft.journal.append(index:0,event:event)
        try draft.journal.append(index:0,capture:.queueFull)
        let path = child(try store.sessionDir(draft.id),"desktop-journal.jsonl")
        var lines = try String(contentsOf:path,encoding:.utf8).components(separatedBy:"\n")
        var header = try jsonObject(Data(lines[0].utf8))
        header["pid"] = Int32.max
        lines[0] = String(decoding:try jsonData(header),as:UTF8.self)
        try Data(lines.joined(separator:"\n").utf8).write(to:path)
        let recovered = try node("""
        const a = createArchive(p.join(root,'访谈会话'));
        const result = await a.recoverRecordings();
        const saved = await a.open(args[0]);
        assert.equal(saved.report.events[0].target,'保存');
        assert.equal(saved.frameDiagnostics[0].capture.status,'queue_full');
        return result;
        """,[draft.id])
        XCTAssertEqual(recovered["sessions"] as? Int,1)
        XCTAssertEqual(recovered["steps"] as? Int,1)
        XCTAssertTrue(try store.recoverDesktopRecordings().isEmpty)
    }

    func testLiveJournalIsPrivateAndDoesNotRecoverDuringRecordingOrAfterNormalStop() throws {
        let (store,entry) = try integrityFixture()
        let draft = try store.beginSession(roomId:nil,name:"录制中",entry:entry,startedAt:start)
        let journal = draft.journal
        let path = child(try store.sessionDir(draft.id),"desktop-journal.jsonl")
        let input: JSONObject = ["type":"input","at":1796083200010,"value":"PRIVATE-VALUE",
            "anchor":["text":"PRIVATE-ANCHOR"],"target":"test@example.com","result":"已填写"]
        try journal.append(index:0,event:input)
        let data = try Data(contentsOf:path)
        let rows = try data.split(separator:10).map { try jsonObject(Data($0)) }
        XCTAssertEqual(rows.count,2)
        XCTAssertEqual(rows[0]["pid"] as? Int32,ProcessInfo.processInfo.processIdentifier)
        XCTAssertEqual(rows[0]["id"] as? String,draft.id)
        XCTAssertEqual(rows[1]["index"] as? Int,0)
        XCTAssertEqual(data.last,10)
        XCTAssertFalse(String(decoding:data,as:UTF8.self).contains("PRIVATE-"))
        XCTAssertFalse(String(decoding:data,as:UTF8.self).contains("test@example.com"))
        let peer = try StudioStore(root:temp)
        XCTAssertTrue(try peer.recoverDesktopRecordings().isEmpty)
        XCTAssertTrue(try peer.listSessions().isEmpty)
        var report = sampleReport(draft.title)
        report["events"] = [input]
        try store.finishSession(draft.id,report:report)
        XCTAssertFalse(FileManager.default.fileExists(atPath:path.path))
        XCTAssertTrue(try peer.recoverDesktopRecordings().isEmpty)
        XCTAssertNil(try peer.openSession(draft.id)["recovered"])
    }

    func testInterruptedDesktopRecoveryKeepsOnlyCommittedStepsAndOriginalEvidence() throws {
        let (store,entry) = try integrityFixture()
        let draft = try store.beginSession(roomId:nil,name:"中断恢复",entry:entry,startedAt:start)
        let dir = try store.sessionDir(draft.id), path = child(dir,"desktop-journal.jsonl")
        // Same JSONL wire format as Electron, with a late page-name correction and torn tail.
        let rows = """
        {"version":1,"id":"\(draft.id)","pid":2147483647,"demoId":"测试 A"}
        {"index":0,"event":{"type":"input","at":1796083200010,"target":"输入字段","via":"keyboard","view":"首页","demoKey":"a","result":"已填写"}}
        {"index":0,"trace":{"index":0,"type":"input","at":1796083200010,"demoKey":"a","versionId":"\(string(entry,"versionId"))","anchor":{"tag":"input","rect":[0,0,8,9],"path":"input:1","value":"PRIVATE"}}}
        {"index":1,"event":{"type":"switch","at":1796083200020,"via":"manual","demoKey":"b","view":"演示页面","target":"测试 B"}}
        {"index":1,"capture":{"status":"navigating"}}
        {"index":-1,"capture":{"status":"bad"}}
        {"index":0,"trace":{"index":9}}
        {"index":1,"event":{"type":"switch","at":1796083200020,"via":"manual","demoKey":"b","view":"设置","target":"测试 B","pageId":"page-abcdefg","pageSource":"title"}}
        {"index":2,"event":{"type":"activate","at":1796083200030,"via":"mouse","demoKey":"b","view":"设置","target":"保存","result":"完成"}}
        {"index":3,"event":{"type":"activate","at":1796083200040}}
        """
        try Data(rows.utf8).write(to:path)
        XCTAssertTrue(try store.writeFrame(draft.id,index:0,data:png))
        let damaged = Data(png.prefix(20))
        try damaged.write(to:child(dir,"frames/1.png"))
        XCTAssertTrue(try store.writeFrame(draft.id,index:2,data:png))
        let peer = try StudioStore(root:temp)
        XCTAssertEqual(try peer.recoverDesktopRecordings(),[draft.id:3])
        let opened = try peer.openSession(draft.id)
        let report = try XCTUnwrap(opened["report"] as? JSONObject), events = list(report,"events")
        XCTAssertEqual(opened["recovered"] as? Bool,true)
        XCTAssertEqual(try peer.listSessions().first?["recovered"] as? Bool,true)
        XCTAssertEqual(opened["frames"] as? [Int],[0,2])
        XCTAssertEqual(opened["reconstructed"] as? [Int],[])
        XCTAssertEqual(events.count,3)
        XCTAssertEqual(events[1]["view"] as? String,"设置")
        XCTAssertEqual(events[1]["pageId"] as? String,"page-abcdefg")
        XCTAssertTrue(report["endedAt"] is NSNull)
        let traces = peer.desktopReplayTrace(draft.id,report:report)
        XCTAssertEqual(traces.count,1)
        XCTAssertFalse(String(decoding:try jsonData(traces),as:UTF8.self).contains("PRIVATE"))
        let diagnostics = list(opened,"frameDiagnostics")
        XCTAssertEqual((diagnostics[1]["capture"] as? JSONObject)?["status"] as? String,"navigating")
        XCTAssertEqual(try peer.frame(draft.id,index:0)?.data,png)
        XCTAssertNil(try peer.frame(draft.id,index:1))
        XCTAssertEqual(try Data(contentsOf:child(dir,"frames/1.png.damaged")),damaged)
        let saved = try Data(contentsOf:child(dir,"session.json"))
        XCTAssertTrue(try peer.recoverDesktopRecordings().isEmpty)
        XCTAssertEqual(try Data(contentsOf:child(dir,"session.json")),saved)
        XCTAssertEqual(try Data(contentsOf:path),Data(rows.utf8))
        let share = try directory("portable")
        XCTAssertEqual(try peer.exportSessions([draft.id],to:share)["exported"] as? Int,1)
        XCTAssertFalse(try FileManager.default.subpathsOfDirectory(atPath:share.path).contains { $0.contains("desktop-journal") })
    }

    func testRecoveryNeverRenumbersAfterGapAndPrefersAlreadyWrittenReport() throws {
        let (store,entry) = try integrityFixture()
        var expected = [String:Int]()
        let complete = try jsonData(sampleReport("结束时中断"))
        for mode in ["gap","duplicate","broken","saved","empty","wrong-id","bad-pid","symlink"] {
            let draft = try store.beginSession(roomId:nil,name:mode,entry:entry,startedAt:start)
            let dir = try store.sessionDir(draft.id), path = child(dir,"desktop-journal.jsonl")
            let id = mode == "wrong-id" ? uid() : draft.id
            var rows = [#"{"version":1,"id":"\#(id)","pid":\#(mode == "bad-pid" ? -1 : 2147483647),"demoId":"示例"}"#]
            let first = #"{"index":0,"event":{"type":"activate","at":1796083200010,"target":"入口"}}"#
            if mode != "empty" { rows.append(first) }
            switch mode {
            case "gap": rows.append(#"{"index":2,"event":{"type":"activate","at":1796083200020}}"#)
            case "broken": rows.append("{bad")
            case "duplicate": rows.append(first.replacingOccurrences(of:"入口",with:"错误覆盖"))
            case "saved": try complete.write(to:child(dir,"session.json"))
            case "symlink":
                let target = child(temp,"external")
                try Data((rows.joined(separator:"\n")+"\n").utf8).write(to:target)
                try FileManager.default.removeItem(at:path)
                try FileManager.default.createSymbolicLink(at:path,withDestinationURL:target)
                continue
            default: break
            }
            if ["gap","duplicate","broken","saved"].contains(mode) {
                expected[draft.id] = 1
                rows.append(#"{"index":1,"event":{"type":"activate","at":1796083200030}}"#)
            }
            try Data((rows.joined(separator:"\n")+"\n").utf8).write(to:path)
        }
        XCTAssertEqual(try store.recoverDesktopRecordings(),expected)
        XCTAssertEqual(try store.listSessions().count,expected.count)
        for id in expected.keys {
            let data = try Data(contentsOf:child(try store.sessionDir(id),"session.json"))
            if data == complete { continue }
            XCTAssertEqual(list(try jsonObject(data),"events").first?["target"] as? String,"入口")
        }
    }

    func testInvalidSummaryAndLongshotHistoryStayLocalAndPreserveOriginalFiles() throws {
        let (store,entry) = try integrityFixture()
        let bad = Data("{bad".utf8)
        var ids = [String:String](), titles = [String:String]()
        for title in ["正常","损坏摘要","损坏历史","结构异常","不可用"] {
            let draft = try store.beginSession(roomId:nil,name:title,entry:entry,startedAt:start)
            let dir = try store.sessionDir(draft.id)
            ids[title] = draft.id
            titles[title] = draft.title
            try store.finishSession(draft.id,report:sampleReport(draft.title))
            switch title {
            case "损坏历史": try bad.write(to:child(dir,"last-longshot.json"))
            case "结构异常": try Data(#"{"at":"invalid","pages":-1,"missing":0}"#.utf8).write(to:child(dir,"last-longshot.json"))
            case "损坏摘要": try bad.write(to:child(dir,"summary.json"))
            case "不可用":
                try bad.write(to:child(dir,"session.json"))
                try bad.write(to:child(dir,"summary.json"))
            default:
                try store.markLongshotExported(draft.id,pages:1,missing:1)
                for file in ["mobile-import.json","pages-inferred.json","replay-issues.json"] {
                    try bad.write(to:child(dir,file))
                }
            }
        }
        try store.recoverMobileImports()
        let rows = try store.listSessions()
        let usable = ["正常","损坏摘要","损坏历史","结构异常"]
        for title in usable {
            let id = try XCTUnwrap(ids[title])
            let row = try XCTUnwrap(rows.first { string($0,"id") == id })
            XCTAssertEqual(row["title"] as? String,titles[title])
            XCTAssertEqual(row["count"] as? Int,1)
            XCTAssertEqual(try store.openSession(id)["title"] as? String,titles[title])
            XCTAssertEqual(row["archiveWarning"] != nil,title != "正常")
            XCTAssertEqual(row["lastLongshotExport"] != nil,title == "正常")
            XCTAssertNotNil(try store.sessionExportSummary([id])["suggestedFolderName"])
        }
        XCTAssertEqual(try store.exportSessions(usable.compactMap { ids[$0] },to:directory("export"))["exported"] as? Int,4)
        XCTAssertEqual(try Data(contentsOf:child(store.sessionDir(ids["损坏摘要"]!),"summary.json")),bad)
        XCTAssertEqual(try Data(contentsOf:child(store.sessionDir(ids["损坏历史"]!),"last-longshot.json")),bad)
        let broken = try XCTUnwrap(rows.first { string($0,"id") == ids["不可用"] })
        XCTAssertEqual(broken["unavailable"] as? Bool,true)
        XCTAssertThrowsError(try store.openSession(ids["不可用"]!))
    }
}
