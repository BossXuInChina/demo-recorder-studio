import Foundation
import Darwin

private func joinPath(_ dir: String, _ name: String) -> String { dir.isEmpty ? name : dir + "/" + name }
private func outside(_ url: URL, _ root: URL) -> Bool { url.path != root.path && !url.path.hasPrefix(root.path + "/") }
private let archiveManifestName = "studio-archive.json"
private let archiveScreenshotsDir = "截图"
private enum ArchiveLayout: String { case single, shared, perSession = "per-session" }

private func archiveRelative(_ value: Any?) throws -> String {
    guard let path = value as? String, !path.unicodeScalars.contains(where:{ (0x80...0x9f).contains($0.value) }) else {
        throw StudioFailure("归档文件路径无效。")
    }
    return try safeRelative(path)
}

struct ArchiveVersionSource {
    let files: String
    let manifest: String
    var json: JSONObject { ["files":files,"manifest":manifest] }
}

private func archiveVersionSources(_ value: Any?, allowed: Set<String>, folder: String = "") throws -> [(String,ArchiveVersionSource)] {
    guard let value else { return [] }
    guard let sources = value as? [String:JSONObject], sources.count <= 12000 else {
        throw StudioFailure("归档原型路径清单无效。")
    }
    return try sources.keys.sorted().map { id in
        guard allowed.contains(id), let source = sources[id] else { throw StudioFailure("归档包含未引用的原型版本。") }
        return (id,ArchiveVersionSource(files:joinPath(folder,try archiveRelative(source["files"])),
                                       manifest:joinPath(folder,try archiveRelative(source["manifest"]))))
    }
}

