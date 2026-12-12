import AppKit
import StudioCore

extension StudioController {
    func dispatch(_ method: String, _ args: [Any]) async throws -> Any? {
        func arg(_ index: Int) -> Any? { args.indices.contains(index) ? args[index] : nil }
        func string(_ index: Int) -> String { arg(index) as? String ?? "" }
        func targetRoom(_ index: Int, useActiveIfOmitted: Bool = false) throws -> String? {
            if useActiveIfOmitted && !args.indices.contains(index) { return roomID }
            if arg(index) is NSNull { return nil }
            guard let id = arg(index) as? String else { throw AppFailure("作战室编号无效。") }
            return id
        }
        func demoIDs(_ index: Int) throws -> [String] {
            guard let ids = arg(index) as? [String] else { throw AppFailure("请选择有效的 Demo。") }
            return ids
        }
        func selected() throws -> [String] {
            guard let ids = arg(0) as? [String], !ids.isEmpty else { throw AppFailure("请先选择访谈会话。") }
            var seen = Set<String>(); return ids.filter { seen.insert($0).inserted }
        }
        switch method {
        case "mobileStatus":
            guard let mobile else { throw AppFailure("手机扫码服务未就绪。") }
            return mobile.status()
        case "mobileStart":
            guard let mobile else { throw AppFailure("手机扫码服务未就绪。") }
            return try await dataWork { _ in try mobile.start() }
        case "mobileStop":
            guard let mobile else { throw AppFailure("手机扫码服务未就绪。") }
            return await withCheckedContinuation { next in
                ioQueue.async { next.resume(returning: mobile.stop()) }
            }
        case "mobileConfigure":
            guard let mobile, let options = arg(0) as? JSONObject else { throw AppFailure("手机录制配置无效。") }
            return try await dataWork { _ in try mobile.configure(options) }
        case "mobileCommand":
            guard let mobile, let options = arg(0) as? JSONObject else { throw AppFailure("遥控指令无效。") }
            try await dataWork { _ in try mobile.command(options) }
            return nil
        case "mobileRemoveDevice":
            guard let mobile else { throw AppFailure("手机扫码服务未就绪。") }
            let code = string(0)
            try await dataWork { _ in try mobile.removeDevice(code) }
            return nil
        case "mobileCopy":
            guard let mobile else { throw AppFailure("手机扫码服务未就绪。") }
            if let url = mobile.status()["pairUrl"] as? String, !url.isEmpty {
                let board = NSPasteboard.general
                board.clearContents()
                board.setString(url, forType: .string)
            }
            return nil
        case "getAppearance": return appearance.values
        case "setAppearance":
            guard let value = arg(0) as? [String:String],
                  let theme = StudioAppearance.Theme(rawValue: value["theme"] ?? ""),
                  let intensity = StudioAppearance.Intensity(rawValue: value["intensity"] ?? "") else {
                throw AppFailure("窗口材质或折射强度无效。")
            }
            try setAppearance(StudioAppearance(theme: theme, intensity: intensity))
            return appearance.values
        case "getSummaryCollapsed":
            return try await dataWork { try $0.summaryCollapsed() }
        case "setPanoramicWidth":
            let width = try validatedPanoramicWidth(arg(0))
            try store.setPanoramicWidth(width)
            return nil
        case "setSummaryCollapsed":
            guard let collapsed = arg(0) as? Bool else { throw AppFailure("摘要显示设置无效。") }
            try await dataWork { try $0.setSummaryCollapsed(collapsed) }
            return nil
        case "getState": return snapshot
        case "setPreviewBounds":
            if let b = arg(0) as? [String:Double], let x=b["x"], let y=b["y"], let w=b["width"], let h=b["height"],
               [x,y,w,h].allSatisfy(\.isFinite), w > 0, h > 0 { bounds = CGRect(x:x,y:y,width:w,height:h) }
            else { bounds = nil }
            applyBounds(); return nil
        case "_titlebar":
            let left = max(86,arg(0) as? Double ?? 86)
            let right = arg(1) as? Double ?? left, height = arg(2) as? Double ?? 0
            titleDrag.frame = NSRect(x:left,y:0,width:max(0,min(right,content.bounds.width)-left),height:max(0,min(height,70)))
            return nil
        case "listSessions": return try await dataWork { try $0.listSessions() }
        case "openSession": return try await archivedView(string(0))
        case "openSessionFolder":
            let id = string(0)
            let folder = try await dataWork { try $0.sessionFolder(id) }
            guard NSWorkspace.shared.open(folder) else { throw AppFailure("访达无法打开该访谈的本地目录。") }
            return nil
        case "openDemoSnapshotFolder":
            let version = string(0)
            let folder = try await dataWork { try $0.demoSnapshotFolder(version) }
            guard NSWorkspace.shared.open(folder) else { throw AppFailure("访达无法打开该原型的快照目录。") }
            return nil
        case "sessionExportSummary":
            let ids = try selected()
            return try await dataWork { try $0.sessionExportSummary(ids) }
        case "exportDemoSnapshot":
            guard !batchBusy else { throw AppFailure("另一项批量任务正在后台运行。") }
            batchBusy = true; defer { batchBusy = false; settleClose() }
            let version = string(0), alias = string(1)
            _ = try await dataWork { try $0.demoSnapshotFolder(version) }
            guard let destination = await folder("选择保存归档原型的位置") else { return nil }
            return try await dataWork { try $0.exportDemoSnapshot(version,alias:alias,to:destination) }
        case "loadFrame":
            let id=string(0)
            guard let index = arg(1) as? Int else { throw AppFailure("步骤编号无效。") }
            let withSource = arg(2) as? Bool == true
            let pipeline = schemes.frames
            return try await dataWork { _ -> Any? in
                guard let frame = try pipeline.resource(id:id,index:index) else { return nil }
                let src = "data:image/png;base64,"+frame.data.base64EncodedString()
                if withSource { return ["src":src,"reconstructed":frame.reconstructed] as JSONObject }
                return src
            }
        case "moveSessions":
            let ids = try selected(), target = arg(1) as? String
            try await dataWork { try $0.moveSessions(ids,roomId:target) }; try refreshRooms(); publish(); return nil
        case "renameSession":
            let id = string(0), title = string(1)
            let clean = try await dataWork { try $0.renameSession(id,title:title) }
            if id == state["archiveId"] as? String {
                state["sessionTitle"] = clean; if phase == "review" { state["title"] = clean }; publish()
            }
            return clean
        case "deleteSessions","importSessions","exportSessions","rebuildSessions","exportLongshots","savePanoramicPng":
            guard !batchBusy else { throw AppFailure("另一项批量任务正在后台运行。") }
            batchBusy = true; defer { batchBusy = false; settleClose() }
            return try await libraryAction(method,args)
        case "saveFlowMap":
            guard let payload = arg(0) as? JSONObject, let svg = payload["svg"] as? String,
                  svg.hasPrefix("<svg"), svg.utf8.count < 96*1024*1024 else { throw AppFailure("全流程图格式或大小无效。") }
            let label = safeFilename(payload["title"] as? String ?? "访谈")
            guard let output = await saveFile(label+"-全流程.svg") else { return false }
            try await dataWork { _ in try Data(svg.utf8).write(to:output,options:.atomic) }; return true
        default: break
        }

        guard !actionBusy else { throw AppFailure("正在处理上一个操作，请稍候。") }
        actionBusy = true; state["error"] = ""
        defer { actionBusy = false; publish(); settleClose() }
        switch method {
        case "enterDemoFullscreen": enterFullscreen()
        case "previewArchivedDemo": return try await previewArchivedDemo(version:string(0),entry:string(1),alias:string(2))
        case "goHome": try await goHome()
        case "chooseImport":
            try requireIdle()
            let dirs = string(0) == "directory"
            let urls = await pick(title:dirs ? "选择 Demo 目录" : "导入 HTML 或 ZIP",dirs:dirs,files:!dirs,many:true,
                                  types:dirs ? [] : ["html","htm","zip"],initial:lastDirectory)
            try await loadInputs(urls)
        case "importDropped":
            let urls = try takeDrop(arg(0) as? [String] ?? [])
            let sessions = urls.filter { $0.pathExtension.lowercased() == "drsession" }
            if !sessions.isEmpty {
                guard sessions.count == urls.count else { throw AppFailure("请分开拖入原型文件和 .drsession 录制包。") }
                var imported = [String]()
                for file in sessions {
                    let result = try await dataWork { try $0.importSessions(file) }
                    if let ids = result["mobileIds"] as? [String] { imported += ids }
                }
                deliver("framesChanged", [:])
                try refreshRooms(); publish()
                if !imported.isEmpty { deliver("library", imported); deliver("showLibrary", NSNull()); scheduleRebuilds() }
                return snapshot
            }
            try await loadInputs(urls)
        case "selectEntry":
            guard let ref = refs.first(where:{ $0["id"] as? String == string(0) }) else { throw AppFailure("找不到 Demo。") }
            if phase != "recording" { try await discard() }
            try await showDemo(ref)
        case "createRoom":
            try requireIdle()
            if (arg(1) as? JSONObject)?["activate"] as? Bool == false {
                let room = try store.createRoom(string(0))
                try await reconcileRoomMutation()
                var result = snapshot
                result["createdRoomId"] = room["id"]
                return result
            } else {
                try await discard()
                let next = try store.createRoom(string(0),demos:roomID == nil ? quick : [])
                try refreshRooms(); try await switchRoom(next["id"] as? String)
            }
        case "selectRoom": try await switchRoom(targetRoom(0))
        case "renameRoom":
            try requireIdle()
            _ = try store.renameRoom(string(0),name:string(1))
            try await reconcileRoomMutation()
        case "deleteRoom": try await dissolveRooms([string(0)])
        case "deleteRooms":
            guard let ids = arg(0) as? [String] else { throw AppFailure("请先选择作战室。") }
            try await dissolveRooms(ids)
        case "setDefaultRoom":
            try requireIdle()
            try store.setDefaultRoom(targetRoom(0))
            try await reconcileRoomMutation()
        case "renameDemo":
            try requireIdle(); let id = string(0), alias = string(1).trimmingCharacters(in:.whitespacesAndNewlines)
            let target = try targetRoom(2,useActiveIfOmitted:true)
            if let target { try store.renameDemo(id,roomId:target,alias:alias) }
            else {
                guard !alias.isEmpty, let index = quick.firstIndex(where:{ $0["id"] as? String == id }) else { throw AppFailure("请输入有效的 Demo 名称。") }
                quick[index]["alias"] = String(alias.prefix(100))
            }
            try await reconcileRoomMutation()
            if target == roomID, state["entryId"] as? String == id {
                state["title"] = refs.first(where:{ $0["id"] as? String == id })?["alias"] ?? state["title"]
            }
        case "removeDemo":
            try await removeRoomDemos([string(0)],target:targetRoom(1,useActiveIfOmitted:true),single:true)
        case "removeDemos":
            try await removeRoomDemos(demoIDs(0),target:targetRoom(1,useActiveIfOmitted:true))
        case "transferDemos":
            try requireIdle()
            let ids = try demoIDs(0), source = try targetRoom(1), target = try targetRoom(2), mode = string(3)
            let selection = try StudioStore.demoIdSet(ids)
            let activeRemoved = mode == "move" && source == roomID && selection.contains(state["entryId"] as? String ?? "")
            if activeRemoved { try await discard() }
            if let nextQuick = try store.transferDemos(source,to:target,demoIds:ids,mode:mode,quickDemos:quick) {
                quick = nextQuick
            }
            try await reconcileRoomMutation(previewChanged:activeRemoved || (target == roomID && phase == "empty"))
        case "reorderDemos":
            try requireIdle()
            let target = try targetRoom(0), ids = try demoIDs(1)
            if let target { _ = try store.reorderDemos(target,orderedIds:ids) }
            else { quick = try StudioStore.reorderDemoRefs(quick,orderedIds:ids) }
            try await reconcileRoomMutation()
        case "start": try await beginRecording(string(0))
        case "stop": try await finishRecording()
        case "nextParticipant":
            let alias = activeDemoAlias
            if phase == "recording" { try await finishRecording() }
            guard !failedArchive, let first = refs.first(where:{ $0["available"] as? Bool != false }) else { throw AppFailure("请先保存访谈并选择原型。") }
            try await showDemo(first,force:true); try await beginRecording(string(0),suggestedAlias:alias)
        case "exportReport":
            let format = string(0)
            guard ["md","json"].contains(format) else { throw AppFailure("请选择 JSON 或 Markdown 格式。") }
            var report: JSONObject, title: String, media: JSONObject
            if let id = arg(1) as? String ?? state["archiveId"] as? String {
                let saved = try await dataWork { try $0.openSession(id) }
                media = saved
                report = saved["report"] as? JSONObject ?? [:]; report["events"] = try StudioReport.eventsWithHints(saved)
                title = saved["title"] as? String ?? "访谈"
                if report["sessionTitle"] == nil { report["sessionTitle"] = title }
            } else {
                guard phase == "stopped" else { throw AppFailure("请先结束本次访谈。") }
                report = try currentReport(); title = state["sessionTitle"] as? String ?? "访谈"
                media = ["frameDiagnostics":Array(captureDiagnostics.values)]
            }
            guard let dest = await saveFile(safeFilename(title)+"-行为记录."+format) else { return false }
            try await dataWork { _ in try StudioReport.export(report,format:format,media:media).write(to:dest,options:.atomic) }
            if failedArchive && arg(1) as? String == nil { failedArchive = false; recordingID = nil }
            return true
        case "openReport":
            guard let input = await pick(title:"打开录制报告",dirs:false,files:true,types:["json","drsession"]).first else { return nil }
            let preserveWorkspace = (arg(0) as? JSONObject)?["preserveWorkspace"] as? Bool == true
            if preserveWorkspace { try requireIdle() } else { try await discard() }
            let id = try await dataWork { try $0.importReport(input) }
            let view = try await archivedView(id)
            lastDirectory = input.deletingLastPathComponent()
            if input.pathExtension.lowercased() == "drsession" { scheduleRebuilds() }
            if preserveWorkspace { return view }
            closeGuest(); resetState(); state = view; events = state.removeValue(forKey:"events") as? [JSONObject] ?? []
            try refreshRooms()
        default: throw AppFailure("未知的录制台操作。")
        }
        return snapshot
    }

