import "server-only";

import { withoutSlabMarket } from "@/lib/card-detail-catalog-merge";
import { applySlabEstimatesToCard } from "@/lib/market/apply-slab-estimates.server";
import { applyMarketSnapshotToCard } from "@/lib/market/market-snapshot-overlay.server";
import { CARD_READ_TIMEOUT_MS, loadSnapshots } from "@/lib/market/market-snapshot-reader.server";
import { isRarityDerivedSource } from "@/lib/market/slab-estimate-v1";
import type { TcgCard } from "@/types/pokemon";

/**
 * Catalog rows can carry slab prices, counts and a consensus saved by some
 * earlier page view. Nothing says how old they are, so only what the crawler
 * stored is shown. A raw price guessed from rarity keeps its label, because the
 * slab estimates must not be built on it.
 */
function withoutSavedMarket(card: TcgCard): TcgCard {
  const guessed = card.priceConsensus?.sources.some((source) =>
    isRarityDerivedSource(`${source.source} ${source.note ?? ""}`),
  );
  return {
    ...withoutSlabMarket(card),
    priceConsensus: guessed ? card.priceConsensus : undefined,
  };
}

/** One card's stored row. Null when the database did not answer, so nothing may be concluded from it. */
export async function readStoredCard(slug: string | null | undefined) {
  return slug ? loadSnapshots([slug], { timeoutMs: CARD_READ_TIMEOUT_MS }) : new Map();
}

/**
 * Everything stored for a card, ready for its first paint, so the page never has
 * to swap one set of prices for another.
 *
 * `complete` is false when the database did not answer in time. The card then
 * comes back without estimates: real slab prices may be stored, and a guess that
 * is replaced a moment later reads as a wrong price.
 */
export async function withStoredMarket(
  card: TcgCard,
  /** A read started earlier, while the card's identity was still being looked up. */
  started?: { slug: string; snapshots: ReturnType<typeof readStoredCard> },
): Promise<{ card: TcgCard; complete: boolean }> {
  const snapshots =
    started?.slug === card.slug ? await started.snapshots : await readStoredCard(card.slug);
  const bare = withoutSavedMarket(card);
  if (!snapshots) {
    return { card: bare, complete: false };
  }
  return {
    card: await applySlabEstimatesToCard(await applyMarketSnapshotToCard(bare, snapshots)),
    complete: true,
  };
}
