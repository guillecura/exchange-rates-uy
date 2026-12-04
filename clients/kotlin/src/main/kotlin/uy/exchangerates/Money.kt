// What a currency is called, what it is marked with and how many places it takes, for an app to ask where it writes
// money: the same five lookups as the package's `exchange-rates-uy/money`, under the same names and with the same
// answers (test/golden.json, which the tests ask of these). Synchronous and offline: they read the copy of locale-atlas
// the client carries ([Currencies]), never the network and never a server, so a formatter, a list or a widget can call
// them anywhere, on any thread. From Kotlin, `import uy.exchangerates.currencySymbol`; from Java, `Money.currencySymbol`.
@file:JvmName("Money")

package uy.exchangerates

/**
 * The language a currency is named in for [locale] (a BCP 47 tag or Java's `Locale.toString()`: "es-UY", "es_UY",
 * "pt-PT", "zh-TW"): one of locale-atlas's ten, its exact tag, then its script, then its region, then the language
 * alone ("es-UY" → "es", "pt-PT" → "pt-BR", "zh-TW" → "zh-Hant"), and "en" for a language it has not ("ja", "ko").
 */
fun currencyLanguage(locale: String): String = Currencies.language(locale)

/**
 * What it is called in the language for [locale] ([currencyLanguage]): "peso uruguayo" for "UYU" in "es-UY", English's
 * name where that language has none of its own, and [iso] as given for a code locale-atlas does not have. The code in
 * any case ("usd" is "USD").
 */
fun currencyName(iso: String, locale: String): String = Currencies.name(iso, locale)

/**
 * Its mark: [override] where it is not empty (a currency's own, "U$S" for the dollar, say), else the peso's "$" and
 * every other currency's international symbol ("US$", "R$", "AR$", "€"), else [iso] as given. The code in any case.
 */
@JvmOverloads
fun currencySymbol(iso: String, override: String = ""): String = Currencies.symbol(iso, override)

/**
 * How many places it is written with: ISO 4217's (none for the yen, three for the dinar), the bank's units their own
 * (none for "UI", four for "UP"), and 2 for a currency that has none or a code locale-atlas does not have.
 */
fun currencyPlaces(iso: String): Int = Currencies.places(iso)

/**
 * Whether [iso] is a currency the package knows: an upper-case code locale-atlas has (ISO 4217's in use, the market's
 * own like "CNH", the bank's "UI", "UP" and "UR"). "usd" is not.
 */
fun isKnownCurrency(iso: String): Boolean = Currencies.isKnown(iso)
