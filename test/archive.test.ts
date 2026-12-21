import { test } from "node:test";
import assert from "node:assert/strict";
import { VERSION, archiveUrls, floatingArchiveUrls, forgetArchive, pastMarketTable, plausibleTable } from "../src/index.ts";
import { archivedMarketDay } from "../src/rates/market.ts";

test("a past table is believed only whole: the peso in it, the dollar one, every figure an ISO code's finite number above zero", () => {
  assert.equal(plausibleTable({ USD: 1, UYU: 40.15, EUR: 0.86, IRR: 1951208.6 }), true);
  assert.equal(plausibleTable({ UYU: 40.15 }), true);
  assert.equal(plausibleTable({ USD: 1, EUR: 0.86 }), false, "no peso");
  assert.equal(plausibleTable({ UYU: 0 }), false);
  assert.equal(plausibleTable({ UYU: 40, EUR: -0.86 }), false);
  assert.equal(plausibleTable({ UYU: 40, EUR: Infinity }), false);
  assert.equal(plausibleTable({ UYU: 40, EUR: Number.NaN }), false);
  assert.equal(plausibleTable({ UYU: 40, EUR: "0.86" }), false);
  assert.equal(plausibleTable({ UYU: 40, EUR: null }), false);
  assert.equal(plausibleTable({ UYU: 40, eur: 0.86 }), false, "an ISO code");
  assert.equal(plausibleTable({ UYU: 40, USD: 2 }), false, "a dollar is one dollar");
  assert.equal(plausibleTable([40]), false);
  assert.equal(plausibleTable(null), false);
  assert.equal(plausibleTable(undefined), false);
});

/** A fake archive answering one month's file as raw text, so it can say what JSON.stringify cannot (1e999). */
function archive(text: string) {
  const asked: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return new Response(text, { headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return { asked, fetcher };
}

test("a past day whose table is not plausible counts as missing: the last plausible day before it answers", async () => {
  forgetArchive();
  const { fetcher } = archive(`{"base":"USD","month":"2025-06","days":{
    "2025-06-12":{"USD":1,"UYU":40.12,"EUR":0.9},
    "2025-06-13":{"USD":1,"UYU":40.13,"EUR":-0.9},
    "2025-06-14":{"USD":1,"UYU":40.14,"EUR":1e999},
    "2025-06-15":{"USD":1,"EUR":0.9},
    "2025-06-16":{"USD":1,"UYU":"40.16"}}}`);
  assert.equal((await pastMarketTable("2025-06-12", fetcher))?.day, "2025-06-12");
  for (const day of ["2025-06-13", "2025-06-14", "2025-06-15", "2025-06-16"]) {
    const t = await pastMarketTable(day, fetcher);
    assert.equal(t?.day, "2025-06-12", day);
    assert.equal(t?.perUsd.UYU, 40.12, day);
  }
  forgetArchive();
});

test("a month the archive does not have at this version is asked for once, not once per day walked back", async () => {
  forgetArchive();
  const asked: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  assert.equal(await pastMarketTable("2027-03-20", fetcher), null);
  assert.equal(await pastMarketTable("2027-03-21", fetcher), null);
  assert.equal(asked.length, 2, asked.join(" "));
  forgetArchive();
});

test("with `floating` (what the clients read), a month this version's archive lacks comes from the newest release, each day still only plausible", async () => {
  forgetArchive();
  const asked: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    if (url.includes(`@${VERSION}/`) || url.includes(`/v${VERSION}/`)) return new Response("not found", { status: 404 });
    return Response.json({ base: "USD", month: "2027-02", days: { "2027-02-09": { USD: 1, UYU: 40.9 }, "2027-02-10": { USD: 1, UYU: 41, EUR: -1 } } });
  }) as typeof fetch;
  const t = await pastMarketTable("2027-02-10", fetcher, { floating: true });
  assert.deepEqual([t?.day, t?.perUsd.UYU], ["2027-02-09", 40.9], "the 10th has a negative: the 9th answers");
  assert.deepEqual(asked, [...archiveUrls("2027-02"), floatingArchiveUrls("2027-02")[0]], "this version's two first, then the newest release's");
  assert.deepEqual(floatingArchiveUrls("2027-02"), [
    "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/main/data/market/2027-02.json",
    "https://cdn.jsdelivr.net/npm/exchange-rates-uy@2/data/market/2027-02.json",
  ], "the repository's main first (it gains yesterday every day), then the newest release's");

  // Without it, the same month is this version's only (remembered: it has none), and what the floating copy said is
  // never answered.
  asked.length = 0;
  assert.equal(await pastMarketTable("2027-02-10", fetcher), null);
  assert.equal(await archivedMarketDay("2027-02-09", fetcher), "absent");
  assert.equal(asked.length, 0, "nothing asked again, and never the floating copy");

  // A month this version has is never asked of the newest release.
  forgetArchive();
  asked.length = 0;
  const pinned = (async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return Response.json({ base: "USD", month: "2025-06", days: { "2025-06-15": { USD: 1, UYU: 40.15 } } });
  }) as typeof fetch;
  assert.equal((await pastMarketTable("2025-06-15", pinned, { floating: true }))?.perUsd.UYU, 40.15);
  assert.deepEqual(asked, [archiveUrls("2025-06")[0]]);
  forgetArchive();
});

