package uy.exchangerates

import java.net.URLEncoder
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import uy.exchangerates.Direct.Companion.marketCross

/**
 * Exchange rates the same way in two modes, like the package's JavaScript and Swift clients:
 *
 * - With a server, `RatesClient(baseUrl, key)` asks an exchange-rates-uy server (github.com/guillecura/exchange-rates-uy)
 *   for the bank's rates, its history and the pairs: yours, or one whose key you were given.
 * - Without one, `RatesClient.direct(pairs)` reads the sources itself, the BCU and ExchangeRate-API, with the same
 *   arithmetic ([Direct]).
 *
 * The market is read by the client either way, with a server or without one: ExchangeRate-API's table for today, the
 * package's archive for a day gone by (from 2 March 2024). ExchangeRate-API's terms let no server hand its figures on,
 * so whoever shows them reads them. Show its credit ([Market.credit]) beside its figures. So is the IPC, INE's inflation
 * ([ipc], [ipcHistory], [adjust]): data/ipc.json as the package's newest release ships it, kept ([IpcReader]).
 *
 *     val rates = RatesClient("https://your-server/api", key = "…")
 *     val alone = RatesClient.direct(listOf("USD/UYU", "EUR/UYU"))
 *     val bank = rates.official()                  // the BCU's pesos per unit, buying and selling
 *     val usd = rates.history("USD/UYU", from = "2026-01-01")
 *
 * Every call suspends and runs on [Dispatchers.IO]. A key in a phone app can be read out of it: it says which app is
 * asking, it does not protect the server.
 */
