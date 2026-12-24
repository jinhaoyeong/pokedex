import "server-only";

import { max, sql } from "drizzle-orm";

import { getDb } from "@/db/client";
import { marketSnapshots } from "@/db/schema";
import type { SnapshotDb } from "@/lib/market/market-snapshot-store.server";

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
  updated_at: string;
};

const date = (value: string | null) => (value ? new Date(value) : null);
const json = (value: string | null) => (value ? JSON.parse(value) : null);

/**
 * Copies snapshots that changed since the last publish to Postgres, where the
 * deployed app reads them. Oldest change first, so an interrupted run carries
 * on from where it stopped.
 */
export async function publishMarketSnapshots(
  local: SnapshotDb,
  onBatch?: (done: number, total: number) => void,
) {
  const db = getDb();
  const [latest] = await db.select({ at: max(marketSnapshots.updatedAt) }).from(marketSnapshots);
  const since = latest?.at?.toISOString() ?? "";
  const rows = local
    .prepare(
      `SELECT slug, catalog_slug, language_code, momentum_score, card_json, market_json,
              price_as_of, psa_json, psa_fetched_at, updated_at
       FROM market_snapshots
       WHERE card_json IS NOT NULL AND updated_at >= ?
       ORDER BY updated_at, slug`,
    )
    .all(since) as LocalRow[];

  const incoming = (column: string) => sql.raw(`excluded.${column}`);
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
          updatedAt: new Date(row.updated_at),
        })),
      )
      .onConflictDoUpdate({
        target: marketSnapshots.slug,
        set: {
          catalogSlug: incoming("catalog_slug"),
          languageCode: incoming("language_code"),
          momentumScore: incoming("momentum_score"),
          cardJson: incoming("card_json"),
          marketJson: incoming("market_json"),
          priceAsOf: incoming("price_as_of"),
          psaJson: incoming("psa_json"),
          psaFetchedAt: incoming("psa_fetched_at"),
          updatedAt: incoming("updated_at"),
        },
      });
    onBatch?.(Math.min(start + BATCH_SIZE, rows.length), rows.length);
  }
  return rows.length;
}
