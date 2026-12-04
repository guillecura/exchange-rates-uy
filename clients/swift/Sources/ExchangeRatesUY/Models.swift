import Foundation

/// Buying and selling: the bank's shape.
public struct Spread: Codable, Equatable, Sendable {
    public let buy: Double
    public let sell: Double
}

/// The bank's reading on or before a day: each currency in pesos, and what it published against the dollar.
public struct Official: Codable, Equatable, Sendable {
    public let date: String
    public let day: String
    public let perLocal: [String: Spread]
    public let published: [String: Spread]
    public let quote: String
    public let source: String
}

/// The market's credit, which its licence asks to show beside its figures.
public struct Credit: Codable, Equatable, Sendable {
    public let label: String
    public let href: String
}

/// The market's table on or before a day: how many of each currency buy one dollar.
public struct Market: Codable, Equatable, Sendable {
    public let date: String
    public let day: String
    public let perUsd: [String: Double]
    public let base: String
    public let credit: Credit
    /// Whose table: ExchangeRate-API's on its day (`live`), or a past day from the package's archive (`past`).
    public var source: String? = nil

    /// Pesos (or any `local`) per unit of each currency: the local column over the currency's.
    public func perLocal(_ local: String = "UYU") -> [String: Double] {
        guard let l = perUsd[local], l > 0 else { return [:] }
        return perUsd.filter { $0.value > 0 }.mapValues { l / $0 }
    }
}

public struct OfficialRate: Codable, Equatable, Sendable {
    public let day: String
    public let buy: Double
    public let sell: Double
}

public struct MarketRate: Codable, Equatable, Sendable {
    public let day: String
    public let rate: Double
}

/// A pair with both rates: the bank's (the server's, with one) and the market's, always read by the client. A server's
/// pairs carry no `market` (ExchangeRate-API's terms let no server hand its figures on): the client adds it.
public struct PairRate: Codable, Equatable, Sendable {
    public let pair: String
    public let base: String
    public let quote: String
    public let favourite: Bool
    public let official: OfficialRate?
    public let market: MarketRate?
}

/// One of the server's currencies: its name in the language asked, its mark, its places, whether the bank quotes it.
public struct Currency: Codable, Equatable, Sendable {
    public let iso: String
    public let name: String
    public let symbol: String
    public let places: Int
    public let official: Bool
}

/// One day of a pair's history.
public struct HistoryDay: Codable, Equatable, Sendable {
    public let day: String
    public let buy: Double
    public let sell: Double
    /// For the market's history: whose table that day is (see `Market.source`).
    public var source: String? = nil
}

public struct Conversion: Codable, Equatable, Sendable {
    public let amount: Double
    public let from: String
    public let to: String
    public let date: String
    public let day: String
    public let source: String
    public let side: String?
    public let rate: Double
    public let result: Double
}

/// A month of INE's IPC: the index (base October 2022 = 100) and INE's changes in percent (the month's, the year's so
/// far, the last twelve months'), nil where INE has none.
public struct IpcMonth: Codable, Equatable, Sendable {
    public let month: String
    public let index: Double
    public let monthly: Double?
    public let yearToDate: Double?
    public let twelveMonths: Double?
}

/// The IPC of the month asked for (`asked`), or of the newest one when that is not out yet (`month` says which).
public struct Ipc: Codable, Equatable, Sendable {
    public let asked: String
    public let month: String
    /// The month whose index is 100.
    public let base: String
    public let index: Double
    public let monthly: Double?
    public let yearToDate: Double?
    public let twelveMonths: Double?
}

/// An amount of one month's pesos carried to another's by the IPC: `result` is `amount` times `factor`.
public struct Adjustment: Codable, Equatable, Sendable {
    public let amount: Double
    public let from: String
    public let to: String
    public let base: String
    /// The index of `to` over the index of `from`.
    public let factor: Double
    /// The change between the two months, in percent: `(factor - 1) * 100`.
    public let inflation: Double
    public let result: Double
}

public enum Source: String, Sendable {
    case official, market
}

public enum Side: String, Sendable {
    case buy, sell, mid
}

/// What a call that failed says: the status and the server's own words.
public struct RatesError: Error, Equatable, LocalizedError {
    public let status: Int
    public let message: String
    public var errorDescription: String? { message }
}
