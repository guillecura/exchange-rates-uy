import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { MIGRATIONS, createExchangeRates, migrate, withTables, type Sql } from "../src/server.ts";
import { ISO_DAY_INDEXES } from "../src/server/sql.ts";
import { currencySeries, history, metaGet } from "../src/server/store.ts";
import { indexWhenSmall } from "../src/server/read.ts";
import { BCU_PAGE } from "../src/rates/bcu.ts";
import { VERSION, floatingIpcUrls, ipcUrls } from "../src/index.ts";
import { openSqlite } from "../src/sqlite.ts";
import { pgSql, postgresJsSql } from "../src/postgres.ts";
import { lambdaHandler } from "../src/lambda.ts";
import { bcuAnswer, dato, fakeFetch, marketAnswer, postgresJsOver } from "./fixtures.ts";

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

/** The bank's answers, and the market's, which the server must never ask for (`market.asked` counts it). */
function sources() {
  const market = { asked: 0 };
  const restore = fakeFetch(
    () => bcuAnswer([
      dato(2225, "2026-11-21", 39.4, 41.8), dato(1111, "2026-11-21", 43.9, 46.9, 1.159),
      dato(2225, "2026-11-24", 39.5, 41.9), dato(1111, "2026-11-24", 44, 47, 1.16),
      dato(500, "2026-11-24", 0.025, 0.026), dato(1000, "2026-11-24", 6.8, 6.9),
    ]),
    () => {
      market.asked += 1;
      return marketAnswer({ UYU: 40.5, EUR: 0.86, ARS: 1590, BRL: 5.9, JPY: 155 });
    },
  );
  return Object.assign(restore, { market });
}

both("a new database starts with the seed, and the reading fills the bank's rates", async (setup) => {
  const { app, get, sql } = await setup();
  const restore = sources();
  try {
    const read = await app.read();
    assert.deepEqual(Object.keys(read), ["official"]);
    assert.ok(!("error" in read.official), JSON.stringify(read.official));
    const pairs = (await get("/api/pairs?date=2026-11-25")).body.pairs;
    assert.deepEqual(pairs.map((p: any) => p.pair), ["USD/UYU", "EUR/UYU", "EUR/USD", "USD/ARS", "USD/BRL"]);
    const usd = pairs[0];
    assert.deepEqual(usd.official, { day: "2026-11-24", buy: 39.5, sell: 41.9 });
    assert.deepEqual(pairs[2].official, { day: "2026-11-24", buy: 1.16, sell: 1.16 }, "the bank's published EUR/USD wins");
    assert.equal((await get("/api/official?date=2026-11-22")).body.day, "2026-11-21", "a day with no reading reads the one before");
    assert.equal(restore.market.asked, 0, "the market is never read by the server");
    sql.close();
  } finally {
    restore();
  }
});

both("convert, and a pair's history, from the bank", async (setup) => {
  const { app, get } = await setup();
  const restore = sources();
  try {
    await app.read();
    const c = (await get("/api/convert?amount=100&from=USD&to=UYU&source=official&date=2026-11-25")).body;
    assert.deepEqual([c.result, c.source, c.side], [4190, "official", "sell"]);
    assert.equal((await get("/api/convert?amount=100&from=USD&to=UYU&source=official&side=buy&date=2026-11-25")).body.result, 3950);
    assert.equal((await get("/api/convert?amount=100&from=USD&to=UYU&date=2026-11-25")).body.result, 4190, "the bank's by default");
    assert.equal((await get("/api/convert?amount=1&from=USD&to=JPY&date=2026-11-25")).status, 404, "a currency the bank does not quote");
    const h = (await get("/api/pairs/USD-UYU/history?from=2026-11-01&to=2026-11-30")).body;
    assert.deepEqual(h.days.map((d: any) => d.day), ["2026-11-21", "2026-11-24"]);
    assert.equal(h.source, "official");
    assert.ok(!("credits" in h));
    assert.ok(h.days.every((d: any) => !("source" in d)));
    assert.equal((await get("/api/convert?from=USD&to=ZZZ")).status, 400);
  } finally {
    restore();
  }
});

