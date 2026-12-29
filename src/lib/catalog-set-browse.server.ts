import "server-only";

import { and, eq, inArray, notLike } from "drizzle-orm";

import { withCacheDb } from "@/db/safe-db";
import { cardsCatalog, pokemonSetsDict } from "@/db/schema";
import { searchCatalogIndex } from "@/lib/catalog-search";
import { CATALOG_LANGUAGES, loadCatalogIndex } from "@/lib/catalog-search.server";
import { expandSearchResultEditions, ensureFirstEditionSearchMarkets } from "@/lib/card-finish";
import { withEnglishName } from "@/lib/english-card-name.server";
import { withoutSlabMarket } from "@/lib/card-detail-catalog-merge";
import { overlaySnapshotPrices } from "@/lib/market/market-snapshot-overlay.server";
import { canonicalSnapshotSlug, normalizePrintName } from "@/lib/market/market-snapshot";
import { catalogSetIdCandidates } from "@/lib/market/tcgdex-set-ids";
import { withoutReplacedCards } from "@/lib/market/tcgplayer-catalog";
import { physicalCatalogCards, rowToCard } from "@/lib/pokemon-cards-index.server";
import { resolveJapanesePrintedNameToEnglishSync } from "@/lib/pokemon-name-db.server";
import { applySearchResultSort } from "@/lib/pokemon-tcg/market-enrichment";
import { SEARCH_PAGE_SIZE } from "@/lib/search-constants";
import type {
  CardLanguageCode,
  CardLanguageFilter,
  LiveSearchResponse,
  SearchSortOption,
  TcgCard,
} from "@/types/pokemon";

type CatalogRow = typeof cardsCatalog.$inferSelect;
type SetRow = typeof pokemonSetsDict.$inferSelect;

const READ_TIMEOUT_MS = 2_000;
const MIN_PICTURED = 0.5;
/** More cards than this answer to a word such as "ex". */
const MAX_PRICED = 1_500;
const needsPrices = (sort: SearchSortOption) => /^(?:price|change)-/.test(sort);

/**
 * The rows of one whole set, or null when we do not hold every card of it, or
 * lack most pictures: the live catalogs may find those elsewhere.
 * A card opened through a TCGdex link is also filed under TCGdex's name for the
 * set, so only one name and one language are used and nothing is listed twice.
 */
export function pickWholeSet(
  rows: CatalogRow[],
  sets: Pick<SetRow, "setId" | "languageCode" | "total" | "printedTotal">[],
  candidates: string[],
): CatalogRow[] | null {
  for (const setId of candidates) {
    for (const language of ["en", "ja"]) {
      const cards = new Map(
        rows
          .filter((row) => row.setId === setId && row.languageCode === language)
          // Of two copies of a card, the one with its details wins.
          .sort((left, right) => Number(Boolean(left.cardJson)) - Number(Boolean(right.cardJson)))
          .map((row) => [row.cardId, row]),
      );
      const set = sets.find((entry) => entry.setId === setId && entry.languageCode === language);
      const total = set?.total ?? set?.printedTotal ?? 0;
      const listed = withoutReplacedCards([...cards.values()]);
      const pictured = listed.filter((row) => hasPicture(row.imageUrl)).length;
      if (total && cards.size >= total && pictured >= listed.length * MIN_PICTURED) {
        return listed;
      }
    }
  }
  return null;
}

const hasPicture = (url: string | null | undefined) => Boolean(url) && url !== "/icon.svg";

/** By number, with lettered numbers such as `TG12` after the plain ones. */
function compareNumbers(left: string, right: string) {
  const plain = (value: string) => /^\d/.test(value);
  return (
    Number(plain(right)) - Number(plain(left)) ||
    left.localeCompare(right, "en", { numeric: true })
  );
}

/** Identity only. Saved prices say nothing about their age, so stored ones are laid over it. */
export function toCard(row: CatalogRow, set: SetRow | undefined): TcgCard {
  const card = withoutSlabMarket(rowToCard(row));
  const names = row.cardJson && card.setEnglishName !== row.setCode
    ? {}
    : {
        setName: set?.name ?? card.setName,
        setLocalizedName: set?.name ?? card.setLocalizedName,
        setEnglishName: set?.englishName ?? set?.name ?? card.setEnglishName,
        setReleaseDate: set?.releaseDate || card.setReleaseDate,
        setTotal: set?.total ?? card.setTotal,
      };
  return {
    ...card,
    ...names,
    // A card opened before its picture was known was saved without one.
    ...(!hasPicture(card.image) && hasPicture(row.imageUrl)
      ? { image: row.imageUrl!, imageStatus: "derived" as const }
      : {}),
    slug: canonicalSnapshotSlug(row.languageCode as CardLanguageCode, row.cardId),
    marketPriceUsd: 0,
    priceConsensus: undefined,
    priceHistory: [],
    gradedPrices: [],
    finishMarkets: card.finishMarkets?.map((market) => ({ ...market, ungradedUsd: 0 })),
  };
}

function matches(card: TcgCard, query: string) {
  const wanted = normalizePrintName(query);
  const number = query.trim().split("/")[0].replace(/^0+(?=\d)/, "").toLowerCase();
  return (
    [card.name, card.englishName, card.localizedName].some(
      (name) => name && wanted && normalizePrintName(name).includes(wanted),
    ) || card.collectorNumber.split("/")[0].replace(/^0+(?=\d)/, "").toLowerCase() === number
  );
}

