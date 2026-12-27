import "server-only";

import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { after } from "next/server";

import { isDatabaseConfigured } from "@/db/client";
import { withCacheDb } from "@/db/safe-db";
import { cardsCatalog, catalogPrices, marketSnapshots } from "@/db/schema";
import { finishListing, finishSlug, splitFinishSlug } from "@/lib/card-finish";
import { marketAtFinish, marketFromCatalogPrice } from "@/lib/market/catalog-market";
import { loadCatalogPrices } from "@/lib/market/catalog-prices.server";
import {
  crawlCard,
  crawlSlabDetail,
  createCatalogSource,
  psaFromPokeInvest,
  PSA_REFRESH_MS,
  slabDetailRefreshMs,
  type CrawlSources,
} from "@/lib/market/market-crawler.server";
import {
  noteKeyCalls,
  pauseLookups,
  remainingLookups,
  SEARCHES_KEPT,
  takeLookup,
} from "@/lib/market/market-lookup-allowance.server";
import {
  canonicalSnapshotSlug,
  isFreshTimestamp,
  withSnapshotMarket,
  type CrawlTarget,
  type SnapshotMarket,
} from "@/lib/market/market-snapshot";
import { saveSnapshotRows } from "@/lib/market/market-snapshot-publish.server";
import { loadSnapshots } from "@/lib/market/market-snapshot-reader.server";
import {
  hasLocalSnapshots,
  openMarketSnapshotDb,
  readSnapshots,
  readStoredPsa,
  recordObservation,
  writeSnapshot,
  writeStoredPsa,
  type SnapshotDb,
  type StoredSnapshot,
} from "@/lib/market/market-snapshot-store.server";
import {
  createPokeInvestLookup,
  exactSearchQuery,
  hasPokeInvestKey,
  matchPokeInvestCard,
  type PokeInvestSearchCard,
  type SetPrint,
} from "@/lib/market/pokeinvest-provider";
import {
  loadJapaneseNames,
  resolveJapanesePrintedNameToEnglishSync,
} from "@/lib/pokemon-name-db.server";
import { isPokemonTcgPocketPrint } from "@/lib/pokemon-tcg/tcg-pocket";
import { cardMomentumScore } from "@/lib/trending";
import type { CardLanguageCode, TcgCard } from "@/types/pokemon";

/**
 * Looks prices up while a visitor searches or opens a card, with the crawler's
 * own sources and matching, and stores the answer so the next visitor gets it
 * at once. Nothing is asked for twice while the stored copy is recent, and all
 * instances share one daily allowance.
 */

/** Just under a day, like the crawler. */
const PRICE_REFRESH_MS = 20 * 3_600_000;
const DETAIL_RETRY_MS = 20 * 3_600_000;
/** How long a page may be held for a first lookup. It carries on in the background after that. */
export const LOOKUP_WAIT_MS = 3_500;
const POKEINVEST_TIMEOUT_MS = 3_000;
const CATALOG_TIMEOUT_MS = 3_000;
export const SAVE_TIMEOUT_MS = 8_000;
const TILE_CONCURRENCY = 6;
const REFRESH_CONCURRENCY = 3;
/** A print the catalog does not know is not going to appear in the next hour. */
const UNKNOWN_PRINT_MS = 60 * 60_000;
const FAILED_LOOKUP_MS = 2 * 60_000;

const catalogSource = createCatalogSource(0, CATALOG_TIMEOUT_MS);
const inFlight = new Map<string, Promise<StoredSnapshot | null>>();
const skipUntil = new Map<string, number>();

export function liveLookupsEnabled() {
  return process.env.LIVE_MARKET_LOOKUPS !== "false";
}

/** Lets work outlive the response it was started from. */
function keepAlive(work: Promise<unknown>) {
  try {
    after(() => work);
  } catch {
    // Outside a request there is no response to outlive.
  }
}

