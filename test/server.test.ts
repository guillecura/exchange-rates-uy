import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { MIGRATIONS, createExchangeRates, migrate, withTables, type Sql } from "../src/server.ts";
import { ISO_DAY_INDEXES } from "../src/server/sql.ts";
import { currencySeries, history, keepMarket, metaGet } from "../src/server/store.ts";
import { fillPastMarket, indexWhenSmall } from "../src/server/read.ts";
import { forgetArchive } from "../src/rates/market.ts";
import { openSqlite } from "../src/sqlite.ts";
import { pgSql, postgresJsSql } from "../src/postgres.ts";
import { lambdaHandler } from "../src/lambda.ts";
import { bcuAnswer, dato, fakeFetch, marketAnswer, pastAnswer, postgresJsOver } from "./fixtures.ts";

const TOKEN = "test-token";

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

async function setupWith(open: () => Promise<Sql & { close(): void }>) {
  const sql = await open();
  const app = createExchangeRates({ sql, adminToken: TOKEN, cronSecret: "cron", maxAge: 0 });
  const get = async (path: string) => {
    const res = await app.fetch(new Request(`http://x${path}`));
    return { status: res.status, body: await res.json() as any };
  };
  const admin = async (body?: unknown, token = TOKEN) => {
    const res = await app.fetch(new Request("http://x/api/admin", {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    }));
    return { status: res.status, body: await res.json() as any };
  };
  return { sql, app, get, admin };
}

function both(title: string, fn: (setup: () => ReturnType<typeof setupWith>) => Promise<void>) {
  for (const [name, open] of BACKENDS) test(`${name}: ${title}`, () => fn(() => setupWith(open)));
}

function sources() {
  return fakeFetch(
    () => bcuAnswer([
      dato(2225, "2026-11-21", 39.4, 41.8), dato(1111, "2026-11-21", 43.9, 46.9, 1.159),
      dato(2225, "2026-11-24", 39.5, 41.9), dato(1111, "2026-11-24", 44, 47, 1.16),
      dato(500, "2026-11-24", 0.025, 0.026), dato(1000, "2026-11-24", 6.8, 6.9),
    ]),
    () => marketAnswer({ UYU: 40.5, EUR: 0.86, ARS: 1590, BRL: 5.9, JPY: 155 }),
  );
}

both("a new database starts with the seed, and the reading fills both sources", async (setup) => {
  const { app, get, sql } = await setup();
  const restore = sources();
  try {
    const read = await app.read();
    assert.ok(!("error" in read.official), JSON.stringify(read.official));
    assert.ok(!("error" in read.market));
    const pairs = (await get("/api/pairs?date=2026-11-25")).body.pairs;
    assert.deepEqual(pairs.map((p: any) => p.pair), ["USD/UYU", "EUR/UYU", "EUR/USD", "USD/ARS", "USD/BRL"]);
    const usd = pairs[0];
    assert.deepEqual(usd.official, { day: "2026-11-24", buy: 39.5, sell: 41.9 });
    assert.deepEqual(usd.market, { day: "2026-11-23", rate: 40.5 });
    assert.deepEqual(pairs[2].official, { day: "2026-11-24", buy: 1.16, sell: 1.16 }, "the bank's published EUR/USD wins");
    assert.equal((await get("/api/market?date=2026-11-25")).body.perUsd.JPY, 155, "the whole market table is kept");
    assert.equal((await get("/api/official?date=2026-11-22")).body.day, "2026-11-21", "a day with no reading reads the one before");
    sql.close();
  } finally {
    restore();
  }
});

both("convert, and a pair's history from either source", async (setup) => {
  const { app, get } = await setup();
  const restore = sources();
  try {
    await app.read();
    const c = (await get("/api/convert?amount=100&from=USD&to=UYU&source=official&date=2026-11-25")).body;
    assert.equal(c.result, 4190);
    assert.equal((await get("/api/convert?amount=100&from=USD&to=UYU&source=official&side=buy&date=2026-11-25")).body.result, 3950);
    assert.equal((await get("/api/convert?amount=1&from=EUR&to=JPY&date=2026-11-25")).body.rate, 155 / 0.86);
    const h = (await get("/api/pairs/USD-UYU/history?from=2026-11-01&to=2026-11-30")).body;
    assert.deepEqual(h.days.map((d: any) => d.day), ["2026-11-21", "2026-11-24"]);
    assert.equal((await get("/api/convert?from=USD&to=ZZZ")).status, 400);
  } finally {
    restore();
  }
});

