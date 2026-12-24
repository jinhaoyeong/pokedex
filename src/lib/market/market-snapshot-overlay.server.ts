import "server-only";

import { collapseSearchResultEditions } from "@/lib/card-finish";
import { withEnglishName } from "@/lib/english-card-name.server";
import { marketFromCatalogPrice, withSoldFinish, type CatalogPrice } from "@/lib/market/catalog-market";
import { loadCatalogPrices } from "@/lib/market/catalog-prices.server";
import { mergeGradeRowsByPrecedence } from "@/lib/market/grade-row-merge";
import {
  applySnapshotMarket,
  isFreshTimestamp,
  withSnapshotMarket,
  type SnapshotMarket,
  type SnapshotPsa,
} from "@/lib/market/market-snapshot";
import { loadMomentumSnapshots, loadSnapshots } from "@/lib/market/market-snapshot-reader.server";
import { usesEnglishParallelPsaPopulation } from "@/lib/psa-population-attribution";
import { SEARCH_PAGE_SIZE } from "@/lib/search-constants";
import {
  LIVE_TRENDING_MATCH_REASON,
  pageTrendingSearchResults,
  rankSearchResultsByTrending,
} from "@/lib/trending";
import type {
  ActiveListing,
  CardFinishId,
  CardLanguageFilter,
  GradedPrice,
  LiveSearchResponse,
  MarketQuote,
  PsaPopulationSnapshot,
  SaleRecord,
  SearchResult,
  TcgCard,
} from "@/types/pokemon";

const TRENDING_PAGES = 5;

/** Dex landing ranked by stored 7-day momentum, or null when no movers are stored. */
export async function getSnapshotTrendingResponse(
  language: CardLanguageFilter,
  page = 1,
): Promise<LiveSearchResponse | null> {
  const stored = await loadMomentumSnapshots(language, SEARCH_PAGE_SIZE * TRENDING_PAGES);
  const results = stored.flatMap(({ card, market }) =>
    market && card.imageStatus !== "placeholder"
      ? [
          {
            card: withEnglishName(withSnapshotMarket(card, market)),
            score: 0,
            matchReason: LIVE_TRENDING_MATCH_REASON,
          },
        ]
      : [],
  );

  if (!results.length) {
    return null;
  }

  const ranked = rankSearchResultsByTrending(collapseSearchResultEditions(results));
  return pageTrendingSearchResults(ranked, page, SEARCH_PAGE_SIZE);
}

/** Adds stored raw prices and 7-day moves to search and set-browse tiles. */
export async function overlaySnapshotPrices(results: SearchResult[]): Promise<SearchResult[]> {
  const slugs = results.map((result) => result.card.slug);
  const [snapshots, daily] = await Promise.all([loadSnapshots(slugs), loadCatalogPrices(slugs)]);
  if (!snapshots?.size && !daily.size) {
    return results;
  }

  return results.map((result) => {
    const { slug } = result.card;
    const stored = snapshots?.get(slug)?.market;
    const card = stored ? result.card : withSoldFinish(result.card, daily.get(slug));
    const market = stored ?? marketFromCatalogPrice(daily.get(slug), card);
    return market ? { ...result, card: applySnapshotMarket(card, market) } : result;
  });
}

/** Copies PSA graded, leaving out other graders listed in the same census. */
function psaCount(census: PsaPopulationSnapshot) {
  const psa = census.grades.filter(
    (grade) => grade.service === "PSA" || grade.grade.startsWith("PSA"),
  );
  return psa.reduce((sum, grade) => sum + grade.count, 0) || census.totalCertified || 0;
}

/**
 * PSA counts only grow, so of two censuses for one print the larger is the later.
 * The fetch date does not say that: a page fetched today can print old counts. A
 * later bare total is added to the counts at each grade, never put in their place.
 * A collection census, or the English release's census on a Japanese card, is only
 * a stand-in for this print's own.
 */
function latestCensus(current: PsaPopulationSnapshot | null, stored: PsaPopulationSnapshot | null) {
  if (!stored?.totalCertified) {
    return current;
  }
  if (
    !current ||
    current.populationKind === "collection" ||
    usesEnglishParallelPsaPopulation(current)
  ) {
    return stored;
  }
  if (psaCount(stored) <= psaCount(current)) {
    return current;
  }
  const isBareTotal = !stored.grades.length && current.grades.length > 0;
  return isBareTotal ? { ...current, latestPsaTotal: stored.totalCertified } : stored;
}

/** CGC is published as a total only, so it rides along with the PSA census. */
function withCgcTotal(census: PsaPopulationSnapshot | null, cgcTotal?: number) {
  return census && cgcTotal ? { ...census, cgcTotal } : census;
}

type PsaSlice = {
  gradedPrices?: GradedPrice[];
  psaPopulation?: PsaPopulationSnapshot | null;
  recentSales?: SaleRecord[];
  activeListings?: ActiveListing[];
};

const RECENT_SALES_LIMIT = 20;
/** An asking price checked longer ago than this has probably sold or changed. */
const LISTING_MAX_AGE_MS = 2 * 86_400_000;

