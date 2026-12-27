import "server-only";

import {
  applySelectedFinish,
  collapseSearchResultEditions,
  finishListing,
  finishSlug,
  inferPrimaryFinish,
  isSameFinish,
  splitFinishSlug,
} from "@/lib/card-finish";
import { withEnglishName } from "@/lib/english-card-name.server";
import { marketOfKnownFinish, withKnownFinishes, type CatalogPrice } from "@/lib/market/catalog-market";
import { loadCatalogPrices } from "@/lib/market/catalog-prices.server";
import { mergeGradeRowsByPrecedence } from "@/lib/market/grade-row-merge";
import {
  applySnapshotMarket,
  isFreshTimestamp,
  tcgplayerQuote,
  type SnapshotMarket,
  type SnapshotPsa,
} from "@/lib/market/market-snapshot";
import { loadMomentumSnapshots, loadSnapshots } from "@/lib/market/market-snapshot-reader.server";
import type { StoredSnapshot } from "@/lib/market/market-snapshot-store.server";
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
  PrintMarket,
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
            card: withEnglishName(withStoredTilePrice(card, { card, market })),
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
 * The stored raw price if it is for the finish shown, else the daily one. A row
 * stored under a finish nobody sells was the only print all along.
 */
function marketFor(card: TcgCard, stored?: SnapshotMarket | null, daily?: CatalogPrice) {
  if (stored && isSameFinish(stored.finish, card.finish)) {
    return { ...stored, finish: card.finish! };
  }
  const market = marketOfKnownFinish(daily, card);
  const isMislabelled =
    stored &&
    finishListing(stored.finish) === finishListing(card.finish) &&
    !card.finishMarkets?.some((sold) => isSameFinish(sold.id, stored.finish));
  // What a seller asks never stands in for a price somebody paid.
  return market && !(market.isAsking && isMislabelled)
    ? market
    : isMislabelled
      ? { ...stored, finish: card.finish! }
      : null;
}

/**
 * TCGplayer lists some finishes that have not sold for long. Our stored copy then
 * holds what sellers ask, which must not pass for a market price.
 */
function askingMarketOf(card: TcgCard, stored?: SnapshotMarket | null, daily?: CatalogPrice): SnapshotMarket | null {
  const priceUsd = card.finishMarkets?.find((sold) => sold.id === card.finish)?.ungradedUsd ?? 0;
  if (!stored || !card.finish || !(priceUsd > 0)) {
    return null;
  }
  const quote = tcgplayerQuote(priceUsd, stored.asOf, daily?.productId);
  return {
    finish: card.finish,
    priceUsd,
    source: "tcgplayer",
    asOf: stored.asOf,
    weekMove: null,
    priceHistory: [],
    // Without a daily price there is nothing that says it is only an asking price.
    ...(daily ? { isAsking: true } : {}),
    quotes: [daily ? { ...quote, basis: "asking" } : quote],
  };
}

function withStoredTilePrice(
  found: TcgCard,
  stored?: Pick<StoredSnapshot, "card" | "market">,
  daily?: CatalogPrice,
): TcgCard {
  const card = withKnownFinishes(found, { daily, stored }, { isTile: true });
  const market = marketFor(card, stored?.market, daily);
  return market ? applySnapshotMarket(card, market) : card;
}