export function withinWait<T>(work: Promise<T>, waitMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), waitMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

export function targetFromCard(card: TcgCard): CrawlTarget | null {
  const print = splitFinishSlug(card.slug);
  const cardId = print.slug.includes("--") ? print.slug.split("--")[1] : print.slug;
  // The name says "1st edition", and only the card whether that one is a holo.
  const finish =
    finishListing(print.finish) === "ordinary"
      ? undefined
      : finishListing(card.finish) === finishListing(print.finish)
        ? card.finish
        : print.finish!;
  if (
    (card.language !== "en" && card.language !== "ja") ||
    cardId.startsWith("official-") ||
    isPokemonTcgPocketPrint(card)
  ) {
    return null;
  }
  return {
    slug: finishSlug(canonicalSnapshotSlug(card.language, cardId), finish),
    cardId,
    finish,
    language: card.language,
    setId: card.setId,
    collectorNumber: card.collectorNumber,
    printedTotal: card.setPrintedTotal ?? null,
    name: card.language === "ja" ? (card.localizedName ?? card.name) : card.name,
    rarity: card.rarity || null,
    supertype: card.supertype || null,
    imageUrl: card.imageStatus === "placeholder" ? null : card.image || null,
    releaseYear: null,
  };
}

export async function targetsFromCatalog(wanted: string[]): Promise<Map<string, CrawlTarget>> {
  const targets = new Map<string, CrawlTarget>();
  const slugs = [...new Set(wanted.map((slug) => splitFinishSlug(slug).slug))];
  const rows = slugs.length
    ? await withCacheDb((db) =>
        db
          .select({
            slug: cardsCatalog.slug,
            cardId: cardsCatalog.cardId,
            language: cardsCatalog.languageCode,
            setId: cardsCatalog.setId,
            collectorNumber: cardsCatalog.collectorNumber,
            printedTotal: cardsCatalog.printedTotal,
            name: cardsCatalog.name,
            localizedName: cardsCatalog.localizedName,
            rarity: cardsCatalog.rarity,
            supertype: cardsCatalog.supertype,
            imageUrl: cardsCatalog.imageUrl,
            releaseYear: cardsCatalog.releaseYear,
          })
          .from(cardsCatalog)
          .where(
            and(
              inArray(cardsCatalog.languageCode, ["en", "ja"]),
              inArray(cardsCatalog.slug, [...slugs, ...slugs.map((slug) => `en--${slug}`)]),
            ),
          ),
      )
    : [];
  for (const { localizedName, ...row } of rows ?? []) {
    const language = row.language as CardLanguageCode;
    const slug = canonicalSnapshotSlug(language, row.cardId);
    if (row.cardId.startsWith("official-") || isPokemonTcgPocketPrint({ id: row.cardId, slug })) {
      continue;
    }
    targets.set(slug, {
      ...row,
      slug,
      language,
      name: language === "ja" ? (localizedName ?? row.name) : row.name,
    });
  }
  for (const slug of wanted) {
    const print = splitFinishSlug(slug);
    const target = targets.get(print.slug);
    if (print.finish && target) {
      const isListedApart = finishListing(print.finish) !== "ordinary";
      targets.set(slug, isListedApart ? { ...target, slug, finish: print.finish } : target);
    }
  }
  return targets;
}

/** Our own cards in a Japanese set, needed to match a print that has no English name. */
async function setPrintsFor(target: CrawlTarget): Promise<SetPrint[]> {
  if (target.language !== "ja" || resolveJapanesePrintedNameToEnglishSync(target.name)) {
    return [];
  }
  const rows = await withCacheDb((db) =>
    db
      .select({
        name: cardsCatalog.name,
        localizedName: cardsCatalog.localizedName,
        collectorNumber: cardsCatalog.collectorNumber,
      })
      .from(cardsCatalog)
      .where(and(eq(cardsCatalog.languageCode, "ja"), eq(cardsCatalog.setId, target.setId))),
  );
  return (rows ?? []).map((row) => ({
    name: row.localizedName ?? row.name,
    collectorNumber: row.collectorNumber,
  }));
}

