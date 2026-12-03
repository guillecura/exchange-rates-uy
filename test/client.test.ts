import { test } from "node:test";
import assert from "node:assert/strict";
import { createRatesClient, perLocal, RatesError } from "../src/client.ts";
import { VERSION, archiveUrls, floatingArchiveUrls } from "../src/index.ts";
import { createExchangeRates } from "../src/server.ts";
import { openSqlite } from "../src/sqlite.ts";
import { bcuAnswer, dato, fakeFetch, marketAnswer, pastAnswer } from "./fixtures.ts";

/**
 * A client's own `fetch` for a server at `http://rates.x/api`: what goes to that server is answered by it, anything else
 * (ExchangeRate-API, the archive) by the global one (`fakeFetch`'s). Every URL asked is in `asked`.
 */
function serverFetch(server: { fetch(r: Request): Promise<Response> }) {
  const asked: string[] = [];
  const stub = ((req: RequestInfo | URL, init?: RequestInit) => {
    const url = String(req instanceof Request ? req.url : req);
    asked.push(url);
    return url.startsWith("http://rates.x/") ? server.fetch(new Request(req, init)) : globalThis.fetch(req, init);
  }) as typeof fetch;
  return { asked, stub, toServer: () => asked.filter((u) => u.startsWith("http://rates.x/")) };
}

test("the client reads a server as an app does: with its key, typed, the server's errors as RatesError", async () => {
  const sql = await openSqlite(":memory:");
  const server = createExchangeRates({ sql, access: { keys: ["app-key"] } });
  const restore = fakeFetch(() => bcuAnswer([dato(2225, "2026-11-24", 39.5, 41.9)]), () => marketAnswer({ UYU: 40.5, EUR: 0.86 }));
  try {
    await server.read();
    const { stub } = serverFetch(server);
    const rates = createRatesClient({ baseUrl: "http://rates.x/api/", key: "app-key", fetch: stub });
    assert.deepEqual((await rates.official("2026-11-25")).perLocal.USD, { buy: 39.5, sell: 41.9 });
    const market = await rates.market("2026-11-25");
    assert.equal(market.perUsd.EUR, 0.86);
    assert.equal(perLocal(market).USD, 40.5);
    assert.deepEqual((await rates.history("USD/UYU", { from: "2026-11-01", to: "2026-11-30" })).map((d) => d.day), ["2026-11-24"]);
    assert.equal((await rates.convert({ amount: 2, from: "USD", to: "UYU", source: "official", date: "2026-11-25" })).result, 83.8);
    assert.ok((await rates.pairs()).some((p) => p.pair === "USD/UYU"));

    const keyless = createRatesClient({ baseUrl: "http://rates.x/api", fetch: stub });
    await assert.rejects(keyless.official(), (e) => e instanceof RatesError && e.status === 403);
    assert.throws(() => rates.official("25/11/2026"), RangeError);
  } finally {
    restore();
    sql.close();
  }
});

test("with a server, the client reads the market itself, through its own fetch, and never asks the server for it", async () => {
  const sql = await openSqlite(":memory:");
  const server = createExchangeRates({ sql });
  const restore = fakeFetch(
    () => bcuAnswer([dato(2225, "2026-11-24", 39.5, 41.9), dato(1111, "2026-11-24", 44, 47, 1.16)]),
    () => marketAnswer({ UYU: 40.5, EUR: 0.86, JPY: 155 }),
    (day) => (day >= "2026-11-20" ? pastAnswer(day, { UYU: 40, EUR: 0.9 }) : null),
  );
  try {
    await server.read();
    const { asked, stub, toServer } = serverFetch(server);
    const rates = createRatesClient({ baseUrl: "http://rates.x/api", fetch: stub });

    // The pairs: the bank's from the server, the market's read beside it.
    const pairs = await rates.pairs();
    assert.deepEqual(toServer().map((u) => new URL(u).pathname), ["/api/pairs"]);
    assert.ok(asked.some((u) => u.includes("open.er-api.com")), "ExchangeRate-API read through the client's own fetch");
    const usd = pairs.find((p) => p.pair === "USD/UYU")!;
    assert.deepEqual(usd.official, { day: "2026-11-24", buy: 39.5, sell: 41.9 });
    assert.deepEqual(usd.market, { day: "2026-11-23", rate: 40.5 });

    // The market, its convert (the default source) and its history: nothing asked of the server.
    asked.length = 0;
    const today = await rates.market();
    assert.deepEqual([today.day, today.source, today.perUsd.JPY], ["2026-11-23", "live", 155]);
    assert.equal(today.credit.label, "Rates By Exchange Rate API");
    const past = await rates.market("2026-11-21");
    assert.deepEqual([past.day, past.source, past.credit.label], ["2026-11-21", "past", "exchange-rates-uy"]);
    const yen = await rates.convert({ amount: 1, from: "EUR", to: "JPY" });
    assert.deepEqual([yen.source, yen.rate], ["market", 155 / 0.86]);
    const days = await rates.history("USD/UYU", { source: "market", from: "2026-11-19", to: "2026-11-23" });
    assert.deepEqual(days.map((d) => [d.day, d.buy, d.source]), [
      ["2026-11-20", 40, "past"], ["2026-11-21", 40, "past"], ["2026-11-22", 40, "past"], ["2026-11-23", 40.5, "live"],
    ]);
    assert.deepEqual(toServer(), [], "the server is never asked for the market");
    assert.ok(asked.some((u) => /\/data\/market\/2026-11\.json$/.test(u)), "the archive read through the client's own fetch");

    // The bank's convert goes to the server, asking for the bank's.
    const bank = await rates.convert({ amount: 100, from: "USD", to: "UYU", source: "official", date: "2026-11-25" });
    assert.equal(bank.result, 4190);
    assert.equal(new URL(toServer().at(-1)!).searchParams.get("source"), "official");

    // The status: the bank's newest day from the server, the market's from the client's own read.
    asked.length = 0;
    const status = await rates.status();
    assert.deepEqual(status.freshest, { official: "2026-11-24", market: "2026-11-23" });
    assert.deepEqual(toServer().map((u) => new URL(u).pathname), ["/api/status"]);
  } finally {
    restore();
    sql.close();
  }
});