both("the market is not answered here: /market, a market convert and a market history are gone (410), the pairs carry no market, and the index says where to read it", async (setup) => {
  const { app, get, admin } = await setup();
  const restore = sources();
  try {
    await app.read();
    assert.equal((await get("/api/market")).status, 410);
    assert.equal((await get("/api/market?date=2025-06-15")).status, 410);
    const convert = await get("/api/convert?amount=1&from=EUR&to=JPY&source=market");
    assert.equal(convert.status, 410);
    assert.match(convert.body.error, /client/);
    assert.equal((await get("/api/pairs/USD-UYU/history?source=market&from=2026-11-01&to=2026-11-30")).status, 410);

    const pairs = (await get("/api/pairs?date=2026-11-25")).body.pairs;
    assert.ok(pairs.length && pairs.every((p: any) => !("market" in p)), "no market in a pair");
    const panel = (await admin()).body;
    assert.ok(panel.pairs.length && panel.pairs.every((p: any) => !("market" in p)), "nor in the panel's");
    assert.deepEqual(Object.keys(panel.status.freshest), ["official"]);
    assert.deepEqual(Object.keys((await get("/api/status")).body.freshest), ["official"]);
    const reading = (await admin({ kind: "read" })).body;
    assert.deepEqual(Object.keys(reading).sort(), ["official", "ok"]);
    assert.equal(reading.ok, true);

    const index = (await get("/api")).body;
    assert.deepEqual(index.credits, { official: BCU_PAGE });
    assert.ok(!index.endpoints.some((e: string) => e.endsWith("/market")), index.endpoints.join(" "));
    assert.equal(index.market.today, "https://open.er-api.com/v6/latest/USD");
    assert.equal(index.market.past.from, "2024-03-02");
    assert.match(index.market.past.month, /\/data\/market\/YYYY-MM\.json$/);
    assert.equal(index.market.credit.label, "Rates By Exchange Rate API");
    assert.deepEqual(index.ipc, { file: ipcUrls()[0], floating: floatingIpcUrls()[0], from: "1937-07" }, "and where to read the IPC, which it keeps none of");
    assert.equal(index.ipc.file, `https://cdn.jsdelivr.net/npm/exchange-rates-uy@${VERSION}/data/ipc.json`);
    assert.equal(index.ipc.floating, "https://cdn.jsdelivr.net/npm/exchange-rates-uy@2/data/ipc.json");
    assert.equal(restore.market.asked, 0, "and never read by the server");
  } finally {
    restore();
  }
});

both("the clock reads each due slot once, and only on the days it is set for", async (setup) => {
  const { app, sql } = await setup();
  let bcuCalls = 0;
  let marketCalls = 0;
  const restore = fakeFetch(
    () => { bcuCalls += 1; return bcuAnswer([dato(2225, "2026-11-24", 39.5, 41.9)]); },
    () => { marketCalls += 1; return marketAnswer({ UYU: 40.5 }); },
  );
  try {
    // Wednesday 25 Nov 2026, 11:00 in Montevideo (14:00 UTC): the 10 o'clock slot is due.
    assert.deepEqual(await app.tick(new Date("2026-11-25T14:00:00Z")), ["official:10"]);
    assert.deepEqual(await app.tick(new Date("2026-11-25T14:30:00Z")), [], "taken already");
    assert.deepEqual(await app.tick(new Date("2026-11-25T17:05:00Z")), ["official:14"]);
    // Saturday: no slot, but Friday's figures are owed and not kept (the fake bank stops at the 24th), and the bank
    // doesn't say its last close: a catch-up read, once an hour.
    assert.deepEqual(await app.tick(new Date("2026-11-28T22:00:00Z")), ["official:catch-up"]);
    assert.deepEqual(await app.tick(new Date("2026-11-28T22:10:00Z")), [], "this quarter's taken");
    assert.deepEqual(await app.tick(new Date("2026-11-28T22:15:00Z")), [], "the bank doesn't say: not before the next hour");
    assert.deepEqual(await app.tick(new Date("2026-11-28T23:00:00Z")), ["official:catch-up"]);
    assert.equal(bcuCalls, 4);
    assert.equal(marketCalls, 0, "the market is not the server's to read");
    sql.close();
  } finally {
    restore();
  }
});

