import "server-only";

import { and, eq, ilike, inArray, notLike, or } from "drizzle-orm";

import { withCacheDb } from "@/db/safe-db";
import { cardsCatalog, pokemonSetsDict } from "@/db/schema";
import { expandSearchResultEditions, ensureFirstEditionSearchMarkets } from "@/lib/card-finish";
import { withEnglishName } from "@/lib/english-card-name.server";
import { withoutSlabMarket } from "@/lib/card-detail-catalog-merge";
import { overlaySnapshotPrices } from "@/lib/market/market-snapshot-overlay.server";
import { canonicalSnapshotSlug, normalizePrintName } from "@/lib/market/market-snapshot";
import { catalogSetIdCandidates } from "@/lib/market/tcgdex-set-ids";
import { physicalCatalogCards, rowToCard } from "@/lib/pokemon-cards-index.server";
import {
  japaneseNamesFor,
  loadJapaneseNames,
  resolveJapanesePrintedNameToEnglishSync,
} from "@/lib/pokemon-name-db.server";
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
/** More cards than this answer to a word such as "ex", which is no name. */
const MAX_NAMED = 900;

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
      const pictured = [...cards.values()].filter((row) => hasPicture(row.imageUrl)).length;
      if (total && cards.size >= total && pictured >= cards.size * MIN_PICTURED) {
        return [...cards.values()];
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
function toCard(row: CatalogRow, set: SetRow | undefined): TcgCard {
  const card = withoutSlabMarket(rowToCard(row));
  const names = row.cardJson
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

/** Every card is priced and sorted before one page is cut out, so the order is right across pages. */
async function pricedPage(cards: TcgCard[], page: number, sort: SearchSortOption): Promise<LiveSearchResponse> {
  const listed = expandSearchResultEditions(
    cards.map((card) => ({
      card: ensureFirstEditionSearchMarkets(card),
      score: 100,
      matchReason: "Card catalog",
    })),
  );
  const priced = (await overlaySnapshotPrices(listed)).map((result) => ({
    ...result,
    card: withEnglishName(result.card),
  }));
  const sorted = applySearchResultSort(priced, sort);
  const current = Number.isFinite(page) && page > 0 ? Math.floor(page) : 1;
  return {
    results: sorted.slice((current - 1) * SEARCH_PAGE_SIZE, current * SEARCH_PAGE_SIZE),
    totalCount: sorted.length,
    page: current,
    pageSize: SEARCH_PAGE_SIZE,
    hasNextPage: current * SEARCH_PAGE_SIZE < sorted.length,
  };
}

/** The words of a search that a card's name or number has to contain. */
const searchWords = (value: string) =>
  value
    .normalize("NFKD")
    // Accents only: taking apart ガ for good would make it カ.
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFKC")
    .toLowerCase()
    .split(/[^\p{L}\p{N}/]+/u)
    .filter(Boolean);

/** How well a card answers a search by name: 2 for whole words, 1 for the start of words, 0 for not at all. */
export function nameMatch(
  card: Pick<TcgCard, "name" | "englishName" | "localizedName" | "collectorNumber">,
  query: string,
): 0 | 1 | 2 {
  const number = (value: string) => value.split("/")[0].replace(/^0+(?=\d)/, "").toLowerCase();
  const names = searchWords([card.englishName, card.name, card.localizedName].join(" "));
  const wanted = searchWords(query).filter(
    (word) => !(/\d/.test(word) && number(word) === number(card.collectorNumber)),
  );
  if (wanted.every((word) => names.includes(word))) {
    return 2;
  }
  // Japanese is written without spaces, so there a word can be anywhere in the name.
  return wanted.every((word) =>
    names.some((name) => name.startsWith(word) || (!/^[a-z\d]/.test(word) && name.includes(word))),
  )
    ? 1
    : 0;
}

/**
 * Cards of any set by name, from our own database. The live catalogs answer
 * slowly or without card numbers, and a card without its number has no price.
 * Null when nothing answers to the name, which leaves it to them.
 */
export async function searchCatalogByName({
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
  const hasNames = (language === "ja" || language === "all") && (await loadJapaneseNames());
  // Every Japanese card has an English name here, and only that one has spaces between its words.
  const query = hasNames
    ? asked.replace(/[^\s\d]*[\u3040-\u30ff\u4e00-\u9fff][^\s\d]*/g, (word) =>
        resolveJapanesePrintedNameToEnglishSync(word) ?? word)
    : asked;
  const words = searchWords(query).filter((word) => !/\d/.test(word));
  if (!words.some((word) => word.length > 1)) {
    return null;
  }
  const japanese = hasNames ? japaneseNamesFor(words.join(" ")) : { species: [], printed: [] };
  const rows = await withCacheDb(
    (db) =>
      db
        .select({ card: cardsCatalog, set: pokemonSetsDict })
        .from(cardsCatalog)
        .leftJoin(
          pokemonSetsDict,
          and(
            eq(pokemonSetsDict.setId, cardsCatalog.setId),
            eq(pokemonSetsDict.languageCode, cardsCatalog.languageCode),
          ),
        )
        .where(
          and(
            notLike(cardsCatalog.cardId, "official-%"),
            ...(language === "all" ? [] : [eq(cardsCatalog.languageCode, language)]),
            or(
              and(...words.map((word) => ilike(cardsCatalog.name, `%${word}%`))),
              and(...words.map((word) => ilike(cardsCatalog.englishName, `%${word}%`))),
              ...japanese.species.map((name) => ilike(cardsCatalog.name, `%${name}%`)),
              // Cards opened before December 2026 were saved with their name written twice.
              ...(japanese.printed.length
                ? [inArray(cardsCatalog.name, japanese.printed.flatMap((name) => [name, `${name} (${name})`]))]
                : []),
            ),
          ),
        )
        .limit(MAX_NAMED + 1),
    { timeoutMs: READ_TIMEOUT_MS },
  );
  if (!rows?.length || rows.length > MAX_NAMED) {
    return null;
  }

  // One card can be filed under two names of its set, and once more when somebody opened it.
  const unique = new Map<string, (typeof rows)[number]>();
  for (const row of rows.sort((left, right) => Number(Boolean(left.card.cardJson)) - Number(Boolean(right.card.cardJson)))) {
    const setIds = catalogSetIdCandidates(row.card.setId);
    const rank = (setId: string) => setIds.indexOf(setId);
    const number = row.card.cardId.replace(/^.*-0*(?=[^-]+$)/, "");
    const key = `${row.card.languageCode}:${setIds[0]}:${number}`.toLowerCase();
    const kept = unique.get(key);
    if (!kept || rank(row.card.setId) <= rank(kept.card.setId)) {
      unique.set(key, row);
    }
  }
  const found = physicalCatalogCards(
    [...unique.values()].map(({ card, set }) => withEnglishName(toCard(card, set ?? undefined))),
  )
    .map((card) => ({ card, match: nameMatch(card, query) }))
    .filter(({ match }) => match > 0);
  // "mew" is about Mew. Mewtwo only answers when no card has the whole word.
  const best = Math.max(0, ...found.map(({ match }) => match));
  const cards = found
    .filter(({ match }) => match === best)
    .map(({ card }) => card)
    .sort(
      (left, right) =>
        (right.setReleaseDate ?? "").localeCompare(left.setReleaseDate ?? "") ||
        compareNumbers(left.collectorNumber, right.collectorNumber),
    );
  return cards.length ? pricedPage(cards, page, sort) : null;
}
