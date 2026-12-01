import { PATIENCE } from "./bcu.ts";
import { marketCross } from "./convert.ts";
import { montevideoNow, stamp } from "./time.ts";
import type { PairSpec, Rate } from "./types.ts";
import { VERSION } from "../version.ts";

/**
 * The market rates, from ExchangeRate-API.
 *
 * It is what gets read when the question is whether to change money today, and it
 * is the reference the rest of the world is using while the official one holds all
 * day. One number, no spread.
 *
 * It is that one and not XE, which is where this started. XE publishes no free API
 * and the only way in was reading the sentence its converter prints, which is a
 * page and not a contract. This publishes an open endpoint with terms and asks for
 * a credit in return, which every screen that shows its figures gives it
 * (`MARKET_CREDIT`): it is not decoration, it is the licence.
 *
 * The endpoint answers with every currency against the dollar in a single request,
 * and there is no walk back like the BCU's: it always has a figure, it is never
 * shut on a holiday, and what it says about how fresh it is comes in the answer.
 */

const ERAPI_URL = "https://open.er-api.com/v6/latest/USD";

/** The credit the free tier asks for, beside any figure it gave. */
export const MARKET_CREDIT = {
  label: "Rates By Exchange Rate API",
  href: "https://www.exchangerate-api.com",
} as const;

interface ErApi {
  result?: string;
  time_last_update_unix?: number;
  rates?: Record<string, number>;
}

/** The market's table: how many of each currency buy one dollar, and whose day it is. */
export interface MarketTable {
  /**
   * The day stored is **theirs** and not ours: `time_last_update_unix` is when the
   * table was last built, and around here that lands the evening before. Writing
   * today's date on it would say the rate is from a day it is not.
   */
  day: string;
  perUsd: Readonly<Record<string, number>>;
  fetchedAt: number;
  /** Whose table it is: `live` is ExchangeRate-API's, read on its day; `past` is `pastMarketTable`'s, a day gone by. */
  source?: MarketSource;
}

export type MarketSource = "live" | "past";

export async function marketTable(): Promise<MarketTable | null> {
  const answer = await fetch(ERAPI_URL, { signal: AbortSignal.timeout(PATIENCE) });
  if (!answer.ok) return null;

  const body = (await answer.json()) as ErApi;
  if (body.result !== "success" || !body.rates) return null;

  const built = Number(body.time_last_update_unix) * 1000;
  const day = stamp(
    Number.isFinite(built) && built > 0
      ? new Date(
          new Date(built).toLocaleString("en-US", { timeZone: "America/Montevideo" }) + " UTC",
        )
      : montevideoNow(),
  );

  return { day, perUsd: { ...body.rates, USD: 1 }, fetchedAt: Date.now(), source: "live" };
}

/**
 * The market's past days, from the archive this package keeps.
 *
 * ExchangeRate-API's free table is only today's, so a day gone by comes from
 * `data/market/YYYY-MM.json`: every currency against the dollar, once a day since
 * 2 March 2024, public-domain reference rates (within about one percent of
 * ExchangeRate-API's) kept in the repository and published with the package every
 * month (`scripts/archive.ts`). It is read as **this version** shipped it: from npm
 * through jsDelivr (`exchange-rates-uy@<version>`), or from the repository's tag
 * (`v<version>`) when jsDelivr fails, a month a request, kept in memory. A server
 * never reads a newer copy: what it keeps for good is what its own version says. A
 * client without a server keeps nothing, so a day this version's archive does not
 * have (a month after it, or the rest of a month it was cut in) it reads from the
 * newest release instead (`floating`), each day still taken only whole and plausible.
 */
export const PAST_MARKET_FROM = "2024-03-02";

/** The credit a past day goes with: this package's archive. */
export const PAST_MARKET_CREDIT = {
  label: "exchange-rates-uy",
  href: "https://github.com/guillecura/exchange-rates-uy",
} as const;

/** The credit a table's figures go with. */
export const marketCredit = (source: MarketSource | undefined) => (source === "past" ? PAST_MARKET_CREDIT : MARKET_CREDIT);

/** One month of the archive: each day's table, how many of each currency buy one dollar. */
export interface MarketMonth {
  base: "USD";
  month: string;
  days: Record<string, Record<string, number>>;
}

/** Where a month of the archive is read from, in order: both at this version (`VERSION`), whose files never change. */
export const archiveUrls = (month: string) => [
  `https://cdn.jsdelivr.net/npm/exchange-rates-uy@${VERSION}/data/market/${month}.json`,
  `https://raw.githubusercontent.com/guillecura/exchange-rates-uy/v${VERSION}/data/market/${month}.json`,
];

/**
 * The newest release's copy (`@1` on npm, the repository's `main`), which grows every month. Only a client without a
 * server reads it (`pastMarketTable(day, fetch, { floating: true })`), and only for a day `archiveUrls` cannot give (its
 * month lacks the day, or there is no such month): it keeps nothing, so a newer day answers and is forgotten. A server
 * never does (`marketFor`, the ticks).
 */
