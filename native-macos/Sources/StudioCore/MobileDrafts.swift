import Foundation
import SQLite3
import Darwin

private let transientDestructor = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

final class SQLiteHandle {
    private var db: OpaquePointer?
    private let lock = NSRecursiveLock()

    init(path: String, synchronousFull: Bool = false) throws {
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX | SQLITE_OPEN_NOFOLLOW
        guard sqlite3_open_v2(path, &db, flags, nil) == SQLITE_OK else {
            let msg = db.map { String(cString: sqlite3_errmsg($0)) } ?? "数据库无法打开。"
            sqlite3_close(db)
            db = nil
            throw StudioFailure(msg)
        }
        try exec("PRAGMA busy_timeout=3000")
        try exec("PRAGMA journal_mode=WAL")
        if synchronousFull { try exec("PRAGMA synchronous=FULL") }
    }

    func close() {
        lock.lock()
        defer { lock.unlock() }
        if let db {
            sqlite3_close(db)
            self.db = nil
        }
    }

    deinit { close() }

    func exec(_ sql: String) throws {
        lock.lock()
        defer { lock.unlock() }
        guard let db else { throw StudioFailure("数据库已关闭。") }
        var err: UnsafeMutablePointer<CChar>?
        guard sqlite3_exec(db, sql, nil, nil, &err) == SQLITE_OK else {
            let msg = err.map { String(cString: $0) } ?? String(cString: sqlite3_errmsg(db))
            sqlite3_free(err)
            throw StudioFailure(msg)
        }
    }

    @discardableResult
    func query(_ sql: String, _ args: [Any?] = []) throws -> [JSONObject] {
        lock.lock()
        defer { lock.unlock() }
        guard let db else { throw StudioFailure("数据库已关闭。") }
        func fail() -> StudioFailure { StudioFailure(String(cString: sqlite3_errmsg(db))) }
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { throw fail() }
        defer { sqlite3_finalize(stmt) }
        for (i, item) in args.enumerated() {
            let pos = Int32(i + 1)
            let code: Int32
            if let s = item as? String { code = sqlite3_bind_text(stmt, pos, s, -1, transientDestructor) }
            else if let n = item as? Int { code = sqlite3_bind_int64(stmt, pos, Int64(n)) }
            else if let n = item as? Int64 { code = sqlite3_bind_int64(stmt, pos, n) }
            else { code = sqlite3_bind_null(stmt, pos) }
            guard code == SQLITE_OK else { throw fail() }
        }
        var rows: [JSONObject] = []
        while true {
            let code = sqlite3_step(stmt)
            if code == SQLITE_DONE { return rows }
            guard code == SQLITE_ROW else { throw fail() }
            var row: JSONObject = [:]
            for i in 0..<sqlite3_column_count(stmt) {
                let key = String(cString: sqlite3_column_name(stmt, i))
                switch sqlite3_column_type(stmt, i) {
                case SQLITE_INTEGER: row[key] = Int(sqlite3_column_int64(stmt, i))
                case SQLITE_TEXT: row[key] = String(cString: sqlite3_column_text(stmt, i))
                default: row[key] = NSNull()
                }
            }
            rows.append(row)
        }
    }

    func lastInsertRowID() -> Int {
        lock.lock()
        defer { lock.unlock() }
        guard let db else { return 0 }
        return Int(sqlite3_last_insert_rowid(db))
    }

    func transaction<T>(_ work: () throws -> T) throws -> T {
        lock.lock()
        defer { lock.unlock() }
        try exec("BEGIN IMMEDIATE")
        do {
            let value = try work()
            try exec("COMMIT")
            return value
        } catch {
            _ = try? exec("ROLLBACK")
            throw error
        }
    }
}

final class MobileDraft {
    private let id: String
    private let db: SQLiteHandle
    var meta: JSONObject

    init(root: URL, id: String, create: JSONObject? = nil) throws {
        guard validUUID(id) else { throw StudioFailure("草稿会话编号无效。") }
        self.id = id
        let dir = child(root, id)
        if create != nil {
            try ensureDirectory(dir)
        }
        let physical = try physicalURL(dir)
        self.db = try SQLiteHandle(path: child(physical, "draft.sqlite").path, synchronousFull: true)
        if let create {
            try db.exec("CREATE TABLE metadata (data TEXT); CREATE TABLE steps(seq INTEGER PRIMARY KEY,data TEXT); CREATE TABLE pauses(start INTEGER,end INTEGER,PRIMARY KEY(start,end))")
            let text = String(decoding: try jsonData(create), as: UTF8.self)
            try db.query("INSERT INTO metadata VALUES(?)", [text])
        }
        guard let raw = try db.query("SELECT data FROM metadata").first?["data"] as? String else {
            db.close()
            throw StudioFailure("草稿元数据无效。")
        }
        self.meta = try jsonObject(Data(raw.utf8))
    }

    func close() { db.close() }

    func atomic<T>(_ work: () throws -> T) throws -> T { try db.transaction(work) }

    func save() throws {
        let text = String(decoding: try jsonData(meta), as: UTF8.self)
        try db.query("UPDATE metadata SET data=?", [text])
    }

