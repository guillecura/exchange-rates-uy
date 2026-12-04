import XCTest
@testable import ExchangeRatesUY

/// The currencies are named, marked and placed as the JavaScript names, marks and places them: test/golden.json is
/// what it answers (scripts/atlas.ts writes it beside the tables, and npm test fails when it is stale), and here the
/// Swift client's public functions of the same names (Money.swift) answer the same questions.
final class CurrenciesTests: XCTestCase {
    static let root = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent()

    static let golden: [String: Any] = {
        let data = try! Data(contentsOf: root.appendingPathComponent("test/golden.json"))
        return try! JSONSerialization.jsonObject(with: data) as! [String: Any]
    }()

    /// A table of test/golden.json as its entries, every one of them: not as a Swift dictionary, whose keys are equal
    /// when they are canonically equivalent, so "\u{212A}WD" (a Kelvin sign) and "KWD" would be one entry and only one
    /// of the two asked.
    func entries<T>(_ table: Any?, _ key: String, _ type: T.Type = T.self) throws -> [(key: String, value: T)] {
        let all = try XCTUnwrap(table as? NSDictionary, key)
        return try all.map { entry in
            (try XCTUnwrap(entry.key as? String, key), try XCTUnwrap(entry.value as? T, "\(key) \(entry.key)"))
        }
    }

    func table<T>(_ key: String, _ type: T.Type = T.self) throws -> [(key: String, value: T)] {
        try entries(Self.golden[key], key)
    }

    func testTheSameTables() throws {
        XCTAssertEqual(Atlas.version, Self.golden["atlas"] as? String)
        XCTAssertEqual(Atlas.languages, Self.golden["languages"] as? [String])
        let marks = try table("marks", [Any].self)
        XCTAssertEqual(Set(Currencies.rows.keys), Set(marks.map(\.key)))
        for (code, expected) in marks {
            XCTAssertEqual(currencySymbol(code), expected[0] as? String, code)
            XCTAssertEqual(currencyPlaces(code), expected[1] as? Int, code)
            XCTAssertTrue(isKnownCurrency(code), code)
        }
    }

    func testTheLanguageMatchedAlike() throws {
        let language = try table("language", String.self)
        XCTAssertFalse(language.isEmpty)
        for (tag, expected) in language { XCTAssertEqual(currencyLanguage(tag), expected, tag) }
    }

    func testEveryNameInEveryLanguage() throws {
        let names = try table("names", NSDictionary.self)
        XCTAssertEqual(Set(names.map(\.key)), Set(Atlas.languages))
        for (lang, byCode) in names {
            for (code, expected) in try entries(byCode, lang, String.self) {
                XCTAssertEqual(currencyName(code, locale: lang), expected, "\(code) in \(lang)")
            }
        }
        for (tag, byCode) in try table("asked", NSDictionary.self) {
            for (code, expected) in try entries(byCode, tag, String.self) {
                XCTAssertEqual(currencyName(code, locale: tag), expected, "\(code) in \(tag)")
            }
        }
    }

    func testCodesOfEveryKind() throws {
        let codes = try table("codes", [String: Any].self)
        XCTAssertFalse(codes.isEmpty)
        for (code, expected) in codes {
            XCTAssertEqual(isKnownCurrency(code), expected["known"] as? Bool, code)
            XCTAssertEqual(currencySymbol(code), expected["symbol"] as? String, code)
            XCTAssertEqual(currencySymbol(code, override: ""), expected["blank"] as? String, code)
            XCTAssertEqual(currencySymbol(code, override: "U$S"), expected["own"] as? String, code)
            XCTAssertEqual(currencyPlaces(code), expected["places"] as? Int, code)
        }
    }

    /// What an app asks where it writes money, synchronously, with no client and no network.
    func testWhatAnAppAsks() {
        XCTAssertEqual(ExchangeRatesUY.currencyName("UYU", locale: "es-UY"), "peso uruguayo")
        XCTAssertEqual(currencyName("usd", locale: "pt-PT"), "dólar americano", "any case, the nearest language")
        XCTAssertEqual(currencyName("JPY", locale: "ja"), "Japanese yen", "a language locale-atlas has not: English")
        XCTAssertEqual(currencyName("ZZZ", locale: "es"), "ZZZ")
        XCTAssertEqual(currencySymbol("UYU"), "$")
        XCTAssertEqual(currencySymbol("USD"), "US$")
        XCTAssertEqual(currencySymbol("USD", override: "U$S"), "U$S", "a currency's own mark wins")
        XCTAssertEqual(currencySymbol("USD", override: ""), "US$", "an empty one does not")
        XCTAssertEqual(currencySymbol("zzz"), "zzz")
        XCTAssertEqual(["UYU", "JPY", "KWD", "UI", "UP", "ZZZ"].map(currencyPlaces), [2, 0, 3, 0, 4, 2])
        XCTAssertEqual(["UYU", "UI", "CNH", "usd", "ZZZ", ""].map(isKnownCurrency), [true, true, true, false, false, false])
        XCTAssertEqual(["es_UY", "pt-PT", "zh-TW", "ko"].map(currencyLanguage), ["es", "pt-BR", "zh-Hant", "en"])
    }

    func testADirectClientsCurrencies() async throws {
        let rates = RatesClient(pairs: ["USD/UYU"], currencies: ["UI"])
        let currencies = try await rates.currencies(lang: "es-UY")
        XCTAssertEqual(currencies, [
            Currency(iso: "USD", name: "dólar estadounidense", symbol: "US$", places: 2, official: true),
            Currency(iso: "UYU", name: "peso uruguayo", symbol: "$", places: 2, official: true),
            Currency(iso: "UI", name: "Unidad Indexada", symbol: "UI", places: 0, official: true),
        ])
    }
}