/**
 * A set page from our own database: every card, priced, then sorted, then cut
 * into pages. Null when we do not hold the whole set, which leaves it to the
 * live catalogs.
 */
export async function browseCatalogSet({
  query,
  setFilter,
  page,
  language,
  sort,
}: {
  query: string;
  setFilter: string;
  page: number;
  language: CardLanguageFilter;
  sort: SearchSortOption;
}): Promise<LiveSearchResponse | null> {
  // Links also name Japanese subsets in capitals only: `M2A` for `M2a`.
  const candidates = [
    ...new Set([
      ...catalogSetIdCandidates(setFilter.trim()),
      setFilter.trim().replace(/(?<=\d)[A-Z]$/, (letter) => letter.toLowerCase()),
    ]),
  ];
  const read = await withCacheDb(
    async (db) => {
      const [rows, sets] = await Promise.all([
        db
          .select()
          .from(cardsCatalog)
          .where(
            and(
              inArray(cardsCatalog.setId, candidates),
              notLike(cardsCatalog.cardId, "official-%"),
              ...(language === "all" ? [] : [eq(cardsCatalog.languageCode, language)]),
            ),
          ),
        db.select().from(pokemonSetsDict).where(inArray(pokemonSetsDict.setId, candidates)),
      ]);
      return { rows, sets };
    },
    { timeoutMs: READ_TIMEOUT_MS },
  );
  const whole = read && pickWholeSet(read.rows, read.sets, candidates);
  if (!whole) {
    return null;
  }

  const set = read.sets.find(
    (entry) => entry.setId === whole[0].setId && entry.languageCode === whole[0].languageCode,
  );
  const cards = physicalCatalogCards(whole.map((row) => toCard(row, set)))
    .filter((card) => !query.trim() || matches(card, query))
    .sort((left, right) => compareNumbers(left.collectorNumber, right.collectorNumber));
  if (!cards.length) {
    return null;
  }

  return pricedPage(cards, page, sort);
}

/**
 * One page of a list. To sort by price every card is priced before the page is
 * cut out, so the order is right across pages. Any other order needs only the
 * prices of the page itself.
 */
async function pricedPage(cards: TcgCard[], page: number, sort: SearchSortOption): Promise<LiveSearchResponse> {
  const listed = expandSearchResultEditions(
    cards.map((card) => ({
      card: ensureFirstEditionSearchMarkets(card),
      score: 100,
      matchReason: "Card catalog",
    })),
  );
  const priced = async (results: typeof listed) =>
    (await overlaySnapshotPrices(results)).map((result) => ({ ...result, card: withEnglishName(result.card) }));
  const current = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
  const cut = (results: typeof listed) =>
    results.slice((current - 1) * SEARCH_PAGE_SIZE, current * SEARCH_PAGE_SIZE);
  return {
    results: needsPrices(sort)
      ? cut(applySearchResultSort(await priced(listed), sort))
      : await priced(cut(applySearchResultSort(listed, sort))),
    totalCount: listed.length,
    page: current,
    pageSize: SEARCH_PAGE_SIZE,
    hasNextPage: current * SEARCH_PAGE_SIZE < listed.length,
  };
}

/**
 * Cards of any set by name, number, set or a mix of them, from our own catalog.
 * The live catalogs answer slowly, miss cards, and leave out the numbers that
 * prices are found by. Null when the catalog has no answer, which leaves it to
 * them: they know languages we do not hold.
 */
export async function searchCatalog({
  query: asked,
  page,
  language,
  sort,
}: {
  query: string;
  page: number;
  language: CardLanguageFilter;
  sort: SearchSortOption;
}): Promise<LiveSearchResponse | null> {
  if (language !== "all" && !CATALOG_LANGUAGES.includes(language)) {
    return null;
  }
  const index = await loadCatalogIndex();
  if (!index) {
    return null;
  }
  // Every Japanese card has an English name here, and only that one has spaces between its words.
  const isJapaneseQuery = /[\u3040-\u30ff]/.test(asked);
  const translated = asked.replace(/[^\s\d]*[\u3040-\u30ff\u4e00-\u9fff][^\s\d]*/g, (word) =>
    resolveJapanesePrintedNameToEnglishSync(word) ?? word);
  const find = (query: string) => searchCatalogIndex(index, query, { language, isJapaneseQuery });
  let found = find(translated);
  if (!found.length && translated !== asked) {
    found = find(asked);
  }
  if (!found.length) {
    return null;
  }
  // Prices for thousands of cards would take seconds, and only the ends of the list are looked at.
  if (needsPrices(sort) && found.length > MAX_PRICED) {
    const direction = sort === "price-asc" ? 1 : -1;
    found = [...found]
      .sort((left, right) => Number(right.value > 0) - Number(left.value > 0) || direction * (left.value - right.value))
      .slice(0, MAX_PRICED);
  }
  const cards = physicalCatalogCards(found.map(({ row, set }) => withEnglishName(toCard(row, set))));
  return cards.length ? pricedPage(cards, page, sort) : null;
}