both("the clock reads each due slot once, and only on the days it is set for", async (setup) => {
  const { app, sql } = await setup();
  let bcuCalls = 0;
  const restore = fakeFetch(() => { bcuCalls += 1; return bcuAnswer([dato(2225, "2026-11-24", 39.5, 41.9)]); }, () => marketAnswer({ UYU: 40.5 }));
  try {
    // Tuesday 25 Nov 2026, 11:00 in Montevideo (14:00 UTC): the 10 o'clock slots are due.
    assert.deepEqual(await app.tick(new Date("2026-11-25T14:00:00Z")), ["official:10", "market:10"]);
    assert.deepEqual(await app.tick(new Date("2026-11-25T14:30:00Z")), [], "taken already");
    assert.deepEqual(await app.tick(new Date("2026-11-25T17:05:00Z")), ["official:14"]);
    // Saturday: no official slot, the market's still.
    assert.deepEqual(await app.tick(new Date("2026-11-28T22:00:00Z")), ["market:18"]);
    assert.equal(bcuCalls, 2);
    sql.close();
  } finally {
    restore();
  }
});

both("the admin API: behind the token, and the panel's rules", async (setup) => {
  const { admin, get } = await setup();
  assert.equal((await admin(undefined, "wrong")).status, 401);
  assert.equal((await get("/api/admin")).status, 401);

  assert.equal((await admin({ kind: "currency", fresh: true, iso: "ZZZ" })).body.error, "bad_iso");
  assert.equal((await admin({ kind: "currency", fresh: true, iso: "USD" })).status, 409);
  assert.equal((await admin({ kind: "currency", fresh: true, iso: "jpy" })).status, 200);
  assert.equal((await admin({ kind: "currency", iso: "USD", symbol: "US$" })).status, 200);

  assert.equal((await admin({ kind: "pair", fresh: true, base: "USD", quote: "USD" })).body.error, "same_currency");
  assert.equal((await admin({ kind: "pair", fresh: true, base: "USD", quote: "CLP" })).body.error, "unknown_currency");
  assert.equal((await admin({ kind: "pair", fresh: true, base: "UYU", quote: "USD" })).status, 409, "USD/UYU exists the other way");
  assert.equal((await admin({ kind: "pair", fresh: true, base: "USD", quote: "JPY" })).body.pair, "USD/JPY");

  assert.equal((await admin({ kind: "reverse", pair: "USD-JPY" })).body.pair, "JPY/USD");
  assert.equal((await admin({ kind: "pair", pair: "EUR/USD", active: false })).status, 200);
  assert.equal((await admin({ kind: "order", pairs: ["JPY/USD", "USD/UYU"] })).status, 200);

  const all = (await admin()).body;
  assert.equal(all.currencies.find((c: any) => c.iso === "USD").symbol, "US$");
  assert.deepEqual(all.pairs.slice(0, 2).map((p: any) => p.pair), ["JPY/USD", "USD/UYU"]);
  assert.equal(all.pairs.find((p: any) => p.pair === "EUR/USD").active, false);
  assert.ok(!all.catalog.some((c: any) => c.iso === "JPY"), "the catalogue leaves the kept ones out");
  assert.ok(!(await get("/api/pairs")).body.pairs.some((p: any) => p.pair === "EUR/USD"), "a retired pair is not public");
});

both("the pages: public always, the panel only with a token", async (setup) => {
  const { app } = await setup();
  const home = await app.fetch(new Request("http://x/", { headers: { "accept-language": "es-UY" } }));
  assert.match(await home.text(), /Conversor/);
  assert.equal((await app.fetch(new Request("http://x/admin"))).status, 200);
  const open = createExchangeRates({ sql: await openSqlite(":memory:") });
  assert.equal((await open.fetch(new Request("http://x/admin"))).status, 404, "no token, no panel");
});

both("a scheduler wakes the clock at /api/tick with the cron secret, nobody else", async (setup) => {
  const { app } = await setup();
  const restore = sources();
  try {
    assert.equal((await app.fetch(new Request("http://x/api/tick"))).status, 401);
    const res = await app.fetch(new Request("http://x/api/tick", { headers: { Authorization: "Bearer cron" } }));
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(((await res.json()) as any).read));
  } finally {
    restore();
  }
});

