import Foundation
import Darwin
import CryptoKit

struct HTTPError: Error {
    let status: Int
    let message: String
    init(_ status: Int, _ message: String) {
        self.status = status
        self.message = message
    }
}

final class SSEConnection: @unchecked Sendable {
    private let fd: Int32
    private let lock = NSLock()
    private var closed = false
    private var readSource: DispatchSourceRead?
    private let onClosed: () -> Void

    init(fd: Int32, queue: DispatchQueue, onClosed: @escaping () -> Void) {
        self.fd = fd
        self.onClosed = onClosed
        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        self.readSource = source
        source.setEventHandler { [weak self] in
            guard let self else { return }
            var byte: UInt8 = 0
            let n = Darwin.recv(fd, &byte, 1, MSG_DONTWAIT)
            if n <= 0 {
                if n == 0 || (errno != EAGAIN && errno != EWOULDBLOCK) {
                    self.close()
                }
            }
        }
        source.setCancelHandler {
            Darwin.shutdown(fd, SHUT_RDWR)
            Darwin.close(fd)
        }
        source.resume()
    }

    @discardableResult
    func write(_ text: String) -> Bool {
        let bytes = Array(text.utf8)
        lock.lock()
        guard !closed else { lock.unlock(); return false }
        let ok = writeAll(fd: fd, bytes: bytes)
        lock.unlock()
        if !ok { close() }
        return ok
    }

    func close() {
        lock.lock()
        guard !closed else { lock.unlock(); return }
        closed = true
        let source = readSource
        readSource = nil
        lock.unlock()
        source?.cancel()
        onClosed()
    }
}

private func writeAll(fd: Int32, bytes: [UInt8]) -> Bool {
    bytes.withUnsafeBytes { raw in
        guard let base = raw.baseAddress else { return true }
        var sent = 0
        while sent < bytes.count {
            let n = Darwin.send(fd, base.advanced(by: sent), bytes.count - sent, 0)
            if n <= 0 {
                if errno == EINTR { continue }
                return false
            }
            sent += n
        }
        return true
    }
}

private func writeAll(fd: Int32, data: Data) -> Bool {
    data.withUnsafeBytes { raw in
        guard let base = raw.baseAddress else { return true }
        var sent = 0
        while sent < data.count {
            let n = Darwin.send(fd, base.advanced(by: sent), data.count - sent, 0)
            if n <= 0 {
                if errno == EINTR { continue }
                return false
            }
            sent += n
        }
        return true
    }
}

final class HTTPRequest {
    let method: String
    let rawTarget: String
    let path: String
    let queryString: String
    let headers: [String: String]
    let localAddress: String
    let localPort: Int
    private let fd: Int32
    private var buffered: Data
    private var bodyConsumed = false

    init(method: String, rawTarget: String, headers: [String: String], localAddress: String, localPort: Int, fd: Int32, leftover: Data) {
        self.method = method
        self.rawTarget = rawTarget
        if let q = rawTarget.firstIndex(of: "?") {
            self.path = String(rawTarget[..<q])
            self.queryString = String(rawTarget[rawTarget.index(after: q)...])
        } else {
            self.path = rawTarget
            self.queryString = ""
        }
        self.headers = headers
        self.localAddress = localAddress
        self.localPort = localPort
        self.fd = fd
        self.buffered = leftover
    }

    func queryParam(_ name: String) -> String? {
        guard !queryString.isEmpty else { return nil }
        for pair in queryString.split(separator: "&", omittingEmptySubsequences: true) {
            let kv = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            let k = String(kv[0]).replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? String(kv[0])
            if k == name {
                let rawV = kv.count > 1 ? String(kv[1]) : ""
                return rawV.replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? rawV
            }
        }
        return nil
    }

    func cookie(_ name: String) -> String {
        guard let header = headers["cookie"] else { return "" }
        let prefix = name + "="
        for part in header.split(separator: ";") {
            let trimmed = part.trimmingCharacters(in: .whitespaces)
            if trimmed.hasPrefix(prefix) { return String(trimmed.dropFirst(prefix.count)) }
        }
        return ""
    }

    private func sendContinueIfNeeded() {
        if headers["expect"]?.lowercased().contains("100-continue") == true {
            _ = writeAll(fd: fd, data: Data("HTTP/1.1 100 Continue\r\n\r\n".utf8))
        }
    }

