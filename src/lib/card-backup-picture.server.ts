import "server-only";

import { inArray, sql } from "drizzle-orm";

import { withCacheDb } from "@/db/safe-db";
import { tcgplayerGroups } from "@/db/schema";
import backupPictures from "@/data/backup-pictures.json";
import { loadCatalogPrices } from "@/lib/market/catalog-prices.server";
import { catalogSlugCandidates } from "@/lib/market/tcgdex-set-ids";

/**
 * English cards whose picture cannot be found through what they are sold as:
 * a TCGdex picture, or the number of a TCGplayer product. Each was compared with
 * the picture it stands in for.
 */
const CHECKED: Record<string, string | number> = backupPictures;

const productPicture = (productId: number | string) =>
  `https://tcgplayer-cdn.tcgplayer.com/product/${productId}_in_1000x1000.jpg`;

export function checkedBackupPicture(slugs: string[]): string | null {
  const known = slugs.map((slug) => CHECKED[slug]).find(Boolean);
  if (!known) {
    return null;
  }
  return typeof known === "number" ? productPicture(known) : `https://assets.tcgdex.net/en/${known}/high.webp`;
}

/** The product of a card nobody sells right now, which therefore has no price to find it by. */
async function linkedProduct(slugs: string[]) {
  const wanted = inArray(sql`product.value`, slugs);
  const rows = await withCacheDb((db) =>
    db
      .select({ productId: sql<string>`product.key` })
      .from(sql`${tcgplayerGroups}, jsonb_each_text(${tcgplayerGroups.products}) as product`)
      .where(wanted)
      .limit(1),
  );
  return rows?.[0]?.productId;
}

/** Another picture of a card, for when the catalog's own is missing. */
export async function backupPicture(slug: string): Promise<string | null> {
  const slugs = catalogSlugCandidates(slug.replace(/^en--/, ""));
  const checked = checkedBackupPicture(slugs);
  if (checked) {
    return checked;
  }
  const listed = await loadCatalogPrices(slugs);
  const productId = slugs.map((known) => listed.get(known)?.productId).find(Boolean) ?? (await linkedProduct(slugs));
  return productId ? productPicture(productId) : null;
}