extension StudioStore {
    public func exportSessions(_ ids: [String], to target: URL, includeDemos: Bool = true,
                               folderName: String? = nil, demoLayout: String = "shared") throws -> JSONObject {
        guard kind(try info(target)) == S_IFDIR else { throw StudioFailure("请选择有效导出目录。") }
        let target = try physicalURL(target)
        guard outside(target,sessionsRoot), outside(target,workspaceRoot) else { throw StudioFailure("请选择访谈库以外的导出位置。") }
        let selection = orderedUnique(ids)
        let layout: ArchiveLayout = selection.count == 1 ? .single : demoLayout == ArchiveLayout.perSession.rawValue ? .perSession : .shared
        let rooms = try listRooms()
        var aliases = [String:String](), roomAliases = [String:[String:String]]()
        for room in rooms {
            var inRoom = [String:String]()
            for demo in list(room,"demos") {
                let id = string(demo,"id"), alias = string(demo,"alias")
                inRoom[id] = alias
                if aliases[id] == nil { aliases[id] = alias }
            }
            roomAliases[string(room,"id")] = inRoom
        }
        let stage = child(target,".studio-export-"+uid())
        try ensureDirectory(stage)
        defer { try? files.removeItem(at:stage) }
        if layout == .shared { try ensureDirectory(child(stage,"访谈记录")) }
        var sessions = [JSONObject](), versions = Set<String>(), allDemos = [JSONObject](), failed = 0
        var sessionDemos = [String:[JSONObject]](), names: Set<String> = [archiveManifestName]
        for id in selection {
            var folder: URL?
            do {
                let saved = try openSession(id)
                guard var raw = saved["report"] as? JSONObject else { throw StudioFailure("访谈报告无效。") }
                let title = string(saved,"title"), roomID = string(saved,"roomId")
                raw["sessionTitle"] = title
                let bytes = try StudioReport.transform("normalized",raw), normalized = try jsonObject(bytes)
                let events = list(normalized,"events")
                let demos = list(saved,"demos").map { demo -> JSONObject in
                    var current = demo
                    let id = string(demo,"id")
                    current["bindingAlias"] = demo["alias"]
                    current["alias"] = roomAliases[roomID]?[id] ?? aliases[id] ?? demo["alias"]
                    return current
                }
                let mobileTrace = saved["mobileTrace"] as? JSONObject
                let omitFrom = saved["shareOmitFrom"] as? Int
                let prefix = layout == .shared ? "访谈记录" : "", parent = prefix.isEmpty ? stage : child(stage,prefix)
                let relative = layout == .single ? "." :
                    joinPath(prefix,try reserveName(archiveName(title),in:parent,used:&names))
                let dir = layout == .single ? stage : child(stage,relative)
                if layout != .single { folder = dir }
                try ensureDirectory(child(dir,archiveScreenshotsDir))
                _ = try atomic(StudioReport.export(normalized,format:"json"),at:child(dir,"session.json"))
                var display = normalized
                display["events"] = try StudioReport.eventsWithHints(saved)
                _ = try atomic(StudioReport.export(display,format:"md",media:saved,archive:true),at:child(dir,"行为报告.md"))
                for i in saved["frames"] as? [Int] ?? [] {
                    if let omitFrom, i >= omitFrom { continue }
                    guard let f = try frame(id,index:i), events.indices.contains(i) else { throw StudioFailure("导出期间步骤图发生变化。") }
                    let name = namedStep(i+1,string(events[i],"view"))
                    let filename = f.reconstructed ? String(name.dropLast(4))+".reconstructed.png" : name
                    _ = try atomic(f.data,at:child(dir,archiveScreenshotsDir+"/"+filename))
                }
                var item: JSONObject = ["id":id,"title":title,"folder":relative,"screenshotsDir":archiveScreenshotsDir,"digest":sha(bytes),
                    "immutableSourceDigest":try immutableSourceDigest(normalized),
                    "roomId":saved["roomId"] ?? NSNull(),"provenance":saved["provenance"] ?? NSNull(),"demos":try refs(demos)]
                if let mobileTrace {
                    let publicBytes = try jsonData(MobileTrace.publicTrace(mobileTrace))
                    _ = try atomic(publicBytes, at: child(dir, MobileTrace.filename), exclusive: true)
                    item["traceDigest"] = sha(publicBytes)
                }
                if let legacy = try legacyReport(id) {
                    let plan = try StudioReport.transform("legacyPlan",["raw":legacy,"report":normalized])
                    if plan != Data("null".utf8) { item["legacyPlan"] = try jsonObject(plan) }
                }
                for key in ["pageHints","replayIssues"] where !list(saved,key).isEmpty { item[key] = saved[key] }
                let diagnostics = FrameDiagnostics.portable(list(saved,"frameDiagnostics"), omitFrom: omitFrom)
                if !diagnostics.isEmpty { item["frameDiagnostics"] = diagnostics }
                let linked = includeDemos ? demos.filter { $0["available"] as? Bool == true } : []
                sessionDemos[id] = linked
                for demo in linked where versions.insert(string(demo,"versionId")).inserted { allDemos.append(demo) }
                sessions.append(item)
            } catch {
                failed += 1
                if let folder {
                    try files.removeItem(at:folder)
                    names.remove(folder.lastPathComponent.lowercased())
                }
            }
        }
        guard let first = sessions.first else { return ["exported":0,"failed":failed,"exportedVersions":0] }
        var sources: [String:ArchiveVersionSource]?
        if layout == .perSession {
            for i in sessions.indices {
                var item = sessions[i]
                let dir = child(stage,string(item,"folder"))
                let embedded = try exportArchiveVersions(sessionDemos[string(item,"id")] ?? [],to:dir)
                item["folder"] = "."
                try writeArchiveManifest(dir,layout:.single,rooms:rooms,sessions:[item],versions:Set(embedded.keys),sources:embedded)
                sessions[i]["versionSources"] = embedded.mapValues(\.json)
            }
        } else {
            let shared = try exportArchiveVersions(allDemos,to:stage)
            sources = shared
            if layout == .shared {
                for item in sessions {
                    let demos = list(item,"demos")
                    var lines = ["关联原型"]
                    if demos.isEmpty { lines.append("尚未关联原型") }
                    for demo in demos {
                        let version = string(demo,"versionId")
                        lines += ["",string(demo,"alias")+"（"+version.prefix(8)+"）",
                                  shared[version].map { "../../"+$0.files } ?? "此归档未附上该版本。"]
                    }
                    let note = child(stage,string(item,"folder")+"/关联原型说明.txt")
                    _ = try atomic(Data((lines.joined(separator:"\n")+"\n").utf8),at:note)
                }
            }
        }
        try writeArchiveManifest(stage,layout:layout,rooms:rooms,sessions:sessions,versions:versions,sources:sources)
        let roomID = string(first,"roomId")
        let sameRoom = sessions.count == selection.count && sessions.allSatisfy { string($0,"roomId") == roomID }
        let roomName = sameRoom ? rooms.first { string($0,"id") == roomID }?["name"] as? String : nil
        let stem = folderName.map { archiveName($0) } ?? archiveFolderName(selection.count,title:string(first,"title"),roomName:roomName)
        try publishDirectory(stage,to:target,stem:stem)
        return ["exported":sessions.count,"failed":failed,"exportedVersions":versions.count]
    }