    private func readMore(max: Int = 65536) throws -> Data {
        var buf = [UInt8](repeating: 0, count: max)
        while true {
            let n = Darwin.recv(fd, &buf, max, 0)
            if n < 0 {
                if errno == EINTR { continue }
                throw HTTPError(408, "请求读取超时或连接中断。")
            }
            return Data(buf.prefix(n))
        }
    }

    private func readExact(_ count: Int) throws -> Data {
        var out = Data()
        out.reserveCapacity(min(count, 256 * 1024))
        while out.count < count {
            if !buffered.isEmpty {
                let take = min(count - out.count, buffered.count)
                out.append(buffered.prefix(take))
                buffered.removeFirst(take)
                continue
            }
            let chunk = try readMore(max: min(65536, count - out.count))
            if chunk.isEmpty { throw HTTPError(400, "请求体不完整。") }
            out.append(chunk)
        }
        return out
    }

    private func readLine(maxBytes: Int = 8192) throws -> String {
        let crlf = Data([13, 10])
        while true {
            if let range = buffered.range(of: crlf) {
                let line = buffered.subdata(in: 0..<range.lowerBound)
                buffered.removeSubrange(0..<range.upperBound)
                return String(decoding: line, as: UTF8.self)
            }
            if buffered.count > maxBytes { throw HTTPError(400, "请求分块头过长。") }
            let chunk = try readMore()
            if chunk.isEmpty { throw HTTPError(400, "请求分块不完整。") }
            buffered.append(chunk)
        }
    }

