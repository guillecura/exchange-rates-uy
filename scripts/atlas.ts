/**
 * The currencies' names, marks and places, copied from locale-atlas (https://github.com/guillecura/locale-atlas, MIT)
 * into the package, so the server and the JavaScript, Swift and Kotlin clients answer alike and the package keeps zero
 * runtime dependencies: locale-atlas is a devDependency, and this script is the only thing that reads it.
 *
 *   node scripts/atlas.ts            # writes every copy from the installed locale-atlas (after npm ci, or npm update locale-atlas)
 *   node scripts/atlas.ts --check    # fails when a copy is not what the installed locale-atlas makes
 *
 * The same two tables, as the same strings, go to each platform: `src/rates/atlas.ts` (the server and the JavaScript
 * client), the Swift client's `Atlas.swift` and the Kotlin client's `Atlas.kt`. And `test/golden.json`: what the
 * JavaScript lookups (`src/rates/money.ts`) answer, which the Swift and Kotlin tests ask their own and must answer
 * alike. `test/atlas.test.ts` fails when a copy is not what this makes of the locale-atlas package-lock.json installs,
 * so a stale copy fails CI; the archive's workflow takes a newer locale-atlas 1.x and runs this before it releases.
 *
 * - `CURRENCIES`: every currency locale-atlas has (ISO 4217's in use, the market's own, the units of account, the
 *   bank's UI, UP and UR among them, and the withdrawn codes the market still quotes), a line each: its code, its mark,
 *   its places, its region and its kind, separated by tabs.
 * - `NAMES`: each of locale-atlas's languages, a line per currency: its code and its name. English names every one;
 *   any other language keeps only the names that differ from English's, which is what a lookup falls back to.
 *
 * The mark is one of the three locale-atlas gives (the code, the international symbol, the local one): the peso's own
 * local `$`, and every other currency's international one (`US$`, `R$`, `AR$`, `€`), which is how Uruguay writes them
 * beside the peso. A kept currency's own mark (the panel's) still wins over it. The places are ISO 4217's minor units,
 * and 2 where it gives none (`UR`, `XAU`, `XDR`). The region is the one whose flag stands for the currency, else the
 * only place it is used (`UI` → `UY`), and empty for several places' or none's: the admin catalogue names it. The kind is
 * locale-atlas's (`national`, `fund`, `metal`, `unit-of-account`…): the catalogue leaves out the kinds no source here
 * quotes (`everyCurrency`). The clients read the first four fields and leave the rest.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { currencies, languages, names, VERSION } from "locale-atlas";

const ROOT = new URL("../", import.meta.url);

/** Where each copy goes. */
export const FILES = {
  js: "src/rates/atlas.ts",
  swift: "clients/swift/Sources/ExchangeRatesUY/Atlas.swift",
  kotlin: "clients/kotlin/src/main/kotlin/uy/exchangerates/Atlas.kt",
  golden: "test/golden.json",
} as const;

/** The currency shown with its local mark: the one every other is read against here. */
export const HOME = "UYU";

/** The tables, as every platform carries them. */
export interface Tables {
  version: string;
  languages: string[];
  currencies: string;
  names: Record<string, string>;
}

/** A field as the tables keep it: one line, no tab, never empty. */
function field(value: string | null | undefined, what: string): string {
  if (typeof value !== "string" || value === "" || /[\t\n\r]/.test(value)) throw new Error(`${what}: ${JSON.stringify(value)}`);
  return value;
}

/** The tables, from the installed locale-atlas. */
export async function tables(): Promise<Tables> {
  const all = currencies();
  const lines = all.map((c) => {
    const mark = field(c.code === HOME ? c.symbols.local : c.symbols.international, `${c.code}'s mark`);
    const region = c.flagRegion ?? (c.countries.length === 1 ? c.countries[0]! : "");
    return [c.code, mark, String(c.minorUnits ?? 2), region, field(c.kind, `${c.code}'s kind`)].join("\t");
  });
  const en = await names("en");
  const named: Record<string, string> = {};
  for (const tag of languages) {
    const n = await names(tag);
    named[tag] = all
      .map((c) => [c.code, field(n.currency(c.code), `${c.code} in ${tag}`)] as const)
      .filter(([code, name]) => tag === "en" || name !== en.currency(code))
      .map(([code, name]) => `${code}\t${name}`)
      .join("\n");
  }
  return { version: VERSION, languages: [...languages], currencies: lines.join("\n"), names: named };
}

