import XCTest
@testable import ExchangeRatesUY

/// The IPC answers as the JavaScript answers it: test/ipc-golden.json is what it answers (scripts/ipc.ts --golden
/// writes it from two slices of the real file, and npm test fails when it is stale), and here the Swift client's
/// functions of the same names answer the same calls, to the bit.
final class IpcTests: XCTestCase {
    /// Any JSON, its numbers read as doubles.
    indirect enum Value: Decodable, Equatable {
        case null, number(Double), string(String), bool(Bool), array([Value]), object([String: Value])

        init(from decoder: Decoder) throws {
            let c = try decoder.singleValueContainer()
            if c.decodeNil() { self = .null }
            else if let n = try? c.decode(Double.self) { self = .number(n) }
            else if let s = try? c.decode(String.self) { self = .string(s) }
            else if let b = try? c.decode(Bool.self) { self = .bool(b) }
            else if let a = try? c.decode([Value].self) { self = .array(a) }
            else { self = .object(try c.decode([String: Value].self)) }
        }
    }

    struct Golden: Decodable {
        struct Args: Decodable {
            let month: String?
            let from: String?
            let to: String?
            let amount: Double?
            let days: [UiDay]?
        }

        struct Case: Decodable {
            let fn: String
            let file: String
            let args: Args
            let answer: Value?
            let error: String?
        }

        let files: [String: IpcFile]
        let cases: [Case]
    }

    static func read(_ path: String) throws -> Data {
        try Data(contentsOf: CurrenciesTests.root.appendingPathComponent(path))
    }

    /// The same double, bit for bit; nil where the answer is null.
    func same(_ got: Double?, _ want: Value?, _ what: String) {
        switch want {
        case .number(let w)?: XCTAssertEqual(got?.bitPattern, w.bitPattern, "\(what): \(String(describing: got)) for \(w)")
        case .null?, nil: XCTAssertNil(got, what)
        default: XCTFail("\(what): \(String(describing: want))")
        }
    }

    func same(_ got: IpcMonth, _ want: Value?, _ what: String) {
        guard case .object(let o)? = want else { return XCTFail("\(what): \(String(describing: want))") }
        XCTAssertEqual(.string(got.month), o["month"], what)
        same(got.index, o["index"], "\(what) index")
        same(got.monthly, o["monthly"], "\(what) monthly")
        same(got.yearToDate, o["yearToDate"], "\(what) yearToDate")
        same(got.twelveMonths, o["twelveMonths"], "\(what) twelveMonths")
    }

    func testEveryGoldenCase() throws {
        let golden = try JSONDecoder().decode(Golden.self, from: Self.read("test/ipc-golden.json"))
        XCTAssertEqual(Set(golden.files.keys), ["early", "recent", "leap"])
        XCTAssertGreaterThan(golden.cases.count, 20)
        for (i, c) in golden.cases.enumerated() {
            let what = "case \(i) \(c.fn)(\(c.file), \(c.args))"
            let file = try XCTUnwrap(golden.files[c.file], what)
            do {
                switch c.fn {
                case "ipcOn":
                    same(try ipcOn(file, c.args.month), c.answer, what)
                case "ipcBetween":
                    let got = try ipcBetween(file, from: try XCTUnwrap(c.args.from, what), to: c.args.to)
                    guard case .array(let want)? = c.answer else { XCTFail(what); continue }
                    XCTAssertEqual(got.count, want.count, what)
                    for (g, w) in zip(got, want) { same(g, w, "\(what) \(g.month)") }
                case "ipcFactor":
                    same(try ipcFactor(file, from: try XCTUnwrap(c.args.from, what), to: c.args.to), c.answer, what)
                case "adjustBy":
                    let got = try adjustBy(file, try XCTUnwrap(c.args.amount, what), from: try XCTUnwrap(c.args.from, what), to: c.args.to)
                    guard case .object(let o)? = c.answer else { XCTFail(what); continue }
                    XCTAssertEqual(.string(got.from), o["from"], what)
                    XCTAssertEqual(.string(got.to), o["to"], what)
                    XCTAssertEqual(.string(got.base), o["base"], what)
                    for (key, v) in [("amount", got.amount), ("factor", got.factor), ("inflation", got.inflation), ("result", got.result)] {
                        same(v, o[key], "\(what) \(key)")
                    }
                case "uiAhead":
                    let got = try uiAhead(file, try XCTUnwrap(c.args.days, what))
                    guard case .array(let want)? = c.answer else { XCTFail(what); continue }
                    XCTAssertEqual(got.count, want.count, what)
                    for (g, w) in zip(got, want) {
                        guard case .object(let o) = w else { XCTFail(what); continue }
                        XCTAssertEqual(.string(g.day), o["day"], what)
                        same(g.value, o["value"], "\(what) \(g.day)")
                    }
                default:
                    XCTFail("no such function: \(what)")
                }
                XCTAssertNil(c.error, "\(what) answered where the JavaScript throws")
            } catch let e as RatesError {
                XCTAssertEqual(c.error, e.status == 400 ? "range" : String(e.status), "\(what): \(e.message)")
            }
        }
    }

