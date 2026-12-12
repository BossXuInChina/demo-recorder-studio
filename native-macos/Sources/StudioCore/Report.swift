import Foundation
import JavaScriptCore

public enum StudioReport {
    private static let lock = NSLock()
    private static let context: JSContext = {
        let context = JSContext()!
        context.evaluateScript(reportCompatibilitySource)
        return context
    }()

    static func transform(_ op: String, _ input: Any) throws -> Data {
        let source = String(decoding: try jsonData(input), as: UTF8.self)
        lock.lock()
        defer { lock.unlock() }
        context.exception = nil
        let value = context.objectForKeyedSubscript("studioTransform")?.call(withArguments: [op,source])
        if let e = context.exception { throw StudioFailure(e.toString() ?? "兼容数据转换失败。") }
        guard let s = value?.toString() else { throw StudioFailure("兼容数据转换失败。") }
        return Data(s.utf8)
    }
    public static func normalize(_ report: JSONObject) throws -> JSONObject {
        try jsonObject(transform("normalized", report))
    }
    public static func markdown(_ report: JSONObject) throws -> String {
        String(decoding: try transform("markdown",report), as: UTF8.self)
    }
    public static func export(_ report: JSONObject, format: String, media: JSONObject? = nil, archive: Bool = false) throws -> Data {
        guard ["json","md"].contains(format) else { throw StudioFailure("报告格式无效。") }
        if format == "md", let media {
            return try transform("markdownFrames",["report":report,"notes":FrameDiagnostics.markdownNotes(media),"archive":archive])
        }
        return try transform(format == "json" ? "json" : "markdown",report)
    }
    public static func eventsWithHints(_ saved: JSONObject) throws -> [JSONObject] {
        try jsonArray(transform("hints", saved))
    }
}
