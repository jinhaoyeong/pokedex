import "server-only";

import { and, eq, notLike, sql } from "drizzle-orm";

import { getDb } from "@/db/client";
import { cardsCatalog, catalogPrices, tcgplayerGroups } from "@/db/schema";
import { withCatalogHistory } from "@/lib/market/catalog-market";
import { canonicalSnapshotSlug } from "@/lib/market/market-snapshot";
import {
  indexPrints,
  matchTcgplayerGroup,
  readTcgplayerPrices,
  type CatalogPrint,
  type TcgplayerPrice,
  type TcgplayerProduct,
} from "@/lib/market/tcgplayer-catalog";
import {
  loadJapaneseNames,
  speciesInEnglishTitle,
  speciesOnJapaneseCard,
} from "@/lib/pokemon-name-db.server";

/**
 * Copies TCGplayer's market prices for the whole catalog into our own database,
 * from the files https://tcgcsv.com publishes once a day. Its rules: read them
 * once a day from a scheduled job and never while a visitor waits, look at
 * last-updated.txt first, name the application, and leave a pause between
 * requests. Safe to stop and run again: finished groups are not read twice.
 */
const BASE_URL = "https://tcgcsv.com";
const USER_AGENT = "PokePokedex/1.0.0";
const PAUSE_MS = 100;
const REQUEST_TIMEOUT_MS = 15_000;
const CATEGORIES = [
  { id: 3, language: "en" },
  { id: 85, language: "ja" },
] as const;

const DAY_MS = 86_400_000;
/** Which product is which card only changes while a set is new. */
const PRODUCTS_MAX_AGE_MS = 30 * DAY_MS;
const NEW_SET_MS = 120 * DAY_MS;
const NEW_SET_PRODUCTS_MAX_AGE_MS = 3 * DAY_MS;
const WRITE_BATCH = 500;

type Group = { groupId: number; name: string; publishedOn?: string };
type StoredGroup = typeof tcgplayerGroups.$inferSelect;
type Language = (typeof CATEGORIES)[number]["language"];

