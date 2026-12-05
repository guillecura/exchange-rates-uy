import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRatesClient, RatesError } from "../src/client.ts";
import {
  IPC_FROM, adjustBy, floatingIpcUrls, forgetIpc, ipcBetween, ipcDue, ipcFactor, ipcFile, ipcOn, ipcUrls, plausibleIpc, uiAhead,
  type IpcFile,
} from "../src/index.ts";
import { shiftMonth } from "../src/rates/ipc.ts";
import { BANK_UI, goldenCases, slice, type GoldenCase, type GoldenFiles } from "./ipc-golden.ts";

const read = (path: string) => JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
const DATA = read("data/ipc.json") as IpcFile;

/** A file from `from` to `to` whose index grows by one each month (`base` is 100), its changes `change` or null. */
function made(to: string, from = "2022-01", change: number | null = 0.5): IpcFile {
  const months: IpcFile["months"] = {};
  for (let m = from, i = 0; m <= to; m = shiftMonth(m, 1), i += 1) months[m] = [91 + i, change, change, change];
  return { ...DATA, from, to, months };
}

test("plausibleIpc: the IPC, every month from `from` to `to` and none other, finite figures, the base month 100", () => {
  assert.ok(plausibleIpc(made("2026-11")));
  assert.ok(plausibleIpc(made("2026-11", "2022-01", null)), "changes may be null");
  const broken: [string, (f: any) => void][] = [
    ["another series", (f) => { f.series = "CPI"; }],
    ["a month that is not YYYY-MM", (f) => { f.to = "2026-11-01"; }],
    ["from after to", (f) => { f.from = "2027-01"; }],
    ["a month missing", (f) => { delete f.months["2024-05"]; }],
    ["a month past to", (f) => { f.months["2026-12"] = [130, 0, 0, 0]; }],
    ["an index of zero", (f) => { f.months["2024-05"][0] = 0; }],
    ["an index that is not a number", (f) => { f.months["2024-05"][0] = "101"; }],
    ["a change that is not finite", (f) => { f.months["2024-05"][2] = Number.POSITIVE_INFINITY; }],
    ["an entry too short", (f) => { f.months["2024-05"] = [101, 0.1]; }],
    ["the base month far from 100", (f) => { f.months["2022-10"][0] = 101; }],
    ["no base month", (f) => { f.base = "2021-10"; }],
    ["fields in another order", (f) => { f.fields = ["index", "yearToDate", "monthly", "twelveMonths"]; }],
  ];
  for (const [what, spoil] of broken) {
    const f = structuredClone(made("2026-11"));
    spoil(f);
    assert.equal(plausibleIpc(f), false, what);
  }
  assert.equal(plausibleIpc(null), false);
  assert.equal(plausibleIpc([]), false);
});

test("the helpers: a month, months, the factor and an amount carried, only the index's arithmetic", () => {
  const f = made("2026-11");
  assert.deepEqual(ipcOn(f, "2022-10"), { month: "2022-10", index: 100, monthly: 0.5, yearToDate: 0.5, twelveMonths: 0.5 });
  assert.equal(ipcOn(f).month, "2026-11");
  assert.equal(ipcOn(f, "2030-01").month, "2026-11", "a month not out yet answers the newest, saying which");
  assert.deepEqual(ipcBetween(f, "2026-09", "2031-01").map((m) => m.month), ["2026-09", "2026-10", "2026-11"]);
  assert.deepEqual(ipcBetween(f, "2026-11", "2026-09"), []);
  assert.equal(ipcFactor(f, "2022-10", "2022-12"), 102 / 100);
  assert.equal(ipcFactor(f, "2022-12", "2022-10"), 100 / 102, "from after to deflates");
  const a = adjustBy(f, 1234.56, "2022-10", "2023-10");
  assert.deepEqual(a, { amount: 1234.56, from: "2022-10", to: "2023-10", base: "2022-10", factor: 112 / 100, inflation: (112 / 100 - 1) * 100, result: 1234.56 * (112 / 100) });
  assert.equal(adjustBy(f, 1, "2022-10").to, "2026-11");

  for (const bad of ["2024-3", "2024-03-01", "2024-13", "", "2024/03"]) {
    assert.throws(() => ipcOn(f, bad), RangeError, bad);
    assert.throws(() => adjustBy(f, 1, "2024-01", bad), RangeError, bad);
  }
  const notFound = (e: unknown) => e instanceof RatesError && e.status === 404;
  assert.throws(() => ipcOn(f, "1937-06"), notFound);
  assert.throws(() => ipcFactor(f, "2026-12"), (e) => notFound(e) && /yet/.test((e as Error).message));
  assert.throws(() => adjustBy(DATA, 1, "1937-06"), notFound);
  assert.equal(ipcOn(DATA, IPC_FROM).month, "1937-07");
});

