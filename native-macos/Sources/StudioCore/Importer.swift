import Foundation
import CArchiveSupport

func ignoredName(_ value: String) -> Bool { value.hasPrefix(".") || value == "__MACOSX" }
private let assetFolders: Set<String> = ["assets","static","js","css","images","img","fonts","media"]
private let declaredExtensions = ["脚本":Set(["js","mjs","cjs"]), "样式表":Set(["css"]), "图片":Set(["svg","png","jpg","jpeg","gif","webp","avif","ico","bmp"])]
private func isHTML(_ s: String) -> Bool { ["html","htm"].contains((s as NSString).pathExtension.lowercased()) }
private func jsLess(_ a: String, _ b: String) -> Bool { a.utf16.lexicographicallyPrecedes(b.utf16) }
private final class HTMLInfo {
    var title = "", base: String?
    var assets = [(String,String)]()
}
private func inspect(_ bytes: Data) throws -> HTMLInfo {
    let result = HTMLInfo()
    let valid = bytes.withUnsafeBytes { raw in
        studio_inspect_html(raw.baseAddress,raw.count,Unmanaged.passUnretained(result).toOpaque()) { ptr, element in
            guard let ptr, let e = element?.pointee else { return }
            let r = Unmanaged<HTMLInfo>.fromOpaque(ptr).takeUnretainedValue()
            func s(_ p: UnsafePointer<CChar>?) -> String { p.map { String(cString:$0) } ?? "" }
            switch s(e.tag) {
            case "title":
                if r.title.isEmpty { r.title = String(s(e.text).prefix(256)).split(whereSeparator:\.isWhitespace).joined(separator:" ") }
            case "base": if r.base == nil, e.href != nil { r.base = s(e.href) }
            case "script":
                let type = s(e.type).lowercased().trimmingCharacters(in:.whitespacesAndNewlines)
                if e.nomodule == nil, !s(e.src).isEmpty, type.isEmpty || match(type,"^(module|(?:text|application)/(?:x-)?(?:java|ecma)script)(?:\\s*;.*)?$") {
                    r.assets.append(("脚本",s(e.src)))
                }
            case "link":
                let rel = Set(s(e.rel).lowercased().split(whereSeparator:\.isWhitespace))
                if e.disabled == nil, !s(e.href).isEmpty, rel.contains("stylesheet"), !rel.contains("alternate"),
                   ["","text/css"].contains(s(e.type).lowercased().trimmingCharacters(in:.whitespacesAndNewlines)) {
                    r.assets.append(("样式表",s(e.href)))
                }
            case "img":
                if !s(e.src).isEmpty, s(e.loading).lowercased() != "lazy" { r.assets.append(("图片",s(e.src))) }
            default: break
            }
        }
    }
    guard valid != 0 else { throw StudioFailure("无法解析 HTML 入口。") }
    return result
}

final class SnapshotManifest: NSObject {
    let entries: [JSONObject], records: [JSONObject], paths: Set<String>, canonical: Data
    init(_ data: Data, expected: String?) throws {
        let obj = try jsonObject(data)
        canonical = try StudioReport.transform("manifest",obj)
        if let expected, sha(canonical) != expected { throw StudioFailure("原型快照的版本指纹不一致。") }
        let checked = try jsonObject(canonical)
        entries = list(checked,"entries")
        records = list(checked,"files")
        paths = Set(records.map { string($0,"path") })
    }
}

