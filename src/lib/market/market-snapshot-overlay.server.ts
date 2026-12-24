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
  CardLanguageFilter,
  LiveSearchResponse,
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

function withSnapshotPsa(card: TcgCard, psa: SnapshotPsa): TcgCard {
  const population = psa.population?.grades.length ? psa.population : null;
  const counts = new Map(population?.grades.map((grade) => [grade.grade, grade.count]));
  const prices = psa.gradedPrices.map((price) => ({
    ...price,
    populationCount: counts.get(price.grade) ?? price.populationCount,
  }));

  return {
    ...card,
    gradedPrices: mergeGradeRowsByPrecedence(card.gradedPrices, prices),
    // A verified census already on the card is at least as good as a stored one.
    ...(population && card.psaPopulation.status !== "verified"
      ? { psaPopulation: population, gradingPopulation: population }
      : {}),
  };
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
  return snapshot.psa && sameFinish ? withSnapshotPsa(priced, snapshot.psa) : priced;
}