/** A fake `fetch` answering each IPC URL from `answers` (a file, a status, or a thrown error), and listing what was asked. */
function ipcFetch(answers: Record<string, IpcFile | number | "throw">) {
  const asked: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    const a = answers[url] ?? 404;
    if (a === "throw") throw new TypeError("network");
    return typeof a === "number" ? new Response("", { status: a }) : Response.json(a);
  }) as typeof fetch;
  return { asked, fetcher };
}

const [AT2, MAIN] = floatingIpcUrls() as [string, string];
const [PINNED, TAG] = ipcUrls() as [string, string];
const DUE = ipcDue();

test("ipcDue: from the 6th of a month, INE owes the month before; until then, the one before that", () => {
  assert.equal(ipcDue(new Date("2026-12-05T23:59:00Z")), "2026-10");
  assert.equal(ipcDue(new Date("2026-12-06T00:00:00Z")), "2026-11");
  assert.equal(ipcDue(new Date("2027-01-03T12:00:00Z")), "2026-11");
  assert.equal(ipcDue(new Date("2027-01-31T12:00:00Z")), "2026-12");
});

test("the reader: the newest release's file first (@2); main when @2 lags or fails; this version's copy last", async () => {
  try {
    forgetIpc();
    let f = ipcFetch({ [AT2]: made(DUE) });
    assert.equal((await ipcFile(f.fetcher) as IpcFile).to, DUE);
    assert.deepEqual(f.asked, [AT2], "@2 fresh: nothing else asked");

    forgetIpc();
    f = ipcFetch({ [AT2]: made(shiftMonth(DUE, -1)), [MAIN]: made(DUE) });
    assert.equal((await ipcFile(f.fetcher) as IpcFile).to, DUE, "@2 lags: main's");
    assert.deepEqual(f.asked, [AT2, MAIN]);

    forgetIpc();
    f = ipcFetch({ [AT2]: made(shiftMonth(DUE, -1)), [MAIN]: 503, [PINNED]: made(shiftMonth(DUE, -3)) });
    assert.equal((await ipcFile(f.fetcher) as IpcFile).to, shiftMonth(DUE, -1), "both lag or fail: the newest read, never the pinned");
    assert.deepEqual(f.asked, [AT2, MAIN]);

    forgetIpc();
    const spoilt = { ...made(DUE), series: "CPI" };
    f = ipcFetch({ [AT2]: spoilt as IpcFile, [MAIN]: "throw", [PINNED]: 500, [TAG]: made(shiftMonth(DUE, -2)) });
    assert.equal((await ipcFile(f.fetcher) as IpcFile).to, shiftMonth(DUE, -2), "@2 implausible, main failing: this version's");
    assert.deepEqual(f.asked, [AT2, MAIN, PINNED, TAG]);

    forgetIpc();
    assert.equal(await ipcFile(ipcFetch({}).fetcher), "absent", "every source says 404");
    forgetIpc();
    assert.equal(await ipcFile(ipcFetch({ [TAG]: 502 }).fetcher), "failed", "one of them failed");
  } finally {
    forgetIpc();
  }
});

test("the reader keeps the file: read again 6 h after, a failed read tried again after a minute and keeping what it had", async () => {
  const real = Date.now;
  let now = real();
  Date.now = () => now;
  try {
    forgetIpc();
    const first = ipcFetch({ [AT2]: made(DUE) });
    assert.equal((await ipcFile(first.fetcher) as IpcFile).to, DUE);
    const [a, b] = await Promise.all([ipcFile(first.fetcher), ipcFile(first.fetcher)]);
    assert.equal(a, b);
    assert.equal(first.asked.length, 1, "kept: not read again");

    now += 6 * 3_600_000 + 1;
    const down = ipcFetch({ [AT2]: 503, [MAIN]: 503, [PINNED]: 503, [TAG]: 503 });
    assert.equal((await ipcFile(down.fetcher) as IpcFile).to, DUE, "stale, read again, failed: the file it had");
    assert.equal(down.asked.length, 4);
    now += 30_000;
    await ipcFile(down.fetcher);
    assert.equal(down.asked.length, 4, "not tried again before a minute");
    now += 31_000;
    const next = ipcFetch({ [AT2]: made(shiftMonth(DUE, 1)) });
    assert.equal((await ipcFile(next.fetcher) as IpcFile).to, shiftMonth(DUE, 1), "then read again");

    forgetIpc();
    const none = ipcFetch({ [AT2]: 503 });
    assert.equal(await ipcFile(none.fetcher), "failed");
    now += 61_000;
    assert.equal((await ipcFile(ipcFetch({ [AT2]: made(DUE) }).fetcher) as IpcFile).to, DUE, "a failed read tried again after a minute");
  } finally {
    Date.now = real;
    forgetIpc();
  }
});

