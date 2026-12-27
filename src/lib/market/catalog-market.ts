import {
  CARD_FINISH_ORDER,
  finishListing,
  finishMarket,
  inferPrimaryFinish,
  isInherentHoloPrint,
  isKnownRarity,
  isSameFinish,
  setHasFirstEditionPrints,
  splitFinishSlug,
  standardFinishesForRarity,
} from "@/lib/card-finish";
import {
  isFreshTimestamp,
  resolveWeekMove,
  SNAPSHOT_PRICE_MAX_AGE_MS,
  tcgplayerQuote,
  type SnapshotMarket,
} from "@/lib/market/market-snapshot";
import { hasEvidencedPrice, hasGuessedPrice, hasRealPrice } from "@/lib/market/stored-price";
import type { CardFinishId, TcgCard } from "@/types/pokemon";

/**
 * TCGplayer's price for one finish, with the last days' prices so a week's move
 * can be measured. When nothing has sold lately there is only `ask`, what its
 * cheapest seller wants, which is kept apart so that nothing ranks cards by it.
 */
type FinishHistory = { usd?: number; ask?: number; past?: Array<[day: string, usd: number]> };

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
      ...(before?.usd && stored && day(stored.asOf) < day(asOf)
        ? [[day(stored.asOf), before.usd] as [string, number]]
        : []),
    ].filter(([on]) => on >= oldest);
    prices[finish] = { usd, ...(past.length ? { past } : {}) };
  }
  return prices;
}