private final class DemoInput {
    let base: URL
    var zip: ZIPReader?
    var sizes = [String:Int]()
    var total = 0, count = 0
    var single = false
    init(_ source: URL) throws {
        let st = try info(source)
        guard [S_IFREG,S_IFDIR].contains(kind(st)) else { throw StudioFailure("请选择真实的原型文件或目录。") }
        base = try physicalURL(kind(st) == S_IFDIR ? source : source.deletingLastPathComponent())
        if kind(st) == S_IFDIR {
            try walk("")
        } else if source.pathExtension.lowercased() == "zip" {
            let reader = try ZIPReader(checkedRead(base,source.lastPathComponent,limit:512*mib))
            zip = reader
            sizes = reader.entries.mapValues(\.size)
        } else if isHTML(source.path) {
            single = true
            try visit(source.lastPathComponent)
        } else { throw StudioFailure("请选择 HTML 文件、场景目录或 ZIP。") }
    }
    func walk(_ prefix: String) throws {
        let dir = prefix.isEmpty ? base : child(base,prefix)
        for name in try files.contentsOfDirectory(atPath:dir.path) where !ignoredName(name) {
            try visit(prefix.isEmpty ? name : prefix + "/" + name)
        }
    }
    func visit(_ raw: String) throws {
        let path = try safeRelative(raw)
        if sizes[path] != nil { return }
        count += 1
        guard count <= 12000 else { throw StudioFailure("原型资源数超过 12,000。") }
        let st = try info(child(base,path))
        switch kind(st) {
        case S_IFDIR:
            let fd = try openChecked(base,path,directory:true)
            close(fd)
            try walk(path)
        case S_IFREG:
            let size = Int(st.st_size)
            guard size >= 0, size <= 128*mib, total+size <= 1024*mib else { throw StudioFailure("原型资源大小超限。") }
            sizes[path] = size
            total += size
        default: throw StudioFailure("原型包含符号链接或非常规资源。")
        }
    }
    func read(_ path: String) throws -> Data {
        guard let size = sizes[path] else { throw StudioFailure("找不到本地原型资源。") }
        if let zip { return try zip.read(path) }
        let data = try checkedRead(base,path,limit:size)
        guard data.count == size else { throw StudioFailure("原型文件已更改，请重新导入。") }
        return data
    }
    func discover() throws -> [JSONObject] {
        let names = sizes.keys.sorted(by:jsLess)
        let html = names.filter(isHTML)
        guard !html.isEmpty else { throw StudioFailure("没有找到可用的 HTML 入口。") }
        func leaf(_ name:String) -> String { (name as NSString).lastPathComponent }
        let descriptors = names.filter { ["catalog.json","demo.json"].contains(leaf($0)) }.sorted {
            let a = $0.split(separator:"/").count, b = $1.split(separator:"/").count
            return a == b ? (leaf($0) != leaf($1) ? leaf($0) == "catalog.json" : jsLess($0,$1)) : a < b
        }
        var entries = [JSONObject]()
        for file in descriptors {
            let prefix = String(file.dropLast(leaf(file).count))
            if !prefix.isEmpty && !html.allSatisfy({ $0.hasPrefix(prefix) }) { continue }
            guard sizes[file]! <= mib else { throw StudioFailure("原型交付清单超限。") }
            let object = try JSONSerialization.jsonObject(with:read(file))
            let items = leaf(file) == "catalog.json" ? object as? [JSONObject] : (object as? JSONObject).map { [$0] }
            guard let items, !items.isEmpty, items.allSatisfy({ $0["htmlPath"] is String }) else { continue }
            for item in items {
                let value = string(item,"htmlPath")
                let path = prefix + (try safeRelative(value.hasPrefix("./") ? String(value.dropFirst(2)) : value))
                guard isHTML(path), sizes[path] != nil else { throw StudioFailure("交付清单中的入口不存在。") }
                var e: JSONObject = ["id":string(item,"id").isEmpty ? path : string(item,"id"),"title":string(item,"title"),"path":path]
                let surface = string(item,"surface").trimmingCharacters(in:.whitespacesAndNewlines)
                if !surface.isEmpty && surface.utf16.count <= 100 && !hasControl(surface) { e["surface"] = surface }
                entries.append(e)
            }
            break
        }
        if entries.isEmpty {
            entries = html.sorted {
                let a = ["index.html","index.htm"].contains(leaf($0).lowercased()), b = ["index.html","index.htm"].contains(leaf($1).lowercased())
                let da = $0.split(separator:"/").count, db = $1.split(separator:"/").count
                return a != b ? a : (da == db ? jsLess($0,$1) : da < db)
            }.map { ["id":$0,"title":"","path":$0] }
        }
        for i in entries.indices {
            let path = string(entries[i],"path"), details = try inspect(read(path))
            var components = URLComponents()
            components.scheme = "demofile"; components.host = "local"; components.path = "/" + path
            guard let document = components.url else { throw StudioFailure("HTML 入口路径无效。") }
            var baseURL = document
            if let base = details.base, !base.isEmpty {
                guard let parsed = URL(string:base,relativeTo:document)?.absoluteURL else { throw StudioFailure("HTML 的基础路径无效。") }
                baseURL = parsed
            }
            for (type,ref) in details.assets {
                let ref = ref.trimmingCharacters(in:.whitespacesAndNewlines)
                if match(ref,"(?i)^(data|blob):") { continue }
                guard let destination = URL(string:ref,relativeTo:baseURL)?.absoluteURL else { throw StudioFailure("入口资源路径无效。") }
                if destination.scheme != "demofile" || destination.host != "local" {
                    if type == "图片" { continue }
                    throw StudioFailure("入口引用了外部"+type+"，请先导出离线版。")
                }
                let path = try safeRelative(String(destination.path(percentEncoded:false).dropFirst()))
                if sizes[path] == nil, single {
                    let parts = path.split(separator:"/")
                    let folder = parts.count > 1 && assetFolders.contains(String(parts[0]).lowercased())
                    guard !parts.contains(where:{ ignoredName(String($0)) }),
                          folder || declaredExtensions[type]?.contains((path as NSString).pathExtension.lowercased()) == true else { throw StudioFailure("资源不在单 HTML 的授权范围内。") }
                    try visit(path)
                }
                guard sizes[path] != nil else { throw StudioFailure("入口缺少"+type+" "+ref+"。") }
            }
            if string(entries[i],"title").isEmpty { entries[i]["title"] = details.title.isEmpty ? leaf(path) : details.title }
        }
        if single {
            for name in try files.contentsOfDirectory(atPath:base.path) where assetFolders.contains(name.lowercased()) {
                let type = kind(try info(child(base,name)))
                if type == S_IFLNK { throw StudioFailure("资源目录不可使用符号链接。") }
                if type == S_IFDIR { try visit(name) }
            }
        }
        return entries
    }
}
extension StudioStore {
    func manifest(_ version: String) throws -> SnapshotManifest {
        guard validVersion(version) else { throw StudioFailure("原型版本无效。") }
        if let m = manifests.object(forKey:version as NSString) { return m }
        let m = try SnapshotManifest(checkedRead(versionsRoot,version+"/snapshot.json",limit:32*mib),expected:version)
        manifests.setObject(m,forKey:version as NSString)
        return m
    }
    public func snapshotEntries(_ version: String) throws -> [JSONObject] { try manifest(version).entries }
    public func snapshotData(_ version: String, path: String) throws -> Data {
        let name = try safeRelative(path)
        guard try manifest(version).paths.contains(name) else { throw StudioFailure("快照中没有这个资源。") }
        return try checkedRead(versionsRoot,version+"/files/"+name,limit:128*mib)
    }
    func captureSnapshot(entries: [JSONObject], names: [String], expected: String? = nil, read: (String) throws -> Data) throws -> String {
        let stage = child(versionsRoot,".snapshot-"+uid())
        try ensureDirectory(stage)
        defer { try? files.removeItem(at:stage) }
        var records = [JSONObject](), total = 0
        guard names.count <= 12000 else { throw StudioFailure("原型快照条目过多。") }
        for raw in names.sorted(by:jsLess) {
            let name = try safeRelative(raw), data = try read(name)
            total += data.count
            guard data.count <= 128*mib && total <= 1024*mib else { throw StudioFailure("快照大小超限。") }
            let target = child(stage,"files/"+name)
            try files.createDirectory(at:target.deletingLastPathComponent(),withIntermediateDirectories:true,attributes:[.posixPermissions:0o700])
            guard try atomic(data,at:target,exclusive:true) else { throw StudioFailure("快照包含重名路径。") }
            records.append(["path":name,"size":data.count,"hash":sha(data)])
        }
        let bytes = try StudioReport.transform("manifest",["format":1,"entries":entries,"files":records])
        let id = sha(bytes)
        if let expected, expected != id { throw StudioFailure("原型快照与归档指纹不一致。") }
        _ = try atomic(bytes,at:child(stage,"snapshot.json"))
        if renamex_np(stage.path,child(versionsRoot,id).path,UInt32(RENAME_EXCL)) != 0 {
            guard [EEXIST,ENOTEMPTY].contains(errno) else { throw POSIXError(POSIXErrorCode(rawValue:errno) ?? .EIO) }
            _ = try manifest(id)
        }
        return id
    }
    func freeze(_ source: URL) throws -> (String,[JSONObject]) {
        let input = try DemoInput(source)
        let entries = try input.discover()
        return (try captureSnapshot(entries:entries,names:Array(input.sizes.keys),read:input.read),entries)
    }
    func restoreSnapshot(_ id: String, source: ArchiveVersionSource?, read: (String,Int) throws -> Data) throws {
        guard validVersion(id) else { throw StudioFailure("无效的快照版本。") }
        let manifestPath = source?.manifest ?? "demos/"+id+"/snapshot.json"
        let filesPath = source?.files ?? "demos/"+id+"/files"
        let data = try read(manifestPath,32*mib)
        // Legacy manifests were checked against canonical JSON.
        if source != nil, sha(data) != id { throw StudioFailure("原型快照的版本指纹不一致。") }
        let m = try SnapshotManifest(data,expected:id)
        let records = Dictionary(uniqueKeysWithValues:m.records.map { (string($0,"path"),$0) })
        _ = try captureSnapshot(entries:m.entries,names:Array(records.keys),expected:id) { name in
            let bytes = try read(filesPath+"/"+name,128*mib)
            guard let record = records[name], record["size"] as? Int == bytes.count, sha(bytes) == string(record,"hash") else { throw StudioFailure("归档快照资源校验失败。") }
            return bytes
        }
        try run("INSERT OR IGNORE INTO versions VALUES(?)",[id])
    }
}
