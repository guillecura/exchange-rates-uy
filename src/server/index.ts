/**
 * The server: the readings kept in a database, the API, the public page and the
 * panel, as one `fetch(request)` and one `tick(now)`. Nothing here knows where it
 * runs, so it runs wherever a backend is:
 *
 *   const rates = createExchangeRates({ sql, adminToken: "…" });
 *   await rates.fetch(request);   // the API, the page, the panel
 *   await rates.tick(new Date()); // every few minutes, or from a cron: reads what is due
 *
 * Ready-made: `exchange-rates-uy/worker` (Cloudflare), `exchange-rates-uy/node`
 * (any server), `exchange-rates-uy/lambda` (AWS). Anything else that speaks
 * `Request`/`Response` (Vercel, Netlify, Deno, Bun, Supabase's Edge Functions)
 * holds `fetch` as it is; the README has each one.
 */
import { handleApi, same, type Access } from "./api.ts";
import { DEFAULT_SCHEDULE, backfill, readMarket, readOfficial, tick, localTime, type Schedule } from "./read.ts";
import { seriesCache } from "./series.ts";
import { migrate, withTables, type Sql } from "./sql.ts";
import { seed } from "./store.ts";
import { adminPage, pickLang, publicPage, type PageOptions } from "./ui.ts";

export type { Sql } from "./sql.ts";
export type { Access } from "./api.ts";
export type { Schedule } from "./read.ts";
export type { PageOptions } from "./ui.ts";
export { DEFAULT_SCHEDULE } from "./read.ts";
export { ISO_DAY_INDEXES, MIGRATIONS, migrate, withTables } from "./sql.ts";

export interface ExchangeRatesOptions {
  /** The database (`exchange-rates-uy/sqlite`, `/d1`, `/postgres`). */
  sql: Sql;
  /** The tables' prefix, so they sit beside an app's own: `rates_` by default (`rates_official`, `rates_pair`…). */
  tablePrefix?: string;
  /** Where the API answers: `/api` by default. */
  apiBase?: string;
  /**
   * The admin API's bearer token. Without it (and without `authorize`) the panel
   * and the admin API are off, which is the safe default for a public server.
   */
  adminToken?: string;
  /** Instead of a token: any check on the request (a session cookie, an access proxy's header). */
  authorize?: (req: Request) => boolean | Promise<boolean>;
  /**
   * The bearer a scheduler sends to `{apiBase}/tick` (Vercel Cron sends its
   * `CRON_SECRET` this way). The admin token works there too.
   */
  cronSecret?: string;
  /** When each source is read: which hours, which weekdays, in which time zone. */
  schedule?: Schedule;
  /**
   * How many of the market's past days each tick fills in, newest first, back to 2 March 2024 (`fillPastMarket`); 0
   * turns it off. 2 by default: the past is complete within a week. A day asked for before then is answered from the
   * archive, not kept: only the ticks write the past. A day they could not keep is asked for again (`fillPastMarket`):
   * up to as many again per tick while the archive could not be read, and after an upgrade if the archive lacked it.
   */
  pastMarketPerTick?: number;
  /**
   * The currencies whose market past is kept (each past day's rows): every pair's by default, retired ones too, and
   * always the dollar and the peso. A pair's market history reads only what is kept, so it reaches back for these;
   * any other currency's past day (`/market?date=`, `convert`, `pairs`) is answered from the archive, never kept.
   * Today's table and the last week's are kept whole (every currency), for the converter; an older whole table is
   * cut down to these, a day per tick, once the archive of the version running has that very day (`prunePastMarket`;
   * a day after the archive's end stays whole until an upgrade). A currency added here (or a pair added with a new one)
   * has its past filled in by the ticks.
   */
  pastCurrencies?: readonly string[];
  /** What a new, empty database starts with; the panel and the admin API change it after. */
  seed?: { currencies: readonly string[]; pairs: readonly string[] };
  /** The pages' title, tagline, footer and language. */
  page?: Partial<PageOptions>;
  /** The public page at `/` (default on); off leaves the API only. */
  publicPage?: boolean;
  /** How long a public API answer may be cached, in seconds (300). */
  maxAge?: number;
  /**
   * Who may read the public API: the web `origins` whose pages may call it from a browser, and the `keys` a server sends
   * (`Authorization: Bearer` or `X-Api-Key`). Open to everybody without it. The server's own page is always let in.
   */
  access?: Access;
  /**
   * Told of every API request once it is answered: which endpoint, how it went, how long it took and who asked
   * (`Origin`, `Referer`, `User-Agent`, as sent). For usage counts, logs, metrics. Never waited on by the answer.
   * Refused requests (any 4xx: a bad date, a wrong key, an unknown path) are told too, and anybody can send those: a
   * row written for each is a write anybody can cause.
   */
  observe?: (event: ApiEvent) => void | Promise<void>;
}

