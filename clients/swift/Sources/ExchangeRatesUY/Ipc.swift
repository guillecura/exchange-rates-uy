import Foundation

// Uruguay's official inflation, INE's IPC (Índice de Precios del Consumo), as the package ships it (`data/ipc.json`,
// built from INE's linked general series by scripts/ipc.ts and extended every month): the same calls and the same
// arithmetic as the package's `exchange-rates-uy` (src/rates/ipc.ts), under the same names and with the same answers
// (test/ipc-golden.json, which the tests ask of these). Between two months the factor is the later index over the
// earlier, the inflation that factor less one, in percent, and an amount is carried by multiplying it by the factor:
// only `+ - * /`, in that order, so every platform answers the same double. The file is read by the client, with a
// server or without one: never asked of a server.

/// The package's copy of INE's IPC (`data/ipc.json`): each month from `from` to `to`, `YYYY-MM`, as `[index, monthly,
/// yearToDate, twelveMonths]`: the index (base `base` = 100) as INE stores it, the changes in percent as INE publishes
/// them (nil where INE has none).
public struct IpcFile: Codable, Equatable, Sendable {
    /// Where the file says it comes from: INE's page and the sheet it was copied from.
    public struct Origin: Codable, Equatable, Sendable {
        public let label: String
        public let href: String
        public let file: String?
    }

    public let series: String
    /// The month whose index is 100.
    public let base: String
    public let from: String
    public let to: String
    /// What each entry's numbers are, in order.
    public let fields: [String]
    public let source: Origin?
    /// How the file's numbers come from INE's.
    public let changes: String?
    public let months: [String: [Double?]]
}

/// The first month of INE's linked series.
public let ipcFrom = "1937-07"

/// The IPC of `month` (the newest by default); a month after the newest answers the newest, and `month` says which.
public func ipcOn(_ file: IpcFile, _ month: String? = nil) throws -> IpcMonth {
    try IpcFile.row(file, IpcFile.until(file, month))
}

/// The IPC month by month, from `from` to `to` (no later than the newest), both included; none when `from` is after `to`.
public func ipcBetween(_ file: IpcFile, from: String, to: String? = nil) throws -> [IpcMonth] {
    try IpcFile.checked(from)
    let t = try IpcFile.until(file, to)
    _ = try IpcFile.entry(file, from)
    let a = IpcFile.count(from), b = IpcFile.count(t)
    return a > b ? [] : try (a...b).map { try IpcFile.row(file, IpcFile.month($0)) }
}

/// The index of `to` (the newest by default, and no later) over the index of `from`: below 1 when `from` is the later.
public func ipcFactor(_ file: IpcFile, from: String, to: String? = nil) throws -> Double {
    try IpcFile.checked(from)
    let t = try IpcFile.until(file, to)
    return try IpcFile.index(file, t) / IpcFile.index(file, from)
}

/// `amount` of `from`'s pesos in `to`'s (the newest month by default, and no later).
public func adjustBy(_ file: IpcFile, _ amount: Double, from: String, to: String? = nil) throws -> Adjustment {
    try IpcFile.checked(from)
    let t = try IpcFile.until(file, to)
    let factor = try IpcFile.index(file, t) / IpcFile.index(file, from)
    return Adjustment(amount: amount, from: from, to: t, base: file.base, factor: factor, inflation: (factor - 1) * 100, result: amount * factor)
}

extension IpcFile {
    static let fieldNames = ["index", "monthly", "yearToDate", "twelveMonths"]

    /// Whether `month` is written `YYYY-MM` (ASCII digits, a month from 01 to 12).
    static func isMonth(_ month: String) -> Bool {
        let b = Array(month.utf8)
        guard b.count == 7, b[4] == UInt8(ascii: "-"),
              b.enumerated().allSatisfy({ $0.offset == 4 || (48...57).contains($0.element) }) else { return false }
        let m = Int(b[5] - 48) * 10 + Int(b[6] - 48)
        return (1...12).contains(m)
    }

