/**
 * Uruguay's official inflation: `data/ipc.json`, the Índice de Precios del Consumo (IPC) of the Instituto Nacional de
 * Estadística (INE), base October 2022 = 100, every month since July 1937, with INE's monthly, year-to-date and
 * 12-month changes. It ships in the npm package and is what every client reads, so at run time nothing asks INE.
 *
 *   node scripts/ipc.ts            # reads INE's sheet and adds the months it has and the file doesn't
 *   node scripts/ipc.ts --revise   # … and takes INE's changes to months already kept, naming them
 *   node scripts/ipc.ts --golden   # writes test/ipc-golden.json from data/ipc.json (INE is not read)
 *
 * INE's series is public, and its only condition is naming the source, which the file does. It is read from the
 * workbook INE publishes, sheet `IPC_Cua 2.0`: a ZIP of XML, read here with node:zlib and a few patterns, no
 * dependency. Only the values INE keeps in columns A to E are read (the month, the index and the three changes); the
 * columns after them are INE's own formulas. The index is kept as INE stores it; the changes are rounded to 2
 * decimals, as INE publishes them. The file names no read time, so it changes only when the figures do.
 *
 * Nothing is written when the sheet is not what it was: its titles, its header or its footer; a month missing or out of
 * order from July 1937; October 2022 not 100; a change more than 0.01 points from what the index says (INE's changes
 * are its own figures, which differ from the index's by up to about 0.0074); a newest month that is not last month or
 * the one before (Montevideo time); or, without `--revise`, a month already kept that INE now gives otherwise (named,
 * and the exit code is not 0). It prints what it did: the newest month, how many it added, the months it revised and
 * whether the file changed. Run by `.github/workflows/archive.yml` from the 3rd to the 8th of each month, which
 * publishes the package when it gained a month.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { crc32, inflateRawSync } from "node:zlib";

const ROOT = new URL("../", import.meta.url);
export const FILE = "data/ipc.json";
export const GOLDEN = "test/ipc-golden.json";

/** INE's workbook, and the sheet in it. */
export const XLSX =
  "https://www5.ine.gub.uy/documents/Estad%C3%ADsticasecon%C3%B3micas/SERIES%20Y%20OTROS/IPC/Base%20Octubre%202022=100/IPC%20gral%20y%20variaciones_base%202022.xlsx";
const SHEET = "IPC_Cua 2.0";

export const FROM = "1937-07";
export const BASE = "2022-10";

/** A month: its index, and INE's monthly, year-to-date and 12-month changes (null where INE gives none). */
export type Entry = [number, number | null, number | null, number | null];

export interface IpcFile {
  series: "IPC";
  base: string;
  from: string;
  to: string;
  fields: string[];
  source: { label: string; href: string; file: string };
  changes: string;
  months: Record<string, Entry>;
}

const HEAD = {
  series: "IPC",
  base: BASE,
  from: FROM,
  fields: ["index", "monthly", "yearToDate", "twelveMonths"],
  source: {
    label: "Instituto Nacional de Estadística (INE)",
    href: "https://www.gub.uy/instituto-nacional-estadistica/indice-precios-consumo",
    file: XLSX,
  },
  changes:
    "INE's sheet IPC_Cua 2.0 copied to JSON: the index as INE stores it; the monthly, year-to-date and 12-month changes rounded to 2 decimals, as INE publishes them",
} as const;

/** What the sheet must say where: its titles, its header, and the footer under the last month. */
const TITLES: Record<string, string> = {
  A1: "Índice de Precios del Consumo",
  A4: "Base Octubre 2022 = 100",
  A8: "Mes y año",
  B8: "Índice",
  C8: "Mensual",
  D8: "Acum. año",
  E8: "Acum.12 meses",
  F8: "Trimestre",
  G8: "Cuatrimestre",
  H8: "Semestre",
};
const FOOTER = "Fuente: Instituto Nacional de Estadística (INE).";
const FIRST_ROW = 11;

class Refused extends Error {}
const refuse = (why: string): never => {
  throw new Refused(why);
};

// ZIP: the central directory says where each entry is; an entry is stored or deflated.

