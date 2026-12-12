import Foundation
import Darwin

// Each newline commits one independent record. Never serialize a guest message
// directly: normalize the public event and filter private replay evidence separately.
public final class DesktopJournal: @unchecked Sendable {
    static let filename = "desktop-journal.jsonl"
    static let limit = 64*mib
    private let handle: FileHandle
    private let lock = NSLock()
    private var size = 0
    private var traceBytes = 0

    fileprivate init(directory: Int32, id: String, demoId: String) throws {
        let fd = openat(directory,Self.filename,O_WRONLY | O_CREAT | O_EXCL | O_APPEND | O_CLOEXEC | O_NOFOLLOW,0o600)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue:errno) ?? .EIO) }
        handle = FileHandle(fileDescriptor:fd,closeOnDealloc:true)
        try write(["version":1,"id":id,"pid":getpid(),"demoId":demoId])
    }

    private func write(_ record: JSONObject) throws {
        var data = try jsonData(record)
        data.append(10)
        if record["trace"] != nil {
            guard traceBytes + data.count <= DesktopTrace.limit else { return }
            traceBytes += data.count
        }
        guard size + data.count <= Self.limit else { throw StudioFailure("录制恢复日志已达上限。") }
        try handle.write(contentsOf:data)
        size += data.count
    }

    fileprivate static func normalized(_ event: JSONObject) throws -> JSONObject {
        let report = try StudioReport.normalize(["schemaVersion":4,"startedAt":0,"events":[event]])
        guard let clean = list(report,"events").first else { throw StudioFailure("录制步骤无效。") }
        return clean
    }

    // Calls from a recording are serialized on its journal queue.
    public func append(index: Int, event: JSONObject, trace: JSONObject? = nil) throws {
        lock.lock()
        defer { lock.unlock() }
        try checkedIndex(index)
        let clean = try Self.normalized(event)
        try write(["index":index,"event":clean])
        if let trace, let safe = DesktopTrace.step(index,event:clean,version:string(trace,"versionId"),raw:trace) {
            try write(["index":index,"trace":safe])
        }
    }

    public func append(index: Int, capture: FrameCaptureStatus) throws {
        lock.lock()
        defer { lock.unlock() }
        try checkedIndex(index)
        try write(["index":index,"capture":["status":capture.rawValue]])
    }
}

private struct InterruptedRecording {
    let demoId: String
    var events = [JSONObject]()
    var captures = [Int:JSONObject]()
    var traces = [Int:JSONObject]()

    init?(id: String, data: Data) {
        var remaining = data[...]
        func nextLine() -> JSONObject? {
            guard let newline = remaining.firstIndex(of:10) else { return nil }
            let row = remaining[..<newline]
            remaining = remaining[(newline+1)...]
            guard row.count <= 256*1024 else { return nil }
            return try? jsonObject(Data(row))
        }
        guard let header = nextLine(), jsonInteger(header["version"]) == 1, string(header,"id") == id,
              let pid = jsonInteger(header["pid"]).flatMap(Int32.init(exactly:)), pid > 0,
              kill(pid,0) == -1, errno == ESRCH, let demoId = header["demoId"] as? String else { return nil }
        self.demoId = demoId
        while let row = nextLine() {
            if row["event"] == nil, row["capture"] != nil || row["trace"] != nil {
                guard let index = jsonInteger(row["index"]), events.indices.contains(index) else { continue }
                if let capture = row["capture"] as? JSONObject,
                   let status = FrameCaptureStatus(rawValue:string(capture,"status")) {
                    captures[index] = ["index":index,"capture":["status":status.rawValue]]
                }
                if let trace = row["trace"] as? JSONObject, jsonInteger(trace["index"]) == index {
                    traces[index] = trace
                }
                continue
            }
            guard let index = jsonInteger(row["index"]), (0..<30000).contains(index),
                  let event = row["event"] as? JSONObject, let clean = try? DesktopJournal.normalized(event) else { break }
            if index == events.count {
                events.append(clean)
            } else if index == events.count-1, string(events[index],"type") == "switch", string(clean,"type") == "switch",
                      events[index]["at"] as? Double == clean["at"] as? Double,
                      string(events[index],"demoKey") == string(clean,"demoKey") {
                for key in ["view","pageId","pageSource","viewportW","viewportH"] where clean[key] != nil {
                    events[index][key] = clean[key]
                }
            } else { break }
        }
    }
}

