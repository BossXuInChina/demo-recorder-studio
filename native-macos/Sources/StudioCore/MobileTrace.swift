import Foundation

public enum MobileTrace {
    public static let filename = "mobile-trace.json"
    public static let maxBytes = 32 * 1024 * 1024
    private static let textKinds: Set<String> = ["text","textarea","email","search","url","tel","number","contenteditable"]
    private static let anchorAttrs: Set<String> = ["id","data-testid","data-track-id","data-recorder-label"]
    private static let knownRoutes: Set<String> = [
        "home","dashboard","workbench","overview","settings","profile","help","search","cart","checkout",
        "login","register","orders","order","products","product","projects","project","courses","course",
        "role-learning","capability","learn","tasks","reports","members","details","detail","list"
    ]

    private static func fail() -> StudioFailure { StudioFailure("移动录制轨迹与场次、步骤或字段约定不符。") }

    private static func isBool(_ value: Any?) -> Bool {
        guard let n = value as? NSNumber else { return false }
        return CFGetTypeID(n) == CFBooleanGetTypeID()
    }

    private static func finiteDouble(_ value: Any?, min: Double, max: Double) -> Double? {
        guard let n = value as? NSNumber, !isBool(value) else { return nil }
        let d = n.doubleValue
        return d.isFinite && d >= min && d <= max ? d : nil
    }

    private static func safeInt(_ value: Any?, min: Int64, max: Int64) -> Int64? {
        guard let n = value as? NSNumber, !isBool(value) else { return nil }
        let d = n.doubleValue
        guard d.isFinite, d.rounded(.towardZero) == d, d >= Double(min), d <= Double(max),
              d >= -9_007_199_254_740_991, d <= 9_007_199_254_740_991 else { return nil }
        return Int64(d)
    }

    private static func checkVector(_ value: Any?, size: Int, min: Double, max: Double) -> [Double]? {
        guard let arr = value as? [Any], arr.count == size else { return nil }
        var out: [Double] = []
        out.reserveCapacity(size)
        for item in arr {
            guard let v = finiteDouble(item, min: min, max: max) else { return nil }
            out.append(v)
        }
        return out
    }

    private static func checkKeys(_ value: Any?, allowed: Set<String>) throws -> JSONObject {
        guard let obj = value as? JSONObject, obj.keys.allSatisfy({ allowed.contains($0) }) else { throw fail() }
        return obj
    }

