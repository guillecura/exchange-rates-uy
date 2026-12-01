import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { createExchangeRates, migrate, withTables, type Sql } from "../src/server.ts";
import { fillPastMarket, indexWhenSmall, prunePastMarket } from "../src/server/read.ts";
import { seriesCache } from "../src/server/series.ts";
import { history, keepMarket, metaGet, metaSet } from "../src/server/store.ts";
import { forgetArchive } from "../src/rates/market.ts";
import { openSqlite } from "../src/sqlite.ts";
import { pgSql, postgresJsSql } from "../src/postgres.ts";
import { bcuAnswer, dato, fakeFetch, marketAnswer, pastAnswer, postgresJsOver } from "./fixtures.ts";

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

const isosOn = async (sql: Sql, day: string) =>
  (await sql.all<{ iso: string }>(`select iso from rates_market where day = ? order by iso`, [day])).map((r) => r.iso);

/** The archive's table for a day: the peso a hundredth more each day, the yen a unit more. */
const pastDay = (day: string) => pastAnswer(day, { UYU: 40 + Number(day.slice(8)) / 100, EUR: 0.9, ARS: 1500, JPY: 150 + Number(day.slice(8)), GBP: 0.8 });

both("a past day keeps only `pastCurrencies`, and any other currency's past day is answered from the archive, writing nothing", async (open) => {
  const raw = await open();
  const { counted, writes } = counting(raw);
  const app = createExchangeRates({ sql: counted, maxAge: 0 }); // the default seed's pairs: ARS, BRL, EUR, USD, UYU
  const restore = fakeFetch(
    () => bcuAnswer([dato(2225, "2026-11-24", 39.5, 41.9)]),
    () => marketAnswer({ UYU: 40.5, EUR: 0.86, ARS: 1590, BRL: 5.9, JPY: 155, GBP: 0.75 }),
    pastDay,
  );
  try {
    await app.read(); // the live table, whole: 2026-11-23
    const done = await app.tick(new Date("2026-11-25T23:00:00Z"));
    assert.ok(done.includes("market-past:2026-11-22,2026-11-21"), done.join(" "));
    assert.deepEqual(await isosOn(raw, "2026-11-22"), ["ARS", "EUR", "USD", "UYU"], "the pairs' currencies (the archive has no BRL here), not JPY or GBP");
    assert.deepEqual(await isosOn(raw, "2026-11-23"), ["ARS", "BRL", "EUR", "GBP", "JPY", "USD", "UYU"], "today's table is whole");
    assert.equal(await metaGet(withTables(raw, "rates_"), "market_past_currencies"), "ARS,BRL,EUR,USD,UYU");

    writes.length = 0;
    const yen = await get(app, "/api/convert?amount=1&from=USD&to=JPY&date=2026-11-22");
    assert.deepEqual([yen.status, yen.body.day, yen.body.rate], [200, "2026-11-22", 172], "a currency the day does not keep: the archive's");
    assert.equal((await get(app, "/api/convert?amount=1&from=EUR&to=GBP&date=2026-11-22")).body.rate, 0.8 / 0.9);
    const peso = await get(app, "/api/convert?amount=1&from=USD&to=UYU&date=2026-11-22");
    assert.deepEqual([peso.body.day, peso.body.rate], ["2026-11-22", 40.22], "one it keeps: its own");
    const table = (await get(app, "/api/market?date=2026-11-22")).body;
    assert.deepEqual([table.day, table.source, table.perUsd.JPY, table.perUsd.GBP, table.perUsd.UYU], ["2026-11-22", "past", 172, 0.8, 40.22], "every currency");
    assert.equal((await get(app, "/api/market?date=2026-11-23")).body.perUsd.JPY, 155, "the whole live table");
    const pairs = (await get(app, "/api/pairs?date=2026-11-22")).body.pairs;
    assert.deepEqual(pairs.find((p: any) => p.pair === "USD/UYU").market, { day: "2026-11-22", rate: 40.22 });
    // A pair's market history reads what is kept: a currency outside `pastCurrencies` has the whole days only.
    const yenDays = (await get(app, "/api/pairs/USD-JPY/history?source=market&from=2026-11-01&to=2026-11-30")).body.days;
    assert.deepEqual(yenDays.map((d: any) => d.day), ["2026-11-23"]);
    assert.deepEqual(writes, [], "nothing a reader asks writes");
  } finally {
    restore();
    raw.close();
  }
});