test("the tables take a prefix, so they sit beside an app's own", async () => {
  const sql = await openSqlite(":memory:");
  const app = createExchangeRates({ sql, tablePrefix: "fx_" });
  await app.fetch(new Request("http://x/api/pairs"));
  const tables = (await sql.all<{ name: string }>("select name from sqlite_master where type = 'table' order by name")).map((t) => t.name);
  assert.deepEqual(tables, ["fx_currency", "fx_log", "fx_market", "fx_meta", "fx_official", "fx_pair", "fx_slot"]);
  assert.throws(() => createExchangeRates({ sql, tablePrefix: "x; drop" }));
  sql.close();
});

test("AWS Lambda: an HTTP event is a request, a scheduled one a tick", async () => {
  const sql = await openSqlite(":memory:");
  const handler = lambdaHandler({ sql });
  const http = await handler({ rawPath: "/api/currencies", rawQueryString: "lang=es", requestContext: { http: { method: "GET" }, domainName: "x" } }) as any;
  assert.equal(http.statusCode, 200);
  assert.equal(JSON.parse(http.body).currencies[0].iso, "USD");
  const restore = sources();
  try {
    const tick = await handler({ source: "aws.events", time: "2026-11-25T14:00:00Z" }) as any;
    assert.deepEqual(tick.read, ["official:10", "market:10"]);
  } finally {
    restore();
    sql.close();
  }
});

test("observe is told of each API request: its endpoint without values, its status, who asked", async () => {
  const sql = await openSqlite(":memory:");
  const seen: any[] = [];
  const app = createExchangeRates({ sql, observe: (e) => { seen.push(e); } });
  const waits: Promise<unknown>[] = [];
  await app.fetch(new Request("http://x/api/pairs/USD-UYU/history", { headers: { origin: "https://example.com", "user-agent": "Deno/2" } }), (p) => waits.push(p));
  await app.fetch(new Request("http://x/api/convert?from=USD&to=ZZZ"), (p) => waits.push(p));
  await app.fetch(new Request("http://x/"), (p) => waits.push(p));
  await Promise.all(waits);
  assert.deepEqual(seen.map((e) => [e.route, e.status, e.origin, e.userAgent]), [
    ["pairs/history", 200, "https://example.com", "Deno/2"],
    ["convert", 400, null, null],
  ]);
  sql.close();
});

test("access: only the allowed origins, the server's own page and the keys read the API", async () => {
  const sql = await openSqlite(":memory:");
  const app = createExchangeRates({ sql, access: { origins: ["https://example.com"], keys: ["k-123", "k-456"] } });
  const call = (headers: Record<string, string>) => app.fetch(new Request("http://rates.x/api/currencies", { headers }));
  assert.equal((await call({})).status, 403, "nothing says who");
  assert.equal((await call({ origin: "https://evil.example" })).status, 403);
  const allowed = await call({ origin: "https://example.com" });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get("access-control-allow-origin"), "https://example.com");
  assert.equal((await call({ "sec-fetch-site": "same-origin" })).status, 200, "its own page");
  assert.equal((await call({ origin: "http://rates.x" })).status, 200, "its own origin");
  assert.equal((await call({ authorization: "Bearer k-123" })).status, 200);
  assert.equal((await call({ "x-api-key": "k-123" })).status, 200);
  assert.equal((await call({ "x-api-key": "k-456" })).status, 200, "any of the keys");
  assert.equal((await call({ "x-api-key": "k-124" })).status, 403);
  assert.equal((await call({ "x-api-key": "k-12" })).status, 403);
  assert.equal((await call({ authorization: "Bearer " })).status, 403);
  sql.close();
});

