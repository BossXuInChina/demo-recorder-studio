import Foundation
import Darwin
import CArchiveSupport

func checkedIndex(_ i: Int) throws {
    guard (0..<30000).contains(i) else { throw StudioFailure("步骤编号无效。") }
}
func validatePNG(_ data: Data) throws {
    let invalid = StudioFailure("步骤画面不是有效的 PNG。")
    guard data.count >= 45, data.count <= 24*mib,
          data.prefix(8).elementsEqual([137,80,78,71,13,10,26,10]) else { throw invalid }
    func big(_ i: Int) -> Int {
        Int(data[i]) << 24 | Int(data[i+1]) << 16 | Int(data[i+2]) << 8 | Int(data[i+3])
    }
    let width = big(16), height = big(20)
    guard big(8) == 13, data[12..<16].elementsEqual("IHDR".utf8), width > 0, height > 0,
          width <= 40_000_000 / height else { throw invalid }
    var found = false, cursor = 8
    while cursor+12 <= data.count {
        let length = big(cursor), end = cursor+8+length
        guard end+4 <= data.count,
              data.withUnsafeBytes({ Int(studio_crc32($0.baseAddress!.advanced(by:cursor+4),length+4)) }) == big(end) else { throw invalid }
        let tag = data[cursor+4..<cursor+8]
        if tag.elementsEqual("IDAT".utf8), length > 0 { found = true }
        if tag.elementsEqual("IEND".utf8) {
            guard length == 0, end+4 == data.count, found else { throw invalid }
            return
        }
        cursor = end+4
    }
    throw invalid
}
func namedStep(_ seq: Int, _ view: String) -> String {
    let slug = view.replacingOccurrences(of:"[^A-Za-z0-9_-]+",with:"-",options:.regularExpression).trimmingCharacters(in:CharacterSet(charactersIn:"-"))
    return String(format:"step-%02ld-",seq)+(slug.isEmpty ? "unknown" : slug)+".png"
}
func summaryObject(_ title: String, _ report: JSONObject, fingerprint: String) -> JSONObject {
    let sourceDigest = (try? immutableSourceDigest(report)) ?? fingerprint
    return ["title":title,"startedAt":report["startedAt"]!,"endedAt":report["endedAt"] ?? NSNull(),
            "count":list(report,"events").count,"fingerprint":fingerprint,"immutableSourceDigest":sourceDigest]
}
func immutableSourceDigest(_ report: JSONObject) throws -> String {
    sha(try StudioReport.transform("immutableSource", report))
}
func sortedDigest(_ value: Any) throws -> String {
    sha(try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys, .withoutEscapingSlashes]))
}
extension StudioStore {
    func refreshDemoNote(_ id: String) throws {
        let binding = try sessionInfo(id), demos = list(binding,"demos")
        var lines = ["归档原型"]
        if demos.isEmpty { lines.append("尚未关联原型") }
        else {
            let source = string(binding,"provenance")
            lines.append(source == "recorded" ? "录制时保存" : source == "associated" ? "录制后补充关联" : "已关联")
            lines.append("共享快照路径相对于应用的用户数据目录。")
            for demo in demos {
                let version = string(demo,"versionId"), entry = string(demo,"entryId")
                let cleanEntry = String(decoding:try JSONEncoder().encode(entry),as:UTF8.self)
                lines += ["",string(demo,"alias"),"版本 " + version.prefix(8) + " (" + version + ")",
                          "入口 " + cleanEntry,"作战室/versions/" + version + "/files"]
            }
        }
        _ = try sessionWrite(id,"关联原型说明.txt",Data((lines.joined(separator:"\n")+"\n").utf8))
    }
    func sessionDir(_ id: String) throws -> URL {
        let id = try checkedID(id)
        let fd = try openChecked(sessionsRoot,id,directory:true)
        close(fd)
        return child(sessionsRoot,id)
    }
    func storedJSON(_ id: String, _ name: String, limit: Int = 64*mib) throws -> JSONObject {
        try jsonObject(checkedRead(sessionsRoot,checkedID(id)+"/"+name,limit:limit))
    }
    func sessionWrite(_ id: String, _ suffix: String, _ data: Data, exclusive: Bool = false) throws -> Bool {
        let path = try safeRelative(checkedID(id)+"/"+suffix)
        let parts = path.split(separator:"/"), name = String(parts.last!)
        let dir = try openChecked(sessionsRoot,parts.dropLast().joined(separator:"/"),directory:true)
        defer { close(dir) }
        let temp = "."+uid()+".tmp"
        let fd = openat(dir,temp,O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC,0o600)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue:errno) ?? .EIO) }
        defer { unlinkat(dir,temp,0) }
        let f = FileHandle(fileDescriptor:fd,closeOnDealloc:true)
        try f.write(contentsOf:data)
        try f.close()
        if exclusive {
            if linkat(dir,temp,dir,name,0) == 0 { return true }
            if errno == EEXIST { return false }
        } else if renameat(dir,temp,dir,name) == 0 { return true }
        throw POSIXError(POSIXErrorCode(rawValue:errno) ?? .EIO)
    }
    public func finishSession(_ id: String, report raw: JSONObject, frameDiagnostics: [JSONObject] = [], desktopSteps: [JSONObject] = []) throws {
        let encoded = try StudioReport.transform("normalized",raw)
        let report = try jsonObject(encoded), fp = sha(encoded)
        let draft = try storedJSON(id,"recording.json",limit:16*1024)
        if try !sessionWrite(id,"session.json",encoded,exclusive:true) {
            guard try sha(StudioReport.transform("normalized",storedJSON(id,"session.json"))) == fp else { throw StudioFailure("已归档的访谈不可覆盖。") }
        }
        try saveCaptureEvidence(id,events:list(report,"events"),frameDiagnostics:frameDiagnostics,desktopSteps:desktopSteps)
        _ = try sessionWrite(id,"summary.json",jsonData(summaryObject(string(draft,"title"),report,fingerprint:fp)),exclusive:true)
        removeDesktopJournal(id)
        try? refreshDemoNote(id)
    }
    func saveCaptureEvidence(_ id: String, events: [JSONObject], frameDiagnostics: [JSONObject], desktopSteps: [JSONObject]) throws {
        if !frameDiagnostics.isEmpty {
            let steps = try FrameDiagnostics.checked(frameDiagnostics,count:events.count)
            _ = try sessionWrite(id,FrameDiagnostics.filename,jsonData(["version":1,"steps":steps]),exclusive:true)
        }
        if !desktopSteps.isEmpty {
            let steps = try DesktopTrace.checked(desktopSteps,events:events)
            if !steps.isEmpty {
                _ = try sessionWrite(id,DesktopTrace.filename,jsonData(["version":1,"sessionId":id,"steps":steps]),exclusive:true)
            }
        }
    }
    @discardableResult
    public func writeFrame(_ id: String, index: Int, data: Data, reconstructed: Bool = false) throws -> Bool {
        try checkedIndex(index)
        try validatePNG(data)
        if reconstructed, let existing = try frameURL(id,index:index), !existing.reconstructed { return false }
        return try sessionWrite(id,"frames/"+String(index)+(reconstructed ? ".reconstructed.png" : ".png"),data,exclusive:true)
    }
    public func frameURL(_ id: String, index: Int) throws -> (url: URL, reconstructed: Bool)? {
        try checkedIndex(index)
        let path = try checkedID(id)+"/frames/"+String(index)
        for (suffix,reference) in [(".png",false),(".reconstructed.png",true)] {
            do {
                let fd = try openChecked(sessionsRoot,path+suffix)
                defer { close(fd) }
                var st = stat()
                guard fstat(fd,&st) == 0, kind(st) == S_IFREG, st.st_size <= 24*mib else { throw StudioFailure("步骤画面类型或大小无效。") }
                return (child(sessionsRoot,path+suffix),reference)
            } catch { if !isMissing(error) { throw error } }
        }
        return nil
    }
    public func frame(_ id: String, index: Int) throws -> (data: Data, reconstructed: Bool)? {
        try checkedIndex(index)
        let path = try checkedID(id)+"/frames/"+String(index)
        for (suffix,r) in [(".png",false),(".reconstructed.png",true)] {
            if let d = try readOptional(sessionsRoot,path+suffix,limit:24*mib) { return (d,r) }
        }
        return nil
    }
    func indexes(_ id: String, count: Int) throws -> (frames:[Int],reconstructed:[Int]) {
        let dir = child(try sessionDir(id),"frames")
        guard kind(try info(dir)) == S_IFDIR else { throw StudioFailure("步骤目录无效。") }
        var originals = Set<Int>(), refs = Set<Int>()
        for file in try files.contentsOfDirectory(at:dir,includingPropertiesForKeys:[.isRegularFileKey,.isSymbolicLinkKey]) {
            let name = file.lastPathComponent, parts = name.split(separator:".",omittingEmptySubsequences:false)
            guard (parts.count == 2 || (parts.count == 3 && parts[1] == "reconstructed")), parts.last == "png",
                  let i = Int(parts[0]), i >= 0, i < count, i < 30000, String(i) == parts[0] else { continue }
            let value = try file.resourceValues(forKeys:[.isRegularFileKey,.isSymbolicLinkKey])
            if value.isRegularFile == true && value.isSymbolicLink != true {
                if parts.count == 3 { refs.insert(i) } else { originals.insert(i) }
            }
        }
        return (originals.union(refs).sorted(),refs.subtracting(originals).sorted())
    }
    private func validArchiveDate(_ raw: Any?) -> Bool {
        guard let text = raw as? String, text.utf8.count <= 48 else { return false }
        return (try? Date.ISO8601FormatStyle(includingFractionalSeconds:text.contains(".")).parse(text)) != nil
    }
    // Rebuild display metadata in memory only. An invalid original summary must
    // remain available for inspection, and a draft without a summary stays hidden.
    func readableSummary(_ id: String, report: JSONObject? = nil) throws -> JSONObject? {
        do {
            guard let data = try readOptional(sessionsRoot,checkedID(id)+"/summary.json",limit:16*1024) else { return nil }
            let item = try jsonObject(data)
            guard (try? nameLabel(string(item,"title"))) != nil, validArchiveDate(item["startedAt"]),
                  item["endedAt"] == nil || item["endedAt"] is NSNull || validArchiveDate(item["endedAt"]),
                  let count = jsonInteger(item["count"]), (0...30000).contains(count) else {
                throw StudioFailure("访谈摘要无效。")
            }
            return item
        } catch {
            let encoded = try StudioReport.transform("normalized",report ?? storedJSON(id,"session.json"))
            let normalized = try jsonObject(encoded)
            let draft = try? storedJSON(id,"recording.json",limit:16*1024)
            let title = (try? nameLabel(string(normalized,"sessionTitle"))) ??
                        (try? nameLabel(string(draft ?? [:],"title"))) ?? "访谈 "+id.prefix(8)
            var item = summaryObject(title,normalized,fingerprint:sha(encoded))
            item["archiveWarning"] = "访谈摘要损坏，已从原报告读取信息。"
            return item
        }
    }
    func summaries() throws -> [JSONObject] {
        var items = [JSONObject]()
        for name in try files.contentsOfDirectory(atPath:sessionsRoot.path) where validUUID(name) || validVersion(name) {
            guard (try? kind(info(child(sessionsRoot,name)))) == S_IFDIR else { continue }
            do {
                guard var item = try readableSummary(name) else { continue }
                item["id"] = name
                items.append(item)
            } catch {
                items.append(["id":name,"title":"访谈 "+name.prefix(8),"startedAt":"","count":0,"unavailable":true,
                              "archiveWarning":"摘要和报告均无法读取，原文件已保留。"])
            }
        }
        return items
    }
    public func listSessions() throws -> [JSONObject] {
        try summaries().map { summary in
            var r = summary
            r.removeValue(forKey:"fingerprint")
            let id = string(r,"id")
            do {
                r["frameCount"] = try indexes(id,count:r["count"] as? Int ?? 0).frames.count
                r.merge(try sessionInfo(id)) { _,new in new }
            } catch {
                r["frameCount"] = 0
                r["unavailable"] = true
                r["archiveWarning"] = "访谈目录或关联信息无法读取，原文件已保留。"
            }
            do {
                if let d = try readOptional(sessionsRoot,id+"/last-longshot.json",limit:1024) {
                    let history = try jsonObject(d)
                    guard validArchiveDate(history["at"]), let pages = jsonInteger(history["pages"]), pages > 0,
                          let missing = jsonInteger(history["missing"]), missing >= 0 else { throw StudioFailure("导出记录无效。") }
                    r["lastLongshotExport"] = history
                }
            } catch {
                r["archiveWarning"] = string(r,"archiveWarning")+"长图导出记录损坏，导出时间未知。"
            }
            return r
        }.sorted {
            let a = string($0,"startedAt"), b = string($1,"startedAt")
            return a == b ? string($0,"id") < string($1,"id") : a > b
        }
    }
    func checkedIssues(_ issues: [JSONObject], count: Int) throws -> [JSONObject] {
        var last = -1
        guard issues.count <= 30000 else { throw StudioFailure("补图记录超限。") }
        return try issues.map { issue in
            let why = string(issue,"reason").trimmingCharacters(in:.whitespacesAndNewlines)
            guard let a = issue["start"] as? Int, let b = issue["end"] as? Int, a > last, b >= a, b < count, !why.isEmpty, why.utf16.count <= 300, !hasControl(why) else { throw StudioFailure("步骤补图范围无效。") }
            last = b
            return ["start":a,"end":b,"reason":why]
        }
    }
    public func openSession(_ id: String) throws -> JSONObject {
        let report = try storedJSON(id,"session.json")
        guard let summary = try readableSummary(id,report:report) else { throw StudioFailure("访谈归档尚未完成。") }
        let count = list(report,"events").count, indexes = try indexes(id,count:count)
        var result = try sessionInfo(id)
        result["title"] = summary["title"]
        result["recovered"] = summary["recovered"]
        result["archiveWarning"] = summary["archiveWarning"]
        result["origin"] = summary["origin"] ?? (id.count == 36 ? "recorded":"imported")
        result["report"] = report
        result["frames"] = indexes.frames
        result["reconstructed"] = indexes.reconstructed
        if let data = try? readOptional(sessionsRoot,id+"/replay-issues.json",limit:24*mib) {
            result["replayIssues"] = try? checkedIssues(jsonArray(data),count:count)
        }
        if let data = try? readOptional(sessionsRoot,id+"/pages-inferred.json",limit:24*mib),
           let hints = try? jsonArray(data), hints.count <= 30000 {
            result["pageHints"] = try? jsonArray(StudioReport.transform("validHints",hints))
        }
        var mobile = false
        if let traceData = try readOptional(sessionsRoot,id+"/"+MobileTrace.filename,limit:MobileTrace.maxBytes) {
            let trace = try jsonObject(traceData)
            try MobileTrace.validate(trace, sessionID: id, report: report)
            result["mobileTrace"] = trace
            if let omit = MobileTrace.sampleStart(trace) { result["shareOmitFrom"] = omit }
            mobile = true
        }
        result["frameDiagnostics"] = FrameDiagnostics.resolved(events:list(report,"events"),frames:indexes.frames,
            reconstructed:indexes.reconstructed,stored:storedFrameDiagnostics(id,count:count),issues:list(result,"replayIssues"),mobile:mobile)
        return result
    }

    public func sourceReceipt(_ id: String) throws -> JSONObject? {
        let id = try checkedID(id)
        do { _ = try sessionDir(id) } catch where isMissing(error) { return nil }
        if let data = try readOptional(sessionsRoot, id + "/source-receipt.json", limit: 16384) {
            return try jsonObject(data)
        }
        let info = try storedJSON(id, "summary.json", limit: 16384)
        var receipt: JSONObject = [
            "legacy": true,
            "title": info["title"] ?? "",
            "count": info["count"] ?? 0,
            "digest": info["fingerprint"] ?? ""
        ]
        if let traceBytes = try readOptional(sessionsRoot, id + "/" + MobileTrace.filename, limit: MobileTrace.maxBytes) {
            receipt["traceDigest"] = sha(traceBytes)
        }
        return receipt
    }

    public func commitMobile(id: String, report raw: JSONObject, trace: JSONObject,
                             roomId: String?, demos: [JSONObject], provenance: String? = "recorded",
                             sourceReceipt: JSONObject? = nil) throws {
        let id = try checkedID(id)
        let encoded = try StudioReport.transform("normalized", raw)
        let report = try jsonObject(encoded)
        try MobileTrace.validate(trace, sessionID: id, report: report)
        let cleanDemos = try refs(demos)
        let fp = sha(encoded)
        let title = string(report, "sessionTitle").isEmpty ? "访谈" : string(report, "sessionTitle")
        let binding: JSONObject = ["roomId": roomId as Any? ?? NSNull(), "demos": cleanDemos, "provenance": provenance as Any? ?? NSNull()]

        let stage = child(sessionsRoot, ".import-" + uid())
        try ensureDirectory(stage)
        defer { try? files.removeItem(at: stage) }
        try ensureDirectory(child(stage, "frames"))
        _ = try atomic(encoded, at: child(stage, "session.json"))
        if let sourceReceipt {
            _ = try atomic(jsonData(sourceReceipt), at: child(stage, "source-receipt.json"))
        }
        _ = try atomic(jsonData(trace), at: child(stage, MobileTrace.filename))
        _ = try atomic(jsonData(binding), at: child(stage, "mobile-import.json"))
        let events = list(report, "events")
        let steps: [JSONObject] = events.indices.map { ["index": $0, "capture": ["status": FrameCaptureStatus.mobileTraceOnly.rawValue]] }
        _ = try atomic(jsonData(["version": 1, "steps": steps]), at: child(stage, FrameDiagnostics.filename))
        _ = try atomic(jsonData(summaryObject(title, report, fingerprint: fp)), at: child(stage, "summary.json"))

        var published = false
        if renamex_np(stage.path, child(sessionsRoot, id).path, UInt32(RENAME_EXCL)) == 0 {
            published = true
        } else if errno != EEXIST && errno != ENOTEMPTY {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
        if !published {
            let prior = try openSession(id)
            let receipt = try storedJSON(id, "mobile-import.json")
            func versionSignature(_ items: [JSONObject]) -> [[String]] {
                items.map { [string($0, "id"), string($0, "versionId"), string($0, "entryId")] }
                    .sorted { $0[0] < $1[0] }
            }
            if try sortedDigest(versionSignature(list(receipt, "demos"))) != sortedDigest(versionSignature(cleanDemos)) {
                throw StudioFailure("同一编号已关联不同原型。")
            }
            let priorReport = prior["report"] as? JSONObject ?? [:]
            let priorTrace = prior["mobileTrace"] as? JSONObject ?? [:]
            if try immutableSourceDigest(priorReport) != immutableSourceDigest(report) ||
               sortedDigest(priorTrace) != sortedDigest(trace) {
                throw StudioFailure("同一编号已有不同的访谈内容。")
            }
            if let sourceReceipt {
                _ = try sessionWrite(id, "source-receipt.json", jsonData(sourceReceipt), exclusive: true)
            }
        }
        try acceptMobile(id, roomId: roomId, demos: cleanDemos, provenance: provenance)
        try? refreshDemoNote(id)
    }

    public func recoverMobileImports() throws {
        for id in try files.contentsOfDirectory(atPath:sessionsRoot.path) where validUUID(id) || validVersion(id) {
            try? recoverMobileImport(id)
        }
    }
    private func recoverMobileImport(_ id: String) throws {
        guard let data = try readOptional(sessionsRoot, id + "/mobile-import.json", limit: 2 * mib),
              try readableSummary(id) != nil else { return }
        let binding = try jsonObject(data)
        try acceptMobile(id, roomId: binding["roomId"] as? String, demos: list(binding, "demos"), provenance: binding["provenance"] as? String)
        if let markerData = try readOptional(sessionsRoot, id + "/.mobile-upgrade", limit: 512),
           let upgrade = try? jsonObject(markerData),
           let from = upgrade["from"] as? Int,
           let privateDigest = upgrade["privateDigest"] as? String,
           let traceData = try readOptional(sessionsRoot, id + "/" + MobileTrace.filename, limit: MobileTrace.maxBytes),
           let trace = try? jsonObject(traceData),
           MobileTrace.sampleStart(trace) == from,
           (try? sortedDigest(trace)) == privateDigest {
            let framesDir = child(try sessionDir(id), "frames")
            if let names = try? files.contentsOfDirectory(atPath: framesDir.path) {
                for name in names where name.hasSuffix(".reconstructed.png") {
                    if let idx = Int(name.dropLast(".reconstructed.png".count)), idx >= from {
                        try? files.removeItem(at: child(framesDir, name))
                    }
                }
            }
            try queueRebuild(id, force: true)
            try? files.removeItem(at: child(try sessionDir(id), ".mobile-upgrade"))
        }
    }
    public func setReplayIssues(_ id: String, issues: [JSONObject]) throws {
        guard let count = try readableSummary(id)?["count"] as? Int else { throw StudioFailure("访谈归档尚未完成。") }
        _ = try sessionWrite(id,"replay-issues.json",jsonData(checkedIssues(issues,count:count)))
    }
    public func setPageHints(_ id: String, hints: [JSONObject]) throws {
        guard hints.count <= 30000 else { throw StudioFailure("推断页面信息超限。") }
        try transaction {
            let opened = try openSession(id)
            let frames = Set(opened["frames"] as? [Int] ?? [])
            let valid = try jsonArray(StudioReport.transform("validHints",list(opened,"pageHints")+hints))
            var map = [Int: JSONObject]()
            for h in valid { if let i = h["index"] as? Int, frames.contains(i) { map[i] = h } }
            _ = try sessionWrite(id,"pages-inferred.json",jsonData(map.keys.sorted().compactMap{map[$0]}))
        }
    }
    public func legacyReport(_ id: String) throws -> JSONObject? {
        _ = try checkedID(id)
        if let raw = try readOptional(sessionsRoot,id+"/legacy-source.json",limit:64*mib) { return try jsonObject(raw) }
        guard let data = try readOptional(sessionsRoot,id+"/legacy-replay.json",limit:64*mib) else { return nil }
        return try jsonObject(StudioReport.transform("restoreLegacy",["plan":jsonObject(data),"report":storedJSON(id,"session.json")]))
    }
    public func markLongshotExported(_ id: String, pages: Int, missing: Int) throws {
        guard pages > 0, missing >= 0 else { throw StudioFailure("导出记录无效。") }
        _ = try sessionWrite(id,"last-longshot.json",jsonData(["at":isoNow(),"pages":pages,"missing":missing]))
    }
    @discardableResult
    public func renameSession(_ id: String, title: String) throws -> String {
        let title = try nameLabel(title)
        return try transaction {
            var s = try storedJSON(id,"summary.json",limit:16*1024)
            let existingReport = try checkedRead(sessionsRoot,checkedID(id)+"/session.json",limit:64*mib)
            var r = try jsonObject(existingReport)
            r["sessionTitle"] = title
            s["title"] = title
            _ = try sessionWrite(id,"session.json",StudioReport.transform("normalized",r))
            do { _ = try sessionWrite(id,"summary.json",jsonData(s)) }
            catch { _ = try? sessionWrite(id,"session.json",existingReport); throw error }
            return title
        }
    }
    public func deleteSessions(_ ids: [String]) throws -> JSONObject {
        var removed = [String](), failed = 0
        for id in orderedUnique(ids) {
            do {
                let dir = try sessionDir(id), tomb = child(sessionsRoot,".delete-"+uid())
                _ = try storedJSON(id,"summary.json",limit:16*1024)
                var moved = false
                do {
                    try transaction {
                        try files.moveItem(at:dir,to:tomb)
                        moved = true
                        try run("DELETE FROM sessions WHERE id=?",[id])
                    }
                } catch {
                    if moved { try files.moveItem(at:tomb,to:dir) }
                    throw error
                }
                try files.removeItem(at:tomb)
                removed.append(id)
            } catch { failed += 1 }
        }
        return ["deleted":removed.count,"removedIds":removed,"failed":failed]
    }
}
