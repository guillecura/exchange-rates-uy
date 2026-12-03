import XCTest
@testable import ExchangeRatesUY

/// The currencies are named, marked and placed as the JavaScript names, marks and places them: test/golden.json is
/// what it answers (scripts/atlas.ts writes it beside the tables, and npm test fails when it is stale), and here the
/// Swift client answers the same questions.
final class CurrenciesTests: XCTestCase {
    static let root = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        .deletingLastPathComponent()

    static let golden: [String: Any] = {
        let data = try! Data(contentsOf: root.appendingPathComponent("test/golden.json"))
        return try! JSONSerialization.jsonObject(with: data) as! [String: Any]
    }()

    func table<T>(_ key: String, _ type: T.Type = T.self) throws -> [String: T] {
        try XCTUnwrap(Self.golden[key] as? [String: T], key)
    }

    func testTheSameTables() throws {
        XCTAssertEqual(Atlas.version, Self.golden["atlas"] as? String)
        XCTAssertEqual(Atlas.languages, Self.golden["languages"] as? [String])
        let marks: [String: [Any]] = try table("marks")
        XCTAssertEqual(Set(Currencies.rows.keys), Set(marks.keys))
        for (code, expected) in marks {
            XCTAssertEqual(Currencies.symbol(code), expected[0] as? String, code)
            XCTAssertEqual(Currencies.places(code), expected[1] as? Int, code)
            XCTAssertTrue(Currencies.isKnown(code), code)
        }
    }

    func testTheLanguageMatchedAlike() throws {
        let language: [String: String] = try table("language")
        XCTAssertFalse(language.isEmpty)
        for (tag, expected) in language { XCTAssertEqual(Currencies.language(tag), expected, tag) }
    }

    func testEveryNameInEveryLanguage() throws {
        let names: [String: [String: String]] = try table("names")
        XCTAssertEqual(Set(names.keys), Set(Atlas.languages))
        for (lang, byCode) in names {
            for (code, expected) in byCode { XCTAssertEqual(Currencies.name(code, in: lang), expected, "\(code) in \(lang)") }
        }
        let asked: [String: [String: String]] = try table("asked")
        for (tag, byCode) in asked {
            for (code, expected) in byCode { XCTAssertEqual(Currencies.name(code, in: tag), expected, "\(code) in \(tag)") }
        }
    }

    func testCodesOfEveryKind() throws {
        let codes: [String: [String: Any]] = try table("codes")
        XCTAssertFalse(codes.isEmpty)
        for (code, expected) in codes {
            XCTAssertEqual(Currencies.isKnown(code), expected["known"] as? Bool, code)
            XCTAssertEqual(Currencies.symbol(code), expected["symbol"] as? String, code)
            XCTAssertEqual(Currencies.symbol(code, own: "U$S"), expected["own"] as? String, code)
            XCTAssertEqual(Currencies.places(code), expected["places"] as? Int, code)
        }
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
