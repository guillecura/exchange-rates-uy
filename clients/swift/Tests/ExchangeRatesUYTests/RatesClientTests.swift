import XCTest
@testable import ExchangeRatesUY

/// Answers every request from a function, so the client is tested against the server's real shapes.
final class Stub: URLProtocol {
    nonisolated(unsafe) static var answer: (URLRequest) -> (Int, String) = { _ in (404, "{}") }
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let (status, body) = Stub.answer(request)
        client?.urlProtocol(self, didReceive: HTTPURLResponse(url: request.url!, statusCode: status, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

final class RatesClientTests: XCTestCase {
    func client(key: String? = "app-key") -> RatesClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Stub.self]
        return RatesClient(baseURL: URL(string: "https://rates.example/api")!, key: key, session: URLSession(configuration: config))
    }

    func testOfficialWithTheKey() async throws {
        Stub.answer = { req in
            XCTAssertEqual(req.url?.absoluteString, "https://rates.example/api/official?date=2026-11-25")
            XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer app-key")
            return (200, #"{"date":"2026-11-25","day":"2026-11-24","perLocal":{"UYU":{"buy":1,"sell":1},"USD":{"buy":39.5,"sell":41.9}},"published":{},"quote":"UYU","source":"https://www.bcu.gub.uy"}"#)
        }
        let bank = try await client().official(date: "2026-11-25")
        XCTAssertEqual(bank.perLocal["USD"], Spread(buy: 39.5, sell: 41.9))
    }

    /// Every URL asked for, and whether any went to the server.
    final class Asked: @unchecked Sendable {
        var urls: [String] = []
        var server: [String] { urls.filter { $0.hasPrefix("https://rates.example/") } }
    }

    /// The sources (`sources()`), and the server's /pairs and /convert as a 2.0 server answers them: no market.
    func serverAndSources(_ asked: Asked, market: Bool = true) {
        sources()
        let read = Stub.answer
        Stub.answer = { req in
            let url = req.url?.absoluteString ?? ""
            asked.urls.append(url)
            if req.url?.host == "rates.example" {
                if req.url?.path == "/api/pairs" {
                    return (200, #"{"date":"2026-11-25","pairs":[{"pair":"USD/UYU","base":"USD","quote":"UYU","favourite":true,"official":{"day":"2026-11-24","buy":39.5,"sell":41.9}},{"pair":"EUR/JPY","base":"EUR","quote":"JPY","favourite":false,"official":null}]}"#)
                }
                if req.url?.path == "/api/convert" {
                    return (200, #"{"amount":100,"from":"USD","to":"UYU","date":"2026-11-25","day":"2026-11-24","source":"official","side":"buy","rate":39.5,"result":3950}"#)
                }
                return (410, #"{"error":"the market is not served here"}"#)
            }
            if req.url?.host == "open.er-api.com", !market { return (500, "") }
            return read(req)
        }
    }

    func testMarketAndPesosPerUnitReadByTheClient() async throws {
        let asked = Asked()
        serverAndSources(asked)
        let market = try await client().market()
        XCTAssertEqual(market.perLocal()["USD"], 40.5)
        XCTAssertEqual(market.perLocal()["EUR"]!, 40.5 / 0.86, accuracy: 1e-9)
        XCTAssertEqual(market.credit.label, "Rates By Exchange Rate API")
        XCTAssertEqual(market.source, "live")
        let past = try await client().market(date: "2026-11-22")
        XCTAssertEqual(past.source, "past")
        XCTAssertEqual(past.credit.label, "exchange-rates-uy")
        XCTAssertEqual(asked.server, [], "the market is never asked of the server")
    }

    func testPairsMergeTheServersOfficialWithTheClientsMarket() async throws {
        let asked = Asked()
        serverAndSources(asked)
        let pairs = try await client().pairs(date: "2026-11-25")
        XCTAssertEqual(pairs.map(\.pair), ["USD/UYU", "EUR/JPY"])
        XCTAssertEqual(pairs[0].official, OfficialRate(day: "2026-11-24", buy: 39.5, sell: 41.9))
        XCTAssertNil(pairs[1].official)
        XCTAssertFalse(pairs[1].favourite)
        XCTAssertEqual(asked.server, ["https://rates.example/api/pairs?date=2026-11-25"])
        // The 25th is before today, so the market's table is the archive's (or ExchangeRate-API's from its own day on).
        let m = try await client().market(date: "2026-11-25")
        XCTAssertEqual(pairs[0].market, MarketRate(day: m.day, rate: Direct.marketCross(m.perUsd, "USD", "UYU")!))
        XCTAssertEqual(pairs[1].market?.rate ?? 0, Direct.marketCross(m.perUsd, "EUR", "JPY") ?? 0, accuracy: 1e-9)
    }

    func testPairsWithoutTheMarketWhenItCannotBeRead() async throws {
        let asked = Asked()
        serverAndSources(asked, market: false)
        let pairs = try await client().pairs()
        XCTAssertEqual(pairs.map(\.pair), ["USD/UYU", "EUR/JPY"])
        XCTAssertEqual(pairs[0].official?.sell, 41.9)
        XCTAssertEqual(pairs.map(\.market), [nil, nil])
    }

    func testConvertAndHistoryAtTheMarketAskNothingOfTheServer() async throws {
        let asked = Asked()
        serverAndSources(asked)
        let rates = client()
        let market = try await rates.convert(1, from: "eur", to: "jpy")
        XCTAssertEqual(market.rate, 155 / 0.86, accuracy: 1e-9)
        XCTAssertEqual(market.source, "market")
        XCTAssertNil(market.side)
        let days = try await rates.history("USD/UYU", from: "2026-11-21", to: "2026-11-24", source: .market)
        XCTAssertEqual(days.map(\.day), ["2026-11-21", "2026-11-22", "2026-11-23"])
        XCTAssertEqual(days.map(\.buy), [40, 40, 40.5])
        XCTAssertEqual(days.map(\.source), ["past", "past", "live"])
        XCTAssertEqual(asked.server, [])
        XCTAssertFalse(asked.urls.isEmpty, "the sources were read")
    }

    func testConvertAtTheBanksRateAsksTheServer() async throws {
        let asked = Asked()
        serverAndSources(asked)
        let official = try await client().convert(100, from: "USD", to: "UYU", date: "2026-11-25", source: .official, side: .buy)
        XCTAssertEqual(official.result, 3950)
        XCTAssertEqual(asked.urls, ["https://rates.example/api/convert?amount=100.0&date=2026-11-25&from=USD&side=buy&source=official&to=UYU"])
    }

    func testHistoryPath() async throws {
        Stub.answer = { req in
            XCTAssertEqual(req.url?.path, "/api/pairs/USD-UYU/history")
            XCTAssertEqual(req.url?.query, "from=2026-11-01", "the bank's history: no source asked")
            return (200, #"{"days":[{"day":"2026-11-24","buy":39.5,"sell":41.9}]}"#)
        }
        let days = try await client().history("usd/uyu", from: "2026-11-01")
        XCTAssertEqual(days.map(\.day), ["2026-11-24"])
    }

    func testTheServersErrors() async {
        Stub.answer = { _ in (403, #"{"error":"this API is for its allowed sites and keys"}"#) }
        do {
            _ = try await client(key: nil).pairs()
            XCTFail("a 403 throws")
        } catch let e as RatesError {
            XCTAssertEqual(e.status, 403)
            XCTAssertEqual(e.message, "this API is for its allowed sites and keys")
        } catch {
            XCTFail("\(error)")
        }
    }

    func direct() -> RatesClient {
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Stub.self]
        return RatesClient(pairs: ["USD/UYU", "EUR/USD"], session: URLSession(configuration: config))
    }

    static let bcu = """
    <Envelope><status>1</status>\
    <datoscotizaciones.dato><Fecha>2026-11-24</Fecha><Moneda>2225</Moneda><TCC>39.5</TCC><TCV>41.9</TCV></datoscotizaciones.dato>\
    <datoscotizaciones.dato><Fecha>2026-11-24</Fecha><Moneda>1111</Moneda><TCC>44</TCC><TCV>47</TCV><ArbAct>1.16</ArbAct></datoscotizaciones.dato></Envelope>
    """

    func sources() {
        Stub.answer = { req in
            if req.url?.host == "cotizaciones.bcu.gub.uy" { return (200, RatesClientTests.bcu) }
            if let url = req.url?.absoluteString, let r = url.range(of: #"/data/market/\d{4}-\d{2}\.json$"#, options: .regularExpression) {
                let month = String(url[r].dropFirst("/data/market/".count).prefix(7))
                let days = (1...28).map { #""\#(month)-\#(String(format: "%02d", $0))":{"UYU":40,"EUR":0.9}"# }.joined(separator: ",")
                return month >= "2024-03" ? (200, #"{"base":"USD","month":"\#(month)","days":{\#(days)}}"#) : (404, "{}")
            }
            return (200, #"{"result":"success","time_last_update_unix":1795478551,"rates":{"USD":1,"UYU":40.5,"EUR":0.86,"JPY":155}}"#)
        }
    }

    func testDirectOfficialAndPairs() async throws {
        sources()
        let rates = direct()
        XCTAssertNil(rates.baseURL)
        let bank = try await rates.official(date: "2026-11-25")
        XCTAssertEqual(bank.day, "2026-11-24")
        XCTAssertEqual(bank.perLocal["USD"], Spread(buy: 39.5, sell: 41.9))
        let pairs = try await rates.pairs()
        XCTAssertEqual(pairs.map(\.pair), ["USD/UYU", "EUR/USD"])
        XCTAssertEqual(pairs[1].official?.buy, 1.16, "the bank's published EUR/USD wins")
        XCTAssertEqual(pairs[0].market?.rate, 40.5)
    }

    func testDirectConvertAndHistory() async throws {
        sources()
        let rates = direct()
        let official = try await rates.convert(100, from: "USD", to: "UYU", date: "2026-11-25", source: .official)
        XCTAssertEqual(official.result, 4190, accuracy: 1e-9)
        let market = try await rates.convert(1, from: "EUR", to: "JPY")
        XCTAssertEqual(market.rate, 155 / 0.86, accuracy: 1e-9)
        let days = try await rates.history("USD/UYU", from: "2026-11-20", to: "2026-11-25")
        XCTAssertEqual(days.map(\.day), ["2026-11-24"])
        let marketDays = try await rates.history("USD/UYU", from: "2026-11-21", to: "2026-11-24", source: .market)
        XCTAssertEqual(marketDays.map(\.day), ["2026-11-21", "2026-11-22", "2026-11-23"])
        XCTAssertEqual(marketDays.map(\.buy), [40, 40, 40.5])
        XCTAssertEqual(marketDays.map(\.source), ["past", "past", "live"])
        let past = try await rates.market(date: "2026-11-22")
        XCTAssertEqual(past.source, "past")
        XCTAssertEqual(past.perUsd["USD"], 1)
        XCTAssertEqual(past.credit.label, "exchange-rates-uy")
        do {
            _ = try await rates.market(date: "2020-01-01")
            XCTFail("before the dataset begins")
        } catch let e as RatesError {
            XCTAssertEqual(e.status, 404)
        }
        let currencies = try await rates.currencies(lang: "es")
        XCTAssertEqual(currencies.map(\.iso), ["USD", "UYU", "EUR"])
    }

    func testTheArchiveAtThisVersion() {
        XCTAssertEqual(Direct.archiveURLs("2026-11").map(\.absoluteString), [
            "https://cdn.jsdelivr.net/npm/exchange-rates-uy@\(Direct.version)/data/market/2026-11.json",
            "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/v\(Direct.version)/data/market/2026-11.json",
        ])
        XCTAssertTrue(Direct.plausible(["USD": 1, "UYU": 40, "EUR": 0.9]))
        XCTAssertFalse(Direct.plausible(["USD": 1, "EUR": 0.9]), "no peso")
        XCTAssertFalse(Direct.plausible(["UYU": 40, "EUR": -0.9]))
        XCTAssertFalse(Direct.plausible(["UYU": 40, "EUR": .infinity]))
        XCTAssertFalse(Direct.plausible(["UYU": 40, "EUR": .nan]))
        XCTAssertFalse(Direct.plausible(["UYU": 40, "USD": 2]))
        XCTAssertFalse(Direct.plausible(["UYU": 40, "eur": 0.9]))
    }

    func testAnImplausiblePastDayCountsAsMissing() async throws {
        var asked: [String] = []
        Stub.answer = { req in
            if let url = req.url?.absoluteString, url.contains("/data/market/") {
                asked.append(url)
                return (200, #"{"base":"USD","month":"2026-11","days":{"2026-11-20":{"USD":1,"UYU":40.2,"EUR":0.9},"2026-11-21":{"USD":1,"EUR":0.9},"2026-11-22":{"USD":1,"UYU":40.22,"EUR":-0.9}}}"#)
            }
            return (200, #"{"result":"success","time_last_update_unix":1795478551,"rates":{"USD":1,"UYU":40.5,"EUR":0.86}}"#)
        }
        let rates = direct()
        let past = try await rates.market(date: "2026-11-22")
        XCTAssertEqual(past.day, "2026-11-20", "the 22nd has a negative, the 21st no peso: the 20th answers")
        XCTAssertEqual(past.perUsd["UYU"], 40.2)
        XCTAssertEqual(asked, [Direct.archiveURLs("2026-11")[0], Direct.floatingArchiveURLs("2026-11")[0]].map(\.absoluteString),
                       "this version's copy, then the newest release's for the days it does not believe: each read once")
    }

    func testAMonthThisVersionLacksComesFromTheNewestRelease() async throws {
        var asked: [String] = []
        Stub.answer = { req in
            if let url = req.url?.absoluteString, url.contains("/data/market/") {
                asked.append(url)
                if url.contains("@\(Direct.version)/") || url.contains("/v\(Direct.version)/") { return (404, "not found") }
                return (200, #"{"base":"USD","month":"2026-10","days":{"2026-10-19":{"USD":1,"UYU":40.19},"2026-10-20":{"USD":1,"UYU":40.2,"EUR":-1}}}"#)
            }
            return (200, #"{"result":"success","time_last_update_unix":1795478551,"rates":{"USD":1,"UYU":40.5,"EUR":0.86}}"#)
        }
        let rates = direct()
        let past = try await rates.market(date: "2026-10-20")
        XCTAssertEqual(past.day, "2026-10-19", "the newest release's copy, each day still only plausible")
        XCTAssertEqual(past.perUsd["UYU"], 40.19)
        XCTAssertEqual(asked, (Direct.archiveURLs("2026-10") + Direct.floatingArchiveURLs("2026-10").prefix(1)).map(\.absoluteString))
        XCTAssertEqual(Direct.floatingArchiveURLs("2026-10").map(\.absoluteString), [
            "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/main/data/market/2026-10.json",
            "https://cdn.jsdelivr.net/npm/exchange-rates-uy@2/data/market/2026-10.json",
        ], "the repository's main first (it gains yesterday every day), then the newest release's")
    }

    func testTheRepositorysMainIsReadBeforeTheNewestRelease() async throws {
        let main = "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/main/"
        let npm = "https://cdn.jsdelivr.net/npm/exchange-rates-uy@2/"
        var asked: [String] = []
        var mainHas: Int? = 20  // main's last day; nil: main down (503); 0: main has no such month (404)
        Stub.answer = { req in
            if let url = req.url?.absoluteString, url.contains("/data/market/") {
                asked.append(url)
                // This version's October and @2 (the last release) up to the 9th; main up to yesterday, or down, or a 404.
                var last = 9
                if url.hasPrefix(main) {
                    guard let m = mainHas else { return (503, "") }
                    if m == 0 { return (404, "not found") }
                    last = m
                }
                let days = (1...last).map { d in #""2026-10-\#(String(format: "%02d", d))":{"USD":1,"UYU":\#(40 + Double(d) / 100)}"# }
                return (200, #"{"base":"USD","month":"2026-10","days":{\#(days.joined(separator: ","))}}"#)
            }
            return (200, #"{"result":"success","time_last_update_unix":1795478551,"rates":{"USD":1,"UYU":40.5,"EUR":0.86}}"#)
        }
        let up = try await direct().market(date: "2026-10-20")
        XCTAssertEqual(up.day, "2026-10-20", "yesterday, from main")
        XCTAssertEqual(asked, [Direct.archiveURLs("2026-10")[0], Direct.floatingArchiveURLs("2026-10")[0]].map(\.absoluteString))
        XCTAssertFalse(asked.contains { $0.hasPrefix(npm) }, "@2 never asked while main answers")

        asked = []
        mainHas = nil
        let down = try await direct().market(date: "2026-10-12")
        XCTAssertEqual(down.day, "2026-10-09", "main down: @2 answers, its last day within a week")
        XCTAssertEqual(asked, ([Direct.archiveURLs("2026-10")[0]] + Direct.floatingArchiveURLs("2026-10")).map(\.absoluteString), "main, then @2, each once")

        asked = []
        mainHas = 0
        let none = try await direct().market(date: "2026-10-12")
        XCTAssertEqual(none.day, "2026-10-09", "main without the month: @2 all the same")
        XCTAssertEqual(Array(asked.dropFirst()), Direct.floatingArchiveURLs("2026-10").map(\.absoluteString))
    }

    func testADayThisVersionsMonthLacksComesFromTheNewestReleasesCopyOfIt() async throws {
        var asked: [String] = []
        Stub.answer = { req in
            if let url = req.url?.absoluteString, url.contains("/data/market/") {
                asked.append(url)
                // This version's October was cut on the 9th; the newest release's has the whole month (the 20th not plausible).
                let own = url.contains("@\(Direct.version)/") || url.contains("/v\(Direct.version)/")
                let days = (1...(own ? 9 : 31)).map { d in
                    #""2026-10-\#(String(format: "%02d", d))":{"USD":1,"UYU":\#(40 + Double(d) / 100),"EUR":\#(d == 20 ? -1 : 0.9)}"#
                }.joined(separator: ",")
                return (200, #"{"base":"USD","month":"2026-10","days":{\#(days)}}"#)
            }
            return (200, #"{"result":"success","time_last_update_unix":1795478551,"rates":{"USD":1,"UYU":40.5,"EUR":0.86}}"#)
        }
        let rates = direct()
        let late = try await rates.market(date: "2026-10-20")
        XCTAssertEqual(late.day, "2026-10-19", "the 20th is not plausible: the newest release's 19th")
        XCTAssertEqual(late.perUsd["UYU"]!, 40.19, accuracy: 1e-9)
        let last = try await rates.market(date: "2026-10-31")
        XCTAssertEqual(last.day, "2026-10-31")
        let early = try await rates.market(date: "2026-10-05")
        XCTAssertEqual(early.perUsd["UYU"]!, 40.05, accuracy: 1e-9, "a day this version has: its own")
        XCTAssertEqual(asked, [Direct.archiveURLs("2026-10")[0], Direct.floatingArchiveURLs("2026-10")[0]].map(\.absoluteString), "each copy read once")
    }

    final class Clock: @unchecked Sendable { var now = Date() }

    func testAMonthReadAgainThatCannotBeReadKeepsItsDays() async throws {
        var asked: [String] = []
        var down = false
        Stub.answer = { req in
            if let url = req.url?.absoluteString, url.contains("/data/market/") {
                asked.append(url)
                if down { return (503, "") }
                return (200, #"{"base":"USD","month":"2025-12","days":{"2025-12-09":{"USD":1,"UYU":40.09},"2025-12-11":{"USD":1,"UYU":40.11}}}"#)
            }
            return (200, #"{"result":"success","time_last_update_unix":1795478551,"rates":{"USD":1,"UYU":40.5,"EUR":0.86}}"#)
        }
        let clock = Clock()
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [Stub.self]
        let d = Direct(pairs: ["USD/UYU"], currencies: [], session: URLSession(configuration: config), now: { clock.now })
        let first = try await d.market(date: "2025-12-11")
        XCTAssertEqual(first.perUsd["UYU"], 40.11)
        XCTAssertEqual(asked.count, 1)
        // Seven hours on, offline: the 10th (not in the month) reads it again, which fails; its days still answer.
        clock.now += 7 * 3600
        down = true
        let offline = try await d.market(date: "2025-12-10")
        XCTAssertEqual(offline.day, "2025-12-09")
        XCTAssertEqual(asked.count, 5, "this version's two and the newest release's two, once")
        let kept = try await d.market(date: "2025-12-11")
        XCTAssertEqual(kept.perUsd["UYU"], 40.11)
        let again = try await d.market(date: "2025-12-10")
        XCTAssertEqual(again.day, "2025-12-09")
        XCTAssertEqual(asked.count, 5, "not again within the minute")
        clock.now += 61
        down = false
        let later = try await d.market(date: "2025-12-10")
        XCTAssertEqual(later.day, "2025-12-09")
        XCTAssertEqual(asked.count, 7, "a minute later, read again")
    }

    func testAMonthNoCopyHasIsAskedForOnceAMinute() async throws {
        var asked: [String] = []
        Stub.answer = { req in
            if let url = req.url?.absoluteString, url.contains("/data/market/") {
                asked.append(url)
                return (404, "not found")
            }
            return (200, #"{"result":"success","time_last_update_unix":1795478551,"rates":{"USD":1,"UYU":40.5,"EUR":0.86}}"#)
        }
        let rates = direct()
        for date in ["2026-10-20", "2026-10-21"] {
            do {
                _ = try await rates.market(date: date)
                XCTFail("no copy has October")
            } catch let e as RatesError {
                XCTAssertEqual(e.status, 404)
            }
        }
        // A week walked back twice, all in October: its four URLs once, not once a day.
        XCTAssertEqual(asked, (Direct.archiveURLs("2026-10") + Direct.floatingArchiveURLs("2026-10")).map(\.absoluteString))
        let days = try await rates.history("USD/UYU", from: "2026-10-01", to: "2026-10-31", source: .market)
        XCTAssertEqual(days, [])
        XCTAssertEqual(asked.count, 8, "September once more, October still remembered")
    }

    func testTheBanksUnitsAloneAreNoWorkingDay() {
        let one = Spread(buy: 6.4, sell: 6.4)
        let saturday = Direct.Reading(day: "2026-11-28", perLocal: ["UYU": Spread(buy: 1, sell: 1), "UI": one], published: [:])
        let friday = Direct.Reading(day: "2026-11-27", perLocal: ["UYU": Spread(buy: 1, sell: 1), "UI": one, "USD": Spread(buy: 40.1, sell: 40.1)], published: [:])
        XCTAssertFalse(Direct.isWorking(saturday, ["USD", "UYU", "UI"]))
        XCTAssertTrue(Direct.isWorking(friday, ["USD", "UYU", "UI"]))
        XCTAssertTrue(Direct.isWorking(saturday, ["UI", "UYU"]), "the unit alone: its own day")
        XCTAssertEqual(Direct.bcuCodes["UI"], 9800)
    }
}
