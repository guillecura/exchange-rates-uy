import { bcuBetween, bcuCode } from "../rates/bcu.ts";
import { PAST_MARKET_FROM, archivedMarketAfter, archivedMarketDay, marketTable, pastMarketTable } from "../rates/market.ts";
import type { CurrencySpec } from "../rates/types.ts";
import { VERSION } from "../version.ts";
import { ISO_DAY_INDEXES, hasIsoDayIndex, valuesOf, type Sql } from "./sql.ts";
import {
  claim, currencies, freshest, keepMarket, keepOfficial, log, marketOn, metaGet, metaSet, metaWrite, pairs, unkeptMarketDays,
  type MarketDay,
} from "./store.ts";

/**
 * The readings, and the clock that decides when they happen.
 *
 * The clock is a function of the time and nothing else (`tick`), called every few
 * minutes by whatever runs the server: a Cron Trigger on Cloudflare, a timer on
 * Node. It never sleeps and never keeps state in memory: each slot of a day is
 * claimed in the database before it is read (`claim`), so a restart, two
 * instances or a late trigger never read the same slot twice, and a slot missed
 * while the server was down is read on the next tick of that day.
 */

/** When each source is read, in the hours of one time zone. */
export interface Schedule {
  /** The time zone the hours are in. The BCU's day is Montevideo's. */
  timeZone: string;
  /** The bank's slots: it publishes once a working day, so only weekdays by default. */
  official: { hours: readonly number[]; weekdays: readonly number[] };
  /** The market's: its table is rebuilt once a day, so twice is plenty. */
  market: { hours: readonly number[]; weekdays: readonly number[] };
}

export const DEFAULT_SCHEDULE: Schedule = {
  timeZone: "America/Montevideo",
  official: { hours: [10, 14, 18], weekdays: [1, 2, 3, 4, 5] },
  market: { hours: [10, 18], weekdays: [0, 1, 2, 3, 4, 5, 6] },
};

/** The day, hour and weekday (0 is Sunday) it is in a time zone. */
export function localTime(now: Date, timeZone: string): { day: string; hour: number; weekday: number } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23", weekday: "short",
    }).formatToParts(now).map((p) => [p.type, p.value]),
  );
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday ?? "");
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour), weekday };
}