    /// Every UI the bank published from 2018-01-06 to 2026-12-04 (test/ui-bcu.json), from its first 5th on.
    func testUiAheadAnswersTheBanksDays() throws {
        let file = try JSONDecoder().decode(IpcFile.self, from: Self.read("data/ipc.json"))
        let rows = try XCTUnwrap(JSONSerialization.jsonObject(with: Self.read("test/ui-bcu.json")) as? [[Any]])
        let bank = Dictionary(rows.map { ($0[0] as! String, ($0[1] as! NSNumber).doubleValue) }, uniquingKeysWith: { a, _ in a })
        let first = UiDay(day: rows[0][0] as! String, value: (rows[0][1] as! NSNumber).doubleValue)
        let ahead = try uiAhead(file, [first])
        XCTAssertEqual(ahead.filter { bank[$0.day] != nil }.count, 3254)
        for d in ahead where bank[d.day] != nil { XCTAssertEqual(d.value, bank[d.day], d.day) }
        XCTAssertThrowsError(try uiAhead(file, [UiDay(day: "2026-02-29", value: 6.5)]))
        XCTAssertEqual(try uiAhead(file, [UiDay(day: "2026-11-04", value: 6.5)]), [])
    }

    /// The package's own file, as the client decodes it: plausible, and INE's figures as INE published them.
    func testThePackagesFile() throws {
        let file = try JSONDecoder().decode(IpcFile.self, from: Self.read("data/ipc.json"))
        XCTAssertTrue(IpcFile.plausible(file))
        XCTAssertEqual(file.from, ipcFrom)
        XCTAssertEqual(try ipcOn(file, "2022-10").index, 100)
        XCTAssertEqual(try ipcOn(file, "2026-11"), IpcMonth(month: "2026-11", index: 120.18978447, monthly: 0.3, yearToDate: 5.14, twelveMonths: 5.04))
        XCTAssertEqual(try ipcOn(file, "2022-12").twelveMonths, 8.29)
    }

    func testPlausible() throws {
        let good = Self.file(to: "2023-03")
        XCTAssertTrue(IpcFile.plausible(good))
        func with(_ change: (inout [String: Any]) -> Void) throws -> IpcFile {
            var o = try JSONSerialization.jsonObject(with: JSONEncoder().encode(good)) as! [String: Any]
            change(&o)
            return try JSONDecoder().decode(IpcFile.self, from: JSONSerialization.data(withJSONObject: o))
        }
        var months = good.months
        XCTAssertFalse(IpcFile.plausible(try with { $0["series"] = "CPI" }))
        XCTAssertFalse(IpcFile.plausible(try with { $0["fields"] = ["index", "twelveMonths", "monthly", "yearToDate"] }))
        XCTAssertFalse(IpcFile.plausible(try with { $0["to"] = "2023-04" }), "a month missing")
        XCTAssertFalse(IpcFile.plausible(try with { $0["from"] = "2022-11" }), "a month too many")
        XCTAssertFalse(IpcFile.plausible(try with { $0["base"] = "2022-11" }), "the base is not 100")
        XCTAssertFalse(IpcFile.plausible(try with { $0["to"] = "2023-3" }))
        months["2023-01"] = [0, nil, nil, nil]
        XCTAssertFalse(IpcFile.plausible(try with { $0["months"] = months }), "an index of zero")
        months["2023-01"] = [101, nil, nil]
        XCTAssertFalse(IpcFile.plausible(try with { $0["months"] = months }), "an entry too short")
        months["2023-01"] = [nil, 1, 1, 1]
        XCTAssertFalse(IpcFile.plausible(try with { $0["months"] = months }), "no index")
    }

