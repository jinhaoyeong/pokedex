import "server-only";

import { withoutSlabMarket } from "@/lib/card-detail-catalog-merge";
import { applySlabEstimatesToCard } from "@/lib/market/apply-slab-estimates.server";
import {
  isCardLookupDue,
  joinCardLookup,
  lookUpCard,
  refreshIfStale,
} from "@/lib/market/live-market-lookup.server";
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

type StoredMarket = {
  card: TcgCard;
  /**
   * False when the database did not answer in time, or while a first live lookup
   * is due. The card then comes back without estimates: real slab prices may turn
   * up, and a guess that is replaced a moment later reads as a wrong price.
   */
  complete: boolean;
  /** Looks up what is not stored yet. The page shows prices once this settles. */
  lookUp?: () => Promise<StoredMarket>;
};

/**
 * Everything stored for a card, ready for its first paint, so the page never has
 * to swap one set of prices for another. When something was never collected,
 * `lookUp` gets it. Only a card somebody opened may call that: browsers load the
 * first search results ahead of time, and the day's lookups are few.
 */
export async function withStoredMarket(
  card: TcgCard,
  /** A read started earlier, while the card's identity was still being looked up. */
  started?: { slug: string; snapshots: ReturnType<typeof readStoredCard> },
): Promise<StoredMarket> {
  const snapshots =
    started?.slug === card.slug ? await started.snapshots : await readStoredCard(card.slug);
  const bare = withoutSavedMarket(card);
  if (!snapshots) {
    return { card: bare, complete: false };
  }
  const finished = async (rows: typeof snapshots): Promise<StoredMarket> => ({
    card: await applySlabEstimatesToCard(await applyMarketSnapshotToCard(bare, rows)),
    complete: true,
  });

  const stored = snapshots.get(card.slug);
  if (await isCardLookupDue(card, stored)) {
    return {
      card: await applyMarketSnapshotToCard(bare, snapshots),
      complete: false,
      lookUp: async () => {
        const found = await lookUpCard(card, stored);
        if (found) {
          return finished(new Map([[card.slug, found]]));
        }
        // Still running means its answer is on the way, so nothing is guessed yet.
        return (await isCardLookupDue(card, stored))
          ? { card: await applyMarketSnapshotToCard(bare, snapshots), complete: false }
          : finished(snapshots);
      },
    };
  }
  return finished(snapshots);
}

/** The stored row for a request the open card page makes, which also keeps the row current. */
export async function readOpenedCard(slug: string | null | undefined) {
  await joinCardLookup(slug);
  const stored = await readStoredCard(slug);
  refreshIfStale(slug ? stored?.get(slug) : undefined);
  return stored;
}