both("with `pastCurrencies` given, a pair outside them is answered from the archive on a past day", async (open) => {
  const sql = await open();
  const app = createExchangeRates({ sql, maxAge: 0, pastCurrencies: ["eur"] });
  const restore = fakeFetch(
    () => bcuAnswer([dato(2225, "2026-11-24", 39.5, 41.9)]),
    () => marketAnswer({ UYU: 40.5, EUR: 0.86, ARS: 1590, BRL: 5.9 }),
    pastDay,
  );
  try {
    await app.read();
    await app.tick(new Date("2026-11-25T23:00:00Z"));
    assert.deepEqual(await isosOn(sql, "2026-11-22"), ["EUR", "USD", "UYU"], "the ones given, the dollar and the peso");
    const pairs = (await get(app, "/api/pairs?date=2026-11-22")).body.pairs;
    assert.deepEqual(pairs.find((p: any) => p.pair === "USD/ARS").market, { day: "2026-11-22", rate: 1500 });
    assert.deepEqual(pairs.find((p: any) => p.pair === "USD/UYU").market, { day: "2026-11-22", rate: 40.22 });
    assert.equal((await get(app, "/api/convert?from=BRL&to=USD&date=2026-11-22")).status, 404, "a currency nobody has that day (the archive has no BRL)");
  } finally {
    restore();
    sql.close();
  }
});

both("whole tables older than a week are cut down to `pastCurrencies`, a day per tick, oldest first, once this version's archive has that very day", async (open) => {
  const sql = await open();
  const t = withTables(sql, "rates_");
  await migrate(t);
  // October as this version keeps a past day (its currencies only), then November's readings whole: the first three
  // days as an older version kept the past (every currency), then live ones up to the 23rd.
  for (let d = 1; d <= 31; d += 1) {
    await keepMarket(t, { day: `2026-10-${String(d).padStart(2, "0")}`, perUsd: { USD: 1, UYU: 40, EUR: 0.9, JPY: 150 }, fetchedAt: 0, source: "past" }, ["EUR", "USD", "UYU"]);
  }
  for (let d = 1; d <= 23; d += 1) {
    const day = `2026-11-${String(d).padStart(2, "0")}`;
    await keepMarket(t, { day, perUsd: { USD: 1, UYU: 40 + d / 100, EUR: 0.9, JPY: 150 + d, GBP: 0.8 }, fetchedAt: 0, source: d <= 3 ? "past" : "live" });
  }
  // This version's archive ends on the 5th and lacks the 3rd (a gap in it).
  let has = "2026-11-05";
  let asked = 0;
  const restore = fakeFetch(() => bcuAnswer([]), () => marketAnswer({ UYU: 40 }), (day) => {
    return day <= has && day !== "2026-11-03" ? pastAnswer(day, { UYU: 40 + Number(day.slice(8)) / 100, EUR: 0.9, JPY: 140 + Number(day.slice(8)) }) : null;
  });
  const counted = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    asked += 1;
    return counted(input, init);
  }) as typeof fetch;
  const isos = ["EUR", "USD", "UYU"];
  const cut = async (version: string, times: number) => {
    const out: string[] = [];
    for (let i = 0; i < times; i += 1) {
      const day = await prunePastMarket(t, isos, version);
      if (day) out.push(day);
    }
    return out;
  };
  const novemberDay = (d: number) => `2026-11-${String(d).padStart(2, "0")}`;
  try {
    // The days the archive has, up to its end: the 3rd, a gap in it, is left whole; the 6th on wait for a newer archive.
    assert.deepEqual(await cut("A", 20), ["2026-11-01", "2026-11-02", "2026-11-04", "2026-11-05"], "from the oldest whole day, one a tick");
    assert.deepEqual(JSON.parse((await metaGet(t, "market_pruned"))!), { isos: "EUR,USD,UYU", before: "2026-11-06", waiting: "A" });
    for (const d of [1, 2, 4, 5]) assert.deepEqual(await isosOn(sql, novemberDay(d)), isos, novemberDay(d));
    for (let d = 6; d <= 23; d += 1) assert.equal((await isosOn(sql, novemberDay(d))).length, 5, `${novemberDay(d)} stays whole`);
    assert.equal((await isosOn(sql, "2026-11-03")).length, 5, "a day the archive lacks stays whole");
    const before = asked;
    assert.deepEqual(await cut("A", 3), [], "waiting for a version whose archive has the 6th");
    assert.equal(asked, before, "and asking nothing meanwhile");

    // A newer version's archive has the month: the rest up to a week before the newest day (the 16th) is cut.
    has = "2026-11-30";
    forgetArchive(); // as a new process would start
    assert.deepEqual(await cut("B", 12), Array.from({ length: 10 }, (_, i) => novemberDay(i + 6)));
    assert.equal((await isosOn(sql, "2026-11-16")).length, 5, "the newest week stays whole");
    assert.equal((await isosOn(sql, "2026-11-03")).length, 5, "a gap left behind stays whole");
    assert.equal((await isosOn(sql, "2026-10-15")).length, 3, "October untouched");

    // A day cut down still converts any currency, from the archive, on that very day.
    const app = createExchangeRates({ sql, pastCurrencies: ["EUR"], maxAge: 0 });
    const yen = (await get(app, "/api/convert?amount=1&from=USD&to=JPY&date=2026-11-08")).body;
    assert.deepEqual([yen.day, yen.rate], ["2026-11-08", 148]);
    assert.equal((await get(app, "/api/market?date=2026-11-08")).body.perUsd.JPY, 148);
    assert.equal((await get(app, "/api/convert?amount=1&from=USD&to=UYU&date=2026-11-08")).body.rate, 40.08, "the peso kept");
    const gap = (await get(app, "/api/convert?amount=1&from=USD&to=JPY&date=2026-11-03")).body;
    assert.deepEqual([gap.day, gap.rate], ["2026-11-03", 153], "the day left whole answers itself");

    // `pastCurrencies` changed: found again from the oldest day with a currency it does not keep.
    assert.deepEqual(await prunePastMarket(t, ["USD", "UYU"], "B"), "2026-10-01");
    assert.deepEqual(await isosOn(sql, "2026-10-01"), ["USD", "UYU"]);
  } finally {
    globalThis.fetch = counted;
    restore();
    sql.close();
  }
});