export function livePokeInvest(prints: SetPrint[], keepSearches = 0) {
  return createPokeInvestLookup(0, () => prints, {
    timeoutMs: POKEINVEST_TIMEOUT_MS,
    take: (kind) => takeLookup(kind, { keepSearches }),
    refused: (kind, retryAfterMs) => pauseLookups(kind, retryAfterMs),
    counted: noteKeyCalls,
  });
}

/**
 * The crawler writes to a snapshot file. A server without one gets a copy in
 * memory holding just these cards, whose rows are then saved to Postgres.
 */
export function openLookupDb(stored: Iterable<StoredSnapshot>): SnapshotDb {
  if (hasLocalSnapshots()) {
    return openMarketSnapshotDb();
  }
  const db = openMarketSnapshotDb(":memory:");
  for (const { card, market, psa, updatedAt } of stored) {
    writeSnapshot(db, {
      slug: card.slug,
      language: card.language,
      status: "ok",
      attemptedAt: updatedAt ?? new Date(0).toISOString(),
      card,
      market: market ?? undefined,
      psa: psa ?? undefined,
      psaStatus: psa ? "ok" : undefined,
      momentumScore:
        market && !splitFinishSlug(card.slug).finish
          ? cardMomentumScore(withSnapshotMarket(card, market))
          : 0,
    });
    // Our own earlier prices, which a week's move is measured against.
    for (const point of market?.priceHistory ?? []) {
      recordObservation(db, card.slug, {
        observedOn: point.date.slice(0, 10),
        source: market!.source,
        priceUsd: point.value,
      });
    }
  }
  return db;
}

export async function saveLookup(db: SnapshotDb) {
  if (!hasLocalSnapshots() && isDatabaseConfigured()) {
    await withCacheDb(() => saveSnapshotRows(db), { timeoutMs: SAVE_TIMEOUT_MS });
  }
}

type Due = { price: boolean; psa: boolean; detail: boolean };

/**
 * Slab listings are in English, so a Japanese card can only be told apart with
 * the names list. Without it a lookup would find nothing and store that as the
 * answer, or drop an English name the row already has.
 */
export async function canMatch(language: CardLanguageCode | undefined) {
  return language !== "ja" || (await loadJapaneseNames());
}

/** Checked while its English name was unknown, which has since been learned. */
function wasCheckedWithoutName(card: TcgCard | undefined) {
  return (
    card?.language === "ja" &&
    !card.englishName &&
    Boolean(resolveJapanesePrintedNameToEnglishSync(card.localizedName ?? card.name))
  );
}

function missingParts(stored: StoredSnapshot | undefined, nowMs: number): Due {
  const { market, psa } = stored ?? {};
  return {
    price: !market && !isFreshTimestamp(stored?.updatedAt, PRICE_REFRESH_MS, nowMs),
    psa:
      !psa &&
      (!isFreshTimestamp(stored?.psaCheckedAt, PSA_REFRESH_MS, nowMs) ||
        wasCheckedWithoutName(stored?.card)),
    detail:
      Boolean(psa) &&
      !(psa?.pricesAt && psa.censusAt && psa.salesAt) &&
      !isFreshTimestamp(psa?.detailTriedAt, DETAIL_RETRY_MS, nowMs),
  };
}

function staleParts(stored: StoredSnapshot, nowMs: number): Due {
  const { psa, updatedAt } = stored;
  return {
    price: !isFreshTimestamp(updatedAt, PRICE_REFRESH_MS, nowMs),
    psa: Boolean(psa) && !isFreshTimestamp(psa?.fetchedAt, PSA_REFRESH_MS, nowMs),
    detail:
      Boolean(psa?.pricesAt) &&
      !isFreshTimestamp(psa?.pricesAt, slabDetailRefreshMs(), nowMs) &&
      !isFreshTimestamp(psa?.detailTriedAt, DETAIL_RETRY_MS, nowMs),
  };
}

