import { bcuBetween, bcuCode, bcuLastClose } from "../rates/bcu.ts";
import type { CurrencySpec } from "../rates/types.ts";
import { ISO_DAY_INDEXES, hasIsoDayIndex, type Sql } from "./sql.ts";
import { claim, currencies, freshest, keepOfficial, log, metaGet, metaSet, metaWrite } from "./store.ts";

/**
 * The readings, and the clock that decides when they happen.
 *
 * The bank's only: the market is read by whoever shows it (the clients), since
 * ExchangeRate-API's terms let no server hand its figures on (2.0).
 *
 * The clock is a function of the time and nothing else (`tick`), called every few
 * minutes by whatever runs the server: a Cron Trigger on Cloudflare, a timer on
 * Node. It never sleeps and never keeps state in memory: each slot of a day is
 * claimed in the database before it is read (`claim`), so a restart, two
 * instances or a late trigger never read the same slot twice, and a slot missed
 * while the server was down is read on the next tick of that day.
 */

/** When the bank is read, in the hours of one time zone. */
export interface Schedule {
  /** The time zone the hours are in. The BCU's day is Montevideo's. */
  timeZone: string;
  /** The bank's slots: it publishes once a working day, so only weekdays by default. */
  official: { hours: readonly number[]; weekdays: readonly number[] };
}

export const DEFAULT_SCHEDULE: Schedule = {
  timeZone: "America/Montevideo",
  official: { hours: [10, 14, 18], weekdays: [1, 2, 3, 4, 5] },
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
export async function readOfficial(sql: Sql, today: string, now = Date.now()): Promise<{ days: number; rows: number } | { error: string }> {
  try {
    const wanted = await quoted(sql);
    if (!wanted.length) return { days: 0, rows: 0 };
    const readings = await bcuBetween(shift(today, -10), today, wanted);
    if (!readings.length) throw new Error("the BCU answered nothing for the last ten days");
    const rows = await keepOfficial(sql, readings);
    const out = { days: readings.length, rows };
    await log(sql, "official", true, out, now);
    return out;
  } catch (e) {
    const out = { error: e instanceof Error ? e.message : String(e) };
    await log(sql, "official", false, out, now);
    return out;
  }
}

/**
 * How many rows a table may have for the ticks to build its (iso, day) index (`ISO_DAY_INDEXES`): building it writes one
 * entry a row, and a free D1 allows 100,000 rows written a day, which the readings, the past and the cutting share.
 */
export const INDEX_ROWS = 25_000;

/**
 * Builds the bank's (iso, day) index once that is cheap, and says so in `{meta}` (`official_index`: `built`), where the
 * history kept in memory looks (`seriesCache`). An index already there (made by hand, or by an earlier build) is only
 * written down. Otherwise its rows are counted, up to `INDEX_ROWS` and one more, at most once for each newest day of
 * the table (`newest`, written down first): at or under it, it is built. The bank's table grows by a few rows a
 * working day, so one too big stays so (a history reads by the day's key, as it always did). Answers whether it built
 * it now.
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
 * The bank's working day whose figures should be kept by now: today's from the last slot on (the bank publishes a
 * day once, after its market closes), before that the last working day before today.
 */
export function owedDay(day: string, hour: number, weekday: number, official: Schedule["official"]): string {
  const last = Math.max(...official.hours);
  if (official.weekdays.includes(weekday) && hour >= last) return day;
  for (let back = 1; back <= 7; back++) {
    if (official.weekdays.includes((weekday - back + 7) % 7)) return shift(day, -back);
  }
  return shift(day, -1);
}

/**
 * Reads whatever is due now: the bank's latest slot of the day that has come and is not taken; between slots, while
 * the bank's owed day (`owedDay`) is not kept yet, each quarter hour the bank's last close (`bcuLastClose`), and a read
 * when it is a day not kept (a slot that failed, or a day the bank published late, comes in as soon as it is there), or
 * once an hour when the bank doesn't say; then the (iso, day) index once it is cheap (`indexWhenSmall`).
 */
export async function tick(sql: Sql, now: Date, schedule: Schedule = DEFAULT_SCHEDULE): Promise<string[]> {
  const { day, hour, weekday } = localTime(now, schedule.timeZone);
  const done: string[] = [];
  const s = schedule.official;
  const due = s.weekdays.includes(weekday) ? [...s.hours].filter((h) => h <= hour).sort((a, b) => b - a)[0] : undefined;
  if (due !== undefined && (await claim(sql, day, `official:${due}`))) {
    await readOfficial(sql, day, now.getTime());
    done.push(`official:${due}`);
  }
  const newest = async () => (await sql.all<{ day: string | null }>(`select max(day) as day from {official}`).catch(() => []))[0]?.day ?? null;
  // The bank's last working day kept: not simply the newest row, as the bank publishes its units on weekends and
  // holidays too.
  const kept = (await freshest(sql)).official ?? "";
  const quarter = `${String(hour).padStart(2, "0")}:${Math.floor(now.getUTCMinutes() / 15) * 15}`;
  if (!done.length && kept < owedDay(day, hour, weekday, s) && (await claim(sql, day, `official:catch-up:${quarter}`))) {
    // First the bank's last close, a date, nothing written: the rates are read again only when the bank has a day not
    // kept. On a holiday the owed day never comes, and the quarter hours only ask. When the bank doesn't say (its
    // service failing), the rates are read in the hour's first quarter only.
    const closed = await bcuLastClose();
    if (closed === null ? now.getUTCMinutes() < 15 : closed > kept) {
      await readOfficial(sql, day, now.getTime());
      done.push("official:catch-up");
    }
  }
  const last = await newest();
  if (last) await indexWhenSmall(sql, "official", last).catch(() => false);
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