async function readFile(pathname: string) {
  const response = await fetch(`${BASE_URL}/${pathname}`, {
    headers: { "User-Agent": USER_AGENT },
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  await new Promise((done) => setTimeout(done, PAUSE_MS));
  if (!response.ok) {
    throw new Error(`tcgcsv.com returned HTTP ${response.status} for ${pathname}`);
  }
  return response;
}

async function readResults<T>(pathname: string): Promise<T[]> {
  const body = (await (await readFile(pathname)).json()) as { results?: T[] };
  return body.results ?? [];
}

function productsAreDue(group: Group, stored: StoredGroup | undefined, nowMs: number) {
  if (!stored?.productsAt) {
    return true;
  }
  const isNew = nowMs - Date.parse(group.publishedOn ?? "") < NEW_SET_MS;
  // Spread over ten days, so the older sets do not all come due together.
  const maxAge = isNew
    ? NEW_SET_PRODUCTS_MAX_AGE_MS
    : PRODUCTS_MAX_AGE_MS + (group.groupId % 10) * DAY_MS;
  return nowMs - stored.productsAt.getTime() > maxAge;
}

/** Our own cards in one language. Null when they or the Japanese names cannot be read, so nothing can be matched. */
async function loadPrints(language: Language) {
  if (language === "ja" && !(await loadJapaneseNames())) {
    return null;
  }
  const rows = await getDb()
    .select({
      cardId: cardsCatalog.cardId,
      setId: cardsCatalog.setId,
      collectorNumber: cardsCatalog.collectorNumber,
      name: cardsCatalog.name,
      localizedName: cardsCatalog.localizedName,
    })
    .from(cardsCatalog)
    .where(and(eq(cardsCatalog.languageCode, language), notLike(cardsCatalog.cardId, "official-%")));
  if (!rows.length) {
    return null;
  }
  return indexPrints(
    rows.map((row): CatalogPrint => {
      const printed = row.localizedName ?? row.name;
      return {
        slug: canonicalSnapshotSlug(language, row.cardId),
        language,
        setId: row.setId,
        collectorNumber: row.collectorNumber,
        name: row.name,
        // Two Pokemon on one card can be named in either order.
        species:
          language === "ja" && !/[&＆]/.test(printed)
            ? (speciesOnJapaneseCard(printed) ?? speciesInEnglishTitle(printed))
            : null,
      };
    }),
  );
}

async function savePrices(
  groupId: number,
  products: Record<string, string>,
  rows: TcgplayerPrice[],
  asOf: string,
) {
  const db = getDb();
  const stored = new Map(
    (await db.select().from(catalogPrices).where(eq(catalogPrices.groupId, groupId))).map((row) => [
      row.slug,
      row,
    ]),
  );
  const today = readTcgplayerPrices(rows);
  const values = Object.entries(products).flatMap(([id, slug]) => {
    const productId = Number(id);
    const prices = today.get(productId);
    const before = stored.get(slug);
    return prices
      ? [
          {
            slug,
            productId,
            groupId,
            prices: withCatalogHistory(
              prices,
              asOf,
              before?.productId === productId
                ? { prices: before.prices, asOf: before.asOf.toISOString() }
                : null,
            ),
            asOf: new Date(asOf),
          },
        ]
      : [];
  });
  for (let start = 0; start < values.length; start += WRITE_BATCH) {
    await db
      .insert(catalogPrices)
      .values(values.slice(start, start + WRITE_BATCH))
      .onConflictDoUpdate({
        target: catalogPrices.slug,
        set: {
          productId: sql`excluded.product_id`,
          groupId: sql`excluded.group_id`,
          prices: sql`excluded.prices`,
          asOf: sql`excluded.as_of`,
        },
      });
  }
  return values.length;
}

export type TcgplayerSyncResult = {
  asOf: string;
  /** Groups whose prices were read in this run. */
  groups: number;
  prices: number;
  matchedGroups: number;
  failed: number;
  /** Groups left for the next run because the time was up. */
  remaining: number;
  elapsedMs: number;
};

export async function syncTcgplayerPrices({
  forMs,
  nowMs = Date.now(),
}: {
  forMs: number;
  nowMs?: number;
}): Promise<TcgplayerSyncResult> {
  const startedAt = Date.now();
  const db = getDb();
  const asOf = new Date((await (await readFile("last-updated.txt")).text()).trim()).toISOString();
  const result: TcgplayerSyncResult = {
    asOf,
    groups: 0,
    prices: 0,
    matchedGroups: 0,
    failed: 0,
    remaining: 0,
    elapsedMs: 0,
  };
  const stored = new Map((await db.select().from(tcgplayerGroups)).map((row) => [row.groupId, row]));
  const species = new Map<string, string | null>();
  const speciesOf = (title: string) => {
    if (!species.has(title)) {
      species.set(title, speciesInEnglishTitle(title));
    }
    return species.get(title) ?? null;
  };

  for (const { id: categoryId, language } of CATEGORIES) {
    const isCurrent = (group: StoredGroup | undefined) =>
      Boolean(group?.pricesAsOf && group.pricesAsOf.getTime() >= Date.parse(asOf));
    const groups = (await readResults<Group>(`tcgplayer/${categoryId}/groups`))
      .map((group) => ({ group, needsProducts: productsAreDue(group, stored.get(group.groupId), nowMs) }))
      .filter(
        ({ group, needsProducts }) =>
          needsProducts ||
          (stored.get(group.groupId)?.setId && !isCurrent(stored.get(group.groupId))),
      )
      // Prices of known sets first. Working out new sets can wait for the next run.
      .sort((left, right) => Number(left.needsProducts) - Number(right.needsProducts));
    let prints: Awaited<ReturnType<typeof loadPrints>> | undefined;

    for (const { group, needsProducts } of groups) {
      if (Date.now() - startedAt > forMs) {
        result.remaining += 1;
        continue;
      }
      try {
        const known = stored.get(group.groupId);
        let match = known?.setId ? { setId: known.setId, products: known.products } : null;
        let productsAt = known?.productsAt ?? null;
        if (needsProducts) {
          if (prints === undefined) {
            prints = await loadPrints(language);
          }
          if (prints) {
            const products = await readResults<TcgplayerProduct>(
              `tcgplayer/${categoryId}/${group.groupId}/products`,
            );
            match = matchTcgplayerGroup(group, products, prints, speciesOf);
            productsAt = new Date(nowMs);
          }
        }
        if (match) {
          const rows = await readResults<TcgplayerPrice>(
            `tcgplayer/${categoryId}/${group.groupId}/prices`,
          );
          result.prices += await savePrices(group.groupId, match.products, rows, asOf);
          result.matchedGroups += 1;
        }
        const values = {
          categoryId,
          name: group.name,
          setId: match?.setId ?? null,
          products: match?.products ?? {},
          productsAt,
          pricesAsOf: match ? new Date(asOf) : null,
        };
        await db
          .insert(tcgplayerGroups)
          .values({ groupId: group.groupId, ...values })
          .onConflictDoUpdate({ target: tcgplayerGroups.groupId, set: values });
        result.groups += 1;
      } catch (error) {
        // One bad file must not cost the other sets. It stays due and is read tomorrow.
        console.error(`TCGplayer prices failed for "${group.name}"`, error);
        result.failed += 1;
        if (/HTTP (401|403|429)/.test(String(error)) || result.failed >= 5) {
          throw error;
        }
      }
    }
  }
  return { ...result, elapsedMs: Date.now() - startedAt };
}
