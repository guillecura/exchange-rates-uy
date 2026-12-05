package uy.exchangerates

import com.sun.net.httpserver.HttpServer
import java.io.File
import java.net.InetSocketAddress
import java.time.LocalDate
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue
import kotlin.test.fail
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.double
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * INE's IPC is answered as the JavaScript answers it: test/ipc-golden.json holds two slices of data/ipc.json and the
 * package's answers to calls on them (scripts/ipc.ts writes it), and here the same calls must give the same doubles, bit
 * for bit. Then the reader, over HTTP, as RatesClientTest does the market's.
 */
class IpcTest {
    private val json = Json { ignoreUnknownKeys = true }
    private val golden: JsonObject = Json.parseToJsonElement(File("../../test/ipc-golden.json").readText()).jsonObject
    private val files: Map<String, IpcFile> =
        golden.getValue("files").jsonObject.mapValues { json.decodeFromJsonElement<IpcFile>(it.value) }

    private fun same(expected: JsonElement?, actual: Double?, what: String) {
        if (expected == null || expected is JsonNull) return assertEquals(null, actual, what)
        val e = expected.jsonPrimitive.double
        assertEquals(e.toRawBits(), actual?.toRawBits(), "$what: $e, not $actual")
    }

    private fun sameMonth(expected: JsonObject, actual: IpcMonth, what: String) {
        assertEquals(expected.getValue("month").jsonPrimitive.content, actual.month, what)
        same(expected["index"], actual.index, "$what index")
        same(expected["monthly"], actual.monthly, "$what monthly")
        same(expected["yearToDate"], actual.yearToDate, "$what yearToDate")
        same(expected["twelveMonths"], actual.twelveMonths, "$what twelveMonths")
    }

    @Test fun theSameAnswersAsTheJavaScript() {
        val cases = golden.getValue("cases").jsonArray.map { it.jsonObject }
        assertTrue(cases.size > 10)
        for ((n, case) in cases.withIndex()) {
            val fn = case.getValue("fn").jsonPrimitive.content
            val file = files.getValue(case.getValue("file").jsonPrimitive.content)
            val args = case.getValue("args").jsonObject
            fun arg(name: String) = args[name]?.takeIf { it !is JsonNull }?.jsonPrimitive?.content
            val what = "#$n $fn $args"
            val call: () -> Any = {
                when (fn) {
                    "ipcOn" -> ipcOn(file, arg("month"))
                    "ipcBetween" -> ipcBetween(file, arg("from")!!, arg("to"))
                    "ipcFactor" -> ipcFactor(file, arg("from")!!, arg("to"))
                    "adjustBy" -> adjustBy(file, args.getValue("amount").jsonPrimitive.double, arg("from")!!, arg("to"))
                    "uiAhead" -> uiAhead(file, json.decodeFromJsonElement<List<UiDay>>(args.getValue("days")))
                    else -> fail("$what: no such function")
                }
            }
            when (case["error"]?.jsonPrimitive?.content) {
                "range" -> assertFailsWith<IllegalArgumentException>(what) { call() }
                "404" -> assertEquals(404, assertFailsWith<RatesException>(what) { call() }.status, what)
                null -> {
                    val answer = case.getValue("answer")
                    when (val got = call()) {
                        is IpcMonth -> sameMonth(answer.jsonObject, got, what)
                        is Double -> same(answer, got, what)
                        is Adjustment -> {
                            val a = answer.jsonObject
                            same(a["amount"], got.amount, "$what amount")
                            assertEquals(a.getValue("from").jsonPrimitive.content, got.from, what)
                            assertEquals(a.getValue("to").jsonPrimitive.content, got.to, what)
                            assertEquals(a.getValue("base").jsonPrimitive.content, got.base, what)
                            same(a["factor"], got.factor, "$what factor")
                            same(a["inflation"], got.inflation, "$what inflation")
                            same(a["result"], got.result, "$what result")
                        }
                        is List<*> -> {
                            val expected = answer.jsonArray
                            assertEquals(expected.size, got.size, what)
                            expected.zip(got).forEach { (e, m) ->
                                when (m) {
                                    is IpcMonth -> sameMonth(e.jsonObject, m, what)
                                    is UiDay -> {
                                        assertEquals(e.jsonObject.getValue("day").jsonPrimitive.content, m.day, what)
                                        same(e.jsonObject["value"], m.value, "$what ${m.day}")
                                    }
                                    else -> fail("$what: $m")
                                }
                            }
                        }
                        else -> fail("$what: $got")
                    }
                }
                else -> fail("$what: an error the test does not know")
            }
        }
    }

