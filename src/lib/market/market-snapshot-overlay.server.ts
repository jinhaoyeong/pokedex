import "server-only";

import { collapseSearchResultEditions } from "@/lib/card-finish";
import { mergeGradeRowsByPrecedence } from "@/lib/market/grade-row-merge";
import {
  withSnapshotMarket,
  type SnapshotMarket,
  type SnapshotPsa,
} from "@/lib/market/market-snapshot";
import {
  readMomentumSnapshots,
  readSnapshots,
} from "@/lib/market/market-snapshot-store.server";
import { SEARCH_PAGE_SIZE } from "@/lib/search-constants";
import {
  LIVE_TRENDING_MATCH_REASON,
  pageTrendingSearchResults,
  rankSearchResultsByTrending,
} from "@/lib/trending";
import type {
  CardFinishId,
  CardLanguageFilter,
  GradedPrice,
  LiveSearchResponse,
  PsaPopulationSnapshot,
  SearchResult,
  TcgCard,
} from "@/types/pokemon";

const TRENDING_PAGES = 5;

/** Dex landing ranked by stored 7-day momentum, or null when no movers are stored. */
export function getSnapshotTrendingResponse(
  language: CardLanguageFilter,
  page = 1,
): LiveSearchResponse | null {
  const results = readMomentumSnapshots(language, SEARCH_PAGE_SIZE * TRENDING_PAGES).flatMap(
    ({ card, market }) =>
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
export function overlaySnapshotPrices(results: SearchResult[]): SearchResult[] {
  const snapshots = readSnapshots(results.map((result) => result.card.slug));
  if (!snapshots.size) {
    return results;
  }

  return results.map((result) => {
    const market = snapshots.get(result.card.slug)?.market;
    return market ? { ...result, card: applySnapshotMarket(result.card, market) } : result;
  });
}

/** A bare total is worth losing the counts at each grade only when those are this far behind. */
const OUTDATED_CENSUS_RATIO = 1.1;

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
 * collection census is only a stand-in for a certified one.
 */
function latestCensus(current: PsaPopulationSnapshot | null, stored: PsaPopulationSnapshot | null) {
  if (!stored?.totalCertified) {
    return current;
  }
  if (!current || current.populationKind === "collection") {
    return stored;
  }
  const isBareTotal = !stored.grades.length && current.grades.length > 0;
  return psaCount(stored) > psaCount(current) * (isBareTotal ? OUTDATED_CENSUS_RATIO : 1)
    ? stored
    : current;
}

type PsaSlice = {
  gradedPrices?: GradedPrice[];
  psaPopulation?: PsaPopulationSnapshot | null;
};

function withSnapshotPsa<T extends PsaSlice>(slice: T, psa: SnapshotPsa) {
  const counts = new Map(psa.population?.grades.map((grade) => [grade.grade, grade.count]));
  const prices = psa.gradedPrices.map((price) => ({
    ...price,
    populationCount: counts.get(price.grade) ?? price.populationCount,
  }));

  return {
    ...slice,
    gradedPrices: mergeGradeRowsByPrecedence(slice.gradedPrices ?? [], prices),
    psaPopulation: latestCensus(slice.psaPopulation ?? null, psa.population),
  };
}

/**
 * Stored PSA prices and population for a live grading answer, so a slow or empty
 * lookup cannot replace them with estimates once the page has loaded.
 */
export function applySnapshotPsaToGradingMarket<T extends PsaSlice>(
  payload: T,
  print: { slug?: string | null; finish?: CardFinishId | null },
): T {
  const snapshot = print.slug ? readSnapshots([print.slug]).get(print.slug) : undefined;
  // Stored slab data belongs to the crawled finish only.
  const sameFinish =
    !print.finish || !snapshot?.card.finish || print.finish === snapshot.card.finish;
  return snapshot?.psa && sameFinish ? withSnapshotPsa(payload, snapshot.psa) : payload;
}

/** Card detail: stored raw price, PSA prices and population, with no network calls. */
export function applyMarketSnapshotToCard(card: TcgCard): TcgCard {
  const snapshot = readSnapshots([card.slug]).get(card.slug);
  if (!snapshot) {
    return card;
  }

  const priced = snapshot.market ? applySnapshotMarket(card, snapshot.market) : card;
  // Stored slab data belongs to the crawled finish only.
  const sameFinish = !card.finish || !snapshot.card.finish || card.finish === snapshot.card.finish;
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
