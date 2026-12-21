/**
 * The client without a server: the same calls as `client.ts`, answered by reading the sources directly (the BCU and
 * ExchangeRate-API), with the same arithmetic the server uses (`officialCross`, `marketCross`). For an app that has no
 * exchange-rates-uy server of its own.
 *
 * The market is always read here, with a server or without one (`marketReader`): ExchangeRate-API's terms let no
 * server hand its figures on, so whoever shows them reads them. Its past days come from the package's own archive
 * (`pastMarketTable`, back to 2 March 2024), a month per request and kept in memory: this version's copy first, and the
 * newest copy for a day this version's lacks (`floating`: the repository's `main`, which gains yesterday every day, then
 * the newest release's). The IPC is read here too, either way (`ipcReader`): INE's
 * series as the package's newest release ships it (`data/ipc.json`), never asked of a server. What it cannot do: the BCU from a browser (it allows no other page to call it). The pairs and currencies
 * are the ones it is given, not a panel's.
 */
import { BCU_CURRENCIES, BCU_PAGE, BCU_QUOTE, bcuBetween, bcuCode, bcuOn, isWorkingReading, type BcuReading } from "./rates/bcu.ts";
import { marketCross, officialCross } from "./rates/convert.ts";
import { adjustBy, ipcBetween, ipcFile, ipcOn, shiftMonth, type IpcFile } from "./rates/ipc.ts";
import { PAST_MARKET_FROM, marketCredit, marketTable, pastMarketTable, type MarketTable } from "./rates/market.ts";
import { montevideoNow, stamp } from "./rates/time.ts";
import type { CurrencySpec } from "./rates/types.ts";
import { RatesError, type Conversion, type Currency, type HistoryDay, type Market, type Official, type PairRate, type RatesClient } from "./client.ts";

export interface DirectOptions {
  /** The pairs `pairs()` answers: `USD/UYU`, `EUR/UYU`, `ARS/UYU`, `BRL/UYU` unless told otherwise. */
  pairs?: readonly string[];
  /** More currencies to read from the BCU beside the pairs' (any it quotes; `BCU_CURRENCIES`). */
  currencies?: readonly string[];
}

const DEFAULT_PAIRS = ["USD/UYU", "EUR/UYU", "ARS/UYU", "BRL/UYU"] as const;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

const shift = (day: string, days: number) => stamp(new Date(Date.parse(`${day}T12:00:00Z`) + days * 86_400_000));
const today = () => stamp(montevideoNow());
const checked = (d: string | undefined) => {
  if (d !== undefined && !DAY.test(d)) throw new RangeError(`a day is YYYY-MM-DD: ${d}`);
  return d;
};
const sides = (pair: string) => {
  const [base, quote] = pair.toUpperCase().split(/[/-]/);
  if (!base || !quote) throw new RangeError(`a pair is BASE/QUOTE: ${pair}`);
  return [base, quote] as const;
};

