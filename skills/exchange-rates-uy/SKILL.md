---
name: exchange-rates-uy
description: Add Uruguay's exchange rates to a project with the exchange-rates-uy package (the BCU's official rate on a server with an API, a page and a panel, any pair; the market rate read by its clients), or read them from an app with its JavaScript, Swift or Kotlin client. Also Uruguay's inflation (INE's IPC, monthly since 1937) and amounts adjusted by it. Use when the user needs Uruguayan peso rates, the BCU's rates, currency conversion in UYU, rate history, or Uruguay's inflation.
---

# exchange-rates-uy

Uruguay's exchange rates on the project's own backend: the official rate (Banco Central del Uruguay, buying and
selling, every working day), and the market rate (ExchangeRate-API: every currency, every day, its past since March 2024
from the archive the package ships), which only the clients read: its terms let no server hand it on. And Uruguay's
inflation, INE's IPC, which the package ships and its clients read. No API keys, zero dependencies. The full manual is the package's README:
`node_modules/exchange-rates-uy/README.md`, or https://whitebear.io/en/oss/exchange-rates-uy/docs. Read the section you
need there before writing code.

## First decide: a server, or a client alone

- **A server** keeps the bank's history and the chosen pairs. It does not serve the market. Run it with
  `npx exchange-rates-uy serve` (Node, SQLite file), Docker, `exchange-rates-uy/worker` (Cloudflare D1),
  `exchange-rates-uy/lambda`, or `createExchangeRates(…).fetch` anywhere that takes a `Request → Response`
  (Supabase Edge Functions, Vercel, Deno, Bun). Databases: `exchange-rates-uy/sqlite`, `/postgres`, `/d1`.
- **A client alone** (`createRatesClient({ pairs })` with no `baseUrl`) reads the BCU itself. It can't read the BCU
  from a web page (the bank allows no other site), so a browser app needs a server.
- **Either way the client reads the market itself** (ExchangeRate-API today, the archive for a day gone by). Never
  proxy ExchangeRate-API through a server or an API of the project's own: its terms forbid handing its figures on.

## Clients

| Platform | Install |
| --- | --- |
| JS and TS (Deno, Node, Workers, browsers) | `exchange-rates-uy/client`: `createRatesClient({ baseUrl, key })` |
| iOS, macOS | Swift Package Manager, `https://github.com/guillecura/exchange-rates-uy`: `RatesClient(baseURL:key:)` |
| Android, JVM | JitPack `com.github.guillecura:exchange-rates-uy:<tag>`: `RatesClient(url, key = …)` |

Calls are the same everywhere: `official`, `market`, `pairs`, `currencies`, `history`, `convert`, and the IPC's `ipc`,
`ipcHistory`, `adjust`.

## Inflation (IPC)

Uruguay's official inflation: the IPC of the Instituto Nacional de Estadística (INE), base October 2022 = 100, every
month since July 1937 (source: Instituto Nacional de Estadística (INE)). The package ships it (`data/ipc.json`, a new
month each month) and every client reads it itself, with a server or without one; a server keeps none of it. Months are
`YYYY-MM`.

- `ipc(month?)`: a month's `index` and INE's `monthly`, `yearToDate` and `twelveMonths` changes, in percent (the
  newest month by default; a month not out yet answers the newest, and `month` says which).
- `ipcHistory({ from?, to? })`: month by month, both included (the 12 months up to the newest by default).
- `adjust({ amount, from, to? })`: an amount of `from`'s pesos in `to`'s (the newest by default): `factor` (the index
  of `to` over `from`'s), `inflation` (`(factor - 1) * 100`) and `result` (`amount * factor`).
- `uiAhead(file, days)`: the Unidad Indexada of the days the IPC already settles past the bank's last (`days`: the
  bank's UI as `{ day, value }`, a 5th among them), oldest first; none when there is no 5th or the file lacks the
  month needed. From the 6th of a month to the 5th of the next the UI moves by the month before's `monthly` (INE's
  change, two decimals), compounded daily from the 5th and rounded to four decimals (Ley 17.761).
- Swift: `ipc(month:)`, `ipcHistory(from:to:)`, `adjust(_:from:to:)`. Kotlin: `ipc(month)`, `ipcHistory(from, to)`,
  `adjust(amount, from, to)`. Without a client: `ipcFile`, `ipcOn`, `ipcBetween`, `ipcFactor`, `adjustBy`, `uiAhead`
  from `exchange-rates-uy`; Swift and Kotlin have `uiAhead` and `UiDay` too.

For a month's official inflation show `ipc`'s changes (INE's own); `adjust`'s `inflation` is the index's ratio and may
differ in the second decimal. Amounts before March 1993 were nuevos pesos and before July 1975 old pesos (a thousand to
the next each): the factor carries prices, not the unit. Between two days, not months, use the bank's `UI/UYU` history
(the Unidad Indexada, every calendar day; on a server keep `UI` first), never `official()`, which answers the last
working day.

The BCU's units of account are currencies like the rest: `UI` (Unidad Indexada), `UP` (Unidad Previsional) and `UR`
(Unidad Reajustable). The bank publishes them every calendar day, so `UI/UYU` has weekends in its history; the official
answer for a day is still the bank's last working day.

A currency's name (ten languages, the nearest for another, else English), mark (the peso's `$`, `US$`, `R$`, `€`) and
decimals come from locale-atlas, copied into the package: the same from the server's `/api/currencies?lang=` and every
client's `currencies(lang)`, and from five synchronous, offline lookups, `currencyName`, `currencySymbol` (a non-empty
mark of the app's own wins), `currencyPlaces`, `isKnownCurrency` and `currencyLanguage`: in `exchange-rates-uy/money`,
and under the same names in Swift (`import ExchangeRatesUY`; `currencyName("UYU", locale: "es-UY")`) and Kotlin
(`import uy.exchangerates.currencyName`; `Money.currencyName` from Java). A formatter, list or widget calls those, with
no client and no network; don't build them again with the platform's `Intl` or `Locale`, which answer otherwise.

## Rules

- The server's options come from the environment: `ADMIN_TOKEN` (the panel at `/admin`), `RATES_CURRENCIES`,
  `RATES_PAIRS`, `RATES_OFFICIAL_HOURS`, `RATES_TIMEZONE`, `CRON_SECRET`. Keep tokens in
  secrets, never in code.
- A key in a phone app can be read out of the binary: it only says which app is asking. Give each app its own.
- When showing the market's figures, keep `market.credit` beside them, on every screen that shows them, as the
  source's terms ask. An app that must not show a credit uses the official rate only and never reads the market.
- Money formatting in Spanish: `money` and `rate` from `exchange-rates-uy/money`.