both("the market's past: a day asked for is answered from the archive and not kept, and the ticks keep the rest, newest first", async (setup) => {
  const { app, get, sql } = await setup();
  const asked: string[] = [];
  const restore = fakeFetch(
    () => bcuAnswer([dato(2225, "2026-11-24", 39.5, 41.9)]),
    () => marketAnswer({ UYU: 40.5, EUR: 0.86 }),
    (day) => {
      asked.push(day);
      return day === "2026-11-19" ? null : pastAnswer(day, { UYU: 40 + Number(day.slice(8)) / 100, EUR: 0.9 });
    },
  );
  try {
    await app.read();
    const live = await get("/api/market");
    assert.equal(live.body.day, "2026-11-23", "the table's own day, the evening before in Montevideo");
    assert.equal(live.body.source, "live");
    assert.equal(live.body.credit.label, "Rates By Exchange Rate API");

    const past = await get("/api/market?date=2025-06-15");
    assert.equal(past.status, 200);
    assert.equal(past.body.day, "2025-06-15");
    assert.equal(past.body.source, "past");
    assert.equal(past.body.credit.href, "https://github.com/guillecura/exchange-rates-uy");
    assert.equal(past.body.perUsd.UYU, 40.15);
    assert.equal((await get("/api/convert?amount=10&from=USD&to=UYU&date=2025-06-15")).body.result, 401.5);
    assert.equal((await get("/api/market?date=2024-01-10")).status, 404, "before the dataset begins");
    const after = asked.length;
    await get("/api/market?date=2025-06-15");
    assert.equal(asked.length, after, "the archive's month is kept in memory");
    const [kept] = await sql.all<{ n: number }>(`select count(*) as n from rates_market where day = ?`, ["2025-06-15"]);
    assert.equal(Number(kept!.n), 0, "a day asked for is answered, not kept");

    // Two days per tick, back from the newest live day; a day the dataset lacks is skipped.
    const first = await app.tick(new Date("2026-11-25T23:00:00Z"));
    assert.ok(first.includes("market-past:2026-11-22,2026-11-21"), first.join(" "));
    const second = await app.tick(new Date("2026-11-25T23:15:00Z"));
    assert.ok(second.includes("market-past:2026-11-20"), second.join(" "));
    const third = await app.tick(new Date("2026-11-25T23:30:00Z"));
    assert.ok(third.includes("market-past:2026-11-18,2026-11-17"), third.join(" "));
    const h = await get("/api/pairs/USD-UYU/history?source=market&from=2026-11-17&to=2026-11-24");
    assert.deepEqual(h.body.days.map((d: any) => [d.day, d.source]), [
      ["2026-11-17", "past"], ["2026-11-18", "past"], ["2026-11-20", "past"], ["2026-11-21", "past"],
      ["2026-11-22", "past"], ["2026-11-23", "live"],
    ]);
    assert.equal(h.body.credits.past.label, "exchange-rates-uy");
  } finally {
    restore();
  }
});

/** A database that tells every statement that writes (`run`, `batch`). */
function counting(sql: Sql): { counted: Sql; writes: string[] } {
  const writes: string[] = [];
  const counted: Sql = {
    dialect: sql.dialect,
    all: <T,>(s: string, p?: readonly unknown[]) => sql.all<T>(s, p),
    run: (s, p) => { writes.push(s); return sql.run(s, p); },
    batch: (list) => { writes.push(...list.map(([s]) => s)); return sql.batch(list); },
  };
  return { counted, writes };
}

for (const [name, open] of BACKENDS) {
  test(`${name}: a public request writes nothing, whatever day it asks for; keeping the past is the ticks'`, async () => {
    const raw = await open();
    const { counted, writes } = counting(raw);
    const app = createExchangeRates({ sql: counted, maxAge: 0 });
    const restore = fakeFetch(
      () => bcuAnswer([dato(2225, "2026-11-24", 39.5, 41.9)]),
      () => marketAnswer({ UYU: 40.5, EUR: 0.86 }),
      (day) => (day === "2025-06-14" ? null : pastAnswer(day, { UYU: 40 + Number(day.slice(8)) / 100, EUR: 0.9 })),
    );
    try {
      await app.read();
      writes.length = 0;
      const paths: [string, number][] = [
        ["/api", 200], ["/api/currencies", 200], ["/api/pairs", 200], ["/api/pairs?date=2025-06-15", 200],
        ["/api/market?date=2025-06-15", 200], ["/api/market?date=2025-06-14", 200],
        ["/api/convert?amount=10&from=USD&to=UYU&date=2025-06-15", 200], ["/api/official?date=2026-11-25", 200],
        ["/api/status", 200], ["/api/pairs/USD-UYU/history?source=market&from=2024-03-02&to=2026-11-25", 200],
        ["/api/pairs/USD-UYU/history", 200], ["/api/market?date=2024-01-10", 404], ["/api/nope", 404],
        ["/api/market?date=bad", 400], ["/api/tick", 401], ["/api/admin", 401], ["/", 200],
      ];
      for (const [path, status] of paths) assert.equal((await app.fetch(new Request(`http://x${path}`))).status, status, path);
      assert.deepEqual(writes, [], "nothing a reader asks writes");

      const past = (await (await app.fetch(new Request("http://x/api/market?date=2025-06-15"))).json()) as any;
      assert.deepEqual([past.day, past.source, past.perUsd.UYU], ["2025-06-15", "past", 40.15], "answered from the archive");
      const gap = (await (await app.fetch(new Request("http://x/api/market?date=2025-06-14"))).json()) as any;
      assert.equal(gap.day, "2025-06-13", "a day the archive lacks answers the one before");
      const pair = (await (await app.fetch(new Request("http://x/api/pairs?date=2025-06-15"))).json()) as any;
      assert.deepEqual(pair.pairs[0].market, { day: "2025-06-15", rate: 40.15 });
      const [kept] = await raw.all<{ n: number }>(`select count(*) as n from rates_market where day < ?`, ["2026-11-01"]);
      assert.equal(Number(kept!.n), 0);
      assert.deepEqual(writes, []);

      // The tick is what keeps the past.
      const done = await app.tick(new Date("2026-11-25T23:00:00Z"));
      assert.ok(done.includes("market-past:2026-11-22,2026-11-21"), done.join(" "));
      assert.ok(writes.some((w) => /insert into rates_market .* do nothing/s.test(w)), "the tick writes the past days");
    } finally {
      restore();
      raw.close();
    }
  });
}

