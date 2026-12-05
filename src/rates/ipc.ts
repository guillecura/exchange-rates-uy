import { PATIENCE } from "./bcu.ts";
import { montevideoNow } from "./time.ts";
import { RatesError } from "./types.ts";
import { VERSION } from "../version.ts";

/**
 * Uruguay's official inflation: the IPC (Índice de Precios del Consumo) of the Instituto Nacional de Estadística (INE).
 *
 * INE publishes it once a month, in the first days of the next, as a spreadsheet: the general index, base October
 * 2022 = 100, linked back to July 1937, with its monthly, year-to-date and 12-month changes. `scripts/ipc.ts` copies it
 * into `data/ipc.json` (the index as INE stores it, the changes rounded to 2 decimals as INE publishes them), and the
 * package's monthly release ships it. Nothing is kept on a server: whoever asks reads the file (`ipcFile`), the newest
 * release's first, as the market's archive is read.
 *
 * The arithmetic is the index's and nothing else, the same in the Swift and Kotlin clients (`test/ipc-golden.json`):
 * between two months the factor is the later index over the earlier, the inflation is that factor less one, in percent,
 * and an amount is carried from one month to the other by multiplying it by the factor. Only `+ - * /`, in that order,
 * so every platform answers the same double.
 */

/** The first month of INE's linked series. */
export const IPC_FROM = "1937-07";

/** A month as the file keeps it: the index, and INE's monthly, year-to-date and 12-month changes in percent (null where INE has none). */
export type IpcEntry = [number, number | null, number | null, number | null];

/** `data/ipc.json`: INE's series, a month per entry, from `from` to `to` with none missing. */
export interface IpcFile {
  series: "IPC";
  /** The month whose index is 100. */
  base: string;
  from: string;
  to: string;
  /** What each entry's numbers are, in order. */
  fields: string[];
  source: { label: string; href: string; file: string };
  /** How the file's numbers come from INE's. */
  changes: string;
  months: Record<string, IpcEntry>;
}

/** A month of the IPC: its index and INE's changes, in percent. */
export interface IpcMonth {
  month: string;
  index: number;
  monthly: number | null;
  yearToDate: number | null;
  twelveMonths: number | null;
}

/** The IPC of the month asked for (`asked`), or of the newest one when it is not out yet (`month` says which). */
export interface Ipc extends IpcMonth {
  asked: string;
  /** The month whose index is 100. */
  base: string;
}

/** An amount of one month carried to another by the IPC: `result` is `amount` times `factor`. */
export interface Adjustment {
  amount: number;
  from: string;
  to: string;
  base: string;
  /** The index of `to` over the index of `from`. */
  factor: number;
  /** The change between the two months, in percent: `(factor - 1) * 100`. */
  inflation: number;
  result: number;
}

/** Where this version's copy of the file is read from, in order: both at this version (`VERSION`), which never changes. */
export const ipcUrls = () => [
  `https://cdn.jsdelivr.net/npm/exchange-rates-uy@${VERSION}/data/ipc.json`,
  `https://raw.githubusercontent.com/guillecura/exchange-rates-uy/v${VERSION}/data/ipc.json`,
];

/** The newest release's copy (`@2` on npm, the repository's `main`), which gains a month every month. Read first. */
export const floatingIpcUrls = () => [
  "https://cdn.jsdelivr.net/npm/exchange-rates-uy@2/data/ipc.json",
  "https://raw.githubusercontent.com/guillecura/exchange-rates-uy/main/data/ipc.json",
];

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const FIELDS = ["index", "monthly", "yearToDate", "twelveMonths"];

/** A month as a count of months, and back. */
const count = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
const monthOf = (n: number) => `${String(Math.floor(n / 12)).padStart(4, "0")}-${String((n % 12) + 1).padStart(2, "0")}`;
/** `month` moved by `by` months. */
export const shiftMonth = (month: string, by: number) => monthOf(count(month) + by);

/**
 * The newest month INE must have published by `now` (Montevideo's): from the 6th of a month, the month before; until
 * then, the one before that. A file whose `to` is older is lagging, and the reader looks further.
 */
export function ipcDue(now: Date = montevideoNow()): string {
  const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  return shiftMonth(month, now.getUTCDate() >= 6 ? -1 : -2);
}

const change = (v: unknown) => v === null || (typeof v === "number" && Number.isFinite(v));

/**
 * Whether a file can be believed: the IPC, months written `YYYY-MM`, every month from `from` to `to` and none other,
 * each index a finite number above zero and each change a finite number or null, and the base month's index 100 (within
 * 0.5). A file is answered from whole, so one that is not plausible is refused whole.
 */
