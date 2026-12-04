/**
 * The client: what an app uses to read exchange rates, the same calls in two ways.
 *
 *   With a server (`baseUrl`): it asks an exchange-rates-uy server for the bank's rates, its history and the pairs
 *   (yours, or one whose key you were given), and reads the market itself (below).
 *   Without one: it reads the sources itself, the BCU and the market, with the same arithmetic the server uses
 *   (`direct.ts`), and in a browser the BCU refuses other pages (no CORS), so there the direct way works on a server
 *   (Node, Deno, Workers) only.
 *
 *   The market is read by the client either way: ExchangeRate-API's table of today (its terms let no server hand it
 *   on) and the package's archive (`data/market`, CC0) for a day gone by. Show its credit beside its figures.
 *
 *   So is the IPC, INE's inflation (`ipc`, `ipcHistory`, `adjust`): `data/ipc.json` as the package's newest release
 *   ships it, kept in memory.
 *
 *   import { createRatesClient } from "exchange-rates-uy/client";
 *   const rates = createRatesClient({ baseUrl: "https://your-server/api", key: Deno.env.get("RATES_API_KEY") });
 *   const alone = createRatesClient({ pairs: ["USD/UYU", "EUR/UYU"] });   // no server
 *   const bank = await rates.official();                 // the BCU's pesos per unit, buying and selling
 *   const usd = await rates.history("USD/UYU", { from: "2026-01-01" });
 *
 * Deno can take it straight from the repository: `https://raw.githubusercontent.com/guillecura/exchange-rates-uy/<tag>/src/client.ts`.
 */
import { createDirectClient, ipcReader, marketReader, type DirectOptions } from "./direct.ts";
import { marketCross } from "./rates/convert.ts";
import type { Adjustment, Ipc, IpcMonth } from "./rates/ipc.ts";
import { montevideoNow, stamp } from "./rates/time.ts";
import { RatesError } from "./rates/types.ts";

export type { Adjustment, Ipc, IpcMonth };

export interface Spread {
  buy: number;
  sell: number;
}

/** The bank's reading on or before a day: each currency in pesos, and what it published against the dollar. */
export interface Official {
  date: string;
  day: string;
  perLocal: Record<string, Spread>;
  published: Record<string, Spread>;
  quote: string;
  source: string;
}

/** The market's table on or before a day: how many of each currency buy one dollar, and its credit. */
export interface Market {
  date: string;
  day: string;
  perUsd: Record<string, number>;
  base: "USD";
  /** Whose table: ExchangeRate-API's, read on its day (`live`), or a day gone by from the package's archive (`past`). */
  source?: "live" | "past";
  /** Who to credit beside its figures (the `source`'s). */
  credit: { label: string; href: string };
}

export interface PairRate {
  pair: string;
  base: string;
  quote: string;
  favourite: boolean;
  official: { day: string; buy: number; sell: number } | null;
  market: { day: string; rate: number } | null;
}

export interface Currency {
  iso: string;
  name: string;
  symbol: string;
  places: number;
  official: boolean;
}

export interface Conversion {
  amount: number;
  from: string;
  to: string;
  date: string;
  day: string;
  source: "official" | "market";
  side?: "buy" | "sell" | "mid";
  rate: number;
  result: number;
}

export interface ServerOptions {
  /** The API's address, `…/api` included: `https://your-server/api`. */
  baseUrl: string;
  /** The server-side caller's key, when the server asks for one. Never put it in a browser. */
  key?: string;
  /** Another `fetch` (a test's, a platform's). */
  fetch?: typeof fetch;
  /** How long a call may take, in milliseconds (15 000). */
  timeout?: number;
}

/** What a call that failed says: the status, and the server's own words. */
export { RatesError };

export type RatesClientOptions = ServerOptions | DirectOptions;

/** The same calls whichever way it reads. */
export interface RatesClient {
  /** The bank's reading on `date` (the last on or before it; today by default). */
  official(date?: string): Promise<Official>;
  /** The market's table on `date`, back to 2 March 2024, read by the client itself (with a server too). */
  market(date?: string): Promise<Market>;
  /** The pairs, each with both rates, on `date` (the market's read by the client itself). */
  pairs(date?: string): Promise<PairRate[]>;
  /** The currencies, named in `lang`. */
  currencies(lang?: string): Promise<Currency[]>;
  /** One pair, day by day, from one source (the bank's by default). At most ten years per call. */
  history(pair: string, opts?: { from?: string; to?: string; source?: "official" | "market" }): Promise<HistoryDay[]>;
  /** An amount in another currency. */
  convert(opts: { amount: number; from: string; to: string; date?: string; source?: "official" | "market"; side?: "buy" | "sell" | "mid" }): Promise<Conversion>;
  /** The newest day of each source. */
  status(): Promise<{ freshest: { official: string | null; market: string | null } }>;
  /** The IPC (INE's inflation) of `month` (`YYYY-MM`; the newest by default, and the newest for a month not out yet), read by the client itself. */
  ipc(month?: string): Promise<Ipc>;
  /** The IPC month by month, from `from` to `to` (the newest by default), both included: the 12 months up to `to` unless told. */
  ipcHistory(opts?: { from?: string; to?: string }): Promise<IpcMonth[]>;
  /** An amount of `from`'s pesos in `to`'s (the newest month by default), carried by the IPC. */
  adjust(opts: { amount: number; from: string; to?: string }): Promise<Adjustment>;
}

