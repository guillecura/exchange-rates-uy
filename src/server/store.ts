import { BCU_DAILY_UNITS, BCU_QUOTE } from "../rates/bcu.ts";
import { officialCross, type Spread } from "../rates/convert.ts";
import type { BcuReading } from "../rates/bcu.ts";
import type { Sql } from "./sql.ts";

/**
 * Everything the server reads and writes, as plain functions over a `Sql`.
 *
 * Two kinds of thing are kept. What is **chosen**: the currencies and the pairs,
 * which a person adds and orders in the panel. And what the bank **said**: its
 * reading of each kept currency, per day. A pair's rate is never stored; it is
 * `officialCross` on the day's reading when somebody asks. The market is not kept
 * (2.0): the clients read it, since ExchangeRate-API's terms let no server hand it on.
 */

export interface Currency {
  iso: string;
  /** The mark written for it where the standard's is ambiguous (`US$`), or empty. */
  symbol: string;
  active: boolean;
  sort: number;
}

export interface Pair {
  pair: string;
  base: string;
  quote: string;
  active: boolean;
  sort: number;
  favourite: boolean;
}

/** The bank's reading of one day: each currency in pesos and what it published against the dollar. */
export interface OfficialDay {
  day: string;
  perLocal: Record<string, Spread>;
  published: Record<string, Spread>;
}

export interface Run {
  at: number;
  job: string;
  ok: boolean;
  detail: unknown;
}

const bool = (v: unknown) => v === 1 || v === true;

// MARK: What is chosen

export async function currencies(sql: Sql, all = false): Promise<Currency[]> {
  const rows = await sql.all<{ iso: string; symbol: string; active: number; sort: number }>(
    `select iso, symbol, active, sort from {currency} ${all ? "" : "where active = 1"} order by sort, iso`,
  );
  return rows.map((r) => ({ ...r, sort: Number(r.sort), active: bool(r.active) }));
}

export async function pairs(sql: Sql, all = false): Promise<Pair[]> {
  const rows = await sql.all<{ pair: string; base: string; quote: string; active: number; sort: number; favourite: number }>(
    `select pair, base, quote, active, sort, favourite from {pair} ${all ? "" : "where active = 1"} order by sort, pair`,
  );
  return rows.map((r) => ({ ...r, sort: Number(r.sort), active: bool(r.active), favourite: bool(r.favourite) }));
}

export async function saveCurrency(sql: Sql, c: { iso: string; symbol?: string; active?: boolean }): Promise<void> {
  const [last] = await sql.all<{ sort: number | null }>(`select max(sort) as sort from {currency}`);
  await sql.run(
    `insert into {currency} (iso, symbol, active, sort) values (?, ?, ?, ?)
     on conflict (iso) do update set
       symbol = coalesce(?, {currency}.symbol),
       active = coalesce(?, {currency}.active)`,
    [c.iso, c.symbol ?? "", c.active === false ? 0 : 1, Number(last?.sort ?? -1) + 1, c.symbol ?? null, c.active === undefined ? null : Number(c.active)],
  );
}

export async function savePair(
  sql: Sql,
  p: { base: string; quote: string; active?: boolean; favourite?: boolean },
): Promise<string> {
  const name = `${p.base}/${p.quote}`;
  const [last] = await sql.all<{ sort: number | null }>(`select max(sort) as sort from {pair}`);
  await sql.run(
    `insert into {pair} (pair, base, quote, active, sort, favourite) values (?, ?, ?, ?, ?, ?)
     on conflict (pair) do update set
       active = coalesce(?, {pair}.active),
       favourite = coalesce(?, {pair}.favourite)`,
    [
      name, p.base, p.quote, p.active === false ? 0 : 1, Number(last?.sort ?? -1) + 1, p.favourite ? 1 : 0,
      p.active === undefined ? null : Number(p.active), p.favourite === undefined ? null : Number(p.favourite),
    ],
  );
  return name;
}

/**
 * A pair the other way round. Nothing about its history changes, because there is
 * no stored history of a pair: the same readings divided the other way.
 */
export async function reversePair(sql: Sql, name: string): Promise<string | null> {
  const [p] = await sql.all<{ base: string; quote: string }>(`select base, quote from {pair} where pair = ?`, [name]);
  if (!p) return null;
  const turned = `${p.quote}/${p.base}`;
  await sql.run(`update {pair} set pair = ?, base = ?, quote = ? where pair = ?`, [turned, p.quote, p.base, name]);
  return turned;
}

/** The pairs in the order given; any left out keep their place after them. */
export async function orderPairs(sql: Sql, names: readonly string[]): Promise<void> {
  const all = await pairs(sql, true);
  const rest = all.map((p) => p.pair).filter((p) => !names.includes(p));
  await sql.batch([...names, ...rest].map((pair, i) => [`update {pair} set sort = ? where pair = ?`, [i, pair]] as const));
}

