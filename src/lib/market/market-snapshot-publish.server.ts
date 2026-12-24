import "server-only";

import { sql } from "drizzle-orm";

import { getDb } from "@/db/client";
import { marketSnapshots } from "@/db/schema";
import { PSA_CHECKED_AT_SQL, type SnapshotDb } from "@/lib/market/market-snapshot-store.server";

const BATCH_SIZE = 100;

type LocalRow = {
  slug: string;
  catalog_slug: string | null;
  language_code: string;
  momentum_score: number;
  card_json: string;
  market_json: string | null;
  price_as_of: string | null;
  psa_json: string | null;
  psa_fetched_at: string | null;
  psa_checked_at: string | null;
  updated_at: string;
};

const date = (value: string | null) => (value ? new Date(value) : null);
const json = (value: string | null) => (value ? JSON.parse(value) : null);

const incoming = (column: string) => sql.raw(`excluded.${column}`);
const held = (column: string) => sql.raw(`"market_snapshots"."${column}"`);

/**
 * The live site looks cards up too, so either side can hold the newer half of a
 * row. A price or slab data is only replaced by one that is at least as recent.
 */
const PRICE_IS_NEWER = sql`(${incoming("market_json")} IS NOT NULL AND
  ${incoming("price_as_of")} >= COALESCE(${held("price_as_of")}, '-infinity'))`;
const PSA_IS_NEWER = sql`(${incoming("psa_json")} IS NOT NULL AND
  ${incoming("psa_fetched_at")} >= COALESCE(${held("psa_fetched_at")}, '-infinity') AND
  COALESCE(${incoming("psa_json")}->>'pricesAt', '') >= COALESCE(${held("psa_json")}->>'pricesAt', ''))`;
const newest = (column: string, isNewer: typeof PSA_IS_NEWER) =>
  sql`CASE WHEN ${isNewer} THEN ${incoming(column)} ELSE ${held(column)} END`;

function readRows(local: SnapshotDb) {
  return local
    .prepare(
      `SELECT slug, catalog_slug, language_code, momentum_score, card_json, market_json,
              price_as_of, psa_json, psa_fetched_at, updated_at,
              ${PSA_CHECKED_AT_SQL} AS psa_checked_at
       FROM market_snapshots
       WHERE card_json IS NOT NULL
       ORDER BY updated_at, slug`,
    )
    .all() as LocalRow[];
}

/** Writes every row of a snapshot file, or of a live lookup's scratch copy, to Postgres. */
export async function saveSnapshotRows(
  local: SnapshotDb,
  options: { only?: (row: LocalRow) => boolean; onBatch?: (done: number, total: number) => void } = {},
) {
  const db = getDb();
  const all = readRows(local);
  const rows = options.only ? all.filter(options.only) : all;
  for (let start = 0; start < rows.length; start += BATCH_SIZE) {
    const batch = rows.slice(start, start + BATCH_SIZE);
    await db
      .insert(marketSnapshots)
      .values(
        batch.map((row) => ({
          slug: row.slug,
          catalogSlug: row.catalog_slug,
          languageCode: row.language_code,
          momentumScore: row.momentum_score,
          cardJson: json(row.card_json),
          marketJson: json(row.market_json),
          priceAsOf: date(row.price_as_of),
          psaJson: json(row.psa_json),
          psaFetchedAt: date(row.psa_fetched_at),
          psaCheckedAt: date(row.psa_checked_at),
          updatedAt: new Date(row.updated_at),
        })),
      )
      .onConflictDoUpdate({
        target: marketSnapshots.slug,
        set: {
          catalogSlug: sql`COALESCE(${incoming("catalog_slug")}, ${held("catalog_slug")})`,
          languageCode: incoming("language_code"),
          cardJson: incoming("card_json"),
          momentumScore: newest("momentum_score", PRICE_IS_NEWER),
          marketJson: newest("market_json", PRICE_IS_NEWER),
          priceAsOf: newest("price_as_of", PRICE_IS_NEWER),
          psaJson: newest("psa_json", PSA_IS_NEWER),
          psaFetchedAt: newest("psa_fetched_at", PSA_IS_NEWER),
          psaCheckedAt: sql`GREATEST(${incoming("psa_checked_at")}, ${held("psa_checked_at")})`,
          updatedAt: sql`GREATEST(${incoming("updated_at")}, ${held("updated_at")})`,
        },
      });
    options.onBatch?.(Math.min(start + BATCH_SIZE, rows.length), rows.length);
  }
  return rows.length;
}

/**
 * Copies snapshots that are newer here than in Postgres, where the deployed app
 * reads them. Compared card by card, because the live site updates rows as well.
 * Oldest change first, so an interrupted run carries on from where it stopped.
 */
export async function publishMarketSnapshots(
  local: SnapshotDb,
  onBatch?: (done: number, total: number) => void,
) {
  const published = new Map(
    (
      await getDb()
        .select({ slug: marketSnapshots.slug, updatedAt: marketSnapshots.updatedAt })
        .from(marketSnapshots)
    ).map((row) => [row.slug, row.updatedAt.getTime()]),
  );
  return saveSnapshotRows(local, {
    only: (row) => Date.parse(row.updated_at) > (published.get(row.slug) ?? 0),
    onBatch,
  });
}