    func streamBody(limit: Int, overLimitMessage: String, sink: (Data) throws -> Void) throws -> Int {
        guard !bodyConsumed else { return 0 }
        bodyConsumed = true
        var tv = timeval(tv_sec: 120, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        sendContinueIfNeeded()

        let isChunked = headers["transfer-encoding"]?.lowercased().contains("chunked") == true
        var total = 0
        if isChunked {
            while true {
                let sizeLine = try readLine()
                let hexPart = sizeLine.split(separator: ";", maxSplits: 1).first.map(String.init)?.trimmingCharacters(in: .whitespaces) ?? ""
                guard let chunkSize = Int(hexPart, radix: 16), chunkSize >= 0 else { throw HTTPError(400, "请求分块长度无效。") }
                if chunkSize == 0 {
                    // Consume trailing CRLF or trailers until empty line
                    while !(try readLine()).isEmpty {}
                    break
                }
                var remaining = chunkSize
                while remaining > 0 {
                    let pieceSize = min(remaining, 65536)
                    let data = try readExact(pieceSize)
                    total += data.count
                    if total > limit { throw HTTPError(413, overLimitMessage) }
                    try sink(data)
                    remaining -= data.count
                }
                let trail = try readExact(2)
                guard trail == Data([13, 10]) else { throw HTTPError(400, "请求分块结尾无效。") }
            }
            return total
        }

        let contentLength: Int
        if let raw = headers["content-length"] {
            guard let parsed = Int(raw.trimmingCharacters(in: .whitespaces)), parsed >= 0 else {
                throw HTTPError(400, "Content-Length 无效。")
            }
            if parsed > limit { throw HTTPError(413, overLimitMessage) }
            contentLength = parsed
        } else {
            contentLength = 0
        }
        var remaining = contentLength
        while remaining > 0 {
            let chunk: Data
            if !buffered.isEmpty {
                let take = min(remaining, buffered.count)
                chunk = buffered.prefix(take)
                buffered.removeFirst(take)
            } else {
                chunk = try readMore(max: min(65536, remaining))
                if chunk.isEmpty { throw HTTPError(400, "请求体不完整。") }
            }
            total += chunk.count
            if total > limit { throw HTTPError(413, overLimitMessage) }
            try sink(chunk)
            remaining -= chunk.count
        }
        return total
    }

    func readBody(limit: Int, overLimitMessage: String = "步骤批次过大。") throws -> Data {
        var result = Data()
        _ = try streamBody(limit: limit, overLimitMessage: overLimitMessage) { chunk in
            result.append(chunk)
        }
        return result
    }

    func readJSON(limit: Int = 40 * 1024 * 1024) throws -> JSONObject {
        let ct = headers["content-type"] ?? ""
        guard match(ct, #"(?i)^application/json\b"#) else { throw HTTPError(415, "请求格式无效。") }
        let data = try readBody(limit: limit)
        do {
            return try jsonObject(data)
        } catch {
            throw HTTPError(400, "JSON 格式无效。")
        }
    }

    func streamToFile(_ file: URL, limit: Int, overLimitMessage: String = "文件超出大小限制。") throws -> (size: Int, sha256: String) {
        let outFD = Darwin.open(file.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
        guard outFD >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        let handle = FileHandle(fileDescriptor: outFD, closeOnDealloc: true)
        defer { try? handle.close() }
        var hasher = SHA256()
        let size = try streamBody(limit: limit, overLimitMessage: overLimitMessage) { chunk in
            hasher.update(data: chunk)
            try handle.write(contentsOf: chunk)
        }
        try handle.close()
        let digest = hasher.finalize().map { String(format: "%02x", $0) }.joined()
        return (size, digest)
    }
}

final class HTTPResponse {
    private let fd: Int32
    private let method: String
    private(set) var headersSent = false
    private(set) var upgradedToSSE = false
    private var extraHeaders: [(String, String)] = []

    init(fd: Int32, method: String) {
        self.fd = fd
        self.method = method
    }

    func setHeader(_ name: String, _ value: String) {
        extraHeaders.removeAll { $0.0.caseInsensitiveCompare(name) == .orderedSame }
        extraHeaders.append((name, value))
    }

    func addHeader(_ name: String, _ value: String) {
        extraHeaders.append((name, value))
    }

    private static func statusText(_ code: Int) -> String {
        switch code {
        case 200: return "OK"
        case 206: return "Partial Content"
        case 303: return "See Other"
        case 400: return "Bad Request"
        case 401: return "Unauthorized"
        case 403: return "Forbidden"
        case 404: return "Not Found"
        case 405: return "Method Not Allowed"
        case 408: return "Request Timeout"
        case 409: return "Conflict"
        case 413: return "Payload Too Large"
        case 415: return "Unsupported Media Type"
        case 416: return "Range Not Satisfiable"
        case 422: return "Unprocessable Entity"
        case 429: return "Too Many Requests"
        default: return "Error"
        }
    }

    private func buildHeaderBlock(status: Int, headers: [(String, String)]) -> Data {
        var text = "HTTP/1.1 \(status) \(Self.statusText(status))\r\n"
        for (k, v) in headers {
            text += "\(k): \(v)\r\n"
        }
        text += "\r\n"
        return Data(text.utf8)
    }

    func send(status: Int = 200, contentType: String? = nil, body: Data = Data(), headOnly: Bool = false) {
        guard !headersSent else { return }
        headersSent = true
        var headers = extraHeaders
        if let contentType {
            headers.removeAll { $0.0.caseInsensitiveCompare("Content-Type") == .orderedSame }
            headers.append(("Content-Type", contentType))
        }
        headers.removeAll { $0.0.caseInsensitiveCompare("Content-Length") == .orderedSame }
        headers.append(("Content-Length", String(body.count)))
        headers.append(("Connection", "close"))
        _ = writeAll(fd: fd, data: buildHeaderBlock(status: status, headers: headers))
        if !headOnly && method != "HEAD" && !body.isEmpty {
            _ = writeAll(fd: fd, data: body)
        }
    }

    func sendJSON(_ value: Any, status: Int = 200) {
        let data = (try? jsonData(value)) ?? Data("{}".utf8)
        send(status: status, contentType: "application/json; charset=utf-8", body: data)
    }

    func sendFile(status: Int = 200, contentType: String, url: URL, start: Int, length: Int) {
        guard !headersSent else { return }
        headersSent = true
        var headers = extraHeaders
        headers.removeAll { $0.0.caseInsensitiveCompare("Content-Type") == .orderedSame }
        headers.append(("Content-Type", contentType))
        headers.removeAll { $0.0.caseInsensitiveCompare("Content-Length") == .orderedSame }
        headers.append(("Content-Length", String(length)))
        headers.append(("Connection", "close"))
        _ = writeAll(fd: fd, data: buildHeaderBlock(status: status, headers: headers))
        guard method != "HEAD", length > 0 else { return }
        let fileFD = Darwin.open(url.path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC)
        guard fileFD >= 0 else { return }
        defer { Darwin.close(fileFD) }
        if start > 0 { _ = Darwin.lseek(fileFD, off_t(start), SEEK_SET) }
        var remaining = length
        var buf = [UInt8](repeating: 0, count: 65536)
        while remaining > 0 {
            let n = Darwin.read(fileFD, &buf, min(buf.count, remaining))
            if n <= 0 { break }
            if !writeAll(fd: fd, bytes: Array(buf.prefix(n))) { break }
            remaining -= n
        }
    }

    func startSSE(queue: DispatchQueue, onClosed: @escaping () -> Void) -> SSEConnection? {
        guard !headersSent else { return nil }
        headersSent = true
        upgradedToSSE = true
        var headers = extraHeaders
        headers.removeAll { $0.0.caseInsensitiveCompare("Content-Type") == .orderedSame }
        headers.append(("Content-Type", "text/event-stream"))
        headers.append(("Connection", "keep-alive"))
        guard writeAll(fd: fd, data: buildHeaderBlock(status: 200, headers: headers)) else {
            return nil
        }
        return SSEConnection(fd: fd, queue: queue, onClosed: onClosed)
    }
}

final class LanHTTPServer: @unchecked Sendable {
    typealias Handler = (HTTPRequest, HTTPResponse) throws -> Void

    private let bindAddress: String
    private let handler: Handler
    private let acceptQueue: DispatchQueue
    private let workerQueue: DispatchQueue
    private let lock = NSLock()
    private var listenFD: Int32 = -1
    private var acceptSource: DispatchSourceRead?
    private var activeFDs = Set<Int32>()
    private(set) var port: Int = 0

    init(label: String, bind: String = "0.0.0.0", handler: @escaping Handler) {
        self.bindAddress = bind
        self.handler = handler
        self.acceptQueue = DispatchQueue(label: "studio.http.accept." + label, qos: .userInitiated)
        self.workerQueue = DispatchQueue(label: "studio.http.worker." + label, qos: .userInitiated, attributes: .concurrent)
    }

    var isRunning: Bool {
        lock.lock()
        defer { lock.unlock() }
        return listenFD >= 0 && port > 0
    }

    func start(preferredPort: Int) throws {
        do {
            try startOnce(port: preferredPort)
        } catch let error as POSIXError where preferredPort != 0 && [POSIXErrorCode.EADDRINUSE, .EACCES].contains(error.code) {
            try startOnce(port: 0)
        }
    }

    private func startOnce(port requested: Int) throws {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO) }
        var one: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
        _ = fcntl(fd, F_SETFD, FD_CLOEXEC)

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = UInt16(requested).bigEndian
        guard inet_pton(AF_INET, bindAddress, &addr.sin_addr) == 1 else {
            Darwin.close(fd)
            throw StudioFailure("监听地址无效。")
        }
        let bindResult = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindResult == 0 else {
            let code = errno
            Darwin.close(fd)
            throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
        }
        guard Darwin.listen(fd, 128) == 0 else {
            let code = errno
            Darwin.close(fd)
            throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
        }

        var actual = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let got = withUnsafeMutablePointer(to: &actual) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.getsockname(fd, $0, &len)
            }
        }
        guard got == 0 else {
            let code = errno
            Darwin.close(fd)
            throw POSIXError(POSIXErrorCode(rawValue: code) ?? .EIO)
        }
        let boundPort = Int(UInt16(bigEndian: actual.sin_port))
        _ = fcntl(fd, F_SETFL, O_NONBLOCK)

        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: acceptQueue)
        source.setEventHandler { [weak self] in self?.acceptPending() }
        source.setCancelHandler { Darwin.close(fd) }

        lock.lock()
        self.listenFD = fd
        self.port = boundPort
        self.acceptSource = source
        lock.unlock()
        source.resume()
    }

    func stop() {
        lock.lock()
        let source = acceptSource
        acceptSource = nil
        listenFD = -1
        port = 0
        let clients = activeFDs
        activeFDs.removeAll()
        lock.unlock()
        source?.cancel()
        for fd in clients {
            Darwin.shutdown(fd, SHUT_RDWR)
        }
    }

    private func acceptPending() {
        while true {
            lock.lock()
            let lfd = listenFD
            lock.unlock()
            guard lfd >= 0 else { return }
            var peer = sockaddr_in()
            var len = socklen_t(MemoryLayout<sockaddr_in>.size)
            let clientFD = withUnsafeMutablePointer(to: &peer) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.accept(lfd, $0, &len)
                }
            }
            if clientFD < 0 {
                if errno == EAGAIN || errno == EWOULDBLOCK { return }
                if errno == EINTR { continue }
                return
            }
            var one: Int32 = 1
            setsockopt(clientFD, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
            _ = fcntl(clientFD, F_SETFD, FD_CLOEXEC)
            // Make client socket blocking with 15s header timeout.
            let flags = fcntl(clientFD, F_GETFL)
            if flags >= 0 { _ = fcntl(clientFD, F_SETFL, flags & ~O_NONBLOCK) }
            var tv = timeval(tv_sec: 15, tv_usec: 0)
            setsockopt(clientFD, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

            lock.lock()
            activeFDs.insert(clientFD)
            lock.unlock()
            workerQueue.async { [weak self] in self?.serve(clientFD: clientFD) }
        }
    }

    private func localEndpoint(of fd: Int32) -> (String, Int) {
        var addr = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let ok = withUnsafeMutablePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.getsockname(fd, $0, &len)
            }
        }
        guard ok == 0 else { return ("", 0) }
        var buf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
        var sin = addr.sin_addr
        inet_ntop(AF_INET, &sin, &buf, socklen_t(buf.count))
        return (String(cString: buf), Int(UInt16(bigEndian: addr.sin_port)))
    }

    private func serve(clientFD fd: Int32) {
        var upgraded = false
        defer {
            lock.lock()
            activeFDs.remove(fd)
            lock.unlock()
            if !upgraded {
                Darwin.shutdown(fd, SHUT_RDWR)
                Darwin.close(fd)
            }
        }

        // Read HTTP headers up to 64 KiB
        var buffer = Data()
        let delimiter = Data([13, 10, 13, 10])
        var headerEnd: Range<Data.Index>?
        var chunk = [UInt8](repeating: 0, count: 8192)
        while headerEnd == nil {
            let n = Darwin.recv(fd, &chunk, chunk.count, 0)
            if n <= 0 {
                if n < 0 && errno == EINTR { continue }
                return
            }
            buffer.append(contentsOf: chunk.prefix(n))
            headerEnd = buffer.range(of: delimiter)
            if buffer.count > 65536 && headerEnd == nil {
                HTTPResponse(fd: fd, method: "GET").sendJSON(["error": "请求头过大。"], status: 431)
                return
            }
        }
        guard let range = headerEnd else { return }
        let headerText = String(decoding: buffer.subdata(in: 0..<range.lowerBound), as: UTF8.self)
        let leftover = buffer.subdata(in: range.upperBound..<buffer.endIndex)
        let lines = headerText.components(separatedBy: "\r\n")
        guard let first = lines.first else { return }
        let parts = first.split(separator: " ", omittingEmptySubsequences: false)
        guard parts.count == 3, parts[2].hasPrefix("HTTP/1.") else {
            HTTPResponse(fd: fd, method: "GET").sendJSON(["error": "HTTP 请求行无效。"], status: 400)
            return
        }
        let method = String(parts[0])
        let target = String(parts[1])
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { continue }
            let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let val = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            if key == "cookie", let prior = headers[key] {
                headers[key] = prior + "; " + val
            } else {
                headers[key] = val
            }
        }

        let (localAddr, localPort) = localEndpoint(of: fd)
        let request = HTTPRequest(method: method, rawTarget: target, headers: headers,
                                  localAddress: localAddr, localPort: localPort, fd: fd, leftover: leftover)
        let response = HTTPResponse(fd: fd, method: method)
        do {
            try handler(request, response)
        } catch let err as HTTPError {
            if !response.headersSent { response.sendJSON(["error": err.message], status: err.status) }
        } catch {
            if !response.headersSent { response.sendJSON(["error": error.localizedDescription], status: 400) }
        }
        upgraded = response.upgradedToSSE
    }
}