export function createDirectClient(o: DirectOptions = {}): RatesClient {
  const pairs = (o.pairs ?? DEFAULT_PAIRS).map((p) => sides(p));
  const isos = [...new Set([...pairs.flat(), ...(o.currencies ?? [])].map((c) => c.toUpperCase()))];
  const quoted: CurrencySpec[] = isos.map((iso) => ({ iso, bcu: bcuCode(iso) })).filter((c) => c.bcu > 0);
  const specs = (list: readonly string[]) => list.map((iso) => ({ iso, bcu: bcuCode(iso) })).filter((c) => c.bcu > 0);

  /** The bank's last working day's reading on or before `day`, walking back a week at most (weekends, bank holidays: a day with the units alone is not one, `isWorkingReading`). */
  async function reading(day: string, wanted: CurrencySpec[] = quoted): Promise<BcuReading> {
    for (let back = 0; back < 7; back += 1) {
      const r = await bcuOn(shift(day, -back), wanted).catch(() => null);
      if (r && isWorkingReading(r, wanted)) return r;
    }
    throw new RatesError(502, "the BCU published nothing in the week before that day");
  }

  const official = async (date?: string): Promise<Official> => {
    const asked = checked(date) ?? today();
    const r = await reading(asked);
    return { date: asked, day: r.day, perLocal: { ...r.perLocal }, published: { ...r.published }, quote: BCU_QUOTE, source: BCU_PAGE };
  };

  const { market, marketHistory } = marketReader();

  return {
    official,
    market,
    ...ipcReader(),

    async pairs(date) {
      const [o, m] = await Promise.all([official(date).catch(() => null), market(date).catch(() => null)]);
      return pairs.map(([base, quote]): PairRate => {
        const s = o ? officialCross(o.perLocal, o.published, base, quote) : null;
        const rate = m ? marketCross(m.perUsd, base, quote) : null;
        return {
          pair: `${base}/${quote}`, base, quote, favourite: true,
          official: s && o ? { day: o.day, buy: s.buy, sell: s.sell } : null,
          market: rate !== null && m ? { day: m.day, rate } : null,
        };
      });
    },

    async currencies(lang = "en") {
      // locale-atlas's tables (about 18 kB gzipped) are loaded only here, so a bundle that never asks for the
      // currencies (or asks a server for them) does not carry them where the bundler splits code.
      const { currencyName, currencyPlaces, currencySymbol } = await import("./rates/money.ts");
      return isos.map((iso): Currency => ({
        iso, name: currencyName(iso, lang), symbol: currencySymbol(iso), places: currencyPlaces(iso),
        official: iso === BCU_QUOTE || iso in BCU_CURRENCIES,
      }));
    },

    async history(pair, opts = {}) {
      const [base, quote] = sides(pair);
      const to = checked(opts.to) ?? today();
      const from = checked(opts.from) ?? shift(to, -30);
      if (from > to) throw new RangeError("from comes before to");
      if ((opts.source ?? "official") === "market") return marketHistory(base, quote, from, to);
      const wanted = specs([base, quote]);
      const byDay = new Map<string, BcuReading>();
      // One currency and one year at a time: the bank refuses wider ranges.
      for (let a = from; a <= to; a = shift(a, 365)) {
        const b = shift(a, 364) < to ? shift(a, 364) : to;
        for (const c of wanted) {
          for (const r of await bcuBetween(a, b, [c])) {
            const had = byDay.get(r.day);
            byDay.set(r.day, had
              ? { ...had, perLocal: { ...had.perLocal, ...r.perLocal }, published: { ...had.published, ...r.published } }
              : r);
          }
        }
      }
      return [...byDay.values()].sort((x, y) => x.day.localeCompare(y.day)).flatMap((r): HistoryDay[] => {
        const s = officialCross(r.perLocal, r.published, base, quote);
        return s ? [{ day: r.day, buy: s.buy, sell: s.sell }] : [];
      });
    },

    async convert({ amount, from, to, date, source = "market", side = "sell" }) {
      const f = from.toUpperCase();
      const t = to.toUpperCase();
      if (source === "official") {
        const o = await official(date);
        const s = officialCross(o.perLocal, o.published, f, t);
        if (!s) throw new RatesError(404, `no official rate for ${f}/${t}`);
        const rate = side === "mid" ? (s.buy + s.sell) / 2 : s[side];
        return { amount, from: f, to: t, date: o.date, day: o.day, source, side, rate, result: amount * rate } satisfies Conversion;
      }
      const m = await market(date);
      const rate = marketCross(m.perUsd, f, t);
      if (rate === null) throw new RatesError(404, `no market rate for ${f}/${t}`);
      return { amount, from: f, to: t, date: m.date, day: m.day, source, rate, result: amount * rate } satisfies Conversion;
    },

    async status() {
      const [o, m] = await Promise.all([official().catch(() => null), market().catch(() => null)]);
      return { freshest: { official: o?.day ?? null, market: m?.day ?? null } };
    },
  };
}

/** The market as both clients read it: ExchangeRate-API's table of today, the archive's of a day gone by. */
export interface MarketReader {
  /** The market's table on `date` (the last on or before it; today by default), back to 2 March 2024. */
  market(date?: string): Promise<Market>;
  /** One pair's market rate per day, from the archive (and today's table), ten years at most. */
  marketHistory(base: string, quote: string, from: string, to: string): Promise<HistoryDay[]>;
}

