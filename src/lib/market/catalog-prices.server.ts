import "server-only";

import { inArray } from "drizzle-orm";

import { withCacheDb } from "@/db/safe-db";
import { catalogPrices } from "@/db/schema";
import { splitFinishSlug } from "@/lib/card-finish";
import { isOnlyFirstEdition, type CatalogPrice } from "@/lib/market/catalog-market";
import { catalogSlugCandidates } from "@/lib/market/tcgdex-set-ids";

/**
 * The daily TCGplayer price of any card, whether or not somebody has opened it.
 * Filled by `tcgplayer-sync.server.ts`. A slow or missing database means none.
 */
export async function loadCatalogPrices(
  slugs: string[],
  timeoutMs = 1_000,
): Promise<Map<string, CatalogPrice>> {
  // One row holds every edition. Some links also name an English card with its language in front.
  const stored = (slug: string) => splitFinishSlug(slug.replace(/^en--/, "")).slug;
  const candidates = new Map(slugs.map((slug) => [slug, catalogSlugCandidates(stored(slug))]));
  const rows = slugs.length
    ? await withCacheDb(
        (db) =>
          db
            .select()
            .from(catalogPrices)
            .where(inArray(catalogPrices.slug, [...new Set([...candidates.values()].flat())])),
        { timeoutMs },
      )
    : null;
  const bySlug = new Map((rows ?? []).map((row) => [row.slug, row]));
  return new Map(
    slugs.flatMap((slug): Array<[string, CatalogPrice]> => {
      // A card once filed under two ids keeps an old row that no longer changes.
      const row = candidates
        .get(slug)
        ?.flatMap((candidate) => bySlug.get(candidate) ?? [])
        .sort((left, right) => right.asOf.getTime() - left.asOf.getTime())[0];
      return row
        ? [
            [
              slug,
              {
                productId: row.productId,
                prices: row.prices,
                asOf: row.asOf.toISOString(),
                // English sets sell an Unlimited print beside it, at quite another price.
                isOnlyFirstEdition:
                  slug.startsWith("ja--") && !slug.endsWith("-unlimited") && isOnlyFirstEdition(row.prices),
              },
            ],
          ]
        : [];
    }),
  );
}
