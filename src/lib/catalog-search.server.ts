import "server-only";

import { and, eq, gt, inArray, notLike, sql } from "drizzle-orm";

import { withCacheDb } from "@/db/safe-db";
import { apiPopulationCache, cardsCatalog, catalogPrices, pokemonSetsDict } from "@/db/schema";
import { englishPart } from "@/lib/card-display-name";
import { buildCatalogIndex, type CatalogIndex, type SearchPrint } from "@/lib/catalog-search";
import { isCopyOutdated, packCatalog, unpackCatalog, type CatalogCopy } from "@/lib/catalog-search-copy";
import { englishCardName, englishSetName } from "@/lib/english-card-name.server";
import { canonicalSnapshotSlug } from "@/lib/market/market-snapshot";
import { isCopy, isOwnGroupSet, ownGroupSetId, withoutReplacedCards } from "@/lib/market/tcgplayer-catalog";
import { catalogSetIdCandidates } from "@/lib/market/tcgdex-set-ids";
import { loadJapaneseNames, speciesOnJapaneseCard } from "@/lib/pokemon-name-db.server";
import type { CardLanguageCode } from "@/types/pokemon";

/** Languages we hold the whole catalog of. */
export const CATALOG_LANGUAGES = ["en", "ja"];
/** How often a running server asks whether the daily sync has saved a newer copy. */
const REFRESH_MS = 30 * 60 * 1000;
/** Raise it when `NamedRow` changes. The first search after that is slow once. */
const COPY_KEY = "catalog-search:1";
const COPY_KIND = "catalog_search";
/** Set when the site is built, in next.config.ts. */
const SITE_BUILT_AT = Number(process.env.SITE_BUILT_AT) || 0;
/** Lets the page that was just opened ask for its prices before the catalog is read again. */
const QUIET_MS = 4_000;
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
/** A card with its English name worked out, which takes too long to do for every new server. */
type NamedRow = Omit<LoadedRow, "isOpened"> & { shownName: string };
type CopiedSet = Omit<SetRow, "searchText" | "createdAt" | "updatedAt">;
type Source = CatalogCopy<NamedRow, CopiedSet>;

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

/** What every card of a set shares. Working it out for each card would take as long as reading them. */
function describeSet(row: NamedRow, sets: Map<string, SetRow>) {
  const setIds = catalogSetIdCandidates(row.setId);
  const set = [row.setId, ...setIds].map((setId) => sets.get(`${row.languageCode}:${setId}`)).find(Boolean);
  const named =
    row.languageCode === "ja"
      ? englishSetName({
          setId: row.setId,
          setCode: row.setCode,
          setName: set?.name,
          setEnglishName: set?.englishName ?? undefined,
        })
      : "";
  return {
    set,
    setName: [set?.englishName ?? set?.name ?? "", named ?? ""].join(" "),
    setIds: [row.setCode, ...setIds],
    isOwnSet: isOwnGroupSet(row.setId),
  };
}

function toPrint(named: NamedRow, { set, setName, setIds, isOwnSet }: ReturnType<typeof describeSet>): CatalogPrint {
  const { shownName, value, ...row } = named;
  const language = row.languageCode;
  return {
    row: { ...row, searchText: "", marketPriceUsd: null, cardJson: null, createdAt: new Date(0), updatedAt: new Date(0) },
    set,
    slug: canonicalSnapshotSlug(language as CardLanguageCode, row.cardId),
    language,
    name: shownName,
    printed: language === "ja" ? row.name : "",
    setName,
    setId: row.setId,
    setIds,
    number: row.collectorNumber,
    totals: [row.printedTotal, set?.printedTotal, set?.total],
    rarity: row.rarity ?? "",
    year: row.releaseYear,
    value: Number(value) || 0,
    releasedAt: set?.releaseDate || (row.releaseYear ? `${row.releaseYear}` : ""),
    isCopy: isOwnSet && isCopy(row.setCode, row.name),
  };
}

