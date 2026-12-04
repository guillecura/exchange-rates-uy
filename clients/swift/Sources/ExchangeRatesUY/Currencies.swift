import Foundation

/// What a currency is called, what it is marked with and how many places it takes: locale-atlas's tables (`Atlas`,
/// copied into the package by its scripts/atlas.ts), read as the package's `exchange-rates-uy/money` reads them
/// (`currencyLanguage`, `currencyName`, `currencySymbol`, `currencyPlaces`, `isKnownCurrency`), so the server and the
/// three clients answer alike: test/golden.json holds what the JavaScript answers, and the tests ask the same here.
/// Apps ask them through the public functions of the same names (Money.swift).
enum Currencies {
    struct Row: Sendable {
        let symbol: String
        let places: Int
        let region: String
    }

    /// Every currency, by code.
    static let rows: [String: Row] = {
        var out: [String: Row] = [:]
        for f in lines(Atlas.currencies) {
            out[f[0]] = Row(symbol: f.count > 1 ? f[1] : "", places: f.count > 2 ? Int(f[2]) ?? 2 : 2, region: f.count > 3 ? f[3] : "")
        }
        return out
    }()

    /// Each language's names, by code.
    static let named: [String: [String: String]] = Atlas.names.mapValues { text in
        var out: [String: String] = [:]
        for f in lines(text) where f.count > 1 { out[f[0]] = f[1] }
        return out
    }

    /// A table: a line per entry, its fields separated by tabs. Split by Unicode scalars, as JavaScript splits a string,
    /// and not by Swift's characters, which would join a tab to a combining mark after it.
    static func lines(_ text: String) -> [[String]] {
        text.isEmpty ? [] : split(text, "\n").map { split($0, "\t") }
    }

    private static func split(_ s: String, _ separator: Unicode.Scalar) -> [String] {
        var out: [String] = []
        var field = String.UnicodeScalarView()
        for u in s.unicodeScalars {
            if u == separator {
                out.append(String(field))
                field = String.UnicodeScalarView()
            } else {
                field.append(u)
            }
        }
        out.append(String(field))
        return out
    }

    /// `s` as a key of the tables, all of which are ASCII: nil for a string with any other scalar. Swift's `==` takes
    /// canonically equivalent strings for the same, so a Kelvin sign (U+212A) would find "KWD" where JavaScript's `Map`
    /// and Kotlin's find nothing.
    private static func key(_ s: String) -> String? { s.unicodeScalars.allSatisfy(\.isASCII) ? s : nil }

    private static func ascii(_ s: String, _ counts: ClosedRange<Int>, _ allowed: (Unicode.Scalar) -> Bool) -> Bool {
        counts.contains(s.unicodeScalars.count) && s.unicodeScalars.allSatisfy { $0.isASCII && allowed($0) }
    }
    private static func lower(_ u: Unicode.Scalar) -> Bool { u >= "a" && u <= "z" }
    private static func letter(_ u: Unicode.Scalar) -> Bool { lower(u) || (u >= "A" && u <= "Z") }
    private static func digit(_ u: Unicode.Scalar) -> Bool { u >= "0" && u <= "9" }

    /// The language a currency is named in for `tag` (BCP 47: "es-UY", "pt-PT", "zh-TW"): one of locale-atlas's, by its
    /// exact tag, then its script, then its region, then the language alone; English when it has none of that language.
    /// Each `_` read as `-` scalar by scalar, as JavaScript replaces them: Foundation's `replacingOccurrences` does not
    /// match a `_` that a combining mark after it joins into one character.
    static func language(_ tag: String) -> String {
        func subtags(_ t: String) -> [String] {
            split(String(String.UnicodeScalarView(t.unicodeScalars.map { $0 == "_" ? "-" : $0 })), "-")
        }
        let parts = subtags(tag)
        var lang = parts[0].lowercased()
        guard ascii(lang, 2...3, lower) else { return "en" }
        let whole = parts.joined(separator: "-").lowercased()
        if let exact = Atlas.languages.first(where: { $0.lowercased() == whole }) { return exact }
        let rest = parts.dropFirst()
        var script = rest.first(where: { ascii($0, 4...4, letter) })?.lowercased()
        let region = rest.first(where: { ascii($0, 2...2, letter) || ascii($0, 3...3, digit) })?.uppercased()
        if lang == "yue", script == nil { script = region == "CN" ? "hans" : "hant" }
        if lang == "yue" || lang == "cmn" { lang = "zh" }
        let same = Atlas.languages.filter { subtags($0)[0].lowercased() == lang }
        guard let first = same.first else { return "en" }
        if lang == "zh", script == nil { script = region == "TW" || region == "HK" || region == "MO" ? "hant" : "hans" }
        func by(_ test: (String) -> Bool) -> String? { same.first(where: { subtags($0).dropFirst().contains(where: test) }) }
        if let script, let found = by({ $0.lowercased() == script }) { return found }
        if let region, let found = by({ $0.uppercased() == region }) { return found }
        return same.first(where: { subtags($0).count == 1 }) ?? first
    }

    /// What it is called in the language for `tag`: English's where that language has no name of its own, the code
    /// for a currency locale-atlas does not have.
    static func name(_ iso: String, in tag: String) -> String {
        key(iso.uppercased()).flatMap { code in named[language(tag)]?[code] ?? named["en"]?[code] } ?? iso
    }

    /// Its mark: `own` where somebody wrote one, else the peso's `$` and every other currency's international symbol
    /// (US$, R$, €), else its code.
    static func symbol(_ iso: String, own: String = "") -> String {
        if !own.isEmpty { return own }
        if let code = key(iso.uppercased()), let s = rows[code]?.symbol, !s.isEmpty { return s }
        return iso
    }

    /// ISO 4217's places, 2 where it gives none.
    static func places(_ iso: String) -> Int { key(iso.uppercased()).flatMap { rows[$0]?.places } ?? 2 }

    /// Whether `iso` is an upper-case code locale-atlas has.
    static func isKnown(_ iso: String) -> Bool { key(iso).map { rows[$0] != nil } ?? false }
}
