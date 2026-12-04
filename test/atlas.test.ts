import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { currencies, language, languages, names } from "locale-atlas";
import { CODE_QUERIES, FILES, LANGUAGE_QUERIES, run } from "../scripts/atlas.ts";
import { ATLAS_VERSION } from "../src/rates/atlas.ts";
import {
  currencyCountry, currencyLanguage, currencyName, currencyPlaces, currencySymbol, everyCurrency, isKnownCurrency, marked, money,
} from "../src/money.ts";

// The currencies' names, marks and places are locale-atlas's, copied into the package by scripts/atlas.ts: the same
// tables, as the same strings, in src/rates/atlas.ts and the Swift and Kotlin clients' Atlas files, and test/golden.json
// what the JavaScript answers, which the Swift and Kotlin tests ask their own. A copy left behind fails here.

const read = (file: string): string => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

test("every copy is what scripts/atlas.ts makes of the locale-atlas package-lock.json installs (node scripts/atlas.ts)", async () => {
  const lock = (JSON.parse(read("package-lock.json")) as { packages: Record<string, { version?: string }> }).packages["node_modules/locale-atlas"]?.version;
  assert.ok(lock, "package-lock.json has locale-atlas");
  assert.equal((JSON.parse(read("node_modules/locale-atlas/package.json")) as { version: string }).version, lock, "node_modules is not package-lock.json's: npm ci");
  assert.equal(ATLAS_VERSION, lock, `the copy is locale-atlas ${ATLAS_VERSION}'s, package-lock.json's is ${lock}: node scripts/atlas.ts`);
  for (const file of [FILES.js, FILES.swift, FILES.kotlin]) assert.ok(read(file).includes(`from locale-atlas ${lock} `), file);
  const { changed } = await run({ check: true });
  assert.deepEqual(changed, [], "not what locale-atlas makes: node scripts/atlas.ts");
  const golden = JSON.parse(read(FILES.golden)) as { atlas: string; language: Record<string, string>; codes: Record<string, unknown> };
  assert.equal(golden.atlas, lock);
  assert.deepEqual(Object.keys(golden.language), LANGUAGE_QUERIES);
  assert.deepEqual(Object.keys(golden.codes), CODE_QUERIES);
});

test("the copy answers as locale-atlas does: its languages matched its way, its names, every currency it has", async () => {
  for (const q of LANGUAGE_QUERIES) assert.equal(currencyLanguage(q), language([q]), q);
  const all = currencies();
  for (const tag of languages) {
    const n = await names(tag);
    for (const c of all) assert.equal(currencyName(c.code, tag), n.currency(c.code), `${c.code} in ${tag}`);
  }
  for (const c of all) {
    assert.equal(isKnownCurrency(c.code), true, c.code);
    assert.equal(currencySymbol(c.code), c.code === "UYU" ? c.symbols.local : c.symbols.international, c.code);
    assert.equal(currencyPlaces(c.code), c.minorUnits ?? 2, c.code);
  }
  const unquoted = new Set(["fund", "metal", "unit-of-account"]);
  assert.deepEqual(
    everyCurrency("en").map((c) => c.iso),
    all.filter((c) => !unquoted.has(c.kind) || ["UI", "UP", "UR"].includes(c.code)).map((c) => c.code),
    "every currency but the kinds no source here quotes, the bank's units of account kept",
  );
});

test("the list to pick from leaves out what neither the bank nor the market quotes, and the funds named like the bank's units", () => {
  const listed = new Set(everyCurrency("es").map((c) => c.iso));
  for (const iso of ["UYU", "USD", "UI", "UP", "UR", "CNH", "GGP", "HRK", "EUR", "XDR"]) assert.ok(listed.has(iso), iso);
  for (const iso of ["UYI", "UYW", "CLF", "XAU", "XAG", "UVA", "UTM", "UFV"]) assert.ok(!listed.has(iso), iso);
  assert.equal(currencyName("UYI", "es"), "Unidad Indexada", "still known, and named like the bank's UI");
  assert.equal(isKnownCurrency("UYI"), true);
});

test("names in ten languages, the nearest for another, English for the rest; the peso's $ and the others' international marks", () => {
  assert.equal(currencyName("UYU", "es"), "peso uruguayo");
  assert.equal(currencyName("uyu", "es-UY"), "peso uruguayo");
  assert.equal(currencyName("UYU", "pt-PT"), "peso uruguaio", "the README's: the nearest of locale-atlas's languages");
  assert.equal(currencyName("USD", "es"), "dólar estadounidense");
  assert.equal(currencyName("USD", "pt-PT"), "dólar americano");
  assert.equal(currencyName("CNY", "zh-TW"), "人民幣");
  assert.equal(currencyName("JPY", "ja"), "Japanese yen", "a language locale-atlas has not: English");
  assert.equal(currencyName("UI", "en"), "Unidad Indexada");
  assert.equal(currencyName("ZZZ", "es"), "ZZZ");

  assert.equal(currencySymbol("UYU"), "$");
  assert.equal(currencySymbol("USD"), "US$");
  assert.equal(currencySymbol("BRL"), "R$");
  assert.equal(currencySymbol("ARS"), "AR$");
  assert.equal(currencySymbol("EUR"), "€");
  assert.equal(currencySymbol("UI"), "UI");
  assert.equal(currencySymbol("USD", "U$S"), "U$S", "the office's own mark wins");
  assert.equal(currencySymbol("USD", ""), "US$", "an empty one does not");
  assert.equal(currencySymbol("ZZZ"), "ZZZ");
  assert.equal(currencySymbol("zzz"), "zzz", "a code it does not know, as it was given");

  assert.deepEqual(["UYU", "JPY", "KWD", "COP", "UI", "UP", "UR", "XAU"].map(currencyPlaces), [2, 0, 3, 2, 0, 4, 2, 2]);
  assert.deepEqual(["UYU", "UI", "UP", "UR", "CNH", "GGP", "usd", "ZZZ", ""].map(isKnownCurrency), [true, true, true, true, true, true, false, false, false]);
  assert.deepEqual(["es_UY", "pt-PT", "zh-TW", "ko"].map(currencyLanguage), ["es", "pt-BR", "zh-Hant", "en"]);

  assert.equal(currencyCountry("UI", "es"), "Uruguay", "a unit of account is its only country's");
  assert.equal(currencyCountry("XAF", "en"), "", "several countries'");
  const ui = everyCurrency("es").find((c) => c.iso === "UI");
  assert.deepEqual(ui, { iso: "UI", name: "Unidad Indexada", country: "Uruguay", label: "UI · Unidad Indexada · Uruguay" });

  const plain = (s: string) => s.replace(/\s/g, " ");
  assert.equal(plain(money(1234.5, "UYU", "es-UY")), "UYU 1.234,50");
  assert.equal(plain(money(1234.5, "COP", "en")), "COP 1,234.50", "ISO's places, on every platform alike");
  assert.equal(money(1000, "UI", "es"), "UI 1000");
  assert.equal(plain(money(1.5, "UP", "es-UY")), "UP 1,5000", "a code Intl does not take, pointed as the locale points");
  assert.equal(plain(money(1234567.5, "UI", "es-UY")), "UI 1.234.568", "and grouped");
  assert.equal(plain(money(1234.5, "UR", "en")), "UR 1,234.50");
  assert.equal(plain(marked(-12, "USD", "", "en")), "US$ -12.00");
  assert.equal(plain(marked(1234.5, "USD", "U$S", "es")), "U$S 1234,50");
});