test("with a server, a client's own fetch covers the market's reads too: the global one is never used", async () => {
  const sql = await openSqlite(":memory:");
  const server = createExchangeRates({ sql });
  const restore = fakeFetch(() => bcuAnswer([dato(2225, "2026-11-24", 39.5, 41.9)]), () => marketAnswer({ UYU: 40.5 }));
  try {
    await server.read();
    // Whatever reaches the global fetch from here on is a failure.
    const global = globalThis.fetch;
    const leaked: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      leaked.push(String(input instanceof Request ? input.url : input));
      return new Response("", { status: 599 });
    }) as typeof fetch;
    const asked: string[] = [];
    const own = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      asked.push(url);
      if (url.startsWith("http://rates.x/")) return server.fetch(new Request(input, init));
      if (url.includes("open.er-api.com")) return Response.json(marketAnswer({ UYU: 41, EUR: 0.9 }));
      const month = /\/data\/market\/(\d{4}-\d{2})\.json$/.exec(url)?.[1];
      if (month === "2026-11") return Response.json({ base: "USD", month, days: { "2026-11-20": { USD: 1, UYU: 40.2, EUR: 0.9 } } });
      return new Response("not found", { status: 404 });
    }) as typeof fetch;
    try {
      const rates = createRatesClient({ baseUrl: "http://rates.x/api", fetch: own });
      assert.equal((await rates.market()).perUsd.UYU, 41);
      assert.equal((await rates.market("2026-11-20")).perUsd.UYU, 40.2);
      assert.equal((await rates.convert({ amount: 1, from: "USD", to: "EUR" })).rate, 0.9 / 1);
      assert.equal((await rates.pairs()).find((p) => p.pair === "USD/UYU")?.market?.rate, 41);
    } finally {
      globalThis.fetch = global;
    }
    assert.deepEqual(leaked, [], "nothing through the global fetch");
    assert.ok(asked.some((u) => u.includes("open.er-api.com")));
    assert.ok(asked.some((u) => u.includes("/data/market/2026-11.json")));
  } finally {
    restore();
    sql.close();
  }
});

