import "server-only";

import { withoutSlabMarket } from "@/lib/card-detail-catalog-merge";
import { withEnglishName } from "@/lib/english-card-name.server";
import { hasPokeInvestKey } from "@/lib/market/pokeinvest-provider";
import { applySlabEstimatesToCard } from "@/lib/market/apply-slab-estimates.server";
import { marketFromCatalogPrice, withSoldFinish, type CatalogPrice } from "@/lib/market/catalog-market";
import { loadCatalogPrices } from "@/lib/market/catalog-prices.server";
import {
  isCardLookupDue,
  joinCardLookup,
  LOOKUP_WAIT_MS,
  lookUpCard,
  refreshIfStale,
  withinWait,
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

/** With a raw price in hand, slab prices are worth less of a wait. */
const SHORT_WAIT_MS = 2_500;

type StartedRead = {
  slug: string;
  snapshots: ReturnType<typeof readStoredCard>;
  daily?: Promise<Map<string, CatalogPrice>>;
};

/** Asks for everything stored under a slug at once, before the card behind it is known. */
export function startStoredRead(slug: string): StartedRead {
  return {
    slug,
    snapshots: readStoredCard(slug).catch(() => null),
    daily: loadCatalogPrices([slug], CARD_READ_TIMEOUT_MS).catch(() => new Map()),
  };
}

type LookUpOptions = {
  /** When the page stops waiting, as a time. What was found by then is still stored. */
  until?: number;
  /** The same print with its missing facts, asked for at the same time as its prices. */
  details?: Promise<TcgCard | null>;
};

type StoredMarket = {
  card: TcgCard;
  /**
   * False when the database did not answer in time, or while a first live lookup
   * is due. The card then comes back without estimates: real slab prices may turn
   * up, and a guess that is replaced a moment later reads as a wrong price.
   */
  complete: boolean;
  /** Looks up what is not stored yet. The page shows prices once this settles. */
  lookUp?: (options?: LookUpOptions) => Promise<StoredMarket>;
  /** Only another marketplace's raw price is missing, which can wait for the next visit. */
  lookUpLater?: () => void;
};

/**
 * Everything stored for a card, ready for its first paint, so the page never has
 * to swap one set of prices for another. When something was never collected,
 * `lookUp` gets it. Only a card somebody opened may call that: browsers load the
 * first search results ahead of time, and the day's lookups are few.
 */
export async function withStoredMarket(
  found: TcgCard,
  /** A read started earlier, while the card's identity was still being looked up. */
  started?: StartedRead,
): Promise<StoredMarket> {
  const card = withEnglishName(found);
  const read = started?.slug === card.slug ? started : startStoredRead(card.slug);
  const [snapshots, dailyPrices] = await Promise.all([read.snapshots, read.daily]);
  const daily = dailyPrices?.get(card.slug);
  let bare = withoutSavedMarket(card);
  if (!snapshots) {
    return { card: bare, complete: false };
  }
  const finished = async (rows: typeof snapshots): Promise<StoredMarket> => ({
    card: await applySlabEstimatesToCard(await applyMarketSnapshotToCard(bare, rows, daily), {
      isTcgplayerMatch: Boolean(daily),
    }),
    complete: true,
  });

  const stored = snapshots.get(card.slug);
  const hasPrice = Boolean(marketFromCatalogPrice(daily, withSoldFinish(bare, daily)));
  if (await isCardLookupDue(card, stored, { hasPrice })) {
    return {
      card: await applyMarketSnapshotToCard(bare, snapshots, daily),
      complete: false,
      lookUp: async ({ until = Infinity, details } = {}) => {
        // With a key the grades nearly always come, so they are worth the full wait.
        const longest = hasPrice && !hasPokeInvestKey() ? SHORT_WAIT_MS : LOOKUP_WAIT_MS;
        const waitMs = Math.max(0, Math.min(longest, until - Date.now()));
        const [found, detailed] = await Promise.all([
          lookUpCard(card, stored, waitMs),
          details ? withinWait(details, waitMs) : null,
        ]);
        if (detailed?.slug === card.slug) {
          bare = withoutSavedMarket(withEnglishName(detailed));
        }
        if (found) {
          return finished(new Map([[card.slug, found]]));
        }
        // Still running means its answer is on the way, so nothing is guessed yet.
        return (await isCardLookupDue(card, stored, { hasPrice }))
          ? { card: await applyMarketSnapshotToCard(bare, snapshots, daily), complete: false }
          : finished(snapshots);
      },
    };
  }
  const market = await finished(snapshots);
  return hasPrice && (await isCardLookupDue(card, stored))
    ? { ...market, lookUpLater: () => void lookUpCard(card, stored, 0) }
    : market;
}

/** The stored row for a request the open card page makes, which also keeps the row current. */
export async function readOpenedCard(slug: string | null | undefined) {
  await joinCardLookup(slug);
  const stored = await readStoredCard(slug);
  refreshIfStale(slug ? stored?.get(slug) : undefined);
  return stored;
}
