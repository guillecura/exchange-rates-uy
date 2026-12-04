/**
 * What a currency is called, what it is marked with, and how a price is written.
 *
 * Nothing here is stored. A currency is its code, and what it is called, what it is
 * marked with and how many places it takes come from locale-atlas
 * (https://github.com/guillecura/locale-atlas), copied into the package by
 * `scripts/atlas.ts` (`atlas.ts`): the yen takes no decimals, the taka is ৳ and CNY
 * is "yuan chino" in Spanish and "renminbi" in English, the same on the server, in
 * the browser and in the Swift and Kotlin clients, which carry the same tables. Each
 * platform's own `Intl` or `Locale` answers a little differently, and changes when
 * the system updates rather than when the package does; the platform only writes
 * the figures, grouped and pointed the way the locale writes them. A copy in a
 * column would be a fact that can go stale, and three fields somebody has to type
 * to add a currency.
 *
 * It is not `server-only`: a price is drawn on a screen, so this has to reach the
 * browser. Nothing in it opens a database: the only things the server keeps about
 * a currency are that it is kept and, where somebody wrote one, its own mark.
 *
 * ## Why prices are not written with the symbol alone
 *
 * Because a symbol does not say which currency it is. The one each country writes
 * for its own money is the same for many:
 *
 *     USD $   UYU $   ARS $   CLP $
 *     CNY ¥   JPY ¥
 *
 * A ledger kept in dollars and pesos that draws "$ 1.234,50" has said nothing. So
 * money is written with the code (`USD 1,234.50`) wherever more than one currency
 * can appear, which in this office is everywhere, and the symbol is for the places
 * that have already said which currency they are talking about.
 */
import { ATLAS_CURRENCIES, ATLAS_LANGUAGES, ATLAS_NAMES } from "./atlas.ts";
import { BCU_DAILY_UNITS } from "./bcu.ts";

/** A table of `atlas.ts`: a line per entry, its fields separated by tabs. */
const lines = (text: string): string[][] => (text ? text.split("\n").map((line) => line.split("\t")) : []);

interface Row {
  symbol: string;
  places: number;
  region: string;
  /** locale-atlas's: `national`, `supranational`, `fund`, `metal`, `offshore`, `local-issue`, `unit-of-account`, `historic`. */
  kind: string;
}

let ROWS: Map<string, Row> | null = null;
const rows = () =>
  (ROWS ??= new Map(
    lines(ATLAS_CURRENCIES).map(([iso = "", symbol = "", places = "2", region = "", kind = ""]) => [
      iso,
      { symbol, places: Number(places), region, kind },
    ]),
  ));

const NAMED = new Map<string, Map<string, string>>();
const named = (language: string): Map<string, string> => {
  let table = NAMED.get(language);
  if (!table) NAMED.set(language, (table = new Map(lines(ATLAS_NAMES[language] ?? "").map(([iso = "", name = ""]) => [iso, name]))));
  return table;
};

const subtags = (tag: string) => tag.replace(/_/g, "-").split("-");

/**
 * The language a currency is named in for `locale` (a BCP 47 tag: `es-UY`, `pt-PT`, `zh-TW`): one of locale-atlas's
 * ten, matched as locale-atlas matches a tag (its exact tag, then its script, then its region, then the language
 * alone: `es-UY` → `es`, `pt-PT` → `pt-BR`, `zh-TW` → `zh-Hant`), and English when it has none of that language
 * (`ja`, `ko`). The Swift and Kotlin clients take the same steps.
 */
export function currencyLanguage(locale: string): string {
  const parts = subtags(String(locale));
  let lang = parts[0]!.toLowerCase();
  if (!/^[a-z]{2,3}$/.test(lang)) return "en";
  const whole = parts.join("-").toLowerCase();
  const exact = ATLAS_LANGUAGES.find((a) => a.toLowerCase() === whole);
  if (exact) return exact;
  const rest = parts.slice(1);
  let script = rest.find((p) => /^[A-Za-z]{4}$/.test(p))?.toLowerCase();
  const region = rest.find((p) => /^([A-Za-z]{2}|[0-9]{3})$/.test(p))?.toUpperCase();
  if (lang === "yue") script ??= region === "CN" ? "hans" : "hant";
  if (lang === "yue" || lang === "cmn") lang = "zh";
  const same = ATLAS_LANGUAGES.filter((a) => subtags(a)[0]!.toLowerCase() === lang);
  if (!same.length) return "en";
  if (lang === "zh") script ??= region === "TW" || region === "HK" || region === "MO" ? "hant" : "hans";
  const by = (test: (p: string) => boolean) => same.find((a) => subtags(a).slice(1).some(test));
  return (
    (script && by((p) => p.toLowerCase() === script)) ||
    (region && by((p) => p.toUpperCase() === region)) ||
    same.find((a) => subtags(a).length === 1) ||
    same[0]!
  );
}

