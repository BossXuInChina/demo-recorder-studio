import Foundation

public enum FrameCaptureStatus: String {
    case captured, interrupted, navigating, superseded
    case queueFull = "queue_full"
    case emptyOrFailed = "empty_or_failed"
    case drainTimeout = "drain_timeout"
    case mobileTraceOnly = "mobile_trace_only"
    case importedWithoutFrame = "imported_without_frame"
    case unknownLegacy = "unknown_legacy"
}

enum FrameDiagnostics {
    static let filename = "frame-diagnostics.json"
    static let replayStates = ["not_run","step_unreproducible","blocked_upstream","session_prerequisite","reconstructed"]
    static let terse: [String:String] = [
        "interrupted":"快速连操打断","navigating":"页面跳转","superseded":"新操作先发生",
        "queue_full":"截图队列已满","empty_or_failed":"画面无效或保存失败","drain_timeout":"截图等待超时",
        "mobile_trace_only":"手机仅录轨迹","imported_without_frame":"归档未附图","unknown_legacy":"原记录未注明原因"
    ]

    private static func clean(_ value: Any?) -> String {
        guard let text = value as? String else { return "" }
        return String(text.replacingOccurrences(of:#"[\x00-\x1f\x7f]"#,with:" ",options:.regularExpression)
            .trimmingCharacters(in:.whitespacesAndNewlines).prefix(270))
    }

    static func checked(_ steps: [JSONObject], count: Int) throws -> [JSONObject] {
        guard steps.count <= count else { throw StudioFailure("步骤截图诊断无效。") }
        var seen = Set<Int>()
        return try steps.map { step in
            guard let index = step["index"] as? Int, (0..<count).contains(index), seen.insert(index).inserted else {
                throw StudioFailure("截图诊断步骤编号无效。")
            }
            var item: JSONObject = ["index":index]
            if let value = step["capture"] {
                guard let capture = value as? JSONObject, FrameCaptureStatus(rawValue:string(capture,"status")) != nil else {
                    throw StudioFailure("现场截图状态无效。")
                }
                item["capture"] = ["status":string(capture,"status")]
            }
            if let value = step["replay"] {
                guard let replay = value as? JSONObject, replayStates.contains(string(replay,"status")) else {
                    throw StudioFailure("后台补图状态无效。")
                }
                let status = string(replay,"status")
                var info: JSONObject = ["status":status]
                if status == "reconstructed", replay["estimatedBurstTiming"] as? Bool == true {
                    info["estimatedBurstTiming"] = true
                }
                if status == "blocked_upstream" {
                    guard let previous = replay["blockedByStep"] as? Int, (0..<index).contains(previous) else {
                        throw StudioFailure("补图受阻步骤编号无效。")
                    }
                    info["blockedByStep"] = previous
                    info["blockedReason"] = clean(replay["blockedReason"])
                } else if status == "step_unreproducible" || status == "session_prerequisite" {
                    info["reason"] = clean(replay["reason"])
                }
                item["replay"] = info
            }
            return item
        }.sorted { ($0["index"] as? Int ?? 0) < ($1["index"] as? Int ?? 0) }
    }

    static func resolved(events: [JSONObject], frames: [Int], reconstructed: [Int],
                         stored: [JSONObject], issues: [JSONObject], mobile: Bool) -> [JSONObject] {
        let evidence = Dictionary(uniqueKeysWithValues: stored.compactMap { step in
            (step["index"] as? Int).map { ($0,step) }
        })
        let frames = Set(frames), references = Set(reconstructed)
        var chapterStart = 0
        let chapters = events.enumerated().map { index,event in
            if index > 0 && (string(event,"type") == "switch" || string(event,"demoKey") != string(events[index-1],"demoKey")) {
                chapterStart = index
            }
            return chapterStart
        }
        var legacyBlockers: [Int:JSONObject] = [:]
        for issue in issues {
            guard let first = issue["start"] as? Int, chapters.indices.contains(first) else { continue }
            let inferred = historical(string(issue,"reason"),index:first,chapterStart:chapters[first])
            if let blocker = inferred["blockedByStep"] as? Int, legacyBlockers[blocker] == nil {
                legacyBlockers[blocker] = ["status":"step_unreproducible","reason":string(inferred,"blockedReason")]
            }
        }
        var position = 0
        return events.indices.map { index in
            while position < issues.count && (issues[position]["end"] as? Int ?? -1) < index { position += 1 }
            let saved = evidence[index] ?? [:]
            let capture = saved["capture"] as? JSONObject ?? [:]
            let status = string(capture,"status")
            var replay = saved["replay"] as? JSONObject ?? [:]
            if references.contains(index), string(replay,"status") != "reconstructed" { replay = ["status":"reconstructed"] }
            if replay.isEmpty || (string(replay,"status") == "reconstructed" && !references.contains(index)) {
                replay = legacyBlockers[index] ?? ["status":"not_run"]
                if position < issues.count, let first = issues[position]["start"] as? Int, first <= index {
                    replay = historical(string(issues[position],"reason"),index:index,chapterStart:chapters[index])
                }
            }
            let source: String
            if frames.contains(index) && !references.contains(index) { source = "captured" }
            else if !status.isEmpty && status != "captured" { source = status }
            else { source = mobile ? "mobile_trace_only" : "unknown_legacy" }
            return ["index":index,"capture":["status":source],"replay":replay]
        }
    }

    private static func historical(_ value: String, index: Int, chapterStart: Int) -> JSONObject {
        var reason = value, blocker: Int?
        if let match = value.range(of:#"^第 \d+ 步[：:]\s*"#,options:.regularExpression) {
            blocker = Int(value[match].filter(\.isNumber)).map { $0-1 }
            reason = String(value[match.upperBound...])
        }
        if reason.range(of:"原型版本|录制版本的 Demo|版本指纹|入口唯一匹配|历史场景回放接口|支持移动端重演|第一步未记录",options:.regularExpression) != nil {
            return ["status":"session_prerequisite","reason":reason]
        }
        if let blocker, blocker >= chapterStart && blocker < index {
            return ["status":"blocked_upstream","blockedByStep":blocker,"blockedReason":reason]
        }
        return ["status":"step_unreproducible","reason":reason]
    }

    static func publicReason(_ reason: String) -> String {
        guard !reason.isEmpty else { return "" }
        let known = [
            ("输入原文|未记录的输入|私密字段|密码|隐私输入","缺少录制时的输入"),
            ("连点重演结果未核实.*点击间隔为估算值","连点重演结果未核实（点击间隔为估算值）"),
            ("连点重演结果未核实","连点重演结果未核实"),
            ("可操作控件|操作目标|控件","未能确认原操作控件"),
            ("滚动区域|滚动位置|滚动距离","未能核验滚动位置"),
            ("页面元素没有可独立核验","页面元素的操作结果无法核验"),
            ("手势|键盘","缺少可核验的手势轨迹"),
            ("视口|画面尺寸","未能核对录制视口"),
            ("版本指纹|版本或入口不一致","原型版本或入口不一致"),
            ("原型版本|入口唯一匹配","缺少可匹配的原型版本"),
            ("支持移动端重演","需要支持移动端重演的版本"),
            ("画面未能保存|没有取得离屏画面","未取得可保存的重演画面")
        ]
        return known.first { reason == $0.1 || reason.range(of:$0.0,options:.regularExpression) != nil }?.1 ?? "未能核对页面状态或操作结果"
    }

    static func portable(_ steps: [JSONObject], omitFrom: Int? = nil) -> [JSONObject] {
        steps.map { step in
            var shared: JSONObject = ["index": step["index"] as Any, "capture": step["capture"] as Any]
            if let omitFrom, let index = step["index"] as? Int, index >= omitFrom {
                return shared
            }
            if var replay = step["replay"] as? JSONObject {
                for key in ["reason","blockedReason"] where replay[key] != nil { replay[key] = publicReason(string(replay,key)) }
                shared["replay"] = replay
            }
            return shared
        }
    }

    static func markdownNotes(_ saved: JSONObject) -> [String:String] {
        let omitted = saved["shareOmitFrom"] as? Int
        let present = Set(saved["frames"] as? [Int] ?? [])
        var notes: [String:String] = [:]
        for step in list(saved,"frameDiagnostics") {
            guard let index = step["index"] as? Int else { continue }
            if let omitted, index >= omitted, present.contains(index) {
                notes[String(index)] = "分享时已隐藏可能含模拟输入的画面"
                continue
            }
            let status = string(step["capture"] as? JSONObject ?? [:],"status")
            let replay = step["replay"] as? JSONObject ?? [:]
            let rebuilt = string(replay,"status")
            if rebuilt == "reconstructed", replay["estimatedBurstTiming"] as? Bool == true {
                notes[String(index)] = "重演参考图（点击间隔为估算值）"
            }
            guard status != "captured", rebuilt != "reconstructed" else { continue }
            let capture = terse[status] ?? terse["unknown_legacy"]!
            let reason = publicReason(string(replay,"reason"))
            let followup: String
            switch rebuilt {
            case "blocked_upstream": followup = "补图止于第 \((replay["blockedByStep"] as? Int ?? 0)+1) 步（前序重演受阻，未能继续补到本步）"
            case "step_unreproducible": followup = "本步无法还原" + (reason.isEmpty ? "" : "（"+reason+"）")
            case "session_prerequisite": followup = reason.isEmpty ? "补图前置条件未满足" : reason
            default: followup = "尚未补图"
            }
            notes[String(index)] = "本步无现场图（"+capture+"）；"+followup
        }
        return notes
    }
}

extension StudioStore {
    func storedFrameDiagnostics(_ id: String, count: Int) -> [JSONObject] {
        // The raw session is still readable if its optional diagnostics are damaged.
        guard let raw = try? storedJSON(id,FrameDiagnostics.filename,limit:24*mib), raw["version"] as? Int == 1 else { return [] }
        return (try? FrameDiagnostics.checked(list(raw,"steps"),count:count)) ?? []
    }

    public func mergeFrameDiagnostics(_ id: String, updates: [JSONObject]) throws {
        try transaction {
            let count = try storedJSON(id,"summary.json",limit:16*1024)["count"] as? Int ?? 0
            var steps: [Int:JSONObject] = [:]
            for step in storedFrameDiagnostics(id,count:count) { steps[step["index"] as! Int] = step }
            for step in try FrameDiagnostics.checked(updates,count:count) {
                let index = step["index"] as! Int
                steps[index,default:[:]].merge(step) { _, new in new }
            }
            _ = try sessionWrite(id,FrameDiagnostics.filename,jsonData(["version":1,"steps":steps.keys.sorted().compactMap { steps[$0] }]))
        }
    }
}
