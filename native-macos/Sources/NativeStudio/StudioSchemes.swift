import Foundation
import UniformTypeIdentifiers
import WebKit
import StudioCore

struct AppFailure: LocalizedError {
    var errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

struct SchemeResource {
    let data: Data
    let type: String
    var policy: String? = nil
}

@MainActor
private final class LocalScheme: NSObject, WKURLSchemeHandler {
    typealias Read = (URL) throws -> SchemeResource
    let read: Read
    let workers: OperationQueue
    private var requests: [ObjectIdentifier: (work: BlockOperation, task: WKURLSchemeTask)] = [:]

    init(workers: OperationQueue, read: @escaping Read) {
        self.workers = workers
        self.read = read
    }

    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        let id = ObjectIdentifier(task), request = task.request
        guard let url = request.url, ["GET","HEAD"].contains(request.httpMethod ?? "GET") else {
            task.didFailWithError(URLError(.unsupportedURL)); return
        }
        let read = self.read
        let work = BlockOperation()
        work.addExecutionBlock { [weak self] in
            let result = Result { try read(url) }
            DispatchQueue.main.async {
                guard let self, let task = self.requests[id]?.task else { return }
                switch result {
                case .failure:
                    self.requests[id] = nil
                    task.didFailWithError(URLError(.fileDoesNotExist))
                case .success(let item):
                    var data = item.data
                    var status = 200
                    var headers = ["Content-Type":item.type, "X-Content-Type-Options":"nosniff",
                        "Access-Control-Allow-Origin":"*", "Accept-Ranges":"bytes",
                        "Cache-Control":(url.scheme == "studioapp" && url.path != "/index.html") || (url.scheme == "studioframe" && url.query?.contains("v=") == true)
                            ? "private, max-age=3600" : "no-store"]
                    if let policy = item.policy { headers["Content-Security-Policy"] = policy }
                    if let range = request.value(forHTTPHeaderField:"Range"), range.hasPrefix("bytes=") {
                        let parts = range.dropFirst(6).split(separator:"-", maxSplits:1, omittingEmptySubsequences:false)
                        let size = data.count
                        let start = parts.first.flatMap { Int($0) } ?? -1
                        let end = parts.count == 2 && !parts[1].isEmpty ? min(Int(parts[1]) ?? -1, size-1) : size-1
                        if parts.count == 2, start >= 0, start <= end, start < size {
                            data = data.subdata(in:start..<(end+1)); status = 206
                            headers["Content-Range"] = "bytes \(start)-\(end)/\(size)"
                        } else {
                            data = Data(); status = 416; headers["Content-Range"] = "bytes */\(size)"
                        }
                    }
                    headers["Content-Length"] = String(data.count)
                    guard let response = HTTPURLResponse(url:url, statusCode:status, httpVersion:"HTTP/1.1", headerFields:headers) else {
                        self.requests[id] = nil; task.didFailWithError(URLError(.badServerResponse)); return
                    }
                    task.didReceive(response)
                    if self.requests[id] != nil && request.httpMethod != "HEAD" { task.didReceive(data) }
                    if self.requests.removeValue(forKey:id) != nil { task.didFinish() }
                }
            }
        }
        requests[id] = (work,task)
        workers.addOperation(work)
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {
        requests.removeValue(forKey:ObjectIdentifier(task))?.work.cancel()
    }
}

@MainActor
final class StudioSchemes {
    static let host = URL(string:"studioapp://app/index.html")!
    let native: URL
    private let ui: URL
    let store: StudioStore
    let frames: FramePipeline
    private let workers = OperationQueue()

    init(store: StudioStore, resources: URL) {
        self.store = store
        self.ui = resources.appendingPathComponent("ui", isDirectory:true)
        self.native = resources.appendingPathComponent("Native", isDirectory:true)
        self.frames = FramePipeline(root:store.root)
        workers.name = "studio.local-resources"; workers.maxConcurrentOperationCount = 4
        workers.qualityOfService = .userInitiated
    }

    private func baseConfiguration() -> WKWebViewConfiguration {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        config.preferences.inactiveSchedulingPolicy = .none
        return config
    }