test("without a server the client reads the sources itself, with the server's arithmetic", async () => {
  const restore = fakeFetch(
    () => bcuAnswer([dato(2225, "2026-11-24", 39.5, 41.9), dato(1111, "2026-11-24", 44, 47, 1.16)]),
    () => marketAnswer({ UYU: 40.5, EUR: 0.86, JPY: 155 }),
    (day) => (day >= "2026-11-20" ? pastAnswer(day, { UYU: 40, EUR: 0.9 }) : null),
  );
  try {
    const rates = createRatesClient({ pairs: ["USD/UYU", "EUR/USD"] });
    const bank = await rates.official("2026-11-25");
    assert.equal(bank.day, "2026-11-24");
    assert.deepEqual(bank.perLocal.USD, { buy: 39.5, sell: 41.9 });
    const pairs = await rates.pairs();
    assert.deepEqual(pairs.map((p) => p.pair), ["USD/UYU", "EUR/USD"]);
    assert.deepEqual(pairs[1]!.official && { buy: pairs[1]!.official.buy }, { buy: 1.16 }, "the bank's published EUR/USD wins");
    assert.equal(pairs[0]!.market?.rate, 40.5);
    assert.equal((await rates.convert({ amount: 1, from: "EUR", to: "JPY" })).rate, 155 / 0.86);
    assert.equal((await rates.convert({ amount: 100, from: "USD", to: "UYU", source: "official", date: "2026-11-25" })).result, 4190);
    assert.deepEqual((await rates.history("USD/UYU", { from: "2026-11-20", to: "2026-11-25" })).map((d) => d.day), ["2026-11-24"]);
    const market = await rates.history("USD/UYU", { source: "market", from: "2026-11-19", to: "2026-11-23" });
    assert.deepEqual(market.map((d) => [d.day, d.buy, d.source]), [
      ["2026-11-20", 40, "past"], ["2026-11-21", 40, "past"], ["2026-11-22", 40, "past"], ["2026-11-23", 40.5, "live"],
    ]);
    const past = await rates.market("2026-11-21");
    assert.equal(past.source, "past");
    assert.equal(past.credit.label, "exchange-rates-uy");
    await assert.rejects(rates.market("2020-01-01"), (e) => e instanceof RatesError && e.status === 404);
    assert.deepEqual(await rates.currencies("es-UY"), [
      { iso: "USD", name: "dólar estadounidense", symbol: "US$", places: 2, official: true },
      { iso: "UYU", name: "peso uruguayo", symbol: "$", places: 2, official: true },
      { iso: "EUR", name: "euro", symbol: "€", places: 2, official: true },
    ], "named, marked and placed by locale-atlas's tables, as the server and the Swift and Kotlin clients do");
  } finally {
    restore();
  }
});

test("without a server, a month this version's archive lacks is read from the newest release's", async () => {
  const restore = fakeFetch(
    () => bcuAnswer([dato(2225, "2026-11-24", 39.5, 41.9)]),
    () => marketAnswer({ UYU: 40.5 }),
    (day) => pastAnswer(day, { UYU: 40 + Number(day.slice(8)) / 100 }),
  );
  const faked = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/data/market/")) asked.push(url);
    // This version's copy has no October (it was built before it); the newest release's has.
    if (url.includes("/data/market/2026-10") && (url.includes(`@${VERSION}/`) || url.includes(`/v${VERSION}/`))) return new Response("", { status: 404 });
    return faked(input, init);
  }) as typeof fetch;
  try {
    const rates = createRatesClient({ pairs: ["USD/UYU"] });
    const past = await rates.market("2026-10-20");
    assert.deepEqual([past.day, past.source, past.perUsd.UYU], ["2026-10-20", "past", 40.2]);
    assert.deepEqual(asked, [...archiveUrls("2026-10"), floatingArchiveUrls("2026-10")[0]]);
    assert.equal((await rates.market("2026-11-20")).perUsd.UYU, 40.2);
    assert.deepEqual(asked.slice(3), [archiveUrls("2026-11")[0]], "a month this version has: its own copy");
  } finally {
    restore();
  }
});

test("without a server, a day this version's month lacks (a release cut mid-month) comes from the newest release's copy of it", async () => {
  const restore = fakeFetch(
    () => bcuAnswer([dato(2225, "2026-11-24", 39.5, 41.9)]),
    () => marketAnswer({ UYU: 40.5 }),
    (day) => pastAnswer(day, { UYU: 40 + Number(day.slice(8)) / 100 }),
  );
  const faked = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/data/market/")) asked.push(url);
    // This version's October was cut on the 9th; the newest release's has the whole month.
    if (url.includes("/data/market/2026-10") && (url.includes(`@${VERSION}/`) || url.includes(`/v${VERSION}/`))) {
      const days = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`2026-10-0${i + 1}`, { USD: 1, UYU: 40 + (i + 1) / 100 }]));
      return Response.json({ base: "USD", month: "2026-10", days });
    }
    return faked(input, init);
  }) as typeof fetch;
  try {
    const rates = createRatesClient({ pairs: ["USD/UYU"] });
    const late = await rates.market("2026-10-20");
    assert.deepEqual([late.day, late.source, late.perUsd.UYU], ["2026-10-20", "past", 40.2]);
    assert.equal((await rates.market("2026-10-05")).perUsd.UYU, 40.05);
    const days = await rates.history("USD/UYU", { source: "market", from: "2026-10-08", to: "2026-10-11" });
    assert.deepEqual(days.map((d) => d.day), ["2026-10-08", "2026-10-09", "2026-10-10", "2026-10-11"]);
    assert.deepEqual(asked, [archiveUrls("2026-10")[0], floatingArchiveUrls("2026-10")[0]], "each copy read once");
  } finally {
    restore();
  }
});
