import { ASKING_PRICE_NOTE } from "@/lib/market/market-price-note";
import {
  attachFinishMarketsToCard,
  extractFinishIdsFromTcgdexVariants,
  extractFinishMarketsFromPriceMap,
  finishListing,
  finishSlug,
  isSameFinish,
  parseCardFinishId,
} from "@/lib/card-finish";
import type { TcgdexCardResponse } from "@/lib/pokemon-tcg/api-types";
import {
  getLocalizedSetEnglishName,
  normalizeTcgdexImageUrl,
} from "@/lib/pokemon-tcg/tcgdex-normalizers";
import {
  buildLocalizedSlug,
  formatBilingualName,
  normalizeSetCode,
} from "@/lib/pokemon-tcg/text-and-collector-utils";
import {
  hasEvidencedPrice,
  hasGuessedPrice,
  hasRealPrice,
  isRawEstimate,
  STORED_PRICE_METHODOLOGY,
} from "@/lib/market/stored-price";
import { EUR_TO_USD } from "@/lib/price/providers/shared";
import { LANGUAGE_LABELS } from "@/lib/search-constants";
import type {
  CardFinishId,
  ActiveListing,
  CardLanguageCode,
  CardWeekMove,
  GradedPrice,
  MarketQuote,
  PricePoint,
  PsaPopulationSnapshot,
  SaleRecord,
  TcgCard,
} from "@/types/pokemon";

const DAY_MS = 86_400_000;

/** A raw price older than this is no longer "current" and is neither shown nor ranked. */
export const SNAPSHOT_PRICE_MAX_AGE_MS = 7 * DAY_MS;
/** Slab prices and population move slowly, so they stay useful for longer. */
export const SNAPSHOT_PSA_MAX_AGE_MS = 90 * DAY_MS;

/** Beyond a 3x swing or disagreement the listing is thin or mismatched, not a mover. */
const MAX_PLAUSIBLE_RATIO = 3;
const WEEK_MIN_DAYS = 5;
const WEEK_MAX_DAYS = 10;

/** One print to crawl, as stored in the cards index. */
export type CrawlTarget = {
  slug: string;
  cardId: string;
  language: CardLanguageCode;
  setId: string;
  collectorNumber: string;
  printedTotal: number | null;
  name: string;
  rarity: string | null;
  supertype: string | null;
  imageUrl: string | null;
  releaseYear: number | null;
  /** Set for a finish that is listed apart from the card, such as its reverse holo. */
  finish?: CardFinishId;
};

export type SnapshotPriceSource = "tcgplayer" | "cardmarket";

export type PriceObservation = {
  /** Date the marketplace published the price, not the date we fetched it. */
  observedOn: string;
  source: SnapshotPriceSource;
  priceUsd: number;
};

export type CatalogQuote = {
  finish: CardFinishId;
  priceUsd: number;
  source: SnapshotPriceSource;
  asOf: string;
  /** Cardmarket trend against its own 7-day average, when both are usable. */
  averageMove: CardWeekMove | null;
  /** Both marketplaces' prices for this finish, for comparing them. */
  quotes: MarketQuote[];
};

type TcgplayerBlock = Record<string, unknown> & { updated?: string };
type CardmarketBlock = {
  updated?: string;
  idProduct?: number | null;
  trend?: number | null;
  avg1?: number | null;
  avg7?: number | null;
  avg30?: number | null;
};

