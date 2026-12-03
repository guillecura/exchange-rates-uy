package uy.exchangerates

import java.io.File
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertTrue
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

/**
 * The currencies are named, marked and placed as the JavaScript names, marks and places them: test/golden.json is what
 * it answers (scripts/atlas.ts writes it beside the tables, and npm test fails when it is stale), and here the Kotlin
 * client answers the same questions. Gradle runs the tests in clients/kotlin, two folders below the repository's root.
 */
class CurrenciesTest {
    private val golden: JsonObject = Json.parseToJsonElement(File("../../test/golden.json").readText()).jsonObject

    private fun table(key: String): JsonObject = golden.getValue(key).jsonObject
    private fun strings(o: JsonObject): Map<String, String> = o.mapValues { it.value.jsonPrimitive.content }

    @Test fun theSameTables() {
        assertEquals(golden.getValue("atlas").jsonPrimitive.content, Atlas.VERSION)
        assertEquals(golden.getValue("languages").jsonArray.map { it.jsonPrimitive.content }, Atlas.LANGUAGES)
        val marks = table("marks")
        assertEquals(marks.keys, Currencies.rows.keys)
        for ((code, expected) in marks) {
            assertEquals(expected.jsonArray[0].jsonPrimitive.content, Currencies.symbol(code), code)
            assertEquals(expected.jsonArray[1].jsonPrimitive.int, Currencies.places(code), code)
            assertTrue(Currencies.isKnown(code), code)
        }
    }

    @Test fun theLanguageMatchedAlike() {
        val language = strings(table("language"))
        assertTrue(language.isNotEmpty())
        for ((tag, expected) in language) assertEquals(expected, Currencies.language(tag), tag)
    }

    @Test fun everyNameInEveryLanguage() {
        val names = table("names")
        assertEquals(Atlas.LANGUAGES.toSet(), names.keys)
        for ((lang, byCode) in names) {
            for ((code, expected) in strings(byCode.jsonObject)) assertEquals(expected, Currencies.name(code, lang), "$code in $lang")
        }
        for ((tag, byCode) in table("asked")) {
            for ((code, expected) in strings(byCode.jsonObject)) assertEquals(expected, Currencies.name(code, tag), "$code in $tag")
        }
    }

    @Test fun codesOfEveryKind() {
        val codes = table("codes")
        assertTrue(codes.isNotEmpty())
        for ((code, e) in codes) {
            val expected = e.jsonObject
            assertEquals(expected.getValue("known").jsonPrimitive.boolean, Currencies.isKnown(code), code)
            assertEquals(expected.getValue("symbol").jsonPrimitive.content, Currencies.symbol(code), code)
            assertEquals(expected.getValue("own").jsonPrimitive.content, Currencies.symbol(code, "U\$S"), code)
            assertEquals(expected.getValue("places").jsonPrimitive.int, Currencies.places(code), code)
        }
    }

    @Test fun aDirectClientsCurrencies() = runBlocking {
        val rates = RatesClient.direct(listOf("USD/UYU"), currencies = listOf("UI"))
        assertEquals(
            listOf(
                Currency("USD", "dólar estadounidense", "US\$", 2, true),
                Currency("UYU", "peso uruguayo", "\$", 2, true),
                Currency("UI", "Unidad Indexada", "UI", 0, true),
            ),
            rates.currencies("es-UY"),
        )
    }
}