/** Adds the finishes a card is sold in, stored raw prices and 7-day moves to search and set tiles. */
export async function overlaySnapshotPrices(results: SearchResult[]): Promise<SearchResult[]> {
  const slugs = results.map((result) => result.card.slug);
  const [snapshots, daily] = await Promise.all([loadSnapshots(slugs), loadCatalogPrices(slugs)]);
  if (!snapshots?.size && !daily.size) {
    return results;
  }

  return results.map((result) => ({
    ...result,
    card: withStoredTilePrice(
      result.card,
      snapshots?.get(result.card.slug),
      daily.get(result.card.slug),
    ),
  }));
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
 * Slab data is stored for one listing at a time: the ordinary card, its reverse
 * holo or its 1st Edition. Of a card sold both with and without foil, only the
 * usual print has any.
 */
function hasSlabsOf(finish: CardFinishId | null | undefined, stored: TcgCard) {
  if (!finish || !stored.finish || isSameFinish(finish, stored.finish)) {
    return true;
  }
  if (finishListing(finish) !== finishListing(stored.finish)) {
    return false;
  }
  const sold = (stored.finishMarkets ?? []).filter((market) => market.ungradedUsd > 0);
  return isSameFinish(
    finish,
    sold.length
      ? inferPrimaryFinish(stored.rarity, sold.map((market) => market.id), stored.englishName ?? stored.name)
      : finish,
  );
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
  const slug = print.slug && finishSlug(print.slug, print.finish);
  const snapshot = slug ? (loaded ?? (await loadSnapshots([slug])))?.get(slug) : undefined;
  return snapshot?.psa && hasSlabsOf(print.finish, snapshot.card)
    ? withSnapshotPsa(payload, snapshot.psa)
    : payload;
}

function withQuotes(card: TcgCard, quotes: MarketQuote[] = []): TcgCard {
  return quotes.length ? { ...card, marketQuotes: [...(card.marketQuotes ?? []), ...quotes] } : card;
}

/**
 * The raw price, with what each marketplace asks for the same finish. The daily
 * TCGplayer price stands in until a card has been looked up. After that it only
 * joins the comparison, so the page's main price keeps one source.
 */
function withRawMarket(card: TcgCard, stored?: SnapshotMarket | null, daily?: CatalogPrice) {
  const market = marketFor(card, stored, daily);
  if (!market) {
    return card;
  }
  const priced = applySnapshotMarket(card, market);
  const quotes = market.quotes ?? [];
  const hasTcgplayer =
    market.source === "tcgplayer" || quotes.some((quote) => quote.source === "TCGplayer");
  const added = hasTcgplayer ? null : marketOfKnownFinish(daily, card);
  return withQuotes(priced, [...quotes, ...(added?.quotes ?? [])]);
}

/** One finish of a card with everything stored for it. */
function withStoredPrint(card: TcgCard, stored?: StoredSnapshot, daily?: CatalogPrice): TcgCard {
  const priced = withRawMarket(card, stored?.market, daily);
  if (!stored?.psa) {
    return priced;
  }
  const { rawQuote, saleQuotes } = stored.psa;
  const graded = withQuotes(withSnapshotPsa(priced, stored.psa), [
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

/** The stored rows a card page needs: the card's own, and those of finishes listed apart from it. */
export function storedSlugsOf(slug: string): string[] {
  const print = splitFinishSlug(slug);
  return finishListing(print.finish) === "ordinary"
    ? [
        ...new Set([
          slug,
          print.slug,
          finishSlug(print.slug, "reverseHolofoil"),
          finishSlug(print.slug, "firstEditionHolofoil"),
        ]),
      ]
    : [slug];
}

/** What the page shows once another finish is chosen. */
export function printMarketOf(card: TcgCard): PrintMarket {
  return {
    marketPriceUsd: card.marketPriceUsd,
    marketQuotes: card.marketQuotes,
    priceHistory: card.priceHistory,
    weekMove: card.weekMove,
    gradedPrices: card.gradedPrices,
    recentSales: card.recentSales,
    activeListings: card.activeListings,
    psaPopulation: card.psaPopulation,
    gradingPopulation: card.psaPopulation,
    priceConsensus: card.priceConsensus,
    sources: card.sources,
  };
}

/** The card as its page shows it for a finish it has, before anything stored is added. */
function bareFinish(card: TcgCard, finish: CardFinishId): TcgCard {
  const chosen = applySelectedFinish(card, finish);
  return {
    ...chosen,
    slug: finishSlug(card.slug, finish),
    gradedPrices: [],
    priceConsensus: undefined,
    marketPriceUsd: 0,
    psaPopulation: { ...chosen.psaPopulation, note: "" },
  };
}

/**
 * Card detail: raw price, slab prices, population and sales of every finish the
 * card is sold in, with no outside calls.
 */
export async function applyMarketSnapshotToCard(
  found: TcgCard,
  loaded?: Awaited<ReturnType<typeof loadSnapshots>>,
  daily?: CatalogPrice,
): Promise<TcgCard> {
  const rows = loaded ?? (await loadSnapshots(storedSlugsOf(found.slug)));
  // An Unlimited page has its own address, but it is the ordinary card.
  const { slug, finish } = splitFinishSlug(found.slug);
  const own = rows?.get(found.slug) ?? (finishListing(finish) === "ordinary" ? rows?.get(slug) : undefined);
  // A saved catalog row can carry the quotes of an earlier view.
  const card = withKnownFinishes({ ...found, marketQuotes: undefined }, { daily, stored: own });
  const ownSlabs = own && hasOwnSlabs(card, own.card) ? own : own && { ...own, psa: null };
  const shown = withStoredPrint(card, ownSlabs, daily);
  return {
    ...shown,
    finishMarkets: shown.finishMarkets?.map((market) => {
      if (isSameFinish(market.id, shown.finish)) {
        return { ...market, ungradedUsd: shown.marketPriceUsd || market.ungradedUsd };
      }
      const bare = bareFinish(card, market.id);
      const row = bare.slug === card.slug ? undefined : rows?.get(bare.slug);
      const stored = row?.market || marketOfKnownFinish(daily, bare) ? row : {
        ...(row ?? { card: bare, psa: null, updatedAt: null, psaCheckedAt: null }),
        market: askingMarketOf(bare, own?.market, daily),
      };
      const print = withStoredPrint(bare, stored, daily);
      return {
        ...market,
        ungradedUsd: print.marketPriceUsd || market.ungradedUsd,
        market: printMarketOf(print),
      };
    }),
  };
}

/** Whether the card's stored slab data is for the finish its page opens on. */
function hasOwnSlabs(card: TcgCard, stored: TcgCard) {
  return (
    finishListing(card.finish) === finishListing(stored.finish) ||
    // Sold one way only, so there is no other print it could be about.
    (card.finishMarkets?.length === 1 && finishListing(card.finish) !== "first")
  );
}