export interface HistoryDay {
  day: string;
  buy: number;
  sell: number;
  /** For the market's history: whose table that day is (see `Market.source`). */
  source?: "live" | "past";
}

export const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** A client: on a server when given its `baseUrl`, else reading the sources itself. */
export function createRatesClient(o: RatesClientOptions = {}): RatesClient {
  return "baseUrl" in o && o.baseUrl ? serverClient(o) : createDirectClient(o as DirectOptions);
}

function serverClient(o: ServerOptions): RatesClient {
  const base = o.baseUrl.replace(/\/+$/, "");
  const call = async <T>(path: string, query: Record<string, string | number | undefined> = {}): Promise<T> => {
    const q = Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join("&");
    const res = await (o.fetch ?? fetch)(`${base}${path}${q ? `?${q}` : ""}`, {
      headers: { Accept: "application/json", ...(o.key ? { Authorization: `Bearer ${o.key}` } : {}) },
      signal: AbortSignal.timeout(o.timeout ?? 15_000),
    });
    const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
    if (!res.ok || !body) throw new RatesError(res.status, body?.error ?? `HTTP ${res.status}`);
    return body;
  };
  const day = (d: string | undefined) => {
    if (d !== undefined && !DAY.test(d)) throw new RangeError(`a day is YYYY-MM-DD: ${d}`);
    return d;
  };
  const pairPath = (pair: string) => pair.toUpperCase().replace("/", "-");
  // The market is the client's own read, never the server's (ExchangeRate-API's terms).
  const { market, marketHistory } = marketReader(o.fetch);

  return {
    official: (date) => call<Official>("/official", { date: day(date) }),
    market,
    // The IPC too: the package's file, never the server's.
    ...ipcReader(o.fetch),
    async pairs(date) {
      const [kept, m] = await Promise.all([
        call<{ date: string; pairs: Omit<PairRate, "market">[] }>("/pairs", { date: day(date) }).then((r) => r.pairs),
        market(date).catch(() => null),
      ]);
      return kept.map((p): PairRate => {
        const rate = m ? marketCross(m.perUsd, p.base, p.quote) : null;
        return { ...p, market: rate !== null && m ? { day: m.day, rate } : null };
      });
    },
    currencies: (lang) => call<{ currencies: Currency[] }>("/currencies", { lang }).then((r) => r.currencies),
    async history(pair, opts = {}) {
      if (opts.source === "market") {
        const [base, quote] = pair.toUpperCase().split(/[/-]/);
        if (!base || !quote) throw new RangeError(`a pair is BASE/QUOTE: ${pair}`);
        const to = day(opts.to) ?? stamp(montevideoNow());
        const from = day(opts.from) ?? new Date(Date.parse(`${to}T12:00:00Z`) - 30 * 86_400_000).toISOString().slice(0, 10);
        if (from > to) throw new RangeError("from comes before to");
        return marketHistory(base, quote, from, to);
      }
      return call<{ days: HistoryDay[] }>(`/pairs/${pairPath(pair)}/history`, { from: day(opts.from), to: day(opts.to) }).then((r) => r.days);
    },
    async convert(opts) {
      if ((opts.source ?? "market") === "market") {
        const m = await market(day(opts.date));
        const f = opts.from.toUpperCase();
        const t = opts.to.toUpperCase();
        const rate = marketCross(m.perUsd, f, t);
        if (rate === null) throw new RatesError(404, `no market rate for ${f}/${t}`);
        return { amount: opts.amount, from: f, to: t, date: m.date, day: m.day, source: "market", rate, result: opts.amount * rate };
      }
      return call<Conversion>("/convert", { amount: opts.amount, from: opts.from, to: opts.to, date: day(opts.date), source: "official", side: opts.side });
    },
    async status() {
      const [s, m] = await Promise.all([call<{ freshest: { official: string | null } }>("/status"), market().catch(() => null)]);
      return { freshest: { official: s.freshest.official, market: m?.day ?? null } };
    },
  };
}

/** Pesos (or any `local`) per unit of each currency, from the market's table: the local column over the currency's. */
export function perLocal(market: Pick<Market, "perUsd">, local = "UYU"): Record<string, number> {
  const l = market.perUsd[local];
  if (!(l && l > 0)) return {};
  return Object.fromEntries(Object.entries(market.perUsd).filter(([, v]) => v > 0).map(([iso, v]) => [iso, l / v]));
}
