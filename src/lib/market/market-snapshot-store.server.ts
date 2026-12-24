import "server-only";

import fs from "node:fs";
import path from "node:path";

import Database from "better-sqlite3";

import {
  isFreshTimestamp,
  SNAPSHOT_PRICE_MAX_AGE_MS,
  SNAPSHOT_PSA_MAX_AGE_MS,
  type PriceObservation,
  type SnapshotMarket,
  type SnapshotPsa,
} from "@/lib/market/market-snapshot";
import type { CardLanguageFilter, TcgCard } from "@/types/pokemon";

/**
 * Local store written by `npm run crawl:market`. A missing or unreadable file
 * simply means "no snapshot". Pages read through market-snapshot-reader, which
 * falls back to the copy published to Postgres when there is no local file.
 */

/**
 * ok       raw price stored
 * unpriced matched print, no fresh marketplace price
 * pending  no confident identity match, so nothing was stored
 * error    the source failed; retried on the next run
 */
export type SnapshotStatus = "ok" | "unpriced" | "pending" | "error";
export type PsaCrawlStatus = "ok" | "no_match" | "blocked" | "error" | "skipped";

export type SnapshotWrite = {
  slug: string;
  /** The slug this print has when a page is built from TCGdex. */
  catalogSlug?: string;
  language: string;
  status: SnapshotStatus;
  attemptedAt: string;
  error?: string | null;
  card?: TcgCard;
  market?: SnapshotMarket;
  momentumScore?: number;
  psaStatus?: PsaCrawlStatus;
  psaError?: string | null;
  psa?: SnapshotPsa;
};

export type StoredSnapshot = {
  card: TcgCard;
  market: SnapshotMarket | null;
  psa: SnapshotPsa | null;
  /** Last time the raw price was looked up, whether or not one was found. */
  updatedAt: string | null;
  /** Last time a slab source answered, even with nothing. Null: never asked, or it failed. */
  psaCheckedAt: string | null;
};

export type SnapshotDb = InstanceType<typeof Database>;

type SnapshotRow = {
  slug: string;
  catalog_slug: string | null;
  card_json: string | null;
  market_json: string | null;
  price_as_of: string | null;
  psa_json: string | null;
  psa_fetched_at: string | null;
  updated_at: string | null;
  psa_checked_at: string | null;
};

/** A source that answered counts as checked; one that refused or failed does not. */
export const PSA_CHECKED_AT_SQL =
  "CASE WHEN psa_status = 'no_match' THEN attempted_at ELSE psa_fetched_at END";

export function marketSnapshotDbPath() {
  return (
    process.env.MARKET_SNAPSHOT_DB_PATH?.trim() ||
    path.join(process.cwd(), "data", "pokemon-market-snapshots.sqlite")
  );
}