both("a slot that failed is read again each quarter hour until the bank's owed day is kept, and no more", async (setup) => {
  const { app, sql } = await setup();
  let bcuCalls = 0;
  let down = true;
  const restore = fakeFetch(
    () => {
      bcuCalls += 1;
      return down ? bcuAnswer([]) : bcuAnswer([dato(2225, "2026-12-02", 40.9, 40.9), dato(2225, "2026-12-03", 41.1, 41.1)]);
    },
    () => marketAnswer({ UYU: 40.5 }),
    () => null,
    () => "2026-12-03",
  );
  try {
    // Thursday 3 Dec 2026, 18:00 in Montevideo: the last slot, and the bank answers nothing.
    assert.deepEqual(await app.tick(new Date("2026-12-03T21:00:00Z")), ["official:18"]);
    // 18:15: the day is owed from the last slot on, and isn't kept: read again.
    assert.deepEqual(await app.tick(new Date("2026-12-03T21:15:00Z")), ["official:catch-up"]);
    down = false;
    // 19:30: the bank has published the 3rd: kept.
    assert.deepEqual(await app.tick(new Date("2026-12-03T22:30:00Z")), ["official:catch-up"]);
    const status = (await (await app.fetch(new Request("http://x/api/status"))).json()) as { freshest: { official: string } };
    assert.equal(status.freshest.official, "2026-12-03");
    // Kept: nothing more until Friday's 10 o'clock slot.
    assert.deepEqual(await app.tick(new Date("2026-12-03T22:45:00Z")), []);
    assert.deepEqual(await app.tick(new Date("2026-12-04T12:30:00Z")), [], "Friday 9:30: the 3rd is the owed day, and kept");
    assert.deepEqual(await app.tick(new Date("2026-12-04T13:05:00Z")), ["official:10"]);
    assert.equal(bcuCalls, 4);
    sql.close();
  } finally {
    restore();
  }
});

