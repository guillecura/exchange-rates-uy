// Uruguay's official inflation, INE's IPC (Índice de Precios del Consumo), as the package ships it (data/ipc.json, built
// from INE's linked general series by scripts/ipc.ts and extended every month): the same functions and the same
// arithmetic as the package's (src/rates/ipc.ts), under the same names and with the same answers (test/ipc-golden.json,
// which the tests ask of these, bit for bit). Between two months the factor is the later index over the earlier, the
// inflation is that factor less one, in percent, and an amount is carried from one month to the other by multiplying it
// by the factor: only `+ - * /`, in that order, so every platform answers the same double. The file is read by the
// client, with a server or without one ([IpcReader]): never asked of a server. From Kotlin,
// `import uy.exchangerates.adjustBy`; from Java, `Inflation.adjustBy`.
@file:JvmName("Inflation")

package uy.exchangerates

import java.time.LocalDate
import java.time.ZoneId
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** Where the file's figures come from: INE's page and the spreadsheet they were copied from. */
@Serializable
data class IpcSource(val label: String, val href: String, val file: String)

/**
 * data/ipc.json: INE's series, a month per entry from [from] to [to] with none missing, each `[index, monthly,
 * yearToDate, twelveMonths]`: the index ([base] = 100) as INE stores it, its changes in percent as INE publishes them
 * (null where INE has none).
 */
@Serializable
data class IpcFile(
    val series: String,
    /** The month whose index is 100. */
    val base: String,
    val from: String,
    val to: String,
    /** What each entry's numbers are, in order. */
    val fields: List<String>,
    val source: IpcSource,
    /** How the file's numbers come from INE's. */
    val changes: String,
    val months: Map<String, List<Double?>>,
)

/** The first month of INE's linked series. */
const val IPC_FROM = "1937-07"

/** Where this version's copy of the file is read from, in order: both at this version ([PACKAGE_VERSION]), which never changes. */
fun ipcUrls(): List<String> = listOf(
    "https://cdn.jsdelivr.net/npm/exchange-rates-uy@$PACKAGE_VERSION/data/ipc.json",
    "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/v$PACKAGE_VERSION/data/ipc.json",
)

/** The newest release's copy (`@2` on npm, the repository's `main`), which gains a month every month. Read first. */
fun floatingIpcUrls(): List<String> = listOf(
    "https://cdn.jsdelivr.net/npm/exchange-rates-uy@2/data/ipc.json",
    "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/main/data/ipc.json",
)

private val MONTH = Regex("""^\d{4}-(0[1-9]|1[0-2])$""")
private val FIELDS = listOf("index", "monthly", "yearToDate", "twelveMonths")
private val MONTEVIDEO: ZoneId = ZoneId.of("America/Montevideo")

/** A month as a count of months, and back. */
private fun count(month: String): Int = month.substring(0, 4).toInt() * 12 + month.substring(5, 7).toInt() - 1
private fun monthOf(n: Int): String = "%04d-%02d".format(n / 12, n % 12 + 1)

/** [month] moved by [by] months. */
internal fun shiftMonth(month: String, by: Int): String = monthOf(count(month) + by)

/**
 * The newest month INE must have published by [today] (Montevideo's): from the 6th of a month, the month before; until
 * then, the one before that. A file whose `to` is older is lagging, and the reader looks further.
 */
internal fun ipcDue(today: LocalDate = LocalDate.now(MONTEVIDEO)): String =
    shiftMonth("%04d-%02d".format(today.year, today.monthValue), if (today.dayOfMonth >= 6) -1 else -2)

/**
 * Whether a file can be believed: the IPC, months written `YYYY-MM`, every month from `from` to `to` and none other,
 * each index a finite number above zero and each change a finite number or null, and the base month's index 100 (within
 * 0.5). A file is answered from whole, so one that is not plausible is refused whole.
 */
fun plausibleIpc(file: IpcFile): Boolean {
    if (file.series != "IPC" || file.fields.size < FIELDS.size || file.fields.take(FIELDS.size) != FIELDS) return false
    if (!MONTH.matches(file.from) || !MONTH.matches(file.to) || !MONTH.matches(file.base) || file.from > file.to) return false
    val span = count(file.to) - count(file.from) + 1
    if (file.months.size != span) return false
    for (i in 0 until span) {
        val e = file.months[monthOf(count(file.from) + i)] ?: return false
        if (e.size < 4) return false
        val index = e[0] ?: return false
        if (!index.isFinite() || index <= 0 || e.subList(1, 4).any { it != null && !it.isFinite() }) return false
    }
    val at = file.months[file.base]?.get(0) ?: return false
    return kotlin.math.abs(at - 100) <= 0.5
}

/** A month asked for, checked: `YYYY-MM` or an [IllegalArgumentException] (a day included). */
private fun checked(month: String): String {
    require(MONTH.matches(month)) { "a month is YYYY-MM" }
    return month
}

