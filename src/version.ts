/**
 * This package's version, as package.json has it. It says which copy of the market's archive the server and the
 * direct client read (`archiveUrls`): the one this version shipped, at `exchange-rates-uy@<version>` on npm and the tag
 * `v<version>` on GitHub, never a newer one that nobody here has read.
 *
 * Written by `scripts/version.ts`, which `npm version` runs (a release, the archive's monthly workflow), together with
 * the Swift and Kotlin clients' copies; `npm test` fails when any of them disagrees with package.json.
 */
export const VERSION = "1.8.2";
