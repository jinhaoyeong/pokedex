import "server-only";

import { and, desc, eq, gt, gte, inArray, or } from "drizzle-orm";

import { isDatabaseConfigured } from "@/db/client";
import { withCacheDb } from "@/db/safe-db";
import { marketSnapshots } from "@/db/schema";
import { SNAPSHOT_PRICE_MAX_AGE_MS } from "@/lib/market/market-snapshot";
import {
  hasLocalSnapshots,
  readMomentumSnapshots,
  readSnapshots,
  toStoredSnapshot,
  type StoredSnapshot,
} from "@/lib/market/market-snapshot-store.server";
import { renamedSlug } from "@/lib/market/tcgdex-set-ids";
import type { CardLanguageFilter } from "@/types/pokemon";

/**
 * Snapshots for pages. The machine that crawls reads its own file. Anywhere
 * else, such as the deployed site, they come from Postgres, filled by live
 * lookups and by `npm run crawl:publish`. A slow or missing database means
 * "no snapshot", never a slow or broken page.
 */
const READ_TIMEOUT_MS = 1_000;
/** One card's page can wait a little longer: a sleeping database needs about a second to wake. */
export const CARD_READ_TIMEOUT_MS = 2_000;
const MOVERS_TTL_MS = 5 * 60_000;

type PublishedRow = typeof marketSnapshots.$inferSelect;

function fromPublished(row: PublishedRow, nowMs: number) {
  return toStoredSnapshot(
    {
      card: row.cardJson,
      market: row.marketJson,
      priceAsOf: row.priceAsOf?.toISOString() ?? null,
      psa: row.psaJson,
      psaFetchedAt: row.psaFetchedAt?.toISOString() ?? null,
      updatedAt: row.updatedAt.toISOString(),
      psaCheckedAt: row.psaCheckedAt?.toISOString() ?? null,
    },
    nowMs,
  );
}

/**
 * Keyed by the slug that was asked for, like `readSnapshots`. Null means the
 * database did not answer, which is not the same as having nothing stored.
 */
export async function loadSnapshots(
  slugs: string[],
  { nowMs = Date.now(), timeoutMs = READ_TIMEOUT_MS }: { nowMs?: number; timeoutMs?: number } = {},
): Promise<Map<string, StoredSnapshot> | null> {
  if (hasLocalSnapshots()) {
    return readSnapshots(slugs, nowMs);
  }
  const found = new Map<string, StoredSnapshot>();
  if (!slugs.length) {
    return found;
  }

  const asked = [...slugs, ...slugs.flatMap((slug) => renamedSlug(slug) ?? [])];
  const rows = await withCacheDb(
    (db) =>
      db
        .select()
        .from(marketSnapshots)
        .where(or(inArray(marketSnapshots.slug, asked), inArray(marketSnapshots.catalogSlug, slugs))),
    { timeoutMs },
  );
  if (!rows) {
    return isDatabaseConfigured() ? null : found;
  }
  const wanted = new Set(slugs);
  const underOtherName = new Map<string, StoredSnapshot>();
  for (const row of rows) {
    const snapshot = fromPublished(row, nowMs);
    const renamed = renamedSlug(row.slug);
    if (snapshot?.psa && renamed) {
      underOtherName.set(renamed, snapshot);
    }
    for (const key of [row.catalogSlug, row.slug]) {
      if (snapshot && key && wanted.has(key)) {
        found.set(key, snapshot);
      }
    }
  }
  for (const [slug, snapshot] of underOtherName) {
    if (wanted.has(slug) && !found.get(slug)?.psa) {
      found.set(slug, snapshot);
    }
  }
  return found;
}

const movers = new Map<string, { at: number; snapshots: StoredSnapshot[] }>();

/** Fresh movers, strongest first. */
export async function loadMomentumSnapshots(
  language: CardLanguageFilter,
  limit: number,
  nowMs = Date.now(),
): Promise<StoredSnapshot[]> {
  if (hasLocalSnapshots()) {
    return readMomentumSnapshots(language, limit, nowMs);
  }
  const key = `${language}:${limit}`;
  const cached = movers.get(key);
  if (cached && nowMs - cached.at < MOVERS_TTL_MS) {
    return cached.snapshots;
  }

  const rows = await withCacheDb(
    (db) =>
      db
        .select()
        .from(marketSnapshots)
        .where(
          and(
            gt(marketSnapshots.momentumScore, 0),
            gte(marketSnapshots.priceAsOf, new Date(nowMs - SNAPSHOT_PRICE_MAX_AGE_MS)),
            language === "all" ? undefined : eq(marketSnapshots.languageCode, language),
          ),
        )
        .orderBy(desc(marketSnapshots.momentumScore))
        .limit(limit),
    { timeoutMs: READ_TIMEOUT_MS },
  );
  if (!rows) {
    // Not an answer, so it is not remembered as "no movers".
    return [];
  }
  const snapshots = rows.flatMap((row) => fromPublished(row, nowMs) ?? []);
  movers.set(key, { at: nowMs, snapshots });
  return snapshots;
}