export function plausibleIpc(file: unknown): file is IpcFile {
  if (!file || typeof file !== "object" || Array.isArray(file)) return false;
  const f = file as Record<string, unknown>;
  if (f.series !== "IPC" || !Array.isArray(f.fields) || FIELDS.some((name, i) => (f.fields as unknown[])[i] !== name)) return false;
  const { from, to, base, months } = f;
  if (typeof from !== "string" || typeof to !== "string" || typeof base !== "string") return false;
  if (!MONTH.test(from) || !MONTH.test(to) || !MONTH.test(base) || from > to) return false;
  if (!months || typeof months !== "object" || Array.isArray(months)) return false;
  const m = months as Record<string, unknown>;
  const span = count(to) - count(from) + 1;
  if (Object.keys(m).length !== span) return false;
  for (let i = 0; i < span; i += 1) {
    const e = m[monthOf(count(from) + i)];
    if (!Array.isArray(e) || e.length < 4) return false;
    const [index, ...changes] = e as unknown[];
    if (typeof index !== "number" || !Number.isFinite(index) || index <= 0 || !changes.slice(0, 3).every(change)) return false;
  }
  const at = m[base] as IpcEntry | undefined;
  return !!at && Math.abs(at[0] - 100) <= 0.5;
}

/** A month asked for, checked: `YYYY-MM` or a RangeError. */
function checked(month: string): string {
  if (typeof month !== "string" || !MONTH.test(month)) throw new RangeError("a month is YYYY-MM");
  return month;
}

/** A month's entry in `file`, or a 404 for a month it does not have (before `IPC_FROM`, or past `to`). */
function entry(file: IpcFile, month: string): IpcEntry {
  if (month > file.to) throw new RatesError(404, "no IPC for that month yet");
  const e = file.months[month];
  if (month < IPC_FROM || !e) throw new RatesError(404, `the IPC begins on ${IPC_FROM > file.from ? IPC_FROM : file.from}`);
  return e;
}

const monthIn = (file: IpcFile, month: string): IpcMonth => {
  const [index, monthly, yearToDate, twelveMonths] = entry(file, month);
  return { month, index, monthly, yearToDate, twelveMonths };
};

/** `to` as asked, checked, and no later than the file's newest month (`file.to` when not asked). */
const until = (file: IpcFile, to: string | undefined) => {
  const t = to === undefined ? file.to : checked(to);
  return t > file.to ? file.to : t;
};

/** The IPC of `month` (the newest by default); a month after the newest answers the newest, and `month` says which. */
export function ipcOn(file: IpcFile, month?: string): IpcMonth {
  return monthIn(file, until(file, month));
}

/** The IPC month by month, from `from` to `to` (no later than the newest), both included; none when `from` is after `to`. */
export function ipcBetween(file: IpcFile, from: string, to?: string): IpcMonth[] {
  checked(from);
  const t = until(file, to);
  entry(file, from);
  const out: IpcMonth[] = [];
  for (let n = count(from); n <= count(t); n += 1) out.push(monthIn(file, monthOf(n)));
  return out;
}

/** The index of `to` (the newest by default, and no later) over the index of `from`: below 1 when `from` is the later. */
export function ipcFactor(file: IpcFile, from: string, to?: string): number {
  checked(from);
  const t = until(file, to);
  return entry(file, t)[0] / entry(file, from)[0];
}

/** `amount` of `from`'s pesos in `to`'s (the newest month by default, and no later). */
export function adjustBy(file: IpcFile, amount: number, from: string, to?: string): Adjustment {
  checked(from);
  const t = until(file, to);
  const factor = entry(file, t)[0] / entry(file, from)[0];
  return { amount, from, to: t, base: file.base, factor, inflation: (factor - 1) * 100, result: amount * factor };
}

/** A day of the Unidad Indexada: its value in pesos, four decimals as the bank publishes it. */
export interface UiDay {
  day: string;
  value: number;
}

const DAY = /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/** How many days `month` has. */
const daysIn = (month: string) => {
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5, 7));
  if (m === 2) return y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28;
  return m === 4 || m === 6 || m === 9 || m === 11 ? 30 : 31;
};

/**
 * The `n`th root of `r` (above zero): Newton's steps from 1 with `+ - * /` alone, so every platform answers the same
 * double, which a platform's `pow` does not promise.
 */
function root(r: number, n: number): number {
  let y = 1;
  for (let i = 0; i < 64; i += 1) {
    let p = 1;
    for (let j = 1; j < n; j += 1) p *= y;
    const next = y + (r / p - y) / n;
    if (next === y) break;
    y = next;
  }
  return y;
}

/**
 * The Unidad Indexada of the days INE's IPC already settles, after the bank's last (`days`, its UI, a day per entry in
 * any order). The rule is the law's (Ley 17.761) as INE applies it: from the 6th of a month to the 5th of the next, the
 * UI moves by the IPC's monthly change of the month before, compounded day by day from the 5th's value and rounded to
 * four decimals as the bank publishes it: the 5th of `m` plus `k` days is `UI(5th) × (1 + monthly / 100)^(k / N)`, `N`
 * the days from that 5th to the next. `monthly` is INE's change as the file has it (two decimals), not the indices'
 * ratio, and each period starts from the last one's 5th, rounded.
 *
 * It starts from the latest 5th in `days` and answers only the days after the last of `days`, oldest first, while the
 * file has the month each period needs: none when `days` has no 5th or the file lacks the month of the period after
 * the last day. A day not written `YYYY-MM-DD`, or a value not above zero, is a RangeError.
 */
