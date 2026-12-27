import "server-only";

import { and, eq, inArray, notLike, sql } from "drizzle-orm";

import { withCacheDb } from "@/db/safe-db";
import { cardsCatalog, catalogPrices, pokemonSetsDict } from "@/db/schema";
import { englishPart } from "@/lib/card-display-name";
import { buildCatalogIndex, type CatalogIndex, type SearchPrint } from "@/lib/catalog-search";
import { englishCardName, englishSetName } from "@/lib/english-card-name.server";
import { canonicalSnapshotSlug } from "@/lib/market/market-snapshot";
import { isCopy, isOwnGroupSet, ownGroupSetId, withoutReplacedCards } from "@/lib/market/tcgplayer-catalog";
import { catalogSetIdCandidates } from "@/lib/market/tcgdex-set-ids";
import { loadJapaneseNames, speciesOnJapaneseCard } from "@/lib/pokemon-name-db.server";
import type { CardLanguageCode } from "@/types/pokemon";

/** Languages we hold the whole catalog of. */
export const CATALOG_LANGUAGES = ["en", "ja"];
/** The catalog only grows in the daily sync, so a few hours old is as good as new. */
const REFRESH_MS = 3 * 60 * 60 * 1000;
const READ_TIMEOUT_MS = 15_000;
/** A search waits this long for the first copy, then the live catalogs answer it instead. */
const FIRST_WAIT_MS = 4_000;

/**
 * Japanese sets our first catalog holds with names translated word by word
 * ("weed" for Oddish) and without pictures, and the TCGplayer group with the same cards.
 */
const REPLACED_SETS: Record<string, string> = {
  neo1: ownGroupSetId(23727),
  neo2: ownGroupSetId(23728),
  neo4: ownGroupSetId(23729),
};

type CatalogRow = typeof cardsCatalog.$inferSelect;
export type SetRow = typeof pokemonSetsDict.$inferSelect;
export type CatalogPrint = SearchPrint & { row: CatalogRow; set: SetRow | undefined };

const usd = (finish: string) => sql`coalesce((${catalogPrices.prices} -> ${sql.raw(`'${finish}'`)} ->> 'usd')::float8, 0)`;

function readCatalog() {
  return withCacheDb(
    async (db) => {
      const [rows, sets] = await Promise.all([
        db
          .select({
            slug: cardsCatalog.slug,
            cardId: cardsCatalog.cardId,
            languageCode: cardsCatalog.languageCode,
            setId: cardsCatalog.setId,
            setCode: cardsCatalog.setCode,
            collectorNumber: cardsCatalog.collectorNumber,
            printedTotal: cardsCatalog.printedTotal,
            name: cardsCatalog.name,
            englishName: cardsCatalog.englishName,
            localizedName: cardsCatalog.localizedName,
            rarity: cardsCatalog.rarity,
            supertype: cardsCatalog.supertype,
            imageUrl: cardsCatalog.imageUrl,
            releaseYear: cardsCatalog.releaseYear,
            isOpened: sql<boolean>`${cardsCatalog.cardJson} is not null`,
            value: sql<number>`greatest(${usd("normal")}, ${usd("holofoil")}, ${usd("unlimitedHolofoil")}, ${usd("reverseHolofoil")}, case when ${cardsCatalog.languageCode} = 'ja' then ${usd("firstEditionHolofoil")} else 0 end)`,
          })
          .from(cardsCatalog)
          // Half of the English cards are filed as `en--base1-4`, and every price as `base1-4`.
          .leftJoin(catalogPrices, eq(catalogPrices.slug, sql`regexp_replace(${cardsCatalog.slug}, '^en--', '')`))
          .where(
            and(
              inArray(cardsCatalog.languageCode, CATALOG_LANGUAGES),
              // Cards read from the official Japanese site have no number, so nothing can be known about them.
              notLike(cardsCatalog.cardId, "official-%"),
            ),
          ),
        db.select().from(pokemonSetsDict).where(inArray(pokemonSetsDict.languageCode, CATALOG_LANGUAGES)),
      ]);
      return { rows, sets };
    },
    { timeoutMs: READ_TIMEOUT_MS },
  );
}

type LoadedRow = NonNullable<Awaited<ReturnType<typeof readCatalog>>>["rows"][number];

