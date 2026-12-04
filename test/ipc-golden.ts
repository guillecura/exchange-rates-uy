/**
 * test/ipc-golden.json: what the JavaScript IPC helpers (`src/rates/ipc.ts`) answer, which the Swift and Kotlin tests ask
 * their own and must answer alike, double for double (they compare bit patterns).
 *
 * Its two files are frozen slices of `data/ipc.json` (`early`, 1937-07 to 1939-12; `recent`, 2019-01 to the newest month
 * when it was written), so the golden file does not change when the IPC gains a month: `node scripts/ipc.ts --golden`
 * writes it again only when the arithmetic changes, and `test/ipc.test.ts` fails when what it says is not what the
 * helpers answer.
 */
import { adjustBy, ipcBetween, ipcFactor, ipcOn, type IpcFile } from "../src/rates/ipc.ts";
import { RatesError } from "../src/rates/types.ts";

export type GoldenFiles = { early: IpcFile; recent: IpcFile };
export type GoldenCase = {
  fn: "ipcOn" | "ipcBetween" | "ipcFactor" | "adjustBy";
  file: keyof GoldenFiles;
  args: { month?: string; from?: string; to?: string; amount?: number };
  answer?: unknown;
  error?: "range" | "404";
};

/** `file`'s months from `from` to `to`, as a file of their own. */
export function slice(file: IpcFile, from: string, to: string): IpcFile {
  const months = Object.fromEntries(Object.entries(file.months).filter(([m]) => m >= from && m <= to));
  return { ...file, from, to, months };
}

/** The calls asked, without their answers. */
function asked(files: GoldenFiles): Omit<GoldenCase, "answer" | "error">[] {
  const newest = files.recent.to;
  const on = (file: keyof GoldenFiles, month: string) => ({ fn: "ipcOn" as const, file, args: { month } });
  const between = (file: keyof GoldenFiles, from: string, to: string) => ({ fn: "ipcBetween" as const, file, args: { from, to } });
  const factor = (file: keyof GoldenFiles, from: string, to: string) => ({ fn: "ipcFactor" as const, file, args: { from, to } });
  const adjust = (file: keyof GoldenFiles, amount: number, from: string, to?: string) =>
    ({ fn: "adjustBy" as const, file, args: to === undefined ? { amount, from } : { amount, from, to } });
  return [
    on("early", "1937-07"), on("early", "1938-07"), on("early", "1939-12"), on("early", "1950-01"),
    on("recent", "2019-01"), on("recent", "2022-10"), on("recent", "2022-12"), on("recent", "2024-03"), on("recent", newest),
    on("recent", "2099-01"),
    on("recent", "1937-06"), on("recent", "2010-01"),
    on("recent", "2024-3"), on("recent", "2024-03-01"), on("recent", "2024-13"), on("recent", "2024-00"), on("recent", "24-03"),

    between("early", "1937-07", "1938-06"), between("recent", "2022-08", "2023-01"), between("recent", "2026-06", "2030-01"),
    between("recent", "2024-03", "2024-03"),
    between("recent", "2099-01", "2099-06"), between("early", "1937-01", "1937-12"), between("recent", "2024-1", "2024-06"),
    between("recent", "2024-01", "2024-06-30"),

    factor("early", "1937-07", "1939-12"), factor("recent", "2019-01", newest), factor("recent", "2022-10", "2023-10"),
    factor("recent", "2022-12", "2021-12"), factor("recent", newest, "2019-01"), factor("recent", "2024-03", "2024-03"),
    factor("recent", "2025-11", "2030-01"),
    factor("recent", "2099-01", "2099-02"), factor("recent", "2018-12", "2020-01"), factor("recent", "2024-03-01", "2025-03"),

    adjust("recent", 0, "2019-01", newest), adjust("recent", 1, "2019-01", newest), adjust("recent", 1234.56, "2019-01", newest),
    adjust("recent", 1e9, "2019-01", newest), adjust("recent", -250, "2020-06", "2025-06"), adjust("recent", 1234.56, "2020-06"),
    adjust("recent", 1000, "2023-04", "2031-01"), adjust("recent", 1234.56, newest, "2019-01"), adjust("recent", 0.1, "2022-10", "2022-10"),
    adjust("early", 100, "1937-07", "1939-12"), adjust("early", 1e9, "1939-12", "1937-07"),
    adjust("recent", 1, "2099-01"), adjust("early", 1, "1937-06", "1938-01"), adjust("recent", 1, "2024-03", "2026/11"),
  ];
}

/** What the JavaScript helpers answer to each call: the answer, or the kind of error. */
export function goldenCases(files: GoldenFiles): GoldenCase[] {
  return asked(files).map((c) => {
    const file = files[c.file];
    const { month, from = "", to, amount = 0 } = c.args;
    try {
      const answer = c.fn === "ipcOn" ? ipcOn(file, month)
        : c.fn === "ipcBetween" ? ipcBetween(file, from, to)
        : c.fn === "ipcFactor" ? ipcFactor(file, from, to)
        : adjustBy(file, amount, from, to);
      return { ...c, answer };
    } catch (e) {
      if (e instanceof RangeError) return { ...c, error: "range" };
      if (e instanceof RatesError && e.status === 404) return { ...c, error: "404" };
      throw e;
    }
  });
}

/** The golden file, from `data/ipc.json` as read (scripts/ipc.ts --golden). */
export function golden(file: IpcFile): { files: GoldenFiles; cases: GoldenCase[] } {
  const files = { early: slice(file, "1937-07", "1939-12"), recent: slice(file, "2019-01", file.to) };
  return { files, cases: goldenCases(files) };
}
