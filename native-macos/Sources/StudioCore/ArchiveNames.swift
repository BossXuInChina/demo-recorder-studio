import Foundation

func archiveName(_ value: String?, fallback: String = "访谈", suffix: String = "") -> String {
    let trim = CharacterSet(charactersIn:" .")
    var name = (value ?? "").precomposedStringWithCanonicalMapping
        .replacingOccurrences(of:#"[/\\:*?"<>|\x00-\x1f\x7f-\x9f]"#,with:"-",options:.regularExpression)
        .replacingOccurrences(of:#"[^\p{L}\p{M}\p{N} ._-]+"#,with:" ",options:.regularExpression)
        .replacingOccurrences(of:" +",with:" ",options:.regularExpression)
        .trimmingCharacters(in:trim)
    if match(name,#"(?i)^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)"#) { name = "_" + name }
    var clean = "", bytes = suffix.utf8.count
    for scalar in name.unicodeScalars.prefix(64-suffix.unicodeScalars.count) {
        bytes += String(scalar).utf8.count
        if bytes > 232 { break }
        clean.unicodeScalars.append(scalar)
    }
    clean = clean.trimmingCharacters(in:trim)
    return (clean.isEmpty ? fallback : clean) + suffix
}

func archiveFolderName(_ count: Int, title: String?, roomName: String?, date: Date = Date()) -> String {
    if count == 1 { return archiveName(title) }
    let local = DateFormatter()
    local.locale = Locale(identifier:"en_US_POSIX")
    local.calendar = Calendar(identifier:.gregorian)
    local.timeZone = .current
    local.dateFormat = "yyyy-MM-dd"
    return archiveName(roomName,fallback:roomName == nil ? "访谈归档" : "访谈",suffix:"-"+local.string(from:date))
}

func availableArchiveName(_ stem: String, used: inout Set<String>, version: Bool = false) -> String {
    var name = stem, n = 1
    while !used.insert(name.lowercased()).inserted {
        n += 1
        name = stem + " (" + (version ? "v" : "") + String(n) + ")"
    }
    return name
}
