import { BCU_QUOTE } from "../rates/bcu.ts";
import { marketCross, officialCross, type Spread } from "../rates/convert.ts";
import { plausibleTable, type MarketSource, type MarketTable } from "../rates/market.ts";
import type { BcuReading } from "../rates/bcu.ts";
import type { Sql } from "./sql.ts";

/**
 * Everything the server reads and writes, as plain functions over a `Sql`.
 *
 * Two kinds of thing are kept. What is **chosen**: the currencies and the pairs,
 * which a person adds and orders in the panel. And what the sources **said**: the
 * bank's reading of each kept currency, per day, and the market's whole table, per
 * day. A pair's rate is never stored; it is `officialCross` or `marketCross` on
 * the day's reading when somebody asks.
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

export interface MarketDay {
  day: string;
  perUsd: Record<string, number>;
  /** Whose table: ExchangeRate-API's on its day, or a past day from the package's archive (`pastMarketTable`). */
  source: MarketSource;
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
        `insert into {official} (day, iso, buy, sell, usd, fetched_at) values (?, ?, ?, ?, ?, ?)
         on conflict (day, iso) do update set buy = excluded.buy, sell = excluded.sell, usd = excluded.usd, fetched_at = excluded.fetched_at`,
        [r.day, iso, s.buy, s.sell, usd, r.fetchedAt],
      ]);
    }
  }
  for (let i = 0; i < rows.length; i += 100) await sql.batch(rows.slice(i, i + 100));
  return rows.length;
}

/**
 * Keeps a market table; answers how many rows it wrote. A past table is kept for good (nothing writes over it), so it
 * is kept only when it is plausible as a whole (`plausibleTable`), and nothing of it otherwise; and only for the
 * currencies in `only` when given (the ones whose past is kept, `pastCurrencies`): the archive answers the rest.
 */
export async function keepMarket(sql: Sql, table: MarketTable, only?: readonly string[]): Promise<number> {
  const source = table.source ?? "live";
  if (source === "past" && !plausibleTable(table.perUsd)) return 0;
  const kept = only && source === "past" ? new Set(only) : null;
  // A live table is the market's word on its day and replaces whatever was there; a past one only fills a gap.
  const write = source === "live"
    ? `insert into {market} (day, iso, per_usd, fetched_at, source) values (?, ?, ?, ?, ?)
       on conflict (day, iso) do update set per_usd = excluded.per_usd, fetched_at = excluded.fetched_at, source = excluded.source`
    : `insert into {market} (day, iso, per_usd, fetched_at, source) values (?, ?, ?, ?, ?) on conflict (day, iso) do nothing`;
  const rows = Object.entries(table.perUsd)
    .filter(([iso, v]) => /^[A-Z]{3}$/.test(iso) && Number.isFinite(Number(v)) && Number(v) > 0 && (!kept || kept.has(iso)))
    .map(([iso, v]) => [write, [table.day, iso, Number(v), table.fetchedAt, source]] as const);
  for (let i = 0; i < rows.length; i += 100) await sql.batch(rows.slice(i, i + 100));
  return rows.length;
}

/** The bank's last reading on or before `day`, or nothing. */
export async function officialOn(sql: Sql, day: string): Promise<OfficialDay | null> {
  const rows = await sql.all<{ day: string; iso: string; buy: number; sell: number; usd: number | null }>(
    `select day, iso, buy, sell, usd from {official} where day = (select max(day) from {official} where day <= ?)`,
    [day],
  );
  if (!rows.length) return null;
  const out: OfficialDay = { day: rows[0]!.day, perLocal: { [BCU_QUOTE]: { buy: 1, sell: 1 } }, published: {} };
  for (const r of rows) {
    out.perLocal[r.iso] = { buy: r.buy, sell: r.sell };
    if (r.usd) out.published[`${r.iso}/USD`] = { buy: r.usd, sell: r.usd };
  }
  return out;
}