test("with `floating`, the repository's main is read first: a day it has answers without asking @2, and @2 answers only when main gives no file", async () => {
  const MAIN = "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/main/";
  const NPM = "https://cdn.jsdelivr.net/npm/exchange-rates-uy@2/";
  /** This version's December and @2 (the last release) up to the 9th; main up to `main` (yesterday), down (null) or a 404. */
  const copies = (main: number | null) => {
    const asked: string[] = [];
    const month = (last: number) => Response.json({ base: "USD", month: "2026-12", days: Object.fromEntries(
      Array.from({ length: last }, (_, i) => [`2026-12-${String(i + 1).padStart(2, "0")}`, { USD: 1, UYU: 40 + (i + 1) / 100 }])) });
    const fetcher = (async (input: RequestInfo | URL) => {
      const url = String(input);
      asked.push(url);
      if (!url.startsWith(MAIN)) return month(9);
      return main === null ? new Response("", { status: 503 }) : main === 404 ? new Response("not found", { status: 404 }) : month(main);
    }) as typeof fetch;
    return { asked, fetcher };
  };

  forgetArchive();
  const up = copies(20);
  const t = await pastMarketTable("2026-12-20", up.fetcher, { floating: true });
  assert.deepEqual([t?.day, t?.perUsd.UYU], ["2026-12-20", 40.2], "yesterday, from main");
  assert.deepEqual(up.asked, [archiveUrls("2026-12")[0], floatingArchiveUrls("2026-12")[0]]);
  assert.ok(up.asked.every((u) => !u.startsWith(NPM)), "@2 never asked while main answers");

  // main down: @2 answers, with what the last release has (the 9th, the last within a week of the 12th).
  forgetArchive();
  const down = copies(null);
  assert.equal((await pastMarketTable("2026-12-12", down.fetcher, { floating: true }))?.day, "2026-12-09");
  assert.deepEqual(down.asked, [archiveUrls("2026-12")[0], ...floatingArchiveUrls("2026-12")], "main, then @2, each once");

  // main without the month (a 404): @2 all the same.
  forgetArchive();
  const none = copies(404);
  assert.equal((await pastMarketTable("2026-12-12", none.fetcher, { floating: true }))?.day, "2026-12-09");
  assert.deepEqual(none.asked.slice(1), floatingArchiveUrls("2026-12"));
  forgetArchive();
});

/** This version's copy of a month cut on the 9th, and the newest release's with the whole month (the 20th not plausible). */
function cutMonth() {
  const asked: string[] = [];
  const days = (last: number) => Object.fromEntries(Array.from({ length: last }, (_, i) => {
    const day = `2026-12-${String(i + 1).padStart(2, "0")}`;
    return [day, { USD: 1, UYU: 40 + (i + 1) / 100, EUR: day === "2026-12-20" ? -1 : 0.9 }];
  }));
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    const own = url.includes(`@${VERSION}/`) || url.includes(`/v${VERSION}/`);
    return Response.json({ base: "USD", month: "2026-12", days: days(own ? 9 : 31) });
  }) as typeof fetch;
  return { asked, fetcher };
}

test("with `floating`, a day this version's month lacks (a release cut mid-month) comes from the newest release's copy of it, only plausible", async () => {
  forgetArchive();
  const { asked, fetcher } = cutMonth();
  const late = await pastMarketTable("2026-12-20", fetcher, { floating: true });
  assert.deepEqual([late?.day, late?.perUsd.UYU], ["2026-12-19", 40.19], "the 20th is not plausible: the newest release's 19th");
  assert.deepEqual(asked, [archiveUrls("2026-12")[0], floatingArchiveUrls("2026-12")[0]]);
  assert.equal((await pastMarketTable("2026-12-31", fetcher, { floating: true }))?.day, "2026-12-31");
  assert.equal((await pastMarketTable("2026-12-05", fetcher, { floating: true }))?.perUsd.UYU, 40.05, "a day this version has: its own");
  assert.equal(asked.length, 2, "each copy read once");

  // Without `floating`: this version's copy only, whatever the newest release's says.
  assert.equal((await pastMarketTable("2026-12-12", fetcher))?.day, "2026-12-09");
  assert.equal(await pastMarketTable("2026-12-20", fetcher), null, "nothing within a week before it in this version's");
  assert.equal(await archivedMarketDay("2026-12-19", fetcher), "absent");
  assert.equal(asked.length, 2);
  forgetArchive();
});