    private func dissolveRooms(_ ids: [String]) async throws {
        try requireIdle()
        let active = roomID.map(ids.contains) ?? false
        if active { try await discard() }
        try store.deleteRooms(ids)
        if active { roomID = nil }
        try await reconcileRoomMutation(previewChanged:active)
    }

    private func removeRoomDemos(_ demoIds: [String], target: String?, single: Bool = false) async throws {
        try requireIdle()
        let ids = try StudioStore.demoIdSet(demoIds)
        let activeRemoved = target == roomID && ids.contains(state["entryId"] as? String ?? "")
        if activeRemoved { try await discard() }
        if let target {
            if single { try store.removeDemo(demoIds[0],roomId:target) }
            else { _ = try store.removeDemos(target,demoIds:demoIds) }
        } else {
            let next = quick.filter { !ids.contains($0["id"] as? String ?? "") }
            if single && next.count == quick.count { throw AppFailure("这个 Demo 已不在当前列表中。") }
            quick = next
        }
        try await reconcileRoomMutation(previewChanged:activeRemoved)
    }

    private func previewArchivedDemo(version: String, entry: String, alias: String) async throws -> Bool {
        try requireIdle()
        let selected = try await dataWork { store in
            _ = try store.demoSnapshotFolder(version)
            return try store.snapshotEntries(version).first { $0["id"] as? String == entry }
        }
        guard let selected, let path = selected["path"] as? String else { throw AppFailure("此版本中没有找到保存的 Demo 入口。") }
        let (configuration, url) = try schemes.demoConfiguration(version:version,path:path)
        let engine = try GuestEngine(configuration:configuration,entryURL:url,scripts:schemes.native)
        let preview = NSWindow(contentRect:NSRect(x:0,y:0,width:1100,height:800),styleMask:[.titled,.closable,.resizable,.miniaturizable],
                               backing:.buffered,defer:false)
        preview.isReleasedWhenClosed = false
        preview.contentMinSize = NSSize(width:340,height:340)
        preview.title = "归档原型预览 · " + (alias.isEmpty ? selected["title"] as? String ?? "原型" : String(alias.prefix(250)))
        preview.contentView = engine.webView
        engine.onTerminated = { [weak preview] in preview?.close() }
        do { try await engine.load(); try requireIdle() }
        catch { engine.close(); preview.close(); throw error }
        archivedPreview?.window.close()
        preview.delegate = self
        archivedPreview = (preview,engine)
        if qa == nil { preview.center(); preview.makeKeyAndOrderFront(nil) }
        return true
    }