/** The workbook's entries, by name, inflated. */
export function unzip(zip: Buffer): Map<string, Buffer> {
  let end = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 22 - 65_535); i--) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) refuse("not a ZIP: no end of central directory");
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const out = new Map<string, Buffer>();
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(at) !== 0x02014b50) refuse("a broken central directory");
    const method = zip.readUInt16LE(at + 10);
    const crc = zip.readUInt32LE(at + 16);
    const packed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const extraLength = zip.readUInt16LE(at + 30);
    const commentLength = zip.readUInt16LE(at + 32);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + extraLength + commentLength;
    if (packed === 0xffffffff || local === 0xffffffff) refuse(`${name}: ZIP64`);
    if (zip.readUInt32LE(local) !== 0x04034b50) refuse(`${name}: a broken local header`);
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(start, start + packed);
    const data = method === 0 ? Buffer.from(raw) : method === 8 ? inflateRawSync(raw) : refuse(`${name}: compression ${method}`);
    if (data.length !== size || crc32(data) !== crc) refuse(`${name}: not what the ZIP says it is`);
    out.set(name, data);
  }
  return out;
}

// XML: the few things read from it, with patterns.

const decode = (s: string) =>
  s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(amp|lt|gt|quot|apos));/gi, (_, hex: string, dec: string, named: string) =>
    hex ? String.fromCodePoint(parseInt(hex, 16)) : dec ? String.fromCodePoint(Number(dec)) : { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[named.toLowerCase()]!,
  );

/** A tag's attributes, by local name (`r:id` is `id`). */
const attributes = (tag: string): Record<string, string> =>
  Object.fromEntries([...tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map((m) => [m[1]!.replace(/^.*:/, ""), decode(m[2] ?? m[3]!)]));

/** The text of an `<si>` or `<is>`: its runs' `<t>`, without the phonetic ones. */
const text = (xml: string) =>
  [...xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, "").matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => decode(m[1]!)).join("");

/** One-spaced and trimmed, as a title is compared. */
const plain = (s: string) => s.replace(/\s+/g, " ").trim();

/** A cell: a number, a text, or nothing. */
type Cell = number | string | null;

