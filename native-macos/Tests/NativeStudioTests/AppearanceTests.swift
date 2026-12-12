import AppKit
import WebKit
import StudioCore
import XCTest
@testable import NativeStudio

final class AppearanceTests: XCTestCase {
    @MainActor
    func testProfilePersistenceValidationAndWindowLayers() async throws {
        _ = NSApplication.shared
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = try StudioStore(root: dir)
        let package = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
            .deletingLastPathComponent().deletingLastPathComponent()
        try FileManager.default.createSymbolicLink(at: dir.appendingPathComponent("Native"),
            withDestinationURL: package.appendingPathComponent("Resources"))
        let studio = try StudioController(store: store, resources: dir, qa: nil)
        XCTAssertEqual(studio.appearance, .standard)
        XCTAssertTrue(studio.window.isOpaque)
        let reduced = NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
        for theme: StudioAppearance.Theme in [.frosted, .glass] {
            for intensity: StudioAppearance.Intensity in [.soft, .clear] {
                let chosen = StudioAppearance(theme: theme, intensity: intensity)
                _ = try await studio.dispatch("setAppearance", [chosen.values])
                XCTAssertEqual(StudioAppearance.load(from: dir), chosen)
                XCTAssertEqual(studio.window.isOpaque, reduced)
                if reduced { continue }
                XCTAssertEqual(studio.host.value(forKey: "drawsBackground") as? Bool, false)
                let layers = studio.content.subviews
                XCTAssertTrue(layers[1] === studio.host && layers[2] === studio.titleDrag)
                XCTAssertEqual(layers[0].frame, studio.host.frame)
                if #available(macOS 26.0, *), theme == .glass {
                    let glass = try XCTUnwrap(layers[0] as? NSGlassEffectView)
                    XCTAssertEqual(glass.style, intensity == .clear ? .clear : .regular)
                    XCTAssertEqual(glass.cornerRadius, 26)
                } else {
                    let effect = try XCTUnwrap(layers[0] as? NSVisualEffectView)
                    XCTAssertEqual(effect.blendingMode, .behindWindow)
                    XCTAssertEqual(effect.state, .active)
                }
            }
        }
        let restored = try StudioController(store: store, resources: dir, qa: nil)
        XCTAssertEqual(restored.appearance, studio.appearance)
        XCTAssertEqual(restored.window.isOpaque, reduced)
        for bad in [["theme":"other","intensity":"soft"], ["theme":"paper","intensity":"other"]] {
            do {
                _ = try await studio.dispatch("setAppearance", [bad])
                XCTFail("Invalid preferences accepted")
            } catch { XCTAssertEqual(StudioAppearance.load(from: dir), restored.appearance) }
        }
        _ = try await studio.dispatch("setAppearance", [StudioAppearance.standard.values])
        XCTAssertTrue(studio.window.isOpaque)
        XCTAssertEqual(studio.content.subviews.count, 2)
        XCTAssertEqual(studio.host.value(forKey: "drawsBackground") as? Bool, true)
        try Data("{}".utf8).write(to: dir.appendingPathComponent("appearance.json"))
        XCTAssertEqual(StudioAppearance.load(from: dir), .standard)
    }
}