    private func safeFilename(_ name: String) -> String {
        let invalid = CharacterSet(charactersIn:"/\\:*?\"<>|").union(.controlCharacters)
        let result = name.components(separatedBy:invalid).joined(separator:"-").trimmingCharacters(in:CharacterSet(charactersIn:". "))
        return result.isEmpty ? "访谈" : String(result.prefix(75))
    }

    private func updateMedia(_ ids: [String]?) async throws {
        guard let id = state["archiveId"] as? String, ids?.contains(id) ?? true else { return }
        let saved = try await dataWork { try $0.openSession(id) }
        if state["archiveId"] as? String == id {
            copyMedia(saved); events = try StudioReport.eventsWithHints(saved); publish()
        }
    }
    func rebuild(_ ids: [String]) async throws -> JSONObject? {
        let replay = ReplayEngine(store:store,schemes:schemes,scripts:schemes.native)
        let result = try await replay.rebuild(ids,chooseDemos:{ [self] in
            guard let input = await pick(title:"选择录制时使用的 Demo",dirs:true,files:true,types:["html","htm","zip"],initial:lastDirectory).first else { return nil }
            lastDirectory = input.deletingLastPathComponent()
            return try await dataWork { try $0.importDemos([input]) }
        },progress:{ [weak self] in self?.deliver("batch",$0) })
        try await updateMedia(ids)
        return result
    }

