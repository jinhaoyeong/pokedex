import "server-only";

import { and, eq, notLike, sql } from "drizzle-orm";

import { getDb } from "@/db/client";
import { cardsCatalog, catalogPrices, pokemonSetsDict, tcgplayerGroups } from "@/db/schema";
import { resolveLocalizedSetEnglishName } from "@/lib/localized-set-market";
import { withCatalogHistory } from "@/lib/market/catalog-market";
import { canonicalSnapshotSlug } from "@/lib/market/market-snapshot";
import { catalogSetIdCandidates } from "@/lib/market/tcgdex-set-ids";
import {
  cardsOfTcgplayerGroup,
  groupSetCode,
  indexPrints,
  matchTcgplayerGroup,
  plainSetName,
  readTcgplayerPrices,
  tcgplayerPicture,
  type CatalogPrint,
  type GroupMatch,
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
/** A group with fewer of a set's cards than this is a starter deck that shares its code. */
const MIN_WHOLE_SHARE = 0.8;
/** Fewer cards than this are a gift box, not a set worth its own page. */
const MIN_NEW_SET_CARDS = 10;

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

type ThinSet = {
  setId: string;
  /** Unknown for a set that only TCGplayer lists. */
  total: number | null;
  code: string;
  releaseDate: string;
  /** Given for a set we do not know at all yet. */
  englishName?: string;
};

/** Japanese sets of which we hold less than half, by code and by name. No card catalog lists their cards. */
async function loadThinSets(prints: NonNullable<Awaited<ReturnType<typeof loadPrints>>>) {
  const sets = await getDb()
    .select({
      setId: pokemonSetsDict.setId,
      total: pokemonSetsDict.total,
      code: pokemonSetsDict.code,
      releaseDate: pokemonSetsDict.releaseDate,
    })
    .from(pokemonSetsDict)
    .where(eq(pokemonSetsDict.languageCode, "ja"));
  return new Map(
    sets.flatMap(({ total, ...set }): Array<[string, ThinSet]> => {
      const held = Math.max(
        ...catalogSetIdCandidates(set.setId).map((id) => prints.sets.get(id)?.length ?? 0),
      );
      if (!total || held >= total / 2) {
        return [];
      }
      return [set.setId, resolveLocalizedSetEnglishName(set.setId)].flatMap((name): Array<[string, ThinSet]> =>
        name ? [[plainSetName(name), { ...set, total }]] : [],
      );
    }),
  );
}

/**
 * Promo sets, start decks and the Diamond & Pearl era are in no card catalog.
 * Their code names them, unless several groups share it, as era-wide ones do.
 */
function newSetOf(group: Group, groups: Group[], prints: NonNullable<Awaited<ReturnType<typeof loadPrints>>>) {
  const code = groupSetCode(group.name);
  const isOwn =
    code &&
    groups.filter((other) => groupSetCode(other.name)?.toLowerCase() === code.toLowerCase()).length === 1 &&
    ![...prints.sets.keys()].some((setId) => setId.toLowerCase() === code.toLowerCase());
  return isOwn
    ? {
        setId: code,
        total: null,
        code: code.toUpperCase(),
        releaseDate: (group.publishedOn ?? "").slice(0, 10),
        englishName: group.name.replace(/^[^:]*:\s*/, ""),
      }
    : null;
}

/** Takes a set's cards from the group itself: number, name and picture all belong to the one product. */
async function addSetFromGroup(set: ThinSet, products: TcgplayerProduct[]): Promise<GroupMatch | null> {
  const cards = cardsOfTcgplayerGroup(products);
  if (cards.length < (set.total ? set.total * MIN_WHOLE_SHARE : MIN_NEW_SET_CARDS)) {
    return null;
  }
  const db = getDb();
  if (set.englishName) {
    await db
      .insert(pokemonSetsDict)
      .values({
        setId: set.setId,
        languageCode: "ja",
        name: set.englishName,
        englishName: set.englishName,
        code: set.code,
        series: "",
        releaseDate: set.releaseDate,
        printedTotal: cards.length,
        total: cards.length,
        searchText: `${set.englishName} ${set.setId}`.toLowerCase(),
      })
      .onConflictDoNothing();
  }
  await db
    .insert(cardsCatalog)
    .values(
      cards.map((card) => ({
        slug: canonicalSnapshotSlug("ja", `${set.setId}-${card.number}`),
        cardId: `${set.setId}-${card.number}`,
        languageCode: "ja",
        setId: set.setId,
        setCode: set.code,
        collectorNumber: card.number,
        printedTotal: set.total ?? cards.length,
        name: card.name,
        englishName: card.name,
        rarity: card.rarity,
        supertype: card.supertype,
        imageUrl: card.picture,
        releaseYear: Number.parseInt(set.releaseDate, 10) || null,
        searchText: `${card.name} ${set.setId} ${card.number}`.toLowerCase(),
      })),
    )
    .onConflictDoNothing();
  await db
    .update(pokemonSetsDict)
    .set({ total: cards.length })
    .where(and(eq(pokemonSetsDict.setId, set.setId), eq(pokemonSetsDict.languageCode, "ja")));
  return {
    setId: set.setId,
    products: Object.fromEntries(
      cards.map((card) => [card.productId, canonicalSnapshotSlug("ja", `${set.setId}-${card.number}`)]),
    ),
  };
}

/** Most Japanese sets come without pictures or rarities, and the product matched to a card has both. */
async function fillFacts(match: GroupMatch, products: TcgplayerProduct[]) {
  const facts = products.flatMap((product) => {
    const slug = match.products[product.productId];
    return slug
      ? [
          {
            card_id: slug.replace(/^ja--/, ""),
            url: tcgplayerPicture(product),
            rarity: product.extendedData?.find(({ name }) => name === "Rarity")?.value ?? "",
          },
        ]
      : [];
  });
  await getDb().execute(sql`
    update cards_catalog as card
    set image_url = case when coalesce(card.image_url, '') in ('', '/icon.svg') then found.url else card.image_url end,
        rarity = coalesce(nullif(card.rarity, ''), found.rarity)
    from jsonb_to_recordset(${JSON.stringify(facts)}::jsonb) as found(card_id text, url text, rarity text)
    where card.card_id = found.card_id
      and card.language_code = 'ja'
      and (coalesce(card.image_url, '') in ('', '/icon.svg') or coalesce(card.rarity, '') = '')`);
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
    const allGroups = await readResults<Group>(`tcgplayer/${categoryId}/groups`);
    const groups = allGroups
      .map((group) => ({ group, needsProducts: productsAreDue(group, stored.get(group.groupId), nowMs) }))
      .filter(
        ({ group, needsProducts }) =>
          needsProducts ||
          (stored.get(group.groupId)?.setId && !isCurrent(stored.get(group.groupId))),
      )
      // Prices of known sets first. Working out new sets can wait for the next run.
      .sort((left, right) => Number(left.needsProducts) - Number(right.needsProducts));
    let prints: Awaited<ReturnType<typeof loadPrints>> | undefined;
    let thinSets = new Map<string, ThinSet>();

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
            if (prints && language === "ja") {
              thinSets = await loadThinSets(prints);
            }
          }
          if (prints) {
            const products = await readResults<TcgplayerProduct>(
              `tcgplayer/${categoryId}/${group.groupId}/products`,
            );
            const thinSet =
              thinSets.get(plainSetName(groupSetCode(group.name) ?? "")) ??
              thinSets.get(plainSetName(group.name));
            match =
              (thinSet && (await addSetFromGroup(thinSet, products))) ??
              matchTcgplayerGroup(group, products, prints, speciesOf);
            const newSet = !match && language === "ja" ? newSetOf(group, allGroups, prints) : null;
            if (newSet) {
              match = await addSetFromGroup(newSet, products);
            }
            if (thinSet && match) {
              thinSets = new Map([...thinSets].filter(([, set]) => set.setId !== thinSet.setId));
            }
            if (match && language === "ja") {
              await fillFacts(match, products);
            }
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