both("the ticks keep a past day only when its table is plausible, and keepMarket refuses one that is not", async (setup) => {
  const { app, sql } = await setup();
  const restore = fakeFetch(
    () => bcuAnswer([dato(2225, "2026-11-24", 39.5, 41.9)]),
    () => marketAnswer({ UYU: 40.5, EUR: 0.86 }),
    (day) => day === "2026-11-22" ? { USD: 1, UYU: 40, EUR: -0.9 } : day === "2026-11-21" ? { USD: 1, EUR: 0.9 } : pastAnswer(day, { UYU: 40, EUR: 0.9 }),
  );
  try {
    await app.read();
    const first = await app.tick(new Date("2026-11-25T23:00:00Z"));
    assert.ok(!first.some((d) => d.startsWith("market-past")), first.join(" "));
    const second = await app.tick(new Date("2026-11-25T23:15:00Z"));
    assert.ok(second.includes("market-past:2026-11-20,2026-11-19"), second.join(" "));
    const days = await sql.all<{ day: string }>(`select distinct day from rates_market order by day`);
    assert.deepEqual(days.map((d) => d.day), ["2026-11-19", "2026-11-20", "2026-11-23"], "the 21st (no peso) and the 22nd (a negative) are not kept");

    const t = withTables(sql, "rates_");
    assert.equal(await keepMarket(t, { day: "2026-11-18", perUsd: { USD: 1, UYU: 40, EUR: Number.NaN }, fetchedAt: 0, source: "past" }), 0);
    assert.equal(await keepMarket(t, { day: "2026-11-18", perUsd: { USD: 1, UYU: 40, EUR: Infinity }, fetchedAt: 0, source: "past" }), 0);
    assert.equal(await keepMarket(t, { day: "2026-11-18", perUsd: { USD: 2, UYU: 40 }, fetchedAt: 0, source: "past" }), 0);
    const [none] = await sql.all<{ n: number }>(`select count(*) as n from rates_market where day = ?`, ["2026-11-18"]);
    assert.equal(Number(none!.n), 0);
    // A live table keeps its good figures and drops the rest, as before.
    assert.equal(await keepMarket(t, { day: "2026-11-24", perUsd: { USD: 1, UYU: 40.6, EUR: Infinity, JPY: -1 }, fetchedAt: 0, source: "live" }), 2);
  } finally {
    restore();
  }
});

