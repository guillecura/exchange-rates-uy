/**
 * The package's version is package.json's, and this writes it everywhere else it is kept, so a release bumps one
 * number. `npm version` runs it (the `version` script) right after it bumps package.json, which is how both a release
 * by hand and the archive's workflow do it:
 *
 *   npm version minor                          # x.y.z → x.(y+1).0 everywhere, committed and tagged v<version>
 *   npm version patch --no-git-tag-version     # … left uncommitted (the archive's workflow commits it itself)
 *   node scripts/version.ts                    # writes package.json's version again, if one was edited by hand
 *
 * The copies matter: the server and every client read the market's archive at their own version
 * (`exchange-rates-uy@<version>` on npm, the tag `v<version>` on GitHub), so each must say the version it ships in.
 * The README names it in full wherever it shows the package's address (`exchange-rates-uy@2.5.0`, never a floating
 * `@2`). `test/version.test.ts` fails when any of them disagrees with package.json.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = new URL("../", import.meta.url);

/** Each file that keeps a copy of the version, and where in it: the version is the pattern's first group. */
export const COPIES: readonly { file: string; pattern: RegExp }[] = [
  { file: "src/version.ts", pattern: /export const VERSION = "([^"]+)"/ },
  { file: "clients/swift/Sources/ExchangeRatesUY/Version.swift", pattern: /static let version = "([^"]+)"/ },
  { file: "clients/kotlin/src/main/kotlin/uy/exchangerates/Version.kt", pattern: /const val PACKAGE_VERSION = "([^"]+)"/ },
  { file: "clients/kotlin/build.gradle.kts", pattern: /^version = "([^"]+)"/m },
  { file: "Package.swift", pattern: /exchange-rates-uy", from: "([^"]+)"/ },
  { file: "README.md", pattern: /exchange-rates-uy(?::v|@)([0-9][0-9A-Za-z.-]*)/ },
];

/** package.json's version. */
export const packageVersion = (): string => (JSON.parse(readFileSync(new URL("package.json", ROOT), "utf8")) as { version: string }).version;

/** The pattern at every place it matches, not only the first. */
const everywhere = (pattern: RegExp) => new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`);

/** The version each copy says, by file: null where the pattern is not found, each version it says where they differ. */
export function copies(): Record<string, string | null> {
  return Object.fromEntries(
    COPIES.map(({ file, pattern }) => {
      const says = [...new Set([...readFileSync(new URL(file, ROOT), "utf8").matchAll(everywhere(pattern))].map((m) => m[1]))];
      return [file, says.length ? says.join(", ") : null];
    }),
  );
}

/** Writes `version` into every copy; answers the files it changed. Throws when a copy's pattern is not found. */
export function write(version: string): string[] {
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`not a version: ${version}`);
  const changed: string[] = [];
  for (const { file, pattern } of COPIES) {
    const url = new URL(file, ROOT);
    const text = readFileSync(url, "utf8");
    const found = [...text.matchAll(everywhere(pattern))];
    if (!found.length) throw new Error(`${file}: no version where scripts/version.ts looks for it (${pattern})`);
    if (found.every((m) => m[1] === version)) continue;
    writeFileSync(url, text.replace(everywhere(pattern), (whole, old: string) => whole.replace(old, version)));
    changed.push(file);
  }
  return changed;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const version = packageVersion();
  const changed = write(version);
  // Under `npm version`, what this wrote goes into the same commit as package.json.
  if (process.env.npm_lifecycle_event === "version") execFileSync("git", ["add", "--", ...COPIES.map((c) => c.file)], { cwd: fileURLToPath(ROOT) });
  console.log(JSON.stringify({ version, changed }));
}