/** One card can be filed under two names of its set, and once more when somebody opened it. */
export function onePerCard<T extends Pick<LoadedRow, "cardId" | "setId" | "languageCode" | "imageUrl" | "isOpened" | "value">>(
  rows: T[],
): T[] {
  const kept = new Map<string, { row: T; rank: number }>();
  const pictures = new Map<string, string>();
  for (const row of rows) {
    const setIds = catalogSetIdCandidates(row.setId);
    const number = row.cardId.replace(/^.*-0*(?=[^-]+$)/, "");
    const key = `${row.languageCode}:${setIds[0]}:${number}`.toLowerCase();
    // The copy that has a price, then one under the set's own id, and there the one with its details.
    const rank = (Number(row.value) > 0 ? 0 : 100) + setIds.indexOf(row.setId) * 2 + (row.isOpened ? 0 : 1);
    const known = kept.get(key);
    if (hasPicture(row.imageUrl) && !pictures.has(key)) {
      pictures.set(key, row.imageUrl!);
    }
    if (!known || rank < known.rank || (rank === known.rank && row.cardId < known.row.cardId)) {
      kept.set(key, { row, rank });
    }
  }
  return [...kept].map(([key, { row }]) =>
    hasPicture(row.imageUrl) ? row : { ...row, imageUrl: pictures.get(key) ?? row.imageUrl },
  );
}

const hasPicture = (url: string | null | undefined) => Boolean(url) && url !== "/icon.svg";

function toPrint(loaded: LoadedRow, set: SetRow | undefined, nameOf: (row: LoadedRow) => string): CatalogPrint {
  const { isOpened, value, ...row } = loaded;
  void isOpened;
  const language = row.languageCode;
  const setIds = catalogSetIdCandidates(row.setId);
  const named = englishSetName({
    setId: row.setId,
    setCode: row.setCode,
    setName: set?.name,
    setEnglishName: set?.englishName ?? undefined,
  });
  return {
    row: { ...row, searchText: "", marketPriceUsd: null, cardJson: null, createdAt: new Date(0), updatedAt: new Date(0) },
    set,
    slug: canonicalSnapshotSlug(language as CardLanguageCode, row.cardId),
    language,
    name: language === "ja" ? nameOf(loaded) : row.name,
    printed: language === "ja" ? row.name : "",
    setName: [set?.englishName ?? set?.name ?? "", language === "ja" ? (named ?? "") : ""].join(" "),
    setId: row.setId,
    setIds: [row.setCode, ...setIds],
    number: row.collectorNumber,
    totals: [row.printedTotal, set?.printedTotal, set?.total],
    rarity: row.rarity ?? "",
    year: row.releaseYear,
    value: Number(value) || 0,
    releasedAt: set?.releaseDate || (row.releaseYear ? `${row.releaseYear}` : ""),
    isCopy: isOwnGroupSet(row.setId) && isCopy(row.setCode, row.name),
  };
}

async function buildIndex(): Promise<CatalogIndex<CatalogPrint> | null> {
  const [read, hasNames] = await Promise.all([readCatalog(), loadJapaneseNames()]);
  if (!read?.rows.length) {
    return null;
  }
  const sets = new Map(read.sets.map((set) => [`${set.languageCode}:${set.setId}`, set]));
  const names = new Map<string, string>();
  /** The English name of a Japanese card, or at least the Pokemon it is about. */
  const nameOf = (row: LoadedRow) => {
    const printed = row.name;
    let name = names.get(printed);
    if (name === undefined) {
      name = hasNames
        ? (englishCardName({ name: printed }) ?? speciesOnJapaneseCard(printed) ?? "")
        : (englishPart(printed) ?? "");
      names.set(printed, name);
    }
    return name || (englishPart(row.englishName) ?? "");
  };
  const isReplaced = (row: LoadedRow) => row.languageCode === "ja" && sets.has(`ja:${REPLACED_SETS[row.setId]}`);
  return buildCatalogIndex(
    onePerCard(withoutReplacedCards(read.rows.filter((row) => !isReplaced(row)))).map((row) => {
      const set = [row.setId, ...catalogSetIdCandidates(row.setId)]
        .map((setId) => sets.get(`${row.languageCode}:${setId}`))
        .find(Boolean);
      return toPrint(row, set, nameOf);
    }),
  );
}

type Shared = {
  current: { index: CatalogIndex<CatalogPrint>; builtAt: number } | null;
  building: Promise<void> | null;
};

/** One copy for the whole server: pages and API routes each load their own copy of this file. */
const shared: Shared = ((globalThis as { catalogSearch?: Shared }).catalogSearch ??= { current: null, building: null });

function refresh() {
  shared.building ??= buildIndex()
    .then((index) => {
      shared.current = index ? { index, builtAt: Date.now() } : shared.current;
    })
    .catch((error) => console.error("Card search could not read the catalog", error))
    .finally(() => {
      shared.building = null;
    });
  return shared.building;
}

/** The catalog ready to be searched. Null when the database is missing or slow to answer. */
export async function loadCatalogIndex(waitMs = FIRST_WAIT_MS): Promise<CatalogIndex<CatalogPrint> | null> {
  const ready = shared.current;
  if (ready) {
    if (Date.now() - ready.builtAt > REFRESH_MS) {
      void refresh();
    }
    return ready.index;
  }
  await Promise.race([refresh(), new Promise((resolve) => setTimeout(resolve, waitMs).unref?.())]);
  return shared.current?.index ?? null;
}