const shift = (day: string, days: number) => new Date(Date.parse(`${day}T12:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** The kept currencies the bank quotes, with its number for each. */
async function quoted(sql: Sql): Promise<CurrencySpec[]> {
  return (await currencies(sql)).map((c) => ({ iso: c.iso, bcu: bcuCode(c.iso) })).filter((c) => c.bcu > 0);
}

/**
 * The bank's last ten days, for every kept currency it quotes. Ten and not one
 * because a reading that failed on Thursday is filled in on Friday: the days the
 * bank published that are not kept yet are kept now, and the ones that are, again.
 */
export async function readOfficial(sql: Sql, today: string): Promise<{ days: number; rows: number } | { error: string }> {
  try {
    const wanted = await quoted(sql);
    if (!wanted.length) return { days: 0, rows: 0 };
    const readings = await bcuBetween(shift(today, -10), today, wanted);
    if (!readings.length) throw new Error("the BCU answered nothing for the last ten days");
    const rows = await keepOfficial(sql, readings);
    const out = { days: readings.length, rows };
    await log(sql, "official", true, out);
    return out;
  } catch (e) {
    const out = { error: e instanceof Error ? e.message : String(e) };
    await log(sql, "official", false, out);
    return out;
  }
}

/** The market's whole table: every currency it has, not only the kept ones, so any of them converts. */
export async function readMarket(sql: Sql): Promise<{ day: string; rows: number } | { error: string }> {
  try {
    const table = await marketTable();
    if (!table) throw new Error("ExchangeRate-API answered no table");
    const out = { day: table.day, rows: await keepMarket(sql, table) };
    await log(sql, "market", true, out);
    return out;
  } catch (e) {
    const out = { error: e instanceof Error ? e.message : String(e) };
    await log(sql, "market", false, out);
    return out;
  }
}

/**
 * The currencies whose market past is kept: the ones given (`pastCurrencies`), or every pair's, retired ones too (they
 * come back with their history); the dollar and the peso always (every table has them, and the ticks count a day as
 * kept by its peso). Sorted.
 */
export async function pastCurrencies(sql: Sql, given?: readonly string[]): Promise<string[]> {
  const isos = given ?? (await pairs(sql, true)).flatMap((p) => [p.base, p.quote]);
  return [...new Set(["USD", "UYU", ...isos.map((c) => c.toUpperCase()).filter((c) => /^[A-Z]{3}$/.test(c))])].sort();
}

/** What a reader wants of a day's market table. */
export interface MarketWanted {
  /** The currencies the answer has to have (a pair's two, a conversion's); every one when not given (`/market`). */
  currencies?: readonly string[];
  /** The `pastCurrencies` option: which currencies a past day keeps. */
  pastCurrencies?: readonly string[];
}

/**
 * The market's table for `day`: the last one kept on or before it. ExchangeRate-API only gives
 * today's, so a day before the server started reading it, one a reading missed and the ticks have not
 * filled yet, or a currency a past day does not keep (only `pastCurrencies`' are) is answered from the
 * package's archive (`pastMarketTable`). Answered, not kept: this is what the public API reads, and
 * nothing a reader asks writes to the database; keeping the past is the ticks' (`fillPastMarket`). A
 * day after the newest table answers the newest (the market's table of today is built in the evening).
 */
export async function marketFor(sql: Sql, day: string, wanted: MarketWanted = {}): Promise<MarketDay | null> {
  return (await marketChoices(sql, day, wanted))[0] ?? null;
}

/**
 * The tables that may answer `day` (`marketFor`), the best first: a table kept for a day answers only
 * when it has what `wanted` asks for, so of the kept one and the archive's, the one that has it comes
 * first, and of two that do (or neither), the nearer day (the kept one on a tie). A day kept for a few
 * currencies never turns another away: a conversion, `/market?date=`, and each pair (`pairRates`
 * takes, for each, the first table with both its currencies). The archive is asked only when the kept
 * table does not answer.
 */
export async function marketChoices(sql: Sql, day: string, wanted: MarketWanted = {}): Promise<MarketDay[]> {
  const m = await marketOn(sql, day);
  const kept = m ? [m] : [];
  if (day < PAST_MARKET_FROM) return kept;
  const asked = wanted.currencies;
  const has = (t: MarketDay) => !!asked && asked.every((c) => c === "USD" || (t.perUsd[c] ?? 0) > 0);
  let cut: Set<string> | null = null;
  /** Whether a kept table answers: it has the currencies asked for, or (all asked for) it is not a day cut down to `pastCurrencies`. */
  const answers = async (t: MarketDay) => {
    if (asked) return has(t);
    cut ??= new Set(await pastCurrencies(sql, wanted.pastCurrencies));
    return Object.keys(t.perUsd).some((c) => !cut!.has(c));
  };
  if (m?.day === day && (await answers(m))) return kept;
  // The newest table (whole: today's, read live) answers any day from its own on.
  const newest = (await freshest(sql)).market;
  if (!newest || day >= newest) return kept;
  const t = await pastMarketTable(day).catch(() => null);
  if (!t) return kept;
  const archived: MarketDay = { day: t.day, perUsd: { ...t.perUsd }, source: "past" };
  if (!m) return [archived];
  // The archive's day may be one before the day asked (it lacks a few): a kept day nearer to it wins, when it answers.
  const keptAnswers = await answers(m);
  const archiveAnswers = !asked || has(archived);
  const keptFirst = keptAnswers === archiveAnswers ? m.day >= archived.day : keptAnswers;
  return keptFirst ? [m, archived] : [archived, m];
}

const PAST_CURSOR = "market_past_before";
const PAST_MISSING = "market_past_missing";
const PAST_CURRENCIES = "market_past_currencies";
const PRUNED = "market_pruned";

/**
 * A past market day the ticks could not keep: the day, the version whose archive was last asked for it (`""` when none
 * has been yet), and what it said: `absent` (that version's archive has no plausible table for it, and never will: its
 * files never change, so it is asked again only under another version) or `failed` (the archive could not be read: the
 * next ticks ask again).
 */
type Missing = [day: string, version: string, why: "absent" | "failed"];

/** What `{meta}` keeps of them: the days, least recently asked first, and the version they were last looked for under. */
interface Skipped {
  version: string | null;
  days: Missing[];
}

function skippedFrom(text: string | null): Skipped {
  try {
    const kept = JSON.parse(text ?? "null") as Partial<Skipped> | null;
    if (kept && Array.isArray(kept.days)) {
      return {
        version: typeof kept.version === "string" ? kept.version : null,
        days: kept.days.filter((d) => Array.isArray(d) && typeof d[0] === "string" && typeof d[1] === "string"),
      };
    }
  } catch {
    // A list that cannot be read is looked for again from scratch: the version is unknown, so the next tick does.
  }
  return { version: null, days: [] };
}

/**
 * The market's past, a few days per tick, newest first, back to `PAST_MARKET_FROM`, so a pair's
 * market history reaches back that far. The only place a past day is kept (with nothing over it
 * after): a reader's request answers from the archive and writes nothing (`marketFor`). Each day only
 * for `currencies` (`pastCurrencies`: the pairs', the dollar and the peso), not the archive's hundred
 * and sixty, since a free database counts the rows written per day; the archive answers the rest.
 * Where it got to is kept in `{meta}` (`market_past_before`), and for which currencies
 * (`market_past_currencies`): when a currency joins them (a pair added), it starts again from the
 * newest day, so the new one's past is kept too (the days kept already only gain its rows).
 *
 * A day it cannot keep (this version's archive lacks it, its table is not plausible, or the archive
 * could not be read) is not lost: it goes on a list in `{meta}` (`market_past_missing`) with the
 * version it was asked under, and each tick, before moving on, asks again:
 *
 * - under a version it has not run before (an upgrade), every day on the list, once, and every day
 *   since where the ticks began that is not kept (one a reading of the market missed, one an older
 *   version skipped), since a newer archive may have them;
 * - besides, up to `perTick` of the days whose archive could not be read, least recently asked first.
 *   A day this version's archive lacks is not asked again under it: its files never change.
 *
 * Up to `perTick` of those are kept per tick (once that many are, the days not asked under this version
 * yet keep their place for the next one, unasked, so a tick asks the archive for about `perTick` days
 * and the retries, besides the days it lacks), and a day kept leaves the list. Where the cursor got to, the list and the currencies are
 * written together (one batch), so one is never kept without the others. `version` is the package's
 * (`VERSION`); a test's otherwise. Without `currencies`, every currency of a day is kept.
 */
export async function fillPastMarket(
  sql: Sql,
  perTick: number,
  version: string = VERSION,
  currencies?: readonly string[],
): Promise<string[]> {
  if (!(perTick > 0)) return [];
  const saved = await metaGet(sql, PAST_MISSING);
  const skipped = skippedFrom(saved);
  const savedCursor = await metaGet(sql, PAST_CURSOR);
  const isos = currencies ? [...new Set(currencies)].sort() : undefined;
  const savedIsos = isos ? await metaGet(sql, PAST_CURRENCIES) : null;
  // A currency the days kept so far do not have: back to the newest day, so its past is kept too.
  const added = !!isos && savedIsos !== null && isos.some((c) => !savedIsos.split(",").includes(c));
  const reached = added ? null : savedCursor;
  const filled: string[] = [];
  const missing: string[] = [];

  if (skipped.version !== version) {
    const newest = reached === null ? null : (await freshest(sql)).market;
    if (reached !== null && newest) {
      const listed = new Set(skipped.days.map(([day]) => day));
      const from = reached < PAST_MARKET_FROM ? PAST_MARKET_FROM : reached;
      for (const day of await unkeptMarketDays(sql, from, newest)) if (!listed.has(day)) skipped.days.push([day, "", "failed"]);
    }
    skipped.version = version;
  }

  const waiting: Missing[] = [];
  const asked: Missing[] = [];
  let retries = perTick;
  let room = perTick;
  for (const entry of skipped.days) {
    const [day, triedUnder, why] = entry;
    const due = triedUnder !== version || (why === "failed" && retries > 0);
    if (!due) {
      waiting.push(entry);
      continue;
    }
    const retry = triedUnder === version;
    // No room left this tick: a day not asked under this version yet keeps its place, unasked, for the next one.
    if (room <= 0 && !retry) {
      waiting.push(entry);
      continue;
    }
    if (retry) retries -= 1;
    const t = await archivedMarketDay(day).catch(() => "failed" as const);
    if (typeof t === "object" && room <= 0) {
      waiting.push(entry);
      continue;
    }
    if (typeof t === "object" && (await keepMarket(sql, t, isos)) > 0) {
      room -= 1;
      filled.push(day);
      continue;
    }
    asked.push([day, version, t === "failed" ? "failed" : "absent"]);
    missing.push(day);
  }

  let cursor = reached;
  if (reached === null || reached > PAST_MARKET_FROM) {
    cursor = reached ?? (await freshest(sql)).market;
    if (cursor) {
      for (let n = 0; n < perTick; n += 1) {
        const day = shift(cursor, -1);
        if (day < PAST_MARKET_FROM) {
          cursor = PAST_MARKET_FROM;
          break;
        }
        const t = await archivedMarketDay(day).catch(() => "failed" as const);
        if (typeof t === "object" && (await keepMarket(sql, t, isos)) > 0) filled.push(day);
        else {
          asked.push([day, version, t === "failed" ? "failed" : "absent"]);
          missing.push(day);
        }
        cursor = day;
      }
    }
  }

  // Each day once, where it was last asked, and none kept now (the cursor may pass a listed day again after a restart).
  const kept = new Set(filled);
  const days = new Map<string, Missing>();
  for (const entry of [...waiting, ...asked]) {
    days.delete(entry[0]);
    if (!kept.has(entry[0])) days.set(entry[0], entry);
  }
  const list = JSON.stringify({ version, days: [...days.values()] } satisfies Skipped);
  // The currencies are written once the cursor has started from the newest day for them (or on a first tick).
  const isosNow = isos?.join(",");
  const writes = [
    ...(cursor && cursor !== savedCursor ? [metaWrite(PAST_CURSOR, cursor)] : []),
    ...(list !== saved ? [metaWrite(PAST_MISSING, list)] : []),
    ...(isosNow !== undefined && isosNow !== savedIsos && (!added || cursor) ? [metaWrite(PAST_CURRENCIES, isosNow)] : []),
  ];
  if (writes.length) await sql.batch(writes);
  if (filled.length || missing.length) await log(sql, "market-past", !missing.length, { filled, missing });
  return filled;
}

/** How many of the newest days keep the market's whole table: today's converter, and the days the archive has not reached. */
export const WHOLE_DAYS = 7;

/** How far the cutting down of whole tables got (`{meta}`'s `market_pruned`). */
interface Pruned {
  /** The currencies the days before `before` were cut down to. */
  isos: string;
  /** Every day from `PAST_MARKET_FROM` up to the one before it is cut down (or left whole for good); null when not looked for yet. */
  before: string | null;
  /** The version whose archive ends before `before`: nothing more is cut under it. */
  waiting?: string;
}

/**
 * Cuts a day's whole market table down to `currencies` (`pastCurrencies`), one day per tick, oldest
 * first: a live table is kept whole while it is one of the newest `WHOLE_DAYS` days (today's
 * converter reads it for any currency), and so is a past one an older version kept whole, until cut.
 * A day is cut only when this version's archive has that very day, so any other currency is still
 * answered there, on that day (`marketFor`). A day the archive lacks is left whole: for good when
 * the archive has any later day (a gap in it, however long), and until a version whose archive has
 * it when the archive ends before it (the cutting waits there, asking nothing, for an upgrade). Days
 * before `PAST_MARKET_FROM`, which no archive has, are never cut. One day per tick, about a hundred
 * and sixty rows, so a free database's daily writes hold while an older install's past (every
 * currency, every day) is cut down. The next whole day is found by the (day, iso) key from where it
 * got to, reading the kept days' few rows on the way; the currencies go as one parameter, however
 * many (`valuesOf`). Once nothing is left to cut (nothing whole before the newest week, or the
 * archive's end reached), the market's (iso, day) index is built when that is cheap
 * (`indexWhenSmall`). Answers the day it cut, if any.
 */
export async function prunePastMarket(sql: Sql, currencies: readonly string[], version: string = VERSION): Promise<string | null> {
  const isos = [...new Set(currencies)].sort();
  if (!isos.length) return null;
  const saved = await metaGet(sql, PRUNED);
  let state: Pruned = { isos: isos.join(","), before: null };
  try {
    const kept = JSON.parse(saved ?? "null") as Partial<Pruned> | null;
    if (kept?.isos === state.isos && (typeof kept.before === "string" || kept.before === null)) {
      state = { isos: kept.isos, before: kept.before, ...(typeof kept.waiting === "string" ? { waiting: kept.waiting } : {}) };
    }
  } catch {
    // Not readable: looked for again from the start.
  }
  const [top] = await sql.all<{ day: string | null }>(`select max(day) as day from {market}`);
  const newest = top?.day ?? null;
  if (!newest) return null;
  if (state.waiting === version) {
    await indexWhenSmall(sql, "market", newest);
    return null;
  }
  delete state.waiting;
  const until = shift(newest, -WHOLE_DAYS);
  const from = state.before && state.before > PAST_MARKET_FROM ? state.before : PAST_MARKET_FROM;
  const list = JSON.stringify(isos);
  const [next] = await sql.all<{ day: string }>(
    `select day from {market} where day >= ? and day < ? and iso not in (${valuesOf(sql)}) order by day limit 1`,
    [from, until, list],
  );
  let cut: string | null = null;
  let rest = false;
  const writes: [string, unknown[]][] = [];
  if (!next) {
    // Nothing whole before the newest week: the next tick looks from there.
    if (!state.before || state.before < until) state.before = until;
    rest = true;
  } else {
    const own = await archivedMarketDay(next.day).catch(() => "failed" as const);
    if (typeof own === "object") {
      writes.push([`delete from {market} where day = ? and iso not in (${valuesOf(sql)})`, [next.day, list]]);
      cut = next.day;
      state.before = shift(next.day, 1);
    } else if (own === "failed") {
      state.before = next.day;
    } else {
      // Not in this version's archive: a gap in it when it has any later day, however far (left whole, and on to the
      // next), its end otherwise (waiting for a version whose archive goes further).
      const later = await archivedMarketAfter(next.day).catch(() => "failed" as const);
      if (later === true) {
        state.before = shift(next.day, 1);
      } else if (later === "failed") {
        state.before = next.day;
      } else {
        state.before = next.day;
        state.waiting = version;
        rest = true;
      }
    }
  }
  const text = JSON.stringify(state);
  if (text !== saved) writes.push(metaWrite(PRUNED, text));
  // The day cut and where the cutting got to, together.
  if (writes.length) await sql.batch(writes);
  if (rest) await indexWhenSmall(sql, "market", newest);
  return cut;
}

/**
 * How many rows a table may have for the ticks to build its (iso, day) index (`ISO_DAY_INDEXES`): building it writes one
 * entry a row, and a free D1 allows 100,000 rows written a day, which the readings, the past and the cutting share.
 */
export const INDEX_ROWS = 25_000;

/**
 * Builds a table's (iso, day) index once that is cheap, and says so in `{meta}` (`market_index`, `official_index`:
 * `built`), where the history kept in memory looks (`seriesCache`). An index already there (made by hand, or by an
 * earlier build) is only written down. Otherwise its rows are counted, up to `INDEX_ROWS` and one more, at most once
 * for each newest day of the table (`newest`, written down first): at or under it, it is built.
 * The bank's table grows by a few rows a working day, so one too big stays so (a history reads by the day's key, as
 * it always did); the market's shrinks as the old whole tables are cut down (`prunePastMarket`, which asks here once
 * nothing is left to cut). Answers whether it built it now.
 */
export async function indexWhenSmall(
  sql: Sql,
  table: keyof typeof ISO_DAY_INDEXES,
  newest: string,
  most: number = INDEX_ROWS,
): Promise<boolean> {
  const key = `${table}_index`;
  const was = await metaGet(sql, key);
  if (was === "built" || was === newest) return false;
  if (await hasIsoDayIndex(sql, table).catch(() => false)) {
    await metaSet(sql, key, "built");
    return false;
  }
  // Written down before counting, so a day is looked at once whatever comes of it (a build that fails included).
  await metaSet(sql, key, newest);
  const [count] = await sql.all<{ n: number }>(`select count(*) as n from (select 1 from {${table}} limit ?) as kept`, [most + 1]);
  if (Number(count?.n ?? 0) > most) return false;
  await sql.batch([[ISO_DAY_INDEXES[table], []], metaWrite(key, "built")]);
  return true;
}

/**
 * Reads whatever is due now: each source's latest slot of the day that has come and is not taken; then the bank's
 * (iso, day) index once it is cheap (`indexWhenSmall`), a few past market days, and one old whole table cut down (or the
 * market's index, once none is left). `pastIsos` is the `pastCurrencies` option.
 */
export async function tick(
  sql: Sql,
  now: Date,
  schedule: Schedule = DEFAULT_SCHEDULE,
  pastPerTick = 2,
  pastIsos?: readonly string[],
): Promise<string[]> {
  const { day, hour, weekday } = localTime(now, schedule.timeZone);
  const done: string[] = [];
  for (const kind of ["official", "market"] as const) {
    const s = schedule[kind];
    if (!s.weekdays.includes(weekday)) continue;
    const due = [...s.hours].filter((h) => h <= hour).sort((a, b) => b - a)[0];
    if (due === undefined || !(await claim(sql, day, `${kind}:${due}`))) continue;
    await (kind === "official" ? readOfficial(sql, day) : readMarket(sql));
    done.push(`${kind}:${due}`);
  }
  const [official] = await sql.all<{ day: string | null }>(`select max(day) as day from {official}`).catch(() => []);
  if (official?.day) await indexWhenSmall(sql, "official", official.day).catch(() => false);
  const isos = await pastCurrencies(sql, pastIsos).catch(() => null);
  if (!isos) return done;
  const past = await fillPastMarket(sql, pastPerTick, VERSION, isos).catch(() => []);
  if (past.length) done.push(`market-past:${past.join(",")}`);
  const cut = await prunePastMarket(sql, isos).catch(() => null);
  if (cut) done.push(`market-cut:${cut}`);
  return done;
}

/**
 * The bank's history between two days, for the kept currencies it quotes.
 *
 * The bank refuses a range it thinks too wide, and how wide shrinks with how many
 * currencies are asked at once, so it goes one currency and one year at a time.
 * `budget` caps the requests of one call (a Cloudflare Worker may make fifty): the
 * answer says where it stopped, and calling again from there carries on.
 */
export async function backfill(
  sql: Sql,
  from: string,
  to: string,
  budget = 40,
): Promise<{ rows: number; next: string | null }> {
  const wanted = await quoted(sql);
  let rows = 0;
  let a = from;
  while (a <= to) {
    const b = shift(a, 364) < to ? shift(a, 364) : to;
    if (budget < wanted.length) return { rows, next: a };
    for (const c of wanted) {
      rows += await keepOfficial(sql, await bcuBetween(a, b, [c]));
      budget -= 1;
    }
    a = shift(b, 1);
  }
  await log(sql, "backfill", true, { from, to, rows });
  return { rows, next: null };
}
