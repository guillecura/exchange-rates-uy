import type { Sql } from "./sql.ts";
import { currencySeries, history, pairHistory, seriesBetween, seriesIsos, type HistoryDay, type Point, type SeriesKind } from "./store.ts";

/**
 * A pair's history from memory.
 *
 * Every pair's history is its two currencies' days, so what is kept is each currency's, from the earliest day asked for
 * on: read from the database by the (iso, day) index (that currency's rows from that day, and nothing else), then any
 * pair and any range within them answered from memory, cut to the range asked for before the pair is worked out. A day
 * asked for before the ones kept reads only the days missing. A range that ends long before the newest day (more than a
 * month, and more than the range itself) reads a currency not kept from its first day as asked, by the index, and keeps
 * nothing: from there to the newest day would be many more rows than asked for. A currency's days are read again when
 * the newest day kept by that source is not the one they were read at (looked at once a minute at most), or ten minutes
 * after they were read, or when this server wrote (`clear`). So however many history requests arrive, an instance reads
 * each currency at most every few minutes: what the database is asked for grows with the days asked for, not with the
 * requests.
 *
 * Only once the source's index is built (`ISO_DAY_INDEXES`, which `{meta}` records): before, a currency's days would be
 * read through every currency of each day, so each request reads its range as it is asked (`history`), as it always did.
 *
 * Per instance and in memory only: a Worker's isolate, a Node process. The least recently asked currencies go first
 * past `max`, so a stream of different codes holds no more than that.
 */
export interface SeriesOptions {
  /** A currency's days are read again after this long, in milliseconds: ten minutes. */
  ttl?: number;
  /** How often the newest day a source keeps (and whether its index is built) is looked at, in milliseconds: a minute. */
  check?: number;
  /** How many currencies are kept per source: 64. */
  max?: number;
  /** The clock (a test's). */
  now?: () => number;
}

interface Kept<K extends SeriesKind> {
  at: number;
  /** The newest day the source kept when these were read. */
  newest: string | null;
  /** The first day read: every day kept from it on is in `points`. */
  from: string;
  points: Promise<readonly Point<K>[]>;
}

/** What a source is, looked at once a minute: its newest day and whether its (iso, day) index is built. */
interface Source {
  newest: string | null;
  indexed: boolean;
}

export interface SeriesCache {
  /** One pair's rate per day between two days, from one source. */
  history(kind: SeriesKind, base: string, quote: string, from: string, to: string): Promise<HistoryDay[]>;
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
  const kept = { market: new Map<string, Kept<"market">>(), official: new Map<string, Kept<"official">>() };
  const sources: Record<SeriesKind, { at: number; source: Promise<Source> } | null> = { market: null, official: null };
  /** When each currency was last read for an old range only, not kept: a second within `ttl` reads it to keep. */
  const once = { market: new Map<string, number>(), official: new Map<string, number>() };

  /** The newest day a source keeps and whether its index is built, asked of the database once a minute at most. */
  function sourceOf(kind: SeriesKind): Promise<Source> {
    const s = sources[kind];
    if (s && now() - s.at < check) return s.source;
    const source = sql.all<{ day: string | null; built: string | null }>(
      `select max(day) as day, (select value from {meta} where key = ?) as built from {${kind}}`,
      [`${kind}_index`],
    ).then(([r]): Source => ({ newest: r?.day ?? null, indexed: r?.built === "built" }));
    const entry = { at: now(), source };
    sources[kind] = entry;
    source.catch(() => {
      if (sources[kind] === entry) sources[kind] = null;
    });
    return source;
  }

  /** A currency's days from `from` on: read when not kept or stale; days asked for before the ones kept, read and added. */
  function series<K extends SeriesKind>(kind: K, iso: string, from: string, newest: string | null): Promise<readonly Point<K>[]> {
    const map = kept[kind] as Map<string, Kept<K>>;
    let entry = map.get(iso);
    map.delete(iso);
    if (!entry || entry.newest !== newest || now() - entry.at >= ttl) {
      entry = { at: now(), newest, from, points: currencySeries(sql, kind, iso, from) };
    } else if (from < entry.from) {
      const later = entry.points;
      const before = entry.from;
      entry.from = from;
      entry.points = Promise.all([currencySeries(sql, kind, iso, from, before), later]).then(([earlier, rest]) => [...earlier, ...rest]);
    }
    const settled = entry;
    const points = settled.points;
    map.set(iso, settled);
    points.catch(() => {
      if (map.get(iso) === settled && settled.points === points) map.delete(iso);
    });
    for (const old of map.keys()) {
      if (map.size <= max) break;
      map.delete(old);
    }
    return points;
  }

  /** Whether a currency's days from `from` on are kept and still good: read at the newest day the source has now, within `ttl`. */
  function covers(kind: SeriesKind, iso: string, from: string, newest: string | null): boolean {
    const entry = kept[kind].get(iso);
    return !!entry && entry.from <= from && entry.newest === newest && now() - entry.at < ttl;
  }

  return {
    async history(kind, base, quote, from, to) {
      const source = await sourceOf(kind);
      if (!source.indexed) return history(sql, kind, base, quote, from, to);
      // A range that ends long before the newest day: a currency not kept from `from` on is read as asked, by the index
      // (from `from` to the newest day would be many more days than asked for), and not kept.
      const after = source.newest ? days(to, source.newest) : 0;
      if (after > Math.max(MONTH, days(from, to))) {
        const cold = seriesIsos(kind, base, quote).filter((iso) => !covers(kind, iso, from, source.newest));
        const at = now();
        if (cold.length && cold.every((iso) => !(at - (once[kind].get(iso) ?? Number.NEGATIVE_INFINITY) < ttl))) {
          for (const iso of cold) {
            once[kind].delete(iso);
            once[kind].set(iso, at);
          }
          for (const old of once[kind].keys()) {
            if (once[kind].size <= max) break;
            once[kind].delete(old);
          }
          const read = await seriesBetween(sql, kind, cold, from, to);
          return pairHistory(kind, base, quote, async (iso) => read.get(iso) ?? within(await series(kind, iso, from, source.newest), from, to));
        }
      }
      return pairHistory(kind, base, quote, async (iso) => within(await series(kind, iso, from, source.newest), from, to));
    },
    clear() {
      kept.market.clear();
      kept.official.clear();
      once.market.clear();
      once.official.clear();
      sources.market = null;
      sources.official = null;
    },
  };
}
