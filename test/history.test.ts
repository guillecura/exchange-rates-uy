import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { createExchangeRates, migrate, withTables, type Sql } from "../src/server.ts";
import { indexWhenSmall } from "../src/server/read.ts";
import { seriesCache } from "../src/server/series.ts";
import { history, keepOfficial, metaGet } from "../src/server/store.ts";
import { openSqlite } from "../src/sqlite.ts";
import { pgSql, postgresJsSql } from "../src/postgres.ts";
import { bcuAnswer, dato, fakeFetch, marketAnswer, postgresJsOver } from "./fixtures.ts";

/** Every test runs on both dialects: SQLite (node:sqlite) and Postgres (PGlite, a real Postgres in-process), as node-postgres and as postgres.js. */
const BACKENDS: [string, () => Promise<Sql & { close(): void }>][] = [
  ["sqlite", () => openSqlite(":memory:")],
  ["postgres", async () => {
    const pg = new PGlite();
    return { ...pgSql(pg), close: () => void pg.close() };
  }],
  // Postgres through postgres.js (Supabase's Edge Functions), which encodes a value bound as json itself.
  ["postgres.js", async () => {
    const pg = new PGlite();
    return { ...postgresJsSql(postgresJsOver(pg)), close: () => void pg.close() };
  }],
];

function both(title: string, fn: (open: () => Promise<Sql & { close(): void }>) => Promise<void>) {
  for (const [name, open] of BACKENDS) test(`${name}: ${title}`, () => fn(open));
}

/** A database that tells every statement: the reads (`all`) and the writes (`run`, `batch`). */
function counting(sql: Sql): { counted: Sql; reads: string[]; writes: string[] } {
  const reads: string[] = [];
  const writes: string[] = [];
  const counted: Sql = {
    dialect: sql.dialect,
    all: <T,>(s: string, p?: readonly unknown[]) => {
      reads.push(s);
      return sql.all<T>(s, p);
    },
    run: (s, p) => {
      writes.push(s);
      return sql.run(s, p);
    },
    batch: (list) => {
      writes.push(...list.map(([s]) => s));
      return sql.batch(list);
    },
  };
  return { counted, reads, writes };
}

const get = async (app: { fetch(r: Request): Promise<Response> }, path: string) => {
  const res = await app.fetch(new Request(`http://x${path}`));
  return { status: res.status, body: (await res.json()) as any };
};

const shift = (day: string, n: number) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The bank's reading of a day: each currency's buying price in pesos, selling one peso above it. */
const keep = (sql: Sql, day: string, pesos: Record<string, number>) => keepOfficial(sql, [{
  day,
  perLocal: Object.fromEntries(Object.entries(pesos).map(([iso, buy]) => [iso, { buy, sell: buy + 1 }])),
  published: {},
  fetchedAt: 0,
}]);

