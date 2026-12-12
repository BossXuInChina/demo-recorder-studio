import Foundation
import CoreFoundation

public enum DesktopTrace {
    static let filename = "desktop-trace.json"
    static let limit = 32*mib
    private static let attributes = ["data-track-id","data-recorder-label","data-testid","id","name","aria-label","placeholder"]
    private static let token = #"^[a-zA-Z][a-zA-Z0-9-]{0,47}$"#
    private static let path = #"^[a-zA-Z][a-zA-Z0-9-]{0,47}:[1-9][0-9]{0,5}(?:/[a-zA-Z][a-zA-Z0-9-]{0,47}:[1-9][0-9]{0,5}){0,63}$"#
    private static let signal = #"^[\p{L}\p{N}_][\p{L}\p{N}_.: -]{0,79}$"#

    private static func matches(_ value: String, _ expression: String) -> Bool {
        value.range(of:expression,options:.regularExpression) != nil
    }
    private static func number(_ value: Any?) -> Double? {
        guard let value = value as? NSNumber, CFGetTypeID(value) != CFBooleanGetTypeID(), value.doubleValue.isFinite else { return nil }
        return value.doubleValue
    }
    private static func vector(_ input: Any?, _ count: Int) -> [Double]? {
        guard let values = input as? [Any], values.count == count else { return nil }
        let result = values.compactMap(number)
        return result.count == count && result.allSatisfy { abs($0) <= 1e7 } ? result : nil
    }
    private static func shape(_ input: JSONObject) -> JSONObject? {
        let tag = string(input,"tag"), role = string(input,"role"), type = string(input,"type")
        guard matches(tag,token), role.isEmpty || matches(role,token), type.isEmpty || matches(type,token),
              let structure = input["path"] as? String, structure.isEmpty || matches(structure,path) else { return nil }
        let attrs = input["attrs"] as? JSONObject ?? [:]
        let safe = attributes.reduce(into: [String:String]()) { result,key in
            let value = string(attrs,key)
            if matches(value,signal), matches(value,#"^fp-[a-f0-9]{8}$"#) || !matches(value,#"\d{7,}"#) { result[key] = value }
        }
        return ["tag":tag,"role":role,"type":type,"attrs":safe,"path":structure]
    }
    private static func anchor(_ input: JSONObject) -> JSONObject? {
        guard var target = shape(input), let rect = vector(input["rect"],4) else { return nil }
        target["rect"] = rect
        if input["disabled"] as? Bool == true { target["disabled"] = true }
        let text = string(input,"text")
        if matches(text,signal) { target["text"] = text }
        if let scope = input["scope"] {
            guard let scope = scope as? JSONObject, let shape = shape(scope) else { return nil }
            target["scope"] = shape
        }
        if let x = number(input["rx"]), let y = number(input["ry"]), (0...1).contains(x), (0...1).contains(y) {
            target["rx"] = x; target["ry"] = y
        }
        return target
    }
    private static func scroller(_ input: JSONObject) -> JSONObject? {
        let tag = string(input,"tag"), structure = string(input,"path"), axis = string(input,"axis")
        guard matches(tag,token), matches(structure,path), ["x","y","both"].contains(axis),
              let chain = input["chain"] as? [String], chain.count <= 8, chain.allSatisfy({ matches($0,path) }),
              let rect = vector(input["rect"],4), let to = vector(input["to"],2), let from = vector(input["from"],2),
              let ratio = vector(input["ratio"],2), ratio.allSatisfy({ $0 >= 0 }) else { return nil }
        var target: JSONObject = ["tag":tag,"path":structure,"axis":axis,"chain":chain,"rect":rect,"to":to,"from":from,"ratio":ratio]
        if let scope = input["scope"] {
            guard let scope = scope as? JSONObject, let shape = shape(scope) else { return nil }
            target["scope"] = shape
        }
        return target
    }

    public static func step(_ index: Int, event: JSONObject, version: String, raw: JSONObject) -> JSONObject? {
        let type = string(event,"type"), demo = string(event,"demoKey")
        guard (0..<30000).contains(index), ["activate","input","scroll","keydown"].contains(type),
              let at = number(event["at"]), at.rounded() == at, abs(at) <= 9_007_199_254_740_991,
              matches(version,#"^[a-f0-9]{64}$"#), matches(demo,#"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$"#) else { return nil }
        var output: JSONObject = ["index":index,"at":at,"demoKey":demo,"type":type,"versionId":version]
        if let raw = raw["anchor"] as? JSONObject { output["anchor"] = anchor(raw) }
        if type == "scroll", string(event,"target") == "滚动区域", let raw = raw["scrollAnchor"] as? JSONObject {
            output["scrollAnchor"] = scroller(raw)
        }
        if type == "activate", let count = number(event["repeatCount"]), (2...99).contains(count), count.rounded() == count,
           let gaps = vector(raw["burstGapsMs"],Int(count)-1),
           gaps.allSatisfy({ (0...450).contains($0) && $0.rounded() == $0 }),
           gaps.reduce(0,+) == number(event["burstMs"]) {
            output["burstGapsMs"] = gaps.map(Int.init)
            if let values = raw["burstDoubleClicks"] as? [Any], !values.isEmpty, values.count < Int(count),
               let indices = vector(values,values.count),
               indices.allSatisfy({ $0.rounded() == $0 && $0 >= 2 && $0 <= count }),
               zip(indices,indices.dropFirst()).allSatisfy({ $0 < $1 }) {
                output["burstDoubleClicks"] = indices.map(Int.init)
            }
        }
        return output["anchor"] != nil || output["scrollAnchor"] != nil || output["burstGapsMs"] != nil ? output : nil
    }

    static func checked(_ steps: [JSONObject], events: [JSONObject]) throws -> [JSONObject] {
        var last = -1, bytes = 120, safe: [JSONObject] = []
        for raw in steps {
            guard let index = raw["index"] as? Int, index > last, events.indices.contains(index) else { continue }
            let event = events[index]
            guard string(event,"type") == string(raw,"type"), string(event,"demoKey") == string(raw,"demoKey"),
                  number(event["at"]) == number(raw["at"]),
                  let item = step(index,event:event,version:string(raw,"versionId"),raw:raw) else { continue }
            bytes += try jsonData(item).count + 1
            if bytes > limit { break }
            safe.append(item)
            last = index
        }
        return safe
    }
}

extension StudioStore {
    public func desktopReplayTrace(_ id: String, report: JSONObject) -> [JSONObject] {
        guard let trace = try? storedJSON(id,DesktopTrace.filename,limit:DesktopTrace.limit),
              trace["version"] as? Int == 1, string(trace,"sessionId") == id,
              let raw = trace["steps"] as? [JSONObject],
              let checked = try? DesktopTrace.checked(raw,events:list(report,"events")), raw.count == checked.count else { return [] }
        return checked
    }
}