class RatesClient private constructor(
    private val base: String?,
    private val key: String?,
    private val timeoutMillis: Int,
    private val direct: Direct?,
    /** Where the market is read from, in both modes: [direct] without a server, a [Direct] of its own with one. */
    private val reader: Direct,
    /** Where INE's IPC is read from, in both modes: the package's file, never a server. */
    private val ipcReader: IpcReader = IpcReader(timeoutMillis),
) {
    /** On a server: its API's address (`…/api` included) and, when it asks for one, this app's key. */
    constructor(baseUrl: String, key: String? = null, timeoutMillis: Int = 15_000) :
        this(baseUrl.trimEnd('/'), key, timeoutMillis, null, Direct(emptyList(), emptyList(), timeoutMillis))

    companion object {
        /** Without a server: the pairs [pairs] answers and any more currencies to read from the BCU. */
        fun direct(
            pairs: List<String> = listOf("USD/UYU", "EUR/UYU", "ARS/UYU", "BRL/UYU"),
            currencies: List<String> = emptyList(),
            timeoutMillis: Int = 15_000,
        ): RatesClient = direct(Direct(pairs, currencies, timeoutMillis))

        internal fun direct(d: Direct, ipc: IpcReader = IpcReader(d.timeoutMillis)): RatesClient = RatesClient(null, null, d.timeoutMillis, d, d, ipc)

        /** On a server, with the market read by [reader] and the IPC by [ipc] (a test's sources). */
        internal fun server(baseUrl: String, key: String?, reader: Direct, ipc: IpcReader = IpcReader(reader.timeoutMillis)): RatesClient =
            RatesClient(baseUrl.trimEnd('/'), key, reader.timeoutMillis, null, reader, ipc)
    }

    /** The server's address, or null without one. */
    val baseUrl: String? get() = base

    private val json = Json { ignoreUnknownKeys = true }

    /** The bank's reading on [date] (YYYY-MM-DD, the last on or before it; today by default). */
    suspend fun official(date: String? = null): Official = io {
        direct?.official(date) ?: call("official", mapOf("date" to date))
    }

    /**
     * The market's table on [date] (the last on or before it; today by default), back to 2 March 2024. Read by the
     * client itself, with a server too: never asked of the server. Its [Market.credit] goes beside its figures.
     */
    suspend fun market(date: String? = null): Market = io { reader.market(date) }

    /**
     * The pairs, each with both rates, on [date]. With a server, its pairs and their official rates, and the market's
     * read by the client (null for every pair when it cannot be read).
     */
    suspend fun pairs(date: String? = null): List<PairRate> {
        direct?.let { d -> return io { d.pairs(date) } }
        return coroutineScope {
            val table = async(Dispatchers.IO) { runCatching { reader.market(date) }.getOrNull() }
            val kept = io { call<PairsAnswer>("pairs", mapOf("date" to date)).pairs }
            val m = table.await()
            kept.map { p ->
                p.copy(market = m?.let { t -> marketCross(t.perUsd, p.base, p.quote)?.let { MarketRate(t.day, it) } })
            }
        }
    }

    /** The currencies, named in [lang]. */
    suspend fun currencies(lang: String? = null): List<Currency> = io {
        direct?.currencies(lang ?: "en") ?: call<CurrenciesAnswer>("currencies", mapOf("lang" to lang)).currencies
    }

    /**
     * One pair (`USD/UYU`), day by day, from one source. At most ten years per call. The market's is read by the client
     * itself, with a server too.
     */
    suspend fun history(pair: String, from: String? = null, to: String? = null, source: Source = Source.OFFICIAL): List<HistoryDay> = io {
        if (source == Source.MARKET) reader.history(pair, from, to, source)
        else direct?.history(pair, from, to, source) ?: call<HistoryAnswer>(
            "pairs/${pair.uppercase().replace("/", "-")}/history",
            mapOf("from" to from, "to" to to),
        ).days
    }

    /** An amount in another currency. The market's rate is read by the client itself, with a server too. */
    suspend fun convert(
        amount: Double,
        from: String,
        to: String,
        date: String? = null,
        source: Source = Source.MARKET,
        side: Side? = null,
    ): Conversion = io {
        if (source == Source.MARKET) reader.convert(amount, from, to, date, Source.MARKET, Side.SELL)
        else direct?.convert(amount, from, to, date, Source.OFFICIAL, side ?: Side.SELL) ?: call(
            "convert",
            mapOf("amount" to amount.toString(), "from" to from, "to" to to, "date" to date, "source" to Source.OFFICIAL.wire, "side" to side?.wire),
        )
    }

    /**
     * The IPC, INE's inflation, of [month] (`YYYY-MM`; the newest by default, and the newest for a month not out yet:
     * [Ipc.month] says which). Read by the client itself from the package's file (data/ipc.json, the newest release's,
     * kept), with a server too: never asked of the server.
     */
    suspend fun ipc(month: String? = null): Ipc = io {
        val file = ipcReader.file()
        val m = ipcOn(file, month)
        Ipc(month ?: file.to, m.month, file.base, m.index, m.monthly, m.yearToDate, m.twelveMonths)
    }

    /** The IPC month by month, from [from] to [to] (the newest by default), both included: the 12 months up to [to] unless told. */
    suspend fun ipcHistory(from: String? = null, to: String? = null): List<IpcMonth> = io {
        val file = ipcReader.file()
        val end = ipcOn(file, to).month
        ipcBetween(file, from ?: shiftMonth(end, -11).let { if (it < file.from) file.from else it }, end)
    }

    /** An amount of [from]'s pesos (`YYYY-MM`) in [to]'s (the newest month by default, and no later), carried by the IPC ([adjustBy]). */
    suspend fun adjust(amount: Double, from: String, to: String? = null): Adjustment = io {
        adjustBy(ipcReader.file(), amount, from, to)
    }

    private suspend fun <T> io(block: () -> T): T = withContext(Dispatchers.IO) { block() }

    private inline fun <reified T> call(path: String, query: Map<String, String?>): T {
        val q = query.filterValues { it != null }.entries.sortedBy { it.key }
            .joinToString("&") { "${it.key}=${URLEncoder.encode(it.value, Charsets.UTF_8)}" }
        val (status, body) = http(
            "$base/$path${if (q.isEmpty()) "" else "?$q"}",
            timeoutMillis,
            buildMap {
                put("Accept", "application/json")
                key?.let { put("Authorization", "Bearer $it") }
            },
        )
        if (status !in 200..299) {
            val said = runCatching { json.decodeFromString<Failure>(body).error }.getOrNull()
            throw RatesException(status, said ?: "HTTP $status")
        }
        return json.decodeFromString<T>(body)
    }

    @Serializable private data class PairsAnswer(val pairs: List<PairRate>)
    @Serializable private data class CurrenciesAnswer(val currencies: List<Currency>)
    @Serializable private data class HistoryAnswer(val days: List<HistoryDay>)
    @Serializable private data class Failure(val error: String)
}