    public static func safeRoute(_ hash: String) -> Bool {
        guard match(hash, #"^#\/?(?:[a-z-]+\/)*[a-z-]+$"#) else { return false }
        let parts = hash.dropFirst().split(separator: "/").map(String.init)
        return !parts.isEmpty && parts.allSatisfy { knownRoutes.contains($0) }
    }

    private static func checkAnchor(_ value: Any?) throws {
        if value == nil || value is NSNull { return }
        let a = try checkKeys(value, allowed: ["by","tag","role","key"])
        guard let tag = a["tag"] as? String, match(tag, #"^[a-z][a-z0-9-]{0,63}$"#),
              let role = a["role"] as? String, match(role, #"^[a-z-]{0,32}$"#),
              let by = a["by"] as? String else { throw fail() }
        if by == "root" {
            guard a["key"] == nil else { throw fail() }
            return
        }
        guard let key = a["key"] as? String else { throw fail() }
        if by == "path" {
            let parts = key.split(separator: ">", omittingEmptySubsequences: false)
            guard key.utf16.count <= 2550, key.hasPrefix("html:nth-of-type(1)"), parts.count <= 32,
                  parts.allSatisfy({ match(String($0), #"^[a-z][a-z0-9-]{0,63}:nth-of-type\([1-9][0-9]{0,5}\)$"#) }) else { throw fail() }
        } else {
            guard anchorAttrs.contains(by), match(key, #"^[a-z0-9]{1,7}$"#) else { throw fail() }
        }
    }

    private static func checkInput(_ value: Any?, allowSamples: Bool) throws {
        guard let raw = value as? JSONObject, let kind = raw["kind"] as? String else { throw fail() }
        if kind == "select" {
            let meta = try checkKeys(raw, allowed: ["kind","indices"])
            guard let indices = meta["indices"] as? [Any], indices.count <= 4096 else { throw fail() }
            var prev: Int64 = -1
            for item in indices {
                guard let n = safeInt(item, min: 0, max: 65535), n > prev else { throw fail() }
                prev = n
            }
        } else if kind == "checkbox" || kind == "radio" {
            let meta = try checkKeys(raw, allowed: ["kind","checked"])
            guard isBool(meta["checked"]) else { throw fail() }
        } else if kind == "range" {
            let meta = try checkKeys(raw, allowed: ["kind","value"])
            guard let n = meta["value"] as? NSNumber, !isBool(n), n.doubleValue.isFinite else { throw fail() }
        } else if kind == "private" {
            _ = try checkKeys(raw, allowed: ["kind"])
        } else {
            let meta = try checkKeys(raw, allowed: ["kind","length","sample"])
            guard textKinds.contains(kind), let length = safeInt(meta["length"], min: 0, max: 65536) else { throw fail() }
            if let sample = meta["sample"] {
                guard allowSamples, let s = sample as? String, s.utf16.count <= 4096, Int64(s.utf16.count) == length else { throw fail() }
            }
        }
    }

    private static func parseISO(_ value: Any?) -> Int64? {
        guard let s = value as? String, !s.isEmpty else { return nil }
        let f1 = ISO8601DateFormatter()
        f1.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f1.date(from: s) { return Int64((d.timeIntervalSince1970 * 1000).rounded()) }
        let f2 = ISO8601DateFormatter()
        f2.formatOptions = [.withInternetDateTime]
        if let d = f2.date(from: s) { return Int64((d.timeIntervalSince1970 * 1000).rounded()) }
        return nil
    }

    public static func validate(_ raw: JSONObject, sessionID id: String, report: JSONObject) throws {
        let trace = try checkKeys(raw, allowed: ["version","sessionId","device","steps","interruptions","allowSampleInputs"])
        guard safeInt(trace["version"], min: 1, max: 1) == 1,
              trace["sessionId"] as? String == id, validUUID(id) else { throw fail() }
        if let allow = trace["allowSampleInputs"] { guard isBool(allow) else { throw fail() } }
        let allowSamples = (trace["allowSampleInputs"] as? Bool) == true

        let device = try checkKeys(trace["device"], allowed: ["dpr","orientation","safeArea"])
        guard finiteDouble(device["dpr"], min: 0.25, max: 8) != nil,
              let orientation = device["orientation"] as? String, ["portrait","landscape"].contains(orientation),
              checkVector(device["safeArea"], size: 4, min: 0, max: 1024) != nil else { throw fail() }

        let events = list(report, "events")
        guard let steps = trace["steps"] as? [Any], steps.count <= events.count else { throw fail() }
        var previous: Int64 = -1
        for item in steps {
            let step = try checkKeys(item, allowed: ["index","type","anchor","endAnchor","dpr","route","visualViewport","inputMeta","scroll","dragTrace","before","after"])
            guard let index = safeInt(step["index"], min: previous + 1, max: Int64(events.count - 1)),
                  let type = step["type"] as? String,
                  type == string(events[Int(index)], "type") else { throw fail() }
            previous = index
            try checkAnchor(step["anchor"])
            if let dpr = step["dpr"] { guard finiteDouble(dpr, min: 0.25, max: 8) != nil else { throw fail() } }
            if let route = step["route"], !(route is NSNull) {
                guard let r = route as? String, r.utf16.count <= 250, safeRoute(r) else { throw fail() }
            }
            if let vv = step["visualViewport"] {
                guard let v = checkVector(vv, size: 5, min: -65536, max: 65536),
                      v[0] > 0, v[1] > 0, v[2] >= 0.05, v[2] <= 100 else { throw fail() }
            }
            if let inputMeta = step["inputMeta"] {
                guard type == "input", !(inputMeta is NSNull) else { throw fail() }
                try checkInput(inputMeta, allowSamples: allowSamples)
            }
            if let scrollRaw = step["scroll"] {
                let scroll = try checkKeys(scrollRaw, allowed: ["from","to"])
                guard type == "scroll",
                      checkVector(scroll["from"], size: 2, min: -1e8, max: 1e8) != nil,
                      checkVector(scroll["to"], size: 2, min: -1e8, max: 1e8) != nil else { throw fail() }
            }
            if step["endAnchor"] != nil || step["dragTrace"] != nil || step["before"] != nil || step["after"] != nil {
                guard type == "drag" else { throw fail() }
                try checkAnchor(step["endAnchor"])
                for key in ["before","after"] {
                    if let v = step[key], !(v is NSNull) {
                        guard let s = v as? String, match(s, #"^[a-z0-9]{1,7}$"#) else { throw fail() }
                    }
                }
                guard let points = step["dragTrace"] as? [Any], points.count >= 2, points.count <= 16 else { throw fail() }
                var lastT: Int64 = 0
                for (i, pt) in points.enumerated() {
                    guard let arr = pt as? [Any], arr.count == 3,
                          finiteDouble(arr[0], min: 0, max: 1) != nil,
                          finiteDouble(arr[1], min: 0, max: 1) != nil,
                          let t = safeInt(arr[2], min: i == 0 ? 0 : lastT, max: 60000),
                          (i > 0 || t == 0) else { throw fail() }
                    lastT = t
                }
            }
        }

        guard let interruptions = trace["interruptions"] as? [Any], interruptions.count <= 30000 else { throw fail() }
        if !interruptions.isEmpty {
            guard let start = parseISO(report["startedAt"]) else { throw fail() }
            let end: Int64
            if let ended = report["endedAt"], !(ended is NSNull) {
                guard let parsed = parseISO(ended) else { throw fail() }
                end = parsed
            } else {
                end = 8_640_000_000_000_000
            }
            var last = start
            for item in interruptions {
                guard let interval = item as? [Any], interval.count == 2,
                      let a = safeInt(interval[0], min: last, max: end),
                      let b = safeInt(interval[1], min: a, max: end) else { throw fail() }
                last = b
            }
        }
    }

    public static func publicTrace(_ trace: JSONObject) -> JSONObject {
        var shared = trace
        shared.removeValue(forKey: "allowSampleInputs")
        let steps = list(trace, "steps").map { step -> JSONObject in
            guard var inputMeta = step["inputMeta"] as? JSONObject, inputMeta["sample"] != nil else { return step }
            inputMeta.removeValue(forKey: "sample")
            var out = step
            out["inputMeta"] = inputMeta
            return out
        }
        shared["steps"] = steps
        return shared
    }

    public static func sampleStart(_ trace: JSONObject?) -> Int? {
        guard let trace else { return nil }
        for step in list(trace, "steps") {
            if let inputMeta = step["inputMeta"] as? JSONObject, inputMeta["sample"] != nil,
               let index = step["index"] as? Int {
                return index
            }
        }
        return nil
    }

    public static func isoString(ms: Int64) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: Date(timeIntervalSince1970: Double(ms) / 1000.0))
    }

    public static func sessionDocuments(meta: JSONObject, rows: [JSONObject], interruptions: [[Int64]], endedAt: Int64) -> (report: JSONObject, trace: JSONObject) {
        let demos = list(meta, "demos")
        let demoId = demos.first.map { string($0, "entryId") } ?? ""
        let startedAt = (meta["startedAt"] as? NSNumber)?.int64Value ?? 0
        let events = rows.compactMap { $0["event"] as? JSONObject }
        let report: JSONObject = [
            "schemaVersion": 4,
            "demoId": demoId,
            "sessionTitle": string(meta, "title"),
            "startedAt": isoString(ms: startedAt),
            "endedAt": isoString(ms: endedAt),
            "events": events
        ]
        var pauses: [[Int64]] = []
        for pair in interruptions.sorted(by: { $0[0] < $1[0] }) where pair.count == 2 {
            if let last = pauses.last, pair[0] <= last[1] {
                pauses[pauses.count - 1][1] = max(last[1], pair[1])
            } else {
                pauses.append(pair)
            }
        }
        var steps: [JSONObject] = []
        for (index, row) in rows.enumerated() {
            if var step = row["step"] as? JSONObject, let event = row["event"] as? JSONObject {
                step["index"] = index
                step["type"] = string(event, "type")
                steps.append(step)
            }
        }
        var trace: JSONObject = [
            "version": 1,
            "sessionId": string(meta, "sessionId"),
            "device": meta["device"] ?? [:],
            "steps": steps,
            "interruptions": pauses
        ]
        if let allow = meta["allowSampleInputs"] as? Bool {
            trace["allowSampleInputs"] = allow
        }
        return (report, trace)
    }

    public static func switchBoundary(meta: JSONObject, demoId: String, lastSeq: Int, at: Int64) -> JSONObject {
        let currentId = string(meta, "demoId")
        let from = list(meta, "demos").first { string($0, "id") == currentId } ?? [:]
        let to = list(meta, "catalog").first { string($0, "id") == demoId } ?? [:]
        let toAlias = string(to, "alias")
        return [
            "seq": lastSeq + 1,
            "event": [
                "type": "switch",
                "at": at,
                "via": "manual",
                "target": toAlias,
                "view": toAlias,
                "fromDemoKey": string(from, "id"),
                "fromDemoName": string(from, "alias"),
                "demoKey": string(to, "id"),
                "demoName": toAlias
            ] as JSONObject,
            "step": NSNull()
        ]
    }
}