const HEADER = (t: Tables) =>
  `Made by scripts/atlas.ts from locale-atlas ${t.version} (https://github.com/guillecura/locale-atlas, MIT, Guille Cura): never edit it by hand.`;

/** A string as a Swift or Kotlin literal: what both need escaped, and `$` for Kotlin's templates. */
function literal(s: string, kotlin: boolean): string {
  let out = '"';
  for (const ch of s) {
    if (ch === "\\") out += "\\\\";
    else if (ch === '"') out += '\\"';
    else if (ch === "\n") out += "\\n";
    else if (ch === "\t") out += "\\t";
    else if (ch === "\r") out += "\\r";
    else if (kotlin && ch === "$") out += "\\$";
    else if (ch < " ") out += kotlin ? `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}` : `\\u{${ch.charCodeAt(0).toString(16)}}`;
    else out += ch;
  }
  return `${out}"`;
}

export function renderJs(t: Tables): string {
  return `// ${HEADER(t)}

/** The locale-atlas version these tables are copied from. */
export const ATLAS_VERSION = ${JSON.stringify(t.version)};

/** The languages currencies are named in, as locale-atlas tags them. */
export const ATLAS_LANGUAGES: readonly string[] = ${JSON.stringify(t.languages)};

/** Every currency, a line each: its code, its mark, its places, its region and its kind, separated by tabs. */
export const ATLAS_CURRENCIES = ${JSON.stringify(t.currencies)};

/** Each language's names, a line per currency: its code and its name. English names every one; the rest, where they differ. */
export const ATLAS_NAMES: Readonly<Record<string, string>> = {
${t.languages.map((l) => `  ${JSON.stringify(l)}: ${JSON.stringify(t.names[l])},`).join("\n")}
};
`;
}

export function renderSwift(t: Tables): string {
  return `// ${HEADER(t)}

/// The currencies' names, marks and places, copied from locale-atlas: the same strings as the package's
/// src/rates/atlas.ts and the Kotlin client's Atlas.kt. \`Currencies\` reads them.
enum Atlas {
    /// The locale-atlas version these tables are copied from.
    static let version = ${literal(t.version, false)}
    /// The languages currencies are named in, as locale-atlas tags them.
    static let languages: [String] = [${t.languages.map((l) => literal(l, false)).join(", ")}]
    /// Every currency, a line each: its code, its mark, its places, its region and its kind, separated by tabs.
    static let currencies: String = ${literal(t.currencies, false)}
    /// Each language's names, a line per currency: its code and its name. English names every one; the rest, where they differ.
    static let names: [String: String] = [
${t.languages.map((l) => `        ${literal(l, false)}: ${literal(t.names[l]!, false)},`).join("\n")}
    ]
}
`;
}

export function renderKotlin(t: Tables): string {
  return `// ${HEADER(t)}
package uy.exchangerates

/**
 * The currencies' names, marks and places, copied from locale-atlas: the same strings as the package's
 * src/rates/atlas.ts and the Swift client's Atlas.swift. [Currencies] reads them.
 */
internal object Atlas {
    /** The locale-atlas version these tables are copied from. */
    const val VERSION = ${literal(t.version, true)}

    /** The languages currencies are named in, as locale-atlas tags them. */
    val LANGUAGES: List<String> = listOf(${t.languages.map((l) => literal(l, true)).join(", ")})

    /** Every currency, a line each: its code, its mark, its places, its region and its kind, separated by tabs. */
    const val CURRENCIES = ${literal(t.currencies, true)}

    /** Each language's names, a line per currency: its code and its name. English names every one; the rest, where they differ. */
    val NAMES: Map<String, String> = mapOf(
${t.languages.map((l) => `        ${literal(l, true)} to ${literal(t.names[l]!, true)},`).join("\n")}
    )
}
`;
}

/**
 * Tags asked of the language matching: every kind locale-atlas matches, some it has no language for, the ones an app
 * hands over from its platform (Foundation's `Locale.current.identifier`, Java's `Locale.toString()`), and a `_` a
 * combining mark follows (`es_\u0301UY`), still a separator, as JavaScript reads it.
 */