    // MARK: The reader

    /// A file from October 2022 (index 100) to `to`, each month's index one more than the last's: plausible unless it
    /// names another `base`.
    static func fileJSON(to: String, from: String = "2022-10", base: String = "2022-10") -> String {
        let a = IpcFile.count(from), b = IpcFile.count(to), at = IpcFile.count("2022-10")
        let months = (a...b).map { #""\#(IpcFile.month($0))":[\#(100 + Double($0 - at)),0.5,null,\#(Double($0 - a) / 10)]"# }
        return #"{"series":"IPC","base":"\#(base)","from":"\#(from)","to":"\#(to)","fields":["index","monthly","yearToDate","twelveMonths"],"source":{"label":"Instituto Nacional de Estadística (INE)","href":"https://www.gub.uy/instituto-nacional-estadistica/indice-precios-consumo"},"changes":"test","months":{\#(months.joined(separator: ","))}}"#
    }

    static func file(to: String) -> IpcFile {
        try! JSONDecoder().decode(IpcFile.self, from: Data(fileJSON(to: to).utf8))
    }

    static let floating = Direct.floatingIpcURLs().map(\.absoluteString)
    static let pinned = Direct.ipcURLs().map(\.absoluteString)

    final class Asked: @unchecked Sendable { var urls: [String] = [] }

    /// Each copy's answer by its URL (404 for one not given), the URLs asked kept in order.
    func copies(_ asked: Asked, _ answers: @escaping (String) -> (Int, String)?) {
        Stub.answer = { req in
            let url = req.url?.absoluteString ?? ""
            asked.urls.append(url)
            return answers(url) ?? (404, "not found")
        }
    }

    /// A direct client's sources on Montevideo's `day` at noon: INE's month owed is the one before from the 6th on.
    func reader(_ clock: RatesClientTests.Clock, on day: String = "2026-12-10") -> Direct {
        clock.now = ISO8601DateFormatter().date(from: "\(day)T15:00:00Z")!
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Stub.self]
        return Direct(pairs: ["USD/UYU"], currencies: [], session: URLSession(configuration: config), now: { clock.now })
    }

    func testTheURLsAndTheMonthOwed() {
        XCTAssertEqual(Self.pinned, [
            "https://cdn.jsdelivr.net/npm/exchange-rates-uy@\(Direct.version)/data/ipc.json",
            "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/v\(Direct.version)/data/ipc.json",
        ])
        XCTAssertEqual(Self.floating, [
            "https://cdn.jsdelivr.net/npm/exchange-rates-uy@2/data/ipc.json",
            "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/main/data/ipc.json",
        ])
        let at = { ISO8601DateFormatter().date(from: $0)! }
        XCTAssertEqual(IpcFile.due(at("2026-12-06T03:00:00Z")), "2026-11", "the 6th at midnight in Montevideo")
        XCTAssertEqual(IpcFile.due(at("2026-12-06T02:59:59Z")), "2026-10", "still the 5th in Montevideo")
        XCTAssertEqual(IpcFile.due(at("2027-01-03T12:00:00Z")), "2026-11")
        XCTAssertEqual(IpcFile.due(at("2027-01-06T12:00:00Z")), "2026-12")
    }

