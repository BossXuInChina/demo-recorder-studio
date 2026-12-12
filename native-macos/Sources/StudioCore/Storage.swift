import Foundation
import SQLite3
import Darwin

private let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

public final class StudioStore: @unchecked Sendable {
    public let root: URL
    public let workspaceRoot: URL
    public let sessionsRoot: URL
    public let versionsRoot: URL
    private var db: OpaquePointer?
    private let lock = NSRecursiveLock()
    let manifests = NSCache<NSString, SnapshotManifest>()

    public init(root selected: URL) throws {
        try files.createDirectory(at: selected, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        guard kind(try info(selected)) == S_IFDIR else { throw StudioFailure("用户数据目录无效。") }
        root = try physicalURL(selected)
        workspaceRoot = child(root,"作战室")
        sessionsRoot = child(root,"访谈会话")
        versionsRoot = child(workspaceRoot,"versions")
        try ensureDirectory(workspaceRoot)
        try ensureDirectory(sessionsRoot)
        try ensureDirectory(versionsRoot)
        let database = child(workspaceRoot,"studio.sqlite")
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX | SQLITE_OPEN_NOFOLLOW
        guard sqlite3_open_v2(database.path, &db, flags, nil) == SQLITE_OK else {
            let message = db.map { String(cString: sqlite3_errmsg($0)) } ?? "数据库无法打开。"
            sqlite3_close(db)
            db = nil
            throw StudioFailure(message)
        }
        try run("PRAGMA busy_timeout=3000")
        try run("PRAGMA journal_mode=WAL")
        try run("CREATE TABLE IF NOT EXISTS rooms (id TEXT PRIMARY KEY,name TEXT NOT NULL,prefix TEXT NOT NULL,next INTEGER NOT NULL,demos TEXT NOT NULL)")
        try run("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY,value TEXT NOT NULL)")
        try run("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY,room TEXT,demos TEXT NOT NULL,provenance TEXT)")
        try run("CREATE TABLE IF NOT EXISTS versions (id TEXT PRIMARY KEY)")
        try run("CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY,dir TEXT NOT NULL)")
        try run("CREATE TABLE IF NOT EXISTS mobile_sources (hash TEXT, filename TEXT, version TEXT NOT NULL, PRIMARY KEY(hash,filename))")
        try run("CREATE TABLE IF NOT EXISTS raw_blobs (hash TEXT PRIMARY KEY, size INTEGER NOT NULL, rel_path TEXT NOT NULL)")
        try run("CREATE TABLE IF NOT EXISTS rebuild_jobs (id TEXT PRIMARY KEY,status TEXT NOT NULL)")
        try run("CREATE TABLE IF NOT EXISTS mobile_receipts (id TEXT PRIMARY KEY)")
        try run("INSERT OR IGNORE INTO rooms VALUES('quick','访谈','访谈',1,'[]')")
        manifests.countLimit = 16
    }
    private let summaryPreference = "summary-collapsed.json"

    public func summaryCollapsed() throws -> Bool {
        do {
            return try JSONDecoder().decode(Bool.self,from:checkedRead(root,summaryPreference,limit:16))
        } catch where isMissing(error) {
            return false
        }
    }

    public func setSummaryCollapsed(_ collapsed: Bool) throws {
        try JSONEncoder().encode(collapsed).write(to:child(root,summaryPreference),options:.atomic)
    }

    private let panoramicWidthPreference = "panoramic-width.json"

    public func panoramicWidth() throws -> Int {
        do {
            let width = try JSONDecoder().decode(Int.self,from:checkedRead(root,panoramicWidthPreference,limit:16))
            return width == 3840 ? 3840 : 1920
        } catch where isMissing(error) {
            return 1920
        }
    }

    public func setPanoramicWidth(_ width: Int) throws {
        guard width == 1920 || width == 3840 else { throw StudioFailure("长图宽度必须为 1920 或 3840 像素。") }
        try JSONEncoder().encode(width).write(to:child(root,panoramicWidthPreference),options:.atomic)
    }

    public func sessionFolder(_ id: String) throws -> URL {
        let folder = try sessionDir(id)
        try refreshDemoNote(id)
        return folder
    }

    deinit { sqlite3_close(db) }

    @discardableResult
    func run(_ sql: String, _ args: [Any?] = []) throws -> [JSONObject] {
        lock.lock()
        defer { lock.unlock() }
        func failure() -> StudioFailure { StudioFailure(String(cString: sqlite3_errmsg(db))) }
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK else { throw failure() }
        defer { sqlite3_finalize(stmt) }
        for (i,item) in args.enumerated() {
            let position = Int32(i + 1)
            let code: Int32
            if let s = item as? String { code = sqlite3_bind_text(stmt, position, s, -1, transient) }
            else if let n = item as? Int { code = sqlite3_bind_int64(stmt, position, Int64(n)) }
            else { code = sqlite3_bind_null(stmt, position) }
            guard code == SQLITE_OK else { throw failure() }
        }
        var rows = [JSONObject]()
        while true {
            let code = sqlite3_step(stmt)
            if code == SQLITE_DONE { return rows }
            guard code == SQLITE_ROW else { throw failure() }
            var row = JSONObject()
            for i in 0..<sqlite3_column_count(stmt) {
                let key = String(cString: sqlite3_column_name(stmt,i))
                switch sqlite3_column_type(stmt,i) {
                case SQLITE_INTEGER: row[key] = Int(sqlite3_column_int64(stmt,i))
                case SQLITE_TEXT: row[key] = String(cString: sqlite3_column_text(stmt,i))
                default: row[key] = NSNull()
                }
            }
            rows.append(row)
        }
    }
    func transaction<T>(_ body: () throws -> T) throws -> T {
        lock.lock()
        defer { lock.unlock() }
        try run("BEGIN IMMEDIATE")
        do { let value = try body(); try run("COMMIT"); return value }
        catch { _ = try? run("ROLLBACK"); throw error }
    }

    func row(_ id: String?) throws -> JSONObject {
        if let id, !validUUID(id) { throw StudioFailure("作战室编号无效。") }
        guard let r = try run("SELECT * FROM rooms WHERE id=?", [id ?? "quick"]).first else { throw StudioFailure("作战室不存在。") }
        return r
    }
    func refs(_ input: [JSONObject]) throws -> [JSONObject] {
        guard input.count <= 2000 else { throw StudioFailure("Demo 数量超限。") }
        var byID = [String: JSONObject]()
        var order = [String]()
        for item in input {
            let id = string(item,"id"), version = string(item,"versionId"), entry = string(item,"entryId")
            guard validUUID(id), validVersion(version), !entry.isEmpty, entry.utf16.count <= 4096 else { throw StudioFailure("Demo 关联无效。") }
            var value: JSONObject = ["id":id, "versionId":version, "entryId":entry, "alias":try nameLabel(string(item,"alias"))]
            if let surface = item["surface"] as? String, surface.utf16.count <= 100 { value["surface"] = surface }
            if byID[id] == nil { order.append(id) }
            byID[id] = value
        }
        return order.compactMap { byID[$0] }
    }
    func jsonText(_ value: Any) throws -> String { String(decoding: try jsonData(value),as: UTF8.self) }
    func storedRefs(_ row: JSONObject) throws -> [JSONObject] { try jsonArray(Data(string(row,"demos").utf8)) }
    func available(_ refs: [JSONObject]) throws -> [JSONObject] {
        var versions = [String: Bool]()
        return try refs.map { item in
            let version = string(item,"versionId")
            if versions[version] == nil {
                let registered = try !run("SELECT 1 FROM versions WHERE id=?", [version]).isEmpty
                versions[version] = registered && (try? demoSnapshotFolder(version)) != nil
            }
            var d = item
            d["available"] = versions[version]
            return d
        }
    }

    public func demoSnapshotFolder(_ version: String) throws -> URL {
        guard validVersion(version) else { throw StudioFailure("原型版本无效。") }
        let relative = "versions/" + version
        do {
            close(try openChecked(workspaceRoot,relative+"/files",directory:true))
            let manifest = try openChecked(workspaceRoot,relative+"/snapshot.json")
            defer { close(manifest) }
            var st = stat()
            guard fstat(manifest,&st) == 0, kind(st) == S_IFREG else { throw StudioFailure("原型快照清单无效。") }
            return child(workspaceRoot,relative+"/files")
        } catch {
            throw StudioFailure("本机缺少可用的原型快照目录。")
        }
    }

    public func sessionExportSummary(_ ids: [String]) throws -> JSONObject {
        let selection = orderedUnique(ids)
        var versions = [String: Bool](), copies = [String: Int](), rooms = Set<String?>()
        var unlinked = 0, count = 0, missing = 0, bytes = 0, perSessionBytes = 0
        for id in selection {
            let info = try sessionInfo(id), demos = list(info,"demos")
            rooms.insert(info["roomId"] as? String)
            if demos.isEmpty { unlinked += 1 }
            for demo in demos { versions[string(demo,"versionId")] = demo["available"] as? Bool == true }
            for version in Set(demos.map { string($0,"versionId") }) { copies[version,default:0] += 1 }
        }
        for (version, available) in versions {
            guard available, let manifest = try? manifest(version) else { missing += 1; continue }
            count += 1
            let size = manifest.records.reduce(0) { $0 + ($1["size"] as? Int ?? 0) }
            bytes += size
            perSessionBytes += size * copies[version,default:0]
        }
        var title: String?, roomName: String?
        if selection.count == 1 {
            title = try readableSummary(selection[0])?["title"] as? String
        }
        if rooms.count == 1, let roomId = rooms.first ?? nil {
            roomName = try run("SELECT name FROM rooms WHERE id=?",[roomId]).first?["name"] as? String
        }
        return ["sessionCount":selection.count,"versionCount":count,"prototypeBytes":bytes,
                "perSessionPrototypeBytes":perSessionBytes,"unlinkedCount":unlinked,"missingVersionCount":missing,
                "suggestedFolderName":archiveFolderName(selection.count,title:title,roomName:roomName)]
    }
    func roomInfo(_ r: JSONObject) throws -> JSONObject {
        ["id": r["id"]!, "name": r["name"]!, "prefix": r["prefix"]!, "nextNumber": r["next"]!, "demos": try available(storedRefs(r))]
    }
    public func room(_ id: String?) throws -> JSONObject { try roomInfo(row(id)) }
    public func listRooms() throws -> [JSONObject] {
        try run("SELECT * FROM rooms WHERE id<>'quick' ORDER BY rowid").map(roomInfo)
    }
    public func getDefaultRoom() throws -> String? {
        let rows = try run("SELECT rooms.id FROM settings JOIN rooms ON rooms.id=settings.value WHERE settings.key='default_room'")
        guard let id = rows.first?["id"] as? String, validUUID(id) else { return nil }
        return id
    }
    public func setDefaultRoom(_ id: String?) throws {
        try transaction {
            if let id {
                _ = try row(id)
                try run("INSERT INTO settings VALUES('default_room',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[id])
            } else {
                try run("DELETE FROM settings WHERE key='default_room'")
            }
        }
    }
    public func createRoom(_ name: String, demos: [JSONObject] = []) throws -> JSONObject {
        let id = uid(), title = try nameLabel(name)
        try run("INSERT INTO rooms VALUES(?,?,?,?,?)",[id,title,title,1,try jsonText(refs(demos))])
        return try room(id)
    }
    public func renameRoom(_ id: String, name: String) throws -> JSONObject {
        try transaction {
            let r = try row(id), title = try nameLabel(name)
            try run("UPDATE rooms SET name=?,prefix=? WHERE id=?", [title,string(r,"prefix") == string(r,"name") ? title : string(r,"prefix"), id])
            return try room(id)
        }
    }
    public func deleteRoom(_ id: String) throws {
        try deleteRooms([id])
    }
    public func deleteRooms(_ ids: [String]) throws {
        guard !ids.isEmpty else { throw StudioFailure("请先选择作战室。") }
        let selection = orderedUnique(ids)
        try transaction {
            for id in selection { _ = try row(id) }
            for id in selection {
                try run("UPDATE sessions SET room=NULL WHERE room=?",[id])
                try run("DELETE FROM rooms WHERE id=?",[id])
                try run("DELETE FROM settings WHERE key='default_room' AND value=?",[id])
            }
        }
    }
    private func saveRoomDemos(_ id: String, _ demos: [JSONObject]) throws {
        try run("UPDATE rooms SET demos=? WHERE id=?",[try jsonText(refs(demos)),id])
    }
    @discardableResult
    private func updateDemos(_ roomId: String, _ change: ([JSONObject]) throws -> [JSONObject]) throws -> JSONObject {
        try transaction {
            let current = try storedRefs(row(roomId))
            try saveRoomDemos(roomId,change(current))
            return try room(roomId)
        }
    }
    public func renameDemo(_ id: String, roomId: String, alias: String) throws {
        try updateDemos(roomId) { items in
            var result = items
            guard let index = items.firstIndex(where: { string($0,"id") == id }) else { throw StudioFailure("此作战室没有这个 Demo。") }
            result[index]["alias"] = try nameLabel(alias)
            return result
        }
    }
    public func removeDemo(_ id: String, roomId: String) throws {
        _ = try removeRoomDemos(roomId,demoIds:[id],requireMatch:true)
    }
    public func removeDemos(_ roomId: String, demoIds: [String]) throws -> JSONObject {
        try removeRoomDemos(roomId,demoIds:demoIds,requireMatch:false)
    }
    private func removeRoomDemos(_ roomId: String, demoIds: [String], requireMatch: Bool) throws -> JSONObject {
        let ids = try Self.demoIdSet(demoIds)
        return try updateDemos(roomId) { items in
            let remaining = items.filter { !ids.contains(string($0,"id")) }
            if requireMatch && remaining.count == items.count { throw StudioFailure("此作战室没有这个 Demo。") }
            return remaining
        }
    }
    public static func demoIdSet(_ ids: [String], allowEmpty: Bool = false) throws -> Set<String> {
        guard (allowEmpty || !ids.isEmpty), ids.allSatisfy({ !$0.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty }) else {
            throw StudioFailure("请选择有效的 Demo。")
        }
        return Set(ids)
    }
    public static func reorderDemoRefs(_ demos: [JSONObject], orderedIds: [String]) throws -> [JSONObject] {
        let ids = try demoIdSet(orderedIds,allowEmpty:true)
        let byID = Dictionary(demos.map { (string($0,"id"),$0) },uniquingKeysWith:{ _, last in last })
        let first = orderedUnique(orderedIds).compactMap { byID[$0] }
        guard first.count == ids.count else { throw StudioFailure("此作战室没有这个 Demo。") }
        return first + demos.filter { !ids.contains(string($0,"id")) }
    }
    public func reorderDemos(_ roomId: String, orderedIds: [String]) throws -> JSONObject {
        try updateDemos(roomId) { try Self.reorderDemoRefs($0,orderedIds:orderedIds) }
    }
    private func refKey(_ ref: JSONObject) -> String { string(ref,"versionId") + "/" + string(ref,"entryId") }
    private func addDemoRefs(_ target: [JSONObject], from incoming: [JSONObject]) throws -> [JSONObject] {
        var keys = Set(target.map(refKey)), next = target
        for demo in incoming where keys.insert(refKey(demo)).inserted {
            var copy = try demoReference(demo)
            let id = uid()
            copy["id"] = id
            try run("INSERT INTO sources(id,dir) SELECT ?,dir FROM sources WHERE id=?",[id,demo["id"]])
            next.append(copy)
        }
        return next
    }
    public func transferDemos(_ source: String?, to target: String?, demoIds: [String], mode: String,
                              quickDemos: [JSONObject] = []) throws -> [JSONObject]? {
        guard source != target else { throw StudioFailure("请选择另一个作战室。") }
        guard mode == "copy" || mode == "move" else { throw StudioFailure("请选择复制或移动 Demo。") }
        let ids = try Self.demoIdSet(demoIds)
        return try transaction {
            func demos(_ id: String?) throws -> [JSONObject] {
                guard let id else { return quickDemos }
                return try storedRefs(row(id))
            }
            let original = try demos(source)
            let selected = original.filter { ids.contains(string($0,"id")) }
            guard Set(selected.map { string($0,"id") }).count == ids.count else {
                throw StudioFailure("此作战室没有这个 Demo。")
            }
            let destination = try addDemoRefs(demos(target),from:selected)
            if let target { try saveRoomDemos(target,destination) }
            if mode == "move" {
                let remaining = original.filter { !ids.contains(string($0,"id")) }
                guard let source else { return remaining }
                try saveRoomDemos(source,remaining)
            }
            // The host replaces its in-memory list only after the database commit.
            return target == nil ? try available(destination) : nil
        }
    }
    public func importDemos(_ paths: [URL], roomId: String? = nil) throws -> [JSONObject] {
        guard (1...100).contains(paths.count) else { throw StudioFailure("每次请选择 1 至 100 个原型。") }
        if let roomId { _ = try row(roomId) }
        var entries = [(ref:JSONObject, folder:String)](), versions = Set<String>()
        for path in orderedUnique(paths.map(\.path)) {
            let source = URL(fileURLWithPath: path)
            let (version, found) = try freeze(source)
            versions.insert(version)
            let parent = source.deletingLastPathComponent()
            for entry in found {
                let entryURL = URL(fileURLWithPath: string(entry,"path"))
                let fallback = ["index.html","index.htm"].contains(entryURL.lastPathComponent.lowercased()) ?
                    (kind(try info(source)) == S_IFDIR ? source.lastPathComponent : parent.lastPathComponent) : entryURL.deletingPathExtension().lastPathComponent
                let title = string(entry,"title")
                let alias = String((title.isEmpty || ["index.html","index.htm"].contains(title.lowercased()) ? fallback : title).prefix(250))
                var ref: JSONObject = ["alias":alias.isEmpty ? "本地 Demo" : alias,"versionId":version,"entryId":entry["id"]!,"available":true]
                ref["surface"] = entry["surface"]
                entries.append((ref,parent.path))
            }
        }
        return try transaction {
            for version in versions { try run("INSERT OR IGNORE INTO versions VALUES(?)",[version]) }
            var demos = try roomId.map { try storedRefs(row($0)) } ?? []
            var existing = [String:JSONObject](), result = [JSONObject](), returned = Set<String>()
            for demo in demos where existing[refKey(demo)] == nil { existing[refKey(demo)] = demo }
            for (item,folder) in entries {
                var ref = existing[refKey(item)] ?? item
                if ref["id"] == nil {
                    ref["id"] = uid()
                    if roomId != nil { demos.append(ref); existing[refKey(ref)] = ref }
                }
                let id = string(ref,"id")
                try run("INSERT OR IGNORE INTO sources VALUES(?,?)",[id,folder])
                ref["available"] = true
                if returned.insert(id).inserted { result.append(ref) }
            }
            if let roomId { try run("UPDATE rooms SET demos=? WHERE id=?", [try jsonText(refs(demos)),roomId]) }
            return result
        }
    }
    public func bindSession(_ id: String, roomId: String?, demos: [JSONObject], provenance: String? = "recorded") throws {
        try persistBinding(id,roomId:roomId,demos:demos,provenance:provenance)
        try? refreshDemoNote(id)
    }
    func persistBinding(_ id: String, roomId: String?, demos: [JSONObject], provenance: String? = "recorded") throws {
        _ = try checkedID(id)
        if let roomId { _ = try row(roomId) }
        if let provenance, !["recorded","associated"].contains(provenance) { throw StudioFailure("Demo 关联来源无效。") }
        let demos = try refs(demos)
        try run("INSERT INTO sessions VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET room=excluded.room,demos=excluded.demos,provenance=excluded.provenance",
                [id,roomId,try jsonText(demos),demos.isEmpty ? nil : provenance])
    }
    public func sessionInfo(_ id: String) throws -> JSONObject {
        guard let r = try run("SELECT * FROM sessions WHERE id=?", [checkedID(id)]).first else { return ["roomId":NSNull(),"demos":[],"provenance":NSNull()] }
        return ["roomId":r["room"]!,"provenance":r["provenance"]!,"demos":try available(storedRefs(r))]
    }
    public func demoReference(_ item: JSONObject) throws -> JSONObject {
        guard let first = try refs([item]).first else { throw StudioFailure("Demo 关联无效。") }
        return first
    }
    public func getNaming(_ roomId: String?) throws -> (prefix: String, nextNumber: Int) {
        let r = try row(roomId)
        return (string(r, "prefix"), r["next"] as? Int ?? 1)
    }
    private func suggestedPrefix(_ roomId: String?, _ prefix: String, _ activeDemoAlias: String?) -> String {
        roomId == nil && prefix == "访谈" ? archiveName(activeDemoAlias,fallback:prefix) : prefix
    }
    private func numbered(_ prefix: String, _ next: Int) -> String { prefix + "-" + String(format:"%03ld",next) }
    public func suggestedTitle(_ roomId: String?, activeDemoAlias: String? = nil) throws -> String {
        let naming = try getNaming(roomId)
        return numbered(suggestedPrefix(roomId,naming.prefix,activeDemoAlias),naming.nextNumber)
    }
    private func recordingName(_ roomId: String?, _ room: JSONObject, _ name: String?, _ activeDemoAlias: String?) throws -> (title:String,prefix:String) {
        let saved = string(room,"prefix"), next = room["next"] as? Int ?? 1
        let suggested = suggestedPrefix(roomId,saved,activeDemoAlias)
        let input = (name ?? "").trimmingCharacters(in:.whitespacesAndNewlines)
        let stripped = input.replacingOccurrences(of:#"-[0-9]{3,}$"#,with:"",options:.regularExpression)
            .trimmingCharacters(in:.whitespacesAndNewlines)
        // Accepting an automatic suggestion leaves the saved prefix in place.
        if input.isEmpty || input == numbered(suggested,next) || (suggested != saved && stripped == suggested) {
            return (numbered(suggested,next),saved)
        }
        let prefix = try nameLabel(stripped.isEmpty ? input : stripped)
        return (numbered(prefix,next),prefix)
    }
    public func reserveSessionTitle(roomId: String?, name: String?, activeDemoAlias: String? = nil,
                                    create: (String) throws -> String) throws -> (id: String, title: String) {
        try transaction {
            let r = try row(roomId), next = r["next"] as? Int ?? 1
            let (title,prefix) = try recordingName(roomId,r,name,activeDemoAlias)
            let id = try checkedID(create(title))
            try run("UPDATE rooms SET prefix=?,next=next+1 WHERE id=? AND next=?", [prefix, roomId ?? "quick", next])
            return (id, title)
        }
    }
    public func queueRebuild(_ id: String, force: Bool = false) throws {
        let id = try checkedID(id)
        try run("INSERT INTO rebuild_jobs VALUES(?,'pending') ON CONFLICT(id) DO UPDATE SET status='pending' WHERE ? OR rebuild_jobs.status IN ('waiting','failed')", [id, force ? 1 : 0])
    }
    public func pendingRebuild() throws -> String? {
        try run("SELECT id FROM rebuild_jobs WHERE status='pending' ORDER BY rowid LIMIT 1").first?["id"] as? String
    }
    public func finishRebuild(_ id: String, status: String) throws {
        guard ["done","failed","waiting"].contains(status) else { throw StudioFailure("无效的补图状态。") }
        try run("UPDATE rebuild_jobs SET status=? WHERE id=?", [status, try checkedID(id)])
    }
    public func acceptMobile(_ id: String, roomId: String?, demos: [JSONObject], provenance: String?, retry: Bool = false) throws {
        let id = try checkedID(id)
        try transaction {
            let exists = try !run("SELECT 1 FROM mobile_receipts WHERE id=?", [id]).isEmpty
            if !exists { try run("INSERT OR IGNORE INTO mobile_receipts VALUES(?)", [id]) }
            if exists && !retry { return }
            let prior = try run("SELECT room,demos FROM sessions WHERE id=?", [id]).first
            if let prior {
                if try storedRefs(prior).isEmpty && !demos.isEmpty {
                    try persistBinding(id, roomId: prior["room"] as? String, demos: demos, provenance: provenance)
                }
            } else {
                let validRoom: String? = if let roomId, (try? row(roomId)) != nil { roomId } else { nil }
                try persistBinding(id, roomId: validRoom, demos: demos, provenance: provenance)
            }
            try queueRebuild(id)
        }
    }
    public static func rawDemoPath(_ raw: JSONObject) -> String? {
        let hash = string(raw, "rawFileSha256"), name = string(raw, "originalFileName")
        guard validVersion(hash), !name.isEmpty, name.utf16.count <= 240,
              !name.contains("/"), !name.hasPrefix("."),
              match(name, #"(?i)\.(?:zip|html?)$"#),
              (try? safeRelative(name)) == name else { return nil }
        return "raw-demos/" + hash + "/" + name
    }
    public func rawBlobURL(_ hash: String) throws -> (file: URL, size: Int)? {
        guard validVersion(hash),
              let row = try run("SELECT size,rel_path FROM raw_blobs WHERE hash=?", [hash]).first,
              let size = row["size"] as? Int,
              string(row, "rel_path") == "raw-blobs/" + hash else { return nil }
        let dir = child(workspaceRoot, "raw-blobs")
        guard (try? kind(info(dir))) == S_IFDIR else { return nil }
        let file = child(dir, hash)
        guard let st = try? info(file), kind(st) == S_IFREG, Int(st.st_size) == size else { return nil }
        return (file, size)
    }
    public func rawBlobSize(_ hash: String) throws -> Int? { try rawBlobURL(hash)?.size }
    public func hasRawBlob(_ hash: String) throws -> Bool { try rawBlobURL(hash) != nil }
    @discardableResult
    public func storeRawBlob(from source: URL, hash: String, limit: Int = 512 * 1024 * 1024) throws -> (file: URL, size: Int) {
        guard validVersion(hash) else { throw StudioFailure("离线原型原包指纹无效。") }
        let dir = child(workspaceRoot, "raw-blobs")
        try ensureDirectory(dir)
        let st = try info(source)
        guard kind(st) == S_IFREG, Int(st.st_size) <= limit else { throw StudioFailure("离线原型原包类型或大小超限。") }
        let data = try Data(contentsOf: source, options: .mappedIfSafe)
        guard data.count == Int(st.st_size), sha(data) == hash else { throw StudioFailure("离线原型原包校验失败。") }
        let stage = child(dir, "." + uid() + ".part")
        defer { try? files.removeItem(at: stage) }
        try data.write(to: stage, options: .withoutOverwriting)
        return try transaction {
            if let existing = try rawBlobURL(hash) { return existing }
            let dest = child(dir, hash)
            guard Darwin.rename(stage.path, dest.path) == 0 else {
                throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
            }
            try run("INSERT INTO raw_blobs VALUES(?,?,?) ON CONFLICT(hash) DO UPDATE SET size=excluded.size,rel_path=excluded.rel_path",
                    [hash, data.count, "raw-blobs/" + hash])
            return (dest, data.count)
        }
    }
    public func rawVersion(hash: String, filename: String) throws -> String? {
        try run("SELECT version FROM mobile_sources WHERE hash=? AND filename=?", [hash, filename]).first?["version"] as? String
    }
    public func resolveRawDemo(_ raw: JSONObject, base: URL? = nil) throws -> JSONObject {
        let id = string(raw, "id"), name = string(raw, "originalFileName")
        let selectedEntryId = string(raw, "selectedEntryId"), entryPath = string(raw, "entryPath"), hash = string(raw, "rawFileSha256")
        guard validUUID(id), let key = Self.rawDemoPath(raw), !selectedEntryId.isEmpty, selectedEntryId.utf16.count <= 4096,
              (try? safeRelative(entryPath)) == entryPath else { throw StudioFailure("离线原型的文件名或入口无效。") }
        let limit = name.lowercased().hasSuffix(".zip") ? 512 * mib : 128 * mib
        var version = try rawVersion(hash: hash, filename: name)
        if version == nil {
            let blobFile: URL
            if let base {
                let candidate = child(base, key)
                if (try? kind(info(candidate))) == S_IFREG {
                    blobFile = try storeRawBlob(from: candidate, hash: hash, limit: limit).file
                } else if let existing = try rawBlobURL(hash), existing.size <= limit {
                    blobFile = existing.file
                } else {
                    throw StudioFailure("录制包缺少离线原型原包：" + key)
                }
            } else {
                guard let existing = try rawBlobURL(hash), existing.size <= limit else { throw StudioFailure("尚未上传匹配的原包。") }
                blobFile = existing.file
            }
            let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("dr-raw-" + uid(), isDirectory: true)
            try ensureDirectory(tempDir)
            defer { try? files.removeItem(at: tempDir) }
            let named = child(tempDir, name)
            try files.copyItem(at: blobFile, to: named)
            let (frozen, _) = try freeze(named)
            version = frozen
            try transaction {
                try run("INSERT OR IGNORE INTO versions VALUES(?)", [frozen])
                try run("INSERT OR IGNORE INTO mobile_sources VALUES(?,?,?)", [hash, name, frozen])
            }
        }
        guard let version else { throw StudioFailure("无法解析离线原型版本。") }
        let entries = try snapshotEntries(version)
        guard let entry = entries.first(where: { string($0, "id") == selectedEntryId && string($0, "path") == entryPath }) else {
            throw StudioFailure("离线原型与录制时选择的入口不一致。")
        }
        var ref: JSONObject = ["id": id, "alias": string(entry, "title").isEmpty ? name : string(entry, "title"),
                               "versionId": version, "entryId": string(entry, "id")]
        if let surface = entry["surface"] as? String { ref["surface"] = surface }
        return try demoReference(ref)
    }
    public func snapshotManifestInfo(_ version: String) throws -> (entries: [JSONObject], records: [JSONObject]) {
        let m = try manifest(version)
        return (m.entries, m.records)
    }
    public func snapshotFileInfo(_ version: String, path: String) throws -> (url: URL, size: Int, hash: String)? {
        let name = try safeRelative(path)
        let m = try manifest(version)
        guard let record = m.records.first(where: { string($0, "path") == name }),
              let size = record["size"] as? Int else { return nil }
        let fd = try openChecked(versionsRoot, version + "/files/" + name)
        defer { close(fd) }
        var st = stat()
        guard fstat(fd, &st) == 0, kind(st) == S_IFREG, Int(st.st_size) == size else {
            throw StudioFailure("快照文件长度不符。")
        }
        return (child(versionsRoot, version + "/files/" + name), size, string(record, "hash"))
    }
    public func moveSessions(_ ids: [String], roomId: String?) throws {
        try transaction {
            if let roomId { _ = try row(roomId) }
            for id in orderedUnique(ids) {
                try run("INSERT INTO sessions VALUES(?,?,'[]',NULL) ON CONFLICT(id) DO UPDATE SET room=excluded.room",[checkedID(id),roomId])
            }
        }
    }
    public func suggestedDirectory(_ ids: [String]) throws -> URL? {
        var paths = Set<String>()
        for id in ids {
            let demos = list(try sessionInfo(id),"demos")
            guard !demos.isEmpty else { return nil }
            for demo in demos {
                guard let path = try run("SELECT dir FROM sources WHERE id=?", [demo["id"]]).first?["dir"] as? String,
                      (try? kind(info(URL(fileURLWithPath:path)))) == S_IFDIR else { return nil }
                paths.insert(path)
            }
        }
        return paths.count == 1 ? paths.first.map { URL(fileURLWithPath:$0) } : nil
    }
    public func beginSession(roomId: String?, name: String, entry: JSONObject, startedAt: String,
                             activeDemoAlias: String? = nil) throws -> (id: String, title: String, journal: DesktopJournal) {
        let id = uid(), folder = child(sessionsRoot,id)
        var created = false
        do {
            let draft = try transaction {
                let r = try row(roomId)
                let (title,prefix) = try recordingName(roomId,r,name,activeDemoAlias ?? entry["alias"] as? String)
                try files.createDirectory(at:folder,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
                created = true
                try ensureDirectory(child(folder,"frames"))
                _ = try atomic(jsonData(["title":title,"startedAt":startedAt]),at:child(folder,"recording.json"))
                try persistBinding(id,roomId:roomId,demos:[entry])
                let journal = try startDesktopJournal(id,demoId:string(entry,"alias"))
                try run("UPDATE rooms SET prefix=?,next=next+1 WHERE id=?",[prefix,roomId ?? "quick"])
                return (id,title,journal)
            }
            try? refreshDemoNote(id)
            return draft
        } catch {
            if created { try? files.removeItem(at:folder) }
            throw error
        }
    }
}