/** The same for a card nobody has bought lately. An asking price has no history worth keeping. */
export function catalogAsks(today: Partial<Record<CardFinishId, number>>): CatalogPrices {
  return Object.fromEntries(Object.entries(today).map(([finish, ask]) => [finish, { ask }]));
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

/** The name of a 1st Edition: TCGplayer sells both kinds as plain "1st Edition". */
function firstEditionOf(rarity: string, name: string): CardFinishId {
  return /common|rare/i.test(rarity)
    ? standardFinishesForRarity(`1st Edition ${rarity}`, name)[0]
    : "firstEditionHolofoil";
}

/** Null unless 1st Edition is all there is and the card has no price of another finish yet. */
function firstEditionFinish(price: CatalogPrice | undefined, card: FinishFacts): CardFinishId | null {
  return price?.isOnlyFirstEdition && !hasRealPrice(card)
    ? firstEditionOf(card.rarity, card.name)
    : null;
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

/** A card's stored row, as far as its finishes go. */
type StoredPrint = { card: TcgCard; market: SnapshotMarket | null };

/**
 * The finishes a card is really sold in, with the price of each, and the one the
 * page opens on. Catalogs guess them from the rarity, and a plain "Rare" can be
 * either: guessed wrong, a card's own prices and grades look like another print's
 * and are never shown. So sales decide, then our stored copy, and a guess only
 * names the card's one finish, never a choice of them.
 */
export function withKnownFinishes(
  card: TcgCard,
  { daily, stored }: { daily?: CatalogPrice; stored?: StoredPrint | null },
  /** A list with a tile for each edition: the 1st Edition is not repeated on the other one's. */
  { isTile = false, nowMs = Date.now() } = {},
): TcgCard {
  const own = splitFinishSlug(card.slug);
  if (own.finish) {
    // The address names the print. Only whether its 1st Edition is a holo can be corrected.
    const isPlain = daily?.prices.normal && !priceOf(daily.prices, "holofoil");
    return isPlain && card.finish === "firstEditionHolofoil"
      ? {
          ...card,
          finish: "firstEditionNormal",
          finishMarkets: card.finishMarkets?.map((market) =>
            market.id === "firstEditionHolofoil"
              ? finishMarket("firstEditionNormal", market.ungradedUsd)
              : market,
          ),
        }
      : card;
  }

  const name = card.englishName ?? card.name;
  const rarity = [card.rarity, stored?.card.rarity].find(isKnownRarity) ?? "";
  const sold = new Map<CardFinishId, number>();
  const add = (finish: CardFinishId, usd: number) => {
    const id = finish === "unlimitedHolofoil" ? "holofoil" : finish;
    sold.set(id, sold.get(id) || usd);
  };
  const isCurrent = isFreshTimestamp(daily?.asOf, SNAPSHOT_PRICE_MAX_AGE_MS, nowMs);
  for (const [finish, price] of Object.entries(daily?.prices ?? {}) as Array<[CardFinishId, FinishHistory]>) {
    add(finish, isCurrent ? (price.usd ?? price.ask ?? 0) : 0);
  }
  for (const market of stored?.card.finishMarkets ?? []) {
    if (market.ungradedUsd > 0) {
      add(market.id, stored?.market ? market.ungradedUsd : 0);
    }
  }
  const isOrdinary = (finish: CardFinishId) => finishListing(finish) === "ordinary";
  if (stored?.market && isOrdinary(stored.market.finish) && ![...sold.keys()].some(isOrdinary)) {
    add(stored.market.finish, stored.market.priceUsd);
  }
  if (!sold.size && stored?.card.finish) {
    add(stored.card.finish, 0);
  }
  if (!sold.size) {
    for (const market of card.finishMarkets ?? []) {
      if (market.ungradedUsd > 0) {
        add(market.id, market.ungradedUsd);
      }
    }
  }
  if (!sold.size) {
    add(inferPrimaryFinish(rarity, standardFinishesForRarity(rarity, name), name), 0);
  }

  const firstUsd = sold.get("firstEditionHolofoil") ?? sold.get("firstEditionNormal");
  sold.delete("firstEditionHolofoil");
  sold.delete("firstEditionNormal");
  const hasEditions = card.language === "en" && setHasFirstEditionPrints(card);
  const isListedApart =
    isTile && !card.finishMarkets?.some((market) => finishListing(market.id) === "first");
  const isOneWay = isInherentHoloPrint(rarity, name);
  if (isOneWay && sold.size) {
    // Whatever a marketplace files it under, it is the one foil print.
    const usd = sold.get("holofoil") || sold.get("normal") || sold.get("reverseHolofoil") || 0;
    sold.clear();
    sold.set("holofoil", usd);
  }
  const wantsFirst = isOneWay ? hasEditions && firstUsd : firstUsd !== undefined || hasEditions;
  if (!sold.size && card.language === "en") {
    // English sets always have an Unlimited print too, at quite another price.
    sold.set(/\bholo\b/i.test(rarity) || isOneWay ? "holofoil" : "normal", 0);
  }
  if (!sold.size || (wantsFirst && !isListedApart)) {
    const first = !sold.size
      ? firstEditionOf(rarity, name)
      : sold.has("normal") && !sold.has("holofoil")
        ? "firstEditionNormal"
        : "firstEditionHolofoil";
    sold.set(first, firstUsd ?? 0);
  }

  const finish = inferPrimaryFinish(rarity, [...sold.keys()], name);
  const keepsPrice =
    !card.finish || isSameFinish(card.finish, finish) || hasGuessedPrice(card) || hasEvidencedPrice(card);
  return {
    ...card,
    finish,
    finishMarkets: CARD_FINISH_ORDER.filter((id) => sold.has(id)).map((id) =>
      finishMarket(id, sold.get(id)!),
    ),
    marketPriceUsd: keepsPrice ? card.marketPriceUsd : 0,
  };
}

/** TCGplayer's daily price of one finish, or null when it does not sell it or the price is old. */
export function marketAtFinish(
  price: CatalogPrice | undefined,
  finish: CardFinishId,
  nowMs = Date.now(),
): SnapshotMarket | null {
  if (!price || !isFreshTimestamp(price.asOf, SNAPSHOT_PRICE_MAX_AGE_MS, nowMs)) {
    return null;
  }
  const found = priceOf(price.prices, finish);
  if (!found) {
    return null;
  }
  if (!found.usd) {
    const quote = tcgplayerQuote(found.ask ?? 0, price.asOf, price.productId);
    return found.ask
      ? {
          finish,
          priceUsd: found.ask,
          source: "tcgplayer",
          asOf: price.asOf,
          weekMove: null,
          priceHistory: [],
          isAsking: true,
          quotes: [{ ...quote, basis: "asking" }],
        }
      : null;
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

/** The daily price of the finish a card was given by `withKnownFinishes`. */
export function marketOfKnownFinish(
  price: CatalogPrice | undefined,
  card: Pick<TcgCard, "finish" | "finishMarkets">,
  nowMs = Date.now(),
): SnapshotMarket | null {
  const { finish } = card;
  if (!finish) {
    return null;
  }
  const own = marketAtFinish(price, finish, nowMs);
  if (own || finish !== "holofoil" || (card.finishMarkets?.length ?? 0) > 1) {
    return own;
  }
  // A card that only comes one way can be filed under any finish.
  const filed = marketAtFinish(price, "normal", nowMs) ?? marketAtFinish(price, "reverseHolofoil", nowMs);
  return filed && { ...filed, finish };
}

/** The same for the finish a card has, or is usually sold in when that is not known. */
export function marketFromCatalogPrice(
  price: CatalogPrice | undefined,
  card: FinishFacts,
  nowMs = Date.now(),
): SnapshotMarket | null {
  const finish = price && (firstEditionFinish(price, card) ?? pickFinish(price.prices, card));
  return finish ? marketAtFinish(price, finish, nowMs) : null;
}