/** Runs `fn` with `Date.now` answering `clock.now`. */
async function withClock(fn: (clock: { now: number }) => Promise<void>) {
  const real = Date.now;
  const clock = { now: real() };
  Date.now = () => clock.now;
  try {
    await fn(clock);
  } finally {
    Date.now = real;
  }
}

test("a month no copy gave is asked again a minute after the read settled, not after it began: hosts that hang are not asked once a day walked back", async () => {
  forgetArchive();
  await withClock(async (clock) => {
    const asked: string[] = [];
    // Every copy hangs until it gives up, about fifteen seconds each, then fails.
    const fetcher = (async (input: RequestInfo | URL) => {
      asked.push(String(input));
      clock.now += 15_050;
      return new Response("", { status: 503 });
    }) as typeof fetch;
    assert.equal(await pastMarketTable("2026-10-20", fetcher, { floating: true }), null);
    assert.deepEqual(asked, [...archiveUrls("2026-10"), ...floatingArchiveUrls("2026-10")], "a week walked back in October: each URL once");
    clock.now += 61_000;
    assert.equal(await pastMarketTable("2026-10-20", fetcher, { floating: true }), null);
    assert.equal(asked.length, 8, "a minute after: asked again");
  });
  forgetArchive();
});

test("a month read again that cannot be read keeps the days it had, and is asked again a minute later", async () => {
  forgetArchive();
  await withClock(async (clock) => {
    let down = false;
    const asked: string[] = [];
    const fetcher = (async (input: RequestInfo | URL) => {
      asked.push(String(input));
      return down ? new Response("", { status: 503 })
        : Response.json({ base: "USD", month: "2025-12", days: { "2025-12-09": { USD: 1, UYU: 40.09 }, "2025-12-11": { USD: 1, UYU: 40.11 } } });
    }) as typeof fetch;
    assert.equal((await pastMarketTable("2025-12-11", fetcher))?.perUsd.UYU, 40.11);
    assert.equal(asked.length, 1);
    // Seven hours on, offline: the 10th (not in the month) reads it again, which fails; the month's days still answer.
    clock.now += 7 * 3_600_000;
    down = true;
    assert.equal((await pastMarketTable("2025-12-10", fetcher))?.day, "2025-12-09");
    assert.equal(asked.length, 3, "both copies asked once");
    assert.equal((await pastMarketTable("2025-12-11", fetcher))?.perUsd.UYU, 40.11);
    assert.equal((await pastMarketTable("2025-12-10", fetcher))?.day, "2025-12-09");
    assert.equal(asked.length, 3, "not again within the minute");
    clock.now += 61_000;
    down = false;
    assert.equal((await pastMarketTable("2025-12-10", fetcher))?.day, "2025-12-09");
    assert.equal(asked.length, 4, "a minute later, read again");
  });
  forgetArchive();
});

test("the read of exactly one day: its table, `absent` when this version's archive has none it believes (for good), `failed` when it could not be read", async () => {
  const month = (status: number) => (async () => status === 200
    ? Response.json({ base: "USD", month: "2025-06", days: { "2025-06-15": { USD: 1, UYU: 40.15 }, "2025-06-16": { USD: 1, EUR: 0.9 } } })
    : new Response("", { status })) as typeof fetch;
  forgetArchive();
  const t = await archivedMarketDay("2025-06-15", month(200));
  assert.equal(typeof t === "object" && t.perUsd.UYU, 40.15);
  assert.equal(await archivedMarketDay("2025-06-14", month(200)), "absent", "not in the month: no walking back");
  assert.equal(await archivedMarketDay("2025-06-16", month(200)), "absent", "not plausible");
  assert.equal(await archivedMarketDay("2024-01-10", month(200)), "absent", "before the archive begins");
  forgetArchive();
  assert.equal(await archivedMarketDay("2025-06-15", month(404)), "absent", "every copy says it has no such month");
  forgetArchive();
  assert.equal(await archivedMarketDay("2025-06-15", month(503)), "failed");
  forgetArchive();
  const mixed = (async (input: RequestInfo | URL) =>
    String(input).startsWith("https://cdn.jsdelivr.net/") ? new Response("", { status: 404 }) : Promise.reject(new Error("offline"))) as typeof fetch;
  assert.equal(await archivedMarketDay("2025-06-15", mixed), "failed", "one copy could not be asked: not known to be absent");
  forgetArchive();
});