/** The market's last table on or before `day`, or nothing. */
export async function marketOn(sql: Sql, day: string): Promise<MarketDay | null> {
  const rows = await sql.all<{ day: string; iso: string; per_usd: number; source: string }>(
    `select day, iso, per_usd, source from {market} where day = (select max(day) from {market} where day <= ?)`,
    [day],
  );
  if (!rows.length) return null;
  return {
    day: rows[0]!.day,
    perUsd: Object.fromEntries([["USD", 1], ...rows.map((r) => [r.iso, r.per_usd] as const)]),
    source: rows.some((r) => r.source === "live") ? "live" : "past",
  };
}

/** The newest live market day kept, or nothing. */
export async function newestLiveMarket(sql: Sql): Promise<string | null> {
  const [row] = await sql.all<{ day: string | null }>(`select max(day) as day from {market} where source = 'live'`);
  return row?.day ?? null;
}

/**
 * The days from `from` up to the day before `to` with no market table kept. Every table kept has the peso (a past one
 * is kept only plausible, `plausibleTable`; ExchangeRate-API's always has it), so its rows say which days are: one row
 * a day by the (iso, day) index once it is built (`ISO_DAY_INDEXES`), every row of those days by the day's key before.
 * Asked once per version (`fillPastMarket`).
 */