both("a live table after the archive's last day is never cut: the converter answers that day's own rate, not the archive's last", async (open) => {
  const sql = await open();
  const t = withTables(sql, "rates_");
  const app = createExchangeRates({ sql, maxAge: 0 });
  const D = "2026-11-25";
  const restore = fakeFetch(() => bcuAnswer([]), () => marketAnswer({ UYU: 40.5 }), (day) => (day <= D ? pastAnswer(day, { UYU: 40, EUR: 0.9, JPY: 150 }) : null));
  try {
    await get(app, "/api/status"); // the tables
    // ExchangeRate-API's own tables, whole, from five days before the archive's end to ten after it (D+1 to D+10).
    for (let n = -5; n <= 10; n += 1) await keepMarket(t, { day: shift(D, n), perUsd: { USD: 1, UYU: 41, EUR: 0.95, JPY: 200 + n, GBP: 0.8 }, fetchedAt: 0, source: "live" });
    const cut: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      const day = await prunePastMarket(t, ["ARS", "BRL", "EUR", "USD", "UYU"], "9.9.9");
      if (day) cut.push(day);
    }
    assert.deepEqual(cut, [-5, -4, -3, -2, -1, 0].map((n) => shift(D, n)), "only the days the archive has");
    assert.equal(JSON.parse((await metaGet(t, "market_pruned"))!).waiting, "9.9.9");
    const yen = (await get(app, `/api/convert?amount=1&from=USD&to=JPY&date=${shift(D, 3)}`)).body;
    assert.deepEqual([yen.day, yen.rate], [shift(D, 3), 203], "D+3 answers D+3");
    const first = (await get(app, `/api/convert?amount=1&from=USD&to=JPY&date=${shift(D, 1)}`)).body;
    assert.deepEqual([first.day, first.rate], [shift(D, 1), 201]);
    const last = (await get(app, `/api/convert?amount=1&from=USD&to=JPY&date=${D}`)).body;
    assert.deepEqual([last.day, last.rate], [D, 150], "a day cut: the archive's, that very day");
  } finally {
    restore();
    sql.close();
  }
});

both("whole tables before the archive's first day are never cut, and the cutting goes on past them", async (open) => {
  const sql = await open();
  const t = withTables(sql, "rates_");
  await migrate(t);
  // An install that read the market before 2024-03-02 (no archive there), through 2024-03-20.
  for (let day = "2024-02-25"; day <= "2024-03-20"; day = shift(day, 1)) {
    await keepMarket(t, { day, perUsd: { USD: 1, UYU: 39, EUR: 0.92, JPY: 150 }, fetchedAt: 0, source: "live" });
  }
  const restore = fakeFetch(() => bcuAnswer([]), () => marketAnswer({ UYU: 40 }), (day) => pastAnswer(day, { UYU: 39, EUR: 0.92, JPY: 150 }));
  try {
    const cut: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      const day = await prunePastMarket(t, ["EUR", "USD", "UYU"], "A");
      if (day) cut.push(day);
    }
    assert.deepEqual(cut, Array.from({ length: 11 }, (_, i) => shift("2024-03-02", i)), "2024-03-02 up to a week before the newest day");
    for (let day = "2024-02-25"; day < "2024-03-02"; day = shift(day, 1)) assert.equal((await isosOn(sql, day)).length, 4, `${day} whole`);
    assert.deepEqual(JSON.parse((await metaGet(t, "market_pruned"))!), { isos: "EUR,USD,UYU", before: "2024-03-13" }, "not waiting");
    // Nothing left to cut, on a small table: the market's (iso, day) index is built, and said so.
    assert.equal(await metaGet(t, "market_index"), "built");
  } finally {
    restore();
    sql.close();
  }
});