    @Test fun uiAheadAnswersTheBanksDays() {
        val file = json.decodeFromString<IpcFile>(File("../../data/ipc.json").readText())
        val rows = Json.parseToJsonElement(File("../../test/ui-bcu.json").readText()).jsonArray.map { it.jsonArray }
        val bank = rows.associate { it[0].jsonPrimitive.content to it[1].jsonPrimitive.double }
        val ahead = uiAhead(file, listOf(UiDay(rows[0][0].jsonPrimitive.content, rows[0][1].jsonPrimitive.double)))
        assertEquals(3254, ahead.count { it.day in bank })
        ahead.filter { it.day in bank }.forEach { assertEquals(bank.getValue(it.day), it.value, it.day) }
        assertFailsWith<IllegalArgumentException> { uiAhead(file, listOf(UiDay("2026-02-29", 6.5))) }
        assertEquals(emptyList(), uiAhead(file, listOf(UiDay("2026-11-04", 6.5))))
    }

    @Test fun theGoldensFiles() {
        assertTrue(plausibleIpc(files.getValue("recent")))
        assertEquals(false, plausibleIpc(files.getValue("early")), "a slice without its base month: no file the reader takes")
    }

    @Test fun thePackagesFileIsOneTheReaderTakes() {
        val file = json.decodeFromString<IpcFile>(File("../../data/ipc.json").readText())
        assertTrue(plausibleIpc(file))
        assertEquals(Pair(IPC_FROM, "2022-10"), file.from to file.base)
        assertEquals(100.0, ipcOn(file, "2022-10").index)
    }

    @Test fun plausible() {
        val good = files.getValue("recent")
        assertTrue(plausibleIpc(good))
        assertEquals(false, plausibleIpc(good.copy(series = "UI")), "not the IPC")
        assertEquals(false, plausibleIpc(good.copy(to = shiftMonth(good.to, 1))), "a month missing")
        assertEquals(false, plausibleIpc(good.copy(months = good.months - good.to)), "its last month missing")
        assertEquals(false, plausibleIpc(good.copy(months = good.months + ("2018-12" to listOf(100.0, null, null, null)))), "a month out of it")
        assertEquals(false, plausibleIpc(good.copy(months = good.months + (good.to to listOf(-1.0, null, null, null)))), "an index below zero")
        assertEquals(false, plausibleIpc(good.copy(months = good.months + (good.to to listOf(Double.NaN, null, null, null)))), "an index not finite")
        assertEquals(false, plausibleIpc(good.copy(months = good.months + (good.to to listOf(120.0, Double.POSITIVE_INFINITY, null, null)))), "a change not finite")
        assertEquals(false, plausibleIpc(good.copy(months = good.months + (good.base to listOf(101.0, null, null, null)))), "the base month not 100")
        assertEquals(false, plausibleIpc(good.copy(to = "2026-13")), "not a month")
        assertEquals(false, plausibleIpc(good.copy(fields = listOf("index", "twelveMonths"))), "not its fields")
    }

    @Test fun whatINEMustHavePublished() {
        assertEquals("2026-10", ipcDue(LocalDate.parse("2026-12-05")))
        assertEquals("2026-11", ipcDue(LocalDate.parse("2026-12-06")))
        assertEquals("2026-11", ipcDue(LocalDate.parse("2027-01-05")))
        assertEquals("2026-12", ipcDue(LocalDate.parse("2027-01-06")))
    }

    @Test fun theFileAtThisVersion() {
        assertEquals(
            listOf(
                "https://cdn.jsdelivr.net/npm/exchange-rates-uy@$PACKAGE_VERSION/data/ipc.json",
                "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/v$PACKAGE_VERSION/data/ipc.json",
            ),
            ipcUrls(),
        )
        assertEquals(
            listOf(
                "https://cdn.jsdelivr.net/npm/exchange-rates-uy@2/data/ipc.json",
                "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/main/data/ipc.json",
            ),
            floatingIpcUrls(),
        )
    }

    // The reader, over HTTP

    private lateinit var server: HttpServer
    private val asked = java.util.Collections.synchronizedList(mutableListOf<String>())
    /** What each path answers: a status and a body. */
    private var answers: (String) -> Pair<Int, String> = { 404 to "" }