/**
 * The mark: the office's own where it wrote one down, locale-atlas's otherwise.
 *
 * locale-atlas's is the peso's own `$`, and every other currency's international
 * symbol: `US$`, `R$`, `AR$`, `€`, `£`, which is how they are written beside the peso
 * in Uruguay. Where the office wants another (`U$S` for the dollar, say), it writes it
 * (a kept currency's `symbol`), and that wins.
 *
 * Falls back to the code where a currency has no symbol at all, which is the truth
 * about it and not a gap.
 */
export function currencySymbol(iso: string, override = ""): string {
  if (override) return override;
  return rows().get(iso.toUpperCase())?.symbol || iso;
}

/**
 * What it is called, in the language the screen is being read in: locale-atlas's
 * name in the nearest of its languages (`currencyLanguage`), English's where that one
 * has none of its own, and the code for a currency it does not know.
 */
export function currencyName(iso: string, locale: string): string {
  const code = iso.toUpperCase();
  return named(currencyLanguage(locale)).get(code) ?? named("en").get(code) ?? iso;
}

/**
 * How many places it is written with: ISO 4217's, none for the yen, three for the
 * dinar; the bank's units their own (none for the Unidad Indexada, four for the
 * Previsional); two where there are none (gold, the IMF's drawing rights, the Unidad
 * Reajustable).
 */
export function currencyPlaces(iso: string): number {
  return rows().get(iso.toUpperCase())?.places ?? 2;
}

/**
 * Whether a string is a currency the package knows: an upper-case code locale-atlas
 * has (ISO 4217's in use, the market's own like `CNH` and `GGP`, the units of
 * account, the bank's `UI`, `UP` and `UR` among them).
 */
export function isKnownCurrency(iso: string): boolean {
  return rows().has(iso);
}

/**
 * Where it is the money, in the language the screen is being read in.
 *
 * Not a table of names: locale-atlas says which region a currency is (the one whose
 * flag stands for it, else the only place it is used: `UI` is Uruguay's) and the
 * region's own name comes from the platform. A currency several places share (`XAF`)
 * or none's (`XDR`, gold) gets nothing, which is the truth.
 *
 * For a code locale-atlas does not have, its first two letters, which for an ISO
 * code are its country's; except for the codes that start with X, the standard's way
 * of saying "this is not a country's money". `Intl` answers `XA` with
 * "Pseudo-Accents", a locale kept for testing.
 */
export function currencyCountry(iso: string, locale: string): string {
  const region = rows().get(iso.toUpperCase())?.region ?? (iso.startsWith("X") ? "" : iso.slice(0, 2));
  if (!region) return "";

  try {
    const name = new Intl.DisplayNames([locale], { type: "region" }).of(region);

    /* It hands the code back when it does not know it, and a two letter code is not
       a country's name. */
    return name && name !== region ? name : "";
  } catch {
    return "";
  }
}

/**
 * Every currency that can be kept, for picking one off a list.
 *
 * Every one the package knows (`isKnownCurrency`) but the kinds neither the bank
 * nor the market quotes: the funds (`UYI`, `CLF`), the metals (`XAU`) and another
 * country's units of account (`UVA`). A currency picked from those would never get a
 * rate, and `UYI` and `UYW`, named like the bank's `UI` and `UP`, would sit beside
 * them. The bank's own units are in.
 *
 * The point of the list is that nobody has to know the code. Somebody adding the
 * Argentine peso knows the word "Argentina" and not that it is `ARS`, so each one
 * carries what it is called and where it is from, and the search box reads all
 * three.
 *
 * The name and the country travel apart as well, for a screen that draws them in
 * columns. A client screen gets this list from its server and does not build it
 * again: the names are the package's, but the countries are the platform's, and
 * Node's and the browser's are different versions (one says "Hong Kong SAR China"
 * where the other says "Hong Kong"), so a list built on both sides never hydrates.
 */
export function everyCurrency(
  locale: string,
): { iso: string; name: string; country: string; label: string }[] {
  return [...rows()].filter(([iso, row]) => KEPT.has(row.kind) || BCU_DAILY_UNITS.has(iso)).map(([iso]) => {
    const name = currencyName(iso, locale);
    const country = currencyCountry(iso, locale);

    return {
      iso,
      name,
      country,
      label: [iso, name, country].filter(Boolean).join(" · "),
    };
  });
}

/** The kinds of currency `everyCurrency` lists, the bank's units of account aside. */
const KEPT = new Set(["national", "historic", "offshore", "supranational", "local-issue"]);

/**
 * A price, written so it says which currency it is.
 *
 * The code and not the symbol, for the reason above, and the currency's own places
 * (`currencyPlaces`). `Intl` puts the code where the locale puts it and groups and
 * rounds the way the locale does, which is the whole point of not doing this by hand;
 * a code it does not take (`UI`) goes in front of the figure, grouped and pointed the
 * same way (`UP 1,5000` in Spanish, not `UP 1.5000`).
 */
export function money(amount: number, iso: string, locale: string): string {
  const places = currencyPlaces(iso);

  try {
    return new Intl.NumberFormat(locale, {
      style: "currency",
      currency: iso,
      currencyDisplay: "code",
      minimumFractionDigits: places,
      maximumFractionDigits: places,
    }).format(amount);
  } catch {
    try {
      return `${iso} ${new Intl.NumberFormat(locale, { minimumFractionDigits: places, maximumFractionDigits: places }).format(amount)}`;
    } catch {
      return `${iso} ${amount.toFixed(places)}`;
    }
  }
}

