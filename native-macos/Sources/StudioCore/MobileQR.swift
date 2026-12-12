import Foundation
import CoreImage
import Darwin

public struct NetworkAddress: Equatable, Sendable {
    public let name: String
    public let address: String
    public init(name: String, address: String) {
        self.name = name
        self.address = address
    }
    public var json: JSONObject { ["name": name, "address": address] }
}

public enum MobileQR {
    /// Generate a crisp pure-ASCII SVG QR code using macOS CoreImage (level M, 4-module quiet zone).
    public static func svg(for text: String) -> String {
        guard let data = text.data(using: .utf8),
              let filter = CIFilter(name: "CIQRCodeGenerator") else { return "" }
        filter.setValue(data, forKey: "inputMessage")
        filter.setValue("M", forKey: "inputCorrectionLevel")
        guard let image = filter.outputImage else { return "" }
        let extent = image.extent.integral
        let width = Int(extent.width), height = Int(extent.height)
        guard width > 0, height > 0, width <= 256, height <= 256 else { return "" }
        var bitmap = [UInt8](repeating: 255, count: width * height)
        let context = CIContext(options: [.useSoftwareRenderer: true])
        context.render(image, toBitmap: &bitmap, rowBytes: width, bounds: extent, format: .L8, colorSpace: CGColorSpaceCreateDeviceGray())
        // CoreImage renders with origin at bottom-left, so flip y to match top-down SVG coordinates.
        let pad = 4
        let size = max(width, height) + pad * 2
        var path = ""
        path.reserveCapacity(width * height * 6)
        for y in 0..<height {
            let row = (height - 1 - y) * width
            for x in 0..<width {
                if bitmap[row + x] < 128 {
                    path += "M\(x + pad) \(y + pad)h1v1h-1z"
                }
            }
        }
        return "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 \(size) \(size)\" shape-rendering=\"crispEdges\"><rect width=\"100%\" height=\"100%\" fill=\"white\"/><path fill=\"#22231f\" d=\"\(path)\"/></svg>"
    }

    /// Enumerate active non-loopback IPv4 interfaces, preferring en0 first.
    public static func lanInterfaces() -> [NetworkAddress] {
        var list: [NetworkAddress] = []
        var seen = Set<String>()
        var ptr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ptr) == 0, let head = ptr else { return [] }
        defer { freeifaddrs(head) }
        var current: UnsafeMutablePointer<ifaddrs>? = head
        while let iface = current?.pointee {
            defer { current = iface.ifa_next }
            let flags = Int32(iface.ifa_flags)
            guard (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0,
                  let addr = iface.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET) else { continue }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            guard getnameinfo(addr, socklen_t(addr.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 else { continue }
            let ip = String(cString: host)
            let name = String(cString: iface.ifa_name)
            guard !ip.isEmpty, seen.insert(name + ":" + ip).inserted else { continue }
            list.append(NetworkAddress(name: name, address: ip))
        }
        return list.sorted { ($0.name == "en0" ? 0 : 1) < ($1.name == "en0" ? 0 : 1) }
    }
}
