import Foundation
import Darwin
import CryptoKit

public typealias JSONObject = [String: Any]

struct StudioFailure: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}
let files = FileManager.default
let mib = 1024 * 1024
func uid() -> String { UUID().uuidString.lowercased() }
func sha(_ data: Data) -> String { SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined() }
func match(_ s: String, _ pattern: String) -> Bool { s.range(of: pattern, options: .regularExpression) != nil }
func validVersion(_ s: String) -> Bool { s.utf8.count == 64 && s.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) } }
func validUUID(_ s: String) -> Bool { s.utf8.count == 36 && s == s.lowercased() && UUID(uuidString: s) != nil }
func checkedID(_ s: String) throws -> String {
    guard validVersion(s) || validUUID(s) else { throw StudioFailure("会话编号无效。") }
    return s
}
func nameLabel(_ s: String) throws -> String {
    let clean = s.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !clean.isEmpty, s.utf16.count <= 250, !hasControl(s) else { throw StudioFailure("请输入 1 至 250 字的名称。") }
    return clean
}
func hasControl(_ s: String) -> Bool { s.unicodeScalars.contains { $0.value < 32 || $0.value == 127 } }
func safeRelative(_ input: String) throws -> String {
    let parts = input.split(separator: "/", omittingEmptySubsequences: false)
    guard !input.isEmpty, input.utf16.count <= 4096, parts.count <= 128, !input.contains("\\"), !input.contains(":"),
          !hasControl(input), parts.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else {
        throw StudioFailure("文件路径无效或越过原型目录。")
    }
    return input.precomposedStringWithCanonicalMapping
}
func jsonData(_ value: Any, pretty: Bool = false) throws -> Data {
    try JSONSerialization.data(withJSONObject: value, options: pretty ? [.prettyPrinted, .withoutEscapingSlashes] : [.withoutEscapingSlashes])
}
func jsonObject(_ data: Data) throws -> JSONObject {
    guard let object = try JSONSerialization.jsonObject(with: data) as? JSONObject else { throw StudioFailure("JSON 对象无效。") }
    return object
}
func jsonInteger(_ value: Any?) -> Int? {
    guard let number = value as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    return number as? Int
}
func jsonArray(_ data: Data) throws -> [JSONObject] {
    guard let array = try JSONSerialization.jsonObject(with: data) as? [JSONObject] else { throw StudioFailure("JSON 列表无效。") }
    return array
}
func info(_ url: URL) throws -> stat {
    var value = stat()
    guard lstat(url.path, &value) == 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    return value
}
func kind(_ s: stat) -> mode_t { s.st_mode & S_IFMT }
func ensureDirectory(_ url: URL) throws {
    if mkdir(url.path, 0o700) != 0 && errno != EEXIST { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    guard kind(try info(url)) == S_IFDIR else { throw StudioFailure("目录无效或含有符号链接。") }
}
// Foundation maps /private/tmp and /private/var back to the convenience
// symlinks. sqlite3_open_v2(NO_FOLLOW) needs the physical POSIX spelling.
func physicalURL(_ url: URL) throws -> URL {
    guard let resolved = realpath(url.path,nil) else { throw POSIXError(POSIXErrorCode(rawValue:errno) ?? .EIO) }
    defer { free(resolved) }
    return URL(fileURLWithFileSystemRepresentation:resolved,isDirectory:true,relativeTo:nil)
}
func child(_ base: URL, _ path: String) -> URL { base.appendingPathComponent(path) }
func isMissing(_ error: Error) -> Bool {
    let e = error as NSError
    return (e.domain == NSPOSIXErrorDomain && [Int(ENOENT), Int(ENOTDIR)].contains(e.code)) ||
        (e.domain == NSCocoaErrorDomain && [NSFileNoSuchFileError, NSFileReadNoSuchFileError].contains(e.code))
}
// Open every component relative to a verified directory descriptor. A rename or
// symlink swap after enumeration cannot redirect reads outside the chosen tree.
func openChecked(_ base: URL, _ path: String, directory: Bool = false) throws -> Int32 {
    let parts = try safeRelative(path).split(separator: "/")
    var fd = Darwin.open(base.path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    for (index, part) in parts.enumerated() {
        let flags = O_RDONLY | O_NONBLOCK | O_CLOEXEC | O_NOFOLLOW | (index < parts.count - 1 || directory ? O_DIRECTORY : 0)
        let next = openat(fd, String(part), flags)
        let code = errno
        close(fd)
        guard next >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO) }
        fd = next
    }
    return fd
}
package func checkedRead(_ base: URL, _ path: String, limit: Int) throws -> Data {
    let fd = try openChecked(base, path)
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    defer { try? handle.close() }
    var st = stat()
    guard fstat(fd, &st) == 0, kind(st) == S_IFREG, st.st_size >= 0, st.st_size <= limit else {
        throw StudioFailure("文件类型或大小超限。")
    }
    var data = Data()
    let expected = Int(st.st_size)
    data.reserveCapacity(expected)
    while data.count < expected {
        guard let chunk = try handle.read(upToCount: min(2*mib, expected-data.count)), !chunk.isEmpty else { throw StudioFailure("文件在读取时发生变化。") }
        data.append(chunk)
    }
    return data
}
func readOptional(_ base: URL, _ path: String, limit: Int) throws -> Data? {
    do { return try checkedRead(base,path,limit:limit) } catch { if isMissing(error) { return nil }; throw error }
}
func atomic(_ data: Data, at url: URL, exclusive: Bool = false) throws -> Bool {
    let stage = child(url.deletingLastPathComponent(), "." + uid() + ".tmp")
    let fd = Darwin.open(stage.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
    guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
    defer { unlink(stage.path) }
    let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
    try handle.write(contentsOf: data)
    try handle.close()
    if exclusive {
        if link(stage.path, url.path) == 0 { return true }
        if errno == EEXIST { return false }
    } else if Darwin.rename(stage.path, url.path) == 0 { return true }
    throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
}
func string(_ o: JSONObject, _ key: String) -> String { o[key] as? String ?? "" }
func list(_ o: JSONObject, _ key: String) -> [JSONObject] { o[key] as? [JSONObject] ?? [] }
func orderedUnique(_ xs: [String]) -> [String] {
    var seen = Set<String>()
    return xs.filter { seen.insert($0).inserted }
}
package func isoNow() -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime,.withFractionalSeconds]
    return formatter.string(from: Date())
}
