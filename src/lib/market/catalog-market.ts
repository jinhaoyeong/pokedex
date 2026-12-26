import { standardFinishesForRarity } from "@/lib/card-finish";
import {
  isFreshTimestamp,
  resolveWeekMove,
  SNAPSHOT_PRICE_MAX_AGE_MS,
  tcgplayerQuote,
  type SnapshotMarket,
} from "@/lib/market/market-snapshot";
import { hasRealPrice } from "@/lib/market/stored-price";
import type { CardFinishId, TcgCard } from "@/types/pokemon";

/** TCGplayer's price for one finish, with the last days' prices so a week's move can be measured. */
type FinishHistory = { usd: number; past?: Array<[day: string, usd: number]> };

export type CatalogPrices = Partial<Record<CardFinishId, FinishHistory>>;

export type CatalogPrice = {
  productId: number;
  prices: CatalogPrices;
  asOf: string;
  /** A Japanese card TCGplayer only sells as 1st Edition, which is then the one its page shows. */
  isOnlyFirstEdition?: boolean;
};

export const isOnlyFirstEdition = (prices: CatalogPrices) =>
  Object.keys(prices).length > 0 &&
  Object.keys(prices).every((finish) => finish.startsWith("firstEdition"));

/** Long enough to find a price about a week old even after a few missed days. */
const HISTORY_DAYS = 10;

const day = (iso: string) => iso.slice(0, 10);

/** Today's prices, with the ones they replace kept as history. */
export function withCatalogHistory(
  today: Partial<Record<CardFinishId, number>>,
  asOf: string,
  stored: Pick<CatalogPrice, "prices" | "asOf"> | null,
): CatalogPrices {
  const oldest = day(new Date(Date.parse(asOf) - HISTORY_DAYS * 86_400_000).toISOString());
  const prices: CatalogPrices = {};
  for (const [finish, usd] of Object.entries(today) as Array<[CardFinishId, number]>) {
    const before = stored?.prices[finish];
    const past = [
      ...(before?.past ?? []),
      ...(before && stored && day(stored.asOf) < day(asOf)
        ? [[day(stored.asOf), before.usd] as [string, number]]
        : []),
    ].filter(([on]) => on >= oldest);
    prices[finish] = { usd, ...(past.length ? { past } : {}) };
  }
  return prices;
}

/** Sets with a 1st Edition call their ordinary holo "unlimited". The catalog just says holo. */
const SAME_PRINT: Partial<Record<CardFinishId, CardFinishId>> = {
  holofoil: "unlimitedHolofoil",
  unlimitedHolofoil: "holofoil",
  // TCGplayer's plain "1st Edition" is stored under this one name.
  firstEditionNormal: "firstEditionHolofoil",
};

function priceOf(prices: CatalogPrices, finish: CardFinishId) {
  const other = SAME_PRINT[finish];
  return prices[finish] ?? (other && prices[other]);
}

type FinishFacts = Pick<TcgCard, "finish" | "rarity" | "name" | "marketPriceUsd"> &
  Partial<Pick<TcgCard, "sources" | "priceConsensus" | "gradedPrices">>;

/** Null unless 1st Edition is all there is and the card has no price of another finish yet. */
function firstEditionFinish(price: CatalogPrice | undefined, card: FinishFacts): CardFinishId | null {
  if (!price?.isOnlyFirstEdition || hasRealPrice(card)) {
    return null;
  }
  return /common|rare/i.test(card.rarity)
    ? standardFinishesForRarity(`1st Edition ${card.rarity}`, card.name)[0]
    : "firstEditionHolofoil";
}

/** The finish on the page, or the one the card is usually sold in when the page does not know. */
function pickFinish(prices: CatalogPrices, card: FinishFacts) {
  // A bare catalog listing says "normal" with no real price, which means "unknown".
  const isKnown = card.finish && (card.finish !== "normal" || hasRealPrice(card));
  if (isKnown) {
    return priceOf(prices, card.finish!) ? card.finish! : null;
  }
  const usual: CardFinishId[] = [
    ...standardFinishesForRarity(card.rarity, card.name),
    "holofoil",
    "normal",
    "unlimitedHolofoil",
  ];
  return usual.find((finish) => finish !== "reverseHolofoil" && prices[finish]) ?? null;
}

/**
 * Catalog cards without a price carry a guessed finish. One guessed to be holo
 * that is only sold as an ordinary card is an ordinary card.
 */
export function withSoldFinish(card: TcgCard, price: CatalogPrice | undefined): TcgCard {
  const firstEdition = firstEditionFinish(price, card);
  if (firstEdition) {
    return { ...card, finish: firstEdition };
  }
  const isGuess = card.finish === "holofoil" && !hasRealPrice(card);
  return isGuess && price?.prices.normal && !priceOf(price.prices, "holofoil")
    ? { ...card, finish: "normal" }
    : card;
}

/** The daily TCGplayer price in the shape stored lookups use, or null when there is none to show. */
export function marketFromCatalogPrice(
  price: CatalogPrice | undefined,
  card: FinishFacts,
  nowMs = Date.now(),
): SnapshotMarket | null {
  if (!price || !isFreshTimestamp(price.asOf, SNAPSHOT_PRICE_MAX_AGE_MS, nowMs)) {
    return null;
  }
  const finish = firstEditionFinish(price, card) ?? pickFinish(price.prices, card);
  const found = finish && priceOf(price.prices, finish);
  if (!found) {
    return null;
  }
  const quotes = [tcgplayerQuote(found.usd, price.asOf, price.productId)];
  const market = { finish, priceUsd: found.usd, source: "tcgplayer" as const, asOf: price.asOf, quotes };
  const past = (found.past ?? []).map(([observedOn, priceUsd]) => ({
    observedOn,
    priceUsd,
    source: "tcgplayer" as const,
  }));
  return {
    ...market,
    weekMove: resolveWeekMove({ ...market, averageMove: null }, past),
    priceHistory: [...past, { observedOn: day(price.asOf), priceUsd: found.usd }].map((point) => ({
      date: point.observedOn,
      value: point.priceUsd,
      pointType: "guide-snapshot" as const,
    })),
  };
}