both("a pair's history is answered from memory once the index is built: each currency read from the earliest day asked, and again only when the database changed", async (open) => {
  const raw = await open();
  const { counted, reads } = counting(raw);
  const app = createExchangeRates({ sql: counted, maxAge: 0 });
  const restore = fakeFetch(
    () => bcuAnswer([
      dato(2225, "2026-11-05", 39.1, 41.5), dato(1111, "2026-11-05", 43.5, 46.5, 1.155),
      dato(2225, "2026-11-21", 39.4, 41.8), dato(1111, "2026-11-21", 43.9, 46.9, 1.159),
      dato(2225, "2026-11-24", 39.5, 41.9), dato(1111, "2026-11-24", 44, 47, 1.16),
    ]),
    () => marketAnswer({ UYU: 40.5, EUR: 0.86 }),
  );
  const t = withTables(raw, "rates_");
  const plain = (s: string) => s.replace(/\s+/g, " ");
  try {
    assert.deepEqual(await app.tick(new Date("2026-11-25T23:00:00Z")), ["official:18"]);
    assert.equal(await metaGet(t, "official_index"), "built", "a small table: built on the first tick");
    reads.length = 0;
    for (let i = 0; i < 50; i += 1) {
      const from = `2026-11-${String(10 + (i % 15)).padStart(2, "0")}`;
      const peso = (await get(app, `/api/pairs/USD-UYU/history?from=${from}&to=2026-11-30`)).body.days;
      assert.deepEqual(peso, await history(t, "USD", "UYU", from, "2026-11-30"), from);
      const euro = (await get(app, `/api/pairs/EUR-USD/history?from=${from}&to=2026-11-24`)).body.days;
      assert.deepEqual(euro, await history(t, "EUR", "USD", from, "2026-11-24"), from);
    }
    const asked = () => reads.filter((s) => !/ where iso in \(/.test(s)).map(plain); // the uncached answers' own reads aside
    assert.deepEqual(asked(), [
      "select max(day) as day, (select value from rates_meta where key = ?) as built from rates_official",
      "select day, iso, buy, sell, usd from rates_official where iso = ? and day >= ? order by day",
      "select day, iso, buy, sell, usd from rates_official where iso = ? and day >= ? order by day",
    ], "the bank looked at once, the dollar's days from the 10th (the peso is one peso), then the euro's");

    // An earlier day: only the days missing are read, and the answer is the same as read straight from the database.
    reads.length = 0;
    const longer = (await get(app, "/api/pairs/USD-UYU/history?from=2026-11-01&to=2026-11-30")).body.days;
    assert.deepEqual(asked(), ["select day, iso, buy, sell, usd from rates_official where iso = ? and day >= ? and day < ? order by day"]);
    assert.deepEqual(longer, await history(t, "USD", "UYU", "2026-11-01", "2026-11-30"));
    assert.deepEqual(longer.map((d: any) => d.day), ["2026-11-05", "2026-11-21", "2026-11-24"]);
    reads.length = 0;
    assert.deepEqual((await get(app, "/api/pairs/USD-UYU/history?from=2026-11-20&to=2026-11-22")).body.days.map((d: any) => d.day), ["2026-11-21"]);
    assert.deepEqual(asked(), [], "a range within the days kept");

    // A tick that keeps nothing (no slot due, the owed day, the 24th, kept): what is kept stays.
    assert.deepEqual(await app.tick(new Date("2026-11-25T03:00:00Z")), []);
    reads.length = 0;
    await get(app, "/api/pairs/USD-UYU/history?from=2026-11-01&to=2026-11-30");
    assert.deepEqual(asked(), []);

    // A reading on this instance: read again.
    const done = await app.tick(new Date("2026-11-26T14:00:00Z"));
    assert.deepEqual(done, ["official:10"]);
    reads.length = 0;
    await get(app, "/api/pairs/USD-UYU/history?from=2026-11-01&to=2026-11-30");
    assert.equal(reads.filter((s) => /rates_official where iso = \?/.test(s)).length, 1);
  } finally {
    restore();
    raw.close();
  }
});

both("the bank's figures read again unchanged are not written again; a changed one is", async (open) => {
  const raw = await open();
  const t = withTables(raw, "rates_");
  await migrate(t);
  const reading = (buy: number, fetchedAt: number) => [{
    day: "2026-12-03", perLocal: { USD: { buy, sell: buy + 1 }, EUR: { buy: 44, sell: 45 } }, published: {}, fetchedAt,
  }];
  const fetched = async () => Object.fromEntries((await t.all<{ iso: string; fetched_at: number }>(
    "select iso, fetched_at from {official} order by iso")).map((r) => [r.iso, Number(r.fetched_at)]));
  try {
    await keepOfficial(t, reading(41, 1));
    await keepOfficial(t, reading(41, 2));
    assert.deepEqual(await fetched(), { EUR: 1, USD: 1 }, "the same figures: left as they were");
    await keepOfficial(t, reading(41.5, 3));
    assert.deepEqual(await fetched(), { EUR: 1, USD: 3 }, "only the changed row written");
    assert.equal((await t.all<{ buy: number }>("select buy from {official} where iso = 'USD'"))[0]?.buy, 41.5);
  } finally {
    raw.close();
  }
});

both("before the index is built, a pair's history reads its range as it is asked, in one read, never a currency's every day", async (open) => {
  const raw = await open();
  const t = withTables(raw, "rates_");
  await migrate(t);
  const { counted, reads } = counting(t);
  const series = seriesCache(counted);
  try {
    for (const day of ["2026-11-20", "2026-11-21", "2026-11-22"]) await keep(t, day, { USD: 39.5, EUR: 44, BRL: 6.8 });
    for (let i = 0; i < 3; i += 1) assert.equal((await series.history("EUR", "BRL", "2026-11-21", "2026-11-30")).length, 2);
    assert.deepEqual(reads.map((s) => s.replace(/\s+/g, " ")), [
      "select max(day) as day, (select value from {meta} where key = ?) as built from {official}",
      ...Array(3).fill("select day, iso, buy, sell, usd from {official} where iso in (?, ?) and day between ? and ? order by day"),
    ]);
  } finally {
    raw.close();
  }
});

both("the history kept in memory: read again when the newest day changes (looked at once a minute) or ten minutes on, the least asked currency first out", async (open) => {
  const raw = await open();
  const t = withTables(raw, "rates_");
  await migrate(t);
  const { counted, reads } = counting(t);
  const clock = { now: 0 };
  const series = seriesCache(counted, { now: () => clock.now, max: 2 });
  try {
    await keep(t, "2026-11-20", { USD: 39.2, EUR: 44, BRL: 6.8 });
    await keep(t, "2026-11-21", { USD: 39.21, EUR: 44.1, BRL: 6.9 });
    assert.equal(await indexWhenSmall(t, "official", "2026-11-21"), true);
    const days = async (base: string, quote: string) => (await series.history(base, quote, "2026-11-01", "2026-11-30")).map((d) => [d.day, d.buy]);
    assert.deepEqual(await days("USD", "UYU"), [["2026-11-20", 39.2], ["2026-11-21", 39.21]]);
    assert.equal(reads.length, 2, "the newest day, the dollar's days");
    clock.now += 30_000;
    await days("USD", "UYU");
    assert.equal(reads.length, 2, "within the minute: nothing");

    // Another instance keeps a new day: seen once the newest day is looked at again.
    await keep(t, "2026-11-22", { USD: 39.22, EUR: 44.2, BRL: 7 });
    assert.equal((await days("USD", "UYU")).length, 2);
    clock.now += 31_000;
    assert.deepEqual((await days("USD", "UYU")).at(-1), ["2026-11-22", 39.22]);
    assert.equal(reads.length, 4, "the newest day again, then the dollar's days");
    clock.now += 61_000;
    await days("USD", "UYU");
    assert.equal(reads.length, 5, "the newest day looked at, unchanged: the dollar's days are not read again");

    // Ten minutes after they were read, read again.
    clock.now += 600_000;
    await days("USD", "UYU");
    assert.equal(reads.length, 7);

    // Two currencies kept at most: the euro and the real push the dollar out.
    assert.deepEqual(await days("EUR", "BRL"), [["2026-11-20", 44 / (6.8 + 1)], ["2026-11-21", 44.1 / (6.9 + 1)], ["2026-11-22", 44.2 / (7 + 1)]]);
    assert.equal(reads.length, 9);
    await days("USD", "UYU");
    assert.equal(reads.length, 10, "the dollar read again");
    await days("USD", "BRL");
    assert.equal(reads.length, 10, "the real still kept");
  } finally {
    raw.close();
  }
});

both("a cold history reads about the days of its range, however long the history kept", async (open) => {
  const raw = await open();
  const t = withTables(raw, "rates_");
  await migrate(t);
  // The bank's working days since 2018 for four currencies.
  const rows: [string, unknown[]][] = [];
  for (let day = "2018-01-01"; day <= "2026-11-30"; day = shift(day, 1)) {
    if ([0, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay())) continue;
    for (const iso of ["USD", "EUR", "ARS", "BRL"]) rows.push([`insert into {official} (day, iso, buy, sell, usd, fetched_at) values (?, ?, 39, 41, null, 1)`, [day, iso]]);
  }
  for (let i = 0; i < rows.length; i += 500) await t.batch(rows.slice(i, i + 500));
  assert.equal(await indexWhenSmall(t, "official", "2026-11-30", 10_000), true);
  let read = 0;
  const counted: Sql = { ...t, all: async <T,>(s: string, p?: readonly unknown[]) => {
    const r = await t.all<T>(s, p);
    read += r.length;
    return r;
  } };
  const cold = async (base: string, quote: string, from: string, to = "2026-11-30") => {
    read = 0;
    const days = await seriesCache(counted).history(base, quote, from, to);
    assert.deepEqual(days, await history(t, base, quote, from, to));
    return { days: days.length, read };
  };
  try {
    assert.deepEqual(await cold("USD", "UYU", "2026-10-31"), { days: 21, read: 22 }, "the bank's newest day, then the dollar's 21 days");
    assert.deepEqual(await cold("EUR", "BRL", "2026-10-31"), { days: 21, read: 43 });
    // A range long gone: its own days, not every day from it to the newest.
    assert.deepEqual(await cold("EUR", "BRL", "2019-01-01", "2019-01-31"), { days: 23, read: 47 });
    assert.deepEqual(await cold("USD", "BRL", "2025-01-01", "2025-06-30"), { days: 129, read: 259 });

    // Read as asked once, it keeps nothing; asked again, it is kept; a currency kept answers from memory, the other as asked.
    const warm = seriesCache(counted);
    await warm.history("USD", "EUR", "2024-03-02", "2024-04-01");
    read = 0;
    await warm.history("USD", "EUR", "2024-03-02", "2024-04-01");
    assert.equal(read, 2 * 716, "asked again within ten minutes: both read to the newest day and kept");
    read = 0;
    await warm.history("USD", "EUR", "2024-03-02", "2024-04-01");
    assert.equal(read, 0, "then from memory");
    await warm.history("USD", "EUR", "2024-03-02", "2026-11-30");
    read = 0;
    const mixed = await warm.history("EUR", "BRL", "2024-03-02", "2024-04-01");
    assert.deepEqual(mixed, await history(t, "EUR", "BRL", "2024-03-02", "2024-04-01"));
    assert.equal(read, 21, "the real's days only: the euro's are kept");
  } finally {
    raw.close();
  }
});
