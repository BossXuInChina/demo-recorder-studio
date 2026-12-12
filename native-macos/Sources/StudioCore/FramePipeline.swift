import Foundation
import ImageIO
import UniformTypeIdentifiers
import Darwin

/// Immutable frame files are the authority. Reopen the original before resolving cached
/// pixels so newly imported originals immediately take precedence over reconstructed frames.
public final class FramePipeline: @unchecked Sendable {
    public struct Resource {
        public let data: Data
        public let mime: String
        public let reconstructed: Bool
    }
    private struct Entry {
        let data: Data
        var used: UInt64
    }

    private let sessions: URL
    private let cache: URL
    private let lock = NSLock()
    private var entries: [String: Entry] = [:]
    private var clock: UInt64 = 0
    private var cost = 0
    private let memoryLimit = 36 * 1024 * 1024
    private let diskQueue = DispatchQueue(label: "studio.thumbnail-cache", qos: .utility)
    private var writes = 0

    public init(root: URL) {
        sessions = root.appendingPathComponent("访谈会话", isDirectory: true)
        cache = root.appendingPathComponent(".native-thumbnails-v1", isDirectory: true)
    }

    public func resource(id: String, index: Int, width: Int? = nil) throws -> Resource? {
        _ = try checkedID(id)
        guard (0..<30000).contains(index), width.map({ (1...2048).contains($0) }) ?? true else {
            throw StudioFailure("截图参数无效。")
        }
        for reconstructed in [false, true] {
            let relative = "\(id)/frames/\(index)"+(reconstructed ? ".reconstructed.png" : ".png")
            let fd: Int32
            do { fd = try openChecked(sessions, relative) }
            catch { if isMissing(error) { continue }; throw error }
            let handle = FileHandle(fileDescriptor: fd, closeOnDealloc: true)
            defer { try? handle.close() }
            var st = stat()
            guard fstat(fd, &st) == 0, kind(st) == S_IFREG, st.st_size > 0, st.st_size <= 24 * mib else {
                throw StudioFailure("截图文件大小或类型无效。")
            }
            let key = "\(id)-\(index)-\(st.st_dev)-\(st.st_ino)-\(st.st_mtimespec.tv_sec)-\(st.st_mtimespec.tv_nsec)-\(st.st_size)-\(width ?? 0)"
            let mime = width == nil ? "image/png" : "image/jpeg"
            if let hit = lookup(key) { return Resource(data:hit, mime:mime, reconstructed:reconstructed) }
            if width != nil, let hit = try? checkedRead(cache, key+".jpg", limit:8*mib) {
                remember(hit, key)
                return Resource(data:hit, mime:mime, reconstructed:reconstructed)
            }
            guard let bytes = try handle.read(upToCount:Int(st.st_size)), bytes.count == st.st_size else {
                throw StudioFailure("截图读取不完整。")
            }
            let result: Data
            if let width {
                result = try Self.thumbnail(bytes, width:width)
                save(result, key, source:relative)
            } else { result = bytes }
            remember(result, key)
            return Resource(data:result, mime:mime, reconstructed:reconstructed)
        }
        return nil
    }

    private static func thumbnail(_ data: Data, width: Int) throws -> Data {
        let options = [kCGImageSourceShouldCache:false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, options),
              let properties = CGImageSourceCopyPropertiesAtIndex(source,0,nil) as? [CFString:Any],
              let w = properties[kCGImagePropertyPixelWidth] as? Int, let h = properties[kCGImagePropertyPixelHeight] as? Int,
              w > 0, h > 0, w <= 40_000_000 / h else { throw StudioFailure("截图像素尺寸无效。") }
        let settings: [CFString:Any] = [kCGImageSourceCreateThumbnailFromImageAlways:true,
            kCGImageSourceThumbnailMaxPixelSize:min(width, max(w,h)), kCGImageSourceCreateThumbnailWithTransform:true,
            kCGImageSourceShouldCacheImmediately:true]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source,0,settings as CFDictionary) else {
            throw StudioFailure("截图无法解码。")
        }
        let data = NSMutableData()
        guard let target = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else {
            throw StudioFailure("无法生成缩略图。")
        }
        CGImageDestinationAddImage(target, image, [kCGImageDestinationLossyCompressionQuality:0.83] as CFDictionary)
        guard CGImageDestinationFinalize(target) else { throw StudioFailure("无法编码缩略图。") }
        return data as Data
    }

    private func lookup(_ key: String) -> Data? {
        lock.lock(); defer { lock.unlock() }
        guard var entry = entries[key] else { return nil }
        clock &+= 1; entry.used = clock; entries[key] = entry
        return entry.data
    }

    private func remember(_ data: Data, _ key: String) {
        guard data.count <= memoryLimit else { return }
        lock.lock(); defer { lock.unlock() }
        clock &+= 1
        cost -= entries.updateValue(Entry(data:data, used:clock), forKey:key)?.data.count ?? 0
        cost += data.count
        while cost > memoryLimit || entries.count > 320 {
            guard let oldest = entries.min(by:{ $0.value.used < $1.value.used })?.key else { break }
            cost -= entries.removeValue(forKey:oldest)?.data.count ?? 0
        }
    }

    /// Deleting an interview also removes the native thumbnail derivatives.
    public func discard(_ sessionIDs: [String]) {
        let ids = Set(sessionIDs)
        func belongs(_ name: String) -> Bool {
            ids.contains(String(name.prefix(36))) || ids.contains(String(name.prefix(64)))
        }
        lock.lock()
        for key in entries.keys.filter(belongs) { cost -= entries.removeValue(forKey:key)?.data.count ?? 0 }
        lock.unlock()
        diskQueue.sync {
            guard (try? kind(info(cache))) == S_IFDIR,
                  let names = try? files.contentsOfDirectory(atPath:cache.path) else { return }
            for name in names where name.hasSuffix(".jpg") && belongs(name) {
                try? files.removeItem(at:cache.appendingPathComponent(name))
            }
        }
    }

    private func save(_ data: Data, _ key: String, source: String) {
        // Disk cache failure never prevents opening the actual screenshot.
        diskQueue.async { [self] in
            do {
                // A queued thumbnail may finish after the user removed the interview.
                let fd = try openChecked(sessions,source)
                close(fd)
                try ensureDirectory(cache)
                try data.write(to:cache.appendingPathComponent(key+".jpg"), options:.atomic)
                writes += 1
                if writes % 24 == 1 { trimDiskCache() }
            } catch {}
        }
    }

    private func trimDiskCache() {
        let keys: Set<URLResourceKey> = [.contentModificationDateKey,.fileSizeKey,.isRegularFileKey,.isSymbolicLinkKey]
        guard let urls = try? files.contentsOfDirectory(at:cache, includingPropertiesForKeys:Array(keys)) else { return }
        let items = urls.compactMap { url -> (URL, Date, Int)? in
            guard url.pathExtension == "jpg", let v = try? url.resourceValues(forKeys:keys),
                  v.isRegularFile == true, v.isSymbolicLink != true else { return nil }
            return (url,v.contentModificationDate ?? .distantPast,v.fileSize ?? 0)
        }
        var total = items.reduce(0) { $0 + $1.2 }
        for item in items.sorted(by:{ $0.1 < $1.1 }) where total > 192 * mib {
            if (try? files.removeItem(at:item.0)) != nil { total -= item.2 }
        }
    }
}