both("a gap in the archive longer than a week stays whole, and the cutting goes on past it, into the next month", async (open) => {
  const sql = await open();
  const t = withTables(sql, "rates_");
  await migrate(t);
  // Whole tables from 2026-05-20 to 06-30; this version's archive has every day to 06-30 but 05-27 to 06-06 (eleven
  // days, over a month's end).
  for (let day = "2026-05-20"; day <= "2026-06-30"; day = shift(day, 1)) {
    await keepMarket(t, { day, perUsd: { USD: 1, UYU: 40, EUR: 0.9, JPY: 150 }, fetchedAt: 0, source: "live" });
  }
  const gap = (day: string) => day >= "2026-05-27" && day <= "2026-06-06";
  const restore = fakeFetch(() => bcuAnswer([]), () => marketAnswer({ UYU: 40 }), (day) =>
    (day <= "2026-06-30" && !gap(day) ? pastAnswer(day, { UYU: 40, EUR: 0.9, JPY: 150 }) : null));
  try {
    const cut: string[] = [];
    for (let i = 0; i < 50; i += 1) {
      const day = await prunePastMarket(t, ["EUR", "USD", "UYU"], "A");
      if (day) cut.push(day);
    }
    const archived: string[] = [];
    for (let day = "2026-05-20"; day < "2026-06-23"; day = shift(day, 1)) if (!gap(day)) archived.push(day);
    assert.deepEqual(cut, archived, "every day the archive has, up to a week before the newest day");
    for (let day = "2026-05-27"; day <= "2026-06-06"; day = shift(day, 1)) assert.equal((await isosOn(sql, day)).length, 4, `${day} whole`);
    assert.deepEqual(JSON.parse((await metaGet(t, "market_pruned"))!), { isos: "EUR,USD,UYU", before: "2026-06-23" }, "not waiting");
    assert.equal(await metaGet(t, "market_index"), "built");
  } finally {
    restore();
    sql.close();
  }
});

both("on an upgrade, a listed day waiting for room is not asked of the archive: a tick asks for about as many days as it keeps", async (open) => {
  const sql = await open();
  const t = withTables(sql, "rates_");
  await migrate(t);
  // Every day of 2026 to 06-30 read, but the 15th of each month (a reading missed); the past kept back to 01-01.
  for (let day = "2026-01-01"; day <= "2026-06-30"; day = shift(day, 1)) {
    if (!day.endsWith("-15")) await keepMarket(t, { day, perUsd: { USD: 1, UYU: 40, EUR: 0.9 }, fetchedAt: 0, source: "live" });
  }
  await metaSet(t, "market_past_before", "2026-01-01");
  const restore = fakeFetch(() => bcuAnswer([]), () => marketAnswer({ UYU: 40 }), pastDay);
  const months: string[] = [];
  const counted = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const month = /\/data\/market\/(\d{4}-\d{2})\.json$/.exec(String(input))?.[1];
    if (month) months.push(month);
    return counted(input, init);
  }) as typeof fetch;
  try {
    const listed: string[][] = [];
    for (let i = 0; i < 3; i += 1) {
      forgetArchive(); // a cold isolate, as a cron's may be
      months.length = 0;
      listed.push((await fillPastMarket(t, 2, "A", ["EUR", "USD", "UYU"])).filter((d) => d.startsWith("2026-")));
      assert.deepEqual(new Set(months).size, 3, `tick ${i}: two listed days' months and the cursor's, not every listed one (${months.join(" ")})`);
    }
    assert.deepEqual(listed, [["2026-01-15", "2026-02-15"], ["2026-03-15", "2026-04-15"], ["2026-05-15", "2026-06-15"]]);
    assert.deepEqual(JSON.parse((await metaGet(t, "market_past_missing"))!).days, []);
  } finally {
    globalThis.fetch = counted;
    restore();
    sql.close();
  }
});