export const floatingArchiveUrls = (month: string) => [
  `https://cdn.jsdelivr.net/npm/exchange-rates-uy@1/data/market/${month}.json`,
  `https://raw.githubusercontent.com/guillecura/exchange-rates-uy/main/data/market/${month}.json`,
];

/**
 * Whether a past day's table can be believed: the peso is in it, the dollar is one dollar, and every entry is an ISO
 * code with a finite number above zero. A past table is answered as it is and kept for good (`keepMarket` never writes
 * over a past day), so one that is not plausible is refused whole, not in part.
 */
export function plausibleTable(perUsd: unknown): perUsd is Record<string, number> {
  if (!perUsd || typeof perUsd !== "object" || Array.isArray(perUsd)) return false;
  const t = perUsd as Record<string, unknown>;
  return typeof t.UYU === "number" && (t.USD === undefined || t.USD === 1)
    && Object.entries(t).every(([iso, v]) => /^[A-Z]{3}$/.test(iso) && typeof v === "number" && Number.isFinite(v) && v > 0);
}

/**
 * A month as read: its file, or why there is none. `absent` is every source answering that it does not have it (404),
 * which at a pinned version is for good (its files never change); `failed` is any other trouble (a timeout, a 5xx, a
 * body that is not the month), worth asking again.
 */
type MonthRead = MarketMonth | "absent" | "failed";

/** A copy of a month as kept: what it said, and when it may be read again (`next`, set once the read has settled). */
interface KeptMonth {
  file: Promise<MonthRead>;
  next: number;
}

/**
 * The copies of months read, by month: this version's under the month, the newest release's apart (`YYYY-MM floating`),
 * so a server, which never reads that one, never answers from it.
 */
const months = new Map<string, KeptMonth>();
/** A month read again after this long when a day asked for is not in it. */
const STALE = 6 * 3_600_000;
/** A month that could not be read (not in this version, or the CDN failed) is not asked for again before this long. */
const RETRY = 60_000;

async function readMonth(urls: readonly string[], month: string, fetcher: typeof fetch): Promise<MonthRead> {
  let absent = true;
  for (const url of urls) {
    const answer = await fetcher(url, { signal: AbortSignal.timeout(PATIENCE) }).catch(() => null);
    if (!answer?.ok) {
      if (answer?.status !== 404) absent = false;
      continue;
    }
    const body = (await answer.json().catch(() => null)) as MarketMonth | null;
    if (body?.month === month && body.days && typeof body.days === "object") return body;
    absent = false;
  }
  return absent ? "absent" : "failed";
}

/**
 * One copy of `month` (`key`, read from `urls`), as kept: it is read again when the day asked for is not in it and it
 * was read STALE ago, or RETRY after a read that gave nothing. A read again that gives nothing keeps the month it had,
 * asked for again after RETRY. Both are timed from when the read settles, so a slow one (hosts that hang until
 * `PATIENCE`) is not asked again at once.
 */
async function monthOf(key: string, urls: readonly string[], month: string, day: string, fetcher: typeof fetch): Promise<MonthRead> {
  let kept = months.get(key);
  while (kept) {
    const file = await kept.file;
    const now = months.get(key);
    if (now !== kept) {
      // Read again by another request while this one waited: that read is the one to look at.
      kept = now;
      continue;
    }
    if ((typeof file === "object" && file.days[day] !== undefined) || Date.now() < kept.next) return file;
    return readAgain(key, urls, month, fetcher, typeof file === "object" ? file : null);
  }
  return readAgain(key, urls, month, fetcher, null);
}

function readAgain(key: string, urls: readonly string[], month: string, fetcher: typeof fetch, had: MarketMonth | null): Promise<MonthRead> {
  const entry: KeptMonth = { next: Number.POSITIVE_INFINITY, file: Promise.resolve("failed") };
  entry.file = readMonth(urls, month, fetcher).catch((): MonthRead => "failed").then((read) => {
    const answered = typeof read === "object";
    entry.next = Date.now() + (answered ? STALE : RETRY);
    return answered ? read : had ?? read;
  });
  months.set(key, entry);
  return entry.file;
}

/** `day`'s table in a month as read: the table when it is plausible, `absent` when the month has none it believes. */
function dayIn(file: MonthRead, day: string): MarketTable | "absent" | "failed" {
  if (typeof file !== "object") return file;
  const perUsd = file.days[day];
  if (!plausibleTable(perUsd)) return "absent";
  return { day, perUsd: { ...perUsd, USD: 1 }, fetchedAt: Date.now(), source: "past" };
}

/** Options for `pastMarketTable`. */
export interface PastMarketOptions {
  /**
   * Also read the newest release's copy (`floatingArchiveUrls`) for a day this version's archive cannot give (its month
   * lacks the day, or this version has no such month). For a client without a server (`createRatesClient` with no
   * `baseUrl`), which keeps nothing; never a server, which keeps what it answers for good.
   */
  floating?: boolean;
}

