import type { Sql } from "./sql.ts";
import { currencySeries, history, pairHistory, seriesBetween, seriesIsos, type HistoryDay, type OfficialPoint } from "./store.ts";

/**
 * A pair's history from memory: the bank's (the market is the clients' own read).
 *
 * Every pair's history is its two currencies' days, so what is kept is each currency's, from the earliest day asked for
 * on: read from the database by the (iso, day) index (that currency's rows from that day, and nothing else), then any
 * pair and any range within them answered from memory, cut to the range asked for before the pair is worked out. A day
 * asked for before the ones kept reads only the days missing. A range that ends long before the newest day (more than a
 * month, and more than the range itself) reads a currency not kept from its first day as asked, by the index, and keeps
 * nothing: from there to the newest day would be many more rows than asked for. A currency's days are read again when
 * the newest day the bank has is not the one they were read at (looked at once a minute at most), or ten minutes
 * after they were read, or when this server wrote (`clear`). So however many history requests arrive, an instance reads
 * each currency at most every few minutes: what the database is asked for grows with the days asked for, not with the
 * requests.
 *
 * Only once the bank's index is built (`ISO_DAY_INDEXES`, which `{meta}` records): before, a currency's days would be
 * read through every currency of each day, so each request reads its range as it is asked (`history`), as it always did.
 *
 * Per instance and in memory only: a Worker's isolate, a Node process. The least recently asked currencies go first
 * past `max`, so a stream of different codes holds no more than that.
 */
export interface SeriesOptions {
  /** A currency's days are read again after this long, in milliseconds: ten minutes. */
  ttl?: number;
  /** How often the newest day kept (and whether the index is built) is looked at, in milliseconds: a minute. */
  check?: number;
  /** How many currencies are kept: 64. */
  max?: number;
  /** The clock (a test's). */
  now?: () => number;
}

interface Kept {
  at: number;
  /** The newest day the bank had when these were read. */
  newest: string | null;
  /** The first day read: every day kept from it on is in `points`. */
  from: string;
  points: Promise<readonly OfficialPoint[]>;
}

/** What the table is, looked at once a minute: its newest day and whether its (iso, day) index is built. */
interface Source {
  newest: string | null;
  indexed: boolean;
}

export interface SeriesCache {
  /** One pair's rate per day between two days. */
  history(base: string, quote: string, from: string, to: string): Promise<HistoryDay[]>;
  /** Forgets everything read: what the database says changed (a reading, a backfill). */
  clear(): void;
}

/** Days from one to another. */
const days = (from: string, to: string) => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
const MONTH = 31;

/** The points from `from` to `to` of a list oldest first, found by halves. */
export function within<P extends { day: string }>(points: readonly P[], from: string, to: string): readonly P[] {
  const first = (day: string, after: boolean) => {
    let lo = 0;
    let hi = points.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (points[mid]!.day < day || (after && points[mid]!.day === day)) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const a = first(from, false);
  const b = first(to, true);
  return a === 0 && b === points.length ? points : points.slice(a, b);
}

export function seriesCache(sql: Sql, o: SeriesOptions = {}): SeriesCache {
  const ttl = o.ttl ?? 600_000;
  const check = o.check ?? 60_000;
  const max = o.max ?? 64;
  const now = o.now ?? Date.now;
  const kept = new Map<string, Kept>();
  let source: { at: number; source: Promise<Source> } | null = null;
  /** When each currency was last read for an old range only, not kept: a second within `ttl` reads it to keep. */
  const once = new Map<string, number>();

  /** The newest day kept and whether the index is built, asked of the database once a minute at most. */
  function sourceOf(): Promise<Source> {
    if (source && now() - source.at < check) return source.source;
    const read = sql.all<{ day: string | null; built: string | null }>(
      `select max(day) as day, (select value from {meta} where key = ?) as built from {official}`,
      ["official_index"],
    ).then(([r]): Source => ({ newest: r?.day ?? null, indexed: r?.built === "built" }));
    const entry = { at: now(), source: read };
    source = entry;
    read.catch(() => {
      if (source === entry) source = null;
    });
    return read;
  }

  /** A currency's days from `from` on: read when not kept or stale; days asked for before the ones kept, read and added. */
  function series(iso: string, from: string, newest: string | null): Promise<readonly OfficialPoint[]> {
    let entry = kept.get(iso);
    kept.delete(iso);
    if (!entry || entry.newest !== newest || now() - entry.at >= ttl) {
      entry = { at: now(), newest, from, points: currencySeries(sql, iso, from) };
    } else if (from < entry.from) {
      const later = entry.points;
      const before = entry.from;
      entry.from = from;
      entry.points = Promise.all([currencySeries(sql, iso, from, before), later]).then(([earlier, rest]) => [...earlier, ...rest]);
    }
    const settled = entry;
    const points = settled.points;
    kept.set(iso, settled);
    points.catch(() => {
      if (kept.get(iso) === settled && settled.points === points) kept.delete(iso);
    });
    for (const old of kept.keys()) {
      if (kept.size <= max) break;
      kept.delete(old);
    }
    return points;
  }

  /** Whether a currency's days from `from` on are kept and still good: read at the newest day there is now, within `ttl`. */
  function covers(iso: string, from: string, newest: string | null): boolean {
    const entry = kept.get(iso);
    return !!entry && entry.from <= from && entry.newest === newest && now() - entry.at < ttl;
  }

  return {
    async history(base, quote, from, to) {
      const s = await sourceOf();
      if (!s.indexed) return history(sql, base, quote, from, to);
      // A range that ends long before the newest day: a currency not kept from `from` on is read as asked, by the index
      // (from `from` to the newest day would be many more days than asked for), and not kept.
      const after = s.newest ? days(to, s.newest) : 0;
      if (after > Math.max(MONTH, days(from, to))) {
        const cold = seriesIsos(base, quote).filter((iso) => !covers(iso, from, s.newest));
        const at = now();
        if (cold.length && cold.every((iso) => !(at - (once.get(iso) ?? Number.NEGATIVE_INFINITY) < ttl))) {
          for (const iso of cold) {
            once.delete(iso);
            once.set(iso, at);
          }
          for (const old of once.keys()) {
            if (once.size <= max) break;
            once.delete(old);
          }
          const read = await seriesBetween(sql, cold, from, to);
          return pairHistory(base, quote, async (iso) => read.get(iso) ?? within(await series(iso, from, s.newest), from, to));
        }
      }
      return pairHistory(base, quote, async (iso) => within(await series(iso, from, s.newest), from, to));
    },
    clear() {
      kept.clear();
      once.clear();
      source = null;
    },
  };
}