async function runCardLookup(
  target: CrawlTarget,
  /** What the page already shows, which lets both sources be asked at the same time. */
  card: TcgCard | null,
  stored: StoredSnapshot | undefined,
  keepSearches = 0,
): Promise<StoredSnapshot | null> {
  if (!(await canMatch(target.language))) {
    throw new Error("The Japanese names list is not available");
  }
  const nowMs = Date.now();
  const missing = missingParts(stored, nowMs);
  const stale = stored ? staleParts(stored, nowMs) : missing;
  const [prints, daily] = await Promise.all([
    setPrintsFor(target),
    loadCatalogPrices([target.slug]),
  ]);
  const tcgplayerId = daily.get(target.slug)?.productId;
  const pokeInvest = livePokeInvest(prints, keepSearches);
  // The page usually knows enough to ask for slabs while the catalog is still
  // confirming the print. The match itself is made against the confirmed one.
  const setEnglishName = card?.setEnglishName ?? (card?.language === "en" ? card.setName : undefined);
  const englishName = card?.englishName ?? resolveJapanesePrintedNameToEnglishSync(target.name);
  const guess =
    card && (missing.psa || stale.psa) && (card.language === "en" || englishName)
      ? exactSearchQuery({ ...card, englishName, setEnglishName })
      : null;
  // With a key, TCGplayer's number asks for the print itself. Its prices are not
  // paid for again while they are recent: a search, which is free, renews the rest.
  const hasKey = hasPokeInvestKey();
  const isPaidFor = isFreshTimestamp(stored?.psa?.pricesAt, slabDetailRefreshMs(), nowMs);
  const byNumber = hasKey && tcgplayerId && (missing.psa || stale.psa) && !isPaidFor;
  const guessed = byNumber
    ? pokeInvest.openProduct(tcgplayerId)
    : guess && !hasKey
      ? pokeInvest.open(guess)
      : null;
  guessed?.catch(() => undefined);
  const openPrint = async (confirmed: TcgCard) => {
    const query = exactSearchQuery(confirmed);
    const early = guessed && (await guessed);
    const picked = early && (await pokeInvest.pickOpened(confirmed, early, tcgplayerId));
    if (picked || hasKey || !query || query === guess) {
      return picked;
    }
    const answer = await pokeInvest.open(query);
    return answer && pokeInvest.pickOpened(confirmed, answer, tcgplayerId);
  };
  const sources: CrawlSources = {
    fetchCatalogCard: catalogSource,
    fetchPsa: async (confirmed) => {
      try {
        const opened = await openPrint(confirmed);
        // The best fit for a name can be another print, so a search has the last word.
        return opened
          ? psaFromPokeInvest(opened.match, opened.prices)
          : psaFromPokeInvest(await pokeInvest.find(confirmed));
      } catch (error) {
        return { status: "error", error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
  const db = openLookupDb(stored ? [stored] : []);
  const read = () => readSnapshots([target.slug], nowMs, db).get(target.slug) ?? null;
  try {
    if (missing.price || missing.psa || stale.price || stale.psa) {
      const outcome = await crawlCard(db, target, sources, nowMs);
      if (outcome.status === "pending" || outcome.status === "error" || outcome.psaStatus === "error") {
        skipUntil.set(
          target.slug,
          nowMs + (outcome.status === "pending" ? UNKNOWN_PRINT_MS : FAILED_LOOKUP_MS),
        );
      }
    }
    const summary = read();
    if (summary?.psa && (missingParts(summary, nowMs).detail || staleParts(summary, nowMs).detail)) {
      const at = new Date(nowMs).toISOString();
      await crawlSlabDetail(db, { slug: target.slug, card: summary.card }, pokeInvest, nowMs);
      const psa = readStoredPsa(db, target.slug, nowMs);
      if (psa) {
        // The row's date says how old its raw price is, which this did not touch.
        const updatedAt = hasLocalSnapshots() ? at : (summary.updatedAt ?? at);
        writeStoredPsa(db, target.slug, { ...psa, detailTriedAt: at }, updatedAt);
      }
    }
    await saveLookup(db);
    const found = read();
    console.info("live price lookup", {
      slug: target.slug,
      ms: Date.now() - nowMs,
      price: found?.market?.priceUsd ?? null,
      grades: found?.psa?.gradedPrices.length ?? 0,
    });
    return found;
  } finally {
    db.close();
  }
}

async function canLookUp(card: TcgCard, due: Due, nowMs: number) {
  const target = liveLookupsEnabled() ? targetFromCard(card) : null;
  if (!target || (skipUntil.get(target.slug) ?? 0) > nowMs) {
    return false;
  }
  if (due.price || !(due.psa || due.detail)) {
    return due.price;
  }
  const open = await remainingLookups(nowMs);
  // With a key, only counted calls answer for detail. Without, any kind can.
  const canDetail = hasPokeInvestKey() ? open.calls : open.search || open.answers || open.calls;
  return (due.psa && (open.search || canDetail)) || (due.detail && canDetail);
}

/**
 * Whether a card's page should wait for a lookup, because something it shows was
 * never collected and can be now. Prices that turned up later would look like
 * corrections.
 */
export async function isCardLookupDue(
  card: TcgCard,
  stored: StoredSnapshot | undefined,
  /** The page already has a raw price, so only slab data is worth waiting for. */
  { hasPrice = false, nowMs = Date.now() } = {},
): Promise<boolean> {
  if (!(await canMatch(card.language))) {
    return false;
  }
  const missing = missingParts(stored, nowMs);
  const due = hasPrice ? { ...missing, price: false } : missing;
  return canLookUp(stored?.card ?? card, due, nowMs);
}

/** Prices that are only old are shown as they are, and brought up to date for the next visit. */
export function refreshIfStale(stored: StoredSnapshot | undefined) {
  if (stored) {
    keepAlive(
      canLookUp(stored.card, staleParts(stored, Date.now()), Date.now())
        .then((due) => (due ? lookUpCard(stored.card, stored) : null))
        .catch(() => null),
    );
  }
}

/** Looks one card up and stores it. Null when it took too long or could not be found. */
export async function lookUpCard(
  card: TcgCard,
  stored: StoredSnapshot | undefined,
  waitMs = LOOKUP_WAIT_MS,
): Promise<StoredSnapshot | null> {
  const target = targetFromCard(stored?.card ?? card);
  if (!target) {
    return null;
  }
  let work = inFlight.get(target.slug);
  if (!work) {
    work = runCardLookup(target, stored?.card ?? card, stored)
      .catch((error) => {
        console.error(`Live price lookup failed for "${target.slug}"`, error);
        skipUntil.set(target.slug, Date.now() + FAILED_LOOKUP_MS);
        return null;
      })
      .finally(() => inFlight.delete(target.slug));
    inFlight.set(target.slug, work);
  }
  keepAlive(work);
  return withinWait(work, waitMs);
}

/** Whether a card's lookup is still at work here. It may already have spent the last call allowed. */
export function isLookingUp(card: TcgCard, stored: StoredSnapshot | undefined) {
  const target = targetFromCard(stored?.card ?? card);
  return Boolean(target && inFlight.has(target.slug));
}

/** Lets a follow-up request wait for a lookup its page started but could not wait for. */
export async function joinCardLookup(slug: string | null | undefined, waitMs = LOOKUP_WAIT_MS) {
  const work = slug ? inFlight.get(slug) : undefined;
  if (work) {
    await withinWait(work, waitMs);
  }
}

/** Raw prices only. Not an answer, so the card still counts as never checked. */
const noSlabs: CrawlSources["fetchPsa"] = async () => ({ status: "error", error: "Not asked for" });

export async function eachLimited<T>(items: T[], limit: number, run: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next];
        next += 1;
        await run(item);
      }
    }),
  );
}