    func rows() throws -> [JSONObject] {
        try db.query("SELECT data FROM steps ORDER BY seq").map { row in
            try jsonObject(Data(string(row, "data").utf8))
        }
    }

    func pauses() throws -> [[Int64]] {
        try db.query("SELECT start,end FROM pauses ORDER BY start,end").compactMap { row in
            guard let a = row["start"] as? Int, let b = row["end"] as? Int else { return nil }
            return [Int64(a), Int64(b)]
        }
    }

    func stats() throws -> (ackSeq: Int, count: Int) {
        let row = try db.query("SELECT COUNT(*) AS count, MAX(seq) AS max FROM steps").first ?? [:]
        let count = row["count"] as? Int ?? 0
        let maxSeq = row["max"] as? Int ?? 0
        var prefix = count
        if count != maxSeq {
            let hasOne = try !db.query("SELECT 1 FROM steps WHERE seq=1").isEmpty
            if !hasOne {
                prefix = 0
            } else {
                let gap = try db.query("SELECT min(s.seq) AS n FROM steps s LEFT JOIN steps t ON t.seq=s.seq+1 WHERE t.seq IS NULL").first
                prefix = gap?["n"] as? Int ?? 0
            }
        }
        return (prefix, count)
    }

    func recent() throws -> [String] {
        let verbs: [String: String] = [
            "activate":"激活","input":"填写","drag":"拖动","scroll":"滚动",
            "zoom":"缩放","navigate":"导航","switch":"切换","keydown":"按键"
        ]
        let items = try db.query("SELECT data FROM steps ORDER BY seq DESC LIMIT 3").reversed()
        return items.compactMap { row in
            guard let obj = try? jsonObject(Data(string(row, "data").utf8)),
                  let event = obj["event"] as? JSONObject else { return nil }
            let verb = verbs[string(event, "type")] ?? string(event, "type")
            return verb + " · " + string(event, "target")
        }
    }

    @discardableResult
    func append(rows batch: [JSONObject] = [], interruptions: [[Int64]] = []) throws -> (ackSeq: Int, count: Int) {
        guard batch.count <= 30000, interruptions.count <= 30000 else { throw StudioFailure("步骤批次无效。") }
        let startedAt = (meta["startedAt"] as? NSNumber)?.int64Value ?? 0
        let startedISO = MobileTrace.isoString(ms: startedAt)
        let allowSampleInputs = meta["allowSampleInputs"] as? Bool ?? false
        let currentDemo = string(meta, "demoId")

        for item in batch {
            guard let seq = item["seq"] as? Int, seq >= 1, seq <= 30000,
                  let rawEvent = item["event"] as? JSONObject else { throw StudioFailure("步骤序号无效。") }
            let normalizedReport = try StudioReport.normalize([
                "schemaVersion": 4,
                "startedAt": startedISO,
                "events": [rawEvent]
            ])
            guard let normalized = list(normalizedReport, "events").first else { throw StudioFailure("步骤格式无效。") }
            var stepValue: Any = NSNull()
            var stepsForValidation: [JSONObject] = []
            if let step = item["step"] as? JSONObject {
                stepValue = step
                var checked = step
                checked["index"] = 0
                checked["type"] = string(normalized, "type")
                stepsForValidation = [checked]
            }
            try MobileTrace.validate([
                "version": 1,
                "sessionId": id,
                "device": meta["device"] ?? [:],
                "steps": stepsForValidation,
                "allowSampleInputs": allowSampleInputs,
                "interruptions": []
            ], sessionID: id, report: ["events": [normalized], "startedAt": startedISO])

            let rowObj: JSONObject = ["seq": seq, "event": normalized, "step": stepValue]
            let encoded = String(decoding: try JSONSerialization.data(withJSONObject: rowObj, options: [.sortedKeys, .withoutEscapingSlashes]), as: UTF8.self)
            if let existing = try db.query("SELECT data FROM steps WHERE seq=?", [seq]).first?["data"] as? String {
                let existingObj = try jsonObject(Data(existing.utf8))
                let existingCanonical = String(decoding: try JSONSerialization.data(withJSONObject: existingObj, options: [.sortedKeys, .withoutEscapingSlashes]), as: UTF8.self)
                if existingCanonical != encoded { throw StudioFailure("同序号步骤内容冲突。") }
            } else {
                guard string(normalized, "demoKey") == currentDemo else { throw StudioFailure("步骤引用了错误的 Demo。") }
                try db.query("INSERT INTO steps VALUES(?,?)", [seq, encoded])
            }
        }

        for pair in interruptions {
            guard pair.count == 2 else { throw StudioFailure("中断区间格式无效。") }
            try MobileTrace.validate([
                "version": 1,
                "sessionId": id,
                "device": meta["device"] ?? [:],
                "steps": [],
                "interruptions": [pair]
            ], sessionID: id, report: ["events": [], "startedAt": startedISO])
            try db.query("INSERT OR IGNORE INTO pauses VALUES(?,?)", [pair[0], pair[1]])
        }
        return try stats()
    }

    func documents(endedAt: Int64) throws -> (report: JSONObject, trace: JSONObject) {
        MobileTrace.sessionDocuments(meta: meta, rows: try rows(), interruptions: try pauses(), endedAt: endedAt)
    }
}