test("the clients read the IPC themselves, with a server too, every answer from one file", async () => {
  // @2 lags with other figures; main's is the one answered, whole.
  const lagging = made(shiftMonth(DUE, -1), "2022-01", 9);
  const fresh = made(DUE, "2022-01", 0.25);
  const { asked, fetcher } = ipcFetch({ [AT2]: lagging, [MAIN]: fresh });
  try {
    forgetIpc();
    for (const rates of [createRatesClient({ baseUrl: "http://rates.x/api", fetch: fetcher }), createRatesClient()]) {
      const ipc = await rates.ipc();
      assert.deepEqual(ipc, { asked: DUE, base: "2022-10", ...ipcOn(fresh) });
      assert.deepEqual(await rates.ipc("2099-01"), { asked: "2099-01", base: "2022-10", ...ipcOn(fresh) });
      const history = await rates.ipcHistory();
      assert.deepEqual(history.map((m) => m.month), ipcBetween(fresh, shiftMonth(DUE, -11), DUE).map((m) => m.month));
      assert.ok(history.every((m) => m.monthly === 0.25), "one file per answer");
      assert.deepEqual(await rates.ipcHistory({ from: "2022-01", to: "2022-03" }), ipcBetween(fresh, "2022-01", "2022-03"));
      assert.equal((await rates.ipcHistory({ to: "2022-03" }))[0]?.month, "2022-01", "never before the file's first month");
      assert.deepEqual(await rates.adjust({ amount: 100, from: "2022-10" }), adjustBy(fresh, 100, "2022-10"));
      await assert.rejects(rates.ipc("2024-1"), RangeError);
      await assert.rejects(rates.adjust({ amount: 1, from: "1930-01" }), (e) => e instanceof RatesError && e.status === 404);
    }
    assert.ok(asked.every((u) => !u.startsWith("http://rates.x/")), "never the server");
    assert.deepEqual(asked, [AT2, MAIN], "read once, kept");

    forgetIpc();
    const down = createRatesClient({ pairs: ["USD/UYU"] });
    const real = globalThis.fetch;
    globalThis.fetch = (async () => new Response("", { status: 503 })) as typeof fetch;
    try {
      await assert.rejects(down.ipc(), (e) => e instanceof RatesError && e.status === 502);
    } finally {
      globalThis.fetch = real;
    }
  } finally {
    forgetIpc();
  }
});

test("data/ipc.json: INE's series, plausible, 2022-10 is 100, INE's changes as published", () => {
  assert.ok(plausibleIpc(DATA));
  assert.equal(DATA.from, IPC_FROM);
  assert.equal(DATA.base, "2022-10");
  assert.equal(DATA.months["2022-10"]?.[0], 100);
  assert.equal(DATA.source.label, "Instituto Nacional de Estadística (INE)");
  assert.ok(!JSON.stringify(DATA).toLowerCase().includes("licen"), "no licence is stated");
  assert.deepEqual(DATA.months["2026-11"], [120.18978447, 0.3, 5.14, 5.04]);
  assert.equal(DATA.months["2022-12"]?.[3], 8.29, "INE's official 2022 inflation");
  assert.equal(Math.round(adjustBy(DATA, 1, "2021-12", "2022-12").inflation * 100) / 100, 8.3, "the index ratio's");
  for (const [month, [index, monthly, , twelve]] of Object.entries(DATA.months)) {
    const before = DATA.months[shiftMonth(month, -1)]?.[0];
    const yearAgo = DATA.months[shiftMonth(month, -12)]?.[0];
    if (monthly !== null && before) assert.ok(Math.abs((index / before - 1) * 100 - monthly) <= 0.01, `${month} monthly`);
    if (twelve !== null && yearAgo) assert.ok(Math.abs((index / yearAgo - 1) * 100 - twelve) <= 0.01, `${month} 12 months`);
  }
});