/** A month's entry in [file], or a 404 for a month it does not have (before [IPC_FROM], or past `to`). */
private fun entry(file: IpcFile, month: String): List<Double?> {
    if (month > file.to) throw RatesException(404, "no IPC for that month yet")
    val e = file.months[month]
    if (month < IPC_FROM || e == null) throw RatesException(404, "the IPC begins on ${if (IPC_FROM > file.from) IPC_FROM else file.from}")
    return e
}

private fun monthIn(file: IpcFile, month: String): IpcMonth {
    val e = entry(file, month)
    return IpcMonth(month, e[0]!!, e[1], e[2], e[3])
}

/** [to] as asked, checked, and no later than the file's newest month (`file.to` when not asked). */
private fun until(file: IpcFile, to: String?): String {
    val t = if (to == null) file.to else checked(to)
    return if (t > file.to) file.to else t
}

/** The IPC of [month] (the newest by default); a month after the newest answers the newest, and [IpcMonth.month] says which. */
fun ipcOn(file: IpcFile, month: String? = null): IpcMonth = monthIn(file, until(file, month))

/** The IPC month by month, from [from] to [to] (no later than the newest), both included; none when [from] is after [to]. */
fun ipcBetween(file: IpcFile, from: String, to: String? = null): List<IpcMonth> {
    checked(from)
    val t = until(file, to)
    entry(file, from)
    return (count(from)..count(t)).map { monthIn(file, monthOf(it)) }
}

/** The index of [to] (the newest by default, and no later) over the index of [from]: below 1 when [from] is the later. */
fun ipcFactor(file: IpcFile, from: String, to: String? = null): Double {
    checked(from)
    val t = until(file, to)
    return entry(file, t)[0]!! / entry(file, from)[0]!!
}

/** [amount] of [from]'s pesos in [to]'s (the newest month by default, and no later). */
fun adjustBy(file: IpcFile, amount: Double, from: String, to: String? = null): Adjustment {
    checked(from)
    val t = until(file, to)
    val factor = entry(file, t)[0]!! / entry(file, from)[0]!!
    return Adjustment(amount, from, t, file.base, factor, (factor - 1) * 100, amount * factor)
}

/**
 * The IPC's file as the client reads it, kept: the newest release's on jsDelivr (`@2`), then the repository's `main`
 * when that one failed, is not plausible or lags (its `to` is before [ipcDue]), the newer of the two when both lag; this
 * version's own copy ([ipcUrls]) only when neither gave a file. Read again six hours after it was read, or a minute
 * after a read that gave nothing (which keeps the file it had). Blocking: [RatesClient] runs it on IO, and every answer
 * of one call is taken from one file. [clock] and [due] are a test's; the system's otherwise.
 */
internal class IpcReader(
    private val timeoutMillis: Int,
    private val floatingUrls: List<String> = floatingIpcUrls(),
    private val pinnedUrls: List<String> = ipcUrls(),
    private val clock: () -> Long = System::currentTimeMillis,
    private val due: () -> String = { ipcDue() },
) {
    private val json = Json { ignoreUnknownKeys = true }
    /** What the last read gave: the file, or why there is none ([absent]: every source answered 404). */
    private var kept: IpcFile? = null
    private var absent = false
    private var next = Long.MIN_VALUE

    private companion object {
        /** The file is read again after this long. */
        const val STALE_MILLIS = 6 * 3_600_000L
        /** A read that gave nothing is not tried again before this long. */
        const val RETRY_MILLIS = 60_000L
    }

    /** One copy: its file when it is plausible, null and whether it answered that it has none (404) otherwise. */
    private fun readOne(url: String): Pair<IpcFile?, Boolean> {
        val (status, body) = runCatching { http(url, timeoutMillis) }.getOrNull() ?: return null to false
        if (status !in 200..299) return null to (status == 404)
        return runCatching { json.decodeFromString<IpcFile>(body) }.getOrNull()?.takeIf { plausibleIpc(it) } to false
    }

    /** The newest file, or null and whether no source has one. */
    private fun readNewest(): Pair<IpcFile?, Boolean> {
        val owed = due()
        var best: IpcFile? = null
        var none = true
        for (url in floatingUrls) {
            val (file, gone) = readOne(url)
            if (file != null) {
                if (best == null || file.to > best.to) best = file
                if (best.to >= owed) return best to false
            } else if (!gone) none = false
        }
        if (best != null) return best to false
        for (url in pinnedUrls) {
            val (file, gone) = readOne(url)
            if (file != null) return file to false
            if (!gone) none = false
        }
        return null to none
    }

    @Synchronized
    fun file(): IpcFile {
        if (clock() >= next) {
            val (file, none) = readNewest()
            next = clock() + if (file != null) STALE_MILLIS else RETRY_MILLIS
            if (file != null) kept = file
            absent = file == null && none
        }
        return kept ?: throw RatesException(502, if (absent) "no IPC file is published where it is read" else "the IPC file could not be read")
    }
}
