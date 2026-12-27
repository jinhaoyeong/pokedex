import type { TcgCard } from "@/types/pokemon";

export function catalogFactCompleteness(
  card: Pick<TcgCard, "stage" | "dexIds" | "setPrintedTotal" | "setTotal" | "types" | "attacks">,
) {
  return (
    (card.stage ? 1 : 0) +
    (card.dexIds?.length ? 1 : 0) +
    (card.setPrintedTotal || card.setTotal ? 1 : 0) +
    (card.types?.length ? 1 : 0) +
    (card.attacks?.length ? 1 : 0)
  );
}

export function shouldKeepCurrentCatalogCard(current: TcgCard, incoming: TcgCard) {
  if (current.image?.trim() && !incoming.image?.trim()) {
    return true;
  }

  if (current.language === "en" && current.marketPriceUsd > 0 && !(incoming.marketPriceUsd > 0)) {
    return true;
  }

  if (
    (current.attacks?.length ?? 0) > 0 &&
    (incoming.attacks?.length ?? 0) === 0 &&
    current.rarity !== "Localized release" &&
    incoming.rarity === "Localized release"
  ) {
    return true;
  }

  const currentFacts = catalogFactCompleteness(current);
  const incomingFacts = catalogFactCompleteness(incoming);
  if (incomingFacts !== currentFacts) {
    return incomingFacts < currentFacts;
  }

  return (
    current.slug === incoming.slug &&
    current.image === incoming.image &&
    current.marketPriceUsd === incoming.marketPriceUsd &&
    current.name === incoming.name &&
    current.collectorNumber === incoming.collectorNumber &&
    current.setCode === incoming.setCode &&
    current.stage === incoming.stage &&
    (current.setPrintedTotal ?? current.setTotal) ===
      (incoming.setPrintedTotal ?? incoming.setTotal) &&
    (current.dexIds?.join(",") ?? "") === (incoming.dexIds?.join(",") ?? "") &&
    (current.attacks?.length ?? 0) === (incoming.attacks?.length ?? 0) &&
    (current.psaPopulation?.grades?.length ?? 0) ===
      (incoming.psaPopulation?.grades?.length ?? 0) &&
    (current.gradedPrices?.length ?? 0) === (incoming.gradedPrices?.length ?? 0)
  );
}

/** Everything on a card that describes its market rather than the print itself. */
const MARKET_FIELDS = [
  "finish",
  "finishMarkets",
  "marketPriceUsd",
  "psaPopulation",
  "gradingPopulation",
  "populationBreakdown",
  "priceHistory",
  "weekMove",
  "marketHistory",
  "marketHistoryStatus",
  "historyUnavailable",
  "gradedPrices",
  "recentSales",
  "activeListings",
  "evidenceSummary",
  "sourceStatus",
  "marketEvidence",
  "priceConsensus",
  "nmMarketUsd",
  "sources",
  "marketQuotes",
] as const satisfies ReadonlyArray<keyof TcgCard>;

/** 0: nothing. 1: a raw price only. 2 and up: slab prices or a population count. */
export function marketCompleteness(card: TcgCard) {
  const hasSlabs = card.gradedPrices?.some((price) => price.grade !== "Ungraded" && price.value > 0);
  const hasPopulation =
    (card.psaPopulation?.grades?.length ?? 0) > 0 ||
    typeof card.psaPopulation?.totalCertified === "number";
  return (hasSlabs || hasPopulation ? 2 : 0) + (card.marketPriceUsd > 0 ? 1 : 0);
}

export function withMarketFrom(facts: TcgCard, market: TcgCard): TcgCard {
  return {
    ...facts,
    ...Object.fromEntries(MARKET_FIELDS.map((field) => [field, market[field]])),
  };
}

/**
 * The card API answers after the page is on screen, and its copy can be up to an
 * hour old. It may add catalog facts, but it only supplies prices when the page
 * has fewer of them, so prices never change under the reader.
 */
export function mergeCatalogCard(current: TcgCard, incoming: TcgCard): TcgCard {
  const facts = shouldKeepCurrentCatalogCard(current, incoming) ? current : incoming;
  const market = marketCompleteness(incoming) > marketCompleteness(current) ? incoming : current;
  return facts === market ? facts : withMarketFrom(facts, market);
}

/** A first live lookup has the newest prices, and the page may already know more about the print. */
export function withLookedUpMarket(current: TcgCard, lookedUp: TcgCard): TcgCard {
  return catalogFactCompleteness(current) > catalogFactCompleteness(lookedUp)
    ? withMarketFrom(current, lookedUp)
    : lookedUp;
}

/** An older browser copy can stand in for the print, but its slab prices may be out of date. */
export function withoutSlabMarket(card: TcgCard): TcgCard {
  return {
    ...card,
    gradedPrices: card.gradedPrices.filter((price) => price.grade === "Ungraded"),
    recentSales: [],
    activeListings: undefined,
    marketEvidence: undefined,
    populationBreakdown: undefined,
    psaPopulation: {
      ...card.psaPopulation,
      status: "pending",
      totalCertified: null,
      grades: [],
    },
  };
}