    private func writeArchiveManifest(_ dir: URL, layout: ArchiveLayout, rooms: [JSONObject], sessions: [JSONObject],
                                      versions: Set<String>, sources: [String:ArchiveVersionSource]?) throws {
        let roomIDs = Set(sessions.compactMap { $0["roomId"] as? String })
        let demoIDs = Set(sessions.flatMap { list($0,"demos").map { string($0,"id") } })
        let selectedRooms = try rooms.filter { roomIDs.contains(string($0,"id")) }.map { room -> JSONObject in
            var r = room
            r["demos"] = try refs(list(room,"demos").filter { demoIDs.contains(string($0,"id")) })
            return r
        }
        var manifestDoc: JSONObject = ["format":"demo-recorder-studio","version":1,"layout":"readable-v2","demoLayout":layout.rawValue,
                                       "rooms":selectedRooms,"sessions":sessions,"versions":versions.sorted()]
        if sessions.contains(where: { $0["traceDigest"] != nil }) { manifestDoc["mobileExtensionVersion"] = 1 }
        if let sources { manifestDoc["versionSources"] = sources.mapValues(\.json) }
        _ = try atomic(jsonData(manifestDoc,pretty:true),at:child(dir,archiveManifestName))
    }

    private func exportArchiveVersions(_ demos: [JSONObject], to dir: URL) throws -> [String:ArchiveVersionSource] {
        guard !demos.isEmpty else { return [:] }
        try ensureDirectory(child(dir,"原型"))
        try ensureDirectory(child(dir,".studio"))
        try ensureDirectory(child(dir,".studio/snapshots"))
        var names = Set<String>(), sources = [String:ArchiveVersionSource]()
        for demo in demos {
            let version = string(demo,"versionId")
            if sources[version] != nil { continue }
            let snapshot = try manifest(version)
            let original = archiveName(demo["bindingAlias"] as? String,fallback:"")
            var name = archiveName(demo["alias"] as? String,fallback:original)
            if name.isEmpty {
                let entry = snapshot.entries.first { string($0,"id") == string(demo,"entryId") }
                name = archiveName(entry?["title"] as? String,fallback:"原型")
            }
            let folder = try reserveName(name,in:child(dir,"原型"),used:&names,version:true)
            let source = ArchiveVersionSource(files:"原型/"+folder,
                                              manifest:".studio/snapshots/"+version+".json")
            try copySnapshotFiles(version,snapshot,to:child(dir,source.files))
            _ = try atomic(snapshot.canonical,at:child(dir,source.manifest))
            sources[version] = source
        }
        return sources
    }

    private func reserveName(_ stem: String, in parent: URL, used: inout Set<String>, version: Bool = false) throws -> String {
        while true {
            let name = availableArchiveName(stem,used:&used,version:version)
            if mkdir(child(parent,name).path,0o700) == 0 { return name }
            guard errno == EEXIST else { throw POSIXError(POSIXErrorCode(rawValue:errno) ?? .EIO) }
        }
    }

    @discardableResult
    private func publishDirectory(_ stage: URL, to parent: URL, stem: String) throws -> String {
        for suffix in 1...1000 {
            let name = suffix == 1 ? stem : stem+" ("+String(suffix)+")"
            if renamex_np(stage.path,child(parent,name).path,UInt32(RENAME_EXCL)) == 0 { return name }
            guard [EEXIST,ENOTEMPTY].contains(errno) else { throw POSIXError(POSIXErrorCode(rawValue:errno) ?? .EIO) }
        }
        throw StudioFailure("导出目录内同名文件夹过多。")
    }