function mostCommon(values: Array<string | undefined>) {
  const counts = new Map<string, number>();
  for (const value of values) {
    if (value) {
      counts.set(value, (counts.get(value) ?? 0) + 1);
    }
  }
  return [...counts].sort((left, right) => right[1] - left[1])[0]?.[0];
}

/**
 * One slab search for a whole page of results: the set when they share one,
 * otherwise the name most of them carry. A card it does not cover stays
 * unchecked and gets its own exact search when it is opened.
 */
function sharedSlabSearch(targets: CrawlTarget[]): CrawlSources["fetchPsa"] {
  const pokeInvest = livePokeInvest([], SEARCHES_KEPT.fromSearchPages);
  const oneSet = new Set(targets.map((target) => `${target.language}:${target.setId}`)).size === 1;
  const name = mostCommon(
    targets.map((target) =>
      target.language === "en" ? target.name : resolveJapanesePrintedNameToEnglishSync(target.name),
    ),
  );
  let found: Promise<PokeInvestSearchCard[]> | undefined;
  return async (card) => {
    const setQuery = `${card.language === "ja" ? "Japanese " : ""}${card.setEnglishName}`;
    const query = oneSet && card.setEnglishName ? setQuery : name;
    if (!query) {
      return { status: "error", error: "No shared search for this page" };
    }
    found ??= pokeInvest.searchCards(query);
    try {
      const lookup = psaFromPokeInvest(matchPokeInvestCard(card, await found));
      return lookup.status === "ok" ? lookup : { status: "error", error: "Not in the shared search" };
    } catch (error) {
      return { status: "error", error: error instanceof Error ? error.message : String(error) };
    }
  };
}