function positive(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function roundCents(value: number) {
  return Math.round(value * 100) / 100;
}

function withinRatio(left: number, right: number, ratio = MAX_PLAUSIBLE_RATIO) {
  return left > 0 && right > 0 && left / right <= ratio && right / left <= ratio;
}

export function isFreshTimestamp(value: string | null | undefined, maxAgeMs: number, nowMs: number) {
  const timestamp = Date.parse(value ?? "");
  return Number.isFinite(timestamp) && nowMs - timestamp <= maxAgeMs;
}

/** `en--sv8-247` in the index is `sv8-247` everywhere cards are linked. */
export function canonicalSnapshotSlug(language: CardLanguageCode, cardId: string) {
  return buildLocalizedSlug(language, cardId);
}

export function normalizePrintName(value: string) {
  return value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/♀/g, "f")
    .replace(/♂/g, "m")
    .replace(/^basic\s+/, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

export function normalizePrintNumber(value: string) {
  return value.trim().toLowerCase().replace(/^([a-z]*)0+(?=\d)/, "$1");
}

/** The print is only trusted when both its number and its name agree. */
export function isSamePrint(
  target: Pick<CrawlTarget, "name" | "collectorNumber">,
  candidate: { name?: string; localId?: string },
) {
  const name = normalizePrintName(target.name);
  return (
    Boolean(name) &&
    name === normalizePrintName(candidate.name ?? "") &&
    normalizePrintNumber(target.collectorNumber) === normalizePrintNumber(candidate.localId ?? "")
  );
}

/**
 * The latest day's average sale against the 7-day average. Cardmarket's `trend`
 * lags by weeks, so on its own it reads a falling card as a gainer; one day's
 * average can be a single odd sale. A move counts only when both agree on the
 * direction, and then the smaller of the two is reported.
 */
function averageMoveFromCardmarket(cardmarket: CardmarketBlock, asOf: string): CardWeekMove | null {
  const trend = positive(cardmarket.trend);
  const day = positive(cardmarket.avg1);
  const week = positive(cardmarket.avg7);
  const month = positive(cardmarket.avg30);

  // A 7-day average that is itself far from the month is one odd sale, not a baseline.
  if (!withinRatio(trend, week) || !withinRatio(day, week) || !withinRatio(week, month)) {
    return null;
  }

  const dayMove = day / week - 1;
  const trendMove = trend / week - 1;
  if (Math.sign(dayMove) !== Math.sign(trendMove)) {
    return null;
  }

  return {
    percent: Math.abs(dayMove) < Math.abs(trendMove) ? dayMove : trendMove,
    basis: "cardmarket-7d-average",
    asOf,
  };
}

export function tcgplayerQuote(priceUsd: number, asOf: string, productId?: number | null): MarketQuote {
  return {
    source: "TCGplayer",
    grade: "Ungraded",
    priceUsd,
    basis: "market",
    asOf,
    ...(productId ? { url: `https://www.tcgplayer.com/product/${productId}` } : {}),
  };
}

/** TCGplayer has one "1st Edition" and one ordinary holo, whatever we call them. */
function isTcgplayerFinish(sold: CardFinishId | null, wanted: CardFinishId) {
  return finishListing(wanted) === "first" ? finishListing(sold) === "first" : isSameFinish(sold, wanted);
}

/**
 * Reads one marketplace price for the print's primary finish. TCGPlayer wins
 * because it is quoted in USD; Cardmarket fills prints TCGPlayer does not list.
 * Stale marketplace blocks are ignored rather than passed off as current.
 */
export function quoteFromTcgdexCard(
  card: TcgdexCardResponse,
  finish: CardFinishId,
  nowMs: number,
): CatalogQuote | null {
  const tcgplayer = (card.pricing?.tcgplayer ?? {}) as TcgplayerBlock;
  const cardmarket = (card.pricing?.cardmarket ?? {}) as CardmarketBlock;
  const cardmarketFresh =
    // Cardmarket's plain fields describe the base print, never a reverse holo or 1st Edition.
    finishListing(finish) === "ordinary" &&
    isFreshTimestamp(cardmarket.updated, SNAPSHOT_PRICE_MAX_AGE_MS, nowMs);
  const cardmarketUsd = cardmarketFresh ? positive(cardmarket.trend) * EUR_TO_USD : 0;

  let tcgplayerUsd = 0;
  let productId = 0;
  if (isFreshTimestamp(tcgplayer.updated, SNAPSHOT_PRICE_MAX_AGE_MS, nowMs)) {
    for (const [key, bucket] of Object.entries(tcgplayer)) {
      if (isTcgplayerFinish(parseCardFinishId(key), finish) && bucket && typeof bucket === "object") {
        const priced = bucket as { marketPrice?: number; market?: number; productId?: number };
        tcgplayerUsd = positive(priced.marketPrice) || positive(priced.market);
        productId = positive(priced.productId);
      }
    }
  }

  const averageMove = cardmarketFresh
    ? averageMoveFromCardmarket(cardmarket, cardmarket.updated!)
    : null;

  const quotes: MarketQuote[] = [];
  if (tcgplayerUsd > 0) {
    quotes.push(tcgplayerQuote(roundCents(tcgplayerUsd), tcgplayer.updated!, productId));
  }
  if (cardmarketUsd > 0) {
    quotes.push({
      source: "Cardmarket",
      grade: "Ungraded",
      priceUsd: roundCents(cardmarketUsd),
      basis: "market",
      asOf: cardmarket.updated!,
      ...(cardmarket.idProduct
        ? { url: `https://www.cardmarket.com/en/Pokemon/Products?idProduct=${cardmarket.idProduct}` }
        : {}),
    });
  }

  if (tcgplayerUsd > 0) {
    return {
      finish,
      priceUsd: roundCents(tcgplayerUsd),
      source: "tcgplayer",
      asOf: tcgplayer.updated!,
      // Only borrow Cardmarket's move when both markets are pricing the same thing.
      averageMove: withinRatio(tcgplayerUsd, cardmarketUsd) ? averageMove : null,
      quotes,
    };
  }

  if (cardmarketUsd > 0) {
    return {
      finish,
      priceUsd: roundCents(cardmarketUsd),
      source: "cardmarket",
      asOf: cardmarket.updated!,
      averageMove,
      quotes,
    };
  }

  return null;
}

/**
 * Prefers a real week-old price we recorded from the same marketplace. Until
 * one exists, falls back to Cardmarket's move against its 7-day average.
 */
export function resolveWeekMove(
  quote: CatalogQuote,
  observations: PriceObservation[],
): CardWeekMove | null {
  const asOfMs = Date.parse(quote.asOf);
  const weekOld = observations
    .filter((point) => point.source === quote.source && point.priceUsd > 0)
    .map((point) => ({ point, days: (asOfMs - Date.parse(point.observedOn)) / DAY_MS }))
    .filter(({ days }) => days >= WEEK_MIN_DAYS && days <= WEEK_MAX_DAYS)
    .sort((left, right) => Math.abs(left.days - 7) - Math.abs(right.days - 7))[0];

  if (!weekOld) {
    return quote.averageMove;
  }

  if (!withinRatio(quote.priceUsd, weekOld.point.priceUsd)) {
    return null;
  }

  return {
    percent: quote.priceUsd / weekOld.point.priceUsd - 1,
    basis: "observed",
    asOf: quote.asOf,
  };
}

const PRICE_SOURCE_LABELS: Record<SnapshotPriceSource, string> = {
  tcgplayer: "TCGPlayer market price via TCGdex",
  cardmarket: "Cardmarket trend price via TCGdex",
};

export function snapshotSourceLabel(source: SnapshotPriceSource) {
  return PRICE_SOURCE_LABELS[source];
}

function pendingPopulation(): PsaPopulationSnapshot {
  return {
    status: "pending",
    totalCertified: null,
    grades: [],
    source: "Market snapshot",
    fetchedAt: null,
    note: "No PSA population has been collected for this print yet.",
  };
}

/** Builds the card a Dex tile needs from a verified catalog match. */
export function buildSnapshotCard(input: {
  target: CrawlTarget;
  catalog: TcgdexCardResponse;
  englishName?: string;
}): TcgCard {
  const { target, catalog } = input;
  const { language } = target;
  const isEnglish = language === "en";
  const englishName = isEnglish ? target.name : input.englishName;
  const setEnglishName = isEnglish
    ? catalog.set.name
    : getLocalizedSetEnglishName(catalog.set.id) || undefined;
  const image =
    (isEnglish ? target.imageUrl : null) ||
    normalizeTcgdexImageUrl(catalog.image) ||
    normalizeTcgdexImageUrl(target.imageUrl ?? undefined) ||
    "/icon.svg";

  const priceMap = catalog.pricing?.tcgplayer;
  // TCGdex marks many holos as also sold plain. Where there are prices, they decide.
  const isPriced = extractFinishMarketsFromPriceMap(priceMap).some((market) => market.ungradedUsd > 0);
  const card = attachFinishMarketsToCard(
    {
      id: target.cardId,
      slug: finishSlug(canonicalSnapshotSlug(language, target.cardId), target.finish),
      language,
      languageLabel: LANGUAGE_LABELS[language],
      name: formatBilingualName(target.name, englishName),
      localizedName: target.name,
      englishName,
      collectorNumber: target.collectorNumber,
      rarity: target.rarity || catalog.rarity || "Unknown",
      supertype: target.supertype || catalog.category || "Pokemon",
      hp: catalog.hp ? String(catalog.hp) : "-",
      types: catalog.types ?? [],
      setId: target.setId,
      setCode: normalizeSetCode(target.setId),
      setName: formatBilingualName(catalog.set.name, setEnglishName),
      setLocalizedName: catalog.set.name,
      setEnglishName,
      setPrintedTotal: target.printedTotal ?? catalog.set.cardCount?.official,
      setTotal: catalog.set.cardCount?.total,
      image,
      artist: catalog.illustrator ?? "Unknown",
      dexIds: catalog.dexId ?? [],
      imageStatus: image === "/icon.svg" ? "placeholder" : "official",
      marketPriceUsd: 0,
      psaPopulation: pendingPopulation(),
      portfolioDefaultQuantity: 1,
      priceHistory: [],
      gradedPrices: [],
      recentSales: [],
      sources: [],
    },
    {
      priceMap,
      variantIds: isPriced ? [] : extractFinishIdsFromTcgdexVariants(catalog.variants),
    },
  );
  return target.finish ? { ...card, finish: target.finish } : card;
}

export type SnapshotMarket = {
  finish: CardFinishId;
  priceUsd: number;
  source: SnapshotPriceSource;
  asOf: string;
  weekMove: CardWeekMove | null;
  priceHistory: PricePoint[];
  /** Absent on rows stored before every marketplace's price was kept. */
  quotes?: MarketQuote[];
  /** Set when the price is only what sellers ask. */
  isAsking?: boolean;
};


export type SnapshotPsa = {
  /** Prices at every grade; other grading companies are included when known. */
  gradedPrices: GradedPrice[];
  population: PsaPopulationSnapshot | null;
  fetchedAt: string;
  /** The print's id at PokeInvest, so later lookups need no search. */
  sourceId?: string;
  /** When each detailed part was collected. Absent while only a summary is stored. */
  pricesAt?: string;
  censusAt?: string;
  salesAt?: string;
  /** Last live attempt at the detailed parts, so a card without any is not asked for on every view. */
  detailTriedAt?: string;
  recentSales?: SaleRecord[];
  lowestListing?: ActiveListing | null;
  /** Copies graded by CGC, known only as a total. */
  cgcTotal?: number;
  /** PokeInvest's own median for ungraded copies, collected with the prices. */
  rawQuote?: MarketQuote;
  /** What each marketplace's recent sales come to, collected with the sales. */
  saleQuotes?: MarketQuote[];
};

export type SnapshotPsaPart = Partial<SnapshotPsa> & Pick<SnapshotPsa, "fetchedAt">;

/**
 * Adds newly collected parts to what is stored. A summary (PSA 10 price and a
 * bare total) never replaces prices or counts at every grade that are still in
 * date, and a part nobody refreshed for too long is dropped, not carried along.
 */
export function mergeSnapshotPsa(
  stored: SnapshotPsa | null,
  next: SnapshotPsaPart,
  nowMs: number,
): SnapshotPsa {
  const inDate = (value?: string) => isFreshTimestamp(value, SNAPSHOT_PSA_MAX_AGE_MS, nowMs);
  const keepPrices = !next.pricesAt && inDate(stored?.pricesAt);
  const keepCensus =
    !next.population?.grades.length &&
    Boolean(stored?.population?.grades.length) &&
    inDate(stored?.censusAt ?? stored?.fetchedAt);
  const keepSales = !next.salesAt && inDate(stored?.salesAt);

  return {
    fetchedAt: next.fetchedAt,
    sourceId: next.sourceId ?? stored?.sourceId,
    gradedPrices:
      keepPrices || !next.gradedPrices?.length ? (stored?.gradedPrices ?? []) : next.gradedPrices,
    population: keepCensus || !next.population ? (stored?.population ?? null) : next.population,
    pricesAt: next.pricesAt ?? (keepPrices ? stored?.pricesAt : undefined),
    censusAt: next.censusAt ?? (keepCensus ? (stored?.censusAt ?? stored?.fetchedAt) : undefined),
    salesAt: next.salesAt ?? (keepSales ? stored?.salesAt : undefined),
    recentSales: next.salesAt ? next.recentSales : keepSales ? stored?.recentSales : undefined,
    lowestListing: next.pricesAt ? next.lowestListing : keepPrices ? stored?.lowestListing : undefined,
    cgcTotal: next.cgcTotal ?? stored?.cgcTotal,
    rawQuote: next.pricesAt ? next.rawQuote : keepPrices ? stored?.rawQuote : undefined,
    saleQuotes: next.salesAt ? next.saleQuotes : keepSales ? stored?.saleQuotes : undefined,
  };
}

/** Puts a stored raw price on a card. Cards showing another finish are left alone. */
/**
 * A stored catalog price replaces another catalog price, never one already
 * backed by guides or sold comps. Those cards only gain the 7-day move.
 */
export function applySnapshotMarket(card: TcgCard, market: SnapshotMarket): TcgCard {
  if (!hasEvidencedPrice(card)) {
    return withSnapshotMarket(card, market);
  }
  return !card.finish || card.finish === market.finish
    ? { ...card, weekMove: market.weekMove }
    : card;
}

export function withSnapshotMarket(card: TcgCard, market: SnapshotMarket): TcgCard {
  // Tiles built from a bare TCGdex listing say `normal` with no price, which
  // means "unknown", not "the non-holo print".
  // "holo" without one was guessed from the rarity.
  const unknownFinish = finishListing(card.finish) === "ordinary" && !hasRealPrice(card);
  if (card.finish && card.finish !== market.finish && !unknownFinish) {
    return card;
  }

  const finishMarkets = card.finishMarkets?.some((finish) => finish.id === market.finish)
    ? card.finishMarkets.map((finish) =>
        finish.id === market.finish
          ? { ...finish, ungradedUsd: market.priceUsd }
          : hasGuessedPrice(card)
            ? { ...finish, ungradedUsd: 0 }
            : finish,
      )
    : undefined;
  const source = snapshotSourceLabel(market.source);
  const ungraded: GradedPrice = {
    grade: "Ungraded",
    value: market.priceUsd,
    populationCount: 0,
    source,
    service: "RAW",
    evidenceType: "catalog",
    confidence: "medium",
    confidenceScore: 0.64,
    ...(market.isAsking ? { warning: ASKING_PRICE_NOTE } : {}),
  };

  return {
    ...card,
    finish: market.finish,
    marketPriceUsd: market.priceUsd,
    finishMarkets,
    weekMove: market.weekMove,
    priceHistory: market.priceHistory.length ? market.priceHistory : card.priceHistory,
    gradedPrices: [
      ungraded,
      ...card.gradedPrices.filter((price) => price.grade !== "Ungraded"),
    ],
    priceConsensus: {
      finalEstimateUsd: market.priceUsd,
      confidence: "medium",
      confidenceScore: 0.64,
      sourceCount: 1,
      sampleCount: 0,
      methodology: STORED_PRICE_METHODOLOGY,
      sources: [
        {
          source,
          value: market.priceUsd,
          confidence: "medium",
          confidenceScore: 0.64,
          evidenceType: "catalog",
          note: `Published ${market.asOf.slice(0, 10)}.`,
        },
      ],
    },
    sources: [
      {
        source,
        status: "verified",
        fetchedAt: market.asOf,
        confidence: 0.77,
        note: `Raw price published ${market.asOf.slice(0, 10)}.`,
      },
      // The guess this price replaces would otherwise still hide it on tiles.
      ...card.sources.filter(
        (note) => note.source !== source && !isRawEstimate(note.source),
      ),
    ],
  };
}