    func hostExportConfiguration() -> WKWebViewConfiguration {
        let config = baseConfiguration()
        let root = store.root
        let ui = self.ui, frames = self.frames, store = self.store
        let policy = "default-src 'none'; style-src studioapp:; script-src studioapp:; font-src studioapp:; img-src studioapp: studioframe: data:; base-uri 'none'; connect-src 'none'; form-action 'none'; object-src 'none'; frame-src 'none'"
        config.setURLSchemeHandler(LocalScheme(workers:workers) { url in
            guard url.host == "app", let path = Self.relative(url) else { throw URLError(.badURL) }
            var data = try checkedRead(ui,path,limit:8*1024*1024)
            if url.pathExtension == "html" {
                // The shipped Chromium CSP only permits data: images. Both policies here
                // still prohibit requests to the network, including CSS, fonts and scripts.
                let original = "default-src 'none'; style-src 'self'; font-src 'self'; script-src 'self'; img-src 'self' data:"
                guard var html = String(data:data, encoding:.utf8), html.contains(original) else { throw URLError(.cannotParseResponse) }
                if path == "index.html" {
                    // Include validated preferences in the opening tag, before WebKit's first paint.
                    let saved = StudioAppearance.load(from: root)
                    let liquidGlass: Bool
                    if #available(macOS 26.0, *) { liquidGlass = true } else { liquidGlass = false }
                    let width = (try? store.panoramicWidth()) ?? 1920
                    let attributes = "data-theme=\"\(saved.theme.rawValue)\" data-glass-intensity=\"\(saved.intensity.rawValue)\" data-liquid-glass=\"\(liquidGlass)\" data-panoramic-width=\"\(width)\""
                    html = html.replacingOccurrences(of: "<html ", with: "<html "+attributes+" ")
                }
                data = Data(html.replacingOccurrences(of:original, with:policy).utf8)
            }
            return SchemeResource(data:data, type:Self.mime(path), policy:policy)
        }, forURLScheme:"studioapp")
        config.setURLSchemeHandler(LocalScheme(workers:workers) { url in
            guard let path = Self.relative(url) else { throw URLError(.badURL) }
            let fields = path.split(separator:"/")
            guard ["thumb","frame"].contains(url.host ?? ""), fields.count == 2, let index = Int(fields[1]),
                  String(index) == String(fields[1]) else { throw URLError(.badURL) }
            let requested = URLComponents(url:url,resolvingAgainstBaseURL:false)?.queryItems?.first { $0.name == "w" }?.value
            let width = url.host == "thumb" ? Int(requested ?? "640") ?? -1 : nil
            guard let image = try frames.resource(id:String(fields[0]),index:index,width:width) else { throw URLError(.fileDoesNotExist) }
            return SchemeResource(data:image.data, type:image.mime)
        }, forURLScheme:"studioframe")
        return config
    }

    func demoConfiguration(version: String, path: String, route: String? = nil) throws -> (WKWebViewConfiguration, URL) {
        let origin = UUID().uuidString.lowercased(), config = baseConfiguration()
        var components = URLComponents()
        components.scheme = "demofile"; components.host = origin; components.path = "/"+path
        if let route, route.hasPrefix("#") { components.fragment = String(route.dropFirst()) }
        guard let entry = components.url, Self.relative(entry) != nil else { throw AppFailure("原型入口路径无效。") }
        let local = "demofile://"+origin
        let policy = "default-src 'none'; script-src \(local) 'unsafe-inline' 'unsafe-eval' blob:; style-src \(local) 'unsafe-inline' data:; img-src \(local) data: blob:; font-src \(local) data:; media-src \(local) data: blob:; connect-src \(local) data: blob:; frame-src \(local) data: blob:; worker-src \(local) blob:; object-src 'none'; form-action \(local); base-uri \(local)"
        let store = self.store
        config.setURLSchemeHandler(LocalScheme(workers:workers) { url in
            guard url.host == origin, let path = Self.relative(url) else { throw URLError(.noPermissionsToReadFile) }
            return SchemeResource(data:try store.snapshotData(version, path:path), type:Self.mime(path), policy:policy)
        }, forURLScheme:"demofile")
        return (config, entry)
    }

    private nonisolated static func relative(_ url: URL) -> String? {
        guard url.user == nil, url.password == nil, url.port == nil,
              let raw = URLComponents(url:url, resolvingAgainstBaseURL:false)?.percentEncodedPath, raw.hasPrefix("/"),
              let decoded = String(raw.dropFirst()).removingPercentEncoding, !decoded.isEmpty,
              !decoded.contains("\\"), !decoded.contains(":"), !decoded.unicodeScalars.contains(where:{ $0.value < 32 || $0.value == 127 }),
              decoded.utf8.count <= 16384 else { return nil }
        let parts = decoded.split(separator:"/", omittingEmptySubsequences:false)
        guard parts.count <= 128, parts.allSatisfy({ !$0.isEmpty && $0 != "." && $0 != ".." }) else { return nil }
        return decoded.precomposedStringWithCanonicalMapping
    }

    private nonisolated static func mime(_ path: String) -> String {
        let ext = (path as NSString).pathExtension.lowercased()
        switch ext {
        case "html","htm": return "text/html; charset=utf-8"
        case "js","mjs","cjs": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "png": return "image/png"
        case "jpg","jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "json": return "application/json"
        case "svg": return "image/svg+xml"
        case "woff2": return "font/woff2"
        case "woff": return "font/woff"
        case "wasm": return "application/wasm"
        default: return UTType(filenameExtension:ext)?.preferredMIMEType ?? "application/octet-stream"
        }
    }
}