    private func copySnapshotFiles(_ version: String, _ manifest: SnapshotManifest, to target: URL) throws {
        _ = try demoSnapshotFolder(version)
        for item in manifest.records {
            let name = string(item,"path"), bytes = try snapshotData(version,path:name)
            guard item["size"] as? Int == bytes.count, string(item,"hash") == sha(bytes) else { throw StudioFailure("原型快照资源已损坏。") }
            let file = child(target,name)
            try files.createDirectory(at:file.deletingLastPathComponent(),withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
            _ = try atomic(bytes,at:file)
        }
    }

    public func exportDemoSnapshot(_ version: String, alias: String, to destination: URL) throws -> JSONObject {
        _ = try demoSnapshotFolder(version)
        let manifest = try manifest(version)
        guard kind(try info(destination)) == S_IFDIR else { throw StudioFailure("请选择有效的导出目录。") }
        let parent = try physicalURL(destination)
        guard outside(parent,sessionsRoot), outside(parent,workspaceRoot) else { throw StudioFailure("请选择访谈库和作战室以外的导出位置。") }
        let clean = try nameLabel(alias.isEmpty ? "原型" : alias)
        let name = String(clean.precomposedStringWithCanonicalMapping.replacingOccurrences(of:"[^\\p{L}\\p{N} _-]+",with:" ",options:.regularExpression)
            .replacingOccurrences(of:" +",with:" ",options:.regularExpression)
            .trimmingCharacters(in:.whitespaces).prefix(40))
        let stem = (name.isEmpty ? "原型" : name) + "-" + version.prefix(8)
        let stage = child(parent,".studio-demo-"+uid())
        try ensureDirectory(stage)
        defer { try? files.removeItem(at:stage) }
        try copySnapshotFiles(version,manifest,to:stage)
        return ["folder":try publishDirectory(stage,to:parent,stem:stem)]
    }

    public func importSessions(_ source: URL) throws -> JSONObject {
        let st = try info(source)
        if kind(st) == S_IFREG, source.pathExtension.lowercased() == "drsession" {
            return try importSessionPackage(source)
        }
        let importer = try SessionImporter(store:self,source:source)
        return try importer.scan()
    }
    public func importReport(_ source: URL) throws -> String {
        if source.pathExtension.lowercased() == "drsession" {
            let result = try importSessionPackage(source)
            if let first = (result["mobileIds"] as? [String])?.first { return first }
            if let reason = list(result, "errors").first.map({ string($0, "reason") }), !reason.isEmpty {
                throw StudioFailure(reason)
            }
            throw StudioFailure("手机录制包中没有可打开的访谈。")
        }
        let input = try SessionImporter(store:self,source:source.deletingLastPathComponent())
        let names = try input.entries("")
        let jsonFiles = names.filter { $0.pathExtension.lowercased() == "json" }
        guard let id = try input.consume(dir:"",name:source.lastPathComponent,lone:jsonFiles.count == 1,item:nil) else {
            throw StudioFailure("请选择受支持的 v1 至 v4 JSON 访谈报告。")
        }
        return id
    }
    private func importSessionPackage(_ file: URL) throws -> JSONObject {
        let parent = try physicalURL(file.deletingLastPathComponent())
        let zipData = try checkedRead(parent, file.lastPathComponent, limit: 2048 * mib)
        let reader = try ZIPReader(zipData)
        guard reader.entries["studio-archive.json"] != nil else { throw StudioFailure("录制包根目录缺少 studio-archive.json。") }
        let manifest = try jsonObject(try reader.read("studio-archive.json"))
        guard let sessions = manifest["sessions"] as? [JSONObject], sessions.count <= 30000 else {
            throw StudioFailure("录制台归档清单无效。")
        }
        let temp = FileManager.default.temporaryDirectory.appendingPathComponent("drsession-" + uid(), isDirectory: true)
        try ensureDirectory(temp)
        defer { try? files.removeItem(at: temp) }
        for (key, entry) in reader.entries {
            let safe = try safeRelative(key)
            let isRaw = match(safe, #"^raw-demos/([a-f0-9]{64})/[^/]+$"#)
            if safe.hasPrefix("raw-demos/") && !isRaw { throw StudioFailure("离线原型原包路径无效：" + safe) }
            let limit = isRaw && safe.lowercased().hasSuffix(".zip") ? 512 * mib : 128 * mib
            guard entry.size <= limit else { throw StudioFailure("ZIP 成员超出大小限制：" + safe) }
            let data = try reader.read(key)
            if isRaw {
                let parts = safe.split(separator: "/")
                let expectedHash = String(parts[1])
                if sha(data) != expectedHash {
                    let ids = sessions.compactMap { $0["id"] as? String }
                    if !ids.isEmpty && ids.allSatisfy({ validUUID($0) || validVersion($0) }) {
                        return ["imported":0,"skipped":0,"addedFrames":0,"failed":ids.count,
                                "errors":ids.map { ["id":$0,"reason":"离线原型原包校验失败：" + safe] as JSONObject }]
                    }
                    throw StudioFailure("离线原型原包校验失败：" + safe)
                }
            }
            let target = child(temp, safe)
            try files.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            _ = try atomic(data, at: target, exclusive: true)
        }
        let importer = try SessionImporter(store: self, source: temp, mobileOnly: true)
        return try importer.scan()
    }
}

private final class SessionImporter {
    let store: StudioStore, base: URL, mobileOnly: Bool
    var fingerprints = [String:String]()
    var imported = 0, skipped = 0, added = 0, failed = 0
    var mobileIds = [String](), errors = [JSONObject]()
    var entriesLeft = 100_000, bytesLeft = 4 * 1024 * mib
    init(store: StudioStore, source: URL, mobileOnly: Bool = false) throws {
        guard kind(try info(source)) == S_IFDIR else { throw StudioFailure("请选择真实的访谈归档目录。") }
        base = try physicalURL(source)
        self.store = store
        self.mobileOnly = mobileOnly
        guard outside(base,store.sessionsRoot), outside(base,store.workspaceRoot) else { throw StudioFailure("请选择本地会话库以外的访谈归档目录。") }
        for item in try store.summaries() { if let fp = item["fingerprint"] as? String { fingerprints[fp] = string(item,"id") } }
    }
    func read(_ path: String, _ limit: Int) throws -> Data {
        let bytes = try checkedRead(base,path,limit:min(limit,bytesLeft))
        bytesLeft -= bytes.count
        return bytes
    }
    func checkDirectory(_ path: String, optional: Bool = false) throws {
        guard !path.isEmpty else { return }
        do { close(try openChecked(base,path,directory:true)) }
        catch let error as POSIXError where optional && error.code == .ENOENT {}
    }
    func entries(_ dir: String) throws -> [URL] {
        if !dir.isEmpty { close(try openChecked(base,dir,directory:true)) }
        let list = try files.contentsOfDirectory(at:dir.isEmpty ? base : child(base,dir),includingPropertiesForKeys:nil)
        entriesLeft -= list.count
        guard entriesLeft >= 0 else { throw StudioFailure("归档条目超过 100,000，请分批导入。") }
        return list
    }
    func scan() throws -> JSONObject {
        var queue = [("",0)]
        while let (dir,depth) = queue.popLast() {
            let folders = try entries(dir)
            if let marker = folders.first(where: { $0.lastPathComponent == archiveManifestName }) {
                do {
                    guard kind(try info(marker)) == S_IFREG else { throw StudioFailure("归档清单必须是普通文件。") }
                    try portable(dir)
                }
                catch { if dir.isEmpty { throw error }; failed += 1 }
                continue
            }
            if mobileOnly { throw StudioFailure("手机录制包根目录缺少 studio-archive.json。") }
            var json = [String]()
            for url in folders {
                let name = url.lastPathComponent
                if name.hasPrefix(".") { continue }
                let type = kind(try info(url))
                if type == S_IFREG, url.pathExtension.lowercased() == "json" { json.append(name) }
                if type == S_IFDIR, outside(url,store.sessionsRoot), outside(url,store.workspaceRoot), !["screenshots",archiveScreenshotsDir,"frames","node_modules"].contains(name) {
                    if depth >= 24 { failed += 1 } else { queue.append((joinPath(dir,name),depth+1)) }
                }
            }
            for name in json {
                do { _ = try consume(dir:dir,name:name,lone:json.count == 1,item:nil) }
                catch { failed += 1 }
            }
        }
        var result: JSONObject = ["imported":imported,"skipped":skipped,"addedFrames":added,"failed":failed]
        if !mobileIds.isEmpty { result["mobileIds"] = mobileIds }
        if !errors.isEmpty { result["errors"] = errors }
        return result
    }
    func consume(dir: String, name: String, lone: Bool, item: JSONObject?) throws -> String? {
        let sessionName = name.lowercased() == "session.json"
        let bytes = try read(joinPath(dir,name),64*mib)
        let raw: JSONObject
        do { raw = try jsonObject(bytes) }
        catch { if sessionName { throw error }; return nil }
        guard raw["schemaVersion"] is NSNumber, raw["events"] is [Any] else { return nil }
        let normalized = try StudioReport.transform("normalized",raw), report = try jsonObject(normalized)
        let digest = sha(normalized), legacy = (raw["schemaVersion"] as? Int ?? 4) < 4
        let fp = legacy ? try sha(StudioReport.transform("legacyFingerprint",raw)) : digest
        if let item {
            let expected = string(item,"digest")
            guard digest == expected || (item["traceDigest"] is String && sha(bytes) == expected) else {
                throw StudioFailure("归档会话与清单的指纹不符。")
            }
            if let source = item["immutableSourceDigest"] as? String, try immutableSourceDigest(report) != source {
                throw StudioFailure("归档来源摘要无效。")
            }
        }
        let id = try checkedID(item?["id"] as? String ?? fingerprints[fp] ?? fp)
        let stem = (name as NSString).deletingPathExtension
        let fallback = sessionName ? ((dir.isEmpty ? base.path : dir) as NSString).lastPathComponent : stem
        let title = String((item?["title"] as? String ?? fallback).prefix(250))
        let existing = fingerprints[fp] != nil && item == nil
        let count = list(report,"events").count
        let diagnostics = try FrameDiagnostics.checked(item.map { list($0,"frameDiagnostics") } ?? [],count:count)
        var mobileTrace: JSONObject?
        if let traceDigest = item?["traceDigest"] as? String {
            guard raw["schemaVersion"] as? Int == 4, item?["legacyPlan"] == nil else {
                throw StudioFailure("移动录制需要 v4 会话。")
            }
            let traceBytes = try read(joinPath(dir, MobileTrace.filename), MobileTrace.maxBytes)
            guard sha(traceBytes) == traceDigest else { throw StudioFailure("移动录制轨迹校验失败。") }
            let parsed = try jsonObject(traceBytes)
            try MobileTrace.validate(parsed, sessionID: id, report: report)
            let linked = Set(list(item ?? [:],"demos").map { string($0,"id") })
            guard list(report,"events").allSatisfy({ !($0["demoKey"] is String) || linked.contains(string($0,"demoKey")) }) else {
                throw StudioFailure("录制步骤引用了未知 Demo。")
            }
            mobileTrace = parsed
        }
        var published = false
        if !existing {
            let stage = child(store.sessionsRoot,".import-"+uid())
            try ensureDirectory(stage)
            defer { try? files.removeItem(at:stage) }
            try ensureDirectory(child(stage,"frames"))
            _ = try atomic(normalized,at:child(stage,"session.json"))
            var summary = summaryObject(title,report,fingerprint:fp)
            if item != nil { summary["origin"] = "imported" }
            _ = try atomic(jsonData(summary),at:child(stage,"summary.json"))
            if let mobileTrace, let item {
                _ = try atomic(jsonData(mobileTrace), at: child(stage, MobileTrace.filename))
                let binding: JSONObject = ["roomId": item["roomId"] ?? NSNull(), "demos": list(item, "demos"), "provenance": item["provenance"] ?? NSNull()]
                _ = try atomic(jsonData(binding), at: child(stage, "mobile-import.json"))
                let steps: [JSONObject] = (0..<count).map { ["index": $0, "capture": ["status": FrameCaptureStatus.mobileTraceOnly.rawValue]] }
                _ = try atomic(jsonData(["version": 1, "steps": steps]), at: child(stage, FrameDiagnostics.filename))
            }
            if legacy { _ = try atomic(bytes,at:child(stage,"legacy-source.json")) }
            if renamex_np(stage.path,child(store.sessionsRoot,id).path,UInt32(RENAME_EXCL)) == 0 { published = true }
            else if errno != EEXIST && errno != ENOTEMPTY { throw POSIXError(POSIXErrorCode(rawValue:errno) ?? .EIO) }
        }
        if published { imported += 1 }
        else {
            if item != nil {
                let storedReport = try store.storedJSON(id,"session.json")
                let storedDigest = try sha(StudioReport.transform("normalized", storedReport))
                if storedDigest != digest {
                    guard let expected = item?["immutableSourceDigest"] as? String,
                          try immutableSourceDigest(storedReport) == expected else {
                        throw StudioFailure("同一编号已存在不同报告。")
                    }
                }
            }
            skipped += 1
        }
        fingerprints[fp] = id
        if let plan = item?["legacyPlan"] as? JSONObject {
            let safeRaw = try jsonObject(StudioReport.transform("restoreLegacy",["plan":plan,"report":report]))
            let safe = try StudioReport.transform("legacyPlan",["raw":safeRaw,"report":report])
            _ = try store.sessionWrite(id,"legacy-replay.json",safe,exclusive:true)
        } else if legacy, id == fp {
            _ = try store.sessionWrite(id,"legacy-source.json",bytes,exclusive:true)
        }
        var paths = [String]()
        if let shots = item?["screenshotsDir"] as? String { paths.append(joinPath(dir,shots)) }
        else if sessionName || lone { paths += [joinPath(dir,"screenshots"),joinPath(dir,archiveScreenshotsDir),dir] }
        if !sessionName && !stem.isEmpty && stem != "." && stem != ".." {
            let paired = joinPath(dir,stem)
            var matches = false
            do {
                let other = try jsonObject(read(joinPath(paired,"session.json"),64*mib))
                let old = (other["schemaVersion"] as? Int ?? 4) < 4
                matches = try sha(StudioReport.transform(old ? "legacyFingerprint" : "normalized",other)) == fp
            } catch { matches = isMissing(error) }
            if matches { paths += [joinPath(paired,"screenshots"),joinPath(paired,archiveScreenshotsDir),paired] }
        }
        try collectFrames(id,raw:raw,dirs:paths)
        let prior = Set(store.storedFrameDiagnostics(id,count:count).compactMap { $0["index"] as? Int })
        var updates = FrameDiagnostics.portable(diagnostics.filter { !prior.contains($0["index"] as? Int ?? -1) })
        if published {
            let saved = try store.indexes(id,count:count)
            let live = Set(saved.frames).subtracting(saved.reconstructed)
            let shared = Set(updates.compactMap { $0["index"] as? Int })
            updates += (0..<count).filter { !prior.contains($0) && !shared.contains($0) }.map { index in
                ["index":index,"capture":["status":live.contains(index) ? "captured":"imported_without_frame"]]
            }
        }
        if !updates.isEmpty { try store.mergeFrameDiagnostics(id,updates:updates) }
        if let item {
            if !list(item,"replayIssues").isEmpty, try list(store.openSession(id),"replayIssues").isEmpty { try store.setReplayIssues(id,issues:list(item,"replayIssues")) }
            if !list(item,"pageHints").isEmpty { try store.setPageHints(id,hints:list(item,"pageHints")) }
        }
        return id
    }
    func collectFrames(_ id: String, raw: JSONObject, dirs: [String]) throws {
        let events = list(raw,"events")
        var duplicates = Set<Int>(), seen = Set<Int>(), mapping = [String:(Int,Int)]()
        for (i,e) in events.enumerated() {
            let seq: Int
            if let explicit = e["seq"], !(explicit is NSNull) {
                guard let n = explicit as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(), let integer = explicit as? Int else { continue }
                seq = integer
            } else { seq = i+1 }
            guard seq > 0 else { continue }
            if !seen.insert(seq).inserted { duplicates.insert(seq) }
            let view = (e["page"] as? JSONObject)?["view"] as? String ?? string(e,"view")
            mapping[namedStep(seq,view)] = (seq,i)
        }
        for dir in orderedUnique(dirs) {
            guard (try? kind(info(dir.isEmpty ? base : child(base,dir)))) == S_IFDIR else { continue }
            for url in try entries(dir) {
                let leaf = url.lastPathComponent, reconstructed = leaf.hasSuffix(".reconstructed.png")
                let name = reconstructed ? String(leaf.dropLast(".reconstructed.png".count))+".png" : leaf
                guard let (seq,i) = mapping[name], !duplicates.contains(seq), (try? kind(info(url))) == S_IFREG else { continue }
                do {
                    if let existing = try store.frameURL(id,index:i), !existing.reconstructed || reconstructed { continue }
                    if try store.writeFrame(id,index:i,data:read(joinPath(dir,leaf),24*mib),reconstructed:reconstructed) { added += 1 }
                } catch { failed += 1 }
            }
        }
    }
    func portable(_ dir: String) throws {
        let manifest = try jsonObject(read(joinPath(dir,archiveManifestName),48*mib))
        let invalid = StudioFailure("访谈归档清单无效。")
        guard string(manifest,"format") == "demo-recorder-studio", manifest["version"] as? Int == 1,
              let sessions = manifest["sessions"] as? [JSONObject], sessions.count <= 30000,
              let rooms = manifest["rooms"] as? [JSONObject], rooms.count <= 30000,
              let ids = manifest["versions"] as? [String], ids.count <= 12000 else { throw invalid }
        if let mobileExt = manifest["mobileExtensionVersion"] {
            guard mobileExt as? Int == 1 else { throw StudioFailure("不支持此移动录制协议版本。") }
        }
        if mobileOnly {
            guard manifest["mobileExtensionVersion"] as? Int == 1, !sessions.isEmpty,
                  sessions.allSatisfy({ $0["traceDigest"] is String }) else {
                throw StudioFailure("手机录制包缺少场次或轨迹清单。")
            }
        }
        var layout: ArchiveLayout?
        if let declared = manifest["layout"] {
            guard declared as? String == "readable-v2", let readable = ArchiveLayout(rawValue:string(manifest,"demoLayout")),
                  readable != .single || sessions.count == 1 else { throw invalid }
            layout = readable
        }
        let versions = Set(ids)
        guard versions.allSatisfy(validVersion) else { throw invalid }
        var used = Set<String>(), roomIDs = Set<String>(), seenIDs = Set<String>(), seenFolders = Set<String>()
        var embedded = [(String,ArchiveVersionSource)]()
        let items = try sessions.map { s -> JSONObject in
            let id = try checkedID(string(s,"id"))
            guard seenIDs.insert(id).inserted, validVersion(string(s,"digest")),
                  let ds = s["demos"] as? [JSONObject], (s["roomId"] is NSNull || validUUID(string(s,"roomId"))),
                  (s["provenance"] is NSNull || ["associated","recorded"].contains(string(s,"provenance"))) else { throw invalid }
            _ = try nameLabel(string(s,"title"))
            let folder: String
            switch layout {
            case .single:
                guard string(s,"folder") == "." else { throw invalid }
                folder = ""
            case .shared, .perSession:
                folder = try archiveRelative(s["folder"])
            case nil:
                let leaf = try archiveRelative(s["folder"])
                guard !leaf.hasPrefix("."), !leaf.contains("/"), leaf.utf16.count <= 250 else { throw invalid }
                folder = "sessions/"+leaf
            }
            if layout != nil, !seenFolders.insert(folder.lowercased()).inserted { throw invalid }
            var item = s
            item["folder"] = folder
            if let shots = s["screenshotsDir"] { item["screenshotsDir"] = try archiveRelative(shots) }
            else if layout != nil { item["screenshotsDir"] = archiveScreenshotsDir }
            if let sourceDigest = s["immutableSourceDigest"] {
                guard let text = sourceDigest as? String, validVersion(text) else { throw StudioFailure("归档来源摘要无效。") }
            }
            if let traceDigest = s["traceDigest"] {
                guard manifest["mobileExtensionVersion"] as? Int == 1, validUUID(id),
                      let text = traceDigest as? String, validVersion(text) else { throw StudioFailure("移动录制轨迹清单无效。") }
            }
            if let rawDemos = s["rawDemos"] {
                guard s["traceDigest"] is String, let list = rawDemos as? [JSONObject], list.count <= 100 else {
                    throw StudioFailure("离线原型清单无效。")
                }
            }
            let demos = try store.refs(ds)
            guard demos.count == ds.count else { throw invalid }
            item["demos"] = demos
            let linked = Set(demos.map { string($0,"versionId") })
            used.formUnion(linked)
            if layout == .perSession {
                let allowed = linked.intersection(versions)
                let sources = try archiveVersionSources(s["versionSources"],allowed:allowed,folder:folder)
                guard sources.count == allowed.count else { throw invalid }
                embedded += sources
            } else if s["versionSources"] != nil { throw invalid }
            if let room = s["roomId"] as? String { roomIDs.insert(room) }
            return item
        }
        var represented = Set<String>()
        for room in rooms {
            let id = string(room,"id")
            guard roomIDs.contains(id), represented.insert(id).inserted, let n = room["nextNumber"] as? Int, (1...1_000_000_000).contains(n),
                  let ds = room["demos"] as? [JSONObject] else { throw invalid }
            _ = try nameLabel(string(room,"name")); _ = try nameLabel(string(room,"prefix"))
            _ = try store.refs(ds)
        }
        guard represented == roomIDs, versions.isSubset(of:used) else { throw invalid }
        let sources: [(String,ArchiveVersionSource?)]
        if layout == nil || layout == .perSession {
            guard manifest["versionSources"] == nil else { throw invalid }
            sources = layout == nil ? orderedUnique(ids).map { ($0,nil) } : embedded.map { ($0.0,$0.1) }
        } else { sources = try archiveVersionSources(manifest["versionSources"],allowed:versions).map { ($0.0,$0.1) } }
        guard Set(sources.map(\.0)) == versions else { throw invalid }
        for item in items {
            guard let shots = item["screenshotsDir"] as? String else { continue }
            let folder = string(item,"folder"), root = folder.isEmpty ? dir : joinPath(dir,folder)
            try checkDirectory(root)
            try checkDirectory(joinPath(root,shots),optional:true)
        }
        for (id,source) in sources {
            try store.restoreSnapshot(id,source:source) { path,limit in
                self.entriesLeft -= 1
                guard self.entriesLeft >= 0 else { throw invalid }
                return try self.read(joinPath(dir,path),limit)
            }
        }
        try store.transaction {
            for room in rooms {
                let id = string(room,"id"), existing = try store.run("SELECT * FROM rooms WHERE id=?",[id]).first
                let demos = try store.refs(list(room,"demos") + (try existing.map(store.storedRefs) ?? []))
                try store.run("INSERT INTO rooms VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET next=max(rooms.next,excluded.next),demos=excluded.demos",
                    [id,string(room,"name"),string(room,"prefix"),room["nextNumber"],try store.jsonText(demos)])
            }
        }
        let archiveBase = dir.isEmpty ? base : child(base, dir)
        for s in items {
            do {
                var item = s
                var demos = list(s, "demos")
                for raw in list(s, "rawDemos") {
                    demos.append(try store.resolveRawDemo(raw, base: archiveBase))
                }
                let uniqueDemoIDs = Set(demos.map { string($0, "id") })
                guard uniqueDemoIDs.count == demos.count else { throw StudioFailure("会话重复引用了同一原型编号。") }
                item["demos"] = demos
                let folder = string(s,"folder")
                guard let id = try consume(dir:folder.isEmpty ? dir : joinPath(dir,folder),name:"session.json",lone:true,item:item) else { throw invalid }
                if s["traceDigest"] is String {
                    try store.acceptMobile(id, roomId: s["roomId"] as? String, demos: demos, provenance: s["provenance"] as? String)
                    mobileIds.append(id)
                } else {
                    try store.transaction {
                        let prior = try store.run("SELECT * FROM sessions WHERE id=?",[id]).first
                        if let prior {
                            if try store.storedRefs(prior).isEmpty, !demos.isEmpty {
                                try store.persistBinding(id,roomId:prior["room"] as? String,demos:demos,provenance:s["provenance"] as? String)
                            }
                        } else {
                            try store.persistBinding(id,roomId:s["roomId"] as? String,demos:demos,provenance:s["provenance"] as? String)
                        }
                    }
                }
                try? store.refreshDemoNote(id)
            } catch {
                failed += 1
                if s["traceDigest"] is String {
                    errors.append(["id": string(s, "id"), "reason": error.localizedDescription])
                }
            }
        }
    }
}