/** The first currencies and pairs of a new database, and nothing once it has any. */
export async function seed(sql: Sql, seed: { currencies: readonly string[]; pairs: readonly string[] }): Promise<void> {
  const [any] = await sql.all<{ n: number }>(`select count(*) as n from {currency}`);
  if (any && Number(any.n) > 0) return;
  for (const iso of seed.currencies) await saveCurrency(sql, { iso });
  for (const name of seed.pairs) {
    const [base, quote] = name.split("/");
    if (base && quote) await savePair(sql, { base, quote, favourite: true });
  }
}

// MARK: What the sources said

export async function keepOfficial(sql: Sql, readings: readonly BcuReading[]): Promise<number> {
  const rows: [string, unknown[]][] = [];
  for (const r of readings) {
    for (const [iso, s] of Object.entries(r.perLocal)) {
      if (iso === BCU_QUOTE) continue;
      const usd = r.published[`${iso}/USD`]?.sell ?? null;
      rows.push([
        // A row the bank answers again unchanged is left as it is: a read again writes only what changed (D1 counts
        // the rows written).
        `insert into {official} (day, iso, buy, sell, usd, fetched_at) values (?, ?, ?, ?, ?, ?)
         on conflict (day, iso) do update set buy = excluded.buy, sell = excluded.sell, usd = excluded.usd, fetched_at = excluded.fetched_at
         where {official}.buy <> excluded.buy or {official}.sell <> excluded.sell
           or coalesce({official}.usd, -1) <> coalesce(excluded.usd, -1)`,
        [r.day, iso, s.buy, s.sell, usd, r.fetchedAt],
      ]);
    }
  }
  for (let i = 0; i < rows.length; i += 100) await sql.batch(rows.slice(i, i + 100));
  return rows.length;
}

/**
 * The bank's working day on or before `day`: the newest with the dollar; else, on a server that keeps no dollar, the
 * newest with any currency; else (units alone) the newest. Not simply the newest row: the bank publishes its units
 * (`BCU_DAILY_UNITS`) on weekends too, and a currency added with its past may reach a day the others haven't been read
 * on yet, and neither is a day to answer the rest with.
 */
const WORKING_DAY = `coalesce(
  (select max(day) from {official} where iso = 'USD' and day <= ?),
  (select max(day) from {official} where iso not in (${[...BCU_DAILY_UNITS].map((u) => `'${u}'`).join(", ")}) and day <= ?),
  (select max(day) from {official} where day <= ?))`;

/** The bank's last working day's reading on or before `day` (`WORKING_DAY`), or nothing. */
export async function officialOn(sql: Sql, day: string): Promise<OfficialDay | null> {
  const rows = await sql.all<{ day: string; iso: string; buy: number; sell: number; usd: number | null }>(
    `select day, iso, buy, sell, usd from {official} where day = ${WORKING_DAY}`,
    [day, day, day],
  );
  if (!rows.length) return null;
  const out: OfficialDay = { day: rows[0]!.day, perLocal: { [BCU_QUOTE]: { buy: 1, sell: 1 } }, published: {} };
  for (const r of rows) {
    out.perLocal[r.iso] = { buy: r.buy, sell: r.sell };
    if (r.usd) out.published[`${r.iso}/USD`] = { buy: r.usd, sell: r.usd };
  }
  return out;
}

/** A value kept in `{meta}`, or nothing. */
export async function metaGet(sql: Sql, key: string): Promise<string | null> {
  const [row] = await sql.all<{ value: string }>(`select value from {meta} where key = ?`, [key]);
  return row?.value ?? null;
}

export async function metaSet(sql: Sql, key: string, value: string): Promise<void> {
  await sql.run(...metaWrite(key, value));
}

/** The statement `metaSet` runs, for a batch that writes several values at once (all or none). */
export const metaWrite = (key: string, value: string): [string, unknown[]] =>
  [`insert into {meta} (key, value) values (?, ?) on conflict (key) do update set value = excluded.value`, [key, value]];

// MARK: A pair's history

/** One pair's rate on one day. */
export interface HistoryDay {
  day: string;
  buy: number;
  sell: number;
}

/** One currency's day from the bank: in pesos, buying and selling, and the dollars per unit it published (`usd`). */
export interface OfficialPoint {
  day: string;
  buy: number;
  sell: number;
  usd: number | null;
}

const OFFICIAL_COLUMNS = "day, iso, buy, sell, usd";

/** One row as read, turned into a point. */
function point(r: Record<string, unknown>): OfficialPoint {
  return { day: String(r.day), buy: Number(r.buy), sell: Number(r.sell), usd: r.usd === null || r.usd === undefined ? null : Number(r.usd) };
}

/**
 * One currency's days from the bank, oldest first, from `from` on (up to the day before `before`, when given). By the
 * (iso, day) index, that currency's rows and nothing else, so it is asked only once that index is built
 * (`ISO_DAY_INDEXES`): what the history kept in memory reads (`seriesCache`).
 */
