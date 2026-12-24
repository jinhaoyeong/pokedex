import "server-only";

import { collapseSearchResultEditions } from "@/lib/card-finish";
import { mergeGradeRowsByPrecedence } from "@/lib/market/grade-row-merge";
import {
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
            card: withSnapshotMarket(card, market),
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

/**
 * A stored catalog price replaces another catalog price, never one already
 * backed by guides or sold comps. Those cards only gain the 7-day move.
 */
function applySnapshotMarket(card: TcgCard, market: SnapshotMarket): TcgCard {
  const hasStrongerPrice =
    card.marketPriceUsd > 0 &&
    card.priceConsensus?.sources.some(
      (source) => source.value > 0 && source.evidenceType !== "catalog",
    );
  if (!hasStrongerPrice) {
    return withSnapshotMarket(card, market);
  }
  return !card.finish || card.finish === market.finish
    ? { ...card, weekMove: market.weekMove }
    : card;
}

/** Adds stored raw prices and 7-day moves to search and set-browse tiles. */
export async function overlaySnapshotPrices(results: SearchResult[]): Promise<SearchResult[]> {
  const snapshots = await loadSnapshots(results.map((result) => result.card.slug));
  if (!snapshots?.size) {
    return results;
  }

  return results.map((result) => {
    const market = snapshots.get(result.card.slug)?.market;
    return market ? { ...result, card: applySnapshotMarket(result.card, market) } : result;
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

/** Card detail: stored raw price, slab prices, population and sales, with no outside calls. */
export async function applyMarketSnapshotToCard(
  card: TcgCard,
  loaded?: Awaited<ReturnType<typeof loadSnapshots>>,
): Promise<TcgCard> {
  const snapshot = (loaded ?? (await loadSnapshots([card.slug])))?.get(card.slug);
  if (!snapshot) {
    return card;
  }

  const priced = snapshot.market ? applySnapshotMarket(card, snapshot.market) : card;
  // Stored slab data belongs to the crawled finish only. Read from the priced
  // card, because a catalog card's guessed finish is corrected along with its price.
  const sameFinish =
    !priced.finish || !snapshot.card.finish || priced.finish === snapshot.card.finish;
  if (!snapshot.psa || !sameFinish) {
    return priced;
  }
  const graded = withSnapshotPsa(priced, snapshot.psa);
  const psaPopulation = graded.psaPopulation ?? priced.psaPopulation;
  return {
    ...graded,
    psaPopulation,
    ...(psaPopulation === priced.psaPopulation ? {} : { gradingPopulation: psaPopulation }),
  };
}