/** The sheet named `SHEET`, found through the workbook and its relationships: its cells, by row and column. */
export function sheet(files: Map<string, Buffer>): { rows: Map<number, Map<string, Cell>>; date1904: boolean } {
  const file = (name: string) => files.get(name)?.toString("utf8") ?? refuse(`no ${name} in the workbook`);
  const workbook = file("xl/workbook.xml");
  const date1904 = /<workbookPr\b[^>]*\bdate1904\s*=\s*"(?:1|true)"/.test(workbook);
  const sheets = [...workbook.matchAll(/<sheet\b[^>]*>/g)].map((m) => attributes(m[0]));
  const id = sheets.find((s) => s.name === SHEET)?.id ?? refuse(`no sheet ${SHEET}: ${sheets.map((s) => s.name).join(", ")}`);
  const relations = [...file("xl/_rels/workbook.xml.rels").matchAll(/<Relationship\b[^>]*>/g)].map((m) => attributes(m[0]));
  const path = (target: string) => (target.startsWith("/") ? target.slice(1) : `xl/${target}`);
  const target = relations.find((r) => r.Id === id)?.Target ?? refuse(`no relationship ${id}`);
  const strings = relations.find((r) => r.Type?.endsWith("/sharedStrings"));
  const shared = strings ? [...file(path(strings.Target!)).matchAll(/<si>([\s\S]*?)<\/si>/g)].map((m) => text(m[1]!)) : [];

  const rows = new Map<number, Map<string, Cell>>();
  for (const row of file(path(target)).matchAll(/<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g)) {
    const r = Number(attributes(row[1]!).r);
    if (!Number.isInteger(r) || rows.has(r)) refuse(`a row numbered ${attributes(row[1]!).r}`);
    const cells = new Map<string, Cell>();
    for (const c of (row[2] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const a = attributes(c[1]!);
      const ref = /^([A-Z]+)(\d+)$/.exec(a.r ?? "") ?? refuse(`a cell without its place in row ${r}`);
      if (Number(ref[2]) !== r) refuse(`cell ${a.r} in row ${r}`);
      const body = c[2] ?? "";
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let value: Cell = null;
      if (a.t === "inlineStr") value = text(/<is>([\s\S]*?)<\/is>/.exec(body)?.[1] ?? "");
      else if (v === undefined) value = null;
      else if (a.t === "s") value = shared[Number(v)] ?? refuse(`cell ${a.r}: shared string ${v}`);
      else if (a.t === "str") value = decode(v);
      else if (a.t === undefined || a.t === "n") value = Number.isFinite(Number(v)) && v.trim() !== "" ? Number(v) : refuse(`cell ${a.r}: ${v}`);
      else refuse(`cell ${a.r}: a ${a.t}`);
      cells.set(ref[1]!, value);
    }
    rows.set(r, cells);
  }
  return { rows, date1904 };
}

// Months.

const ordinal = (month: string) => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
const month = (n: number) => `${Math.floor(n / 12)}-${String((n % 12) + 1).padStart(2, "0")}`;
/** This month, in Montevideo. */
const thisMonth = () => {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: "America/Montevideo", year: "numeric", month: "2-digit" })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}`;
};

/** A change as INE publishes it: 2 decimals, half away from zero (as Excel's ROUND), never -0. */
const round = (x: number | null) => (x === null ? null : Number(x.toFixed(2)) + 0);

/** INE's months from the sheet, every check done: the months at full precision, as INE keeps them. */
export function months(files: Map<string, Buffer>): Map<string, Entry> {
  const { rows, date1904 } = sheet(files);
  for (const [ref, want] of Object.entries(TITLES)) {
    const got = rows.get(Number(ref.slice(1)))?.get(ref[0]!);
    if (typeof got !== "string" || plain(got) !== want) refuse(`${ref} says ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
  }
  const epoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const out = new Map<string, Entry>();
  let footer = 0;
  for (const r of [...rows.keys()].filter((r) => r >= FIRST_ROW).sort((a, b) => a - b)) {
    const cells = rows.get(r)!;
    const [a, b, c, d, e] = ["A", "B", "C", "D", "E"].map((col) => cells.get(col) ?? null);
    if (a === null && b === null && c === null && d === null && e === null) continue;
    if (footer) refuse(`row ${r} after the footer`);
    if (typeof a === "string" && plain(a) === FOOTER && b === null && c === null && d === null && e === null) {
      footer = r;
      continue;
    }
    if (typeof a !== "number" || !Number.isInteger(a)) refuse(`row ${r}: A is ${JSON.stringify(a)}, not a date`);
    const day = new Date(epoch + (a as number) * 86_400_000).toISOString().slice(0, 10);
    if (!day.endsWith("-01")) refuse(`row ${r}: ${day} is not a month's first day`);
    const m = day.slice(0, 7);
    const expected = out.size ? month(ordinal([...out.keys()].at(-1)!) + 1) : FROM;
    if (m !== expected) refuse(`row ${r}: ${m} where ${expected} was due`);
    if (typeof b !== "number" || !(b > 0)) refuse(`${m}: the index is ${JSON.stringify(b)}`);
    for (const x of [c, d, e]) if (x !== null && typeof x !== "number") refuse(`${m}: a change is ${JSON.stringify(x)}`);
    out.set(m, [b as number, c as number | null, d as number | null, e as number | null]);
  }
  if (!footer) refuse(`no footer ${JSON.stringify(FOOTER)}`);
  if (!out.size) refuse("no months");

  const base = out.get(BASE)?.[0];
  if (base === undefined || Math.abs(base - 100) > 1e-9) refuse(`${BASE} is ${base}, not 100`);
  for (const [m, [index, monthly, ytd, twelve]] of out) {
    const january = ordinal(m) - (ordinal(m) % 12);
    for (const [what, change, back] of [["monthly", monthly, 1], ["year-to-date", ytd, ordinal(m) - january + 1], ["12-month", twelve, 12]] as const) {
      if (change === null) continue;
      const before = out.get(month(ordinal(m) - back))?.[0] ?? refuse(`${m}: a ${what} change with no month ${back} before`);
      const ratio = (index / before - 1) * 100;
      if (!(Math.abs(change - ratio) <= 0.01)) refuse(`${m}: INE's ${what} change ${change} is not the index's ${ratio}`);
    }
  }
  const newest = [...out.keys()].at(-1)!;
  const now = ordinal(thisMonth());
  if (ordinal(newest) !== now - 1 && ordinal(newest) !== now - 2) refuse(`the newest month is ${newest}, in ${thisMonth()}`);
  return out;
}

