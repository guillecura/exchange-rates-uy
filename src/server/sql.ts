/**
 * What a database has to give the server: run a statement, read rows, and run
 * several at once. That is all, so any database a backend has will do:
 *
 *   SQLite      `sqliteSql(db)` over node:sqlite, better-sqlite3 or bun:sqlite
 *               (`exchange-rates-uy/sqlite`), a file on a server or a laptop.
 *   D1          `d1Sql(env.DB)`, Cloudflare's (`exchange-rates-uy/d1`).
 *   Postgres    `pgSql(client)` over node-postgres, Neon, Vercel Postgres, Supabase,
 *               RDS, PGlite (`exchange-rates-uy/postgres`), or `postgresJsSql(sql)`
 *               over postgres.js, which is what Supabase's Edge Functions use.
 *
 * Queries are written once, with `?` for each value and `{name}` for each table:
 * the store turns `?` into `$1, $2…` on Postgres, and the server turns `{name}`
 * into the table's name with its prefix (`rates_` unless told otherwise), so the
 * tables sit beside an app's own without a clash.
 */
export interface Sql {
  readonly dialect: "sqlite" | "postgres";
  all<T>(sql: string, params?: readonly unknown[]): Promise<T[]>;
  run(sql: string, params?: readonly unknown[]): Promise<{ changes: number }>;
  /** Several statements, all or none. */
  batch(statements: readonly (readonly [string, readonly unknown[]])[]): Promise<void>;
}

/** The same database with `{name}` written as the prefixed table's name in every statement. */
export function withTables(sql: Sql, prefix: string): Sql {
  if (!/^[a-z_][a-z0-9_]*$/i.test(prefix)) throw new Error(`a table prefix is letters, digits and underscores: ${prefix}`);
  const name = (s: string) => s.replace(/\{([a-z_]+)\}/g, (_, t: string) => `${prefix}${t}`);
  return {
    dialect: sql.dialect,
    all: (s, p) => sql.all(name(s), p),
    run: (s, p) => sql.run(name(s), p),
    batch: (list) => sql.batch(list.map(([s, p]) => [name(s), p] as const)),
  };
}

/**
 * The schema, as a list that only grows: each entry runs once, in order, and the
 * count of those that ran is kept in `{meta}`. A change to a table is a new entry,
 * never an edit to one that shipped. Written in the SQL both dialects read
 * (`double precision`, integers for flags, days as `YYYY-MM-DD` text).
 *
 * What is kept is what the sources said and nothing derived from it: the bank's
 * reading of each currency per day (`{official}`) and the market's table per day
 * (`{market}`: whole for the newest days, the past only for `pastCurrencies`). A pair
 * is arithmetic on those, done when it is asked for, so a pair added today has its
 * history at once (the market's past, once the ticks keep it for a new currency) and
 * turning one around is swapping its two sides.
 */
export const MIGRATIONS: readonly string[] = [
  `create table if not exists {currency} (
    iso text primary key,
    symbol text not null default '',
    active integer not null default 1,
    sort integer not null default 0
  )`,
  `create table if not exists {pair} (
    pair text primary key,
    base text not null,
    quote text not null,
    active integer not null default 1,
    sort integer not null default 0,
    favourite integer not null default 0
  )`,
  `create table if not exists {official} (
    day text not null,
    iso text not null,
    buy double precision not null,
    sell double precision not null,
    usd double precision,
    fetched_at bigint not null,
    primary key (day, iso)
  )`,
  `create table if not exists {market} (
    day text not null,
    iso text not null,
    per_usd double precision not null,
    fetched_at bigint not null,
    primary key (day, iso)
  )`,
  `create table if not exists {slot} (
    day text not null,
    slot text not null,
    primary key (day, slot)
  )`,
  `create table if not exists {log} (
    at bigint not null,
    job text not null,
    ok integer not null,
    detail text
  )`,
  `create index if not exists {log}_at on {log} (at)`,
  // Whose table a market day is: 'live' (ExchangeRate-API, read on its day) or 'past' (a day gone by, filled in).
  `alter table {market} add column source text not null default 'live'`,
  // Until 1.6.1 a currency's arbitrage was kept as the bank sent it, which is units per dollar for all but these:
  // kept from now on as dollars per unit, as `usd` always said.
  `update {official} set usd = 1.0 / usd
    where usd is not null and usd > 0 and iso not in ('USD', 'EUR', 'GBP', 'AUD', 'NZD', 'XDR', 'UP', 'UI')`,
];

/**
 * The (iso, day) indexes a pair's history reads by: its two currencies' rows and nothing else, where the (day, iso) key
 * reads every currency of every day in the range (about 160 rows a day for a whole market table). They are not in
 * `MIGRATIONS`, which run on a request before it is answered: building one writes an entry per row already kept, and a
 * free D1 counts each as a row written (100,000 a day), so a market table kept whole for years would spend more than a
 * day's on its first request. The ticks build each once that is cheap (`indexWhenSmall`), and `{meta}` says so
 * (`market_index`, `official_index`); until then a history reads by the day's key, as it always did.
 */
export const ISO_DAY_INDEXES = {
  market: `create index if not exists {market}_iso_day on {market} (iso, day)`,
  official: `create index if not exists {official}_iso_day on {official} (iso, day)`,
} as const;

/** Whether `ISO_DAY_INDEXES`' index of `table` is in the database (made by an earlier build, or by hand). */
export async function hasIsoDayIndex(sql: Sql, table: keyof typeof ISO_DAY_INDEXES): Promise<boolean> {
  const [row] = sql.dialect === "postgres"
    ? await sql.all<{ found: boolean }>(`select to_regclass('{${table}}_iso_day') is not null as found`)
    : await sql.all<{ found: number }>(`select count(*) as found from sqlite_master where type = 'index' and name = '{${table}}_iso_day' collate nocase`);
  return Boolean(row && (row.found === true || Number(row.found) > 0));
}

/**
 * A list of values bound as one parameter, `JSON.stringify(list)`: `iso not in (${valuesOf(sql)})`. D1 binds at most a
 * hundred parameters a statement, so a list of any length goes as one. On Postgres the parameter is text, made jsonb in
 * the statement: a parameter Postgres takes for jsonb is encoded again by a driver that encodes json itself (postgres.js
 * sends the list as a JSON string, which has no elements).
 */
export const valuesOf = (sql: Pick<Sql, "dialect">) =>
  sql.dialect === "postgres" ? "select jsonb_array_elements_text(cast(cast(? as text) as jsonb))" : "select value from json_each(?)";

/** Brings a database up to the last entry of `MIGRATIONS`. Safe to call on every start. */
export async function migrate(sql: Sql): Promise<void> {
  await sql.run(`create table if not exists {meta} (key text primary key, value text not null)`);
  const [row] = await sql.all<{ value: string }>(`select value from {meta} where key = 'schema'`);
  const done = row ? Number(row.value) : 0;
  for (let i = done; i < MIGRATIONS.length; i += 1) {
    await sql.batch([
      [MIGRATIONS[i]!, []],
      [`insert into {meta} (key, value) values ('schema', ?) on conflict (key) do update set value = excluded.value`, [String(i + 1)]],
    ]);
  }
}
