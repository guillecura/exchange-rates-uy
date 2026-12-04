import Foundation

/// Exchange rates the same way in two modes, like the package's JavaScript and Kotlin clients:
///
/// - With a server, `RatesClient(baseURL:key:)` asks an exchange-rates-uy server (github.com/guillecura/exchange-rates-uy)
///   for the bank's rates, its history and the pairs: yours, or one whose key you were given.
/// - Without one, `RatesClient(pairs:)` reads the sources itself, the BCU and ExchangeRate-API, with the same arithmetic
///   (`Direct.swift`).
///
/// The market is always read by the client, with a server or without one, because ExchangeRate-API's terms let no server
/// hand its figures on: its table for today, and the package's archive (`data/market`, CC0) for a day gone by, back to
/// 2 March 2024. Show its credit (`market.credit`) beside its figures. So is the IPC, INE's inflation (`ipc`,
/// `ipcHistory`, `adjust`): the package's `data/ipc.json` as its newest release ships it, kept in memory.
///
///     let rates = RatesClient(baseURL: URL(string: "https://your-server/api")!, key: "…")
///     let alone = RatesClient(pairs: ["USD/UYU", "EUR/UYU"])
///     let bank = try await rates.official()          // the BCU's pesos per unit, buying and selling
///     let usd = try await rates.history("USD/UYU", from: "2026-01-01")
///
/// A key in a phone app can be read out of it: it says which app is asking, it does not protect the server.
public struct RatesClient: Sendable {
    enum Mode: Sendable {
        /// The server, and the market read beside it (a `Direct` used for the market only).
        case server(URL, key: String?, market: Direct)
        case direct(Direct)
    }

    let mode: Mode
    let session: URLSession

    /// On a server: its API's address (`…/api` included) and, when it asks for one, this app's key.
    public init(baseURL: URL, key: String? = nil, session: URLSession = .shared) {
        mode = .server(baseURL, key: key, market: Direct(pairs: [], currencies: [], session: session))
        self.session = session
    }

    /// Without a server: the pairs `pairs()` answers and any more currencies to read from the BCU.
    public init(pairs: [String] = ["USD/UYU", "EUR/UYU", "ARS/UYU", "BRL/UYU"], currencies: [String] = [], session: URLSession = .shared) {
        mode = .direct(Direct(pairs: pairs, currencies: currencies, session: session))
        self.session = session
    }

    /// The server's address, or nil without one.
    public var baseURL: URL? {
        if case .server(let url, _, _) = mode { return url }
        return nil
    }

    /// Where the market is read: the client itself in both modes.
    var marketReader: Direct {
        switch mode {
        case .server(_, _, let market): return market
        case .direct(let d): return d
        }
    }

    /// The bank's reading on `date` (YYYY-MM-DD, the last on or before it; today by default).
    public func official(date: String? = nil) async throws -> Official {
        if case .direct(let d) = mode { return try await d.official(date: date) }
        return try await call("official", ["date": date])
    }

    /// The market's table on `date` (the last on or before it; today by default), back to 2 March 2024. Read by the
    /// client itself, with a server too: never asked of the server. Show `credit` beside its figures.
    public func market(date: String? = nil) async throws -> Market {
        try await marketReader.market(date: date)
    }

    /// The pairs, each with both rates, on `date`. With a server, the server's pairs and the bank's rates, and the
    /// market's read by the client itself (nil for every pair when it cannot be read).
    public func pairs(date: String? = nil) async throws -> [PairRate] {
        if case .direct(let d) = mode { return try await d.pairs(date: date) }
        async let kept: PairsAnswer = call("pairs", ["date": date])
        async let table = try? market(date: date)
        let (answer, m) = try await (kept, table)
        return answer.pairs.map { p in
            let rate = m.flatMap { Direct.marketCross($0.perUsd, p.base, p.quote) }
            return PairRate(
                pair: p.pair, base: p.base, quote: p.quote, favourite: p.favourite, official: p.official,
                market: rate.flatMap { r in m.map { MarketRate(day: $0.day, rate: r) } }
            )
        }
    }