/** Current raw prices for a page of search results, looking up the missing and day-old ones. */
export async function lookUpTilePrices(
  slugs: string[],
  waitMs = LOOKUP_WAIT_MS,
): Promise<Record<string, SnapshotMarket>> {
  const nowMs = Date.now();
  const [stored, hasNames] = await Promise.all([
    loadSnapshots(slugs, { nowMs, timeoutMs: 2_000 }),
    canMatch(slugs.some((slug) => slug.startsWith("ja--")) ? "ja" : "en"),
  ]);
  if (!stored) {
    return {};
  }
  const prices: Record<string, SnapshotMarket> = {};
  for (const [slug, { market }] of stored) {
    if (market) {
      prices[slug] = market;
    }
  }
  if (!liveLookupsEnabled()) {
    return prices;
  }

  const isDue = (slug: string) =>
    (hasNames || !slug.startsWith("ja--")) &&
    (skipUntil.get(slug) ?? 0) <= nowMs &&
    !isFreshTimestamp(stored.get(slug)?.updatedAt, PRICE_REFRESH_MS, nowMs);
  const due = slugs.filter(isDue);
  if (!due.length) {
    return prices;
  }
  // A row can hold slab data alone, and the daily price then serves as if it were not there.
  const known = due.flatMap((slug) => {
    const target = stored.get(slug)?.market ? targetFromCard(stored.get(slug)!.card) : null;
    return target ? [{ slug, target }] : [];
  });
  const unseen = due.filter((slug) => !stored.get(slug)?.market);
  const [catalog, daily] = await Promise.all([
    targetsFromCatalog(unseen),
    loadCatalogPrices(unseen, 2_000),
  ]);
  for (const [slug, target] of catalog) {
    const market = target.finish
      ? marketAtFinish(daily.get(slug), target.finish)
      : marketFromCatalogPrice(daily.get(slug), {
          name: target.name,
          rarity: target.rarity ?? "",
          marketPriceUsd: 0,
        });
    if (market) {
      prices[slug] = market;
      catalog.delete(slug);
    }
  }
  const jobs = [...known, ...[...catalog].map(([slug, target]) => ({ slug, target }))].filter(
    ({ slug }) => due.includes(slug),
  );
  if (!jobs.length) {
    return prices;
  }

  const db = openLookupDb(jobs.flatMap(({ slug }) => stored.get(slug) ?? []));
  const records = new Map<string, ReturnType<CrawlSources["fetchCatalogCard"]>>();
  const fetchCatalogCard: CrawlSources["fetchCatalogCard"] = (target) => {
    const record = records.get(target.slug) ?? catalogSource(target);
    records.set(target.slug, record);
    return record;
  };

  // The tiles show raw prices, so those come first. The slab search follows once
  // the visitor has them, and saves a lookup for whichever card they open.
  const priced = eachLimited(jobs, TILE_CONCURRENCY, async ({ slug, target }) => {
    const outcome = await crawlCard(db, target, { fetchCatalogCard, fetchPsa: noSlabs }, nowMs);
    if (outcome.market) {
      prices[slug] = outcome.market;
    } else if (outcome.status !== "unpriced") {
      skipUntil.set(
        slug,
        nowMs + (outcome.status === "pending" ? UNKNOWN_PRINT_MS : FAILED_LOOKUP_MS),
      );
    }
  });
  const work = priced
    .then(async () => {
      const slabless = [...readSnapshots(jobs.map((job) => job.slug), nowMs, db)]
        .filter(([, snapshot]) => !snapshot.psa)
        .map(([slug]) => slug);
      const targets = jobs.map((job) => job.target).filter((target) => slabless.includes(target.slug));
      if (targets.length && (await remainingLookups(nowMs)).search) {
        const fetchPsa = sharedSlabSearch(targets);
        await eachLimited(targets, TILE_CONCURRENCY, async (target) => {
          await crawlCard(db, target, { fetchCatalogCard, fetchPsa }, nowMs);
        });
      }
      await saveLookup(db);
    })
    .catch((error) => console.error("Live price lookup failed for search results", error))
    .finally(() => db.close());
  keepAlive(work);
  await withinWait(priced, waitMs);
  return { ...prices };
}

