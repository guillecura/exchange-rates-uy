import { BCU_DAILY_UNITS, BCU_PAGE, BCU_QUOTE, bcuCode } from "../rates/bcu.ts";
import { officialCross } from "../rates/convert.ts";
import { MARKET_CREDIT, PAST_MARKET_FROM, archiveUrls } from "../rates/market.ts";
import { currencyName, currencyPlaces, currencySymbol, everyCurrency, isKnownCurrency as isIso } from "../rates/money.ts";

/** The bank's units of account as catalogue entries: their Spanish names, the English in parentheses elsewhere. */
const UNIT_NAMES: Record<string, [string, string]> = {
  UI: ["Unidad Indexada", "indexed unit"],
  UP: ["Unidad Previsional", "pension unit"],
  UR: ["Unidad Reajustable", "readjustable unit"],
};
const unitsOfAccount = (lang: string) =>
  [...BCU_DAILY_UNITS].map((iso) => {
    const [es, en] = UNIT_NAMES[iso] ?? [iso, iso];
    const name = lang.startsWith("es") ? es : `${es} (${en})`;
    const country = "Uruguay";
    return { iso, name, country, label: [iso, name, country].join(" · ") };
  });

/** An ISO currency, or one of the units the bank publishes (the Unidad Indexada: `UI`). */
const isKnownCurrency = (iso: string) => isIso(iso) || BCU_DAILY_UNITS.has(iso);
import { backfill, localTime, readOfficial, type Schedule } from "./read.ts";
import type { Sql } from "./sql.ts";
import {
  currencies, freshest, history, officialOn, orderPairs, pairs, reversePair, runs, saveCurrency, savePair,
  type HistoryDay, type Pair,
} from "./store.ts";

/**
 * The HTTP API: `Request` in, `Response` out, the same on Workers, Node and Deno.
 *
 * Public (`GET /api/...`, or wherever `base` puts it): anybody may read it, from
 * any origin. The bank's rates are public data, and the point of keeping them in one
 * place is that every app reads them from there. The market is not answered here
 * (2.0): ExchangeRate-API's terms let no product hand its figures on, so the clients
 * read it themselves; the index says where (`market`).
 *
 * Clock (`/api/tick`): for a platform whose scheduler calls a URL (Vercel Cron,
 * Supabase's pg_cron with pg_net, a GitHub Action, crontab and curl), behind the
 * cron secret or the admin token.
 *
 * Admin (`/api/admin`): what the panel does, behind `authorize`. Adding a currency
 * is its ISO code and nothing else (its name, mark and places are the platform's,
 * `exchange-rates-uy/money`); adding a pair is two kept currencies.
 */

export interface ApiOptions {
  /** Where the API answers: `/api` unless told otherwise. */
  base: string;
  schedule: Schedule;
  /** Whether a request may wake the clock at `{base}/tick` (a platform's cron calling in). */
  mayTick: (req: Request) => boolean | Promise<boolean>;
  /** Reads whatever is due now. */
  tick: () => Promise<string[]>;
  /** Whether a request may use the admin API. */
  authorize: (req: Request) => boolean | Promise<boolean>;
  /** How long a public answer may be cached, in seconds. */
  maxAge: number;
  /** Who may read the public API; open to everybody without it. */
  access?: Access;
  /** A pair's history; read from the database as asked without it (`seriesCache` keeps it in memory). */
  history?: (base: string, quote: string, from: string, to: string) => Promise<HistoryDay[]>;
  /** Told when the admin API wrote readings (a reading now, a backfill), so what is kept in memory is read again. */
  changed?: () => void;
}

/**
 * Who may read the API, when it is not for everybody.
 *
 * `origins`: the web origins (`https://app.example.com`) whose pages may call it from a browser; the server's own page
 * calls it from its own origin and is always let in. `keys`: what a server-side caller (an app's backend, a cron) sends
 * as `Authorization: Bearer <key>` or `X-Api-Key: <key>`, since a server has no origin.
 *
 * What a browser sends about where a call comes from (`Origin`, `Sec-Fetch-Site`) stops other web pages from using
 * the API, but a script can write those headers itself: the keys are what close it.
 */