    /// The currencies, named in `lang`.
    public func currencies(lang: String? = nil) async throws -> [Currency] {
        if case .direct(let d) = mode { return d.currencies(lang: lang ?? "en") }
        let answer: CurrenciesAnswer = try await call("currencies", ["lang": lang])
        return answer.currencies
    }

    /// One pair (`USD/UYU`), day by day, from one source. At most ten years per call. The market's is read by the client
    /// itself, with a server too; the bank's is the server's when there is one.
    public func history(_ pair: String, from: String? = nil, to: String? = nil, source: Source = .official) async throws -> [HistoryDay] {
        if source == .market { return try await marketReader.history(pair, from: from, to: to, source: .market) }
        if case .direct(let d) = mode { return try await d.history(pair, from: from, to: to, source: source) }
        let path = "pairs/\(pair.uppercased().replacingOccurrences(of: "/", with: "-"))/history"
        let answer: HistoryAnswer = try await call(path, ["from": from, "to": to])
        return answer.days
    }

    /// An amount in another currency. At the market's rate (the default), read by the client itself, with a server too;
    /// at the bank's, the server's when there is one.
    public func convert(_ amount: Double, from: String, to: String, date: String? = nil, source: Source = .market, side: Side? = nil) async throws -> Conversion {
        if source == .market { return try await marketReader.convert(amount, from: from, to: to, date: date, source: .market, side: side ?? .sell) }
        if case .direct(let d) = mode { return try await d.convert(amount, from: from, to: to, date: date, source: source, side: side ?? .sell) }
        return try await call("convert", [
            "amount": String(amount), "from": from, "to": to, "date": date, "source": Source.official.rawValue, "side": side?.rawValue,
        ])
    }

    /// INE's IPC for `month` (`YYYY-MM`; the newest by default, and the newest for a month not out yet: `month` in the
    /// answer says which): the index and INE's changes. Read by the client from the package's file, with a server too:
    /// never asked of the server.
    public func ipc(month: String? = nil) async throws -> Ipc {
        try await marketReader.ipc(month: month)
    }

    /// The IPC month by month, from `from` to `to` (the newest by default, and no later), both included: the twelve
    /// months up to `to` unless told.
    public func ipcHistory(from: String? = nil, to: String? = nil) async throws -> [IpcMonth] {
        try await marketReader.ipcHistory(from: from, to: to)
    }

    /// `amount` of `from`'s pesos (`YYYY-MM`) in `to`'s (the newest month by default, and no later): the amount times
    /// the index of `to` over `from`'s. `from` after `to` is allowed (a factor below one).
    public func adjust(_ amount: Double, from: String, to: String? = nil) async throws -> Adjustment {
        try await marketReader.adjust(amount, from: from, to: to)
    }

    func call<T: Decodable>(_ path: String, _ query: [String: String?]) async throws -> T {
        guard case .server(let baseURL, let key, _) = mode else { throw RatesError(status: 0, message: "no server") }
        var parts = URLComponents(url: baseURL.appendingPathComponent(path), resolvingAgainstBaseURL: false)!
        let items = query.compactMap { key, value in value.map { URLQueryItem(name: key, value: $0) } }.sorted { $0.name < $1.name }
        parts.queryItems = items.isEmpty ? nil : items
        var request = URLRequest(url: parts.url!)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let key { request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization") }
        let (data, response) = try await session.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        guard (200..<300).contains(status) else {
            throw RatesError(status: status, message: (try? JSONDecoder().decode(Failure.self, from: data))?.error ?? "HTTP \(status)")
        }
        return try JSONDecoder().decode(T.self, from: data)
    }
}

private struct PairsAnswer: Decodable { let pairs: [PairRate] }
private struct CurrenciesAnswer: Decodable { let currencies: [Currency] }
private struct HistoryAnswer: Decodable { let days: [HistoryDay] }

/// The server's answer when it refuses: `{ "error": "…" }`.
private struct Failure: Decodable {
    let error: String
}