/**
 * Keeps stored raw prices and the Dex ranking current without anyone running
 * the crawler: the strongest movers first, then whatever was refreshed longest
 * ago, until the time is up. Slab data is left alone, so this spends none of
 * the allowance visitors need.
 */
export async function refreshStoredPrices({ forMs, movers = 120 }: { forMs: number; movers?: number }) {
  const startedAt = Date.now();
  const cutoff = new Date(startedAt - PRICE_REFRESH_MS);
  // Rows without a raw price are left out: TCGplayer's daily one is shown for those.
  const due = and(isNotNull(marketSnapshots.marketJson), lt(marketSnapshots.updatedAt, cutoff));
  const hasNames = await canMatch("ja");
  const rows = await withCacheDb(
    async (db) => {
      const columns = { slug: marketSnapshots.slug };
      const strongest = await db
        .select(columns)
        .from(marketSnapshots)
        .where(due)
        .orderBy(desc(marketSnapshots.momentumScore))
        .limit(movers);
      const oldest = await db
        .select(columns)
        .from(marketSnapshots)
        .where(due)
        .orderBy(asc(marketSnapshots.updatedAt))
        .limit(1_000);
      return [...new Set([...strongest, ...oldest].map((row) => row.slug))];
    },
    { timeoutMs: SAVE_TIMEOUT_MS },
  );
  const result = { due: rows?.length ?? 0, refreshed: 0, failed: 0 };
  const sources: CrawlSources = { fetchCatalogCard: catalogSource, fetchPsa: noSlabs };
  const BATCH = 60;
  for (let start = 0; rows && start < rows.length; start += BATCH) {
    if (Date.now() - startedAt > forMs) {
      break;
    }
    const stored = await loadSnapshots(rows.slice(start, start + BATCH), { timeoutMs: SAVE_TIMEOUT_MS });
    const jobs = [...new Set(stored?.values() ?? [])].flatMap((snapshot) => {
      const target = targetFromCard(snapshot.card);
      return target && (hasNames || target.language !== "ja") ? [{ target, snapshot }] : [];
    });
    const db = openLookupDb(jobs.map((job) => job.snapshot));
    try {
      await eachLimited(jobs, REFRESH_CONCURRENCY, async ({ target }) => {
        const outcome = await crawlCard(db, target, sources);
        result[outcome.status === "ok" || outcome.status === "unpriced" ? "refreshed" : "failed"] += 1;
      });
      await saveLookup(db);
    } finally {
      db.close();
    }
  }
  return { ...result, elapsedMs: Date.now() - startedAt };
}