export const LANGUAGE_QUERIES = [
  "en", "es", "es-UY", "es_UY", "ES", "es-419", "pt", "pt-PT", "pt-BR", "pt_br", "fr-CA", "de-AT", "it-CH", "ru-RU",
  "ar-EG", "zh", "zh-CN", "zh-SG", "zh-TW", "zh-HK", "zh-MO", "zh-Hant", "zh-Hans", "zh-Hant-CN", "zh-Hans-TW",
  "zh_Hant_HK", "yue", "yue-HK", "yue-CN", "yue-Hans", "cmn", "cmn-TW", "cmn-Hans-CN", "en-GB", "ja", "ja-JP", "ko",
  "sr-Latn-RS", "nb", "*", "", "x-private", "e", "toolong", "zh-Hant_TW", "zh_TW_#Hant", "es_UY@calendar=gregorian",
  "es_\u0301UY",
];
/**
 * Codes asked of every lookup: in any case (`uſd` is `USD` upper-cased), units, market codes, and strings that are none,
 * `\u212AWD` among them: a Kelvin sign, not a K, which is no code, though Swift's `==` takes it for `KWD`.
 */
export const CODE_QUERIES = [
  "UYU", "usd", "Eur", "BRL", "ARS", "CNY", "CNH", "JPY", "KWD", "UI", "ui", "UP", "UR", "UYI", "GGP", "XAU", "XDR",
  "HRK", "ZZZ", "", "UY", "UYUU", " UYU", "uſd", "\u212AWD",
];
/** Tags whose names are asked for those codes, through the matching. */
const ASKED = ["es-UY", "pt-PT", "zh-TW", "fr-CA", "ja", "", "*"];

/** What the JavaScript lookups answer now: test/golden.json, which Swift and Kotlin must answer alike. */
export async function golden(t: Tables) {
  const m = await import("../src/rates/money.ts");
  const codes = t.currencies.split("\n").map((line) => line.split("\t")[0]!);
  return {
    atlas: t.version,
    languages: t.languages,
    language: Object.fromEntries(LANGUAGE_QUERIES.map((q) => [q, m.currencyLanguage(q)])),
    names: Object.fromEntries(t.languages.map((l) => [l, Object.fromEntries(codes.map((c) => [c, m.currencyName(c, l)]))])),
    asked: Object.fromEntries(ASKED.map((q) => [q, Object.fromEntries(CODE_QUERIES.map((c) => [c, m.currencyName(c, q)]))])),
    marks: Object.fromEntries(codes.map((c) => [c, [m.currencySymbol(c), m.currencyPlaces(c)]])),
    codes: Object.fromEntries(
      CODE_QUERIES.map((c) => [
        c,
        {
          known: m.isKnownCurrency(c),
          symbol: m.currencySymbol(c),
          blank: m.currencySymbol(c, ""),
          own: m.currencySymbol(c, "U$S"),
          places: m.currencyPlaces(c),
        },
      ]),
    ),
  };
}

/** JSON with one line per entry two levels down, so a change reads as the language or code it is in. */
function format(value: unknown): string {
  const write = (v: unknown, depth: number, pad: string): string => {
    if (depth >= 2 || v === null || typeof v !== "object" || Array.isArray(v)) return JSON.stringify(v);
    const inner = `${pad}  `;
    const entries = Object.entries(v as Record<string, unknown>).map(([k, x]) => `${inner}${JSON.stringify(k)}: ${write(x, depth + 1, inner)}`);
    return entries.length ? `{\n${entries.join(",\n")}\n${pad}}` : "{}";
  };
  return `${write(value, 0, "")}\n`;
}

const read = (file: string): string => {
  try {
    return readFileSync(new URL(file, ROOT), "utf8");
  } catch {
    return "";
  }
};

/**
 * Makes every copy from the installed locale-atlas and answers the files that are not what it makes (written, unless
 * `check`), and every copy's size in bytes. The golden file is what the lookups answer from the tables on disk, so it
 * is made after they are written, in a process that has not read them yet (as `node scripts/atlas.ts` runs).
 */
export async function run({ check = false } = {}): Promise<{ changed: string[]; sizes: Record<string, number> }> {
  const t = await tables();
  const changed: string[] = [];
  const sizes: Record<string, number> = {};
  const put = (file: string, text: string) => {
    sizes[file] = Buffer.byteLength(text);
    if (read(file) === text) return;
    changed.push(file);
    if (!check) writeFileSync(new URL(file, ROOT), text);
  };
  put(FILES.js, renderJs(t));
  put(FILES.swift, renderSwift(t));
  put(FILES.kotlin, renderKotlin(t));
  put(FILES.golden, format(await golden(t)));
  return { changed, sizes };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const check = process.argv.includes("--check");
  const { changed, sizes } = await run({ check });
  if (check && changed.length) {
    console.error(`not what locale-atlas ${VERSION} makes: ${changed.join(", ")}. Run node scripts/atlas.ts`);
    process.exit(1);
  }
  console.log(JSON.stringify({ atlas: VERSION, changed, sizes }));
}
