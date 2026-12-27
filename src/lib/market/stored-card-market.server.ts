import "server-only";

import { withoutSlabMarket } from "@/lib/card-detail-catalog-merge";
import { withEnglishName } from "@/lib/english-card-name.server";
import { hasPokeInvestKey } from "@/lib/market/pokeinvest-provider";
import { applySlabEstimatesToCard } from "@/lib/market/apply-slab-estimates.server";
import { applySelectedFinish, finishListing, finishSlug, isSameFinish } from "@/lib/card-finish";
import { withKnownFinishes, type CatalogPrice } from "@/lib/market/catalog-market";
import { loadCatalogPrices } from "@/lib/market/catalog-prices.server";
import {
  isCardLookupDue,
  joinCardLookup,
  LOOKUP_WAIT_MS,
  lookUpCard,
  refreshIfStale,
  withinWait,
} from "@/lib/market/live-market-lookup.server";
import {
  applyMarketSnapshotToCard,
  printMarketOf,
  storedSlugsOf,
} from "@/lib/market/market-snapshot-overlay.server";
import { CARD_READ_TIMEOUT_MS, loadSnapshots } from "@/lib/market/market-snapshot-reader.server";
import { isRarityDerivedSource } from "@/lib/market/slab-estimate-v1";
import type { CardFinishId, CardFinishMarket, PrintMarket, TcgCard } from "@/types/pokemon";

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

/** Stored rows for one page. Null when the database did not answer, so nothing may be concluded from it. */
async function readStoredRows(slugs: string[]) {
  return loadSnapshots(slugs, { timeoutMs: CARD_READ_TIMEOUT_MS });
}

/** With a raw price in hand, slab prices are worth less of a wait. */
const SHORT_WAIT_MS = 2_500;

type StartedRead = {
  slug: string;
  snapshots: ReturnType<typeof readStoredRows>;
  daily?: Promise<Map<string, CatalogPrice>>;
};

/** Asks for everything stored under a slug at once, before the card behind it is known. */
export function startStoredRead(slug: string): StartedRead {
  return {
    slug,
    snapshots: readStoredRows(storedSlugsOf(slug)).catch(() => null),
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
    card: await withFinishedPrints(await applyMarketSnapshotToCard(bare, rows, daily), rows, daily),
    complete: true,
  });

  const stored = snapshots.get(card.slug);
  // Without a stored row this is the daily price of the finish the page opens on.
  const hasPrice = (await applyMarketSnapshotToCard(bare, new Map(), daily)).marketPriceUsd > 0;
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
          return finished(new Map([...snapshots, [card.slug, found]]));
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

type PricedFinish = { card: TcgCard; isLookupDue: boolean };

/** One finish of a card as if it were the card, so estimates and lookups treat it as its own print. */
async function readFinish(
  card: TcgCard,
  market: CardFinishMarket,
  rows: NonNullable<Awaited<ReturnType<typeof readStoredRows>>>,
): Promise<PricedFinish> {
  const print = {
    ...applySelectedFinish(card, market.id),
    ...market.market,
    finishMarkets: [market],
    slug: finishSlug(card.slug, market.id),
  };
  const isListedApart = finishListing(market.id) !== finishListing(card.finish);
  return {
    card: print,
    isLookupDue:
      isListedApart && (await isCardLookupDue(print, rows.get(print.slug), { hasPrice: true })),
  };
}

/**
 * The card with estimates where no real grade is known, for every finish it has.
 * A finish nobody looked up yet stays without: its real grades are asked for as
 * soon as it is chosen, and a guess shown first would look like a wrong price.
 */
async function withFinishedPrints(
  card: TcgCard,
  rows: NonNullable<Awaited<ReturnType<typeof readStoredRows>>>,
  daily?: CatalogPrice,
): Promise<TcgCard> {
  const isTcgplayerMatch = Boolean(daily);
  const [main, finishMarkets] = await Promise.all([
    applySlabEstimatesToCard(card, { isTcgplayerMatch }),
    Promise.all(
      (card.finishMarkets ?? []).map(async (market): Promise<CardFinishMarket> => {
        if (!market.market) {
          return market;
        }
        const finish = await readFinish(card, market, rows);
        return finish.isLookupDue
          ? { ...market, needsLookup: true }
          : {
              ...market,
              market: printMarketOf(await applySlabEstimatesToCard(finish.card, { isTcgplayerMatch })),
            };
      }),
    ),
  ]);
  return { ...main, ...(finishMarkets.length ? { finishMarkets } : {}) };
}

/**
 * Looks up a finish somebody chose on an open card page: its own grades, counts
 * and sales, which are stored apart from the card's. Null when the card is not
 * sold in it or the database did not answer.
 */
export async function lookUpFinish(
  found: TcgCard,
  finish: CardFinishId,
  waitMs = LOOKUP_WAIT_MS,
): Promise<{ market: PrintMarket; complete: boolean } | null> {
  const card = withoutSavedMarket(withEnglishName(found));
  const read = startStoredRead(card.slug);
  const [rows, dailyPrices] = await Promise.all([read.snapshots, read.daily]);
  const daily = dailyPrices?.get(card.slug);
  if (!rows) {
    return null;
  }
  const known = withKnownFinishes(card, { daily, stored: rows.get(card.slug) });
  if (!known.finishMarkets?.some((market) => isSameFinish(market.id, finish))) {
    return null;
  }
  const answer = async (snapshots: typeof rows) => {
    const priced = await applyMarketSnapshotToCard(card, snapshots, daily);
    const market = priced.finishMarkets?.find((sold) => isSameFinish(sold.id, finish));
    return market?.market ? { priced, market } : null;
  };
  const stored = await answer(rows);
  if (!stored) {
    return null;
  }
  const print = await readFinish(stored.priced, stored.market, rows);
  const looked = print.isLookupDue
    ? await lookUpCard(print.card, rows.get(print.card.slug), waitMs)
    : null;
  const latest = looked ? await answer(new Map([...rows, [print.card.slug, looked]])) : stored;
  const finished = await readFinish(latest!.priced, latest!.market, rows);
  // Still running means real grades are on the way, so none are guessed.
  const isRunning = print.isLookupDue && !looked && (await isCardLookupDue(print.card, rows.get(print.card.slug), { hasPrice: true }));
  return {
    complete: !isRunning,
    market: printMarketOf(
      isRunning
        ? finished.card
        : await applySlabEstimatesToCard(finished.card, { isTcgplayerMatch: Boolean(daily) }),
    ),
  };
}

/** The stored row for a request the open card page makes, which also keeps the row current. */
export async function readOpenedCard(slug: string | null | undefined, finish?: CardFinishId | null) {
  const own = slug ? finishSlug(slug, finish) : null;
  await joinCardLookup(own);
  const stored = own ? await readStoredRows([own]) : new Map();
  refreshIfStale(own ? stored?.get(own) : undefined);
  return stored;
}