both("a past day the ticks skip is asked again: while the archive could not be read, and under a new version, with any day a reading missed; kept, it leaves the list", async (setup) => {
  const { app, sql } = await setup();
  let marketAt = "2026-11-24T00:02:31Z";
  // The archive at the version running: November up to the 21st. `down` makes every copy fail (a 503), not a 404.
  let has = "2026-11-21";
  let down = false;
  const restore = fakeFetch(
    () => bcuAnswer([dato(2225, "2026-11-24", 39.5, 41.9)]),
    () => marketAnswer({ UYU: 40.5, EUR: 0.86 }, marketAt),
    (day) => (day <= has ? pastAnswer(day, { UYU: 40 + Number(day.slice(8)) / 100, EUR: 0.9 }) : null),
  );
  const faked = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    down && String(input).includes("/data/market/") ? new Response("", { status: 503 }) : faked(input, init)) as typeof fetch;
  const t = withTables(sql, "rates_");
  const listed = async () => JSON.parse((await metaGet(t, "market_past_missing")) ?? "null");
  // A minute between ticks: what the archive answered is asked again.
  const fill = (version: string) => {
    forgetArchive();
    return fillPastMarket(t, 2, version);
  };
  try {
    await app.read(); // the live table: 2026-11-23

    down = true;
    assert.deepEqual(await fill("A"), []);
    assert.deepEqual(await fill("A"), [], "the two skipped asked again, still down; the cursor moves on");
    assert.deepEqual(await listed(), {
      version: "A",
      days: [["2026-11-22", "A", "failed"], ["2026-11-21", "A", "failed"], ["2026-11-20", "A", "failed"], ["2026-11-19", "A", "failed"]],
    });

    down = false;
    // Two of the four asked again (the least recently asked): the 22nd this version lacks, the 21st kept; then the cursor.
    assert.deepEqual(await fill("A"), ["2026-11-21", "2026-11-18", "2026-11-17"]);
    assert.deepEqual((await listed()).days, [["2026-11-20", "A", "failed"], ["2026-11-19", "A", "failed"], ["2026-11-22", "A", "absent"]]);
    assert.deepEqual(await fill("A"), ["2026-11-20", "2026-11-19", "2026-11-16", "2026-11-15"]);
    const before = await metaGet(t, "market_past_missing");
    // The 22nd is not asked again under this version (its files never change).
    assert.deepEqual(await fill("A"), ["2026-11-14", "2026-11-13"]);
    assert.equal(await metaGet(t, "market_past_missing"), before, "the list is not written when nothing on it changed");

    // A reading misses two days: the next live table is the 26th's.
    marketAt = "2026-11-27T00:02:31Z";
    await app.read();
    // An upgrade whose archive has the rest of November: every day on the list and every day missed since the cursor
    // began, asked once; two kept per tick, one found beyond that kept on the next.
    has = "2026-11-30";
    assert.deepEqual(await fill("B"), ["2026-11-22", "2026-11-24", "2026-11-12", "2026-11-11"]);
    assert.deepEqual(await listed(), { version: "B", days: [["2026-11-25", "", "failed"]] });
    assert.deepEqual(await fill("B"), ["2026-11-25", "2026-11-10", "2026-11-09"]);
    assert.deepEqual(await listed(), { version: "B", days: [] });

    const h = await history(t, "market", "USD", "UYU", "2026-11-09", "2026-11-30");
    assert.deepEqual(h.map((d) => d.day), Array.from({ length: 18 }, (_, i) => `2026-11-${String(i + 9).padStart(2, "0")}`));
    assert.deepEqual(h.filter((d) => d.source === "live").map((d) => d.day), ["2026-11-23", "2026-11-26"]);
  } finally {
    restore();
  }
});

both("an upgrade looks again for every day the ticks are past and is not kept, the ones an older version skipped too", async (setup) => {
  const { app, sql } = await setup();
  const restore = fakeFetch(
    () => bcuAnswer([dato(2225, "2026-11-24", 39.5, 41.9)]),
    () => marketAnswer({ UYU: 40.5, EUR: 0.86 }),
    (day) => pastAnswer(day, { UYU: 40, EUR: 0.9 }),
  );
  const t = withTables(sql, "rates_");
  try {
    await app.read();
    // As 1.7.1 left a database: the cursor partway, no list, and two days it went past without keeping.
    await t.run(`insert into {meta} (key, value) values ('market_past_before', ?)`, ["2026-11-15"]);
    for (const day of ["2026-11-21", "2026-11-20", "2026-11-18", "2026-11-17", "2026-11-16", "2026-11-15"]) {
      await keepMarket(t, { day, perUsd: { USD: 1, UYU: 40, EUR: 0.9 }, fetchedAt: 0, source: "past" });
    }
    assert.deepEqual(await fillPastMarket(t, 2, "B"), ["2026-11-19", "2026-11-22", "2026-11-14", "2026-11-13"]);
    assert.deepEqual(JSON.parse((await metaGet(t, "market_past_missing"))!), { version: "B", days: [] });
  } finally {
    restore();
  }
});

/** MIGRATIONS' length as 1.7.1 shipped it, and as it stays: the (iso, day) indexes are the ticks' (`indexWhenSmall`). */
const SHIPPED = 9;