/** Newest first, with a sale found by two sources listed once. */
function mergeSales(current: SaleRecord[], stored: SaleRecord[]) {
  const seen = new Set<string>();
  return [...current, ...stored]
    .filter((sale) => {
      const key = sale.listingUrl ?? `${sale.date.slice(0, 10)}|${sale.condition}|${sale.price}`;
      return !seen.has(key) && Boolean(seen.add(key));
    })
    .sort((left, right) => right.date.localeCompare(left.date))
    .slice(0, Math.max(RECENT_SALES_LIMIT, current.length));
}

function withSnapshotPsa<T extends PsaSlice>(slice: T, psa: SnapshotPsa) {
  const counts = new Map(psa.population?.grades.map((grade) => [grade.grade, grade.count]));
  const prices = psa.gradedPrices.map((price) => ({
    ...price,
    populationCount: counts.get(price.grade) ?? price.populationCount,
  }));

  const listing =
    psa.lowestListing && isFreshTimestamp(psa.lowestListing.fetchedAt, LISTING_MAX_AGE_MS, Date.now())
      ? psa.lowestListing
      : null;

  return {
    ...slice,
    gradedPrices: mergeGradeRowsByPrecedence(slice.gradedPrices ?? [], prices),
    psaPopulation: withCgcTotal(latestCensus(slice.psaPopulation ?? null, psa.population), psa.cgcTotal),
    ...(psa.recentSales?.length
      ? { recentSales: mergeSales(slice.recentSales ?? [], psa.recentSales) }
      : {}),
    ...(listing ? { activeListings: [listing, ...(slice.activeListings ?? [])] } : {}),
  };
}

/**
 * Stored PSA prices and population for a live grading answer, so a slow or empty
 * lookup cannot replace them with estimates once the page has loaded.
 */
export async function applySnapshotPsaToGradingMarket<T extends PsaSlice>(
  payload: T,
  print: { slug?: string | null; finish?: CardFinishId | null },
  loaded?: Awaited<ReturnType<typeof loadSnapshots>>,
): Promise<T> {
  const snapshot = print.slug
    ? (loaded ?? (await loadSnapshots([print.slug])))?.get(print.slug)
    : undefined;
  // Stored slab data belongs to the crawled finish only.
  const sameFinish =
    !print.finish || !snapshot?.card.finish || print.finish === snapshot.card.finish;
  return snapshot?.psa && sameFinish ? withSnapshotPsa(payload, snapshot.psa) : payload;
}

function withQuotes(card: TcgCard, quotes: MarketQuote[] = []): TcgCard {
  return quotes.length ? { ...card, marketQuotes: [...(card.marketQuotes ?? []), ...quotes] } : card;
}

/**
 * The raw price, with what each marketplace asks for the same finish. The daily
 * TCGplayer price stands in until a card has been looked up. After that it only
 * joins the comparison, so the page's main price keeps one source.
 */
function withRawMarket(found: TcgCard, stored: SnapshotMarket | null | undefined, daily?: CatalogPrice) {
  const card = stored ? found : withSoldFinish(found, daily);
  const market = stored ?? marketFromCatalogPrice(daily, card);
  if (!market) {
    return card;
  }
  const priced = applySnapshotMarket(card, market);
  const quotes = market.quotes ?? [];
  const hasTcgplayer =
    market.source === "tcgplayer" || quotes.some((quote) => quote.source === "TCGplayer");
  const added = hasTcgplayer
    ? null
    : marketFromCatalogPrice(daily, { ...card, finish: market.finish, marketPriceUsd: market.priceUsd });
  return withQuotes(priced, [...quotes, ...(added?.quotes ?? [])]);
}

/** Card detail: stored raw price, slab prices, population and sales, with no outside calls. */
export async function applyMarketSnapshotToCard(
  card: TcgCard,
  loaded?: Awaited<ReturnType<typeof loadSnapshots>>,
  daily?: CatalogPrice,
): Promise<TcgCard> {
  const snapshot = (loaded ?? (await loadSnapshots([card.slug])))?.get(card.slug);
  // A saved catalog row can carry the quotes of an earlier view.
  const priced = withRawMarket({ ...card, marketQuotes: undefined }, snapshot?.market, daily);
  if (!snapshot) {
    return priced;
  }

  // Stored slab data belongs to the crawled finish only. Read from the priced
  // card, because a catalog card's guessed finish is corrected along with its price.
  const sameFinish =
    !priced.finish || !snapshot.card.finish || priced.finish === snapshot.card.finish;
  if (!snapshot.psa || !sameFinish) {
    return priced;
  }
  const { rawQuote, saleQuotes } = snapshot.psa;
  const graded = withQuotes(withSnapshotPsa(priced, snapshot.psa), [
    ...(rawQuote ? [rawQuote] : []),
    ...(saleQuotes ?? []),
  ]);
  const psaPopulation = graded.psaPopulation ?? priced.psaPopulation;
  return {
    ...graded,
    psaPopulation,
    ...(psaPopulation === priced.psaPopulation ? {} : { gradingPopulation: psaPopulation }),
  };
}