export function uiAhead(file: IpcFile, days: UiDay[]): UiDay[] {
  const known = new Map<string, number>();
  let last = "";
  for (const d of days) {
    if (typeof d?.day !== "string" || !DAY.test(d.day) || Number(d.day.slice(8)) > daysIn(d.day)) {
      throw new RangeError("a day is YYYY-MM-DD");
    }
    if (typeof d.value !== "number" || !Number.isFinite(d.value) || d.value <= 0) throw new RangeError("a UI is a number above zero");
    known.set(d.day, d.value);
    if (d.day > last) last = d.day;
  }
  let fifth = "";
  for (const day of known.keys()) if (day.endsWith("-05") && day > fifth) fifth = day;
  const out: UiDay[] = [];
  if (!fifth) return out;
  let month = fifth.slice(0, 7);
  let start = known.get(fifth)!;
  for (;;) {
    const before = shiftMonth(month, -1);
    const monthly = Object.hasOwn(file.months, before) ? file.months[before]?.[1] : undefined;
    if (typeof monthly !== "number" || !(monthly > -100)) return out;
    const n = daysIn(month);
    const next = shiftMonth(month, 1);
    const step = root(1 + monthly / 100, n);
    let factor = 1;
    for (let k = 1; k <= n; k += 1) {
      factor *= step;
      const value = Math.round(start * factor * 1e4) / 1e4;
      const day = k <= n - 5 ? `${month}-${String(k + 5).padStart(2, "0")}` : `${next}-0${k - n + 5}`;
      if (day > last) out.push({ day, value });
      if (k === n) start = value;
    }
    month = next;
  }
}

/**
 * The file as read: the file, or why there is none. `absent` is every source answering that it does not have it (404);
 * `failed` is any other trouble (a timeout, a 5xx, a body that is not a plausible file), worth asking again.
 */
export type IpcRead = IpcFile | "absent" | "failed";

/** The file as kept: what it said, and when it may be read again (`next`, set once the read has settled). */
let kept: { file: Promise<IpcRead>; next: number } | null = null;
/** The file is read again after this long. */
const STALE = 6 * 3_600_000;
/** A read that gave nothing is not tried again before this long. */
const RETRY = 60_000;

async function readOne(url: string, fetcher: typeof fetch): Promise<IpcRead> {
  const answer = await fetcher(url, { signal: AbortSignal.timeout(PATIENCE) }).catch(() => null);
  if (!answer?.ok) return answer?.status === 404 ? "absent" : "failed";
  const body: unknown = await answer.json().catch(() => null);
  return plausibleIpc(body) ? body : "failed";
}

/**
 * The newest file: the newest release's on jsDelivr (`@2`), then the repository's `main` when that one failed, is not
 * plausible or lags (its `to` is before `ipcDue`), the newer of the two when both lag; this version's own copy only
 * when neither gave a file.
 */
async function readNewest(fetcher: typeof fetch): Promise<IpcRead> {
  const due = ipcDue();
  let best: IpcFile | null = null;
  let absent = true;
  for (const url of floatingIpcUrls()) {
    const read = await readOne(url, fetcher);
    if (typeof read === "object") {
      if (!best || read.to > best.to) best = read;
      if (best.to >= due) return best;
    } else if (read === "failed") absent = false;
  }
  if (best) return best;
  for (const url of ipcUrls()) {
    const read = await readOne(url, fetcher);
    if (typeof read === "object") return read;
    if (read === "failed") absent = false;
  }
  return absent ? "absent" : "failed";
}

function readAgain(fetcher: typeof fetch, had: IpcFile | null): Promise<IpcRead> {
  const entry = { next: Number.POSITIVE_INFINITY, file: Promise.resolve<IpcRead>("failed") };
  entry.file = readNewest(fetcher).catch((): IpcRead => "failed").then((read) => {
    const answered = typeof read === "object";
    entry.next = Date.now() + (answered ? STALE : RETRY);
    return answered ? read : had ?? read;
  });
  kept = entry;
  return entry.file;
}

/**
 * The IPC's file, as kept in memory: read again STALE after it was read, or RETRY after a read that gave nothing (which
 * keeps the file it had). Both are timed from when the read settles. Every answer is taken from one file.
 */
export async function ipcFile(fetcher: typeof fetch = (...a) => fetch(...a)): Promise<IpcRead> {
  let entry = kept;
  while (entry) {
    const file = await entry.file;
    if (kept !== entry) {
      // Read again by another call while this one waited: that read is the one to look at.
      entry = kept;
      continue;
    }
    if (Date.now() < entry.next) return file;
    return readAgain(fetcher, typeof file === "object" ? file : null);
  }
  return readAgain(fetcher, null);
}

/** Forgets the file read (a test's). */
export const forgetIpc = () => {
  kept = null;
};