    func rebuildAutomatic(_ ids: [String]) async throws -> JSONObject? {
        let replay = ReplayEngine(store:store,schemes:schemes,scripts:schemes.native)
        let result = try await replay.rebuild(ids,automatic:true,chooseDemos:{ nil },progress:{ [weak self] in self?.deliver("batch",$0) })
        try await updateMedia(ids)
        return result
    }

    private func libraryAction(_ method: String, _ args: [Any]) async throws -> Any? {
        if method == "importSessions" {
            guard let source = await pick(title:"导入访谈归档目录或手机录制包",dirs:true,files:true,types:["drsession"]).first else { return nil }
            let result = try await dataWork { try $0.importSessions(source) }
            deliver("framesChanged",[:])
            try await updateMedia(nil); try refreshRooms(); publish()
            if let mobileIds = result["mobileIds"] as? [String], !mobileIds.isEmpty {
                deliver("library", mobileIds)
                scheduleRebuilds()
            }
            return result
        }
        let longshot = LongshotEngine(store:store,schemes:schemes)
        let file: (String) async -> URL? = { [self] in await saveFile($0) }
        let directory: () async -> URL? = { [self] in await folder("选择保存访谈长图的位置") }
        if method == "savePanoramicPng" {
            guard let payload = args.first as? JSONObject else { throw AppFailure("长图数据无效。") }
            return try await longshot.save(payload,pickFile:file,pickFolder:directory)
        }
        guard let input = args.first as? [String], !input.isEmpty else { throw AppFailure("请先选择访谈会话。") }
        var seen = Set<String>(); let ids = input.filter { seen.insert($0).inserted }
        let options = args.dropFirst().first as? JSONObject ?? [:]
        switch method {
        case "deleteSessions":
            let keep = recordingID
            var result = try await dataWork { try $0.deleteSessions(ids.filter { $0 != keep }) }
            if let keep, ids.contains(keep) { result["failed"] = (result["failed"] as? Int ?? 0)+1 }
            let removed = result["removedIds"] as? [String] ?? []
            if !removed.isEmpty {
                let pipeline = schemes.frames
                try await dataWork { _ in pipeline.discard(removed) }
                deliver("framesChanged",[:])
            }
            if let id = state["archiveId"] as? String, removed.contains(id) {
                if phase == "review" { closeGuest(); resetState(); try refreshRooms() }
                else { state["archiveId"] = NSNull(); state["frames"] = []; state["reconstructed"] = [] }
                publish()
            }
            return result
        case "exportSessions":
            let beside = options["beside"] as? Bool == true ? try store.suggestedDirectory(ids) : nil
            guard let target = await folder("选择保存访谈归档的位置",initial:beside) else { return nil }
            return try await dataWork { try $0.exportSessions(ids,to:target,includeDemos:options["includeDemos"] as? Bool != false,
                folderName:options["folderName"] as? String,demoLayout:options["demoLayout"] as? String ?? "shared") }
        case "rebuildSessions": return try await rebuild(ids)
        case "exportLongshots":
            let width = try validatedPanoramicWidth(options["width"])
            var repaired: JSONObject?
            if options["rebuildMissing"] as? Bool == true {
                let missing = try await dataWork { store in try ids.filter { id in
                    let saved = try store.openSession(id)
                    return (saved["frames"] as? [Int] ?? []).count < ((saved["report"] as? JSONObject)?["events"] as? [JSONObject] ?? []).count
                } }
                if !missing.isEmpty {
                    repaired = try await rebuild(missing)
                    if repaired == nil || repaired?["canceled"] as? Bool == true { return nil }
                }
            }
            var result = try await longshot.export(ids,width:width,pickFile:file,pickFolder:directory,progress:{ [weak self] in self?.deliver("batch",$0) })
            if let repaired { result?["rebuild"] = repaired }
            return result
        default: throw AppFailure("未知的会话库操作。")
        }
    }
}