/** Movers first, because the landing shows them, then whatever is worth the most. */
const FILL_MOVERS = 30;
const FILL_CANDIDATES = 200;

async function slabFillCandidates(nowMs: number) {
  const recheck = new Date(nowMs - PSA_REFRESH_MS);
  const isDue = or(isNull(marketSnapshots.psaCheckedAt), lt(marketSnapshots.psaCheckedAt, recheck));
  return withCacheDb(
    async (db) => {
      const movers = await db
        .select({ slug: marketSnapshots.slug })
        .from(marketSnapshots)
        .where(and(isDue, gt(marketSnapshots.momentumScore, 0)))
        .orderBy(desc(marketSnapshots.momentumScore))
        .limit(FILL_MOVERS);
      const valuable = await db
        .select({ slug: catalogPrices.slug })
        .from(catalogPrices)
        .leftJoin(marketSnapshots, eq(marketSnapshots.slug, catalogPrices.slug))
        .where(isDue)
        .orderBy(
          sql`(select max((price.value ->> 'usd')::numeric) from jsonb_each(${catalogPrices.prices}) as price) desc nulls last`,
        )
        .limit(FILL_CANDIDATES);
      return [...new Set([...movers, ...valuable].map((row) => row.slug))];
    },
    { timeoutMs: SAVE_TIMEOUT_MS },
  );
}

/**
 * Spends what visitors left of the day's slab lookups on cards nobody has
 * opened, so more of the catalog has real grades, counts and sales each day.
 * Stops as soon as PokeInvest refuses, or the allowance or the time is used up.
 */
export async function fillSlabData({ forMs }: { forMs: number }) {
  const startedAt = Date.now();
  const result = { candidates: 0, checked: 0, withSlabs: 0 };
  const slugs = liveLookupsEnabled() ? await slabFillCandidates(startedAt) : null;
  result.candidates = slugs?.length ?? 0;
  const hasNames = await canMatch("ja");
  const [stored, targets] = await Promise.all([
    loadSnapshots(slugs ?? [], { timeoutMs: SAVE_TIMEOUT_MS }),
    targetsFromCatalog(slugs ?? []),
  ]);
  for (const slug of stored && slugs ? slugs : []) {
    const known = stored!.get(slug);
    const target = known ? targetFromCard(known.card) : targets.get(slug);
    if (!target || (target.language === "ja" && !hasNames)) {
      continue;
    }
    if (
      Date.now() - startedAt > forMs ||
      !(await remainingLookups(Date.now(), SEARCHES_KEPT.fromDailyFill)).search
    ) {
      break;
    }
    try {
      const found = await runCardLookup(target, known?.card ?? null, known, SEARCHES_KEPT.fromDailyFill);
      result.checked += 1;
      result.withSlabs += found?.psa ? 1 : 0;
    } catch (error) {
      console.error(`Daily slab lookup failed for "${slug}"`, error);
    }
  }
  return { ...result, elapsedMs: Date.now() - startedAt };
}
