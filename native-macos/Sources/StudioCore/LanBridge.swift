import Foundation
import Security
import Darwin
import UniformTypeIdentifiers

public struct LanContext: @unchecked Sendable {
    public let roomId: String?
    public let room: JSONObject?
    public let demos: [JSONObject]
    public let activeDemoAlias: String?
    public init(roomId: String?, room: JSONObject?, demos: [JSONObject], activeDemoAlias: String? = nil) {
        self.roomId = roomId
        self.room = room
        self.demos = demos
        self.activeDemoAlias = activeDemoAlias
    }
}

public final class LanBridge: @unchecked Sendable {
    private static let controlFiles: Set<String> = [
        "index.html","companion.css","companion.js","wal.js","manifest.webmanifest",
        "icon.svg","touch-icon.png","app-icon.png","session-format.js","session-zip.js"
    ]
    private static let commandTTL: Int64 = 30 * 60 * 1000
    private static let pairTTL: Int64 = 120_000
    private static let mountTTL: Int64 = 90_000

    private struct PairToken {
        let key: String
        let until: Int64
        var svg: String?
    }

    private struct MountState {
        let n: Int
        let id: String
        let demoId: String
        let ref: JSONObject
        let ip: String
        let allowSampleInputs: Bool
        let reset: Bool
        let until: Int64
        var entryPath: String
        var loaded: Bool

        var json: JSONObject {
            ["n": n, "id": id, "demoId": demoId, "ref": ref, "ip": ip,
             "allowSampleInputs": allowSampleInputs, "reset": reset, "until": until,
             "entryPath": entryPath, "loaded": loaded]
        }

        static func from(_ obj: JSONObject) -> MountState? {
            guard let n = obj["n"] as? Int, let id = obj["id"] as? String,
                  let demoId = obj["demoId"] as? String, let ref = obj["ref"] as? JSONObject,
                  let ip = obj["ip"] as? String else { return nil }
            let allow = obj["allowSampleInputs"] as? Bool ?? false
            let reset = obj["reset"] as? Bool ?? true
            let until = (obj["until"] as? NSNumber)?.int64Value ?? 0
            let entryPath = obj["entryPath"] as? String ?? ""
            let loaded = obj["loaded"] as? Bool ?? false
            return MountState(n: n, id: id, demoId: demoId, ref: ref, ip: ip,
                              allowSampleInputs: allow, reset: reset, until: until,
                              entryPath: entryPath, loaded: loaded)
        }
    }

    private struct ActiveRun {
        var mount: MountState
        let credential: String
    }

    private struct NativeBatch {
        let n: Int
        let macId: String
        let specs: [String: JSONObject]
        let missing: [String: Int]
        let until: Int64
    }

    private let root: URL
    private let draftsRoot: URL
    private let webRoot: URL
    private let recorderCoreURL: URL
    private let store: StudioStore
    private let db: SQLiteHandle
    private let macId: String
    private let bindAddress: String
    private let getInterfaces: () -> [NetworkAddress]
    private let getContext: () -> LanContext
    private let onImported: (String?, [JSONObject]) -> Void
    private let onCommitted: (String) -> Void
    private let onChanged: () -> Void
    private let onNaming: () -> Void

    private let lock = NSRecursiveLock()
    private let sseQueue = DispatchQueue(label: "studio.lan.sse", qos: .userInitiated)
    private let timerQueue = DispatchQueue(label: "studio.lan.heartbeat", qos: .utility)
    private var deviceLocks: [Int: NSLock] = [:]
    private var controlServer: LanHTTPServer?
    private var demoServer: LanHTTPServer?
    private var heartbeat: DispatchSourceTimer?
    private var interfacesList: [NetworkAddress] = []
    private var address: String = ""
    private var allowSampleInputs: Bool = false
    private var pair: PairToken?
    private var streams: [Int: SSEConnection] = [:]
    private var mounts: [String: MountState] = [:]
    private var runs: [Int: ActiveRun] = [:]
    private var batches: [String: NativeBatch] = [:]

    public init(root: URL, store: StudioStore, webRoot: URL, recorderCoreURL: URL,
                bind: String = "0.0.0.0",
                getInterfaces: @escaping () -> [NetworkAddress] = MobileQR.lanInterfaces,
                getContext: @escaping () -> LanContext,
                onImported: @escaping (String?, [JSONObject]) -> Void = { _, _ in },
                onCommitted: @escaping (String) -> Void = { _ in },
                onChanged: @escaping () -> Void = {},
                onNaming: @escaping () -> Void = {}) throws {
        self.root = try physicalURL(root)
        self.draftsRoot = child(self.root, "mobile-drafts")
        try ensureDirectory(draftsRoot)
        self.webRoot = webRoot
        self.recorderCoreURL = recorderCoreURL
        self.store = store
        self.bindAddress = bind
        self.getInterfaces = getInterfaces
        self.getContext = getContext
        self.onImported = onImported
        self.onCommitted = onCommitted
        self.onChanged = onChanged
        self.onNaming = onNaming

        self.db = try SQLiteHandle(path: child(self.root, "mobile-bridge.sqlite").path, synchronousFull: true)
        try db.exec("""
            CREATE TABLE IF NOT EXISTS devices(n INTEGER PRIMARY KEY,secret TEXT UNIQUE,platform TEXT,active TEXT,last TEXT);
            CREATE TABLE IF NOT EXISTS bindings(owner INTEGER PRIMARY KEY,credential TEXT,config TEXT);
            CREATE TABLE IF NOT EXISTS receipts(id TEXT PRIMARY KEY,owner INTEGER,result TEXT);
            CREATE TABLE IF NOT EXISTS settings(k TEXT PRIMARY KEY,v TEXT);
            CREATE TABLE IF NOT EXISTS native_commands(id TEXT PRIMARY KEY, owner INTEGER, type TEXT, session TEXT, until INTEGER, ack TEXT);
            CREATE INDEX IF NOT EXISTS native_commands_owner ON native_commands(owner);
        """)
        try db.query("INSERT OR IGNORE INTO settings(k,v) VALUES('macId',?)", [uid()])
        self.macId = (try? db.query("SELECT v FROM settings WHERE k='macId'").first?["v"] as? String) ?? uid()
        self.allowSampleInputs = setting("samples") == "true"
    }

    deinit {
        _ = stop()
        db.close()
    }

    private static func nowMs() -> Int64 { Int64((Date().timeIntervalSince1970 * 1000).rounded()) }

