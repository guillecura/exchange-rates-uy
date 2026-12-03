# exchange-rates-uy: notes for agents working on this repository

Uruguay's exchange rates on your own backend: the BCU's official rate on a server with an API, a page and a panel, and
clients for JavaScript, Swift and Kotlin that also read the market's (ExchangeRate-API) themselves. The README is the
manual and the docs at https://whitebear.io/en/oss/exchange-rates-uy/docs are built from it at each release tag: keep it
true whenever code changes.

## Layout

- `src/rates/`: the sources (`bcu.ts`, `market.ts`), the arithmetic (`convert.ts`), money formatting, time.
- `src/server/`: `createExchangeRates`: the API, the page and panel (`ui.ts`), the series, and the SQL (`sql.ts`,
  `store.ts`). `src/stores/`: SQLite, Postgres and D1.
- `src/node.ts`, `worker.ts`, `lambda.ts`, `cli.ts`: where it runs. `src/client.ts`, `direct.ts`: the JS client, with a
  server or alone. `clients/swift`, `clients/kotlin`: the apps'.
- `data/market/`: the market's archive, one JSON file per month, built from CC0 data by `scripts/archive.ts` and
  extended every month by `.github/workflows/archive.yml`. Never add a third party's tables to it.
- `skills/exchange-rates-uy/SKILL.md`: the skill users copy into their projects.

## Rules

- Zero runtime dependencies; Node 22.13+, Deno, Bun, Workers, Lambda.
- The server never reads or serves ExchangeRate-API (2.0): its terms forbid handing its figures on. The market is read
  by the clients (`src/direct.ts` `marketReader`, and the Swift and Kotlin `Direct`) and by the page in the browser.
- The version lives in several files; `npm version` writes them all (`scripts/version.ts`) and `npm test` fails when
  one disagrees. Never edit a copy by hand.
- The server and every client compute the same numbers: a change to the arithmetic goes in `src/rates/` and in the
  Swift and Kotlin clients, with tests in each.

## Check

```sh
npm test && npm run typecheck && npm run build
swift test
cd clients/kotlin && ./gradlew test
```

Releases come from the archive's workflow (monthly, by hand, or a pushed tag), run by the maintainers only (README,
Develop).