both("however many `pastCurrencies`, no statement binds more than the hundred values D1 allows", async (open) => {
  const raw = await open();
  // A database that refuses what D1 refuses: more than a hundred values bound to one statement.
  const check = (p?: readonly unknown[]) => {
    if ((p?.length ?? 0) > 100) throw new Error(`too many SQL variables: ${p!.length}`);
  };
  const strict: Sql = {
    dialect: raw.dialect,
    all: (s, p) => (check(p), raw.all(s, p)),
    run: (s, p) => (check(p), raw.run(s, p)),
    batch: (list) => (list.forEach(([, p]) => check(p)), raw.batch(list)),
  };
  const many = Array.from({ length: 150 }, (_, i) => `Q${String.fromCharCode(65 + Math.floor(i / 26))}${String.fromCharCode(65 + (i % 26))}`);
  const t = withTables(strict, "rates_");
  const table = Object.fromEntries([["USD", 1], ["UYU", 40], ["JPY", 150], ...many.map((c, i) => [c, i + 1])]);
  const restore = fakeFetch(() => bcuAnswer([]), () => marketAnswer({ ...table, UYU: 40.5 }), () => ({ ...table }));
  try {
    const app = createExchangeRates({ sql: strict, pastCurrencies: many, pastMarketPerTick: 0, maxAge: 0 });
    await app.read(); // 2026-11-23, whole
    for (const day of ["2026-11-01", "2026-11-02"]) await keepMarket(t, { day, perUsd: table, fetchedAt: 0, source: "live" });
    assert.ok((await app.tick(new Date("2026-11-25T23:00:00Z"))).includes("market-cut:2026-11-01"));
    assert.deepEqual(await isosOn(raw, "2026-11-01"), [...many, "USD", "UYU"].sort(), "the 150, the dollar and the peso: only the yen cut");
    assert.equal(await prunePastMarket(t, [...many, "USD", "UYU"]), "2026-11-02");
  } finally {
    restore();
    raw.close();
  }
});

both("the clock cuts a whole table down on its ticks", async (open) => {
  const sql = await open();
  const app = createExchangeRates({ sql, pastCurrencies: ["EUR"], pastMarketPerTick: 0 });
  const t = withTables(sql, "rates_");
  const restore = fakeFetch(() => bcuAnswer([]), () => marketAnswer({ UYU: 40.5, EUR: 0.86, JPY: 155 }), pastDay);
  try {
    await app.read(); // 2026-11-23, whole
    for (const day of ["2026-11-01", "2026-11-02"]) await keepMarket(t, { day, perUsd: { USD: 1, UYU: 40, EUR: 0.9, JPY: 150 }, fetchedAt: 0, source: "live" });
    assert.ok((await app.tick(new Date("2026-11-25T23:00:00Z"))).includes("market-cut:2026-11-01"));
    assert.ok((await app.tick(new Date("2026-11-25T23:15:00Z"))).includes("market-cut:2026-11-02"));
    assert.deepEqual(await isosOn(sql, "2026-11-02"), ["EUR", "USD", "UYU"]);
    assert.ok(!(await app.tick(new Date("2026-11-25T23:30:00Z"))).some((d) => d.startsWith("market-cut")), "nothing whole older than a week");
  } finally {
    restore();
    sql.close();
  }
});

both("a currency that joins `pastCurrencies` (a pair added) has its past kept: the ticks start again from the newest day", async (open) => {
  const sql = await open();
  const app = createExchangeRates({ sql, adminToken: "t", maxAge: 0 });
  const admin = (body: unknown) => app.fetch(new Request("http://x/api/admin", {
    method: "POST", headers: { Authorization: "Bearer t", "Content-Type": "application/json" }, body: JSON.stringify(body),
  }));
  const restore = fakeFetch(() => bcuAnswer([]), () => marketAnswer({ UYU: 40.5, EUR: 0.86, JPY: 155 }), pastDay);
  const yen = async () => (await get(app, "/api/pairs/USD-JPY/history?source=market&from=2026-11-01&to=2026-11-30")).body.days.map((d: any) => d.day);
  try {
    await app.read();
    await app.tick(new Date("2026-11-25T23:00:00Z"));
    await app.tick(new Date("2026-11-25T23:15:00Z"));
    assert.deepEqual(await yen(), ["2026-11-23"]);
    assert.equal((await admin({ kind: "currency", fresh: true, iso: "JPY" })).status, 200);
    assert.equal((await admin({ kind: "pair", fresh: true, base: "USD", quote: "JPY" })).status, 200);

    assert.ok((await app.tick(new Date("2026-11-25T23:30:00Z"))).includes("market-past:2026-11-22,2026-11-21"));
    assert.deepEqual(await yen(), ["2026-11-21", "2026-11-22", "2026-11-23"]);
    await app.tick(new Date("2026-11-25T23:45:00Z"));
    assert.ok((await app.tick(new Date("2026-11-26T00:00:00Z"))).includes("market-past:2026-11-18,2026-11-17"), "and on, past where it was");
    assert.deepEqual(await yen(), ["2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20", "2026-11-21", "2026-11-22", "2026-11-23"]);
    const t = withTables(sql, "rates_");
    assert.equal(await metaGet(t, "market_past_currencies"), "ARS,BRL,EUR,JPY,USD,UYU");
    assert.deepEqual(JSON.parse((await metaGet(t, "market_past_missing"))!).days, [], "no day listed twice, or at all");
  } finally {
    restore();
    sql.close();
  }
});