test("test/ipc-golden.json: what the helpers answer to its three frozen files, which Swift and Kotlin must answer alike", () => {
  const golden = read("test/ipc-golden.json") as { files: GoldenFiles; cases: GoldenCase[] };
  assert.equal(golden.files.early.from, "1937-07");
  assert.equal(golden.files.early.to, "1939-12");
  assert.equal(golden.files.recent.from, "2019-01");
  assert.ok(plausibleIpc(golden.files.recent));
  assert.deepEqual(golden.files.early, slice(golden.files.early, "1937-07", "1939-12"), "contiguous");
  assert.deepEqual([golden.files.leap.from, golden.files.leap.to], ["2024-01", "2024-02"]);
  assert.deepEqual(golden.cases, goldenCases(golden.files), "node scripts/ipc.ts --golden writes it again");
  for (const kind of ["ipcOn", "ipcBetween", "ipcFactor", "adjustBy", "uiAhead"]) {
    assert.ok(golden.cases.some((c) => c.fn === kind && c.answer !== undefined), kind);
    assert.ok(golden.cases.some((c) => c.fn === kind && c.error === "range"), `${kind}: range`);
    if (kind !== "uiAhead") assert.ok(golden.cases.some((c) => c.fn === kind && c.error === "404"), `${kind}: 404`);
  }
  assert.ok(golden.cases.some((c) => c.fn === "uiAhead" && Array.isArray(c.answer) && c.answer.length === 0), "uiAhead: none");
});

test("uiAhead: every UI the bank published from 2018-01-06 to 2026-12-04, from each month's 5th, and from the first 5th on", () => {
  const bank = new Map(BANK_UI.map((d) => [d.day, d.value]));
  let compared = 0;
  for (const fifth of BANK_UI.filter((d) => d.day.endsWith("-05"))) {
    const ahead = uiAhead(DATA, [fifth]);
    const period = ahead.slice(0, ahead.findIndex((d) => d.day.endsWith("-05")) + 1);
    assert.ok(period.length >= 28, fifth.day);
    for (const { day, value } of period) {
      if (!bank.has(day)) continue;
      assert.equal(value, bank.get(day), day);
      compared += 1;
    }
  }
  assert.equal(compared, 3254, "every day but the first 5th's");
  const chained = uiAhead(DATA, [BANK_UI[0]!]);
  assert.equal(chained.filter((d) => bank.has(d.day) && bank.get(d.day) === d.value).length, 3254, "each period from the last one's 5th, computed");
  assert.equal(chained.at(-1)?.day, `${shiftMonth(DATA.to, 2)}-05`, "until the file's last month is spent");
});

test("uiAhead: only the days after the bank's last, oldest first; none without a 5th or the month needed; malformed days refused", () => {
  const f = made("2026-11");
  const days = [{ day: "2026-11-05", value: 6.5 }, { day: "2026-11-20", value: 6.6 }, { day: "2026-11-10", value: 6.55 }];
  const ahead = uiAhead(f, days);
  assert.equal(ahead[0]?.day, "2026-11-21");
  assert.equal(ahead.at(-1)?.day, "2027-01-05");
  assert.equal(ahead.length, 46);
  assert.deepEqual(ahead.map((d) => d.day), [...ahead.map((d) => d.day)].sort(), "oldest first");
  assert.equal(ahead.find((d) => d.day === "2026-12-05")?.value, Math.round(6.5 * 1.005 * 1e4) / 1e4, "the next 5th: one month's change");
  assert.deepEqual(uiAhead(f, [...days].reverse()), ahead, "in any order");
  assert.deepEqual(uiAhead(f, [{ day: "2026-11-04", value: 6.5 }]), [], "no 5th");
  assert.deepEqual(uiAhead(f, []), []);
  assert.deepEqual(uiAhead(made("2026-09"), days), [], "the file lacks 2026-10, which the period after 2026-11-20 needs");
  assert.deepEqual(uiAhead(made("2026-11", "2022-01", null), days), [], "INE gave no monthly change");
  for (const day of ["2026-11-5", "2026-02-29", "2026-11-31", "2026-13-05", "2026/11/05", "", "2026-11-05T00:00:00Z"]) {
    assert.throws(() => uiAhead(f, [...days, { day, value: 6.5 }]), RangeError, day);
  }
  for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => uiAhead(f, [{ day: "2026-11-05", value }]), RangeError, String(value));
  }
  assert.equal(uiAhead(f, [{ day: "2024-02-05", value: 6 }]).find((d) => d.day === "2024-02-29")?.day, "2024-02-29", "a leap year's February");
});
