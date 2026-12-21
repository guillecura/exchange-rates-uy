package uy.exchangerates

import com.sun.net.httpserver.HttpServer
import java.net.InetSocketAddress
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlinx.coroutines.runBlocking

/** A local server answering with the API's real shapes, so the client is tested over HTTP. */
class RatesClientTest {
    private lateinit var server: HttpServer
    private var lastPath = ""
    private var lastAuth: String? = null
    private var answer: Pair<Int, String> = 404 to "{}"

    @BeforeTest fun start() {
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { ex ->
            lastPath = ex.requestURI.toString()
            lastAuth = ex.requestHeaders.getFirst("Authorization")
            val bytes = answer.second.toByteArray()
            ex.responseHeaders.add("Content-Type", "application/json")
            ex.sendResponseHeaders(answer.first, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        server.start()
    }

    @AfterTest fun stop() = server.stop(0)

    /** On the local server, its market read from here too (never from the network). */
    private fun client(key: String? = "app-key"): RatesClient {
        val root = "http://127.0.0.1:${server.address.port}"
        return RatesClient.server("$root/api/", key, Direct(emptyList(), emptyList(), 15_000, "$root/bcu", "$root/market", { listOf("$root/archive/$it") }, { emptyList() }))
    }

    @Test fun officialWithTheKey() = runBlocking {
        answer = 200 to """{"date":"2026-11-25","day":"2026-11-24","perLocal":{"UYU":{"buy":1,"sell":1},"USD":{"buy":39.5,"sell":41.9}},"published":{},"quote":"UYU","source":"https://www.bcu.gub.uy"}"""
        val bank = client().official("2026-11-25")
        assertEquals("/api/official?date=2026-11-25", lastPath)
        assertEquals("Bearer app-key", lastAuth)
        assertEquals(Spread(39.5, 41.9), bank.perLocal["USD"])
    }

    @Test fun pesosPerUnit() {
        val market = Market("2026-11-25", "2026-11-24", mapOf("USD" to 1.0, "UYU" to 40.5, "EUR" to 0.81), "USD", Direct.CREDIT)
        assertEquals(40.5, market.perLocal()["USD"])
        assertEquals(50.0, market.perLocal()["EUR"]!!, 1e-9)
    }

    @Test fun historyPath() = runBlocking {
        answer = 200 to """{"pair":"USD/UYU","source":"official","from":"2026-11-01","to":"2026-11-30","days":[{"day":"2026-11-24","buy":39.5,"sell":41.9}]}"""
        val days = client().history("usd/uyu", from = "2026-11-01")
        assertEquals("/api/pairs/USD-UYU/history?from=2026-11-01", lastPath, "the official history: no source asked")
        assertEquals(listOf("2026-11-24"), days.map { it.day })
    }

    @Test fun theServersErrors() {
        answer = 403 to """{"error":"this API is for its allowed sites and keys"}"""
        val e = assertFailsWith<RatesException> { runBlocking { client(key = null).pairs() } }
        assertEquals(403, e.status)
        assertEquals("this API is for its allowed sites and keys", e.message)
    }

    /**
     * A server and the market's sources on one port: the server under `/api/` (official only, as 2.0 answers), the
     * market's table and archive beside it. Every path asked is in the list returned; [marketDown] fails the market.
     */
    private fun serverAndMarket(marketDown: Boolean = false): MutableList<String> {
        val asked = java.util.Collections.synchronizedList(mutableListOf<String>())
        server.removeContext("/")
        server.createContext("/") { ex ->
            val path = ex.requestURI.path
            asked.add(ex.requestURI.toString())
            val (code, body) = when {
                path == "/api/pairs" -> 200 to """{"date":"2026-11-25","pairs":[""" +
                    """{"pair":"USD/UYU","base":"USD","quote":"UYU","favourite":true,"official":{"day":"2026-11-24","buy":39.5,"sell":41.9}},""" +
                    """{"pair":"EUR/USD","base":"EUR","quote":"USD","favourite":false,"official":{"day":"2026-11-24","buy":1.16,"sell":1.16}},""" +
                    """{"pair":"XAU/UYU","base":"XAU","quote":"UYU","favourite":false,"official":null}]}"""
                path == "/api/convert" -> 200 to """{"amount":100,"from":"USD","to":"UYU","date":"2026-11-25","day":"2026-11-24","source":"official","side":"buy","rate":39.5,"result":3950}"""
                path == "/api/pairs/USD-UYU/history" -> 200 to """{"pair":"USD/UYU","source":"official","days":[{"day":"2026-11-24","buy":39.5,"sell":41.9}]}"""
                path.startsWith("/api/") -> 410 to """{"error":"the market is read by the client"}"""
                marketDown -> 503 to ""
                path.startsWith("/archive/") -> {
                    val month = path.removePrefix("/archive/")
                    val days = (1..28).joinToString(",") { "\"$month-%02d\":{\"UYU\":40,\"EUR\":0.9}".format(it) }
                    200 to """{"base":"USD","month":"$month","days":{$days}}"""
                }
                else -> 200 to """{"result":"success","time_last_update_unix":1795478551,"rates":{"USD":1,"UYU":40.5,"EUR":0.86,"JPY":155}}"""
            }
            val bytes = body.toByteArray()
            ex.sendResponseHeaders(code, if (bytes.isEmpty()) -1 else bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        return asked
    }

    @Test fun onAServerThePairsAreItsOfficialAndTheMarketReadHere() = runBlocking {
        val asked = serverAndMarket()
        val pairs = client().pairs("2026-11-25")
        assertEquals(listOf("USD/UYU", "EUR/USD", "XAU/UYU"), pairs.map { it.pair })
        assertEquals(OfficialRate("2026-11-24", 39.5, 41.9), pairs[0].official, "the server's")
        assertEquals(MarketRate("2026-11-23", 40.5), pairs[0].market, "the market's table of its own day")
        assertEquals(1 / 0.86, pairs[1].market!!.rate, 1e-12)
        assertEquals(null, pairs[2].market, "no rate for a currency the table lacks")
        assertEquals(listOf("/api/pairs?date=2026-11-25"), asked.filter { it.startsWith("/api/") })
        assertEquals(true, "/market" in asked)
    }

    @Test fun onAServerAMarketThatCannotBeReadLeavesEveryPairsMarketNull() = runBlocking {
        serverAndMarket(marketDown = true)
        val pairs = client().pairs("2026-11-25")
        assertEquals(listOf(39.5, 1.16, null), pairs.map { it.official?.buy })
        assertEquals(listOf(null, null, null), pairs.map { it.market })
    }

    @Test fun onAServerTheMarketIsNeverAskedOfIt() = runBlocking {
        val asked = serverAndMarket()
        val rates = client()
        val today = rates.market()
        assertEquals("live", today.source)
        assertEquals("Rates By Exchange Rate API", today.credit.label)
        assertEquals(40.5, today.perLocal()["USD"])
        assertEquals("past", rates.market("2026-11-10").source)
        val c = rates.convert(1.0, "eur", "jpy")
        assertEquals(Triple("market", null, 155 / 0.86), Triple(c.source, c.side, c.rate))
        assertEquals("2026-11-23", rates.convert(2.0, "USD", "UYU", date = "2026-11-24", source = Source.MARKET).day)
        val market = rates.history("USD/UYU", from = "2026-11-21", to = "2026-11-24", source = Source.MARKET)
        assertEquals(listOf(Triple("2026-11-21", 40.0, "past"), Triple("2026-11-22", 40.0, "past"), Triple("2026-11-23", 40.5, "live")), market.map { Triple(it.day, it.buy, it.source) })
        assertEquals(emptyList(), asked.filter { it.startsWith("/api/") }, "the market's calls ask nothing of the server")
        // The bank's rates are still the server's: official only, with the side asked.
        assertEquals(3950.0, rates.convert(100.0, "USD", "UYU", date = "2026-11-25", source = Source.OFFICIAL, side = Side.BUY).result)
        assertEquals(listOf("2026-11-24"), rates.history("USD/UYU", from = "2026-11-01").map { it.day })
        assertEquals(
            listOf("/api/convert?amount=100.0&date=2026-11-25&from=USD&side=buy&source=official&to=UYU", "/api/pairs/USD-UYU/history?from=2026-11-01"),
            asked.filter { it.startsWith("/api/") },
        )
    }

    private fun sources() {
        server.removeContext("/")
        server.createContext("/") { ex ->
            val path = ex.requestURI.path
            val body = if (path.startsWith("/archive/")) {
                val month = path.removePrefix("/archive/")
                val days = (1..28).joinToString(",") { "\"$month-%02d\":{\"UYU\":40,\"EUR\":0.9}".format(it) }
                """{"base":"USD","month":"$month","days":{$days}}"""
            } else if (path.startsWith("/bcu")) {
                "<Envelope><status>1</status>" +
                    "<datoscotizaciones.dato><Fecha>2026-11-24</Fecha><Moneda>2225</Moneda><TCC>39.5</TCC><TCV>41.9</TCV></datoscotizaciones.dato>" +
                    "<datoscotizaciones.dato><Fecha>2026-11-24</Fecha><Moneda>1111</Moneda><TCC>44</TCC><TCV>47</TCV><ArbAct>1.16</ArbAct></datoscotizaciones.dato></Envelope>"
            } else {
                """{"result":"success","time_last_update_unix":1795478551,"rates":{"USD":1,"UYU":40.5,"EUR":0.86,"JPY":155}}"""
            }
            val bytes = body.toByteArray()
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
    }

    private fun direct(): RatesClient {
        val root = "http://127.0.0.1:${server.address.port}"
        return RatesClient.direct(Direct(listOf("USD/UYU", "EUR/USD"), emptyList(), 15_000, "$root/bcu", "$root/market", { listOf("$root/archive/$it") }, { emptyList() }))
    }

    @Test fun directOfficialAndPairs() = runBlocking {
        sources()
        val rates = direct()
        assertEquals(null, rates.baseUrl)
        val bank = rates.official("2026-11-25")
        assertEquals("2026-11-24", bank.day)
        assertEquals(Spread(39.5, 41.9), bank.perLocal["USD"])
        val pairs = rates.pairs()
        assertEquals(listOf("USD/UYU", "EUR/USD"), pairs.map { it.pair })
        assertEquals(1.16, pairs[1].official?.buy, "the bank's published EUR/USD wins")
        assertEquals(40.5, pairs[0].market?.rate)
    }

    @Test fun directConvertAndHistory() = runBlocking {
        sources()
        val rates = direct()
        assertEquals(4190.0, rates.convert(100.0, "USD", "UYU", date = "2026-11-25", source = Source.OFFICIAL).result, 1e-9)
        assertEquals(155 / 0.86, rates.convert(1.0, "EUR", "JPY").rate, 1e-9)
        assertEquals(listOf("2026-11-24"), rates.history("USD/UYU", from = "2026-11-20", to = "2026-11-25").map { it.day })
        val market = rates.history("USD/UYU", from = "2026-11-21", to = "2026-11-24", source = Source.MARKET)
        assertEquals(listOf(Triple("2026-11-21", 40.0, "past"), Triple("2026-11-22", 40.0, "past"), Triple("2026-11-23", 40.5, "live")), market.map { Triple(it.day, it.buy, it.source) })
        val past = rates.market("2026-11-22")
        assertEquals("past", past.source)
        assertEquals(1.0, past.perUsd["USD"])
        assertEquals("exchange-rates-uy", past.credit.label)
        assertEquals(404, assertFailsWith<RatesException> { rates.market("2020-01-01") }.status)
        assertEquals(listOf("USD", "UYU", "EUR"), rates.currencies("es").map { it.iso })
    }

    @Test fun theArchiveAtThisVersion() {
        assertEquals(
            listOf(
                "https://cdn.jsdelivr.net/npm/exchange-rates-uy@$PACKAGE_VERSION/data/market/2026-11.json",
                "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/v$PACKAGE_VERSION/data/market/2026-11.json",
            ),
            Direct.archiveUrlsOf("2026-11"),
        )
        assertEquals(true, Direct.plausible(mapOf("USD" to 1.0, "UYU" to 40.0, "EUR" to 0.9)))
        assertEquals(false, Direct.plausible(mapOf("USD" to 1.0, "EUR" to 0.9)), "no peso")
        assertEquals(false, Direct.plausible(mapOf("UYU" to 40.0, "EUR" to -0.9)))
        assertEquals(false, Direct.plausible(mapOf("UYU" to 40.0, "EUR" to Double.POSITIVE_INFINITY)))
        assertEquals(false, Direct.plausible(mapOf("UYU" to 40.0, "USD" to 2.0)))
    }

    /** The archive's URLs answered from here: [status] decides each path's status; every path asked is in [asked]. */
    private fun archive(status: (String) -> Int, month: String): MutableList<String> {
        val asked = java.util.Collections.synchronizedList(mutableListOf<String>())
        server.removeContext("/")
        server.createContext("/") { ex ->
            val path = ex.requestURI.path
            val (code, body) = if (path.startsWith("/archive/")) {
                asked.add(path)
                status(path) to """{"base":"USD","month":"$month","days":{"$month-19":{"USD":1,"UYU":40.19},"$month-20":{"USD":1,"UYU":40.2,"EUR":-1}}}"""
            } else {
                200 to """{"result":"success","time_last_update_unix":1795478551,"rates":{"USD":1,"UYU":40.5,"EUR":0.86}}"""
            }
            val bytes = body.toByteArray()
            ex.sendResponseHeaders(code, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        return asked
    }

    /** This version's copy of the archive at [pinned], the newest release's at [floating] (under `/archive/`), kept by [clock]. */
    private fun direct(
        pinned: (String) -> List<String>,
        floating: (String) -> List<String>,
        clock: () -> Long = System::currentTimeMillis,
    ): Direct {
        val root = "http://127.0.0.1:${server.address.port}"
        return Direct(
            listOf("USD/UYU"), emptyList(), 15_000, "$root/bcu", "$root/market",
            { m -> pinned(m).map { "$root/archive/$it" } }, { m -> floating(m).map { "$root/archive/$it" } }, clock,
        )
    }

    @Test fun aMonthThisVersionLacksComesFromTheNewestRelease() = runBlocking {
        val asked = archive({ if (it.contains("/pinned/")) 404 else 200 }, "2026-10")
        val rates = RatesClient.direct(direct({ listOf("pinned/npm/$it", "pinned/tag/$it") }, { listOf("floating/main/$it", "floating/npm/$it") }))
        val past = rates.market("2026-10-20")
        assertEquals("2026-10-19", past.day, "the newest copy, each day still only plausible")
        assertEquals(40.19, past.perUsd["UYU"])
        assertEquals(listOf("/archive/pinned/npm/2026-10", "/archive/pinned/tag/2026-10", "/archive/floating/main/2026-10"), asked.toList())
        assertEquals(
            listOf(
                "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/main/data/market/2026-10.json",
                "https://cdn.jsdelivr.net/npm/exchange-rates-uy@2/data/market/2026-10.json",
            ),
            Direct.floatingArchiveUrlsOf("2026-10"),
            "the repository's main first (it gains yesterday every day), then the newest release's",
        )
    }

    @Test fun theRepositorysMainIsReadBeforeTheNewestRelease() = runBlocking {
        // The client's own order, served here: each URL's host and path under /archive/.
        val floating = { m: String -> Direct.floatingArchiveUrlsOf(m).map { java.net.URI(it).let { u -> "${u.host}${u.path}" } } }
        val main = "/archive/raw.githubusercontent.com/guillecura/exchange-rates-uy/main/data/market/2026-10.json"
        val npm = "/archive/cdn.jsdelivr.net/npm/exchange-rates-uy@2/data/market/2026-10.json"
        var mainHas: Int? = 20 // main's last day; null: main down (503); 0: main has no such month (404)
        val asked = java.util.Collections.synchronizedList(mutableListOf<String>())
        server.removeContext("/")
        server.createContext("/") { ex ->
            val path = ex.requestURI.path
            val (code, body) = if (path.startsWith("/archive/")) {
                asked.add(path)
                // This version's October and @2 (the last release) up to the 9th; main up to yesterday, or down, or a 404.
                when (val last = if (path == main) mainHas else 9) {
                    null -> 503 to ""
                    0 -> 404 to "not found"
                    else -> 200 to (1..last).joinToString(",", """{"base":"USD","month":"2026-10","days":{""", "}}") {
                        "\"2026-10-%02d\":{\"USD\":1,\"UYU\":%s}".format(it, 40 + it / 100.0)
                    }
                }
            } else {
                200 to """{"result":"success","time_last_update_unix":1795478551,"rates":{"USD":1,"UYU":40.5,"EUR":0.86}}"""
            }
            val bytes = body.toByteArray()
            ex.sendResponseHeaders(code, if (bytes.isEmpty()) -1 else bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        val pinned = { m: String -> listOf("pinned/$m") }
        assertEquals("2026-10-20", RatesClient.direct(direct(pinned, floating)).market("2026-10-20").day, "yesterday, from main")
        assertEquals(listOf("/archive/pinned/2026-10", main), asked.toList(), "@2 never asked while main answers")

        asked.clear()
        mainHas = null
        assertEquals("2026-10-09", RatesClient.direct(direct(pinned, floating)).market("2026-10-12").day, "main down: @2 answers, its last day within a week")
        assertEquals(listOf("/archive/pinned/2026-10", main, npm), asked.toList(), "main, then @2, each once")

        asked.clear()
        mainHas = 0
        assertEquals("2026-10-09", RatesClient.direct(direct(pinned, floating)).market("2026-10-12").day, "main without the month: @2 all the same")
        assertEquals(listOf("/archive/pinned/2026-10", main, npm), asked.toList())
    }

    @Test fun aDayThisVersionsMonthLacksComesFromTheNewestReleasesCopyOfIt() = runBlocking {
        val asked = java.util.Collections.synchronizedList(mutableListOf<String>())
        server.removeContext("/")
        server.createContext("/") { ex ->
            val path = ex.requestURI.path
            val body = if (path.startsWith("/archive/")) {
                asked.add(path)
                // This version's October was cut on the 9th; the newest release's has the whole month (the 20th not plausible).
                val days = (1..(if (path.contains("/pinned/")) 9 else 31)).joinToString(",") {
                    "\"2026-10-%02d\":{\"USD\":1,\"UYU\":%s,\"EUR\":%s}".format(it, 40 + it / 100.0, if (it == 20) "-1" else "0.9")
                }
                """{"base":"USD","month":"2026-10","days":{$days}}"""
            } else {
                """{"result":"success","time_last_update_unix":1795478551,"rates":{"USD":1,"UYU":40.5,"EUR":0.86}}"""
            }
            val bytes = body.toByteArray()
            ex.sendResponseHeaders(200, bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        val rates = RatesClient.direct(direct({ listOf("pinned/$it") }, { listOf("floating/$it") }))
        val late = rates.market("2026-10-20")
        assertEquals("2026-10-19", late.day, "the 20th is not plausible: the newest release's 19th")
        assertEquals(40.19, late.perUsd["UYU"]!!, 1e-9)
        assertEquals("2026-10-31", rates.market("2026-10-31").day)
        assertEquals(40.05, rates.market("2026-10-05").perUsd["UYU"]!!, 1e-9, "a day this version has: its own")
        assertEquals(listOf("/archive/pinned/2026-10", "/archive/floating/2026-10"), asked.toList(), "each copy read once")
    }

    @Test fun aMonthReadAgainThatCannotBeReadKeepsItsDays() = runBlocking {
        var down = false
        var now = 1_000_000L
        val asked = java.util.Collections.synchronizedList(mutableListOf<String>())
        server.removeContext("/")
        server.createContext("/") { ex ->
            val path = ex.requestURI.path
            val (code, body) = if (path.startsWith("/archive/")) {
                asked.add(path)
                if (down) 503 to "" else 200 to """{"base":"USD","month":"2025-12","days":{"2025-12-09":{"USD":1,"UYU":40.09},"2025-12-11":{"USD":1,"UYU":40.11}}}"""
            } else {
                200 to """{"result":"success","time_last_update_unix":1795478551,"rates":{"USD":1,"UYU":40.5,"EUR":0.86}}"""
            }
            val bytes = body.toByteArray()
            ex.sendResponseHeaders(code, if (bytes.isEmpty()) -1 else bytes.size.toLong())
            ex.responseBody.use { it.write(bytes) }
        }
        val d = direct({ listOf("pinned/npm/$it", "pinned/tag/$it") }, { listOf("floating/$it") }) { now }
        assertEquals(40.11, d.market("2025-12-11").perUsd["UYU"])
        assertEquals(1, asked.size)
        // Seven hours on, offline: the 10th (not in the month) reads it again, which fails; its days still answer.
        now += 7 * 3_600_000L
        down = true
        assertEquals("2025-12-09", d.market("2025-12-10").day)
        assertEquals(4, asked.size, "this version's two and the newest release's one, once")
        assertEquals(40.11, d.market("2025-12-11").perUsd["UYU"])
        assertEquals("2025-12-09", d.market("2025-12-10").day)
        assertEquals(4, asked.size, "not again within the minute")
        now += 61_000L
        down = false
        assertEquals("2025-12-09", d.market("2025-12-10").day)
        assertEquals(6, asked.size, "a minute later, read again")
    }

    @Test fun aMonthNoCopyHasIsAskedForOnceAMinute() = runBlocking {
        val asked = archive({ 404 }, "2026-10")
        val rates = RatesClient.direct(direct({ listOf("pinned/$it") }, { listOf("floating/$it") }))
        assertEquals(404, assertFailsWith<RatesException> { rates.market("2026-10-20") }.status)
        assertEquals(404, assertFailsWith<RatesException> { rates.market("2026-10-21") }.status)
        // A week walked back twice, all in October: its URLs once, not once a day.
        assertEquals(listOf("/archive/pinned/2026-10", "/archive/floating/2026-10"), asked.toList())
        assertEquals(emptyList<HistoryDay>(), rates.history("USD/UYU", from = "2026-10-01", to = "2026-10-31", source = Source.MARKET))
        assertEquals(4, asked.size, "September once more, October still remembered")
    }

    @Test fun theBanksUnitsAloneAreNoWorkingDay() {
        val one = Spread(6.4, 6.4)
        val saturday = Direct.Reading("2026-11-28", mutableMapOf("UYU" to Spread(1.0, 1.0), "UI" to one), mutableMapOf())
        val friday = Direct.Reading("2026-11-27", mutableMapOf("UYU" to Spread(1.0, 1.0), "UI" to one, "USD" to Spread(40.1, 40.1)), mutableMapOf())
        assertEquals(false, Direct.isWorking(saturday, listOf("USD", "UYU", "UI")))
        assertEquals(true, Direct.isWorking(friday, listOf("USD", "UYU", "UI")))
        assertEquals(true, Direct.isWorking(saturday, listOf("UI", "UYU")))
        assertEquals(9800, Direct.BCU_CODES["UI"])
    }
}