/**
 * How many places a rate is written with.
 *
 * Not a fixed count. A rate is not an amount of money, it is a ratio, and the ratios
 * this office reads run from 0.00066 to 1506: two places is right for one end and
 * says nothing at all at the other.
 *
 * What holds across all of them is **four digits that mean something**. Where the
 * whole part already has four, there are no decimals to write; where it has one,
 * three follow it:
 *
 *   1506.9002 → 1507      four before the point, so none after
 *   40.0784   → 40.08     two before, two after
 *   6.7387    → 6.739     one before, three after
 *   1.1666    → 1.167     the same
 *   0.024951  → 0.0250    under one the zeros are not digits: past them, then three
 *   0.000664  → 0.000664  the same three, three zeros later
 *
 * The last two are the one case that is not simply four: below one the leading zeros
 * are notation and not information, so the count starts after them. A peso against
 * the dollar written to two places is `0.02`, which is not a rate, it is a shrug.
 */
export function ratePlaces(value: number): number {
  const size = Math.abs(value);

  if (!Number.isFinite(size) || size === 0) return 2;

  if (size >= 1) {
    /* How many digits the whole part is already spending. */
    const whole = Math.floor(Math.log10(size)) + 1;

    const places = Math.max(SIGNIFICANT - whole, 0);

    /*
     * And two of them at least, until the whole part is four digits long.
     *
     * Four significant on its own would write a taka at 122.5, and a rate of a
     * hundred and something is the same kind of figure as one of forty: it is read
     * to the cent, and one place there is a rounding somebody has to think about.
     * The floor lifts only where it changes something (from ten to a thousand)
     * because past a thousand the cents are noise and below ten there is room for
     * three without the floor being reached at all.
     */
    return whole >= SIGNIFICANT ? places : Math.max(places, 2);
  }

  /* Past the zeros and then three that mean something. `log10` of 0.0249 is -1.6,
     whose floor is -2, so there is one zero to clear. Capped at eight, past which a
     rate is not being read, it is being stared at. */
  return Math.min(-Math.floor(Math.log10(size)) + SIGNIFICANT - 2, 8);
}

/** How much of a rate anybody actually reads. See `ratePlaces`. */
const SIGNIFICANT = 4;

/**
 * The tag a plain number gets formatted under.
 *
 * Spanish does not separate four digits: a rate of a thousand five hundred is
 * `1507`, and the point comes in from five digits up (`10.500`). That is the RAE's
 * rule and the SI's, and English is the other way: `1,507` from a thousand. Both
 * are right in their own language.
 *
 * `Intl` knows it, and knows it under the bare language: asked for `es` it writes
 * `1507` and asked for `es-AR` or `es-UY` it writes `1.507`. That is a hole in those
 * two locales' data and not a different rule in those two countries, so what gets
 * handed over is the language.
 *
 * Only for a plain number. A date or an amount of money has real regional shape,
 * which is why this is here and not applied to everything that formats.
 */
function forNumbers(locale: string): string {
  try {
    return new Intl.Locale(locale).language;
  } catch {
    return locale;
  }
}

/**
 * A rate, written for the language the screen is being read in.
 *
 * The places come from the figure itself (`ratePlaces`) and the grouping and the
 * decimal mark come from the locale, which is the whole reason this goes through
 * `Intl` and not through `toFixed`. An Uruguayan reader writes a thousand and a half
 * as `1.506,90` and an English one as `1,506.90`, and a screen that picks one of
 * those and hands it to everybody is wrong for half the office.
 */
export function rate(value: number, locale: string): string {
  const places = ratePlaces(value);

  try {
    return new Intl.NumberFormat(forNumbers(locale), {
      minimumFractionDigits: places,
      maximumFractionDigits: places,
    }).format(value);
  } catch {
    return value.toFixed(places);
  }
}

/**
 * A figure with the currency's own mark on it, and the sign in front of everything.
 *
 * `Intl` writes a negative amount as `-US$ 12.00`, which puts the minus in front of
 * the mark and reads for a beat as a negative dollar rather than as an amount that
 * is negative. What is negative is the quantity, so the sign goes where the quantity
 * starts: `US$ -12.00`.
 *
 * And the mark and not the code, for a box whose column already says which currency
 * it is in: `USD 1,368,796.65` down three rows is the word said three times, and
 * what the reader is comparing is the figures. The code is right where more than one
 * currency can turn up in the same column, which is why `money` still writes it.
 */
export function marked(amount: number, iso: string, symbol: string, locale: string): string {
  const size = Math.abs(amount);
  const places = currencyPlaces(iso);

  let body: string;

  try {
    body = new Intl.NumberFormat(forNumbers(locale), {
      minimumFractionDigits: places,
      maximumFractionDigits: places,
    }).format(size);
  } catch {
    body = size.toFixed(places);
  }

  return `${currencySymbol(iso, symbol)} ${amount < 0 ? "-" : ""}${body}`;
}