export async function unkeptMarketDays(sql: Sql, from: string, to: string): Promise<string[]> {
  const rows = await sql.all<{ day: string }>(`select day from {market} where iso = 'UYU' and day >= ? and day < ?`, [from, to]);
  const kept = new Set(rows.map((r) => r.day));
  const out: string[] = [];
  for (let d = from; d < to; d = new Date(Date.parse(`${d}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10)) {
    if (!kept.has(d)) out.push(d);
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
  /** The market's: `live` when every figure it was worked out from is ExchangeRate-API's, `past` otherwise. */
  source?: MarketSource;
}

/** One currency's day from the market: how many buy a dollar, and whether ExchangeRate-API said so (`live`). */
export interface MarketPoint {
  day: string;
  perUsd: number;
  live: boolean;
}

/** One currency's day from the bank: in pesos, buying and selling, and the dollars per unit it published (`usd`). */
export interface OfficialPoint {
  day: string;
  buy: number;
  sell: number;
  usd: number | null;
}

export type SeriesKind = "official" | "market";
export type Point<K extends SeriesKind> = K extends "market" ? MarketPoint : OfficialPoint;

const MARKET_COLUMNS = "day, iso, per_usd, source";
const OFFICIAL_COLUMNS = "day, iso, buy, sell, usd";

/** One row of either source as read, turned into that source's point. */
function point<K extends SeriesKind>(kind: K, r: Record<string, unknown>): Point<K> {
  return (kind === "market"
    ? { day: String(r.day), perUsd: Number(r.per_usd), live: r.source === "live" }
    : { day: String(r.day), buy: Number(r.buy), sell: Number(r.sell), usd: r.usd === null || r.usd === undefined ? null : Number(r.usd) }) as Point<K>;
}

/**
 * One currency's days from one source, oldest first, from `from` on (up to the day before `before`, when given). By the
 * (iso, day) index, that currency's rows and nothing else, so it is asked only once that index is built
 * (`ISO_DAY_INDEXES`): what the history kept in memory reads (`seriesCache`).
 */
export async function currencySeries<K extends SeriesKind>(sql: Sql, kind: K, iso: string, from: string, before?: string): Promise<Point<K>[]> {
  const rows = await sql.all<Record<string, unknown>>(
    `select ${kind === "market" ? MARKET_COLUMNS : OFFICIAL_COLUMNS} from {${kind}} where iso = ? and day >= ?${before === undefined ? "" : " and day < ?"} order by day`,
    before === undefined ? [iso, from] : [iso, from, before],
  );
  return rows.map((r) => point(kind, r));
}

/**
 * A few currencies' days from one source between two days, in one read, by currency. By the (iso, day) index when it
 * is built; before, by the (day, iso) key: every currency of each day in the range, as a pair's history always read.
 */
export async function seriesBetween<K extends SeriesKind>(
  sql: Sql,
  kind: K,
  isos: readonly string[],
  from: string,
  to: string,
): Promise<Map<string, Point<K>[]>> {
  const out = new Map<string, Point<K>[]>(isos.map((iso) => [iso, []]));
  if (!isos.length) return out;
  const rows = await sql.all<Record<string, unknown>>(
    `select ${kind === "market" ? MARKET_COLUMNS : OFFICIAL_COLUMNS} from {${kind}}
     where iso in (${isos.map(() => "?").join(", ")}) and day between ? and ? order by day`,
    [...isos, from, to],
  );
  for (const r of rows) out.get(String(r.iso))?.push(point(kind, r));
  return out;
}

/** The currencies a pair's history reads: the dollar is one dollar on the market and the peso one peso at the bank. */
export function seriesIsos(kind: SeriesKind, base: string, quote: string): string[] {
  const unit = kind === "market" ? "USD" : BCU_QUOTE;
  const isos = [...new Set([base, quote].filter((c) => c !== unit))];
  if (kind === "market" && !isos.length) isos.push(unit);
  return isos;
}

/**
 * A pair's rate on each day, out of its two currencies' days (`series`, oldest first). The dollar is one dollar on the
 * market and the peso one peso at the bank, so neither is read for them: a market pair with the dollar is the other
 * currency's days, a bank pair with the peso the other's. Oldest first.
 */
export async function pairHistory<K extends SeriesKind>(
  kind: K,
  base: string,
  quote: string,
  series: (iso: string) => Promise<readonly Point<K>[]>,
): Promise<HistoryDay[]> {
  const isos = seriesIsos(kind, base, quote);
  const loaded = await Promise.all(isos.map((iso) => series(iso)));
  if (kind === "market") {
    const byDay = new Map<string, { perUsd: Record<string, number>; live: boolean }>();
    loaded.forEach((points, i) => {
      for (const p of points as readonly MarketPoint[]) {
        const d = byDay.get(p.day) ?? { perUsd: { USD: 1 }, live: true };
        d.perUsd[isos[i]!] = p.perUsd;
        d.live &&= p.live;
        byDay.set(p.day, d);
      }
    });
    return [...byDay.keys()].sort().flatMap((day) => {
      const d = byDay.get(day)!;
      const rate = marketCross(d.perUsd, base, quote);
      return rate === null ? [] : [{ day, buy: rate, sell: rate, source: d.live ? "live" as const : "past" as const }];
    });
  }
  const byDay = new Map<string, OfficialDay>();
  loaded.forEach((points, i) => {
    const iso = isos[i]!;
    for (const p of points as readonly OfficialPoint[]) {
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

/** One pair's rate per day between two days, from one source, read from the database as it is asked (no memory): one read. */
export async function history(sql: Sql, kind: SeriesKind, base: string, quote: string, from: string, to: string): Promise<HistoryDay[]> {
  const read = await seriesBetween(sql, kind, seriesIsos(kind, base, quote), from, to);
  return pairHistory(kind, base, quote, async (iso) => read.get(iso) ?? []);
}

// MARK: The clock and the log

/** Takes a slot of a day for a job; false when it was already taken (another run, a restart). */
export async function claim(sql: Sql, day: string, slot: string): Promise<boolean> {
  const { changes } = await sql.run(`insert into {slot} (day, slot) values (?, ?) on conflict do nothing`, [day, slot]);
  return changes > 0;
}

export async function log(sql: Sql, job: string, ok: boolean, detail: unknown): Promise<void> {
  const now = Date.now();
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

/** The newest day each source has, for the status line. */
export async function freshest(sql: Sql): Promise<{ official: string | null; market: string | null }> {
  const [o] = await sql.all<{ day: string | null }>(`select max(day) as day from {official}`);
  const [m] = await sql.all<{ day: string | null }>(`select max(day) as day from {market}`);
  return { official: o?.day ?? null, market: m?.day ?? null };
}
