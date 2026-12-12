import Foundation

struct StudioAppearance: Codable, Equatable {
    enum Theme: String, Codable { case paper, frosted, glass }
    enum Intensity: String, Codable { case soft, clear }
    let theme: Theme
    let intensity: Intensity

    static let standard = StudioAppearance(theme: .paper, intensity: .soft)

    static func load(from root: URL) -> Self {
        guard let data = try? Data(contentsOf: root.appendingPathComponent("appearance.json")),
              let saved = try? JSONDecoder().decode(Self.self, from: data) else { return .standard }
        return saved
    }

    func save(to root: URL) throws {
        try JSONEncoder().encode(self).write(to: root.appendingPathComponent("appearance.json"), options: .atomic)
    }

    var values: [String:String] { ["theme": theme.rawValue, "intensity": intensity.rawValue] }
}