    private static func randomToken() -> String {
        var bytes = [UInt8](repeating: 0, count: 24)
        _ = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        return Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static func hashString(_ value: String) -> String { sha(Data(value.utf8)) }

    private static func detectPlatform(_ ua: String) -> String {
        if ua.range(of: "iPhone", options: .caseInsensitive) != nil { return "iPhone" }
        if ua.range(of: #"iPad|Macintosh.*Mobile"#, options: [.regularExpression, .caseInsensitive]) != nil { return "iPad" }
        if ua.range(of: #"HarmonyOS|OpenHarmony|ArkWeb"#, options: [.regularExpression, .caseInsensitive]) != nil { return "HarmonyOS" }
        return ua.range(of: "Android", options: .caseInsensitive) != nil ? "Android" : "浏览器"
    }

    private static func mimeType(for path: String) -> String {
        let ext = (path as NSString).pathExtension.lowercased()
        switch ext {
        case "html","htm": return "text/html; charset=utf-8"
        case "js","mjs","cjs": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json","webmanifest": return "application/json; charset=utf-8"
        case "svg": return "image/svg+xml"
        case "png": return "image/png"
        case "jpg","jpeg": return "image/jpeg"
        case "gif": return "image/gif"
        case "webp": return "image/webp"
        case "ico": return "image/x-icon"
        case "woff2": return "font/woff2"
        case "woff": return "font/woff"
        case "wasm": return "application/wasm"
        default: return UTType(filenameExtension: ext)?.preferredMIMEType ?? "application/octet-stream"
        }
    }

    /// Mirrors shared/html-admission-core.js:findInjectionOffset.
    public static func injectRecorderScripts(_ html: String, scripts: String) -> String {
        let chars = Array(html)
        let n = chars.count
        var i = 0
        if n > 0 && chars[0] == "\u{FEFF}" { i = 1 }
        var insertion = 0
        while i < n {
            let c = chars[i]
            if c.isWhitespace { i += 1; continue }
            guard c == "<" else { break }
            // HTML comment <!-- ... -->
            if i + 3 < n && chars[i + 1] == "!" && chars[i + 2] == "-" && chars[i + 3] == "-" {
                i += 4
                while i + 2 < n && !(chars[i] == "-" && chars[i + 1] == "-" && chars[i + 2] == ">") { i += 1 }
                i = min(n, i + 3)
                continue
            }
            // Scan tag end respecting quoted attributes
            var j = i + 1
            var quote: Character? = nil
            while j < n {
                let ch = chars[j]
                if let q = quote {
                    if ch == q { quote = nil }
                } else if ch == "\"" || ch == "'" {
                    quote = ch
                } else if ch == ">" {
                    break
                }
                j += 1
            }
            if j >= n { break }
            let endPos = j + 1
            // Read tag name
            var nameStart = i + 1
            while nameStart < j && chars[nameStart].isWhitespace { nameStart += 1 }
            var nameEnd = nameStart
            while nameEnd < j && !chars[nameEnd].isWhitespace && chars[nameEnd] != "/" { nameEnd += 1 }
            let tag = String(chars[nameStart..<nameEnd]).lowercased()
            if tag == "!doctype" {
                insertion = endPos
                i = endPos
                continue
            }
            if tag == "html" {
                insertion = endPos
                i = endPos
                continue
            }
            if tag == "head" {
                insertion = endPos
                break
            }
            break
        }
        return String(chars[0..<insertion]) + scripts + String(chars[insertion..<n])
    }

    private func setting(_ k: String) -> String? {
        (try? db.query("SELECT v FROM settings WHERE k=?", [k]).first?["v"] as? String)
    }

    private func saveSetting(_ k: String, _ v: String) {
        _ = try? db.query("INSERT OR REPLACE INTO settings VALUES(?,?)", [k, v])
    }

    private func deviceRow(_ n: Int) -> JSONObject? {
        try? db.query("SELECT * FROM devices WHERE n=?", [n]).first
    }

    private func deviceLock(_ n: Int) -> NSLock {
        lock.lock()
        defer { lock.unlock() }
        if let existing = deviceLocks[n] { return existing }
        let next = NSLock()
        deviceLocks[n] = next
        return next
    }

    private func serial<T>(_ n: Int, _ work: () throws -> T) throws -> T {
        let dl = deviceLock(n)
        dl.lock()
        defer { dl.unlock() }
        return try work()
    }

    private func controlOrigin(ip: String) -> String {
        "http://\(ip):\(controlServer?.port ?? 0)"
    }

    private func demoOrigin(ip: String) -> String {
        "http://\(ip):\(demoServer?.port ?? 0)"
    }

    private func renewLocked() {
        pair = PairToken(key: Self.randomToken(), until: Self.nowMs() + Self.pairTTL, svg: nil)
    }

    @discardableResult
    private func refreshInterfacesLocked() -> Bool {
        let next = getInterfaces()
        let key: ([NetworkAddress]) -> String = { $0.map { $0.name + ":" + $0.address }.joined(separator: ",") }
        let moved = key(next) != key(interfacesList)
        interfacesList = next
        if interfacesList.isEmpty {
            if !address.isEmpty { address = ""; return true }
            return moved
        }
        if !interfacesList.contains(where: { $0.address == address }) {
            let saved = setting("address")
            address = interfacesList.first(where: { $0.address == saved })?.address ?? interfacesList[0].address
            if controlServer?.isRunning == true { renewLocked() }
            return true
        }
        return moved
    }

    // MARK: - Public Lifecycle & Control API

    public func status() -> JSONObject {
        lock.lock()
        let running = (controlServer?.isRunning ?? false) && (demoServer?.isRunning ?? false)
        if running { refreshInterfacesLocked() }
        if running && (pair == nil || (pair?.until ?? 0) <= Self.nowMs()) { renewLocked() }
        let pairUrl = running && !address.isEmpty && pair != nil ? controlOrigin(ip: address) + "/pair?t=" + pair!.key : ""
        var qr = ""
        if !pairUrl.isEmpty {
            if let cached = pair?.svg {
                qr = cached
            } else {
                let generated = MobileQR.svg(for: pairUrl)
                pair?.svg = generated
                qr = generated
            }
        }
        let currentInterfaces = interfacesList.map(\.json)
        let currentAddress = address
        let samples = allowSampleInputs
        let connectedSet = Set(streams.keys)
        lock.unlock()

        let ctx = getContext()
        let rows = (try? db.query("SELECT n,platform,active,last FROM devices ORDER BY n")) ?? []
        let devices: [JSONObject] = rows.map { d in
            let n = d["n"] as? Int ?? 0
            var obj: JSONObject = [
                "code": "M\(n)",
                "platform": string(d, "platform"),
                "connected": connectedSet.contains(n),
                "last": (d["last"] as? String).flatMap { try? jsonObject(Data($0.utf8)) } ?? NSNull()
            ]
            if let lastCmd = lastCommand(n) { obj["lastCommand"] = lastCmd }
            if let activeId = d["active"] as? String, !activeId.isEmpty,
               let wal = try? MobileDraft(root: draftsRoot, id: activeId) {
                defer { wal.close() }
                obj["sessionId"] = activeId
                obj["title"] = wal.meta["title"] ?? ""
                obj["demoId"] = wal.meta["demoId"] ?? ""
                obj["demos"] = wal.meta["catalog"] ?? []
                obj["count"] = (try? wal.stats().count) ?? 0
                obj["recent"] = (try? wal.recent()) ?? []
            }
            return obj
        }

        return [
            "running": running,
            "interfaces": currentInterfaces,
            "address": currentAddress,
            "pairUrl": pairUrl,
            "qr": qr,
            "allowSampleInputs": samples,
            "demos": ctx.demos,
            "devices": devices
        ]
    }

    @discardableResult
    public func start() throws -> JSONObject {
        lock.lock()
        if controlServer?.isRunning == true && demoServer?.isRunning == true {
            lock.unlock()
            return status()
        }
        interfacesList = getInterfaces()
        guard !interfacesList.isEmpty else {
            lock.unlock()
            throw StudioFailure("尚无局域网 IPv4 地址，请连接 Wi-Fi、热点或 USB 网络。")
        }
        let savedIP = setting("address")
        address = interfacesList.first(where: { $0.address == savedIP })?.address ?? interfacesList[0].address

        let ctrl = LanHTTPServer(label: "control", bind: bindAddress) { [weak self] req, res in
            try self?.handleServerRequest(req, res, isDemo: false)
        }
        let dm = LanHTTPServer(label: "demo", bind: bindAddress) { [weak self] req, res in
            try self?.handleServerRequest(req, res, isDemo: true)
        }
        do {
            try ctrl.start(preferredPort: Int(setting("controlPort") ?? "") ?? 0)
            try dm.start(preferredPort: Int(setting("demoPort") ?? "") ?? 0)
        } catch {
            ctrl.stop()
            dm.stop()
            lock.unlock()
            throw error
        }
        controlServer = ctrl
        demoServer = dm
        saveSetting("controlPort", String(ctrl.port))
        saveSetting("demoPort", String(dm.port))
        renewLocked()

        let timer = DispatchSource.makeTimerSource(queue: timerQueue)
        timer.schedule(deadline: .now() + .seconds(10), repeating: .seconds(10))
        timer.setEventHandler { [weak self] in self?.heartbeatTick() }
        heartbeat = timer
        timer.resume()
        lock.unlock()

        onChanged()
        return status()
    }

    @discardableResult
    public func stop() -> JSONObject {
        lock.lock()
        let timer = heartbeat
        heartbeat = nil
        let activeStreams = Array(streams.values)
        streams.removeAll()
        mounts.removeAll()
        runs.removeAll()
        let ctrl = controlServer
        let dm = demoServer
        controlServer = nil
        demoServer = nil
        lock.unlock()

        timer?.cancel()
        for s in activeStreams { s.close() }
        ctrl?.stop()
        dm?.stop()
        onChanged()
        return status()
    }

    public func configure(_ options: JSONObject) throws -> JSONObject {
        var notifyRoom = false
        lock.lock()
        if let addr = options["address"] as? String {
            guard interfacesList.contains(where: { $0.address == addr }) else {
                lock.unlock()
                throw StudioFailure("网卡地址无效。")
            }
            address = addr
            saveSetting("address", addr)
            renewLocked()
        }
        if options["allowSampleInputs"] != nil {
            let allow = (options["allowSampleInputs"] as? Bool) == true
            allowSampleInputs = allow
            saveSetting("samples", allow ? "true" : "false")
            notifyRoom = true
        }
        lock.unlock()
        if notifyRoom { roomUpdated() } else { onChanged() }
        return status()
    }

    public func roomUpdated() {
        lock.lock()
        let activeKeys = Array(streams.keys)
        lock.unlock()
        for n in activeKeys {
            let tracked = trackCommand(n, message: ["type": "roomUpdated"])
            sendSSE(n, message: tracked)
        }
        onChanged()
    }

    public func command(_ options: JSONObject) throws {
        let code = string(options, "code")
        let type = string(options, "type")
        let sessionId = options["sessionId"] as? String
        let demoId = options["demoId"] as? String
        guard match(code, #"^M[1-9]\d*$"#),
              ["start","stop","switchDemo","nextParticipant","flush"].contains(type),
              let n = Int(code.dropFirst()) else {
            throw StudioFailure("遥控指令无效。")
        }
        lock.lock()
        let isConnected = streams[n] != nil
        lock.unlock()
        guard let d = deviceRow(n), isConnected else { throw StudioFailure("手机尚未连接。") }
        let active = d["active"] as? String
        if type == "start" {
            guard active == nil || active!.isEmpty else { throw StudioFailure("场次已变更，请刷新后操作。") }
        } else {
            guard let sessionId, !sessionId.isEmpty, sessionId == active else { throw StudioFailure("场次已变更，请刷新后操作。") }
        }
        var msg: JSONObject = ["type": type, "sessionId": sessionId as Any? ?? NSNull()]
        if let demoId { msg["demoId"] = demoId }
        let tracked = trackCommand(n, message: msg)
        sendSSE(n, message: tracked)
    }

    public func removeDevice(_ code: String) throws {
        guard match(code, #"^M[1-9]\d*$"#), let n = Int(code.dropFirst()), n > 0 else {
            throw StudioFailure("设备编号无效。")
        }
        try serial(n) {
            guard let d = deviceRow(n) else { throw StudioFailure("该手机已移除。") }
            if let active = d["active"] as? String, !active.isEmpty {
                throw StudioFailure("该手机正在录制，请先结束当前访谈后再移除。")
            }
            try db.transaction {
                let prev = Int(setting("lastRemovedDevice") ?? "0") ?? 0
                if n > prev { saveSetting("lastRemovedDevice", String(n)) }
                try db.query("DELETE FROM bindings WHERE owner=?", [n])
                try db.query("DELETE FROM receipts WHERE owner=?", [n])
                try db.query("DELETE FROM devices WHERE n=?", [n])
            }
            lock.lock()
            let sse = streams.removeValue(forKey: n)
            mounts = mounts.filter { $0.value.n != n }
            runs.removeValue(forKey: n)
            lock.unlock()
            sse?.close()
            onChanged()
        }
    }

    // MARK: - Internal Helpers

    private func heartbeatTick() {
        lock.lock()
        let currentStreams = Array(streams.values)
        let moved = refreshInterfacesLocked()
        var renewed = false
        if let p = pair, p.until <= Self.nowMs() {
            renewLocked()
            renewed = true
        }
        lock.unlock()
        for s in currentStreams { _ = s.write(": heartbeat\n\n") }
        if moved || renewed { onChanged() }
    }

    private func sendSSE(_ n: Int, message: JSONObject) {
        lock.lock()
        let conn = streams[n]
        lock.unlock()
        guard let conn, let data = try? jsonData(message) else { return }
        _ = conn.write("data: " + String(decoding: data, as: UTF8.self) + "\n\n")
    }

    private func trackCommand(_ n: Int, message: JSONObject) -> JSONObject {
        let now = Self.nowMs()
        let id = uid()
        _ = try? db.query("DELETE FROM native_commands WHERE until<=?", [now])
        _ = try? db.query("INSERT INTO native_commands VALUES(?,?,?,?,?,NULL)",
                          [id, n, string(message, "type"), message["sessionId"] as? String, now + Self.commandTTL])
        var out = message
        out["commandId"] = id
        return out
    }

    private func lastCommand(_ n: Int) -> JSONObject? {
        guard let row = try? db.query("SELECT id,type,ack FROM native_commands WHERE owner=? AND until>? AND type<>'roomUpdated' ORDER BY rowid DESC LIMIT 1",
                                      [n, Self.nowMs()]).first else { return nil }
        var result: JSONObject = ["commandId": string(row, "id"), "type": string(row, "type"), "state": "sent"]
        if let ackStr = row["ack"] as? String, let ack = try? jsonObject(Data(ackStr.utf8)) {
            result["state"] = (ack["ok"] as? Bool) == true ? "completed" : "failed"
            for (k, v) in ack { result[k] = v }
        }
        return result
    }

    private func pairDevice(ip: String, key: String?, priorSecret: String?, platform: String) throws -> (n: Int, secret: String) {
        lock.lock()
        defer { lock.unlock() }
        guard let p = pair, let key, p.key == key, p.until > Self.nowMs(), ip == address else {
            throw HTTPError(403, "配对码已失效，请扫描 Mac 上的新二维码。")
        }
        let secret = Self.randomToken()
        let hashed = Self.hashString(secret)
        var existingN: Int? = nil
        if let priorSecret, !priorSecret.isEmpty {
            existingN = try db.query("SELECT n FROM devices WHERE secret=?", [Self.hashString(priorSecret)]).first?["n"] as? Int
        }
        let n: Int
        if let existingN {
            n = existingN
            try db.query("UPDATE devices SET secret=? WHERE n=?", [hashed, n])
        } else {
            let lastRemoved = Int(setting("lastRemovedDevice") ?? "0") ?? 0
            try db.query("INSERT INTO devices(n,secret,platform) SELECT MAX(COALESCE(MAX(n),0),?)+1,?,? FROM devices",
                         [lastRemoved, hashed, platform])
            n = db.lastInsertRowID()
        }
        renewLocked()
        return (n, secret)
    }

    private func contextJSON(ip: String, device d: JSONObject, current: LanContext? = nil) throws -> JSONObject {
        let ctx = current ?? getContext()
        let n = d["n"] as? Int ?? 0
        let secretHash = string(d, "secret")
        let suggested = try store.suggestedTitle(ctx.roomId,activeDemoAlias:ctx.activeDemoAlias)
        return [
            "roomId": ctx.roomId as Any? ?? NSNull(),
            "room": ctx.room as Any? ?? NSNull(),
            "demos": ctx.demos,
            "deviceCode": "M\(n)",
            "platform": string(d, "platform"),
            "suggestedTitle": suggested,
            "eventsKey": Self.hashString("events:" + secretHash),
            "allowSampleInputs": allowSampleInputs,
            "activeSession": d["active"] ?? NSNull(),
            "demoOrigin": demoOrigin(ip: ip)
        ]
    }

    private func issueMount(meta: JSONObject, n: Int, ip: String, reset initialReset: Bool = true) -> JSONObject {
        lock.lock()
        defer { lock.unlock() }
        let now = Self.nowMs()
        mounts = mounts.filter { $0.value.n != n && $0.value.until >= now }
        var reset = initialReset
        if !reset {
            if let saved = try? db.query("SELECT config FROM bindings WHERE owner=?", [n]).first?["config"] as? String,
               let prior = try? jsonObject(Data(saved.utf8)),
               let loaded = prior["loaded"] as? Bool, loaded,
               string(prior, "id") == string(meta, "sessionId"),
               string(prior, "demoId") == string(meta, "demoId") {
                reset = false
            } else {
                reset = true
            }
        }
        let demoId = string(meta, "demoId")
        let ref = list(meta, "demos").first { string($0, "id") == demoId } ?? [:]
        let key = Self.randomToken()
        let mount = MountState(n: n, id: string(meta, "sessionId"), demoId: demoId, ref: ref, ip: ip,
                               allowSampleInputs: meta["allowSampleInputs"] as? Bool ?? false,
                               reset: reset, until: now + Self.mountTTL, entryPath: "", loaded: false)
        mounts[key] = mount
        return ["meta": meta, "demoMountUrl": demoOrigin(ip: ip) + "/__mount/" + key]
    }

    // MARK: - HTTP Request Routing

    private func handleServerRequest(_ req: HTTPRequest, _ res: HTTPResponse, isDemo: Bool) throws {
        guard let host = req.headers["host"] else { throw HTTPError(403, "局域网地址无效。") }
        lock.lock()
        let currentIPs = interfacesList
        lock.unlock()
        guard let ip = currentIPs.first(where: { host == "\($0.address):\(req.localPort)" })?.address,
              req.rawTarget.hasPrefix("/"), !req.rawTarget.hasPrefix("//") else {
            throw HTTPError(403, "局域网地址无效。")
        }
        res.setHeader("X-Content-Type-Options", "nosniff")
        res.setHeader("Cache-Control", "no-store")
        res.setHeader("Referrer-Policy", "no-referrer")
        if isDemo {
            try handleDemoRequest(req, res, ip: ip)
        } else {
            try handleControlRequest(req, res, ip: ip)
        }
    }

    private func handleControlRequest(_ req: HTTPRequest, _ res: HTTPResponse, ip: String) throws {
        let route = req.path
        let dOrigin = demoOrigin(ip: ip)
        let cOrigin = controlOrigin(ip: ip)
        res.setHeader("Content-Security-Policy",
                      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src \(dOrigin); object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin")

        if req.method == "POST" && route == "/api/native/pair" {
            let result = try handleNativePair(req, ip: ip, controlOrigin: cOrigin)
            if let n = Int(string(result, "deviceCode").dropFirst()) {
                lock.lock()
                let priorSSE = streams.removeValue(forKey: n)
                lock.unlock()
                priorSSE?.close()
            }
            onChanged()
            res.sendJSON(result)
            return
        }

        if req.method == "GET" && route == "/pair" {
            let (_, secret) = try pairDevice(ip: ip, key: req.queryParam("t"),
                                             priorSecret: req.cookie("dr_device"),
                                             platform: Self.detectPlatform(req.headers["user-agent"] ?? ""))
            res.setHeader("Location", "/")
            res.setHeader("Set-Cookie", "dr_device=\(secret); Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000")
            res.send(status: 303)
            onChanged()
            return
        }

        if req.method == "GET" && !route.hasPrefix("/api/") {
            let file = route == "/" ? "index.html" : String(route.dropFirst())
            guard Self.controlFiles.contains(file) || file == "shared/recorder-core.js" else {
                throw HTTPError(404, "资源不存在。")
            }
            let target = file == "shared/recorder-core.js" ? recorderCoreURL : child(webRoot, file)
            guard let data = try? Data(contentsOf: target) else { throw HTTPError(404, "资源不存在。") }
            res.send(status: 200, contentType: Self.mimeType(for: file), body: data)
            return
        }

        var bearerToken: String? = nil
        if let auth = req.headers["authorization"], auth.hasPrefix("Bearer ") {
            let candidate = String(auth.dropFirst(7))
            if match(candidate, #"^[A-Za-z0-9_-]+$"#) { bearerToken = candidate }
        }
        let secretInput = bearerToken ?? req.cookie("dr_device")
        guard let d = secretInput.isEmpty ? nil : (try? db.query("SELECT * FROM devices WHERE secret=?", [Self.hashString(secretInput)]).first) else {
            if bearerToken != nil && req.headers["origin"] != nil { throw HTTPError(403, "原生请求来源无效。") }
            throw HTTPError(401, "请先扫描 Mac 上的二维码配对。")
        }
        if bearerToken != nil && req.headers["origin"] != nil { throw HTTPError(403, "原生请求来源无效。") }
        let n = d["n"] as? Int ?? 0
        let secretHash = string(d, "secret")

        if route == "/api/events" && req.method == "GET" {
            guard req.queryParam("key") == Self.hashString("events:" + secretHash) else {
                throw HTTPError(403, "连接凭据已失效。")
            }
            lock.lock()
            let previous = streams.removeValue(forKey: n)
            lock.unlock()
            previous?.close()
            var newConn: SSEConnection?
            newConn = res.startSSE(queue: sseQueue) { [weak self] in
                guard let self else { return }
                self.lock.lock()
                if self.streams[n] === newConn {
                    self.streams.removeValue(forKey: n)
                    self.lock.unlock()
                    self.onChanged()
                } else {
                    self.lock.unlock()
                }
            }
            if let conn = newConn {
                lock.lock()
                streams[n] = conn
                lock.unlock()
                _ = conn.write("retry: 1200\n: connected\n\n")
                onChanged()
            }
            return
        }

        if route == "/api/bootstrap" && req.method == "GET" {
            res.sendJSON(try contextJSON(ip: ip, device: d))
            return
        }

        if bearerToken == nil {
            guard req.method == "POST",
                  req.headers["origin"] == cOrigin,
                  req.headers["x-studio-request"] == "companion" else {
                throw HTTPError(403, "请求来源无效。")
            }
        }

        func authorized<T>(_ work: () throws -> T) throws -> T {
            try serial(n) {
                guard string(deviceRow(n) ?? [:], "secret") == secretHash else {
                    throw HTTPError(401, "请重新扫码配对。")
                }
                return try work()
            }
        }

        if route.hasPrefix("/api/native/") {
            guard bearerToken != nil else { throw HTTPError(403, "需要原生设备凭据。") }
            if req.method == "GET" || req.method == "HEAD" {
                try handleNativeRoute(req, res, device: d)
            } else {
                try authorized {
                    guard let fresh = deviceRow(n) else { throw HTTPError(401, "请重新扫码配对。") }
                    try handleNativeRoute(req, res, device: fresh)
                }
            }
            return
        }

        if bearerToken != nil && (req.method != "POST" || !route.hasPrefix("/api/sessions/")) {
            throw HTTPError(403, "原生请求无效。")
        }

        if route == "/api/demos/upload" {
            let result = try authorized { try handleUpload(req) }
            res.sendJSON(result)
            return
        }

        let data = try req.readJSON()
        let result = try authorized { try handleSessionAPI(n: n, ip: ip, route: route, data: data, isNative: bearerToken != nil) }
        res.sendJSON(result)
    }

    private func handleUpload(_ req: HTTPRequest) throws -> JSONObject {
        guard let rawName = req.queryParam("name"),
              let name = try? safeRelative(rawName),
              !name.contains("/"), !name.hasPrefix("."), name.utf16.count <= 240,
              match(name, #"(?i)\.(?:html?|zip)$"#) else {
            throw HTTPError(400, "请选择 HTML 或 ZIP 文件。")
        }
        let isZip = name.lowercased().hasSuffix(".zip")
        let limit = isZip ? 512 * mib : 128 * mib
        if let rawLen = req.headers["content-length"], let len = Int(rawLen), len > limit {
            throw HTTPError(413, "文件超出大小限制。")
        }
        let ctx = getContext()
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("dr-upload-" + uid(), isDirectory: true)
        try ensureDirectory(tempDir)
        defer { try? files.removeItem(at: tempDir) }
        let file = child(tempDir, name)
        _ = try req.streamToFile(file, limit: limit, overLimitMessage: "文件超出大小限制。")
        let added = try store.importDemos([file], roomId: ctx.roomId)
        onImported(ctx.roomId, added)
        roomUpdated()
        return ["demos": added]
    }

    private func handleSessionAPI(n: Int, ip: String, route: String, data: JSONObject, isNative: Bool) throws -> JSONObject {
        guard let d = deviceRow(n) else { throw HTTPError(401, "请重新扫码配对。") }
        if route == "/api/sessions/start" {
            let current = getContext()
            let ctx = try contextJSON(ip: ip, device: d, current: current)
            let demos = list(ctx, "demos")
            let demoId = string(data, "demoId")
            guard let ref = demos.first(where: { string($0, "id") == demoId && ($0["available"] as? Bool) != false }) else {
                throw HTTPError(409, "已有场次或 Demo 不可用。")
            }
            if data.keys.contains("roomId") {
                let reqRoom = data["roomId"] as? String
                let ctxRoom = ctx["roomId"] as? String
                if reqRoom != ctxRoom { throw HTTPError(409, "当前作战室已变更。") }
            }
            if let active = d["active"] as? String, !active.isEmpty {
                throw HTTPError(409, "已有场次或 Demo 不可用。")
            }
            let startedAt: Int64
            if let rawStart = data["startedAt"] {
                guard let num = rawStart as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID(),
                      num.doubleValue.isFinite, num.doubleValue.rounded(.towardZero) == num.doubleValue else {
                    throw HTTPError(400, "开始时间无效。")
                }
                startedAt = num.int64Value
            } else {
                startedAt = Self.nowMs()
            }
            let sessionId = uid()
            try MobileTrace.validate(["version": 1, "sessionId": sessionId, "device": data["device"] ?? NSNull(),
                                      "steps": [], "interruptions": []], sessionID: sessionId, report: ["events": []])
            let catalog = try demos.filter { ($0["available"] as? Bool) != false }.map { try store.demoReference($0) }
            let cleanRef = try store.demoReference(ref)
            var meta: JSONObject = [:]
            _ = try store.reserveSessionTitle(roomId: ctx["roomId"] as? String, name: data["title"] as? String,
                                               activeDemoAlias: current.activeDemoAlias ?? string(cleanRef,"alias")) { title in
                meta = [
                    "sessionId": sessionId,
                    "title": title,
                    "startedAt": startedAt,
                    "roomId": ctx["roomId"] ?? NSNull(),
                    "room": ctx["room"] ?? NSNull(),
                    "device": data["device"] ?? [:],
                    "allowSampleInputs": allowSampleInputs,
                    "demoId": string(cleanRef, "id"),
                    "demos": [cleanRef],
                    "catalog": catalog
                ]
                let draft = try MobileDraft(root: draftsRoot, id: sessionId, create: meta)
                draft.close()
                return sessionId
            }
            try db.query("UPDATE devices SET active=? WHERE n=?", [sessionId, n])
            onNaming()
            roomUpdated()
            return issueMount(meta: meta, n: n, ip: ip)
        }

        let parts = route.split(separator: "/").map(String.init)
        guard parts.count == 4, parts[0] == "api", parts[1] == "sessions", validUUID(parts[2]),
              ["switch","steps","finish","resume"].contains(parts[3]) else {
            throw HTTPError(404, "场次地址无效。")
        }
        let id = parts[2], action = parts[3]

        if action == "finish" {
            if let receiptStr = try db.query("SELECT result FROM receipts WHERE id=? AND owner=?", [id, n]).first?["result"] as? String,
               let result = try? jsonObject(Data(receiptStr.utf8)) {
                guard let lastSeq = data["lastSeq"] as? Int, lastSeq == result["count"] as? Int else {
                    throw HTTPError(409, "已入库场次的步骤数量不符。")
                }
                return result
            }
        }

        guard d["active"] as? String == id else { throw HTTPError(409, "该手机的场次已变更。") }
        let wal = try MobileDraft(root: draftsRoot, id: id)
        var committed: JSONObject = [:]
        do {
            defer { wal.close() }
            if action == "resume" {
                var out: JSONObject = wal.meta["endedAt"] != nil ? ["meta": wal.meta] : issueMount(meta: wal.meta, n: n, ip: ip, reset: false)
                out["rows"] = try wal.rows()
                out["interruptions"] = try wal.pauses()
                return out
            }
            if let sealedEnd = (wal.meta["endedAt"] as? NSNumber)?.int64Value {
                let reqEnd = (data["endedAt"] as? NSNumber)?.int64Value
                if action != "finish" || reqEnd != sealedEnd {
                    throw HTTPError(409, "本场已封存，请同步原始收尾记录。")
                }
            }

            let incomingRows = (data["rows"] as? [JSONObject]) ?? []
            let incomingPauses = parseInterruptions(data["interruptions"])

            if action == "switch" {
                let targetDemoId = string(data, "demoId")
                let switchId = string(data, "switchId")
                guard let ref = list(wal.meta, "catalog").first(where: { string($0, "id") == targetDemoId }) else {
                    throw HTTPError(400, "Demo 不在本场目录内。")
                }
                if string(wal.meta, "switchId") == switchId && string(wal.meta, "demoId") == targetDemoId {
                    var out = issueMount(meta: wal.meta, n: n, ip: ip)
                    out["boundary"] = wal.meta["boundary"]
                    return out
                }
                guard validUUID(switchId), string(wal.meta, "demoId") != targetDemoId,
                      let lastSeq = data["lastSeq"] as? Int,
                      let atNum = data["at"] as? NSNumber else {
                    throw HTTPError(409, "切换请求无效。")
                }
                try wal.atomic {
                    let st = try wal.append(rows: incomingRows, interruptions: incomingPauses)
                    guard lastSeq == st.ackSeq && st.ackSeq == st.count else {
                        throw HTTPError(409, "切换前仍有步骤待同步。")
                    }
                    let boundary = MobileTrace.switchBoundary(meta: wal.meta, demoId: targetDemoId, lastSeq: lastSeq, at: atNum.int64Value)
                    wal.meta["boundary"] = boundary
                    wal.meta["demoId"] = targetDemoId
                    var used = list(wal.meta, "demos")
                    if !used.contains(where: { string($0, "id") == targetDemoId }) {
                        used.append(ref)
                        wal.meta["demos"] = used
                    }
                    _ = try wal.append(rows: [boundary])
                    wal.meta["switchId"] = switchId
                    try wal.save()
                }
                onChanged()
                var out = issueMount(meta: wal.meta, n: n, ip: ip)
                out["boundary"] = wal.meta["boundary"]
                return out
            }

            var documents: (report: JSONObject, trace: JSONObject)?
            var sourceFingerprint: JSONObject?
            let st = try wal.atomic { () -> (ackSeq: Int, count: Int) in
                if isNative, let dev = data["device"] {
                    try MobileTrace.validate(["version": 1, "sessionId": id, "device": dev, "steps": [], "interruptions": []],
                                             sessionID: id, report: ["events": []])
                    wal.meta["device"] = dev
                    try wal.save()
                }
                let result = try wal.append(rows: incomingRows, interruptions: incomingPauses)
                if action == "finish" {
                    guard let lastSeq = data["lastSeq"] as? Int, result.ackSeq == lastSeq, result.count == lastSeq else {
                        throw HTTPError(409, "仍缺少未确认步骤，请重新同步。")
                    }
                    let startedAt = (wal.meta["startedAt"] as? NSNumber)?.int64Value ?? 0
                    guard let endNum = data["endedAt"] as? NSNumber, CFGetTypeID(endNum) != CFBooleanGetTypeID(),
                          endNum.doubleValue.isFinite, endNum.doubleValue.rounded(.towardZero) == endNum.doubleValue,
                          endNum.int64Value >= startedAt else {
                        throw HTTPError(400, "结束时间无效。")
                    }
                    let endedAt = endNum.int64Value
                    let docs = try wal.documents(endedAt: endedAt)
                    try MobileTrace.validate(docs.trace, sessionID: id, report: docs.report)
                    if isNative {
                        sourceFingerprint = try nativeFinishReceipt(docs: docs, data: data)
                    }
                    documents = docs
                    wal.meta["endedAt"] = endedAt
                    try wal.save()
                }
                return result
            }
            if action == "steps" {
                onChanged()
                return ["ackSeq": st.ackSeq, "count": st.count]
            }
            guard let docs = documents else { throw HTTPError(500, "归档文档缺失。") }
            committed = ["committed": true, "id": id, "title": string(wal.meta, "title"), "count": st.count]
            if let fp = sourceFingerprint {
                for (k, v) in fp { committed[k] = v }
            }
            let roomId = wal.meta["roomId"] as? String
            let validRoom = roomId != nil && (try? store.listRooms().contains(where: { string($0, "id") == roomId })) == true ? roomId : nil
            try store.commitMobile(id: id, report: docs.report, trace: docs.trace,
                                   roomId: validRoom, demos: list(wal.meta, "demos"),
                                   provenance: "recorded",
                                   sourceReceipt: sourceFingerprint != nil ? committed : nil)
            let resultStr = String(decoding: try jsonData(committed), as: UTF8.self)
            try db.transaction {
                try db.query("DELETE FROM bindings WHERE owner=?", [n])
                try db.query("INSERT INTO receipts VALUES(?,?,?)", [id, n, resultStr])
                try db.query("UPDATE devices SET active=NULL,last=? WHERE n=?", [resultStr, n])
            }
        }
        try? files.removeItem(at: child(draftsRoot, id))
        lock.lock()
        runs.removeValue(forKey: n)
        lock.unlock()
        onCommitted(id)
        onChanged()
        return committed
    }

    private func parseInterruptions(_ raw: Any?) -> [[Int64]] {
        guard let arr = raw as? [Any] else { return [] }
        return arr.compactMap { item in
            guard let pair = item as? [Any], pair.count == 2,
                  let a = pair[0] as? NSNumber, let b = pair[1] as? NSNumber,
                  CFGetTypeID(a) != CFBooleanGetTypeID(), CFGetTypeID(b) != CFBooleanGetTypeID() else { return nil }
            return [a.int64Value, b.int64Value]
        }
    }

    // MARK: - Demo Origin Server

    private func handleDemoRequest(_ req: HTTPRequest, _ res: HTTPResponse, ip: String) throws {
        guard req.method == "GET" || req.method == "HEAD" else { throw HTTPError(405, "仅支持读取。") }
        let route = req.path
        let cOrigin = controlOrigin(ip: ip)
        res.setHeader("Content-Security-Policy",
                      "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' blob: data:; object-src 'none'; worker-src 'none'; frame-src 'self' data: blob:; frame-ancestors \(cOrigin) 'self'; form-action 'self'; base-uri 'self'")
        let deviceSecret = req.cookie("dr_device")
        guard !deviceSecret.isEmpty,
              let owner = try? db.query("SELECT n,active FROM devices WHERE secret=?", [Self.hashString(deviceSecret)]).first,
              let ownerN = owner["n"] as? Int else {
            throw HTTPError(403, "需要已配对设备。")
        }
        let ownerActive = owner["active"] as? String

        if route.hasPrefix("/__mount/") {
            let key = String(route.dropFirst(9))
            lock.lock()
            let mountOpt = mounts.removeValue(forKey: key)
            lock.unlock()
            guard var mount = mountOpt, mount.ip == ip, mount.n == ownerN, mount.id == ownerActive, mount.until >= Self.nowMs() else {
                throw HTTPError(403, "挂载码已失效。")
            }
            let versionId = string(mount.ref, "versionId")
            let entryId = string(mount.ref, "entryId")
            let entries = try store.snapshotEntries(versionId)
            guard let entry = entries.first(where: { string($0, "id") == entryId }) else {
                throw HTTPError(404, "快照入口不存在。")
            }
            let entryPath = string(entry, "path")
            mount.entryPath = entryPath
            let keyCookie = Self.randomToken()
            let credential = Self.hashString(keyCookie)
            let configStr = String(decoding: try jsonData(mount.json), as: UTF8.self)
            try db.query("INSERT OR REPLACE INTO bindings VALUES(?,?,?)", [ownerN, credential, configStr])
            lock.lock()
            runs[ownerN] = ActiveRun(mount: mount, credential: credential)
            lock.unlock()
            res.setHeader("Set-Cookie", "dr_run=\(keyCookie); Path=/; HttpOnly; SameSite=Strict")
            let dest = "/" + entryPath.split(separator: "/").map {
                String($0).addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? String($0)
            }.joined(separator: "/")
            let html = "<!doctype html><html><head><meta charset=\"utf-8\"><script defer src=\"/__studio/mount.js\" data-entry=\"\(dest)\" data-reset=\"\(mount.reset)\"></script></head><body></body></html>"
            res.send(status: 200, contentType: "text/html; charset=utf-8", body: Data(html.utf8))
            return
        }

        let runCookie = req.cookie("dr_run")
        let credential = Self.hashString(runCookie)
        lock.lock()
        var run = runs[ownerN]
        lock.unlock()
        if run == nil, let ownerActive, !ownerActive.isEmpty, !runCookie.isEmpty {
            if let saved = try? db.query("SELECT config FROM bindings WHERE owner=? AND credential=?", [ownerN, credential]).first?["config"] as? String,
               let parsed = try? jsonObject(Data(saved.utf8)),
               let mount = MountState.from(parsed),
               mount.id == ownerActive && mount.ip == ip {
                let restored = ActiveRun(mount: mount, credential: credential)
                lock.lock()
                runs[ownerN] = restored
                lock.unlock()
                run = restored
            }
        }
        guard var activeRun = run, ownerActive == activeRun.mount.id, activeRun.credential == credential, activeRun.mount.ip == ip else {
            throw HTTPError(403, "挂载已失效。")
        }

        if route.hasPrefix("/__studio/") {
            let name = String(route.dropFirst(10))
            guard ["recorder-core.js","demo-bridge.js","mount.js"].contains(name) else {
                throw HTTPError(404, "资源不存在。")
            }
            let target = name == "recorder-core.js" ? recorderCoreURL : child(webRoot, name)
            guard let data = try? Data(contentsOf: target) else { throw HTTPError(404, "资源不存在。") }
            res.send(status: 200, contentType: "text/javascript; charset=utf-8", body: data)
            return
        }

        guard let decoded = String(route.dropFirst()).removingPercentEncoding,
              let rel = try? safeRelative(decoded) else {
            throw HTTPError(404, "快照中没有这个文件。")
        }
        let versionId = string(activeRun.mount.ref, "versionId")
        let bytes: Data
        do {
            bytes = try store.snapshotData(versionId, path: rel)
        } catch {
            throw HTTPError(404, "快照中没有这个文件。")
        }
        if !activeRun.mount.loaded && rel == activeRun.mount.entryPath {
            activeRun.mount.loaded = true
            let configStr = String(decoding: try jsonData(activeRun.mount.json), as: UTF8.self)
            _ = try? db.query("UPDATE bindings SET config=? WHERE owner=? AND credential=?", [configStr, ownerN, credential])
            lock.lock()
            runs[ownerN] = activeRun
            lock.unlock()
        }
        var output = bytes
        if match(rel, #"(?i)\.html?$"#) {
            let html = String(decoding: bytes, as: UTF8.self)
            let inject = "<script src=\"/__studio/recorder-core.js\"></script><script src=\"/__studio/demo-bridge.js\" data-control=\"\(cOrigin)\" data-session=\"\(activeRun.mount.id)\" data-demo=\"\(activeRun.mount.demoId)\" data-samples=\"\(activeRun.mount.allowSampleInputs)\"></script>"
            output = Data(Self.injectRecorderScripts(html, scripts: inject).utf8)
        }
        res.send(status: 200, contentType: Self.mimeType(for: rel), body: output)
    }

    // MARK: - HarmonyOS Native Protocol (/api/native/*)

    private func handleNativePair(_ req: HTTPRequest, ip: String, controlOrigin: String) throws -> JSONObject {
        let data = try req.readJSON(limit: 4096)
        let localIP = req.localAddress.replacingOccurrences(of: "::ffff:", with: "")
        let reqPlatform = data["platform"] as? String
        guard localIP == ip, req.headers["origin"] == nil,
              reqPlatform == nil || reqPlatform == "HarmonyOS" else {
            throw HTTPError(403, "配对请求无效。")
        }
        let (n, secret) = try pairDevice(ip: ip, key: data["token"] as? String,
                                         priorSecret: data["existingSecret"] as? String, platform: "HarmonyOS")
        return [
            "paired": true,
            "deviceCode": "M\(n)",
            "secret": secret,
            "macId": macId,
            "controlOrigin": controlOrigin,
            "capabilities": ["offlineBatch": true, "rawSnapshots": true, "commandAck": true]
        ]
    }

    private func nativeFinishReceipt(docs: (report: JSONObject, trace: JSONObject), data: JSONObject) throws -> JSONObject? {
        guard let sourceReport = data["sourceReport"] as? String else { return nil }
        guard let digest = data["digest"] as? String, let traceDigest = data["traceDigest"] as? String else {
            throw HTTPError(409, "本机导出与 Mac 草稿不一致。")
        }
        let raw = try jsonObject(Data(sourceReport.utf8))
        let normRaw = try StudioReport.transform("normalized", raw)
        let normDocs = try StudioReport.transform("normalized", docs.report)
        let traceData = try jsonData(docs.trace)
        guard sha(Data(sourceReport.utf8)) == digest,
              (sha(traceData) == traceDigest || (try? sortedDigest(docs.trace)) == traceDigest),
              normRaw == normDocs else {
            throw HTTPError(409, "本机导出与 Mac 草稿不一致。")
        }
        return ["digest": digest, "traceDigest": traceDigest]
    }

    private func snapshotAllowed(device d: JSONObject, versionId: String) -> Bool {
        if getContext().demos.contains(where: { string($0, "versionId") == versionId }) { return true }
        guard let active = d["active"] as? String, !active.isEmpty,
              let wal = try? MobileDraft(root: draftsRoot, id: active) else { return false }
        defer { wal.close() }
        let all = list(wal.meta, "catalog") + list(wal.meta, "demos")
        return all.contains(where: { string($0, "versionId") == versionId })
    }

    private func handleNativeSnapshot(_ req: HTTPRequest, _ res: HTTPResponse, device d: JSONObject, versionId: String, member: String) throws {
        guard snapshotAllowed(device: d, versionId: versionId) else {
            throw HTTPError(403, "该快照不在本机获准目录中。")
        }
        let info = try store.snapshotManifestInfo(versionId)
        if member == "manifest" {
            let filesList: [JSONObject] = info.records.map { r in
                ["path": string(r, "path"), "size": r["size"] ?? 0, "sha256": string(r, "hash")]
            }
            let totalSize = info.records.reduce(0) { $0 + ($1["size"] as? Int ?? 0) }
            res.sendJSON(["versionId": versionId, "entries": info.entries, "totalSize": totalSize, "files": filesList])
            return
        }
        guard member.hasPrefix("files/") else { throw HTTPError(404, "原生接口不存在。") }
        let encodedPath = String(member.dropFirst(6))
        guard encodedPath.range(of: #"%2f|%5c"#, options: [.regularExpression, .caseInsensitive]) == nil,
              let decoded = encodedPath.removingPercentEncoding,
              let name = try? safeRelative(decoded) else {
            throw HTTPError(400, "无效的路径分段。")
        }
        guard let file = try store.snapshotFileInfo(versionId, path: name) else {
            throw HTTPError(404, "快照中没有该资源。")
        }
        let size = file.size
        res.setHeader("X-Content-SHA256", file.hash)
        res.setHeader("Accept-Ranges", "bytes")
        var start = 0, end = max(0, size - 1)
        var status = 200
        if let range = req.headers["range"] {
            guard range.hasPrefix("bytes="), !range.contains(",") else {
                res.setHeader("Content-Range", "bytes */\(size)")
                res.send(status: 416, contentType: Self.mimeType(for: name), body: Data())
                return
            }
            let spec = String(range.dropFirst(6))
            let parts = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
            guard parts.count == 2, !(parts[0].isEmpty && parts[1].isEmpty), size > 0 else {
                res.setHeader("Content-Range", "bytes */\(size)")
                res.send(status: 416, contentType: Self.mimeType(for: name), body: Data())
                return
            }
            if parts[0].isEmpty {
                guard let suffix = Int(parts[1]), suffix > 0 else {
                    res.setHeader("Content-Range", "bytes */\(size)")
                    res.send(status: 416, contentType: Self.mimeType(for: name), body: Data())
                    return
                }
                start = max(0, size - suffix)
                end = size - 1
            } else {
                guard let s = Int(parts[0]), s >= 0 else {
                    res.setHeader("Content-Range", "bytes */\(size)")
                    res.send(status: 416, contentType: Self.mimeType(for: name), body: Data())
                    return
                }
                start = s
                if parts[1].isEmpty {
                    end = size - 1
                } else {
                    guard let e = Int(parts[1]), e >= 0 else {
                        res.setHeader("Content-Range", "bytes */\(size)")
                        res.send(status: 416, contentType: Self.mimeType(for: name), body: Data())
                        return
                    }
                    end = min(size - 1, e)
                }
            }
            if start > end || start >= size {
                res.setHeader("Content-Range", "bytes */\(size)")
                res.send(status: 416, contentType: Self.mimeType(for: name), body: Data())
                return
            }
            status = 206
            res.setHeader("Content-Range", "bytes \(start)-\(end)/\(size)")
        }
        let length = size == 0 ? 0 : (end - start + 1)
        res.sendFile(status: status, contentType: Self.mimeType(for: name), url: file.url, start: start, length: length)
    }

    private func validatedRawRefs(_ input: Any?) throws -> [JSONObject] {
        guard let list = input as? [JSONObject], list.count <= 100 else { throw HTTPError(400, "原包清单无效。") }
        var ids = Set<String>()
        return try list.map { raw in
            let id = string(raw, "id"), name = string(raw, "originalFileName"), hash = string(raw, "rawFileSha256")
            let selectedEntryId = string(raw, "selectedEntryId"), entryPath = string(raw, "entryPath")
            guard StudioStore.rawDemoPath(raw) != nil, validUUID(id), ids.insert(id).inserted,
                  !selectedEntryId.isEmpty, selectedEntryId.utf16.count <= 4096,
                  (try? safeRelative(entryPath)) == entryPath else {
                throw HTTPError(400, "原包引用无效。")
            }
            let maxLimit = name.lowercased().hasSuffix(".zip") ? 512 * mib : 128 * mib
            guard let size = raw["size"] as? Int, size > 0, size <= maxLimit else {
                throw HTTPError(400, "原包长度无效。")
            }
            return ["id": id, "originalFileName": name, "rawFileSha256": hash,
                    "selectedEntryId": selectedEntryId, "entryPath": entryPath, "size": size]
        }
    }

    private func existingNativeSession(_ s: JSONObject) throws -> JSONObject {
        let id = string(s, "id")
        guard let saved = try store.sourceReceipt(id) else { return ["id": id, "status": "pending"] }
        let conflict: JSONObject = ["id": id, "status": "conflict", "error": "同一编号已有不同的录制内容。"]
        let digest = string(s, "digest"), traceDigest = string(s, "traceDigest")
        let reportDigests = saved["reportDigests"] as? [String] ?? []
        let digestMatches = string(saved, "digest") == digest || reportDigests.contains(digest)
        let isLegacy = (saved["legacy"] as? Bool) == true
        if (saved["count"] as? Int) != (s["count"] as? Int) || (!isLegacy && !digestMatches) || string(saved, "traceDigest") != traceDigest {
            return conflict
        }
        let refs = list(try store.sessionInfo(id), "demos")
        let rawDemos = list(s, "rawDemos"), linkedDemos = list(s, "demos")
        if refs.count != rawDemos.count + linkedDemos.count { return conflict }
        for raw in rawDemos {
            let rawId = string(raw, "id")
            guard let ref = refs.first(where: { string($0, "id") == rawId }),
                  let expectedVer = try store.rawVersion(hash: string(raw, "rawFileSha256"), filename: string(raw, "originalFileName")),
                  string(ref, "versionId") == expectedVer,
                  string(ref, "entryId") == string(raw, "selectedEntryId") else { return conflict }
            let entries = try store.snapshotEntries(expectedVer)
            if !entries.contains(where: { string($0, "id") == string(ref, "entryId") && string($0, "path") == string(raw, "entryPath") }) {
                return conflict
            }
        }
        for ref in linkedDemos {
            if !refs.contains(where: { string($0, "id") == string(ref, "id") && string($0, "versionId") == string(ref, "versionId") && string($0, "entryId") == string(ref, "entryId") }) {
                return conflict
            }
        }
        if isLegacy && !digestMatches { return ["id": id, "status": "pending"] }
        return ["id": id, "status": "committed", "receipt": [
            "committed": true, "id": id, "title": string(saved, "title"),
            "count": s["count"] ?? 0, "digest": digest, "traceDigest": traceDigest
        ]]
    }

    private func handleNativePrepare(n: Int, data: JSONObject) throws -> JSONObject {
        guard let sessionsInput = data["sessions"] as? [JSONObject], !sessionsInput.isEmpty, sessionsInput.count <= 100 else {
            throw HTTPError(400, "每批最多 100 场。")
        }
        let now = Self.nowMs()
        lock.lock()
        batches = batches.filter { $0.value.until > now }
        let totalBatches = batches.count
        let ownBatches = batches.values.filter { $0.n == n }.count
        lock.unlock()
        guard totalBatches < 128 && ownBatches < 32 else { throw HTTPError(429, "待处理批次过多。") }

        var sessions: [JSONObject] = []
        var specs: [String: JSONObject] = [:]
        var missing: [String: Int] = [:]
        for rawSession in sessionsInput {
            do {
                var s = rawSession
                let id = string(s, "id"), digest = string(s, "digest"), traceDigest = string(s, "traceDigest")
                let title = string(s, "title").trimmingCharacters(in: .whitespacesAndNewlines)
                guard validUUID(id), specs[id] == nil, validVersion(digest), validVersion(traceDigest),
                      let count = s["count"] as? Int, count >= 0, count <= 30000,
                      !title.isEmpty, string(s, "title").utf16.count <= 250 else {
                    throw HTTPError(400, "场次清单无效。")
                }
                let raws = try validatedRawRefs(s["rawDemos"])
                s["rawDemos"] = raws
                if let linked = s["demos"] {
                    guard let arr = linked as? [JSONObject], arr.count <= 100,
                          arr.allSatisfy({ validUUID(string($0, "id")) && validVersion(string($0, "versionId")) && $0["entryId"] is String }) else {
                        throw HTTPError(400, "快照引用无效。")
                    }
                }
                if try !db.query("SELECT 1 FROM devices WHERE active=?", [id]).isEmpty {
                    throw HTTPError(409, "该场正在联机录制，请先完成联机收尾。")
                }
                let result = try existingNativeSession(s)
                if string(result, "status") != "conflict" { specs[id] = s }
                if string(result, "status") == "pending" {
                    for raw in raws {
                        let hash = string(raw, "rawFileSha256"), name = string(raw, "originalFileName")
                        let size = raw["size"] as? Int ?? 0
                        if try !store.hasRawBlob(hash) && store.rawVersion(hash: hash, filename: name) == nil {
                            missing[hash] = max(size, missing[hash] ?? 0)
                        }
                    }
                }
                sessions.append(result)
            } catch let err as HTTPError {
                sessions.append(["id": rawSession["id"] ?? NSNull(), "status": "conflict", "error": err.message])
            } catch {
                sessions.append(["id": rawSession["id"] ?? NSNull(), "status": "conflict", "error": error.localizedDescription])
            }
        }
        let batchId = uid()
        let expiresAt = now + Self.commandTTL
        lock.lock()
        batches[batchId] = NativeBatch(n: n, macId: macId, specs: specs, missing: missing, until: expiresAt)
        lock.unlock()
        let missingRaw: [JSONObject] = missing.map { ["sha256": $0.key, "maxSize": $0.value] }
        return ["batchId": batchId, "expiresAt": expiresAt, "sessions": sessions, "missingRaw": missingRaw]
    }

    private func handleNativeRawUpload(_ req: HTTPRequest, batch: NativeBatch, hash: String) throws -> JSONObject {
        guard let maxSize = batch.missing[hash] else { throw HTTPError(403, "该原包不属于本批上传清单。") }
        if let rawLen = req.headers["content-length"], let len = Int(rawLen), len > maxSize {
            throw HTTPError(413, "原包长度不符。")
        }
        let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("studio-native-" + uid(), isDirectory: true)
        try ensureDirectory(tempDir)
        defer { try? files.removeItem(at: tempDir) }
        let file = child(tempDir, "raw")
        let (received, digest) = try req.streamToFile(file, limit: maxSize, overLimitMessage: "原包超限。")
        let declared = batch.specs.values.contains { s in
            list(s, "rawDemos").contains { string($0, "rawFileSha256") == hash && ($0["size"] as? Int) == received }
        }
        guard declared && digest == hash else { throw HTTPError(422, "原包摘要或长度不符。") }
        guard batch.until > Self.nowMs() else { throw HTTPError(403, "批次已过期。") }
        _ = try store.storeRawBlob(from: file, hash: hash, limit: maxSize)
        return ["stored": true, "sha256": hash, "size": received]
    }

    private func handleNativeCommit(device d: JSONObject, batch: NativeBatch, id: String, data: JSONObject) throws -> JSONObject {
        guard let s = batch.specs[id] else { throw HTTPError(403, "该场次不在可提交清单中。") }
        let refs = try validatedRawRefs(data["rawDemos"])
        guard string(data, "title") == string(s, "title"),
              string(data, "digest") == string(s, "digest"),
              string(data, "traceDigest") == string(s, "traceDigest"),
              (try? sortedDigest(refs)) == (try? sortedDigest(list(s, "rawDemos"))) else {
            throw HTTPError(409, "提交与准备清单不符。")
        }
        let reportText: String
        let report: JSONObject
        if let text = data["report"] as? String {
            reportText = text
            report = try jsonObject(Data(text.utf8))
        } else if let obj = data["report"] as? JSONObject {
            report = obj
            reportText = String(decoding: try jsonData(obj), as: UTF8.self)
        } else {
            throw HTTPError(422, "录制报告或轨迹摘要不符。")
        }
        let traceText: String
        let trace: JSONObject
        if let text = data["trace"] as? String {
            traceText = text
            trace = try jsonObject(Data(text.utf8))
        } else if let obj = data["trace"] as? JSONObject {
            trace = obj
            traceText = String(decoding: try jsonData(obj), as: UTF8.self)
        } else {
            throw HTTPError(422, "录制报告或轨迹摘要不符。")
        }
        let normalizedBytes = try StudioReport.transform("normalized", report)
        let normalized = try jsonObject(normalizedBytes)
        let expectedDigest = string(s, "digest"), expectedTraceDigest = string(s, "traceDigest")
        let reportDigestMatches = sha(Data(reportText.utf8)) == expectedDigest || sha(normalizedBytes) == expectedDigest
        guard report["schemaVersion"] as? Int == 4,
              string(report, "sessionTitle") == string(s, "title"),
              list(normalized, "events").count == (s["count"] as? Int),
              reportDigestMatches,
              sha(Data(traceText.utf8)) == expectedTraceDigest else {
            throw HTTPError(422, "录制报告或轨迹摘要不符。")
        }
        guard traceText.utf8.count <= MobileTrace.maxBytes else { throw HTTPError(413, "轨迹超出归档长度上限。") }
        try MobileTrace.validate(trace, sessionID: id, report: normalized)
        let prior = try existingNativeSession(s)
        if let receipt = prior["receipt"] as? JSONObject { return receipt }
        guard string(prior, "status") != "conflict" else { throw HTTPError(409, "同一编号已有不同的录制内容。") }

        var demos: [JSONObject] = []
        for raw in refs {
            let hash = string(raw, "rawFileSha256")
            if let cached = try store.rawBlobSize(hash), cached != (raw["size"] as? Int) {
                throw HTTPError(422, "已上传原包长度与场次清单不符。")
            }
            demos.append(try store.resolveRawDemo(raw))
        }
        let ctxDemos = getContext().demos
        for ref in list(s, "demos") {
            guard let catalog = ctxDemos.first(where: {
                string($0, "id") == string(ref, "id") &&
                string($0, "versionId") == string(ref, "versionId") &&
                string($0, "entryId") == string(ref, "entryId")
            }) else {
                throw HTTPError(403, "联机原型已离开作战室。")
            }
            demos.append(catalog)
        }
        let demoIDs = Set(demos.map { string($0, "id") })
        guard demoIDs.count == demos.count,
              list(normalized, "events").allSatisfy({ e in
                  let key = string(e, "demoKey")
                  return key.isEmpty || demoIDs.contains(key)
              }) else {
            throw HTTPError(400, "录制关联了未知原型。")
        }
        guard batch.until > Self.nowMs() else { throw HTTPError(403, "批次已过期。") }
        let receipt: JSONObject = [
            "committed": true, "id": id, "title": string(s, "title"),
            "count": s["count"] ?? 0, "digest": expectedDigest, "traceDigest": expectedTraceDigest
        ]
        let ctxRoom = getContext().roomId
        let roomId = (s["roomId"] as? String) != nil && (s["roomId"] as? String) == ctxRoom ? ctxRoom : nil
        try store.commitMobile(id: id, report: report, trace: trace, roomId: roomId, demos: demos, provenance: "recorded", sourceReceipt: receipt)
        let n = d["n"] as? Int ?? 0
        try db.query("INSERT OR REPLACE INTO receipts VALUES(?,?,?)", [id, n, String(decoding: try jsonData(receipt), as: UTF8.self)])
        onCommitted(id)
        onChanged()
        return receipt
    }

    private func handleNativeRoute(_ req: HTTPRequest, _ res: HTTPResponse, device d: JSONObject) throws {
        let p = req.path, m = req.method
        let n = d["n"] as? Int ?? 0

        if p.hasPrefix("/api/native/snapshots/") && (m == "GET" || m == "HEAD") {
            let rest = String(p.dropFirst("/api/native/snapshots/".count))
            guard let slash = rest.firstIndex(of: "/") else { throw HTTPError(404, "原生接口不存在。") }
            let versionId = String(rest[..<slash])
            let member = String(rest[rest.index(after: slash)...])
            guard validVersion(versionId), member == "manifest" || member.hasPrefix("files/") else {
                throw HTTPError(404, "原生接口不存在。")
            }
            try handleNativeSnapshot(req, res, device: d, versionId: versionId, member: member)
            return
        }

        if m == "POST" && p.hasPrefix("/api/native/commands/") && p.hasSuffix("/ack") {
            let mid = String(p.dropFirst("/api/native/commands/".count).dropLast("/ack".count))
            guard !mid.isEmpty && !mid.contains("/") else { throw HTTPError(404, "未知指令。") }
            let data = try req.readJSON(limit: 8192)
            guard let cmd = try db.query("SELECT * FROM native_commands WHERE id=? AND owner=?", [mid, n]).first,
                  let until = (cmd["until"] as? NSNumber)?.int64Value, until > Self.nowMs() else {
                throw HTTPError(404, "未知指令。")
            }
            guard let okVal = data["ok"] as? Bool else { throw HTTPError(400, "指令回执无效。") }
            let sessionId = data["sessionId"] as? String
            if let sessionId, !sessionId.isEmpty, !validUUID(sessionId) { throw HTTPError(400, "指令回执无效。") }
            if let cmdSession = cmd["session"] as? String, !cmdSession.isEmpty, let sessionId, !sessionId.isEmpty, cmdSession != sessionId {
                throw HTTPError(400, "指令回执无效。")
            }
            let errText: String
            if let rawErr = data["error"], !(rawErr is NSNull) {
                guard let s = rawErr as? String, s.utf16.count <= 1000 else { throw HTTPError(400, "指令回执无效。") }
                errText = s
            } else {
                errText = ""
            }
            let result: JSONObject = ["ok": okVal, "sessionId": sessionId as Any? ?? NSNull(), "error": errText]
            let resultStr = String(decoding: try JSONSerialization.data(withJSONObject: result, options: [.sortedKeys, .withoutEscapingSlashes]), as: UTF8.self)
            if let existingAck = cmd["ack"] as? String {
                let existingCanonical = (try? jsonObject(Data(existingAck.utf8))).flatMap {
                    try? String(decoding: JSONSerialization.data(withJSONObject: $0, options: [.sortedKeys, .withoutEscapingSlashes]), as: UTF8.self)
                }
                guard existingCanonical == resultStr else { throw HTTPError(409, "回执冲突。") }
            } else {
                try db.query("UPDATE native_commands SET ack=? WHERE id=?", [resultStr, mid])
                onChanged()
            }
            res.sendJSON(["acknowledged": true])
            return
        }

        if m == "POST" && p == "/api/native/batches/prepare" {
            let data = try req.readJSON(limit: 2 * mib)
            res.sendJSON(try handleNativePrepare(n: n, data: data))
            return
        }

        if p.hasPrefix("/api/native/batches/") {
            let parts = p.split(separator: "/").map(String.init)
            // /api/native/batches/<batchId>/raw/<64hex> (6 parts)
            // /api/native/batches/<batchId>/sessions/<uuid>/commit (7 parts)
            guard parts.count >= 6 else { throw HTTPError(404, "原生接口不存在。") }
            let batchId = parts[3]
            lock.lock()
            let batch = batches[batchId]
            lock.unlock()
            guard let batch, batch.n == n, batch.macId == macId, batch.until > Self.nowMs() else {
                throw HTTPError(403, "批次无效或已过期。")
            }
            if parts.count == 6 && parts[4] == "raw" && validVersion(parts[5]) {
                guard m == "PUT" else { throw HTTPError(405, "请求方法无效。") }
                res.sendJSON(try handleNativeRawUpload(req, batch: batch, hash: parts[5]))
                return
            }
            if parts.count == 7 && parts[4] == "sessions" && parts[6] == "commit" {
                guard m == "POST" else { throw HTTPError(405, "请求方法无效。") }
                let data = try req.readJSON()
                res.sendJSON(try handleNativeCommit(device: d, batch: batch, id: parts[5], data: data))
                return
            }
        }
        throw HTTPError(404, "原生接口不存在。")
    }
}