/** One API request, as `observe` is told of it. */
export interface ApiEvent {
  at: number;
  /** The endpoint, without values: `pairs`, `pairs/history`, `convert`, `official`, `market`, `currencies`, `status`, `admin`, `tick`. */
  route: string;
  method: string;
  status: number;
  ms: number;
  origin: string | null;
  referer: string | null;
  userAgent: string | null;
}

export const DEFAULT_SEED = {
  currencies: ["USD", "UYU", "EUR", "ARS", "BRL"],
  pairs: ["USD/UYU", "EUR/UYU", "EUR/USD", "USD/ARS", "USD/BRL"],
} as const;

const bearer = (req: Request) => (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");

export function createExchangeRates(o: ExchangeRatesOptions) {
  const sql = withTables(o.sql, o.tablePrefix ?? "rates_");
  const schedule = o.schedule ?? DEFAULT_SCHEDULE;
  const base = (o.apiBase ?? "/api").replace(/\/+$/, "");
  const page: PageOptions = { title: "Exchange rates", tagline: "The official rate and the market's.", ...o.page };
  let ready: Promise<void> | null = null;
  const prepare = () => (ready ??= migrate(sql).then(() => seed(sql, o.seed ?? DEFAULT_SEED)).catch((e) => {
    ready = null;
    throw e;
  }));
  const isAdmin = (req: Request) => !!o.adminToken && !!bearer(req) && same(bearer(req), o.adminToken);
  const authorize = o.authorize ?? isAdmin;
  const mayTick = async (req: Request) => (!!o.cronSecret && !!bearer(req) && same(bearer(req), o.cronSecret)) || isAdmin(req) || (!!o.authorize && (await o.authorize(req)));
  const adminOn = Boolean(o.adminToken || o.authorize);
  // A pair's history from memory, each currency read again when the database changed, or every few minutes.
  const series = seriesCache(sql);
  // Forgotten when a tick kept or cut something (most ticks do neither), or failed partway.
  const runTick = (now = new Date()) =>
    prepare().then(() => tick(sql, now, schedule, o.pastMarketPerTick ?? 2, o.pastCurrencies)).then(
      (done) => {
        if (done.length) series.clear();
        return done;
      },
      (e: unknown) => {
        series.clear();
        throw e;
      },
    );

  /** The endpoint a path is, without its values (`/api/pairs/USD-UYU/history` is `pairs/history`). */
  const route = (path: string) => {
    const rest = path.slice(base.length).replace(/^\/+|\/+$/g, "");
    return /^pairs\/[^/]+\/history$/.test(rest) ? "pairs/history" : rest.split("/")[0] || "index";
  };

  /**
   * `wait`, where the platform has one (a Worker's `ctx.waitUntil`), keeps `observe` running after the answer is sent.
   */
  async function fetch(req: Request, wait?: (p: Promise<unknown>) => void): Promise<Response> {
    const started = Date.now();
    await prepare();
    const url = new URL(req.url);
    const api = await handleApi(req, sql, {
      base, schedule, authorize, mayTick, tick: () => runTick(), maxAge: o.maxAge ?? 300, access: o.access,
      pastCurrencies: o.pastCurrencies, history: series.history, changed: series.clear,
    });
    if (api) {
      if (o.observe && req.method !== "OPTIONS") {
        const told = Promise.resolve()
          .then(() => o.observe!({
            at: started, route: route(url.pathname), method: req.method, status: api.status, ms: Date.now() - started,
            origin: req.headers.get("origin"), referer: req.headers.get("referer"), userAgent: req.headers.get("user-agent"),
          }))
          .catch((e) => console.error("exchange-rates-uy observe", e));
        wait?.(told);
      }
      return api;
    }
    const html = (body: string) => new Response(body, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    if (url.pathname === "/" && o.publicPage !== false) return html(publicPage(pickLang(req, page.lang), page, base));
    if (url.pathname === "/admin" && adminOn) return html(adminPage(pickLang(req, page.lang), page, base));
    return new Response("Not found", { status: 404 });
  }

  return {
    fetch,
    /** Reads whatever is due at `now`; answers the slots it read. */
    tick: runTick,
    /** Both sources, now, whatever the clock says. */
    async read() {
      await prepare();
      const today = localTime(new Date(), schedule.timeZone).day;
      try {
        return { official: await readOfficial(sql, today), market: await readMarket(sql) };
      } finally {
        series.clear();
      }
    },
    /** The bank's history between two days (see `backfill`). */
    async backfill(from: string, to: string, budget = Infinity) {
      await prepare();
      try {
        return await backfill(sql, from, to, budget);
      } finally {
        series.clear();
      }
    },
  };
}

export type ExchangeRates = ReturnType<typeof createExchangeRates>;