export async function currencySeries(sql: Sql, iso: string, from: string, before?: string): Promise<OfficialPoint[]> {
  const rows = await sql.all<Record<string, unknown>>(
    `select ${OFFICIAL_COLUMNS} from {official} where iso = ? and day >= ?${before === undefined ? "" : " and day < ?"} order by day`,
    before === undefined ? [iso, from] : [iso, from, before],
  );
  return rows.map(point);
}

/**
 * A few currencies' days from the bank between two days, in one read, by currency. By the (iso, day) index when it is
 * built; before, by the (day, iso) key: every currency of each day in the range, as a pair's history always read.
 */
export async function seriesBetween(
  sql: Sql,
  isos: readonly string[],
  from: string,
  to: string,
): Promise<Map<string, OfficialPoint[]>> {
  const out = new Map<string, OfficialPoint[]>(isos.map((iso) => [iso, []]));
  if (!isos.length) return out;
  const rows = await sql.all<Record<string, unknown>>(
    `select ${OFFICIAL_COLUMNS} from {official}
     where iso in (${isos.map(() => "?").join(", ")}) and day between ? and ? order by day`,
    [...isos, from, to],
  );
  for (const r of rows) out.get(String(r.iso))?.push(point(r));
  return out;
}

/** The currencies a pair's history reads: the peso is one peso at the bank. */
export function seriesIsos(base: string, quote: string): string[] {
  return [...new Set([base, quote].filter((c) => c !== BCU_QUOTE))];
}

/**
 * A pair's rate on each day, out of its two currencies' days (`series`, oldest first). The peso is one peso at the
 * bank, so it is not read: a pair with the peso is the other currency's days. Oldest first.
 */
export async function pairHistory(
  base: string,
  quote: string,
  series: (iso: string) => Promise<readonly OfficialPoint[]>,
): Promise<HistoryDay[]> {
  const isos = seriesIsos(base, quote);
  const loaded = await Promise.all(isos.map((iso) => series(iso)));
  const byDay = new Map<string, OfficialDay>();
  loaded.forEach((points, i) => {
    const iso = isos[i]!;
    for (const p of points) {
      const d = byDay.get(p.day) ?? { day: p.day, perLocal: { [BCU_QUOTE]: { buy: 1, sell: 1 } }, published: {} };
      d.perLocal[iso] = { buy: p.buy, sell: p.sell };
      if (p.usd) d.published[`${iso}/USD`] = { buy: p.usd, sell: p.usd };
      byDay.set(p.day, d);
    }
  });
  return [...byDay.keys()].sort().flatMap((day) => {
    const d = byDay.get(day)!;
    const s = officialCross(d.perLocal, d.published, base, quote);
    return s ? [{ day, ...s }] : [];
  });
}

/** One pair's rate per day between two days, read from the database as it is asked (no memory): one read. */
export async function history(sql: Sql, base: string, quote: string, from: string, to: string): Promise<HistoryDay[]> {
  const read = await seriesBetween(sql, seriesIsos(base, quote), from, to);
  return pairHistory(base, quote, async (iso) => read.get(iso) ?? []);
}

// MARK: The clock and the log

/** Takes a slot of a day for a job; false when it was already taken (another run, a restart). */
export async function claim(sql: Sql, day: string, slot: string): Promise<boolean> {
  const { changes } = await sql.run(`insert into {slot} (day, slot) values (?, ?) on conflict do nothing`, [day, slot]);
  return changes > 0;
}

/** `now`: the clock's time in ms (the tick's own, so the slots kept are measured from the day it runs, not the machine's). */
export async function log(sql: Sql, job: string, ok: boolean, detail: unknown, now = Date.now()): Promise<void> {
  await sql.batch([
    [`insert into {log} (at, job, ok, detail) values (?, ?, ?, ?)`, [now, job, ok ? 1 : 0, JSON.stringify(detail ?? null)]],
    [`delete from {log} where at < ?`, [now - 90 * 86_400_000]],
    [`delete from {slot} where day < ?`, [new Date(now - 14 * 86_400_000).toISOString().slice(0, 10)]],
  ]);
}

export async function runs(sql: Sql, limit = 20): Promise<Run[]> {
  const rows = await sql.all<{ at: number; job: string; ok: number; detail: string | null }>(
    `select at, job, ok, detail from {log} order by at desc limit ?`,
    [limit],
  );
  return rows.map((r) => ({ at: Number(r.at), job: r.job, ok: bool(r.ok), detail: r.detail ? JSON.parse(r.detail) : null }));
}

/** The newest day the bank has, for the status line. */
export async function freshest(sql: Sql): Promise<{ official: string | null }> {
  const [o] = await sql.all<{ day: string | null }>(`select ${WORKING_DAY} as day`, ["9999-12-31", "9999-12-31", "9999-12-31"]);
  return { official: o?.day ?? null };
}