both("the cursor, the list of days to ask again and the currencies are written together: one failing writes none", async (open) => {
  const sql = await open();
  const app = createExchangeRates({ sql });
  const restore = fakeFetch(() => bcuAnswer([]), () => marketAnswer({ UYU: 40.5 }), () => null);
  const faked = globalThis.fetch;
  // The archive cannot be read: the days the cursor passes go on the list.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).includes("/data/market/") ? new Response("", { status: 503 }) : faked(input, init)) as typeof fetch;
  const t = withTables(sql, "rates_");
  let fail = true;
  // A database whose write of the list fails once (D1's daily limit, say).
  const flaky: Sql = {
    ...t,
    run: (s, p) => (fail && p?.[0] === "market_past_missing" ? Promise.reject(new Error("limit")) : t.run(s, p)),
    batch: (list) => {
      if (fail && list.some(([, p]) => p[0] === "market_past_missing")) {
        fail = false;
        return Promise.reject(new Error("limit"));
      }
      return t.batch(list);
    },
  };
  try {
    await app.read();
    await assert.rejects(fillPastMarket(flaky, 2, "A", ["USD", "UYU"]));
    assert.equal(await metaGet(t, "market_past_before"), null, "the cursor did not move without the list");
    assert.equal(await metaGet(t, "market_past_missing"), null);
    assert.equal(await metaGet(t, "market_past_currencies"), null);
    await fillPastMarket(flaky, 2, "A", ["USD", "UYU"]);
    assert.equal(await metaGet(t, "market_past_before"), "2026-11-21");
    assert.deepEqual(JSON.parse((await metaGet(t, "market_past_missing"))!).days.map((d: string[]) => d[0]), ["2026-11-22", "2026-11-21"]);
    assert.equal(await metaGet(t, "market_past_currencies"), "USD,UYU");
  } finally {
    globalThis.fetch = faked;
    restore();
    sql.close();
  }
});