    @BeforeTest fun start() {
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { ex ->
            val path = ex.requestURI.path
            asked.add(path)
            val (code, body) = answers(path)
            val bytes = body.toByteArray()
            ex.sendResponseHeaders(code, if (bytes.isEmpty()) -1 else bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
    }

    @AfterTest fun stop() = server.stop(0)

    private val recent get() = files.getValue("recent")

    /** [recent] cut to end at [to]. */
    private fun upTo(to: String): IpcFile = recent.copy(to = to, months = recent.months.filterKeys { it <= to })

    private fun body(file: IpcFile) = Json.encodeToString(IpcFile.serializer(), file)

    private fun reader(clock: () -> Long = System::currentTimeMillis, due: String = recent.to): IpcReader {
        val root = "http://127.0.0.1:${server.address.port}"
        return IpcReader(15_000, listOf("$root/npm2", "$root/main"), listOf("$root/pinned/npm", "$root/pinned/tag"), clock) { due }
    }

    @Test fun theNewestReleasesFileWhenItHasWhatINEPublished() {
        answers = { 200 to body(recent) }
        assertEquals(recent.to, reader().file().to)
        assertEquals(listOf("/npm2"), asked.toList())
    }

    @Test fun aLaggingFileIsReadFromMain() {
        val older = shiftMonth(recent.to, -1)
        answers = { if (it == "/npm2") 200 to body(upTo(older)) else 200 to body(recent) }
        assertEquals(recent.to, reader().file().to)
        assertEquals(listOf("/npm2", "/main"), asked.toList())
    }

    @Test fun bothLaggingTheNewestOfThem() {
        val older = shiftMonth(recent.to, -2)
        answers = { if (it == "/npm2") 200 to body(upTo(shiftMonth(recent.to, -1))) else 200 to body(upTo(older)) }
        assertEquals(shiftMonth(recent.to, -1), reader().file().to)
        assertEquals(listOf("/npm2", "/main"), asked.toList())
    }

    @Test fun anImplausibleFileIsNoFile() {
        answers = { if (it == "/npm2") 200 to body(recent.copy(series = "UI")) else 200 to body(recent) }
        assertEquals("IPC", reader().file().series)
        assertEquals(listOf("/npm2", "/main"), asked.toList())
    }

    @Test fun thisVersionsCopyOnlyWhenNeitherCanBeRead() {
        answers = { if (it.startsWith("/pinned/tag")) 200 to body(upTo("2024-06")) else 503 to "" }
        assertEquals("2024-06", reader().file().to)
        assertEquals(listOf("/npm2", "/main", "/pinned/npm", "/pinned/tag"), asked.toList())
    }

    @Test fun noFileIsA502AbsentOrFailed() {
        answers = { 404 to "" }
        val e = assertFailsWith<RatesException> { reader().file() }
        assertEquals(502 to "no IPC file is published where it is read", e.status to e.message)
        asked.clear()
        answers = { if (it == "/main") 503 to "" else 404 to "" }
        val r = reader()
        assertEquals("the IPC file could not be read", assertFailsWith<RatesException> { r.file() }.message)
        assertEquals(listOf("/npm2", "/main", "/pinned/npm", "/pinned/tag"), asked.toList())
        answers = { 200 to body(recent) }
        assertFailsWith<RatesException> { r.file() }
        assertEquals(4, asked.size, "a read that gave nothing is not tried again within the minute")
    }

    @Test fun keptSixHoursAndAFailedReadRetriedAfterAMinute() {
        var now = 1_000_000L
        var down = false
        answers = { if (down) 503 to "" else 200 to body(recent) }
        val r = reader({ now })
        assertEquals(recent.to, r.file().to)
        now += 5 * 3_600_000L
        assertEquals(recent.to, r.file().to)
        assertEquals(1, asked.size, "kept")
        now += 2 * 3_600_000L
        down = true
        assertEquals(recent.to, r.file().to, "stale, the read fails: the file it had")
        assertEquals(5, asked.size)
        assertEquals(recent.to, r.file().to)
        assertEquals(5, asked.size, "not again within the minute")
        now += 61_000L
        down = false
        assertEquals(recent.to, r.file().to)
        assertEquals(6, asked.size, "a minute later, read again")
    }

    @Test fun theClientsCallsAnswerFromTheFile() = runBlocking {
        answers = { 200 to body(recent) }
        val root = "http://127.0.0.1:${server.address.port}"
        val rates = RatesClient.server("$root/api", null, Direct(emptyList(), emptyList(), 15_000, "$root/bcu", "$root/market"), reader())
        val last = rates.ipc()
        assertEquals(recent.to, last.asked)
        assertEquals(recent.to, last.month)
        assertEquals("2022-10", last.base)
        assertEquals(recent.months.getValue(recent.to)[0], last.index)
        val later = rates.ipc("2099-01")
        assertEquals(Pair("2099-01", recent.to), later.asked to later.month)
        val year = rates.ipcHistory()
        assertEquals(12, year.size)
        assertEquals(shiftMonth(recent.to, -11), year.first().month)
        assertEquals(recent.to, year.last().month)
        assertEquals(listOf("2022-10", "2022-11", "2022-12"), rates.ipcHistory(from = "2022-10", to = "2022-12").map { it.month })
        assertEquals(100.0, rates.ipcHistory(from = "2022-10", to = "2022-10").single().index)
        val a = rates.adjust(1000.0, "2022-10")
        assertEquals(recent.to, a.to)
        assertEquals(recent.months.getValue(recent.to)[0]!! / 100.0, a.factor)
        assertEquals(1000.0 * a.factor, a.result)
        assertEquals((a.factor - 1) * 100, a.inflation)
        assertFailsWith<IllegalArgumentException> { rates.adjust(1.0, "2022-10-01") }
        assertEquals(404, assertFailsWith<RatesException> { rates.adjust(1.0, "1930-01") }.status)
        assertEquals(404, assertFailsWith<RatesException> { rates.ipc("1937-06") }.status)
        assertEquals(listOf("/npm2"), asked.toList(), "one read, nothing asked of the server")
    }
}
