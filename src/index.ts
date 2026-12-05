/**
 * exchange-rates-uy: exchange rates, the official one and the market's, and the
 * arithmetic that turns what each publishes into any pair.
 *
 * This entry point is the library, with no server in it and nothing to keep: the
 * two sources, the pair arithmetic and the time helpers. Formatting a currency is
 * `exchange-rates-uy/money`. A server that keeps the readings, answers an API and
 * has a panel to add currencies and pairs is `exchange-rates-uy/server`, on any
 * database (`/sqlite`, `/d1`, `/postgres`) and any platform (`/worker`, `/node`,
 * `/lambda`, or its `fetch` anywhere else).
 *
 * ## Two sources because they answer two questions
 *
 * The **BCU** (Banco Central del Uruguay) is the official one (`bcu.ts`): buying
 * and selling, once a working day. **ExchangeRate-API** is the market
 * (`market.ts`): one number, every currency, every day, read by whoever shows it
 * (its terms let no server hand it on, so `exchange-rates-uy/server` does not read
 * it; the clients do). Neither replaces the other
 * and that is why they are two readings and not an average: an average of an
 * official rate and a market one is a figure that is true nowhere.
 *
 * ## And the IPC
 *
 * INE's consumer price index (`ipc.ts`), Uruguay's official inflation, month by month since July 1937: the package
 * ships it (`data/ipc.json`) and every client reads the newest release's copy, with the arithmetic that carries an
 * amount from one month to another.
 */

export * from "./rates/types.ts";
export * from "./rates/time.ts";
export * from "./rates/convert.ts";
export {
  BCU_CURRENCIES,
  BCU_PAGE,
  BCU_QUOTE,
  PATIENCE,
  bcuBetween,
  bcuCode,
  bcuOn,
  bcuPairs,
  fetchBcu,
  latestBcu,
  type BcuReading,
} from "./rates/bcu.ts";
export {
  MARKET_CREDIT, PAST_MARKET_CREDIT, PAST_MARKET_FROM, archiveUrls, fetchMarket, floatingArchiveUrls, forgetArchive, marketCredit, marketPairs,
  marketTable, pastMarketTable, plausibleTable, type MarketMonth, type MarketSource, type MarketTable, type PastMarketOptions,
} from "./rates/market.ts";
export {
  IPC_FROM, adjustBy, floatingIpcUrls, forgetIpc, ipcBetween, ipcDue, ipcFactor, ipcFile, ipcOn, ipcUrls, plausibleIpc, uiAhead,
  type Adjustment, type Ipc, type IpcEntry, type IpcFile, type IpcMonth, type IpcRead, type UiDay,
} from "./rates/ipc.ts";
/** This package's version: the market's archive is read as this version shipped it. */
export { VERSION } from "./version.ts";