both("a pair's history is answered from memory once the indexes are built: each currency read from the earliest day asked, and again only when the database changed", async (open) => {
  const raw = await open();
  const { counted, reads } = counting(raw);
  const app = createExchangeRates({ sql: counted, maxAge: 0 });
  const restore = fakeFetch(
    () => bcuAnswer([dato(2225, "2026-11-21", 39.4, 41.8), dato(1111, "2026-11-21", 43.9, 46.9, 1.159), dato(2225, "2026-11-24", 39.5, 41.9), dato(1111, "2026-11-24", 44, 47, 1.16)]),
    () => marketAnswer({ UYU: 40.5, EUR: 0.86 }),
    pastDay,
  );
  const t = withTables(raw, "rates_");
  const plain = (s: string) => s.replace(/\s+/g, " ");
  try {
    await app.read();
    for (let i = 0; i < 3; i += 1) await app.tick(new Date(Date.parse("2026-11-25T23:00:00Z") + i * 900_000));
    assert.equal(await metaGet(t, "official_index"), "built", "a small table: built on the first tick");
    assert.equal(await metaGet(t, "market_index"), "built", "nothing whole to cut: built on the first tick");
    reads.length = 0;
    for (let i = 0; i < 50; i += 1) {
      const from = `2026-11-${String(10 + (i % 15)).padStart(2, "0")}`;
      const market = (await get(app, `/api/pairs/USD-UYU/history?source=market&from=${from}&to=2026-11-30`)).body.days;
      assert.deepEqual(market, await history(t, "market", "USD", "UYU", from, "2026-11-30"), from);
      const official = (await get(app, `/api/pairs/EUR-USD/history?from=${from}&to=2026-11-24`)).body.days;
      assert.deepEqual(official, await history(t, "official", "EUR", "USD", from, "2026-11-24"), from);
    }
    const asked = () => reads.filter((s) => !/ where iso in \(/.test(s)).map(plain); // the uncached answers' own reads aside
    assert.deepEqual(asked(), [
      "select max(day) as day, (select value from rates_meta where key = ?) as built from rates_market",
      "select day, iso, per_usd, source from rates_market where iso = ? and day >= ? order by day",
      "select max(day) as day, (select value from rates_meta where key = ?) as built from rates_official",
      "select day, iso, buy, sell, usd from rates_official where iso = ? and day >= ? order by day",
      "select day, iso, buy, sell, usd from rates_official where iso = ? and day >= ? order by day",
    ], "each source looked at, the peso's days from the 10th (the dollar is one dollar), the euro's and the dollar's at the bank");

    // An earlier day: only the days missing are read, and the answer is the same as read straight from the database.
    reads.length = 0;
    const longer = (await get(app, "/api/pairs/USD-UYU/history?source=market&from=2026-11-01&to=2026-11-30")).body.days;
    assert.deepEqual(asked(), ["select day, iso, per_usd, source from rates_market where iso = ? and day >= ? and day < ? order by day"]);
    assert.deepEqual(longer, await history(t, "market", "USD", "UYU", "2026-11-01", "2026-11-30"));
    assert.equal(longer.length, 7);
    reads.length = 0;
    assert.deepEqual((await get(app, "/api/pairs/USD-UYU/history?source=market&from=2026-11-20&to=2026-11-22")).body.days.map((d: any) => d.day), ["2026-11-20", "2026-11-21", "2026-11-22"]);
    assert.deepEqual(asked(), [], "a range within the days kept");

    // A tick that keeps nothing (no slot due, the past all kept, nothing to cut): what is kept stays.
    await metaSet(t, "market_past_before", "2024-03-02");
    assert.deepEqual(await app.tick(new Date("2026-11-26T00:00:00Z")), []);
    reads.length = 0;
    await get(app, "/api/pairs/USD-UYU/history?source=market");
    assert.deepEqual(asked(), []);

    // A reading on this instance: read again.
    const done = await app.tick(new Date("2026-11-26T14:00:00Z"));
    assert.ok(done.includes("market:10"), done.join(" "));
    reads.length = 0;
    await get(app, "/api/pairs/USD-UYU/history?source=market");
    assert.equal(reads.filter((s) => /rates_market where iso = \?/.test(s)).length, 1);
  } finally {
    restore();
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
    for (const day of ["2026-11-20", "2026-11-21", "2026-11-22"]) await keepMarket(t, { day, perUsd: { USD: 1, UYU: 40.2, EUR: 0.9, JPY: 150 }, fetchedAt: 0, source: "live" });
    for (let i = 0; i < 3; i += 1) assert.equal((await series.history("market", "EUR", "JPY", "2026-11-21", "2026-11-30")).length, 2);
    assert.deepEqual(reads.map((s) => s.replace(/\s+/g, " ")), [
      "select max(day) as day, (select value from {meta} where key = ?) as built from {market}",
      ...Array(3).fill("select day, iso, per_usd, source from {market} where iso in (?, ?) and day between ? and ? order by day"),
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
  const keep = (day: string, perUsd: Record<string, number>) => keepMarket(t, { day, perUsd: { USD: 1, ...perUsd }, fetchedAt: 0, source: "live" });
  try {
    await keep("2026-11-20", { UYU: 40.2, EUR: 0.9, JPY: 150 });
    await keep("2026-11-21", { UYU: 40.21, EUR: 0.91, JPY: 151 });
    assert.equal(await indexWhenSmall(t, "market", "2026-11-21"), true);
    const days = async (base: string, quote: string) => (await series.history("market", base, quote, "2026-11-01", "2026-11-30")).map((d) => [d.day, d.buy]);
    assert.deepEqual(await days("USD", "UYU"), [["2026-11-20", 40.2], ["2026-11-21", 40.21]]);
    assert.equal(reads.length, 2, "the newest day, the peso's days");
    clock.now += 30_000;
    await days("USD", "UYU");
    assert.equal(reads.length, 2, "within the minute: nothing");

    // Another instance keeps a new day: seen once the newest day is looked at again.
    await keep("2026-11-22", { UYU: 40.22, EUR: 0.92, JPY: 152 });
    assert.equal((await days("USD", "UYU")).length, 2);
    clock.now += 31_000;
    assert.deepEqual((await days("USD", "UYU")).at(-1), ["2026-11-22", 40.22]);
    assert.equal(reads.length, 4, "the newest day again, then the peso's days");
    clock.now += 61_000;
    await days("USD", "UYU");
    assert.equal(reads.length, 5, "the newest day looked at, unchanged: the peso's days are not read again");

    // Ten minutes after they were read, read again.
    clock.now += 600_000;
    await days("USD", "UYU");
    assert.equal(reads.length, 7);

    // Two currencies kept at most: the yen and the euro push the peso out.
    assert.deepEqual(await days("EUR", "JPY"), [["2026-11-20", 150 / 0.9], ["2026-11-21", 151 / 0.91], ["2026-11-22", 152 / 0.92]]);
    assert.equal(reads.length, 9);
    await days("USD", "UYU");
    assert.equal(reads.length, 10, "the peso read again");
    await days("USD", "JPY");
    assert.equal(reads.length, 10, "the yen still kept");
  } finally {
    raw.close();
  }
});

both("a cold history reads about the days of its range, from either source, however long the history kept", async (open) => {
  const raw = await open();
  const t = withTables(raw, "rates_");
  await migrate(t);
  // A thousand market days of five currencies, and the bank's working days since 2018 for four.
  const rows: [string, unknown[]][] = [];
  for (let day = "2024-03-02"; day <= "2026-11-30"; day = shift(day, 1)) {
    for (const iso of ["UYU", "EUR", "ARS", "BRL", "USD"]) rows.push([`insert into {market} (day, iso, per_usd, fetched_at, source) values (?, ?, 40, 1, 'past')`, [day, iso]]);
  }
  for (let day = "2018-01-01"; day <= "2026-11-30"; day = shift(day, 1)) {
    if ([0, 6].includes(new Date(`${day}T12:00:00Z`).getUTCDay())) continue;
    for (const iso of ["USD", "EUR", "ARS", "BRL"]) rows.push([`insert into {official} (day, iso, buy, sell, usd, fetched_at) values (?, ?, 39, 41, null, 1)`, [day, iso]]);
  }
  for (let i = 0; i < rows.length; i += 500) await t.batch(rows.slice(i, i + 500));
  assert.equal(await indexWhenSmall(t, "market", "2026-11-30", 10_000), true);
  assert.equal(await indexWhenSmall(t, "official", "2026-11-30", 10_000), true);
  let read = 0;
  const counted: Sql = { ...t, all: async <T,>(s: string, p?: readonly unknown[]) => {
    const r = await t.all<T>(s, p);
    read += r.length;
    return r;
  } };
  const cold = async (kind: "market" | "official", base: string, quote: string, from: string, to = "2026-11-30") => {
    read = 0;
    const days = await seriesCache(counted).history(kind, base, quote, from, to);
    assert.deepEqual(days, await history(t, kind, base, quote, from, to));
    return { days: days.length, read };
  };
  try {
    assert.deepEqual(await cold("market", "USD", "UYU", "2026-10-31"), { days: 31, read: 32 }, "the source, then the peso's 31 days");
    assert.deepEqual(await cold("market", "EUR", "BRL", "2026-10-31"), { days: 31, read: 63 });
    assert.deepEqual(await cold("official", "USD", "UYU", "2026-10-31"), { days: 21, read: 22 });
    assert.deepEqual(await cold("official", "EUR", "BRL", "2026-10-31"), { days: 21, read: 43 });
    // A range long gone: its own days, not every day from it to the newest.
    assert.deepEqual(await cold("market", "EUR", "BRL", "2024-03-02", "2024-04-01"), { days: 31, read: 63 });
    assert.deepEqual(await cold("official", "EUR", "BRL", "2019-01-01", "2019-01-31"), { days: 23, read: 47 });
    assert.deepEqual(await cold("market", "USD", "BRL", "2025-01-01", "2025-06-30"), { days: 181, read: 182 });

    // Read as asked once, it keeps nothing; asked again, it is kept; a currency kept answers from memory, the other as asked.
    const warm = seriesCache(counted);
    await warm.history("market", "USD", "EUR", "2024-03-02", "2024-04-01");
    read = 0;
    await warm.history("market", "USD", "EUR", "2024-03-02", "2024-04-01");
    assert.equal(read, 1004, "asked again within ten minutes: read to the newest day and kept");
    read = 0;
    await warm.history("market", "USD", "EUR", "2024-03-02", "2024-04-01");
    assert.equal(read, 0, "then from memory");
    await warm.history("market", "USD", "EUR", "2024-03-02", "2026-11-30");
    read = 0;
    const mixed = await warm.history("market", "EUR", "BRL", "2024-03-02", "2024-04-01");
    assert.deepEqual(mixed, await history(t, "market", "EUR", "BRL", "2024-03-02", "2024-04-01"));
    assert.equal(read, 31, "the real's days only: the euro's are kept");
  } finally {
    raw.close();
  }
});