/** A pair's history over a database the size of a real one: forty currencies a day for the market, ten for the bank. */
const FILL: Record<Sql["dialect"], string[]> = {
  sqlite: [
    `with recursive d(n) as (select 0 union all select n + 1 from d where n < 499),
       c(n) as (select 0 union all select n + 1 from c where n < 39)
     insert into rates_market (day, iso, per_usd, fetched_at, source)
     select date('2024-03-02', '+' || d.n || ' days'), case c.n when 0 then 'USD' when 1 then 'UYU' else 'X' || printf('%02d', c.n) end,
       1.0 + c.n, 0, 'past' from d, c`,
    `with recursive d(n) as (select 0 union all select n + 1 from d where n < 499),
       c(n) as (select 0 union all select n + 1 from c where n < 9)
     insert into rates_official (day, iso, buy, sell, usd, fetched_at)
     select date('2024-03-02', '+' || d.n || ' days'), case c.n when 0 then 'USD' when 1 then 'EUR' else 'X' || printf('%02d', c.n) end,
       39.0 + c.n, 41.0 + c.n, null, 0 from d, c`,
    `analyze`,
  ],
  postgres: [
    `insert into rates_market (day, iso, per_usd, fetched_at, source)
     select to_char(date '2024-03-02' + d, 'YYYY-MM-DD'), case c when 0 then 'USD' when 1 then 'UYU' else 'X' || lpad(c::text, 2, '0') end,
       1.0 + c, 0, 'past' from generate_series(0, 499) d, generate_series(0, 39) c`,
    `insert into rates_official (day, iso, buy, sell, usd, fetched_at)
     select to_char(date '2024-03-02' + d, 'YYYY-MM-DD'), case c when 0 then 'USD' when 1 then 'EUR' else 'X' || lpad(c::text, 2, '0') end,
       39.0 + c, 41.0 + c, null, 0 from generate_series(0, 499) d, generate_series(0, 9) c`,
    `analyze rates_market`,
    `analyze rates_official`,
  ],
};