    func testTheNewestReleasesFileWhenItHasTheMonthOwed() async throws {
        let asked = Asked(), clock = RatesClientTests.Clock()
        copies(asked) { $0 == Self.floating[0] ? (200, Self.fileJSON(to: "2026-11")) : nil }
        let d = reader(clock)
        let newest = try await d.ipc(month: nil)
        XCTAssertEqual(newest.asked, "2026-11")
        XCTAssertEqual(newest.month, "2026-11")
        XCTAssertEqual(newest.base, "2022-10")
        XCTAssertEqual(newest.index, 149)
        let later = try await d.ipc(month: "2027-02")
        XCTAssertEqual([later.asked, later.month], ["2027-02", "2026-11"], "a month not out yet: the newest, saying so")
        XCTAssertEqual(asked.urls, [Self.floating[0]], "read once, kept")
    }

    func testALaggingCopyReadsMain() async throws {
        let asked = Asked(), clock = RatesClientTests.Clock()
        copies(asked) { url in
            if url == Self.floating[0] { return (200, Self.fileJSON(to: "2026-10")) }
            if url == Self.floating[1] { return (200, Self.fileJSON(to: "2026-11")) }
            return nil
        }
        let ipc = try await reader(clock).ipc(month: nil)
        XCTAssertEqual(ipc.month, "2026-11")
        XCTAssertEqual(asked.urls, Self.floating)

        // Both lag: the newer of the two, and not this version's.
        let both = Asked()
        copies(both) { url in
            if url == Self.floating[0] { return (200, Self.fileJSON(to: "2026-09")) }
            if url == Self.floating[1] { return (200, Self.fileJSON(to: "2026-08")) }
            return (200, Self.fileJSON(to: "2026-11"))
        }
        let lagging = try await reader(clock).ipc(month: nil)
        XCTAssertEqual(lagging.month, "2026-09")
        XCTAssertEqual(both.urls, Self.floating)
    }

    func testThisVersionsCopyOnlyWhenNeitherFloatingCopyGivesAFile() async throws {
        let asked = Asked(), clock = RatesClientTests.Clock()
        copies(asked) { url in
            if url == Self.floating[0] { return (503, "") }
            if url == Self.floating[1] { return (200, Self.fileJSON(to: "2026-11", base: "2022-11")) }
            if url == Self.pinned[1] { return (200, Self.fileJSON(to: "2026-10")) }
            return nil
        }
        let ipc = try await reader(clock).ipc(month: nil)
        XCTAssertEqual(ipc.month, "2026-10", "main's is not plausible (its base is not 100): this version's, though it lags")
        XCTAssertEqual(asked.urls, Self.floating + Self.pinned)
    }

    func testAbsentAndFailedAreAskedAgainAfterAMinute() async throws {
        let asked = Asked(), clock = RatesClientTests.Clock()
        copies(asked) { _ in nil }
        let d = reader(clock)
        for _ in 0..<2 {
            do {
                _ = try await d.ipc(month: nil)
                XCTFail("no copy has the file")
            } catch let e as RatesError {
                XCTAssertEqual(e.status, 502)
                XCTAssertEqual(e.message, "no IPC file is published where it is read")
            }
        }
        XCTAssertEqual(asked.urls, Self.floating + Self.pinned, "not again within the minute")
        clock.now += 61
        copies(asked) { $0 == Self.pinned[0] ? (500, "") : nil }
        do {
            _ = try await d.ipcHistory(from: nil, to: nil)
            XCTFail("no copy could be read")
        } catch let e as RatesError {
            XCTAssertEqual(e.status, 502)
            XCTAssertEqual(e.message, "the IPC file could not be read")
        }
        XCTAssertEqual(asked.urls.count, 8)
    }

