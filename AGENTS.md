# exchange-rates-uy: notes for agents working on this repository

Uruguay's exchange rates on your own backend: the BCU's official rate on a server with an API, a page and a panel, and
clients for JavaScript, Swift and Kotlin that also read the market's (ExchangeRate-API) themselves. The README is the
manual and the docs at https://whitebear.io/en/oss/exchange-rates-uy/docs are built from it at each release tag: keep it
true whenever code changes.

## Layout

- `src/rates/`: the sources (`bcu.ts`, `market.ts`, `ipc.ts`), the arithmetic (`convert.ts`), money formatting, time.
- `src/rates/atlas.ts`, the Swift and Kotlin clients' `Atlas` files and `test/golden.json`: the currencies' names, marks
  and places, copied from locale-atlas (a devDependency) by `scripts/atlas.ts`. Never edit them by hand.
- `src/server/`: `createExchangeRates`: the API, the page and panel (`ui.ts`), the series, and the SQL (`sql.ts`,
  `store.ts`). `src/stores/`: SQLite, Postgres and D1.
- `src/node.ts`, `worker.ts`, `lambda.ts`, `cli.ts`: where it runs. `src/client.ts`, `direct.ts`: the JS client, with a
  server or alone. `clients/swift`, `clients/kotlin`: the apps'.
- `data/market/`: the market's archive, one JSON file per month, built from CC0 data by `scripts/archive.ts` and
  extended every day on `main` by `.github/workflows/archive.yml` (no release; npm gets it monthly). The clients read
  `main` first for a day their version lacks, then `@2`. Never add a third party's tables to it.
- `data/ipc.json`: INE's IPC, every month since 1937-07, copied from INE's spreadsheet by `scripts/ipc.ts`
  (`npm run ipc`) and extended every month by the same workflow; `test/ipc-golden.json` (`npm run ipc -- --golden`) is
  what the JavaScript, Swift and Kotlin arithmetic must answer. Never edit them by hand.
- `skills/exchange-rates-uy/SKILL.md`: the skill users copy into their projects.

## Rules

- Zero runtime dependencies; Node 22.13+, Deno, Bun, Workers, Lambda.
- The server never reads or serves ExchangeRate-API (2.0): its terms forbid handing its figures on. The market is read
  by the clients (`src/direct.ts` `marketReader`, and the Swift and Kotlin `Direct`) and by the page in the browser.
- The version lives in several files; `npm version` writes them all (`scripts/version.ts`) and `npm test` fails when
  one disagrees. Never edit a copy by hand.
- The server and every client compute the same numbers: a change to the arithmetic goes in `src/rates/` and in the
  Swift and Kotlin clients, with tests in each.
- Currencies are named, marked and placed by locale-atlas's copy, never by a platform's `Intl`, `Locale` or
  `java.util.Currency`. After `npm update locale-atlas`, `node scripts/atlas.ts` copies it again; `npm test` fails when
  a copy is not package-lock.json's locale-atlas. A change to how the tables are read goes in `src/rates/money.ts` and
  the Swift and Kotlin `Currencies` together: `test/golden.json` is what all three must answer. Each function of
  `exchange-rates-uy/money` that names, marks or places a currency has a public twin of the same name in the Swift and
  Kotlin clients' `Money` files: add or change one, and the other two with it.

## Check

```sh
npm test && npm run typecheck && npm run build
swift test
cd clients/kotlin && ./gradlew test
```

Releases come from the archive's workflow (monthly, by hand, or a pushed tag), run by the maintainers only (README,
Develop).