extension StudioStore {
    func startDesktopJournal(_ id: String, demoId: String) throws -> DesktopJournal {
        let directory = try openChecked(sessionsRoot,checkedID(id),directory:true)
        defer { close(directory) }
        return try DesktopJournal(directory:directory,id:id,demoId:demoId)
    }

    func removeDesktopJournal(_ id: String) {
        guard let directory = try? openChecked(sessionsRoot,checkedID(id),directory:true) else { return }
        defer { close(directory) }
        unlinkat(directory,DesktopJournal.filename,0)
    }

    public func recoverDesktopRecordings() throws -> [String:Int] {
        var recovered = [String:Int]()
        for id in try files.contentsOfDirectory(atPath:sessionsRoot.path) where validUUID(id) {
            // A single damaged or concurrently removed directory cannot block other drafts.
            if let count = try? recoverDesktopRecording(id) { recovered[id] = count }
        }
        return recovered
    }

    private func recoverDesktopRecording(_ id: String) throws -> Int? {
        guard try readOptional(sessionsRoot,id+"/summary.json",limit:16*1024) == nil,
              let bytes = try readOptional(sessionsRoot,id+"/"+DesktopJournal.filename,limit:DesktopJournal.limit),
              let draft = InterruptedRecording(id:id,data:bytes) else { return nil }
        let metadata = try storedJSON(id,"recording.json",limit:16*1024)
        let title = try nameLabel(string(metadata,"title"))
        let encoded: Data
        if let saved = try readOptional(sessionsRoot,id+"/session.json",limit:64*mib) {
            // A stop or an earlier recovery may already have committed the full report.
            encoded = try StudioReport.transform("normalized",jsonObject(saved))
        } else {
            guard !draft.events.isEmpty else { return nil }
            encoded = try StudioReport.transform("normalized",["schemaVersion":4,"demoId":draft.demoId,
                "sessionTitle":title,"startedAt":string(metadata,"startedAt"),"endedAt":NSNull(),"events":draft.events])
            guard try sessionWrite(id,"session.json",encoded,exclusive:true) else { return nil }
        }
        let report = try jsonObject(encoded), events = list(report,"events")
        try checkRecoveredFrames(id,count:events.count)
        let diagnostics = draft.captures.filter { events.indices.contains($0.key) }.map(\.value)
        let traces = draft.traces.keys.sorted().compactMap { draft.traces[$0] }
        try? saveCaptureEvidence(id,events:events,frameDiagnostics:diagnostics,desktopSteps:traces)
        var summary = summaryObject(title,report,fingerprint:sha(encoded))
        summary["recovered"] = true
        guard try sessionWrite(id,"summary.json",jsonData(summary),exclusive:true) else { return nil }
        return events.count
    }

    private func checkRecoveredFrames(_ id: String, count: Int) throws {
        let frames = try indexes(id,count:count)
        let directory = try openChecked(sessionsRoot,id+"/frames",directory:true)
        defer { close(directory) }
        let refs = Set(frames.reconstructed)
        for index in frames.frames {
            let file = String(index) + (refs.contains(index) ? ".reconstructed.png" : ".png")
            let path = id+"/frames/"+file
            do { try validatePNG(checkedRead(sessionsRoot,path,limit:24*mib)) }
            catch is StudioFailure {
                // Keep torn PNG bytes for diagnosis, outside the frame index. Never
                // overwrite evidence from another attempt at recovery.
                if renameatx_np(directory,file,directory,file+".damaged",UInt32(RENAME_EXCL)) != 0 {
                    if errno == EEXIST,
                       renameatx_np(directory,file,directory,file+".damaged-"+uid(),UInt32(RENAME_EXCL)) == 0 { continue }
                    throw POSIXError(POSIXErrorCode(rawValue:errno) ?? .EIO)
                }
            }
        }
    }
}