/**
 * Reads the market itself: ExchangeRate-API's table at most once every ten minutes, a month of the archive per request.
 * `fetcher` is the client's own (`ServerOptions.fetch`), the global one otherwise.
 */
export function marketReader(fetcher: typeof fetch = (...a) => fetch(...a)): MarketReader {
  let live: { at: number; table: Promise<MarketTable | null> } | null = null;
  const liveTable = () => {
    if (!live || Date.now() - live.at > 600_000) live = { at: Date.now(), table: marketTable(fetcher).catch(() => null) };
    return live.table;
  };

  /** Today's table from ExchangeRate-API; a day before it, that day's from the archive (or the last before it). */
  async function table(date: string | undefined): Promise<MarketTable> {
    if (date && date < today()) {
      if (date < PAST_MARKET_FROM) throw new RatesError(404, `the market's past begins on ${PAST_MARKET_FROM}`);
      // ExchangeRate-API's own day wins; before it, the archive.
      const t = await liveTable();
      if (t && date >= t.day) return t;
      // This version's archive first; a day it lacks from the newest copy (main, then @2), each day only whole and plausible.
      const past = await pastMarketTable(date, fetcher, { floating: true }).catch(() => null);
      if (past) return past;
      throw new RatesError(404, `no market table for ${date}`);
    }
    const t = await liveTable();
    if (!t) throw new RatesError(502, "ExchangeRate-API answered no table");
    return t;
  }

  return {
    async market(date) {
      const asked = checked(date) ?? today();
      const t = await table(asked === today() ? undefined : asked);
      const source = t.source ?? "live";
      return { date: asked, day: t.day, perUsd: { ...t.perUsd }, base: "USD", source, credit: { ...marketCredit(source) } };
    },

    async marketHistory(base, quote, from, to) {
      // A month of the archive per request, kept; ten years at most, as the bank's history.
      if (Date.parse(to) - Date.parse(from) > 3_660 * 86_400_000) throw new RatesError(400, "ten years of the market at most at once");
      const out = new Map<string, HistoryDay>();
      for (let d = from < PAST_MARKET_FROM ? PAST_MARKET_FROM : from; d <= to; d = shift(d, 1)) {
        const t = await table(d === today() ? undefined : d).catch(() => null);
        const rate = t ? marketCross(t.perUsd, base, quote) : null;
        if (t && rate !== null && !out.has(t.day)) out.set(t.day, { day: t.day, buy: rate, sell: rate, source: t.source ?? "live" });
      }
      return [...out.values()].sort((x, y) => x.day.localeCompare(y.day));
    },
  };
}

/** The IPC as both clients read it: `data/ipc.json`, the newest release's, kept in memory (`ipcFile`). */
export type IpcReader = Pick<RatesClient, "ipc" | "ipcHistory" | "adjust">;

/** Reads the IPC itself, with a server too (a server keeps none): `fetcher` is the client's own, the global one otherwise. */
export function ipcReader(fetcher: typeof fetch = (...a) => fetch(...a)): IpcReader {
  /** The file every answer of one call comes from. */
  const file = async (): Promise<IpcFile> => {
    const read = await ipcFile(fetcher);
    if (typeof read !== "object") throw new RatesError(502, read === "absent" ? "no IPC file is published where it is read" : "the IPC file could not be read");
    return read;
  };
  return {
    async ipc(month) {
      const f = await file();
      return { asked: month ?? f.to, base: f.base, ...ipcOn(f, month) };
    },
    async ipcHistory(opts = {}) {
      const f = await file();
      const to = ipcOn(f, opts.to).month;
      const from = opts.from ?? (shiftMonth(to, -11) < f.from ? f.from : shiftMonth(to, -11));
      return ipcBetween(f, from, to);
    },
    async adjust({ amount, from, to }) {
      return adjustBy(await file(), amount, from, to);
    },
  };
}
