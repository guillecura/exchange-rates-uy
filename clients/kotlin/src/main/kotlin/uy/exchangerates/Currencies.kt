package uy.exchangerates

/**
 * What a currency is called, what it is marked with and how many places it takes: locale-atlas's tables ([Atlas],
 * copied into the package by its scripts/atlas.ts), read as the package's `exchange-rates-uy/money` reads them
 * (`currencyLanguage`, `currencyName`, `currencySymbol`, `currencyPlaces`, `isKnownCurrency`), so the server and the
 * three clients answer alike: test/golden.json holds what the JavaScript answers, and the tests ask the same here.
 * Apps ask them through the public functions of the same names (Money.kt).
 */
internal object Currencies {
    class Row(val symbol: String, val places: Int, val region: String)

    /** Every currency, by code. */
    val rows: Map<String, Row> by lazy {
        lines(Atlas.CURRENCIES).associate { f ->
            f[0] to Row(f.getOrElse(1) { "" }, f.getOrNull(2)?.toIntOrNull() ?: 2, f.getOrElse(3) { "" })
        }
    }

    /** Each language's names, by code. */
    val named: Map<String, Map<String, String>> by lazy {
        Atlas.NAMES.mapValues { (_, text) -> lines(text).filter { it.size > 1 }.associate { it[0] to it[1] } }
    }

    /** A table: a line per entry, its fields separated by tabs. */
    fun lines(text: String): List<List<String>> =
        if (text.isEmpty()) emptyList() else text.split('\n').map { it.split('\t') }

    private fun ascii(s: String, counts: IntRange, allowed: (Char) -> Boolean) = s.length in counts && s.all { it.code < 128 && allowed(it) }
    private fun lower(c: Char) = c in 'a'..'z'
    private fun letter(c: Char) = lower(c) || c in 'A'..'Z'
    private fun digit(c: Char) = c in '0'..'9'
    private fun subtags(tag: String) = tag.replace('_', '-').split('-')

    /**
     * The language a currency is named in for [tag] (BCP 47: "es-UY", "pt-PT", "zh-TW"): one of locale-atlas's, by its
     * exact tag, then its script, then its region, then the language alone; English when it has none of that language.
     */
    fun language(tag: String): String {
        val parts = subtags(tag)
        var lang = parts[0].lowercase()
        if (!ascii(lang, 2..3) { lower(it) }) return "en"
        val whole = parts.joinToString("-").lowercase()
        Atlas.LANGUAGES.firstOrNull { it.lowercase() == whole }?.let { return it }
        val rest = parts.drop(1)
        var script = rest.firstOrNull { ascii(it, 4..4) { c -> letter(c) } }?.lowercase()
        val region = rest.firstOrNull { ascii(it, 2..2) { c -> letter(c) } || ascii(it, 3..3) { c -> digit(c) } }?.uppercase()
        if (lang == "yue" && script == null) script = if (region == "CN") "hans" else "hant"
        if (lang == "yue" || lang == "cmn") lang = "zh"
        val same = Atlas.LANGUAGES.filter { subtags(it)[0].lowercase() == lang }
        if (same.isEmpty()) return "en"
        if (lang == "zh" && script == null) script = if (region == "TW" || region == "HK" || region == "MO") "hant" else "hans"
        fun by(test: (String) -> Boolean) = same.firstOrNull { a -> subtags(a).drop(1).any(test) }
        script?.let { s -> by { it.lowercase() == s }?.let { return it } }
        region?.let { r -> by { it.uppercase() == r }?.let { return it } }
        return same.firstOrNull { subtags(it).size == 1 } ?: same[0]
    }

    /** What it is called in the language for [tag]: English's where that language has none of its own, else the code. */
    fun name(iso: String, tag: String): String {
        val code = iso.uppercase()
        return named[language(tag)]?.get(code) ?: named["en"]?.get(code) ?: iso
    }

    /** Its mark: [own] where somebody wrote one, else the peso's `$` and every other's international symbol, else its code. */
    fun symbol(iso: String, own: String = ""): String =
        own.ifEmpty { rows[iso.uppercase()]?.symbol?.ifEmpty { null } ?: iso }

    /** ISO 4217's places, 2 where it gives none. */
    fun places(iso: String): Int = rows[iso.uppercase()]?.places ?: 2

    /** Whether [iso] is an upper-case code locale-atlas has. */
    fun isKnown(iso: String): Boolean = iso in rows
}