/** Read-write handle for the crawler. Creates the schema on first use. */
export function openMarketSnapshotDb(dbPath = marketSnapshotDbPath()): SnapshotDb {
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS market_snapshots (
      slug TEXT PRIMARY KEY,
      catalog_slug TEXT,
      language_code TEXT NOT NULL,
      status TEXT NOT NULL,
      last_error TEXT,
      attempted_at TEXT NOT NULL,
      market_price_usd REAL,
      price_source TEXT,
      price_as_of TEXT,
      week_change_percent REAL,
      week_change_usd REAL,
      week_change_basis TEXT,
      momentum_score REAL NOT NULL DEFAULT 0,
      market_json TEXT,
      card_json TEXT,
      psa_status TEXT,
      psa_error TEXT,
      psa_total_certified INTEGER,
      psa_json TEXT,
      psa_fetched_at TEXT,
      updated_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_market_snapshots_momentum
      ON market_snapshots(momentum_score DESC);
    CREATE INDEX IF NOT EXISTS idx_market_snapshots_catalog_slug
      ON market_snapshots(catalog_slug);

    CREATE TABLE IF NOT EXISTS market_price_observations (
      slug TEXT NOT NULL,
      observed_on TEXT NOT NULL,
      source TEXT NOT NULL,
      price_usd REAL NOT NULL,
      PRIMARY KEY (slug, observed_on, source)
    ) WITHOUT ROWID;
  `);
  const columns = db.pragma("table_info(market_snapshots)") as Array<{ name: string }>;
  if (!columns.some((column) => column.name === "updated_at")) {
    db.exec("ALTER TABLE market_snapshots ADD COLUMN updated_at TEXT");
    db.exec("UPDATE market_snapshots SET updated_at = attempted_at");
  }
  return db;
}

export function readObservations(db: SnapshotDb, slug: string): PriceObservation[] {
  return db
    .prepare(
      `SELECT observed_on AS observedOn, source, price_usd AS priceUsd
       FROM market_price_observations WHERE slug = ? ORDER BY observed_on`,
    )
    .all(slug) as PriceObservation[];
}

/** PSA data the crawler already holds for a print, if it is still in date. */
export function readStoredPsa(db: SnapshotDb, slug: string, nowMs: number): SnapshotPsa | null {
  const row = db
    .prepare("SELECT psa_json, psa_fetched_at FROM market_snapshots WHERE slug = ?")
    .get(slug) as Pick<SnapshotRow, "psa_json" | "psa_fetched_at"> | undefined;
  return row && isFreshTimestamp(row.psa_fetched_at, SNAPSHOT_PSA_MAX_AGE_MS, nowMs)
    ? parseJson<SnapshotPsa>(row.psa_json)
    : null;
}

export function recordObservation(db: SnapshotDb, slug: string, observation: PriceObservation) {
  db.prepare(
    `INSERT INTO market_price_observations (slug, observed_on, source, price_usd)
     VALUES (@slug, @observedOn, @source, @priceUsd)
     ON CONFLICT(slug, observed_on, source) DO UPDATE SET price_usd = excluded.price_usd`,
  ).run({ slug, ...observation });
}

/**
 * A failed attempt updates only the status columns, so the last good price and
 * PSA data stay in place with their own dates.
 */
export function writeSnapshot(db: SnapshotDb, input: SnapshotWrite) {
  const { market, psa } = input;
  const percent = market?.weekMove?.percent ?? null;

  db.prepare(
    `INSERT INTO market_snapshots (
       slug, catalog_slug, language_code, status, last_error, attempted_at,
       market_price_usd, price_source, price_as_of,
       week_change_percent, week_change_usd, week_change_basis, momentum_score,
       market_json, card_json,
       psa_status, psa_error, psa_total_certified, psa_json, psa_fetched_at, updated_at
     ) VALUES (
       @slug, @catalogSlug, @language, @status, @error, @attemptedAt,
       @price, @source, @asOf, @percent, @changeUsd, @basis, @momentum,
       @marketJson, @cardJson,
       @psaStatus, @psaError, @psaTotal, @psaJson, @psaFetchedAt, @attemptedAt
     )
     ON CONFLICT(slug) DO UPDATE SET
       catalog_slug = COALESCE(excluded.catalog_slug, catalog_slug),
       status = excluded.status,
       last_error = excluded.last_error,
       attempted_at = excluded.attempted_at,
       updated_at = excluded.updated_at,
       card_json = COALESCE(excluded.card_json, card_json),
       psa_status = COALESCE(excluded.psa_status, psa_status),
       psa_error = CASE WHEN excluded.psa_status IS NULL THEN psa_error ELSE excluded.psa_error END
       ${
         market
           ? `, market_price_usd = excluded.market_price_usd,
              price_source = excluded.price_source,
              price_as_of = excluded.price_as_of,
              week_change_percent = excluded.week_change_percent,
              week_change_usd = excluded.week_change_usd,
              week_change_basis = excluded.week_change_basis,
              momentum_score = excluded.momentum_score,
              market_json = excluded.market_json`
           : ""
       }
       ${
         psa
           ? `, psa_total_certified = excluded.psa_total_certified,
              psa_json = excluded.psa_json,
              psa_fetched_at = excluded.psa_fetched_at`
           : ""
       }`,
  ).run({
    slug: input.slug,
    catalogSlug: input.catalogSlug ?? null,
    language: input.language,
    status: input.status,
    error: input.error ?? null,
    attemptedAt: input.attemptedAt,
    price: market?.priceUsd ?? null,
    source: market?.source ?? null,
    asOf: market?.asOf ?? null,
    percent,
    changeUsd:
      market && percent !== null ? market.priceUsd - market.priceUsd / (1 + percent) : null,
    basis: market?.weekMove?.basis ?? null,
    momentum: input.momentumScore ?? 0,
    marketJson: market ? JSON.stringify(market) : null,
    cardJson: input.card ? JSON.stringify(input.card) : null,
    psaStatus: input.psaStatus ?? null,
    psaError: input.psaError ?? null,
    psaTotal: psa?.population?.totalCertified ?? null,
    psaJson: psa ? JSON.stringify(psa) : null,
    psaFetchedAt: psa?.fetchedAt ?? null,
  });
}

/** Stores slab detail collected after the card itself, leaving its crawl status alone. */
export function writeStoredPsa(db: SnapshotDb, slug: string, psa: SnapshotPsa, updatedAt: string) {
  db.prepare(
    `UPDATE market_snapshots
     SET psa_json = ?, psa_total_certified = ?, psa_fetched_at = ?, updated_at = ?
     WHERE slug = ?`,
  ).run(
    JSON.stringify(psa),
    psa.population?.totalCertified ?? null,
    psa.fetchedAt,
    updatedAt,
    slug,
  );
}

const globalForSnapshots = globalThis as unknown as {
  __pokedexMarketSnapshots?: { path: string; db: SnapshotDb };
};

/** Whether this machine has crawled. The deployed app has not, and reads Postgres instead. */
export function hasLocalSnapshots() {
  return getSnapshotReader() !== null;
}

function getSnapshotReader(): SnapshotDb | null {
  const dbPath = marketSnapshotDbPath();
  const open = globalForSnapshots.__pokedexMarketSnapshots;
  if (open?.path === dbPath) {
    return open.db;
  }

  // Checked on every miss so the first crawl shows up without a restart.
  if (!fs.existsSync(dbPath)) {
    return null;
  }

  try {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    open?.db.close();
    globalForSnapshots.__pokedexMarketSnapshots = { path: dbPath, db };
    return db;
  } catch {
    return null;
  }
}

function parseJson<T>(value: string | null): T | null {
  if (!value) {
    return null;
  }
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

/** Drops whatever has aged out, so callers only ever see usable data. */
export function toStoredSnapshot(
  row: {
    card: TcgCard | null;
    market: SnapshotMarket | null;
    priceAsOf: string | null;
    psa: SnapshotPsa | null;
    psaFetchedAt: string | null;
    updatedAt: string | null;
    psaCheckedAt: string | null;
  },
  nowMs: number,
): StoredSnapshot | null {
  return row.card
    ? {
        card: row.card,
        market: isFreshTimestamp(row.priceAsOf, SNAPSHOT_PRICE_MAX_AGE_MS, nowMs) ? row.market : null,
        psa: isFreshTimestamp(row.psaFetchedAt, SNAPSHOT_PSA_MAX_AGE_MS, nowMs) ? row.psa : null,
        updatedAt: row.updatedAt,
        psaCheckedAt: row.psaCheckedAt,
      }
    : null;
}

function rowToSnapshot(row: SnapshotRow, nowMs: number): StoredSnapshot | null {
  return toStoredSnapshot(
    {
      card: parseJson(row.card_json),
      market: parseJson(row.market_json),
      priceAsOf: row.price_as_of,
      psa: parseJson(row.psa_json),
      psaFetchedAt: row.psa_fetched_at,
      updatedAt: row.updated_at,
      psaCheckedAt: row.psa_checked_at,
    },
    nowMs,
  );
}

const SNAPSHOT_COLUMNS =
  `slug, catalog_slug, card_json, market_json, price_as_of, psa_json, psa_fetched_at,
   updated_at, ${PSA_CHECKED_AT_SQL} AS psa_checked_at`;

/**
 * Keyed by the slug that was asked for. The same print is linked as `sv8-247`
 * or, when a page came from TCGdex, as `sv08-247`; both find the stored row.
 */
export function readSnapshots(
  slugs: string[],
  nowMs = Date.now(),
  source: SnapshotDb | null = getSnapshotReader(),
): Map<string, StoredSnapshot> {
  const found = new Map<string, StoredSnapshot>();
  const db = slugs.length ? source : null;
  if (!db) {
    return found;
  }

  const wanted = new Set(slugs);
  const marks = slugs.map(() => "?").join(",");
  try {
    const rows = db
      .prepare(
        `SELECT ${SNAPSHOT_COLUMNS} FROM market_snapshots
         WHERE slug IN (${marks}) OR catalog_slug IN (${marks})`,
      )
      .all(...slugs, ...slugs) as SnapshotRow[];
    for (const row of rows) {
      const snapshot = rowToSnapshot(row, nowMs);
      for (const key of [row.catalog_slug, row.slug]) {
        if (snapshot && key && wanted.has(key)) {
          found.set(key, snapshot);
        }
      }
    }
  } catch {
    // A snapshot is an optional overlay; a locked or damaged file must not break a page.
  }
  return found;
}

/** Fresh movers, strongest first. */
export function readMomentumSnapshots(
  language: CardLanguageFilter,
  limit: number,
  nowMs = Date.now(),
): StoredSnapshot[] {
  const db = getSnapshotReader();
  if (!db) {
    return [];
  }

  try {
    const rows = db
      .prepare(
        `SELECT ${SNAPSHOT_COLUMNS} FROM market_snapshots
         WHERE momentum_score > 0 AND price_as_of >= @cutoff
           AND (@language = 'all' OR language_code = @language)
         ORDER BY momentum_score DESC LIMIT @limit`,
      )
      .all({
        language,
        limit,
        cutoff: new Date(nowMs - SNAPSHOT_PRICE_MAX_AGE_MS).toISOString(),
      }) as SnapshotRow[];
    return rows.flatMap((row) => rowToSnapshot(row, nowMs) ?? []);
  } catch {
    return [];
  }
}