    func testStaleAfterSixHoursAndKeptWhenTheReadAgainFails() async throws {
        let asked = Asked(), clock = RatesClientTests.Clock()
        copies(asked) { $0 == Self.floating[0] ? (200, Self.fileJSON(to: "2026-11")) : nil }
        let d = reader(clock)
        _ = try await d.ipc(month: nil)
        clock.now += 5 * 3600
        _ = try await d.ipc(month: nil)
        XCTAssertEqual(asked.urls.count, 1, "kept six hours")
        clock.now += 3600 + 1
        copies(asked) { _ in (503, "") }
        let offline = try await d.ipc(month: nil)
        XCTAssertEqual(offline.month, "2026-11", "a read again that fails keeps the file it had")
        XCTAssertEqual(asked.urls.count, 5)
        _ = try await d.ipc(month: nil)
        XCTAssertEqual(asked.urls.count, 5, "not again within the minute")
        clock.now += 61
        copies(asked) { $0 == Self.floating[0] ? (200, Self.fileJSON(to: "2026-12")) : nil }
        let later = try await d.ipc(month: nil)
        XCTAssertEqual(later.month, "2026-12")
        XCTAssertEqual(asked.urls.count, 6)
    }

    func testHistoryAndAdjustFromOneFile() async throws {
        let asked = Asked(), clock = RatesClientTests.Clock()
        copies(asked) { $0 == Self.floating[0] ? (200, Self.fileJSON(to: "2026-11")) : nil }
        let d = reader(clock)
        let year = try await d.ipcHistory(from: nil, to: nil)
        XCTAssertEqual(year.map(\.month).first, "2025-12")
        XCTAssertEqual(year.map(\.month).last, "2026-11")
        XCTAssertEqual(year.count, 12)
        let start = try await d.ipcHistory(from: nil, to: "2022-12")
        XCTAssertEqual(start.map(\.month), ["2022-10", "2022-11", "2022-12"], "no further back than the file")
        let span = try await d.ipcHistory(from: "2026-10", to: "2027-05")
        XCTAssertEqual(span.map(\.month), ["2026-10", "2026-11"])
        let none = try await d.ipcHistory(from: "2026-11", to: "2026-10")
        XCTAssertEqual(none, [])
        let up = try await d.adjust(1000, from: "2022-10", to: nil)
        XCTAssertEqual(up, Adjustment(amount: 1000, from: "2022-10", to: "2026-11", base: "2022-10", factor: 149 / 100, inflation: (149 / 100 - 1) * 100, result: 1000 * (149 / 100)))
        let down = try await d.adjust(1490, from: "2026-11", to: "2022-10")
        XCTAssertEqual(down.factor, 100 / 149)
        XCTAssertEqual(down.result, 1490 * (100 / 149))
        for (from, status) in [("2026-12", 404), ("1937-06", 404), ("2026-1", 400), ("2026-11-01", 400), ("2026-13", 400)] {
            do {
                _ = try await d.adjust(1, from: from, to: nil)
                XCTFail(from)
            } catch let e as RatesError {
                XCTAssertEqual(e.status, status, "\(from): \(e.message)")
            }
        }
        XCTAssertEqual(asked.urls, [Self.floating[0]])
    }

    func testAServerClientReadsTheIpcItself() async throws {
        let asked = Asked()
        copies(asked) { url in
            if url.hasPrefix("https://rates.example/") { return (410, #"{"error":"no IPC here"}"#) }
            return url.hasPrefix("https://cdn.jsdelivr.net/npm/exchange-rates-uy@2/") ? (200, Self.fileJSON(to: "2026-11")) : (200, Self.fileJSON(to: "2026-10"))
        }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Stub.self]
        let rates = RatesClient(baseURL: URL(string: "https://rates.example/api")!, key: "app-key", session: URLSession(configuration: config))
        let ipc = try await rates.ipc(month: "2024-03")
        XCTAssertEqual(ipc.month, "2024-03")
        XCTAssertEqual(ipc.index, 117)
        let adjusted = try await rates.adjust(100, from: "2022-10", to: "2023-10")
        XCTAssertEqual(adjusted.result, 100 * (112 / 100))
        let two = try await rates.ipcHistory(from: "2023-01", to: "2023-02")
        XCTAssertEqual(two.map(\.index), [103, 104])
        XCTAssertFalse(asked.urls.isEmpty)
        XCTAssertEqual(asked.urls.filter { $0.hasPrefix("https://rates.example/") }, [], "never asked of the server")
    }
}