export interface Access {
  origins?: readonly string[];
  keys?: readonly string[];
}

/** Compares two strings in time that does not depend on where they differ. */
export function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Whether a request may read the API under `access`, and the origin to answer CORS with. */
export function admitted(req: Request, access: Access | undefined): { ok: boolean; origin: string | null } {
  const origin = req.headers.get("origin");
  if (!access) return { ok: true, origin: "*" };
  const own = new URL(req.url).origin;
  const listed = !!origin && (origin === own || (access.origins ?? []).includes(origin));
  const sameSite = req.headers.get("sec-fetch-site") === "same-origin";
  const given = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "") || req.headers.get("x-api-key") || "";
  // Every key is compared, each in constant time (`same`), so how long the answer takes says nothing of which or where.
  let keyed = false;
  if (given) for (const k of access.keys ?? []) keyed = same(k, given) || keyed;
  return { ok: listed || (!origin && sameSite) || keyed, origin: listed ? origin : null };
}

const cors = (origin: string | null): Record<string, string> => origin ? {
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Api-Key",
  ...(origin === "*" ? {} : { Vary: "Origin" }),
} : {};
const CORS = cors("*");

export const jsonOut = (data: unknown, status = 200, cache = 0, origin: string | null = "*") =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      // Behind `access` an answer is per caller: no shared cache may hand it to another.
      "Cache-Control": cache ? `${origin === "*" ? "public" : "private"}, max-age=${cache}` : "no-store",
      ...cors(origin),
    },
  });