both("on a holiday the quarter hours ask the bank's last close and read nothing until it has a new day", async (setup) => {
  const { app, sql } = await setup();
  let bcuCalls = 0;
  let closeCalls = 0;
  let closed = "2026-12-24";
  const restore = fakeFetch(
    () => {
      bcuCalls += 1;
      const days = [dato(2225, "2026-12-23", 41.0, 41.0), dato(2225, "2026-12-24", 41.2, 41.2)];
      return bcuAnswer(closed > "2026-12-24" ? [...days, dato(2225, closed, 41.3, 41.3)] : days);
    },
    () => marketAnswer({ UYU: 40.5 }),
    () => null,
    () => { closeCalls += 1; return closed; },
  );
  try {
    // Friday 25 Dec 2026, Christmas: the 18 o'clock slot reads, and the bank's newest day is the 24th.
    assert.deepEqual(await app.tick(new Date("2026-12-25T21:00:00Z")), ["official:18"]);
    // The 25th is owed and never comes: each quarter hour asks the last close, which is the 24th, and reads nothing.
    assert.deepEqual(await app.tick(new Date("2026-12-25T21:15:00Z")), []);
    assert.deepEqual(await app.tick(new Date("2026-12-26T15:00:00Z")), [], "Saturday");
    assert.deepEqual(await app.tick(new Date("2026-12-28T12:00:00Z")), [], "Monday 9:00");
    assert.equal(bcuCalls, 1);
    assert.equal(closeCalls, 3);
    // Monday's close, published late: the next quarter hour reads it.
    closed = "2026-12-28";
    assert.deepEqual(await app.tick(new Date("2026-12-28T21:15:00Z")), ["official:18"], "Monday's 18 o'clock slot");
    assert.deepEqual(await app.tick(new Date("2026-12-28T21:30:00Z")), [], "kept by the slot: nothing owed");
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
  assert.equal((await admin({ kind: "currency", iso: "USD", symbol: "U$S" })).status, 200);

  assert.equal((await admin({ kind: "pair", fresh: true, base: "USD", quote: "USD" })).body.error, "same_currency");
  assert.equal((await admin({ kind: "pair", fresh: true, base: "USD", quote: "CLP" })).body.error, "unknown_currency");
  assert.equal((await admin({ kind: "pair", fresh: true, base: "UYU", quote: "USD" })).status, 409, "USD/UYU exists the other way");
  assert.equal((await admin({ kind: "pair", fresh: true, base: "USD", quote: "JPY" })).body.pair, "USD/JPY");

  assert.equal((await admin({ kind: "reverse", pair: "USD-JPY" })).body.pair, "JPY/USD");
  assert.equal((await admin({ kind: "pair", pair: "EUR/USD", active: false })).status, 200);
  assert.equal((await admin({ kind: "order", pairs: ["JPY/USD", "USD/UYU"] })).status, 200);

  const all = (await admin()).body;
  assert.deepEqual(all.currencies.find((c: any) => c.iso === "USD"),
    { iso: "USD", name: "United States dollar", symbol: "U$S", places: 2, official: true, active: true, ownSymbol: "U$S" }, "the office's own mark wins");
  assert.deepEqual(all.currencies.find((c: any) => c.iso === "UYU").symbol, "$");
  assert.deepEqual(all.pairs.slice(0, 2).map((p: any) => p.pair), ["JPY/USD", "USD/UYU"]);
  assert.equal(all.pairs.find((p: any) => p.pair === "EUR/USD").active, false);
  assert.ok(!all.catalog.some((c: any) => c.iso === "JPY"), "the catalogue leaves the kept ones out");
  assert.deepEqual(all.catalog.filter((c: any) => ["UI", "UP", "UR"].includes(c.iso)).map((c: any) => c.label),
    ["UI · Unidad Indexada · Uruguay", "UP · Unidad Previsional · Uruguay", "UR · Unidad Reajustable · Uruguay"],
    "the bank's units of account are offered, so a panel built on the catalogue can keep them");
  assert.ok(all.catalog.some((c: any) => c.iso === "GGP") && all.catalog.some((c: any) => c.iso === "CNH"), "the market's own codes too");
  assert.deepEqual(all.catalog.filter((c: any) => ["UYI", "UYW", "CLF", "XAU", "UVA"].includes(c.iso)), [],
    "not the funds (UYI and UYW are named like UI and UP), the metals or another country's units: nothing quotes them");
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

both("the public page reads the market in the browser, from ExchangeRate-API, never from its own API", async (setup) => {
  const { app } = await setup();
  const html = await (await app.fetch(new Request("http://x/"))).text();
  assert.match(html, /https:\/\/open\.er-api\.com\/v6\/latest\/USD/);
  assert.doesNotMatch(html, /\/api\/market/);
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
  assert.deepEqual(JSON.parse(http.body).currencies[0], { iso: "USD", name: "dólar estadounidense", symbol: "US$", places: 2, official: true, active: true });
  const restore = sources();
  try {
    const tick = await handler({ source: "aws.events", time: "2026-11-25T14:00:00Z" }) as any;
    assert.deepEqual(tick.read, ["official:10"]);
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
  test(`${name}: a public request writes nothing, whatever day it asks for; keeping the bank's readings is the ticks'`, async () => {
    const raw = await open();
    const { counted, writes } = counting(raw);
    const app = createExchangeRates({ sql: counted, maxAge: 0 });
    const restore = sources();
    try {
      await app.read();
      writes.length = 0;
      const paths: [string, number][] = [
        ["/api", 200], ["/api/currencies", 200], ["/api/pairs", 200], ["/api/pairs?date=2025-06-15", 200],
        ["/api/convert?amount=10&from=USD&to=UYU&date=2026-11-25", 200], ["/api/official?date=2026-11-25", 200],
        ["/api/official?date=2025-06-15", 404], ["/api/status", 200],
        ["/api/pairs/USD-UYU/history?from=2024-03-02&to=2026-11-25", 200], ["/api/pairs/USD-UYU/history", 200],
        ["/api/market", 410], ["/api/market?date=2025-06-15", 410], ["/api/convert?from=USD&to=UYU&source=market", 410],
        ["/api/pairs/USD-UYU/history?source=market", 410], ["/api/nope", 404],
        ["/api/official?date=bad", 400], ["/api/tick", 401], ["/api/admin", 401], ["/", 200],
      ];
      for (const [path, status] of paths) assert.equal((await app.fetch(new Request(`http://x${path}`))).status, status, path);
      assert.deepEqual(writes, [], "nothing a reader asks writes");
      const [market] = await raw.all<{ n: number }>(`select count(*) as n from rates_market`);
      assert.equal(Number(market!.n), 0, "nothing in the market's table, ever");

      // The tick is what keeps the bank's readings.
      const done = await app.tick(new Date("2026-11-25T14:00:00Z"));
      assert.deepEqual(done, ["official:10"]);
      assert.ok(writes.some((w) => /insert into rates_official /.test(w)), "the tick writes the bank's days");
      assert.ok(!writes.some((w) => /rates_market/.test(w)), "and nothing of the market");
      assert.equal(restore.market.asked, 0);
    } finally {
      restore();
      raw.close();
    }
  });
}

/** MIGRATIONS' length as 1.7.1 shipped it, and as it stays: the (iso, day) index is the ticks' (`indexWhenSmall`). */
const SHIPPED = 9;

/** A pair's history over a database the size of a real one: ten currencies a day at the bank. */
const FILL: Record<Sql["dialect"], string[]> = {
  sqlite: [
    `with recursive d(n) as (select 0 union all select n + 1 from d where n < 499),
       c(n) as (select 0 union all select n + 1 from c where n < 9)
     insert into rates_official (day, iso, buy, sell, usd, fetched_at)
     select date('2024-03-02', '+' || d.n || ' days'), case c.n when 0 then 'USD' when 1 then 'EUR' else 'X' || printf('%02d', c.n) end,
       39.0 + c.n, 41.0 + c.n, null, 0 from d, c`,
    `analyze`,
  ],
  postgres: [
    `insert into rates_official (day, iso, buy, sell, usd, fetched_at)
     select to_char(date '2024-03-02' + d, 'YYYY-MM-DD'), case c when 0 then 'USD' when 1 then 'EUR' else 'X' || lpad(c::text, 2, '0') end,
       39.0 + c, 41.0 + c, null, 0 from generate_series(0, 499) d, generate_series(0, 9) c`,
    `analyze rates_official`,
  ],
};

for (const [name, open] of BACKENDS) {
  test(`${name}: the (iso, day) index: built by the ticks once cheap, then a pair's history reads its two currencies, not every currency of every day`, async () => {
    const raw = await open();
    const t = withTables(raw, "rates_");
    assert.equal(MIGRATIONS.length, SHIPPED, "no migration: an upgrade from 1.7.1 writes nothing on its first request");
    assert.deepEqual(Object.keys(ISO_DAY_INDEXES), ["official"], "the bank's only");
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
    // The bank's USD/EUR reads both currencies' days.
    const read = () => history(explaining, "USD", "EUR", "2024-06-01", "2025-05-31");

    const before = await read();
    const [officialBefore] = plans.splice(0);
    assert.equal(before.length, 365);

    // Too big for what it may write: nothing built, the day written down, and not counted again that day.
    reads.length = 0;
    assert.equal(await indexWhenSmall(explaining, "official", "2025-07-14", 1_000), false);
    assert.equal(await metaGet(t, "official_index"), "2025-07-14");
    assert.equal(await indexWhenSmall(explaining, "official", "2025-07-14", 1_000), false);
    assert.equal(reads.filter((s) => /count\(\*\) as n/.test(s)).length, 1, "counted once for the day");
    assert.equal(await indexWhenSmall(explaining, "official", "2025-07-15", 1_000), false, "a newer day: counted again");
    assert.equal(reads.filter((s) => /count\(\*\) as n/.test(s)).length, 2);

    // A build that fails (a day's writes spent, say) is not tried again, nor counted, that day.
    await assert.rejects(indexWhenSmall({ ...explaining, batch: () => Promise.reject(new Error("limit")) }, "official", "2025-07-16"));
    reads.length = 0;
    assert.equal(await indexWhenSmall(explaining, "official", "2025-07-16"), false);
    assert.equal(reads.filter((s) => /count\(\*\) as n/.test(s)).length, 0);

    // Small enough (5,000 rows): built, and said so.
    assert.equal(await indexWhenSmall(t, "official", "2025-07-17"), true);
    assert.equal(await metaGet(t, "official_index"), "built");
    assert.equal(await indexWhenSmall(t, "official", "2025-07-18"), false, "once");
    const [schema] = await t.all<{ value: string }>(`select value from {meta} where key = 'schema'`);
    assert.equal(Number(schema!.value), SHIPPED);

    const after = await read();
    const whole = await currencySeries(explaining, "USD", "2025-05-01");
    const [officialAfter, wholeAfter] = plans.splice(0);
    assert.deepEqual(after, before, "the same answer");
    assert.equal(whole.length, 75, "2025-05-01 to the last day, 2025-07-14");
    assert.doesNotMatch(officialBefore!, /iso_day/);
    if (raw.dialect === "sqlite") {
      // Before: a range on the day alone, so every currency of each day is read and the iso filtered after.
      assert.match(officialBefore!, /USING INDEX sqlite_autoindex_rates_official_1 \(day>\? AND day<\?\)/);
      assert.match(officialAfter!, /USING INDEX rates_official_iso_day \(iso=\? AND day>\? AND day<\?\)/);
      assert.match(wholeAfter!, /USING INDEX rates_official_iso_day \(iso=\? AND day>\?\)/);
    } else {
      assert.match(officialAfter!, /rates_official_iso_day/);
      assert.match(wholeAfter!, /rates_official_iso_day/);
    }
    raw.close();
  });

  test(`${name}: an (iso, day) index already there (an earlier build's, or made by hand) is written down, not built again`, async () => {
    const raw = await open();
    const t = withTables(raw, "rates_");
    await migrate(t);
    for (const f of FILL[raw.dialect]) await raw.run(f);
    // As a build that had the index among its migrations left it: there, its count of migrations past this one's.
    await t.run(ISO_DAY_INDEXES.official);
    await t.run(`update {meta} set value = '11' where key = 'schema'`);
    await migrate(t);
    const { counted, writes } = countingWrites(t);
    assert.equal(await indexWhenSmall(counted, "official", "2025-07-14", 1_000), false, "nothing built");
    assert.deepEqual(writes.map((w) => w.replace(/\s+/g, " ")), [
      "insert into {meta} (key, value) values (?, ?) on conflict (key) do update set value = excluded.value",
    ], "only written down: no index built, nothing counted");
    assert.equal(await metaGet(t, "official_index"), "built");
    // A request answers as before, and the tick's own index step has nothing to do.
    const app = createExchangeRates({ sql: raw, maxAge: 0 });
    const days = (await (await app.fetch(new Request("http://x/api/pairs/USD-UYU/history?from=2025-05-01&to=2025-07-14"))).json() as any).days;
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

both("the Unidad Indexada, published every calendar day, and a currency read ahead of the rest leave the bank's day a working day", async (setup) => {
  const { app, get, admin } = await setup();
  const restore = fakeFetch(
    () => bcuAnswer([
      dato(2225, "2026-11-27", 40.1, 40.1), dato(9800, "2026-11-27", 6.4, 6.4),
      dato(9800, "2026-11-28", 6.401, 6.401), dato(9800, "2026-11-29", 6.402, 6.402),
      dato(1300, "2026-11-30", 0.04, 0.04, 0.001), // a currency loaded with its past up to a day the others weren't read on
    ]),
    () => assert.fail("the server never asks the market"),
  );
  try {
    assert.equal((await admin({ kind: "currency", fresh: true, iso: "UI" })).status, 200, "the bank's unit is a currency to keep");
    assert.equal((await admin({ kind: "currency", fresh: true, iso: "CLP" })).status, 200);
    await app.read();
    for (const date of ["2026-11-28", "2026-11-29", "2026-11-30", ""]) {
      const o = (await get(`/api/official${date ? `?date=${date}` : ""}`)).body;
      assert.equal(o.day, "2026-11-27", date);
      assert.deepEqual(o.perLocal.USD, { buy: 40.1, sell: 40.1 }, date);
      assert.deepEqual(o.perLocal.UI, { buy: 6.4, sell: 6.4 }, date);
    }
    const ui = await get("/api/convert?from=UI&to=UYU&source=official&date=2026-11-29");
    assert.equal(ui.status, 200);
    assert.equal(ui.body.day, "2026-11-27");
    assert.equal((await get("/api/convert?from=USD&to=UYU&source=official")).body.rate, 40.1);
    const h = await get("/api/pairs/UI-UYU/history?from=2026-11-27&to=2026-11-29");
    assert.equal(h.status, 200);
    assert.deepEqual(h.body.days.map((d: any) => d.day), ["2026-11-27", "2026-11-28", "2026-11-29"], "its own days, weekends too");
  } finally {
    restore();
  }
});