/** The file: the months in order, the index as read, the changes rounded once. */
export function ipcFile(read: Map<string, Entry>): IpcFile {
  const keys = [...read.keys()];
  const months = Object.fromEntries(keys.map((m) => {
    const [index, monthly, ytd, twelve] = read.get(m)!;
    return [m, [index, round(monthly), round(ytd), round(twelve)] as Entry];
  }));
  return { series: HEAD.series, base: HEAD.base, from: keys[0]!, to: keys.at(-1)!, fields: [...HEAD.fields], source: { ...HEAD.source }, changes: HEAD.changes, months };
}

/** JSON with a line per month, so a change reads as the month it is in. */
export function format(file: IpcFile): string {
  const { months, ...head } = file;
  const lines = Object.entries(head).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`);
  const rows = Object.entries(months).map(([m, e]) => `    ${JSON.stringify(m)}: ${JSON.stringify(e)}`);
  return `{\n${lines.join("\n")}\n  "months": {\n${rows.join(",\n")}\n  }\n}\n`;
}

const read = (file: string): string | null => {
  try {
    return readFileSync(new URL(file, ROOT), "utf8");
  } catch {
    return null;
  }
};

/** Reads INE's workbook and writes the file when its figures changed: what it added, and the kept months INE changed. */
export async function run({ revise = false } = {}): Promise<{ to: string; added: number; revised: string[]; written: boolean }> {
  const response = await fetch(XLSX, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) refuse(`INE answers ${response.status} for its workbook`);
  const next = ipcFile(months(unzip(Buffer.from(await response.arrayBuffer()))));
  const before = read(FILE);
  const kept: Record<string, Entry> = before ? (JSON.parse(before) as IpcFile).months : {};
  const revised = Object.keys(kept).filter((m) => JSON.stringify(kept[m]) !== JSON.stringify(next.months[m]));
  const added = Object.keys(next.months).filter((m) => !(m in kept));
  if (revised.length && !revise) refuse(`INE changed months already kept: ${revised.join(", ")}. Run with --revise to take them`);
  const text = format(next);
  const written = text !== before;
  if (written) writeFileSync(new URL(FILE, ROOT), text);
  return { to: next.to, added: added.length, revised, written };
}

/**
 * test/ipc-golden.json: three stretches of the file, frozen in it, and what the JavaScript helpers answer to each call
 * `test/ipc-golden.ts` asks of them, which the Swift and Kotlin tests ask their own and must answer alike, to the bit.
 * Written as this file is, a month per line, and a call per line.
 */
export async function golden(file: IpcFile): Promise<string> {
  const { golden } = await import("../test/ipc-golden.ts");
  const { files, cases } = golden(file as unknown as Parameters<typeof golden>[0]);
  const nested = (f: unknown) => format(f as IpcFile).trimEnd().replaceAll("\n", "\n    ");
  return `{\n  "files": {\n    "early": ${nested(files.early)},\n    "recent": ${nested(files.recent)},\n    "leap": ${nested(files.leap)}\n  },\n  "cases": [\n${
    cases.map((c) => `    ${JSON.stringify(c)}`).join(",\n")
  }\n  ]\n}\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.includes("--golden")) {
      const file = JSON.parse(read(FILE) ?? refuse(`no ${FILE}`)) as IpcFile;
      writeFileSync(new URL(GOLDEN, ROOT), await golden(file));
      console.log(JSON.stringify({ golden: GOLDEN, from: file.from, to: file.to }));
    } else {
      console.log(JSON.stringify(await run({ revise: process.argv.includes("--revise") })));
    }
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    console.error(`refused: ${e.message}`);
    process.exit(1);
  }
}