const json = (data: unknown, status = 200, cache = 0) => jsonOut(data, status, cache);
const fail = (error: string, status = 400) => json({ error }, status);

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (v: string | null): v is string => !!v && DAY.test(v) && !Number.isNaN(Date.parse(v));
const shift = (day: string, days: number) => new Date(Date.parse(`${day}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const pairName = (v: string) => v.toUpperCase().replace(/[-_]/, "/");

/** A currency as the API writes it: what it is called in `lang`, its mark, its places, whether the bank quotes it. */
export function describe(c: { iso: string; symbol?: string; active?: boolean }, lang: string) {
  return {
    iso: c.iso,
    name: currencyName(c.iso, lang),
    symbol: currencySymbol(c.iso, c.symbol ?? ""),
    places: currencyPlaces(c.iso),
    official: c.iso === BCU_QUOTE || bcuCode(c.iso) > 0,
    ...(c.active === undefined ? {} : { active: c.active }),
  };
}

/** Each pair with the bank's rate on `day` (the market's is the client's own read). */
export async function pairRates(sql: Sql, list: readonly Pair[], day: string) {
  const official = await officialOn(sql, day);
  return list.map((p) => {
    const o = official ? officialCross(official.perLocal, official.published, p.base, p.quote) : null;
    return {
      pair: p.pair, base: p.base, quote: p.quote, favourite: p.favourite,
      official: o && official ? { day: official.day, buy: o.buy, sell: o.sell } : null,
    };
  });
}

/** Where a client reads the market, since this server does not answer it: ExchangeRate-API's today, the archive's past. */
export const MARKET_ELSEWHERE = {
  note: "The market is read by the client: ExchangeRate-API's terms let no server hand its figures on.",
  today: "https://open.er-api.com/v6/latest/USD",
  credit: MARKET_CREDIT,
  past: { from: PAST_MARKET_FROM, month: archiveUrls("YYYY-MM")[0] },
} as const;
const MARKET_GONE = "the market is not answered here: read it with the client (see the index's `market`)";

export async function handleApi(req: Request, sql: Sql, opts: ApiOptions): Promise<Response | null> {
  const url = new URL(req.url);
  const full = url.pathname.replace(/\/+$/, "");
  if (full !== opts.base && !full.startsWith(`${opts.base}/`)) return null;
  const path = full.slice(opts.base.length);
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });

  const q = (k: string) => url.searchParams.get(k);
  const lang = q("lang") ?? "en";
  const today = localTime(new Date(), opts.schedule.timeZone).day;
  const day = q("date") ?? today;
  if (!isDay(day)) return fail("date is YYYY-MM-DD");

  if (path === "/admin") return admin(req, sql, opts, lang, today);
  if (path === "/tick") {
    if (!(await opts.mayTick(req))) return fail("unauthorized", 401);
    return json({ ok: true, read: await opts.tick() });
  }
  if (req.method !== "GET" && req.method !== "HEAD") return fail("method not allowed", 405);
  const gate = admitted(req, opts.access);
  if (!gate.ok) return jsonOut({ error: "this API is for its allowed sites and keys" }, 403, 0, null);
  const cache = opts.maxAge;
  const reply = (data: unknown, status = 200, maxAge = 0) => jsonOut(data, status, maxAge, gate.origin);
  const refuse = (error: string, status = 400) => reply({ error }, status);

  switch (path) {
    case "":
      return reply({
        endpoints: ["currencies", "pairs", "pairs/USD-UYU/history", "official", "convert", "status"].map((e) => `${opts.base}/${e}`),
        credits: { official: BCU_PAGE },
        market: MARKET_ELSEWHERE,
      }, 200, cache);

    case "/currencies":
      return reply({ currencies: (await currencies(sql)).map((c) => describe(c, lang)) }, 200, cache);

    case "/pairs":
      return reply({ date: day, pairs: await pairRates(sql, await pairs(sql), day) }, 200, cache);

    case "/official": {
      const o = await officialOn(sql, day);
      return o ? reply({ date: day, ...o, quote: BCU_QUOTE, source: BCU_PAGE }, 200, cache) : refuse("no official reading up to that day", 404);
    }

    case "/market":
      return refuse(MARKET_GONE, 410);

    case "/convert": {
      const amount = Number(q("amount") ?? "1");
      const from = (q("from") ?? "").toUpperCase();
      const to = (q("to") ?? "").toUpperCase();
      if (q("source") === "market") return refuse(MARKET_GONE, 410);
      const side = q("side") === "buy" ? "buy" : q("side") === "mid" ? "mid" : "sell";
      if (!Number.isFinite(amount)) return refuse("amount is a number");
      if (!isKnownCurrency(from) || !isKnownCurrency(to)) return refuse("from and to are ISO currency codes");
      const o = await officialOn(sql, day);
      const s = o ? officialCross(o.perLocal, o.published, from, to) : null;
      if (!s || !o) return refuse(`no official rate for ${from}/${to}`, 404);
      const rate = side === "mid" ? (s.buy + s.sell) / 2 : s[side];
      return reply({ amount, from, to, date: day, day: o.day, source: "official", side, rate, result: amount * rate }, 200, cache);
    }

    case "/status":
      return reply({ freshest: await freshest(sql), runs: await runs(sql, 20) });
  }

  const h = /^\/pairs\/([A-Za-z]{2,3})[-_/]([A-Za-z]{2,3})\/history$/.exec(path);
  if (h) {
    const base = h[1]!.toUpperCase();
    const quote = h[2]!.toUpperCase();
    if (q("source") === "market") return refuse(MARKET_GONE, 410);
    const to = q("to") ?? today;
    const from = q("from") ?? shift(to, -30);
    if (!isDay(from) || !isDay(to) || from > to) return refuse("from and to are YYYY-MM-DD, from first");
    if (Date.parse(to) - Date.parse(from) > 3700 * 86_400_000) return refuse("ten years at most at once");
    const days = await (opts.history ?? ((b, q, f, t) => history(sql, b, q, f, t)))(base, quote, from, to);
    return reply({ pair: `${base}/${quote}`, source: "official", from, to, days }, 200, cache);
  }
  return refuse("not found", 404);
}

// MARK: Admin

type Action =
  | { kind: "currency"; iso: string; symbol?: string; active?: boolean; fresh?: boolean }
  | { kind: "pair"; base?: string; quote?: string; pair?: string; active?: boolean; favourite?: boolean; fresh?: boolean }
  | { kind: "reverse"; pair: string }
  | { kind: "order"; pairs: string[] }
  | { kind: "read" }
  | { kind: "backfill"; from: string; to?: string };

async function admin(req: Request, sql: Sql, opts: ApiOptions, lang: string, today: string): Promise<Response> {
  if (!(await opts.authorize(req))) return fail("unauthorized", 401);

  if (req.method === "GET") {
    const kept = await currencies(sql, true);
    const keptIso = new Set(kept.map((c) => c.iso));
    const all = await pairs(sql, true);
    const rated = await pairRates(sql, all, today);
    return json({
      currencies: kept.map((c) => ({ ...describe(c, lang), active: c.active, ownSymbol: c.symbol })),
      pairs: rated.map((r, i) => ({ ...r, active: all[i]!.active })),
      // The bank's units of account too (Intl knows no UI, UP or UR): a panel that offers only the catalogue can add them.
      catalog: [...unitsOfAccount(lang), ...everyCurrency(lang)].filter((c) => !keptIso.has(c.iso)),
      status: { freshest: await freshest(sql), runs: await runs(sql, 12) },
    });
  }
  if (req.method !== "POST") return fail("method not allowed", 405);

  const body = (await req.json().catch(() => null)) as Action | null;
  if (!body || typeof body !== "object") return fail("the body is a JSON action");

  switch (body.kind) {
    case "currency": {
      const iso = String(body.iso ?? "").toUpperCase();
      if (!isKnownCurrency(iso)) return fail("bad_iso");
      const kept = (await currencies(sql, true)).some((c) => c.iso === iso);
      if (body.fresh && kept) return fail("currency_exists", 409);
      if (!body.fresh && !kept) return fail("unknown_currency", 404);
      const symbol = body.symbol === undefined ? undefined : String(body.symbol).trim().slice(0, 4);
      await saveCurrency(sql, { iso, symbol, active: body.fresh ? true : body.active });
      return json({ ok: true, iso });
    }

    case "pair": {
      const all = await pairs(sql, true);
      if (!body.fresh) {
        const name = pairName(String(body.pair ?? ""));
        const p = all.find((x) => x.pair === name);
        if (!p) return fail("unknown_pair", 404);
        await savePair(sql, { base: p.base, quote: p.quote, active: body.active, favourite: body.favourite });
        return json({ ok: true, pair: name });
      }
      const base = String(body.base ?? "").toUpperCase();
      const quote = String(body.quote ?? "").toUpperCase();
      if (!base || !quote) return fail("both_sides");
      if (base === quote) return fail("same_currency");
      const kept = new Set((await currencies(sql, true)).map((c) => c.iso));
      if (!kept.has(base) || !kept.has(quote)) return fail("unknown_currency");
      if (all.some((p) => (p.base === base && p.quote === quote) || (p.base === quote && p.quote === base))) return fail("pair_exists", 409);
      return json({ ok: true, pair: await savePair(sql, { base, quote, favourite: body.favourite }) });
    }

    case "reverse": {
      const name = pairName(String(body.pair ?? ""));
      const [base, quote] = name.split("/");
      if ((await pairs(sql, true)).some((p) => p.base === quote && p.quote === base)) return fail("pair_exists", 409);
      const turned = await reversePair(sql, name);
      return turned ? json({ ok: true, pair: turned }) : fail("unknown_pair", 404);
    }

    case "order": {
      if (!Array.isArray(body.pairs)) return fail("pairs is a list of pair names");
      await orderPairs(sql, body.pairs.map((p) => pairName(String(p))));
      return json({ ok: true });
    }

    case "read": {
      const official = await readOfficial(sql, today);
      opts.changed?.();
      return json({ ok: !("error" in official), official });
    }

    case "backfill": {
      const to = body.to ?? today;
      if (!isDay(body.from) || !isDay(to) || body.from > to) return fail("from and to are YYYY-MM-DD, from first");
      const done = await backfill(sql, body.from, to);
      opts.changed?.();
      return json({ ok: true, ...done });
    }

    default:
      return fail("unknown action");
  }
}
