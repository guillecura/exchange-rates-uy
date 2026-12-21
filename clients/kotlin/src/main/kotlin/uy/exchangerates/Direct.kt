package uy.exchangerates

import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/**
 * The client without a server: the same calls, answered by reading the sources directly, with the same arithmetic as
 * the server and the JavaScript client (src/rates in the package): the BCU's SOAP service, one day or a range at a
 * time, and ExchangeRate-API's table; the market's past days (from 2 March 2024) from the package's own archive
 * (`data/market/YYYY-MM.json`), a month per request, kept: this version's copy first, the newest copy for a day
 * this version's lacks (the repository's `main`, which gains yesterday every day, then the newest release's).
 * Blocking: [RatesClient] runs it on IO. [clock] is what the archive's months are kept by (a test's; the system's
 * otherwise).
 *
 * The market is always read here, with a server or without one ([market], [history], [convert] with
 * [Source.MARKET]): ExchangeRate-API's terms let no server hand its figures on, so whoever shows them reads them, with
 * its credit beside them.
 */
internal class Direct(
    pairs: List<String>,
    currencies: List<String>,
    val timeoutMillis: Int,
    private val bcuUrl: String = BCU_URL,
    private val marketUrl: String = MARKET_URL,
    private val archiveUrls: (String) -> List<String> = ::archiveUrlsOf,
    private val floatingUrls: (String) -> List<String> = ::floatingArchiveUrlsOf,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    private val pairs = pairs.mapNotNull { sides(it) }
    private val isos = (this.pairs.flatMap { listOf(it.first, it.second) } + currencies.map { it.uppercase() }).distinct()
    private val json = Json { ignoreUnknownKeys = true }

    companion object {
        /** The numbers the BCU calls each currency by (its `awsbcumonedas` list), as the package has them. */
        val BCU_CODES = mapOf(
            "XDR" to 2, "AUD" to 105, "ARS" to 500, "BRL" to 1000, "EUR" to 1111, "CLP" to 1300, "NZD" to 1490, "ZAR" to 1620,
            "DKK" to 1800, "USD" to 2225, "CAD" to 2309, "GBP" to 2700, "JPY" to 3600, "PEN" to 4000, "CNY" to 4150,
            "CNH" to 4155, "MXN" to 4200, "HUF" to 4300, "TRY" to 4400, "NOK" to 4600, "PYG" to 4800, "ISK" to 4900,
            "HKD" to 5100, "KRW" to 5300, "RUB" to 5400, "COP" to 5500, "MYR" to 5600, "INR" to 5700, "SEK" to 5800,
            "CHF" to 5900, "VES" to 6200, "UP" to 9700, "UI" to 9800, "UR" to 9900,
        )
        /** The bank's units of account, published every calendar day (the package's BCU_DAILY_UNITS). */
        val DAILY_UNITS = setOf("UI", "UP", "UR")

        /** Whether a reading is a working day's: a currency in it, not the daily units alone (the package's isWorkingReading). */
        fun isWorking(r: Reading, wanted: List<String>): Boolean {
            if (wanted.none { it != "UYU" && it !in DAILY_UNITS }) return true
            return r.perLocal.keys.any { it != "UYU" && it !in DAILY_UNITS }
        }
        /** The currencies whose arbitrage the bank publishes as dollars per unit (the package's ARB_DOLLARS_PER_UNIT). */
        val ARB_DOLLARS_PER_UNIT = setOf("EUR", "GBP", "AUD", "NZD", "XDR", "UP", "UI")
        const val BCU_URL = "https://cotizaciones.bcu.gub.uy/wscotizaciones/servlet/awsbcucotizaciones"
        const val BCU_PAGE = "https://www.bcu.gub.uy/Estadisticas-e-Indicadores/Paginas/Cotizaciones.aspx"
        const val MARKET_URL = "https://open.er-api.com/v6/latest/USD"
        val CREDIT = Credit("Rates By Exchange Rate API", "https://www.exchangerate-api.com")
        /** The market's past: the package's archive, a table a day since this one. */
        const val PAST_FROM = "2024-03-02"
        val PAST_CREDIT = Credit("exchange-rates-uy", "https://github.com/guillecura/exchange-rates-uy")
        /**
         * Where a month of the archive is read from, in order: the package as npm serves it, then the repository's tag,
         * both at this version ([PACKAGE_VERSION]), whose files never change.
         */
        fun archiveUrlsOf(month: String) = listOf(
            "https://cdn.jsdelivr.net/npm/exchange-rates-uy@$PACKAGE_VERSION/data/market/$month.json",
            "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/v$PACKAGE_VERSION/data/market/$month.json",
        )

        /**
         * The newest copy, in order (the package's floatingArchiveUrls): the repository's `main`, which gains yesterday
         * every day, then the newest release's (`@2` on npm), read only when `main` gives no file. Read only for a day
         * [archiveUrlsOf] cannot give (its month lacks the day, or there is no such month: an app built before it).
         * Nothing here is kept for good, and each day of it is still taken only whole and plausible ([plausible]). A day
         * committed to `main` shows within GitHub's cache (`max-age=300`); a month already read without it is read again
         * after six hours.
         */
        fun floatingArchiveUrlsOf(month: String) = listOf(
            "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/main/data/market/$month.json",
            "https://cdn.jsdelivr.net/npm/exchange-rates-uy@2/data/market/$month.json",
        )

        /**
         * Whether a past day's table can be believed (the package's plausibleTable): the peso in it, the dollar one
         * dollar, every figure finite and above zero. One that is not is refused whole.
         */
        fun plausible(perUsd: Map<String, Double>): Boolean =
            "UYU" in perUsd && (perUsd["USD"] ?: 1.0) == 1.0 && perUsd.all { (iso, v) -> iso.length == 3 && iso.all { it in 'A'..'Z' } && v.isFinite() && v > 0 }

        private const val STALE_MILLIS = 6 * 3_600_000L
        /** A month no copy could give is not asked for again before this long (as the package's `archivedDay`). */
        private const val RETRY_MILLIS = 60_000L
        private val MONTEVIDEO: ZoneId = ZoneId.of("America/Montevideo")
        private val DAY = Regex("""^\d{4}-\d{2}-\d{2}$""")

        fun today(): String = LocalDate.now(MONTEVIDEO).toString()
        fun shift(day: String, days: Long): String = LocalDate.parse(day).plusDays(days).toString()
        fun checked(day: String?): String? {
            if (day != null && !DAY.matches(day)) throw RatesException(400, "a day is YYYY-MM-DD: $day")
            return day
        }
        fun sides(pair: String): Pair<String, String>? = pair.uppercase().split('/', '-').takeIf { it.size == 2 }?.let { it[0] to it[1] }

        // The arithmetic (the package's officialCross and marketCross)
        fun officialCross(perLocal: Map<String, Spread>, published: Map<String, Spread>, base: String, quote: String): Spread? {
            published["$base/$quote"]?.let { return it }
            published["$quote/$base"]?.takeIf { it.buy > 0 && it.sell > 0 }?.let { return Spread(1 / it.sell, 1 / it.buy) }
            val from = perLocal[base] ?: return null
            val to = perLocal[quote] ?: return null
            val buy = from.buy / to.sell
            return if (buy.isFinite() && buy > 0) Spread(buy, from.sell / to.buy) else null
        }

        fun marketCross(perUsd: Map<String, Double>, base: String, quote: String): Double? {
            val from = perUsd[base]?.takeIf { it > 0 } ?: return null
            val to = perUsd[quote]?.takeIf { it > 0 } ?: return null
            return to / from
        }

        private fun tag(xml: String, name: String): String? =
            Regex("<$name>([^<]*)</$name>").find(xml)?.groupValues?.get(1)?.trim()

        /** Each currency's block under its own day; the arbitrage it publishes against the dollar kept apart. */
        fun parseBcu(xml: String): List<Reading> {
            if (tag(xml, "status") != "1") return emptyList()
            val byCode = BCU_CODES.entries.associate { (iso, code) -> code to iso }
            val byDay = sortedMapOf<String, Reading>()
            for (block in xml.split("<datoscotizaciones.dato").drop(1)) {
                val day = tag(block, "Fecha") ?: continue
                val iso = tag(block, "Moneda")?.toIntOrNull()?.let { byCode[it] } ?: continue
                val buy = tag(block, "TCC")?.toDoubleOrNull()?.takeIf { it > 0 } ?: continue
                val sell = tag(block, "TCV")?.toDoubleOrNull() ?: continue
                val r = byDay.getOrPut(day) { Reading(day, mutableMapOf("UYU" to Spread(1.0, 1.0)), mutableMapOf()) }
                r.perLocal[iso] = Spread(buy, sell)
                // The arbitrage comes as dollars per unit for these, units per dollar for the rest; kept as dollars per unit.
                tag(block, "ArbAct")?.toDoubleOrNull()?.takeIf { it > 0 }?.let {
                    val usd = if (iso in ARB_DOLLARS_PER_UNIT) it else 1 / it
                    r.published["$iso/USD"] = Spread(usd, usd)
                }
            }
            return byDay.values.toList()
        }
    }

    class Reading(val day: String, val perLocal: MutableMap<String, Spread>, val published: MutableMap<String, Spread>)

    @Serializable private data class Table(val result: String? = null, val time_last_update_unix: Long? = null, val rates: Map<String, Double>? = null)

    // The sources

    fun bcuBetween(from: String, to: String, wanted: List<String>): List<Reading> {
        val codes = wanted.mapNotNull { BCU_CODES[it] }
        if (codes.isEmpty()) return emptyList()
        val envelope = """<?xml version="1.0" encoding="utf-8"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:cot="Cotiza"><soapenv:Body><cot:wsbcucotizaciones.Execute><cot:Entrada><cot:Moneda>""" +
            codes.joinToString("") { "<cot:item>$it</cot:item>" } +
            "</cot:Moneda><cot:FechaDesde>$from</cot:FechaDesde><cot:FechaHasta>$to</cot:FechaHasta><cot:Grupo>0</cot:Grupo></cot:Entrada></cot:wsbcucotizaciones.Execute></soapenv:Body></soapenv:Envelope>"
        val (status, body) = http(bcuUrl, timeoutMillis, mapOf("Content-Type" to "text/xml;charset=UTF-8", "SOAPAction" to "\"\""), "POST", envelope)
        return if (status == 200) parseBcu(body) else emptyList()
    }

    /** The bank's last working day's reading on or before [day], walking back a week at most (weekends, bank holidays). */
    fun reading(day: String): Reading {
        for (back in 0L until 7L) {
            val d = shift(day, -back)
            runCatching { bcuBetween(d, d, isos).lastOrNull() }.getOrNull()?.takeIf { isWorking(it, isos) }?.let { return it }
        }
        throw RatesException(502, "the BCU published nothing in the week before that day")
    }

    fun table(): Pair<String, Map<String, Double>> {
        val (status, body) = http(marketUrl, timeoutMillis)
        val t = runCatching { json.decodeFromString<Table>(body) }.getOrNull()
        val rates = t?.rates
        if (status != 200 || t?.result != "success" || rates == null) throw RatesException(502, "ExchangeRate-API answered no table")
        val at = t.time_last_update_unix?.let { Instant.ofEpochSecond(it) } ?: Instant.now()
        return LocalDate.ofInstant(at, MONTEVIDEO).toString() to (rates + ("USD" to 1.0))
    }

    @Serializable
    private data class ArchiveMonth(val month: String? = null, val days: Map<String, Map<String, Double>> = emptyMap())

    /**
     * The months of the archive read, kept, each copy on its own (this version's, the newest one), with when each
     * may be read again: one answered after six hours when a day asked for is not in it; one no copy could give (none has
     * it yet, or the network failed) after a minute, so walking back a week or a history day by day costs its URLs once,
     * not once a day. A month read again that cannot be read keeps the days it had.
     */
    private val months = java.util.concurrent.ConcurrentHashMap<String, Pair<Long, Map<String, Map<String, Double>>?>>()

    /**
     * [day]'s table, only plausible: from this version's copy of its month; when that lacks the day (or has no plausible
     * table for it, or there is no such month), from the newest copy (`main`, then `@2`).
     */
    private fun archived(day: String): Map<String, Double>? {
        val month = day.take(7)
        return read(month, month, archiveUrls(month), day)?.takeIf { plausible(it) }
            ?: read(month, "$month floating", floatingUrls(month), day)?.takeIf { plausible(it) }
    }

    private fun read(month: String, key: String, urls: List<String>, day: String): Map<String, Double>? {
        val kept = months[key]
        if (kept != null && (kept.second?.containsKey(day) == true || clock() < kept.first)) return kept.second?.get(day)
        for (url in urls) {
            val (status, body) = runCatching { http(url, timeoutMillis) }.getOrNull() ?: continue
            val m = runCatching { json.decodeFromString<ArchiveMonth>(body) }.getOrNull()
            if (status != 200 || m?.month != month) continue
            months[key] = clock() + STALE_MILLIS to m.days
            return m.days[day]
        }
        // Nothing read: the days it had (or another read of it got meanwhile) still answer; asked for again in a minute.
        val had = months[key]?.second ?: kept?.second
        months[key] = clock() + RETRY_MILLIS to had
        return had?.get(day)
    }

    /** A past day's table from the archive: that day's, or the last one before it within a week (it lacks a few days). */
    fun pastTable(day: String): Pair<String, Map<String, Double>> {
        if (day < PAST_FROM) throw RatesException(404, "the market's past begins on $PAST_FROM")
        for (back in 0L until 7L) {
            val d = shift(day, -back)
            if (d < PAST_FROM) break
            archived(d)?.let { return d to (it + ("USD" to 1.0)) }
        }
        throw RatesException(404, "no market table for $day")
    }

    // The calls

    fun official(date: String?): Official {
        val asked = checked(date) ?: today()
        val r = reading(asked)
        return Official(asked, r.day, r.perLocal.toMap(), r.published.toMap(), "UYU", BCU_PAGE)
    }

    fun market(date: String?): Market {
        val asked = checked(date) ?: today()
        return market(asked, runCatching { table() }.getOrNull())
    }

    /** The market's table for [asked]: ExchangeRate-API's from its own day on, the archive's before it. */
    private fun market(asked: String, live: Pair<String, Map<String, Double>>?): Market {
        if (asked < today() && (live == null || asked < live.first)) {
            val (past, pastPerUsd) = pastTable(asked)
            return Market(asked, past, pastPerUsd, "USD", PAST_CREDIT, "past")
        }
        val (day, perUsd) = live ?: throw RatesException(502, "ExchangeRate-API answered no table")
        return Market(asked, day, perUsd, "USD", CREDIT, "live")
    }

    fun pairs(date: String?): List<PairRate> {
        val bank = runCatching { official(date) }.getOrNull()
        val table = runCatching { market(date) }.getOrNull()
        return pairs.map { (base, quote) ->
            val s = bank?.let { officialCross(it.perLocal, it.published, base, quote) }
            val rate = table?.let { marketCross(it.perUsd, base, quote) }
            PairRate(
                "$base/$quote", base, quote, true,
                if (s != null && bank != null) OfficialRate(bank.day, s.buy, s.sell) else null,
                if (rate != null && table != null) MarketRate(table.day, rate) else null,
            )
        }
    }

    /** Named, marked and placed by locale-atlas's tables ([Currencies]), as the server and the other clients do. */
    fun currencies(lang: String): List<Currency> = isos.map { iso ->
        Currency(iso, Currencies.name(iso, lang), Currencies.symbol(iso), Currencies.places(iso), iso == "UYU" || iso in BCU_CODES)
    }

    fun history(pair: String, from: String?, to: String?, source: Source): List<HistoryDay> {
        val (base, quote) = sides(pair) ?: throw RatesException(400, "a pair is BASE/QUOTE")
        val end = checked(to) ?: today()
        val start = checked(from) ?: shift(end, -30)
        if (source == Source.MARKET) {
            // A month of the archive per request, kept; ten years at most, as a server answers.
            if (LocalDate.parse(start).plusDays(3_660) < LocalDate.parse(end)) throw RatesException(400, "ten years of the market at most at once")
            val live = runCatching { table() }.getOrNull()
            val out = sortedMapOf<String, HistoryDay>()
            var d = maxOf(start, PAST_FROM)
            while (d <= end) {
                runCatching { market(d, live) }.getOrNull()?.let { m ->
                    if (m.day !in out) marketCross(m.perUsd, base, quote)?.let { out[m.day] = HistoryDay(m.day, it, it, m.source) }
                }
                d = shift(d, 1)
            }
            return out.values.toList()
        }
        val byDay = sortedMapOf<String, Reading>()
        // One currency and one year at a time: the bank refuses wider ranges.
        var a = start
        while (a <= end) {
            val b = minOf(shift(a, 364), end)
            for (iso in listOf(base, quote).filter { it in BCU_CODES }) {
                for (r in bcuBetween(a, b, listOf(iso))) {
                    val had = byDay.getOrPut(r.day) { Reading(r.day, mutableMapOf(), mutableMapOf()) }
                    had.perLocal.putAll(r.perLocal)
                    had.published.putAll(r.published)
                }
            }
            a = shift(b, 1)
        }
        return byDay.values.mapNotNull { r -> officialCross(r.perLocal, r.published, base, quote)?.let { HistoryDay(r.day, it.buy, it.sell) } }
    }

    fun convert(amount: Double, from: String, to: String, date: String?, source: Source, side: Side): Conversion {
        val f = from.uppercase()
        val t = to.uppercase()
        if (source == Source.OFFICIAL) {
            val o = official(date)
            val s = officialCross(o.perLocal, o.published, f, t) ?: throw RatesException(404, "no official rate for $f/$t")
            val rate = when (side) { Side.MID -> (s.buy + s.sell) / 2; Side.BUY -> s.buy; Side.SELL -> s.sell }
            return Conversion(amount, f, t, o.date, o.day, "official", side.wire, rate, amount * rate)
        }
        val m = market(date)
        val rate = marketCross(m.perUsd, f, t) ?: throw RatesException(404, "no market rate for $f/$t")
        return Conversion(amount, f, t, m.date, m.day, "market", null, rate, amount * rate)
    }
}