/**
 * The market's table of a past `day` (`YYYY-MM-DD`, from `PAST_MARKET_FROM`): that day's, or the last one before it
 * within a week (the archive lacks a few days), saying which (`day`); null when there is none.
 */
export async function pastMarketTable(day: string, fetcher: typeof fetch = fetch, options: PastMarketOptions = {}): Promise<MarketTable | null> {
  const t = await nearDay(day, fetcher, options.floating === true);
  return typeof t === "object" ? t : null;
}

async function nearDay(day: string, fetcher: typeof fetch, floating: boolean): Promise<MarketTable | "absent" | "failed"> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < PAST_MARKET_FROM) return "absent";
  let why: "absent" | "failed" = "absent";
  for (let back = 0; back < 7; back += 1) {
    const d = new Date(Date.parse(`${day}T12:00:00Z`) - back * 86_400_000).toISOString().slice(0, 10);
    if (d < PAST_MARKET_FROM) break;
    const t = await archivedDay(d, fetcher, floating);
    if (typeof t === "object") return t;
    if (t === "failed") why = "failed";
  }
  return why;
}

/**
 * Whether this version's archive has a plausible table for any day after `day`: in its month, or in a month after it,
 * looked at one at a time (each read once, as kept) until one has such a day, is not in this version (its end: `false`)
 * or comes after this month. `failed` when a month could not be read (asking again may tell). How the server's ticks
 * tell a gap in the archive, however long, from its end (`prunePastMarket`).
 */
export async function archivedMarketAfter(day: string, fetcher: typeof fetch = fetch): Promise<boolean | "failed"> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const last = new Date().toISOString().slice(0, 7);
  let month = day < PAST_MARKET_FROM ? PAST_MARKET_FROM.slice(0, 7) : day.slice(0, 7);
  while (month <= last) {
    const file = await monthOf(month, archiveUrls(month), month, month === day.slice(0, 7) ? day : `${month}-01`, fetcher);
    if (typeof file !== "object") return file === "failed" ? "failed" : false;
    if (Object.entries(file.days).some(([d, t]) => d > day && plausibleTable(t))) return true;
    const [y, m] = month.split("-").map(Number) as [number, number];
    month = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  }
  return false;
}

/**
 * Exactly `day`'s table in this version's archive, for the server's ticks, which keep it: the table; `absent` when this
 * version's archive has no plausible table for that day (asking again under this version cannot change that); `failed`
 * when the archive could not be read (asking again may).
 */
export async function archivedMarketDay(day: string, fetcher: typeof fetch = fetch): Promise<MarketTable | "absent" | "failed"> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < PAST_MARKET_FROM) return "absent";
  return archivedDay(day, fetcher, false);
}

/**
 * `day`'s table: from this version's copy of its month; with `floating` (a client without a server), when that copy
 * lacks the day or has no plausible table for it, or there is no such copy, from the newest release's, which is read
 * and kept on its own. Each day only whole and plausible.
 */
async function archivedDay(day: string, fetcher: typeof fetch, floating: boolean): Promise<MarketTable | "absent" | "failed"> {
  const month = day.slice(0, 7);
  const own = dayIn(await monthOf(month, archiveUrls(month), month, day, fetcher), day);
  if (!floating || typeof own === "object") return own;
  const newest = dayIn(await monthOf(`${month} floating`, floatingArchiveUrls(month), month, day, fetcher), day);
  return typeof newest === "object" ? newest : own;
}

/** Forgets the months read (a test's). */
export const forgetArchive = () => months.clear();

/**
 * The table turned into the pairs asked for, among the currencies allowed.
 *
 * Theirs is one column: how many of each currency buy a dollar. So a pair is one
 * of three sums against it: the dollar as the base is the column straight, the
 * dollar as the quote is the column upside down, and a pair with no dollar in it
 * at all is one divided by the other.
 *
 * By ISO code, which is how their table is keyed: CNY and not a house's own RMB.
 */
export function marketPairs(
  table: MarketTable,
  pairs: readonly PairSpec[],
  /** The ISO codes that may be read; a pair touching any other is left out. */
  allowed: ReadonlySet<string>,
): Rate[] {
  return pairs.flatMap(({ pair, base, quote }) => {
    if (!allowed.has(base) || !allowed.has(quote)) return [];

    /* One number and it goes in both: no spread is published, and writing the same
       figure twice is what is true. */
    const rate = marketCross(table.perUsd, base, quote);
    return rate === null
      ? []
      : [
          {
            source: "erapi" as const,
            pair,
            day: table.day,
            buy: rate,
            sell: rate,
            fetchedAt: table.fetchedAt,
          },
        ];
  });
}

/** The market rates for the pairs asked for, in a single request. */
export async function fetchMarket(
  pairs: readonly PairSpec[],
  allowed: ReadonlySet<string>,
): Promise<Rate[]> {
  const table = await marketTable();
  return table ? marketPairs(table, pairs, allowed) : [];
}
