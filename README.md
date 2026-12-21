# exchange-rates-uy

<!-- header: whitebear.io leaves this block out of the docs, which have their own -->
<p align="center">
  <a href="https://whitebear.io/en/oss/exchange-rates-uy"><img src="https://whitebear.io/og/oss/exchange-rates-uy.en.png" alt="exchange-rates-uy: Uruguay's exchange rates on your own backend, the BCU's official rate and the market's" width="760"></a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/exchange-rates-uy"><img src="https://img.shields.io/npm/v/exchange-rates-uy?style=flat-square&color=111317&labelColor=111317" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/npm/l/exchange-rates-uy?style=flat-square&color=111317&labelColor=111317" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/dependencies-0-111317?style=flat-square&labelColor=111317" alt="zero dependencies">
</p>

<p align="center">
  <a href="https://whitebear.io/en/oss/exchange-rates-uy"><b>Website</b></a> ·
  <a href="https://whitebear.io/en/oss/exchange-rates-uy/docs"><b>Docs</b></a> ·
  <a href="https://www.npmjs.com/package/exchange-rates-uy"><b>npm</b></a> ·
  <a href="https://github.com/guillecura/exchange-rates-uy"><b>GitHub</b></a>
</p>
<!-- /header -->

**Uruguay's exchange rates, on your own backend.** The **official** rate (Banco Central del Uruguay: buying and selling, every working day), any pair between the currencies you choose, read on the schedule you choose, served by an API, a public page with a converter, and a panel to add currencies and pairs. And the **market** rate (ExchangeRate-API: every currency, every day; its past back to March 2024 from the archive this package ships), read by the clients themselves, since its terms let no server hand it on. And Uruguay's **inflation** (INE's IPC, every month since 1937), shipped in the package and read by the clients, to carry an amount from one month to another.

**Demo: [rates.whitebear.io](https://rates.whitebear.io)**, Whitebear's rates tool, running on this package.

```sh
npx exchange-rates-uy serve
# → http://localhost:8787 with the page, http://localhost:8787/api/pairs with the rates
```

No API keys and no accounts: every source is free and open. It brings no database and no host of its own: it runs on the ones you already have.

| Database | Adapter |
| --- | --- |
| SQLite (a file: `node:sqlite`, `better-sqlite3`, `bun:sqlite`) | `exchange-rates-uy/sqlite` |
| Postgres (Supabase, Neon, Vercel Postgres, RDS, Aurora, local, PGlite) | `exchange-rates-uy/postgres` |
| Cloudflare D1 | `exchange-rates-uy/d1` |

| Platform | How |
| --- | --- |
| Any server (Node 22.13+), Docker | `exchange-rates-uy/node`, `npx exchange-rates-uy serve`, the `Dockerfile` |
| Cloudflare Workers | `exchange-rates-uy/worker` |
| AWS Lambda | `exchange-rates-uy/lambda` |
| Vercel, Netlify, Deno, Bun, Supabase Edge Functions | `createExchangeRates(…).fetch` is a plain `Request → Response` |

## Contents

- [Why two sources](#why-two-sources)
- [What it does](#what-it-does)
- [Quick start](#quick-start): [Node](#on-any-server-with-node) · [Docker](#in-docker) · [Cloudflare](#on-cloudflare-workers) · [Supabase](#on-supabase) · [Vercel](#on-vercel) · [AWS Lambda](#on-aws-lambda) · [anything else](#anywhere-else)
- [Pairs and currencies](#pairs-and-currencies)
- [The schedule](#the-schedule)
- [The API](#the-api)
- [The panel](#the-panel)
- [Options](#options)
- [Connect an app](#connect-an-app)
- [The library](#the-library)
- [How it keeps the rates](#how-it-keeps-the-rates)
- [The market](#the-market)
- [Inflation (IPC)](#inflation-ipc)
- [With an AI agent](#with-an-ai-agent)
- [Credits](#credits)

## Why two sources

They answer two questions. The **official** rate is what an invoice, a tax return or any figure that has to agree with somebody outside is read against: the BCU publishes it once a working day, buying and selling, and nothing on a bank holiday. Its units of account (the Unidad Indexada, `UI`; the Unidad Previsional and the Unidad Reajustable) it publishes every calendar day: a pair like `UI/UYU` has weekends in its history, while the official answer for a day is always the bank's last working day, for the units as for the currencies. The **market** rate is what the rest of the world uses while the official one holds all day: one number for every currency, every day.

Neither replaces the other, and they are never averaged: an average of an official rate and a market one is a figure that is true nowhere.

## What it does

- **Reads the bank on a schedule**: at 10, 14 and 18 in Montevideo on working days by default, or whatever you set. Each slot is claimed in the database before it is read, so restarts, several instances or a late trigger never read twice, and a slot missed while the server was down is read on its next tick. Between slots, while the bank's owed day is not kept (today's from the last slot on, since the bank publishes a day once its market closes; before that, the last working day), each quarter hour it asks the bank its last close (a date, nothing written) and reads again when that is a day not kept: a slot that failed, or a day published late, comes in as soon as the bank has it, and a holiday costs a small question each quarter hour, not a read. When the bank doesn't answer that question it reads once an hour, and a read writes only the figures that changed.
- **Keeps what the bank said, as it said it**: its reading of each currency per day, with the dollar arbitrage it publishes.
- **Answers any pair**: what the bank published directly where it did, else a division through the peso with both spreads compounded, which is what going through it costs. A pair is computed when asked, so one added today has its history at once.
- **Serves an API** anybody may read from any origin, **a public page** with the pairs and a converter, and **a panel** to add currencies and pairs, retire, star and order them, read now, and load the bank's history back to 2018 or earlier.
- **Leaves the market to the clients**: the JavaScript, Swift and Kotlin clients read ExchangeRate-API themselves (and the page, in the browser), with a server or without one, and the market's past from the package's archive. Its terms let anybody use its figures, for money too, with its credit beside them, but let no product hand them on: a server that answered them would be one ([why](#the-market)).
- **Carries money through inflation**: INE's IPC, every month since July 1937, ships in the package ([`data/ipc.json`](data/ipc.json)) and gains INE's newest month on its own each month. Every client reads the newest release's copy and answers a month (`ipc`), a run of months (`ipcHistory`) and an amount of one month's pesos in another's (`adjust`). The server keeps none of it: no table, nothing for the ticks ([Inflation](#inflation-ipc)).
- **Writes rates the way people read them**: four digits that mean something (`40.08`, `0.0256`, `1592`), and money with its code, because `$` alone says nothing.

## Quick start

### On any server, with Node

```sh
ADMIN_TOKEN=a-long-secret npx exchange-rates-uy serve --port 8787 --database ./rates.db
```

The page is `/`, the API `/api`, the panel `/admin` (with `ADMIN_TOKEN`). The environment sets the rest: `RATES_CURRENCIES=USD,UYU,EUR`, `RATES_PAIRS=USD/UYU,EUR/UYU`, `RATES_OFFICIAL_HOURS=10,14,18`, `RATES_TIMEZONE`, `RATES_TITLE`, `RATES_LANG=es|en`, `CRON_SECRET`.

In code, on SQLite or on Postgres ([`examples/node`](examples/node)):

```ts
import { serve } from "exchange-rates-uy/node";
await serve({ port: 8787, database: "./rates.db", adminToken: process.env.ADMIN_TOKEN });

// or on Postgres
import pg from "pg";
import { pgSql } from "exchange-rates-uy/postgres";
await serve({ sql: pgSql(new pg.Pool({ connectionString: process.env.DATABASE_URL })) });
```

### In Docker

```sh
docker build -t exchange-rates-uy .
docker run -p 8787:8787 -v rates:/data -e ADMIN_TOKEN=a-long-secret exchange-rates-uy
```

### On Cloudflare Workers

```sh
npm install exchange-rates-uy
npx wrangler d1 create exchange-rates
```

```ts
// src/index.ts
import { exchangeRatesWorker } from "exchange-rates-uy/worker";
export default exchangeRatesWorker();
```

```toml
# wrangler.toml
[[d1_databases]]
binding = "DB"
database_name = "exchange-rates"
database_id = "…"          # from `wrangler d1 create`

[triggers]
crons = ["*/15 * * * *"]   # only wakes it: the schedule decides what is read
```

```sh
npx wrangler secret put ADMIN_TOKEN
npx wrangler deploy
```

See [`examples/cloudflare`](examples/cloudflare), and [Rate limits](#rate-limits) before it is public.

### On Supabase

An Edge Function on your project's own Postgres, the tables beside yours (`rates_official`, `rates_pair`…), so your SQL can join them. pg_cron calls its `/api/tick`. See [`examples/supabase`](examples/supabase).

```ts
import postgres from "npm:postgres";
import { createExchangeRates } from "npm:exchange-rates-uy/server";
import { postgresJsSql } from "npm:exchange-rates-uy/postgres";

const rates = createExchangeRates({
  sql: postgresJsSql(postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false })),
  apiBase: "/rates/api",
  cronSecret: Deno.env.get("RATES_CRON_SECRET"),
});
Deno.serve((req) => rates.fetch(req));
```

### On Vercel

A Function on Postgres (Neon from the Marketplace), with Vercel Cron calling `/api/tick`: Vercel sends `Authorization: Bearer $CRON_SECRET`, which is what `cronSecret` checks. See [`examples/vercel`](examples/vercel).

### On AWS Lambda

A Function URL or an HTTP API for the requests, and an EventBridge rule every 15 minutes invoking the same function for the clock. See [`examples/aws-lambda`](examples/aws-lambda).

```ts
import pg from "pg";
import { lambdaHandler } from "exchange-rates-uy/lambda";
import { pgSql } from "exchange-rates-uy/postgres";
export const handler = lambdaHandler({ sql: pgSql(new pg.Pool({ connectionString: process.env.DATABASE_URL })) });
```

### Anywhere else

`createExchangeRates({ sql })` from `exchange-rates-uy/server` gives `fetch(request)` and `tick(now)`. Hand `fetch` to whatever serves requests (Bun's `Bun.serve`, Deno's `Deno.serve`, Hono, a Next.js route handler) and call `tick` from whatever keeps time (a timer, a cron, or a request to `/api/tick` with the cron secret). A database is three functions ([`src/server/sql.ts`](src/server/sql.ts)), so another one is a few lines.

## Pairs and currencies

A **currency** is its code and nothing else: its name, its mark and its decimals come from [locale-atlas](https://github.com/guillecura/locale-atlas), copied into the package when it is built (so it still has no runtime dependency), and are the same on the server and in every client. Its name in ten languages (English, Spanish, Brazilian Portuguese, French, Italian, German, Russian, Arabic, and Chinese simplified and traditional), the nearest of them for another (`es-UY` reads Spanish, `pt-PT` Brazilian Portuguese) and English for the rest; its mark, the peso's own `$` and every other currency's international one (`US$`, `R$`, `AR$`, `€`), as Uruguay writes them beside the peso, unless the [panel](#the-panel) sets another; its decimals, ISO 4217's, the bank's units their own (`UI` none, `UP` four), and two where there are none (`UR`, `XAU`). Beside ISO's codes it knows the market's own (`CNH`, `GGP`…) and the bank's units of account (`UI`, `UP`, `UR`). If the BCU quotes it (34 currencies, from the dollar to the Peruvian sol), it joins the official reading the moment it is kept; the market, which the clients read, has all of them anyway.

A **pair** is two kept currencies, `BASE/QUOTE`: one `BASE` buys this many `QUOTE`. `USD/UYU` is pesos per dollar, `EUR/USD` dollars per euro, `USD/ARS` Argentine pesos per dollar through the Uruguayan peso.

Three ways to choose them:

- **The seed**, the first ones of a new database: `seed: { currencies: ["USD", "UYU", "EUR"], pairs: ["USD/UYU", "EUR/UYU"] }`, or `RATES_CURRENCIES` and `RATES_PAIRS`.
- **The panel**: add, retire, star, order, reverse.
- **The admin API**, which is what the panel calls.

## The schedule

```ts
schedule: {
  timeZone: "America/Montevideo",                                        // the hours below are this zone's
  official: { hours: [10, 14, 18], weekdays: [1, 2, 3, 4, 5] },          // the BCU publishes on working days
}
```

Any hours and any days. Whatever runs it only has to call `tick` often enough (every 15 minutes is plenty): the Worker's Cron Trigger, the Node server's own timer, a scheduled Lambda, pg_cron, Vercel Cron.

## The API

`GET`, open to any origin unless [`access`](#who-may-read-the-api) says otherwise, cached five minutes. `date=YYYY-MM-DD` reads another day: the last reading on or before it. Days are Montevideo's. 

| Endpoint | What |
| --- | --- |
| `/api/pairs` | The kept pairs, each with its official rate (`buy`, `sell`, `day`). |
| `/api/pairs/USD-UYU/history?from=&to=` | One pair, day by day (up to ten years per call). |
| `/api/convert?amount=100&from=USD&to=UYU&side=buy\|sell\|mid` | An amount in another currency, at the official rate. |
| `/api/official` | The bank's reading: each currency in pesos (`perLocal`) and what it published against the dollar (`published`). |
| `/api/currencies?lang=es` | The kept currencies: name (in `lang`, or the nearest of locale-atlas's languages), mark, decimals, whether the BCU quotes them. |
| `/api/status` | The bank's newest day and the last readings. |
| `/api` | The endpoints, the credits, and where a client reads the market (`market`) and the IPC (`ipc`). |

There is no market here: `/api/market`, and `source=market` on `convert` and `history`, answer 410. The [clients](#connect-an-app) read it themselves and add it to `pairs()`, `convert` and `history` as before ([why](#the-market)).

```json
GET /api/pairs
{
  "date": "2026-11-25",
  "pairs": [
    { "pair": "USD/UYU", "base": "USD", "quote": "UYU", "favourite": true,
      "official": { "day": "2026-11-24", "buy": 40.697, "sell": 40.697 } }
  ]
}
```

Two more, behind a secret:

- `POST /api/tick` (or `GET`), with `Authorization: Bearer <cronSecret or adminToken>`: reads whatever is due.
- `GET`/`POST /api/admin`, with `Authorization: Bearer <adminToken>` (or your `authorize`): the panel's. The `GET` answers the kept currencies and pairs, and a `catalog` of what can be added, each with its name and its country: every currency locale-atlas has, the bank's units `UI`, `UP` and `UR` among them, but the kinds nothing quotes (the funds, such as `UYI`, named like `UI`; the metals; other countries' units of account, such as `UVA`). The actions are `currency`, `pair`, `reverse`, `order`, `read` and `backfill` ([`src/server/api.ts`](src/server/api.ts)).

A public request only reads the database, whatever day it asks for: what is kept is written by the ticks and the admin API (and the tables by the first request, which creates and migrates them).

### Rate limits

The package limits nobody: in front of a public deployment, put a rate-limit rule on `/api/*` per IP (Cloudflare's rate limiting rules or the Workers Rate Limiting binding, your load balancer's, your proxy's). A pair's history is answered from memory (each currency's days read once per instance, and again when a newer day is kept or ten minutes on; once its index is built, see [Upgrading](#upgrading)), but every other answer is read from your database, and a host that caps or bills the rows read per day (D1, for one) is spent by whoever asks most. Behind [`access`](#who-may-read-the-api) the answers are `private`, so no shared cache takes that load.

## The panel

At `/admin`, on with an `adminToken` (or an `authorize` function). Add a currency by searching its code, name or country; add a pair from two kept ones; retire, star, reverse and order pairs; set a currency's own mark (`U$S` for the dollar, say, where locale-atlas's is `US$`); read now; load the BCU's history from any day. It asks for the token once per tab, or opens straight away when `authorize` lets the request in (your own session cookie, an access proxy), so the panel can sit behind your own sign-in.

## Options

```ts
createExchangeRates({                 // exchangeRatesWorker({…}), serve({…}) and lambdaHandler({…}) take the same
  sql,                                // the database (not for the Worker: it is env.DB)
  tablePrefix: "rates_",              // the tables' prefix
  apiBase: "/api",                    // where the API answers
  adminToken: "…",                    // the panel and the admin API (the Worker reads env.ADMIN_TOKEN)
  authorize: (req) => …,              // instead of the token: any check on the request
  cronSecret: "…",                    // the bearer a scheduler sends to /api/tick
  schedule: { … },                    // see above
  seed: { currencies: [...], pairs: [...] },
  page: { title, tagline, footer, lang: "es" },
  publicPage: true,                   // false: the API only
  maxAge: 300,                        // the public API's cache, in seconds
  observe: (e) => …,                  // each API request: route, status, ms, origin, referer, user agent
  access: { origins: [...], keys: [...] }, // who may read the API (open to everybody without it)
});
```

### Who may read the API

Open to everybody by default. With `access`, only:

- the web **origins** listed (`"https://app.example.com"`), whose pages call it from a browser (CORS answers them and nobody else);
- the server's **own page**, always;
- a server-side caller with one of the **keys**, as `Authorization: Bearer <key>` or `X-Api-Key: <key>` (a server has no origin to check).

What a browser says about where a call comes from stops other web pages from using your API; a script can write those headers itself, so the keys are what really close it. Behind `access` the answers are `private` for caches, so no shared cache hands one caller's answer to another.

`observe` is how you count usage, log or send metrics: it is told of each API request once it is answered (`{ at, route, method, status, ms, origin, referer, userAgent }`, the route without values: `pairs/history`, not `pairs/USD-UYU/history`) and the answer never waits for it. On a Worker it keeps running after the answer through `ctx.waitUntil`. It is told of refused requests too (any 4xx: a bad date, a wrong key, an unknown path), and anybody can send those: count in memory or in a metrics service rather than with a database row per request.

## Connect an app

One package, three clients, all in this repository, with the same calls and names (`official`, `market`, `pairs`, `currencies`, `history`, `convert`, and the IPC's `ipc`, `ipcHistory`, `adjust`) and **two ways to answer the bank's**:

- **With a server**: give the client its address. It asks your exchange-rates-uy server for the official rates, their history and the pairs you chose.
- **Without one**: give it nothing, or the pairs you want. It reads the BCU itself, with the same arithmetic the server uses. Nothing to deploy. What it cannot do: the BCU from a web page (the bank lets no other site call it; on a phone, a server or a script it is fine).

**The market is read by the client either way**: ExchangeRate-API's table for today, the package's archive for a day gone by ([below](#the-market)). With a server, `pairs()` is the server's pairs with the market worked out on the device, and `market()`, `convert` (`source: "market"`, the default) and `history` (`source: "market"`) never ask the server. An app that shows the market shows its credit beside it (`market.credit`); one that only needs the official rate never reads it, and owes nobody a credit. So is the IPC: `ipc`, `ipcHistory` and `adjust` read the package's file, never the server ([Inflation](#inflation-ipc)).

| Platform | Install from this repository |
| --- | --- |
| JavaScript and TypeScript (Deno, Node, Workers, Supabase Edge Functions, browsers) | npm: `exchange-rates-uy/client` |
| iOS, macOS (Swift, `async/await`) | Swift Package Manager: `https://github.com/guillecura/exchange-rates-uy` |
| Android, JVM (Kotlin, coroutines) | JitPack: `com.github.guillecura:exchange-rates-uy:<tag>` |

**JavaScript**

```ts
import { createRatesClient } from "exchange-rates-uy/client";

const rates = createRatesClient({ baseUrl: "https://your-server/api", key: process.env.RATES_API_KEY }); // with a server
const alone = createRatesClient({ pairs: ["USD/UYU", "EUR/UYU"] });                                     // without one

const bank = await rates.official();                       // the BCU's pesos per unit, buying and selling
const market = await rates.market();                       // every currency per dollar
const usd = await rates.history("USD/UYU", { from: "2026-01-01" });
await rates.convert({ amount: 100, from: "USD", to: "UYU", source: "official" });
```

In Deno without npm: `https://raw.githubusercontent.com/guillecura/exchange-rates-uy/<tag>/src/client.ts`.

**Swift** (iOS 15, macOS 12; in Xcode, **File › Add Package Dependencies…** with this repository's URL)

```swift
import ExchangeRatesUY

let rates = RatesClient(baseURL: URL(string: "https://your-server/api")!, key: "…")   // with a server
let alone = RatesClient(pairs: ["USD/UYU", "EUR/UYU"])                                // without one

let bank = try await rates.official()                      // bank.perLocal["USD"]: Spread(buy:sell:)
let market = try await rates.market()                      // market.perLocal()["EUR"]: pesos per euro
let usd = try await rates.history("USD/UYU", from: "2026-01-01")
currencySymbol("USD")                                      // "US$": no client, no network, no await
```

**Kotlin** (Android needs `android.permission.INTERNET`)

```kotlin
// settings.gradle.kts: repositories { maven("https://jitpack.io") }
// build.gradle.kts:    implementation("com.github.guillecura:exchange-rates-uy:v2.5.0")
import uy.exchangerates.RatesClient
import uy.exchangerates.currencyName

val rates = RatesClient("https://your-server/api", key = "…")           // with a server
val alone = RatesClient.direct(listOf("USD/UYU", "EUR/UYU"))           // without one

val bank = rates.official()                                // suspends, on Dispatchers.IO
val usd = rates.history("USD/UYU", from = "2026-01-01")
currencyName("UYU", "es-UY")                               // "peso uruguayo": no client, no network, no suspend
```

A currency's name, mark and decimals need neither a client nor the network: the Swift and Kotlin clients have the same five lookups as `exchange-rates-uy/money`, synchronous and offline ([The library](#the-library)).

A refused call fails with the status and the server's own words (`RatesError`, `RatesError`, `RatesException`). A key belongs on a server: in a phone app it can be read out of the binary, so there it only says which app is asking; give each app its own. Showing the market's figures? Keep its credit beside them, on every screen that shows them: `market.credit` carries the one its `source` asks for.

## The library

Without a server: the same sources and arithmetic, to use inside an app of your own.

```ts
import { latestBcu, bcuCode, marketTable, officialCross, marketCross } from "exchange-rates-uy";
import { money, rate, currencyName, currencySymbol, currencyPlaces, isKnownCurrency, currencyLanguage } from "exchange-rates-uy/money";

const bank = await latestBcu([{ iso: "USD", bcu: bcuCode("USD") }]);
officialCross(bank!.perLocal, bank!.published, "USD", "UYU");  // { buy, sell }

const market = await marketTable();
marketCross(market!.perUsd, "EUR", "JPY");                        // yen per euro

rate(40.0784, "es");             // "40,08"
money(1234.5, "UYU", "es-UY");   // "UYU 1.234,50"
currencyName("UYU", "es");       // "peso uruguayo"
currencyName("UYU", "pt-PT");    // "peso uruguaio": the nearest of locale-atlas's languages
currencySymbol("USD");           // "US$", and "$" for "UYU"
currencySymbol("USD", "U$S");    // "U$S": a mark of its own wins, unless it is empty
currencyPlaces("JPY");           // 0
isKnownCurrency("UI");           // true; "usd" is not (the other lookups take any case)
currencyLanguage("pt-PT");       // "pt-BR": the language currencyName reads
```

The Swift and Kotlin clients have the same five, under the same names and with the same answers (all three are asked [`test/golden.json`](test/golden.json)), synchronous and offline: they read the same copy of locale-atlas, so a formatter, a list or a widget calls them with no client, no server and no network. Where an app has a function of the same name, Swift's are `ExchangeRatesUY.currencyName` and the rest; Kotlin's, `uy.exchangerates.currencyName`; from Java, `Money.currencyName`.

```swift
import ExchangeRatesUY

currencyName("UYU", locale: "es-UY")     // "peso uruguayo"
currencySymbol("USD", override: "U$S")   // "U$S"
```

```kotlin
import uy.exchangerates.currencyPlaces

currencyPlaces("JPY")                    // 0
```

## How it keeps the rates

Seven tables, prefixed (`rates_` by default), created and migrated by the server on its first request (six in use):

| Table | What |
| --- | --- |
| `currency`, `pair` | What you chose: the kept currencies (and their own marks), the pairs (order, starred, active). |
| `official` | The bank's reading: one row per day and currency, buying and selling in pesos, and its published dollar arbitrage. |
| `market` | Where 1.x kept the market's tables. 2.0 neither reads nor writes it: drop it when you like. |
| `slot` | Which slot of each day was read, so none is read twice. |
| `log` | Each reading and how it went (90 days). |
| `meta` | How far the schema has migrated, and whether the index by currency and day is built. |

Retiring a currency or a pair only hides it: the readings stay, and bringing it back brings its history back.

A pair's history is answered from memory once the index by currency and day is built (below): each currency's days are read from the earliest day asked for on (that currency's rows and nothing else), any pair and range within them comes from there, and an earlier day asked for reads only the days missing. A range that ends long before the newest day (more than a month, and more than its own length) reads only its own days of a currency not in memory from its first day, and keeps nothing; the same currency asked that way again within ten minutes is read from that day on and kept, so repeats come from memory. An instance reads them again when the bank's table has a newer day (it looks once a minute), ten minutes after it read them, or when a tick of its own kept something, so however many history requests arrive, what the database is asked grows with the days asked for, not with the requests. Until the index is built, each history request reads its range by day, as it always did.

### Upgrading

An upgrade migrates on its first request. From 1.7.1 there is nothing to migrate, so that request writes nothing.

**2.3** takes the currencies' names, marks and decimals from locale-atlas instead of each platform's own (`Intl` in JavaScript, Foundation in Swift, `java.util.Currency` in Kotlin), so the server and the three clients answer alike, and a version names a currency the same everywhere until the next one. Nothing to migrate. What an app may see change, against 2.2's `Intl`:

- **Marks**: locale-atlas's, and a kept currency's own mark still comes first. The peso's is still `$`. Of the currencies the BCU quotes, `$` becomes `US$` for the dollar, and `AR$`, `A$`, `CA$`, `CLP$`, `COL$`, `HK$`, `MX$` and `NZ$` for the other dollars and pesos; the yuan is `CN¥` where it was `¥`, the sol `S/` and the bolívar `Bs.S` where they were their codes, and `XDR` `SDR`; the Danish, Icelandic, Norwegian and Swedish crowns are their codes (`DKK`, `ISK`, `NOK`, `SEK`), where all four were `kr`.
- **Decimals**: ISO 4217's, and the bank's units their own. `AFN`, `ALL`, `COP`, `HUF`, `IDR`, `IRR`, `KPW`, `LAK`, `LBP`, `MGA`, `MMK`, `PKR`, `SLL`, `SOS`, `SYP` and `YER` take two and `IQD` three, where they took none; `UI` takes none and `UP` four, where they took two.
- **Names**: in English, lower case but for proper names ("Uruguayan peso", "euro", "special drawing rights" for "Uruguayan Peso", "Euro", "Special Drawing Rights"), and some read otherwise: "United States dollar", "pound sterling", "renminbi", "offshore renminbi" and "Venezuelan sovereign bolívar" for "US Dollar", "British Pound", "Chinese Yuan", "Chinese Yuan (offshore)" and "Venezuelan Bolívar". In Spanish some are shorter ("yen", "sol", "guaraní", "ringgit" for "yen japonés", "sol peruano", "guaraní paraguayo", "ringit malasio"), and the yuan is "yuan chino" (CNH "yuan offshore"), the bolívar "bolívar soberano" and the Hong Kong dollar "dólar de Hong Kong"; the bank's units are named ("Unidad Indexada" where it was `UI`). A language locale-atlas does not have (Japanese, Korean) reads English.
- **The Swift and Kotlin clients without a server**: 2.2 answered with Foundation's and `java.util.Currency`'s, not `Intl`'s: there the peso was `UYU`, and the Argentine, Chilean and Colombian pesos, the sol and the guaraní showed their codes. Now they are `$`, `AR$`, `CLP$`, `COL$`, `S/` and `₲`, as on the server.
- **The panel's catalogue**: locale-atlas's currencies, the market's own (`CNH`, `GGP`) among them, but the funds, the metals and other countries' units of account, which nothing quotes.

**2.1** takes the Unidad Indexada: the API and the panel accept `UI` as a currency (and a pair `UI/UYU`), and the official answer for a day is the bank's last working day, the newest with the dollar, so a unit read on a Saturday, or a currency added with its past up to a day the others weren't read on yet, no longer leaves that day with the rest missing. The Swift and Kotlin clients read the units too.

**From 1.x to 2.0**, the market leaves the server ([why](#the-market)):

- The server no longer reads ExchangeRate-API. `/api/market` answers 410, and so do `source=market` on `convert` and `history`; `pairs` carries no `market`; `status` has no market day. The options `pastMarketPerTick` and `pastCurrencies`, the schedule's `market` and `RATES_MARKET_HOURS` are gone.
- The clients at 2.0 read the market themselves, with the same calls, so an app that only updates its client keeps every figure it showed. An app that calls the API by hand for the market reads it the way the clients do: ExchangeRate-API's table for today, the archive for a day gone by.
- The `market` table and its `meta` keys stay as 1.x left them, unread: drop the table by hand when you like (`drop table rates_market`; on D1 dropping writes no rows).

`official` gets an index by currency and day, so a pair's history reads its two currencies and not every currency of every day. Building it writes an entry per row already kept, and D1's free plan allows 100,000 rows written a day, so it is not a migration: the ticks build it once the table has at most 25,000 rows (counted at most once per newest day; `meta` says when it is built). An index already there is only written down. Until then a history reads its range by day, as before; a bank table kept for many currencies since 2018 may never be that small (every one the bank quotes, 34, is about 79,000 rows), and then reads by day for good, a few dozen rows a day asked.

## With an AI agent

The package ships a [skill for coding agents](skills/exchange-rates-uy/SKILL.md): a server or a client alone, which
import for which host, and the rules (tokens in secrets, the market read by the clients, its credit beside its figures).
Put it in the project and Claude Code reads it when the task calls for it:

```sh
npx exchange-rates-uy skill                       # into .claude/skills/exchange-rates-uy
npx exchange-rates-uy skill --dir .agents/skills  # another agent's folder
```

A copy there that differs (edited, or an older version's) is replaced only after a yes. Without installing the package:
`npx skills add guillecura/exchange-rates-uy`. Agents can also read this README at
`node_modules/exchange-rates-uy/README.md`.

In Claude Code it is also a plugin, from [Whitebear's marketplace](https://github.com/guillecura/skills), which follows
each release:

```
/plugin marketplace add guillecura/skills
/plugin install exchange-rates-uy@whitebear
```

## Develop

```sh
npm install
npm test                              # the server on SQLite and on Postgres (PGlite), the JS client, the copy of locale-atlas, the IPC
npm run typecheck
npm run build
swift test                            # the Swift client
cd clients/kotlin && ./gradlew test   # the Kotlin client (JDK 17)
npm run ipc                           # INE's months not kept yet, into data/ipc.json
```

The IPC is INE's spreadsheet, read by [`scripts/ipc.ts`](scripts/ipc.ts) (no dependency: the workbook is a ZIP of XML) into [`data/ipc.json`](data/ipc.json). It writes nothing when the sheet is not what it was (its titles, its header, its footer), a month is missing, October 2022 is not 100, one of INE's changes is more than 0.01 points from what the index says, the newest month is not last month or the one before, or a month already kept now reads otherwise: then it names the months and fails, and `npm run ipc -- --revise` takes INE's revision. `npm run ipc -- --golden` writes [`test/ipc-golden.json`](test/ipc-golden.json), what the JavaScript answers (`uiAhead`'s calls on the bank's days in [`test/ui-bcu.json`](test/ui-bcu.json) among them), which the Swift and Kotlin tests ask their own.

The currencies' names, marks and decimals are [locale-atlas](https://github.com/guillecura/locale-atlas)'s, a devDependency that [`scripts/atlas.ts`](scripts/atlas.ts) copies into the package: [`src/rates/atlas.ts`](src/rates/atlas.ts), the Swift and Kotlin clients' `Atlas` files (the same tables, as the same strings), and [`test/golden.json`](test/golden.json), what the JavaScript answers, which the Swift and Kotlin tests ask their own. After `npm update locale-atlas`, `node scripts/atlas.ts` copies it again; `npm test` fails when a copy is not the locale-atlas package-lock.json installs.

A release is one number. `npm version minor` (or `patch`) bumps package.json, and its `version` script ([`scripts/version.ts`](scripts/version.ts)) writes the new one everywhere else it is kept: [`src/version.ts`](src/version.ts), the Swift and Kotlin clients' `Version` files, `build.gradle.kts`, `Package.swift` and this README. The server and every client read the market's archive at their own version, so the npm publish and the tag `v<version>` must carry it; `npm test` fails when a copy disagrees with package.json.

The same workflow keeps the market's archive current on `main` without a release: **every day** at 09:00 UTC (06:00 in Montevideo, after fawazahmed0's currency-api has published the day before) it adds the market's days up to yesterday (`npm run archive`) and commits them to `main`, and publishes nothing. The clients read `main` first for a day their version's archive lacks ([The market](#the-market)), so they see yesterday without an npm release, and npm still gets the month's days with each monthly release.

npm takes the package only from [the archive's workflow](.github/workflows/archive.yml) (trusted publishing), which releases in three ways:

- **Every month**, on its own, from the 3rd to the 8th at 18:00 in Montevideo (INE publishes the month gone by in its first working days), each day `data/ipc.json` still lacks that month, and on the 8th when nothing was released that month: it takes INE's new month (`npm run ipc`), adds the market's days up to yesterday and copies locale-atlas's newest 1.x in (when the JavaScript, Swift and Kotlin tests all take it, run on macOS, where the Swift client builds), and publishes a patch the day `data/ipc.json` gains a month, or on the 8th when nothing was released that month (INE late), and nothing otherwise. `npm run ipc` failing, or finding a month INE revised, turns its step red and keeps `data/ipc.json` as it was: the release goes on without it.
- **Run by hand** (Actions → Archive → Run workflow), with `bump` `patch` or `minor`, and `revise` to take INE's revisions (`npm run ipc -- --revise`): it adds whatever days and months there are (and locale-atlas, as above), bumps, commits, tags and publishes, even when nothing was added.
- **A tag pushed**: `npm version minor && git push --follow-tags` pushes the commit and its tag `v<version>`, and the workflow publishes that tag when package.json says the same version and npm does not have it yet.

## The market

ExchangeRate-API's open endpoint lets anybody use its figures, for money too, with a credit beside them: "Rates By Exchange Rate API", linked, on the pages that show them. What it does not allow is handing them on: its data "may only be used for your end purposes and not in any product or service that offers programmatic or automatic access to exchange rate data". A server whose API answers them is such a service, whoever it is open to. So since 2.0 the server does not read it, and whoever shows the market reads it: the clients (JavaScript, Swift, Kotlin), on the device or the backend that shows it, and the public page, in the browser. ExchangeRate-API rebuilds its table once a day; the clients read it at most once every ten minutes.

### Its past

ExchangeRate-API's free table is only today's, so the package ships its own archive: [`data/market/YYYY-MM.json`](data/market), every ISO 4217 currency against the dollar once a day since 2 March 2024, public-domain reference rates (CC0, so it may be handed on and asks no credit) from [fawazahmed0/exchange-api](https://github.com/fawazahmed0/exchange-api), within about one percent of ExchangeRate-API's. Two sources because ExchangeRate-API's terms let anyone cache its figures for their own use but not re-distribute them, so its daily table can't go into a public archive. It grows every day on the repository's `main` (`npm run archive`, run by [a workflow](.github/workflows/archive.yml) each morning) and reaches npm with each monthly release, and it is free to use as it is:

```js
const nov = await fetch("https://cdn.jsdelivr.net/npm/exchange-rates-uy@2.5.0/data/market/2026-11.json").then((r) => r.json());
nov.days["2026-11-20"].UYU;   // pesos per dollar that day
```

Every client reads a past day from there at the version it runs (`exchange-rates-uy@<version>` on jsDelivr, or the repository's tag `v<version>` when jsDelivr fails), a month a request, kept in memory; nothing else is asked for the past. For a day its version's archive does not have (a month after it, or the rest of a month the release was cut in) it reads the newest copy of that month: the repository's `main` first (`raw.githubusercontent.com/guillecura/exchange-rates-uy/main/data/market/YYYY-MM.json`), which gains yesterday every day, and the newest release's (`@2` on jsDelivr) only when `main` gives no file. A day's table is taken only whole and plausible (the peso in it, every figure a finite number above zero); one that is not counts as missing, and a day the archive lacks answers the last one before it (within a week), with its own `day`. A day reaches `main` the morning after (09:00 UTC) and npm with the next monthly release (between the 3rd and the 8th); until `main` has it, a day gone by answers the archive's last. A client keeps a month it read for six hours, and reads it again after that only when a day asked for is not in it (a minute after a read that gave nothing), so a day committed to `main` reaches a client that already read its month within six hours, plus the few minutes GitHub keeps its copy (`max-age=300`). A day before 2024-03-02 has no market table: ask for the official rate there. ExchangeRate-API's daily tables are not in the archive: its terms let you use them, not publish them.

## Inflation (IPC)

Uruguay's official inflation is the Instituto Nacional de Estadística's Índice de Precios del Consumo (IPC): one general index, base October 2022 = 100, linked back to July 1937, published once a month in the first working days of the next. The package ships it as [`data/ipc.json`](data/ipc.json), copied from INE's spreadsheet by [`scripts/ipc.ts`](scripts/ipc.ts), and its monthly release adds INE's newest month on its own ([Develop](#develop)). The server keeps none of it (no table, no route, nothing the ticks do): its `/api` only says where the file is (`ipc`).

```json
{
  "series": "IPC", "base": "2022-10", "from": "1937-07", "to": "2026-11",
  "fields": ["index", "monthly", "yearToDate", "twelveMonths"],
  "source": { "label": "Instituto Nacional de Estadística (INE)", "href": "…", "file": "…" },
  "changes": "…",
  "months": {
    "1937-07": [1.5944905510202967e-7, null, null, null],
    "2026-11": [120.18978447, 0.3, 5.14, 5.04]
  }
}
```

A month is its index as INE stores it, and INE's monthly, year-to-date and 12-month changes in percent, rounded to two decimals as INE publishes them (`null` where INE has none). The file names no time it was read, so it changes only when the figures do, and it is free to use as it is: `https://cdn.jsdelivr.net/npm/exchange-rates-uy@2.5.0/data/ipc.json`.

Every client reads it, with a server or without one, and never asks the server: the newest release's copy first (`exchange-rates-uy@2.5.0` on jsDelivr), the repository's `main` when that one fails or lags behind the month INE must have published (from the 6th of a month, the month before; until then, the one before that), and its own version's copy only when neither answers. It keeps the file six hours (a minute after a read that gave nothing), and every answer comes from one file. Months are `YYYY-MM`.

```ts
const now = await rates.ipc();                                   // the newest month: { asked, month, base, index, monthly, yearToDate, twelveMonths }
await rates.ipc("2022-12");                                      // twelveMonths: 8.29, 2022's inflation
await rates.ipcHistory();                                        // the 12 months up to the newest
await rates.ipcHistory({ from: "2020-01", to: "2020-12" });      // both included
const rent = await rates.adjust({ amount: 25000, from: "2024-03" }); // March 2024's pesos in the newest month's
rent.result;                                                     // amount × factor; rent.inflation, in percent
```

```swift
let now = try await rates.ipc()                                  // ipc(month: "2022-12")
let year = try await rates.ipcHistory(from: "2020-01", to: "2020-12")
let rent = try await rates.adjust(25000, from: "2024-03")         // rent.result; to: the newest month by default
```

```kotlin
val now = rates.ipc()                                            // ipc("2022-12")
val year = rates.ipcHistory(from = "2020-01", to = "2020-12")
val rent = rates.adjust(25000.0, from = "2024-03")              // rent.result; to = the newest month by default
```

The arithmetic is the index's and nothing else, the same doubles in JavaScript, Swift and Kotlin (all three are asked [`test/ipc-golden.json`](test/ipc-golden.json)): between two months the factor is the later month's index over the earlier's, the inflation is the factor less one, in percent, and an amount is carried by multiplying it by the factor. `to` is the newest month when not given, and the newest when it is later; `from` may come after `to`, which carries an amount back (a factor below 1). A month not out yet asked of `ipc` answers the newest, and `month` says which (`asked` is what was asked). A month not written `YYYY-MM` (a day is not a month) is a `RangeError` (in Swift a `RatesError` 400, in Kotlin an `IllegalArgumentException`); one before July 1937, or a `from` INE has not published yet, a 404.

- **INE's changes and the index's**: `ipc` answers the changes INE publishes, the official figures; `adjust`'s `inflation` is the index's own ratio, and the two can differ in the second decimal: 2022's inflation is 8.29 in `ipc("2022-12")` and 8.30 in `adjust({ amount: 1, from: "2021-12", to: "2022-12" })`.
- **Old pesos**: the index carries prices, not the currency: an amount before March 1993 was in nuevos pesos, a thousand to today's peso, and before July 1975 in old pesos, a thousand to a nuevo peso. Carried to today, 1,000 nuevos pesos of 1990 are `result / 1000` pesos.
- **Between two days**: the IPC is monthly. The bank's Unidad Indexada follows it a day at a time, every calendar day, so the factor between two days is the UI on the later over the UI on the earlier. On a server, `UI` must be kept (add it in the panel); the client alone reads any pair's history from the bank. `official()` answers the bank's last working day, so it is not for this: `history` has the unit's every day.

  ```ts
  const ui = await rates.history("UI/UYU", { from: "2025-03-10", to: "2026-11-20" });
  const factor = ui.at(-1)!.buy / ui[0].buy;   // 2026-11-20's pesos per 2025-03-10's
  ```

  Past the bank's last day, the IPC already settles the UI up to a month ahead: `uiAhead` (below).
- **The real dollar**: the official dollar in one month's pesos is each month's rate divided by the IPC factor from that month to the month of the rate.

  ```ts
  const usd = await rates.history("USD/UYU", { from: "2025-01-01" });
  const months = await rates.ipcHistory({ from: "2025-01" });
  const real = months.flatMap(({ month, index }) => {
    const day = usd.findLast((d) => d.day.startsWith(month));             // the month's last working day
    return day ? [{ month, usd: day.sell, real: day.sell / (index / months[0].index) }] : []; // in January 2025's pesos
  });
  ```

Without a client, the same from the library: `ipcFile()` reads the file as the clients do (`"absent"` or `"failed"` when there is none), and `ipcOn`, `ipcBetween`, `ipcFactor` and `adjustBy` answer from it, synchronously. The Swift and Kotlin clients have the four under the same names.

```ts
import { adjustBy, ipcFactor, ipcFile } from "exchange-rates-uy";

const file = await ipcFile();
if (typeof file === "object") {
  ipcFactor(file, "2021-12", "2022-12");        // 1.0829576183161673
  adjustBy(file, 25000, "2024-03").result;      // to: file.to
}
```

### The UI ahead of the bank

The bank publishes the Unidad Indexada a day at a time, but INE's IPC settles it before: from the 6th of a month to the 5th of the next, the UI moves by the IPC's monthly change of the month before (Ley 17.761, as INE applies it), compounded day by day from the 5th's figure and rounded to four decimals as the bank publishes it. The 5th of a month plus `k` days is

```text
UI(5th + k days) = round4( UI(5th) × (1 + monthly / 100) ^ (k / N) )    N: the days from that 5th to the next
```

where `monthly` is the second field of the month before's entry in `data/ipc.json`: INE's change as published, two decimals, not the ratio of the indices, which misses the bank's figure about half the time. Each period starts from the last one's 5th as computed (rounded), and it goes on while the file has the month the period needs. Computed so, it gives every UI the bank published from 2018-01-06 to 2026-12-04 ([`test/ui-bcu.json`](test/ui-bcu.json)), to the last decimal.

`uiAhead(file, days)` answers those days: `days` is the bank's UI (`{ day, value }`, a day per entry, in any order), and it starts from the latest 5th among them and answers only the days after the last one, oldest first. It answers none when `days` has no 5th, or when the file lacks the month the period after the last day needs (INE publishes a month in the first days of the next, so from the 6th the UI is known until the next month's 5th). A day not written `YYYY-MM-DD`, or one not in the calendar, is a `RangeError` (in Swift a `RatesError` 400, in Kotlin an `IllegalArgumentException`), and so is a value not above zero. The arithmetic is `+ - * /` alone (the root by Newton's steps, not a platform's `pow`), so JavaScript, Swift and Kotlin answer the same doubles, which `test/ipc-golden.json` asks of all three.

```ts
import { ipcFile, uiAhead } from "exchange-rates-uy";

const file = await ipcFile();
const ui = await rates.history("UI/UYU", { from: "2026-11-01" });             // to 2026-12-04
if (typeof file === "object") {
  uiAhead(file, ui.map(({ day, buy }) => ({ day, value: buy })));             // [{ day: "2026-12-05", value: 6.7291 }, …, { day: "2027-01-05", value: 6.7493 }]
}
```

```swift
let ui = try await rates.history("UI/UYU", from: "2026-11-01")
let ahead = try uiAhead(file, ui.map { UiDay(day: $0.day, value: $0.buy) })   // file: data/ipc.json, decoded as IpcFile
```

```kotlin
val ui = rates.history("UI/UYU", from = "2026-11-01")
val ahead = uiAhead(file, ui.map { UiDay(it.day, it.buy) })                    // file: data/ipc.json, decoded as IpcFile
```

## Credits

This package reads Banco Central del Uruguay and ExchangeRate-API on its reader's behalf and holds no licence for them: whoever runs it, a server or an app, answers for following their terms (ExchangeRate-API's include the credit below and not handing its figures on, which is why the server does not read it). The IPC it ships itself: INE's public series, copied unchanged but for rounding the changes, with INE named as its source.

- Official rates: [Banco Central del Uruguay](https://www.bcu.gub.uy/Estadisticas-e-Indicadores/Paginas/Cotizaciones.aspx).
- Inflation (IPC), and the UI `uiAhead` computes from it: [Instituto Nacional de Estadística](https://www.gub.uy/instituto-nacional-estadistica/indice-precios-consumo).
- Market rates: [Rates By Exchange Rate API](https://www.exchangerate-api.com). Their open endpoint asks for this credit beside their figures, on every page or screen that shows them, and the public page shows it: keep it in any app that shows the market.
- The market's past days: this package's archive, public domain (CC0); a `past` day's `credit` points here.
- The currencies' names, marks and decimals: [locale-atlas](https://github.com/guillecura/locale-atlas) (MIT), copied into the package.

Made by [Guille Cura](https://github.com/guillecura). It keeps the rates for [Whitebear](https://whitebear.io)'s products ([rates.whitebear.io](https://rates.whitebear.io)) and for [Umino](https://github.com/Umino-Trade).

## License

MIT