    /// A month asked for, checked: `YYYY-MM`, or a 400.
    @discardableResult
    static func checked(_ month: String) throws -> String {
        guard isMonth(month) else { throw RatesError(status: 400, message: "a month is YYYY-MM") }
        return month
    }

    /// A month as a count of months, and back.
    static func count(_ month: String) -> Int {
        let b = Array(month.utf8).map { Int($0) - 48 }
        return (b[0] * 1000 + b[1] * 100 + b[2] * 10 + b[3]) * 12 + b[5] * 10 + b[6] - 1
    }

    static func month(_ count: Int) -> String {
        let y = String(count / 12), m = count % 12 + 1
        return String(repeating: "0", count: max(0, 4 - y.count)) + y + (m < 10 ? "-0" : "-") + String(m)
    }

    /// `month` moved by `by` months.
    static func shift(_ month: String, _ by: Int) -> String { self.month(count(month) + by) }

    /// A month's entry, or a 404 for a month the file does not have (before `ipcFrom`, or past `to`).
    static func entry(_ file: IpcFile, _ month: String) throws -> [Double?] {
        if month > file.to { throw RatesError(status: 404, message: "no IPC for that month yet") }
        guard month >= ipcFrom, let e = file.months[month], !e.isEmpty, e[0] != nil else {
            throw RatesError(status: 404, message: "the IPC begins on \(ipcFrom > file.from ? ipcFrom : file.from)")
        }
        return e
    }

    static func index(_ file: IpcFile, _ month: String) throws -> Double { try entry(file, month)[0]! }

    static func row(_ file: IpcFile, _ month: String) throws -> IpcMonth {
        let e = try entry(file, month)
        let at = { (i: Int) in i < e.count ? e[i] : nil }
        return IpcMonth(month: month, index: e[0]!, monthly: at(1), yearToDate: at(2), twelveMonths: at(3))
    }

    /// `to` as asked, checked, and no later than the file's newest month (`file.to` when not asked).
    static func until(_ file: IpcFile, _ to: String?) throws -> String {
        guard let to else { return file.to }
        try checked(to)
        return to > file.to ? file.to : to
    }

    /// Whether a file can be believed: the IPC, its fields in order, months written `YYYY-MM`, every month from `from`
    /// to `to` and none other, each index finite and above zero, each change finite or nil, and the base month's index
    /// 100 (within 0.5). A file is answered from whole, so one that is not plausible is refused whole.
    static func plausible(_ f: IpcFile) -> Bool {
        guard f.series == "IPC", f.fields.count >= 4, Array(f.fields.prefix(4)) == fieldNames,
              isMonth(f.from), isMonth(f.to), isMonth(f.base), f.from <= f.to else { return false }
        let first = count(f.from), span = count(f.to) - first + 1
        guard f.months.count == span else { return false }
        for i in 0..<span {
            guard let e = f.months[month(first + i)], e.count >= 4, let index = e[0], index.isFinite, index > 0,
                  e[1...3].allSatisfy({ $0?.isFinite ?? true }) else { return false }
        }
        guard let base = f.months[f.base]?.first ?? nil else { return false }
        return abs(base - 100) <= 0.5
    }

    /// The newest month INE must have published by `date` (Montevideo's): from the 6th of a month, the month before;
    /// until then, the one before that. A file whose `to` is older lags, and the reader looks further.
    static func due(_ date: Date) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "America/Montevideo")!
        let c = calendar.dateComponents([.year, .month, .day], from: date)
        return month(c.year! * 12 + c.month! - 1 - (c.day! >= 6 ? 1 : 2))
    }
}

extension Direct {
    /// Where this version's copy of the IPC's file is read from, in order: both at this version (`Direct.version`),
    /// whose files never change.
    static func ipcURLs() -> [URL] {
        [
            "https://cdn.jsdelivr.net/npm/exchange-rates-uy@\(version)/data/ipc.json",
            "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/v\(version)/data/ipc.json",
        ].compactMap(URL.init(string:))
    }