for (const [name, open] of BACKENDS) {
  test(`${name}: the (iso, day) indexes: built by the ticks once cheap, then a pair's history reads its two currencies, not every currency of every day`, async () => {
    const raw = await open();
    const t = withTables(raw, "rates_");
    assert.equal(MIGRATIONS.length, SHIPPED, "no migration: an upgrade from 1.7.1 writes nothing on its first request");
    // A database as 1.7.1 left it.
    await migrate(t);
    for (const f of FILL[raw.dialect]) await raw.run(f);

    // The plan of each query a history sends (a few currencies between two days, or one from a day on), beside its answer.
    const plans: string[] = [];
    const reads: string[] = [];
    const explaining: Sql = {
      ...t,
      all: async <T,>(s: string, p?: readonly unknown[]) => {
        reads.push(s.replace(/\s+/g, " "));
        if (/ where iso (=|in)/.test(s)) {
          const rows = await t.all<Record<string, string>>(`${raw.dialect === "sqlite" ? "explain query plan" : "explain"} ${s}`, p);
          plans.push(rows.map((r) => r.detail ?? r["QUERY PLAN"]).join(" | "));
        }
        return t.all<T>(s, p);
      },
    };
    const read = async () => ({
      // The market's USD/UYU reads the peso's days (the dollar is one dollar); the bank's USD/EUR both currencies'.
      market: await history(explaining, "market", "USD", "UYU", "2024-06-01", "2025-05-31"),
      official: await history(explaining, "official", "USD", "EUR", "2024-06-01", "2025-05-31"),
    });

    const before = await read();
    const [marketBefore, officialBefore] = plans.splice(0);
    assert.equal(before.market.length, 365);

    // Too big for what it may write: nothing built, the day written down, and not counted again that day.
    reads.length = 0;
    assert.equal(await indexWhenSmall(explaining, "market", "2025-07-14", 1_000), false);
    assert.equal(await metaGet(t, "market_index"), "2025-07-14");
    assert.equal(await indexWhenSmall(explaining, "market", "2025-07-14", 1_000), false);
    assert.equal(reads.filter((s) => /count\(\*\) as n/.test(s)).length, 1, "counted once for the day");
    assert.equal(await indexWhenSmall(explaining, "market", "2025-07-15", 1_000), false, "a newer day: counted again");
    assert.equal(reads.filter((s) => /count\(\*\) as n/.test(s)).length, 2);

    // A build that fails (a day's writes spent, say) is not tried again, nor counted, that day.
    await assert.rejects(indexWhenSmall({ ...explaining, batch: () => Promise.reject(new Error("limit")) }, "official", "2025-07-14"));
    reads.length = 0;
    assert.equal(await indexWhenSmall(explaining, "official", "2025-07-14"), false);
    assert.equal(reads.filter((s) => /count\(\*\) as n/.test(s)).length, 0);

    // Small enough (20,000 rows and 5,000): built, and said so.
    assert.equal(await indexWhenSmall(t, "market", "2025-07-15"), false, "the same day: not counted again");
    assert.equal(await indexWhenSmall(t, "market", "2025-07-16"), true);
    assert.equal(await indexWhenSmall(t, "official", "2025-07-16"), true);
    assert.equal(await metaGet(t, "market_index"), "built");
    assert.equal(await metaGet(t, "official_index"), "built");
    assert.equal(await indexWhenSmall(t, "market", "2025-07-17"), false, "once");
    const [schema] = await t.all<{ value: string }>(`select value from {meta} where key = 'schema'`);
    assert.equal(Number(schema!.value), SHIPPED);

    const after = await read();
    const whole = await currencySeries(explaining, "market", "UYU", "2025-05-01");
    const [marketAfter, officialAfter, wholeAfter] = plans.splice(0);
    assert.deepEqual(after, before, "the same answer");
    assert.equal(whole.length, 75, "2025-05-01 to the last day, 2025-07-14");
    assert.doesNotMatch(marketBefore!, /iso_day/);
    assert.doesNotMatch(officialBefore!, /iso_day/);
    if (raw.dialect === "sqlite") {
      // Before: a range on the day alone, so every currency of each day is read and the iso filtered after.
      assert.match(marketBefore!, /USING INDEX sqlite_autoindex_rates_market_1 \(day>\? AND day<\?\)/);
      assert.match(marketAfter!, /USING INDEX rates_market_iso_day \(iso=\? AND day>\? AND day<\?\)/);
      assert.match(officialAfter!, /USING INDEX rates_official_iso_day \(iso=\? AND day>\? AND day<\?\)/);
      assert.match(wholeAfter!, /USING INDEX rates_market_iso_day \(iso=\? AND day>\?\)/);
    } else {
      assert.match(marketAfter!, /rates_market_iso_day/);
      assert.match(officialAfter!, /rates_official_iso_day/);
      assert.match(wholeAfter!, /rates_market_iso_day/);
    }
    raw.close();
  });

  test(`${name}: an (iso, day) index already there (an earlier build's, or made by hand) is written down, not built again`, async () => {
    const raw = await open();
    const t = withTables(raw, "rates_");
    await migrate(t);
    for (const f of FILL[raw.dialect]) await raw.run(f);
    // As a build that had the indexes among its migrations left it: both there, its count of migrations past this one's.
    await t.run(ISO_DAY_INDEXES.market);
    await t.run(ISO_DAY_INDEXES.official);
    await t.run(`update {meta} set value = '11' where key = 'schema'`);
    await migrate(t);
    const { counted, writes } = countingWrites(t);
    assert.equal(await indexWhenSmall(counted, "market", "2025-07-14", 1_000), false, "nothing built");
    assert.equal(await indexWhenSmall(counted, "official", "2025-07-14", 1_000), false);
    assert.deepEqual(writes.map((w) => w.replace(/\s+/g, " ")), [
      "insert into {meta} (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
      "insert into {meta} (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
    ], "only written down: no index built, nothing counted");
    assert.equal(await metaGet(t, "market_index"), "built");
    assert.equal(await metaGet(t, "official_index"), "built");
    // A request answers as before, and the tick's own index step has nothing to do.
    const app = createExchangeRates({ sql: raw, maxAge: 0 });
    const days = (await (await app.fetch(new Request("http://x/api/pairs/USD-UYU/history?source=market&from=2025-05-01&to=2025-07-14"))).json() as any).days;
    assert.equal(days.length, 75);
    raw.close();
  });
}

/** A database that tells the statements it writes. */
function countingWrites(sql: Sql): { counted: Sql; writes: string[] } {
  const writes: string[] = [];
  return {
    writes,
    counted: {
      ...sql,
      run: (s, p) => {
        writes.push(s);
        return sql.run(s, p);
      },
      batch: (list) => {
        writes.push(...list.map(([s]) => s));
        return sql.batch(list);
      },
    },
  };
}
