import { isReliablePriceResult, type PriceLookupPayload } from "@/lib/price/price-query";
import type { TcgCard } from "@/types/pokemon";

export const STORED_PRICE_METHODOLOGY = "Latest marketplace price collected by the market crawler.";

/** Raw prices guessed from a card's rarity or set. */
const RAW_ESTIMATE_PATTERN =
  /early market estimate|localized market estimate|rarity estimate|localized search group estimate/i;

export const isRawEstimate = (source?: string) => RAW_ESTIMATE_PATTERN.test(source ?? "");

type PricedCard = Partial<
  Pick<TcgCard, "marketPriceUsd" | "sources" | "priceConsensus" | "gradedPrices">
>;

/** The raw price was guessed, and so was the finish it is for. Tiles never show it. */
export function hasGuessedPrice(card: PricedCard) {
  return Boolean(
    card.sources?.some((source) => isRawEstimate(source.source)) ||
      card.priceConsensus?.sources?.some((source) => isRawEstimate(source.source)) ||
      card.gradedPrices?.some((price) => price.grade === "Ungraded" && isRawEstimate(price.source)),
  );
}

export function hasRealPrice(card: PricedCard) {
  return (card.marketPriceUsd ?? 0) > 0 && !hasGuessedPrice(card);
}

/** The raw price is one the crawler stored, so it is recent and already on screen. */
export function hasStoredMarketPrice(card: Pick<TcgCard, "marketPriceUsd" | "priceConsensus">) {
  return card.marketPriceUsd > 0 && card.priceConsensus?.methodology === STORED_PRICE_METHODOLOGY;
}

/** The price is backed by guides or sold comps, which a marketplace price does not replace. */
export function hasEvidencedPrice(card: Pick<TcgCard, "marketPriceUsd" | "priceConsensus">) {
  return (
    card.marketPriceUsd > 0 &&
    Boolean(
      card.priceConsensus?.sources.some(
        (source) => source.value > 0 && source.evidenceType !== "catalog",
      ),
    )
  );
}

/**
 * Whether a price lookup that finished after the page was drawn may change the
 * price on it. A gap is always filled. A price already shown only gives way to
 * guide or sales evidence, and a stored one stays: the crawler refreshes it.
 */
export function lookupMayReplacePrice(
  shown: { headlineUsd: number; stored: boolean },
  data: PriceLookupPayload,
) {
  if (!(shown.headlineUsd > 0)) {
    return true;
  }
  return !shown.stored && isReliablePriceResult(data);
}
