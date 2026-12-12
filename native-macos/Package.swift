// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "NativeStudio",
    platforms: [.macOS(.v14)],
    products: [.executable(name: "NativeStudio", targets: ["NativeStudio"])],
    targets: [
        .target(name: "CArchiveSupport",
                cSettings: [.unsafeFlags(["-iwithsysroot", "/usr/include/libxml2"])],
                linkerSettings: [.linkedLibrary("z"), .linkedLibrary("xml2")]),
        .target(name: "StudioCore", dependencies: ["CArchiveSupport"]),
        .executableTarget(name: "NativeStudio", dependencies: ["StudioCore"]),
        .testTarget(name: "StudioCoreTests", dependencies: ["StudioCore"]),
        .testTarget(name: "NativeStudioTests", dependencies: ["NativeStudio", "StudioCore"])
    ]
)