/** Every card once, with its English name, from the tables themselves. */
async function readSource(): Promise<Source | null> {
  const [read, hasNames] = await Promise.all([readCatalog(), loadJapaneseNames()]);
  if (!read?.rows.length) {
    return null;
  }
  const names = new Map<string, string>();
  /** The English name of a Japanese card, or at least the Pokemon it is about. */
  const nameOf = (row: LoadedRow) => {
    if (row.languageCode !== "ja") {
      return row.name;
    }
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
  const listed = new Set(read.sets.map((set) => `${set.languageCode}:${set.setId}`));
  const isReplaced = (row: LoadedRow) => row.languageCode === "ja" && listed.has(`ja:${REPLACED_SETS[row.setId]}`);
  return {
    rows: onePerCard(withoutReplacedCards(read.rows.filter((row) => !isReplaced(row)))).map((loaded) => {
      const { isOpened, ...row } = loaded;
      void isOpened;
      return { ...row, value: Number(row.value) || 0, shownName: nameOf(loaded) };
    }),
    sets: read.sets.map(({ searchText, createdAt, updatedAt, ...set }) => {
      void [searchText, createdAt, updatedAt];
      return set;
    }),
  };
}

function indexOf(source: Source): CatalogIndex<CatalogPrint> {
  const sets = new Map(
    source.sets.map((set) => [
      `${set.languageCode}:${set.setId}`,
      { ...set, searchText: "", createdAt: new Date(0), updatedAt: new Date(0) },
    ]),
  );
  const described = new Map<string, ReturnType<typeof describeSet>>();
  return buildCatalogIndex(
    source.rows.map((row) => {
      const key = `${row.languageCode}:${row.setId}:${row.setCode}`;
      let set = described.get(key);
      if (!set) {
        set = describeSet(row, sets);
        described.set(key, set);
      }
      return toPrint(row, set);
    }),
  );
}

type Shared = {
  current: { index: CatalogIndex<CatalogPrint>; copiedAt: number } | null;
  checkedAt: number;
  loading: Promise<void> | null;
  rebuilding: Promise<boolean> | null;
};

/** One copy for the whole server: pages and API routes each load their own copy of this file. */
const shared: Shared = ((globalThis as { catalogSearch?: Shared }).catalogSearch ??= {
  current: null,
  checkedAt: 0,
  loading: null,
  rebuilding: null,
});

/** The saved copy, when there is one newer than what this server already has. */
async function readCopy(newerThan: number) {
  const rows = await withCacheDb(
    (db) =>
      db
        .select({ packed: apiPopulationCache.gradingDataJson, copiedAt: apiPopulationCache.fetchedAt })
        .from(apiPopulationCache)
        .where(and(eq(apiPopulationCache.cacheKey, COPY_KEY), gt(apiPopulationCache.fetchedAt, new Date(newerThan)))),
    { timeoutMs: READ_TIMEOUT_MS },
  );
  const source = await unpackCatalog<NamedRow, CopiedSet>(rows?.[0]?.packed);
  return source ? { source, copiedAt: rows![0].copiedAt.getTime() } : null;
}

async function saveCopy(source: Source, copiedAt: number) {
  // A site being worked on must not decide what the live one shows.
  if (process.env.NODE_ENV !== "production") {
    return;
  }
  const row = {
    kind: COPY_KIND,
    hasSignal: true,
    gradingDataJson: await packCatalog(source),
    fetchedAt: new Date(copiedAt),
    updatedAt: new Date(),
  };
  await withCacheDb(
    (db) =>
      db
        .insert(apiPopulationCache)
        .values({ cacheKey: COPY_KEY, ...row })
        .onConflictDoUpdate({ target: apiPopulationCache.cacheKey, set: row }),
    { timeoutMs: READ_TIMEOUT_MS },
  );
}

/**
 * Reads the catalog from its tables and saves it for every other server. Only
 * searches that find no copy at all wait for it. False when the database is missing.
 */
export function rebuildCatalogIndex(): Promise<boolean> {
  shared.rebuilding ??= (async () => {
    const copiedAt = Date.now();
    const source = await readSource();
    if (!source) {
      return false;
    }
    shared.current = { index: indexOf(source), copiedAt };
    shared.checkedAt = copiedAt;
    await saveCopy(source, copiedAt);
    return true;
  })()
    .catch((error) => {
      console.error("Card search could not read the catalog", error);
      return false;
    })
    .finally(() => {
      shared.rebuilding = null;
    });
  return shared.rebuilding;
}

function load() {
  const startedAt = Date.now();
  shared.loading ??= readCopy(shared.current?.copiedAt ?? 0)
    .then(async (copy) => {
      if (copy) {
        const readAt = Date.now();
        shared.current = { index: indexOf(copy.source), copiedAt: copy.copiedAt };
        console.info("Card search ready", { readMs: readAt - startedAt, indexMs: Date.now() - readAt });
      }
      if (shared.current) {
        shared.checkedAt = Date.now();
      } else {
        await rebuildCatalogIndex();
      }
    })
    .catch((error) => console.error("Card search could not be loaded", error))
    .finally(() => {
      shared.loading = null;
    });
  return shared.loading;
}

/**
 * For after an answer has been sent: has the catalog ready before anyone has
 * typed, and replaces a copy from before this version of the site.
 */
export async function keepCatalogIndexFresh() {
  await loadCatalogIndex(READ_TIMEOUT_MS);
  if (shared.current && isCopyOutdated(shared.current.copiedAt, SITE_BUILT_AT)) {
    await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
    await rebuildCatalogIndex();
  }
  await shared.rebuilding;
}

/** The catalog ready to be searched. Null when the database is missing or slow to answer. */
export async function loadCatalogIndex(waitMs = FIRST_WAIT_MS): Promise<CatalogIndex<CatalogPrint> | null> {
  const ready = shared.current;
  if (ready) {
    if (Date.now() - shared.checkedAt > REFRESH_MS) {
      void load();
    }
    return ready.index;
  }
  await Promise.race([load(), new Promise((resolve) => setTimeout(resolve, waitMs).unref?.())]);
  return shared.current?.index ?? null;
}