    /// The newest release's copy (`@2` on npm, the repository's `main`), which gains a month every month. Read first.
    static func floatingIpcURLs() -> [URL] {
        [
            "https://cdn.jsdelivr.net/npm/exchange-rates-uy@2/data/ipc.json",
            "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/main/data/ipc.json",
        ].compactMap(URL.init(string:))
    }

    /// The IPC's file as read: the file, or why there is none. `absent` is every copy answering that it has none (404);
    /// `failed` any other trouble (a timeout, a 5xx, a body that is not a plausible file), worth asking again.
    enum IpcRead: Sendable {
        case file(IpcFile)
        case absent
        case failed
    }

    /// The IPC's file, kept: read again six hours after it was read (`stale`), or a minute after a read that gave
    /// nothing (`retry`), which keeps the file it had. Every answer is taken from one file.
    actor IpcReader {
        private var kept: IpcRead?
        private var next = Date.distantPast
        private let now: @Sendable () -> Date

        init(now: @escaping @Sendable () -> Date) { self.now = now }

        func file(session: URLSession) async throws -> IpcFile {
            if let kept, now() < next { return try Self.answer(kept) }
            var had: IpcFile?
            if case .file(let f) = kept { had = f }
            let read = await Self.readNewest(session: session, due: IpcFile.due(now()))
            if case .file = read {
                kept = read
                next = now().addingTimeInterval(Direct.stale)
            } else {
                kept = had.map { .file($0) } ?? read
                next = now().addingTimeInterval(Direct.retry)
            }
            return try Self.answer(kept!)
        }

        static func answer(_ read: IpcRead) throws -> IpcFile {
            switch read {
            case .file(let f): return f
            case .absent: throw RatesError(status: 502, message: "no IPC file is published where it is read")
            case .failed: throw RatesError(status: 502, message: "the IPC file could not be read")
            }
        }

        static func readOne(_ url: URL, session: URLSession) async -> IpcRead {
            guard let (data, response) = try? await session.data(for: URLRequest(url: url, timeoutInterval: 15)) else { return .failed }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            guard status == 200 else { return status == 404 ? .absent : .failed }
            guard let f = try? JSONDecoder().decode(IpcFile.self, from: data), IpcFile.plausible(f) else { return .failed }
            return .file(f)
        }

        /// The newest file: the newest release's on jsDelivr (`@2`), then the repository's `main` when that one failed,
        /// is not plausible or lags (its `to` is before `due`), the newer of the two when both lag; this version's own
        /// copy only when neither gave a file.
        static func readNewest(session: URLSession, due: String) async -> IpcRead {
            var best: IpcFile?
            var absent = true
            for url in Direct.floatingIpcURLs() {
                switch await readOne(url, session: session) {
                case .file(let f):
                    if best.map({ f.to > $0.to }) ?? true { best = f }
                    if let best, best.to >= due { return .file(best) }
                case .failed: absent = false
                case .absent: break
                }
            }
            if let best { return .file(best) }
            for url in Direct.ipcURLs() {
                switch await readOne(url, session: session) {
                case .file(let f): return .file(f)
                case .failed: absent = false
                case .absent: break
                }
            }
            return absent ? .absent : .failed
        }
    }

    // MARK: The IPC's calls, the same with a server or without one

    func ipc(month: String?) async throws -> Ipc {
        let f = try await ipcs.file(session: session)
        let m = try ipcOn(f, month)
        return Ipc(asked: month ?? f.to, month: m.month, base: f.base, index: m.index, monthly: m.monthly, yearToDate: m.yearToDate, twelveMonths: m.twelveMonths)
    }

    func ipcHistory(from: String?, to: String?) async throws -> [IpcMonth] {
        let f = try await ipcs.file(session: session)
        let end = try ipcOn(f, to).month
        let start = from ?? max(IpcFile.shift(end, -11), f.from)
        return try ipcBetween(f, from: start, to: end)
    }

    func adjust(_ amount: Double, from: String, to: String?) async throws -> Adjustment {
        try adjustBy(try await ipcs.file(session: session), amount, from: from, to: to)
    }
}
