import Foundation
import CArchiveSupport

extension Data {
    func u16(_ i: Int) -> Int {
        Int(self[i]) | Int(self[i+1]) << 8
    }
    func u32(_ i: Int) -> Int {
        u16(i) | u16(i+2) << 16
    }
    func checked64(_ i: Int) throws -> Int {
        let lo = u32(i), hi = u32(i+4)
        guard hi == 0 else { throw StudioFailure("ZIP 文件大小超限。") }
        return lo
    }
}
struct ZipEntry {
    let path: String, size: Int, compressed: Int, crc: Int, method: Int, offset: Int
}
// Index the central directory ourselves and inflate each allowlisted member to
// a bounded buffer. A member name is never given to a shell or ZIP extractor.
struct ZIPReader {
    let bytes: Data
    let entries: [String: ZipEntry]
    init(_ bytes: Data) throws {
        self.bytes = bytes
        let invalid = StudioFailure("ZIP 目录或成员格式无效。")
        guard bytes.count >= 22, bytes.count <= 512*mib else { throw invalid }
        let tail = bytes.count - 22
        guard let end = stride(from: tail, through: max(0,tail-65535), by:-1).first(where: {
            bytes.u32($0) == 0x06054b50 && $0+22+bytes.u16($0+20) == bytes.count
        }), bytes.u16(end+4) == 0, bytes.u16(end+6) == 0 else { throw invalid }
        var count = bytes.u16(end+10), offset = bytes.u32(end+16), centralSize = bytes.u32(end+12)
        if count == 65535 || offset == 0xffffffff || centralSize == 0xffffffff {
            guard end >= 20, bytes.u32(end-20) == 0x07064b50 else { throw invalid }
            let z = try bytes.checked64(end-12)
            guard z+56 <= end-20, bytes.u32(z) == 0x06064b50, bytes.u32(z+16) == 0, bytes.u32(z+20) == 0 else { throw invalid }
            count = try bytes.checked64(z+32)
            centralSize = try bytes.checked64(z+40)
            offset = try bytes.checked64(z+48)
        } else if bytes.u16(end+8) != count { throw invalid }
        let centralEnd = offset + centralSize, centralStart = offset
        guard centralEnd <= end, count <= 12000 else { throw invalid }
        var files = [String: ZipEntry](), directories = Set<String>(), total = 0
        for _ in 0..<count {
            guard offset+46 <= centralEnd, bytes.u32(offset) == 0x02014b50 else { throw invalid }
            let flags = bytes.u16(offset+8), method = bytes.u16(offset+10), crc = bytes.u32(offset+16)
            var compressed = bytes.u32(offset+20), size = bytes.u32(offset+24), local = bytes.u32(offset+42)
            let nameLen = bytes.u16(offset+28), extraLen = bytes.u16(offset+30), commentLen = bytes.u16(offset+32)
            let pos = offset+46, extra = pos+nameLen, next = extra+extraLen+commentLen
            guard next <= centralEnd, nameLen > 0, bytes.u16(offset+34) == 0 else { throw invalid }
            if size == 0xffffffff || compressed == 0xffffffff || local == 0xffffffff {
                var cursor = extra, found = false
                while cursor+4 <= extra+extraLen {
                    let tag = bytes.u16(cursor), limit = cursor+4+bytes.u16(cursor+2)
                    guard limit <= extra+extraLen else { throw invalid }
                    cursor += 4
                    if tag == 1 {
                        func take() throws -> Int {
                            guard cursor+8 <= limit else { throw invalid }
                            defer { cursor += 8 }
                            return try bytes.checked64(cursor)
                        }
                        if size == 0xffffffff { size = try take() }
                        if compressed == 0xffffffff { compressed = try take() }
                        if local == 0xffffffff { local = try take() }
                        found = true
                        break
                    }
                    cursor = limit
                }
                guard found else { throw invalid }
            }
            let rawName = bytes.subdata(in:pos..<extra)
            // Info-ZIP can store a verified UTF-8 alternative to the legacy CP437
            // name. Resolve it before path validation, as the stable importer does.
            var unicodeName: String?, cursor = extra
            while cursor+4 <= extra+extraLen {
                let tag = bytes.u16(cursor), length = bytes.u16(cursor+2), start = cursor+4, end = start+length
                guard end <= extra+extraLen else { throw invalid }
                if tag == 0x7075, length >= 6, bytes[start] == 1,
                   bytes.u32(start+1) == rawName.withUnsafeBytes({ Int(studio_crc32($0.baseAddress,$0.count)) }) {
                    unicodeName = String(decoding:bytes[start+5..<end],as:UTF8.self)
                    break
                }
                cursor = end
            }
            let cp437 = String.Encoding(rawValue:CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.dosLatinUS.rawValue)))
            guard let raw = unicodeName ?? (flags & 0x800 != 0 ? String(decoding:rawName,as:UTF8.self) : String(data:rawName,encoding:cp437)) else { throw invalid }
            let directory = raw.hasSuffix("/")
            let name = try safeRelative(directory ? String(raw.dropLast()) : raw)
            let unixKind = (bytes.u32(offset+38) >> 16) & 0o170000
            guard unixKind == 0 || unixKind == (directory ? 0o040000 : 0o100000) else { throw StudioFailure("ZIP 包含符号链接或非常规文件。") }
            offset = next
            let parts = name.split(separator:"/")
            if parts.contains(where: { ignoredName(String($0)) }) { continue }
            guard flags & 1 == 0, [0,8].contains(method) else { throw StudioFailure("ZIP 加密或压缩方式不受支持。") }
            var parent = ""
            for component in parts.dropLast() {
                parent += (parent.isEmpty ? "" : "/") + component
                guard files[parent] == nil else { throw invalid }
                directories.insert(parent)
            }
            guard files[name] == nil else { throw invalid }
            if directory { directories.insert(name); continue }
            total += size
            guard !directories.contains(name), size <= 128*mib, total <= 1024*mib,
                  local+30 <= centralStart, bytes.u32(local) == 0x04034b50,
                  bytes.u16(local+6) == flags, bytes.u16(local+8) == method else { throw invalid }
            let localNameEnd = local+30+bytes.u16(local+26)
            let body = localNameEnd+bytes.u16(local+28)
            guard body+compressed <= centralStart, bytes[local+30..<localNameEnd].elementsEqual(rawName) else { throw invalid }
            files[name] = ZipEntry(path:name,size:size,compressed:compressed,crc:crc,method:method,offset:body)
        }
        guard offset == centralEnd else { throw invalid }
        entries = files
    }
    func read(_ name: String) throws -> Data {
        guard let e = entries[name] else { throw StudioFailure("ZIP 成员不存在。") }
        let data: Data
        if e.method == 0 {
            guard e.compressed == e.size else { throw StudioFailure("ZIP 资源大小不符。") }
            data = bytes.subdata(in:e.offset..<e.offset+e.size)
        } else {
            var buffer = Data(count:e.size)
            let ok = bytes.withUnsafeBytes { src in
                buffer.withUnsafeMutableBytes { dest in
                    studio_inflate_raw(src.baseAddress!.advanced(by:e.offset),e.compressed,dest.baseAddress,e.size)
                }
            }
            guard ok != 0 else { throw StudioFailure("ZIP 资源解压失败。") }
            data = buffer
        }
        guard data.withUnsafeBytes({ Int(studio_crc32($0.baseAddress,$0.count)) }) == e.crc else { throw StudioFailure("ZIP 资源校验失败。") }
        return data
    }
}
