import "server-only";

import { and, desc, eq, gt, inArray, isNotNull, or, sql } from "drizzle-orm";

import { withCacheDb } from "@/db/safe-db";
import { catalogPrices, marketSnapshots, tcgplayerGroups } from "@/db/schema";
import { finishSlug, splitFinishSlug } from "@/lib/card-finish";
import {
  canMatch,
  eachLimited,
  openLookupDb,
  SAVE_TIMEOUT_MS,
  saveLookup,
  targetFromCard,
  targetsFromCatalog,
} from "@/lib/market/live-market-lookup.server";
import {
  crawlCard,
  crawlSlabDetail,
  createCatalogSource,
  psaFromPokeInvest,
  PSA_REFRESH_MS,
  type CrawlSources,
} from "@/lib/market/market-crawler.server";
import {
  keyCallCeiling,
  keyCallsUsed,
  noteKeyCalls,
  pauseLookups,
  SEARCHES_KEPT,
  takeKeyCalls,
  takeLookup,
} from "@/lib/market/market-lookup-allowance.server";
import { isFreshTimestamp, type CrawlTarget } from "@/lib/market/market-snapshot";
import { loadSnapshots } from "@/lib/market/market-snapshot-reader.server";
import type { StoredSnapshot } from "@/lib/market/market-snapshot-store.server";
import { POKEINVEST_URL } from "@/lib/market/pokeinvest-credit";
import {
  createPokeInvestLookup,
  pickSetCard,
  pricesFromSetCard,
  type PokeInvestLookup,
  type PokeInvestMatch,
  type PokeInvestPrices,
} from "@/lib/market/pokeinvest-provider";
import { planPurchases, setKey, type SetNeed, type SlabPurchase } from "@/lib/market/pokeinvest-sets";
import type { TcgCard } from "@/types/pokemon";

/**
 * Spends the month's calls of our PokeInvest key on cards nobody has opened yet,
 * a little every day: whole sets where most cards are worth grading, the most
 * valuable single cards elsewhere, and PSA's count at every grade.
 */

/** Below this few copies are graded, and an estimate does. */
const WANTED_USD = 10;
/** Every-grade prices are medians over months of sales, so new cards come before renewing them. */
const RENEW_MS = 60 * 86_400_000;
const SINGLES_SHARE = 0.2;
const COUNTS_SHARE = 0.3;
/** Of each day's calls, however few there are. */
const LEAST_PER_SHARE = 6;
const REQUEST_TIMEOUT_MS = 20_000;
/** The catalog slows down when it is asked for more at once. */
const CARD_CONCURRENCY = 4;
const CATALOG_TIMEOUT_MS = 10_000;
const BATCH = 60;
/** Storing a set takes most of this, and what was paid for must not be cut off. */
const SET_NEEDS_MS = 60_000;

type CatalogSource = CrawlSources["fetchCatalogCard"];

const catalogSource = createCatalogSource(0, CATALOG_TIMEOUT_MS);

/** Asks twice, because without the catalog's record a price that was paid for cannot be stored. */
const patientCatalog: CatalogSource = (target) =>
  catalogSource(target).catch(() => catalogSource(target));

type Offer = { match: PokeInvestMatch; prices: PokeInvestPrices };
/** Null: PokeInvest lists nothing for the card. Undefined: it was not asked. */
type OfferFor = (slug: string, card: TcgCard) => Offer | null | undefined | Promise<Offer | null | undefined>;

const topPrice = sql<number>`(select max((price.value ->> 'usd')::float) from jsonb_each(${catalogPrices.prices}) as price)`;

/** Our sets with the cards worth buying prices for, none of which were asked for lately. */
async function loadNeeds(nowMs: number): Promise<SetNeed[]> {
  const cutoff = new Date(nowMs - RENEW_MS);
  const askedAt = sql`coalesce((${marketSnapshots.psaJson} ->> 'pricesAt')::timestamptz, case when ${marketSnapshots.psaJson} is null then ${marketSnapshots.psaCheckedAt} end)`;
  const rows = await withCacheDb(
    (db) =>
      db
        .select({
          groupId: catalogPrices.groupId,
          name: tcgplayerGroups.name,
          categoryId: tcgplayerGroups.categoryId,
          slug: catalogPrices.slug,
          productId: catalogPrices.productId,
          priceUsd: topPrice,
          isDue: sql<boolean>`coalesce(${askedAt} < ${cutoff.toISOString()}::timestamptz, true)`,
        })
        .from(catalogPrices)
        .innerJoin(tcgplayerGroups, eq(tcgplayerGroups.groupId, catalogPrices.groupId))
        .leftJoin(marketSnapshots, eq(marketSnapshots.slug, catalogPrices.slug)),
    { timeoutMs: SAVE_TIMEOUT_MS },
  );
  const needs = new Map<number, SetNeed>();
  for (const { groupId, name, slug, productId, priceUsd, isDue } of rows ?? []) {
    const need = needs.get(groupId) ?? {
      name,
      language: slug.startsWith("ja--") ? ("ja" as const) : ("en" as const),
      cards: 0,
      wanted: [],
    };
    need.cards += 1;
    if (isDue && priceUsd >= WANTED_USD) {
      need.wanted.push({ slug, productId, priceUsd });
    }
    needs.set(groupId, need);
  }
  return [...needs.values()];
}

/**
 * Stores what PokeInvest offers for each card, and that a card without an offer
 * was asked about. `offerFor` only runs once the card itself is confirmed.
 */
async function storeOffers(
  slugs: string[],
  offerFor: OfferFor,
  { fetchCatalogCard = patientCatalog, concurrency = CARD_CONCURRENCY } = {},
) {
  let withPrices = 0;
  for (let start = 0; start < slugs.length; start += BATCH) {
    const batch = slugs.slice(start, start + BATCH);
    const [stored, targets] = await Promise.all([
      loadSnapshots(batch, { timeoutMs: SAVE_TIMEOUT_MS }),
      targetsFromCatalog(batch),
    ]);
    if (!stored) {
      throw new Error("The database did not answer");
    }
    const jobs = batch.flatMap((slug): Array<{ slug: string; target: CrawlTarget; known?: StoredSnapshot }> => {
      const known = stored.get(slug);
      const target = targets.get(slug) ?? (known && targetFromCard(known.card));
      return target ? [{ slug, target, known }] : [];
    });
    const db = openLookupDb(jobs.flatMap(({ known }) => known ?? []));
    const nowMs = Date.now();
    try {
      await eachLimited(jobs, concurrency, async ({ slug, target, known }) => {
        if (known?.psa && isFreshTimestamp(known.psa.fetchedAt, PSA_REFRESH_MS, nowMs)) {
          // Its summary is recent, so only the every-grade prices are added to it.
          const offer = await offerFor(slug, known.card);
          if (offer === undefined) {
            return;
          }
          if (offer && known.psa.sourceId && known.psa.sourceId !== offer.match.id) {
            console.warn("PokeInvest lists this print twice", { slug, ids: [known.psa.sourceId, offer.match.id] });
          }
          const got = await crawlSlabDetail(
            db,
            { slug: target.slug, card: known.card },
            {
              canCollect: () => true,
              find: async () => asFound(offer?.match, known.card),
              collect: async (match) => ({
                prices: offer?.match.id === match.id ? offer.prices : { graded: [] },
                census: null,
                sales: null,
              }),
            },
            nowMs,
          );
          withPrices += got && offer?.prices.graded?.length ? 1 : 0;
          return;
        }
        const outcome = await crawlCard(
          db,
          target,
          {
            fetchCatalogCard,
            fetchPsa: async (card) => {
              const offer = await offerFor(slug, card);
              return offer === undefined
                ? { status: "error", error: "Not asked for" }
                : psaFromPokeInvest(offer?.match ?? null, offer?.prices);
            },
          },
          nowMs,
        );
        withPrices += outcome.psaStatus === "ok" ? 1 : 0;
      });
      await saveLookup(db);
    } finally {
      db.close();
    }
  }
  return withPrices;
}

const asFound = (match: PokeInvestMatch | null | undefined, card: TcgCard) =>
  match ? { ...match, number: null, set: card.setName, type: "card" as const } : null;

type Buyer = { pokeInvest: PokeInvestLookup; timeLeft: () => number };

const PRICES_ONLY = { prices: true, census: false, sales: false };

/** One call per card, asked for by TCGplayer's product number. */
function buySingles(
  cards: Array<Extract<SlabPurchase, { set: null }>>,
  { pokeInvest, timeLeft }: Buyer,
) {
  const productOf = new Map(cards.map(({ slug, productId }) => [slug, productId]));
  return storeOffers(
    [...productOf.keys()],
    async (slug, card) => {
      if (timeLeft() <= 0) {
        return undefined;
      }
      const productId = productOf.get(slug)!;
      const prices = await pokeInvest.openProduct(productId).catch(() => undefined);
      if (!prices) {
        // No answer only means "not listed" while there are calls left to be answered.
        return prices === null && pokeInvest.canCollect(PRICES_ONLY) ? null : undefined;
      }
      const match = matchOwn(card, prices, productId);
      return match && { match, prices };
    },
    { concurrency: 3 },
  );
}

/** A number can also be another version of the card, whose data must not be taken for this one's. */
function matchOwn(
  card: TcgCard,
  answer: Pick<PokeInvestPrices, "pokeinvest_id" | "name" | "tcgplayer_id" | "page_url">,
  productId: number,
): PokeInvestMatch | null {
  const { pokeinvest_id, name, tcgplayer_id, page_url } = answer;
  const row = pokeinvest_id && name ? { pokeinvest_id, name, tcgplayer_id } : null;
  return row && pickSetCard(card, [row], productId)
    ? { id: row.pokeinvest_id, name: row.name, page_url }
    : null;
}

/** A whole set for one call per 10 cards. Null when it cannot be had now. */
async function buySet(
  { set, calls, wanted }: Extract<SlabPurchase, { set: string }>,
  { pokeInvest }: Buyer,
) {
  // The search costs nothing, names a Japanese set, and has PSA's total for its best-known cards.
  const known = (await pokeInvest.searchCards(set.replace(/^Pokemon /, "")).catch(() => [])).filter(
    (card) => setKey(card.set) === setKey(set) && /^Japanese /.test(card.set) === /^Japanese /.test(set),
  );
  const path = known.find((card) => card.page_url)?.page_url?.split("/")[4];
  if (!path && set.startsWith("Japanese ")) {
    return null;
  }
  // What cannot be stored is not paid for, so the catalog has to know the wanted cards first.
  const records = new Map<string, Awaited<ReturnType<CatalogSource>>>();
  const targets = [...(await targetsFromCatalog(wanted)).values()];
  await eachLimited(targets, CARD_CONCURRENCY, async (target) => {
    const record = await patientCatalog(target).catch(() => undefined);
    if (record !== undefined) {
      records.set(target.slug, record);
    }
  });
  if (records.size < targets.length * 0.9) {
    throw new Error(`The catalog only answered for ${records.size} of ${targets.length} cards`);
  }
  const storable = [...records.values()].filter(Boolean).length;
  if (storable <= calls || !(await takeKeyCalls(calls))) {
    return null;
  }
  const rows = (await pokeInvest.openSet(path ?? set)).filter(
    (row) => !row.sealed && row.tcgplayer_id && row.graded?.length,
  );
  const listed = new Map(known.map((card) => [card.id, card]));
  const products = rows.length
    ? await withCacheDb((db) =>
        db
          .select({ slug: catalogPrices.slug, productId: catalogPrices.productId })
          .from(catalogPrices)
          .where(inArray(catalogPrices.productId, [...new Set(rows.map((row) => Number(row.tcgplayer_id)))])),
      )
    : [];
  // A set's answer lists reverse holos too, each under its card's product number.
  const hasReverse = new Set(
    rows.filter((row) => /\[reverse holo\]/i.test(row.name)).map((row) => Number(row.tcgplayer_id)),
  );
  const productOf = new Map(
    (products ?? []).flatMap(({ slug, productId }): Array<[string, number]> => [
      [slug, productId],
      ...(hasReverse.has(productId)
        ? [[finishSlug(slug, "reverseHolofoil"), productId] as [string, number]]
        : []),
    ]),
  );
  // A wanted card the set has no prices for is stored as asked about, or it would be bought again.
  const offerFor: OfferFor = (slug, card) => {
    const product = productOf.get(slug);
    const row = product ? pickSetCard(card, rows, product) : null;
    return row
      ? {
            match: {
              id: row.pokeinvest_id,
              name: row.name,
              page_url: listed.get(row.pokeinvest_id)?.page_url ?? (path && `${POKEINVEST_URL}/set/${path}`),
              psa_population: listed.get(row.pokeinvest_id)?.psa_population,
            },
            prices: pricesFromSetCard(row),
          }
      : null;
  };
  return storeOffers([...new Set([...productOf.keys(), ...wanted])], offerFor, {
    // A reverse holo is on the same catalog record as its card.
    fetchCatalogCard: async (target) =>
      records.get(splitFinishSlug(target.slug).slug) ?? patientCatalog(target),
  });
}

/** PSA's count at every grade for cards with slab data: the biggest movers, then the most valuable. */
async function buyCounts(limit: number, { pokeInvest, timeLeft }: Buyer) {
  const cutoff = new Date(Date.now() - RENEW_MS).toISOString();
  const due = and(
    isNotNull(marketSnapshots.cardJson),
    isNotNull(marketSnapshots.psaJson),
    sql`coalesce(${marketSnapshots.psaJson} ->> 'censusAt', '') < ${cutoff}`,
  );
  const rows = await withCacheDb(async (db) => {
    const dueCards = () =>
      db
        .select({ slug: marketSnapshots.slug, productId: catalogPrices.productId })
        .from(marketSnapshots)
        .innerJoin(catalogPrices, eq(catalogPrices.slug, marketSnapshots.slug));
    const movers = await dueCards()
      .where(and(due, gt(marketSnapshots.momentumScore, 0)))
      .orderBy(desc(marketSnapshots.momentumScore))
      .limit(Math.ceil(limit / 3));
    const valuable = await dueCards().where(due).orderBy(sql`${topPrice} desc nulls last`).limit(limit);
    return [...movers, ...valuable];
  });
  const productOf = new Map(rows?.map(({ slug, productId }) => [slug, productId]));
  const slugs = [...productOf.keys()].slice(0, limit);
  const stored = await loadSnapshots(slugs, { timeoutMs: SAVE_TIMEOUT_MS });
  const db = openLookupDb(stored?.values() ?? []);
  let counted = 0;
  try {
    await eachLimited(slugs, 3, async (slug) => {
      const card = stored?.get(slug)?.card;
      if (!card || timeLeft() <= 0) {
        return;
      }
      const productId = productOf.get(slug)!;
      const census = await pokeInvest.openCounts(productId).catch(() => null);
      const match = census && matchOwn(card, census, productId);
      if (!match) {
        return;
      }
      const got = await crawlSlabDetail(
        db,
        { slug: card.slug, card },
        {
          canCollect: () => true,
          find: async () => asFound(match, card),
          collect: async ({ id }) => ({
            prices: null,
            census: id === match.id ? census : null,
            sales: null,
          }),
        },
      );
      counted += got?.census ? 1 : 0;
    });
    await saveLookup(db);
  } finally {
    db.close();
  }
  return counted;
}

export async function fillSlabDataWithKey({ forMs }: { forMs: number }) {
  const startedAt = Date.now();
  const result = { calls: 0, sets: [] as string[], cardsFromSets: 0, singles: 0, counts: 0 };
  const usedBefore = await keyCallsUsed();
  const budget = usedBefore === null ? 0 : keyCallCeiling("fill") - usedBefore;
  if (budget <= 0) {
    return { ...result, skipped: usedBefore === null ? "Not available" : "Ahead of the month's pace" };
  }
  const buyer: Buyer = {
    timeLeft: () => startedAt + forMs - Date.now(),
    pokeInvest: createPokeInvestLookup(0, () => [], {
      timeoutMs: REQUEST_TIMEOUT_MS,
      take: (kind) =>
        kind === "calls"
          ? takeKeyCalls(1)
          : takeLookup(kind, { keepSearches: SEARCHES_KEPT.fromDailyFill }),
      refused: pauseLookups,
      counted: noteKeyCalls,
    }),
  };
  const shareOf = (share: number) => Math.min(budget, Math.max(LEAST_PER_SHARE, Math.floor(budget * share)));
  const callsLeft = async () => {
    const used = await keyCallsUsed();
    return used === null ? 0 : keyCallCeiling("fill") - used;
  };

  const hasNames = await canMatch("ja");
  const needs = (await loadNeeds(startedAt)).filter((need) => hasNames || need.language === "en");
  // Without the list every card would look like a single, at several times the price.
  const listed = await buyer.pokeInvest.listSets().catch(() => ({}));
  const plan = Object.keys(listed).length ? planPurchases(needs, listed) : [];
  const singles = plan.filter((purchase) => purchase.set === null);
  result.singles = await buySingles(singles.slice(0, shareOf(SINGLES_SHARE)), buyer);
  result.counts = await buyCounts(Math.min(shareOf(COUNTS_SHARE), Math.max(0, await callsLeft())), buyer);

  // A set may run past today's pace, and the next days then wait for it to catch up.
  for (const purchase of plan) {
    if (purchase.set === null || buyer.timeLeft() < SET_NEEDS_MS || (await callsLeft()) <= 0) {
      break;
    }
    try {
      const cards = await buySet(purchase, buyer);
      if (cards !== null) {
        result.sets.push(purchase.set);
        result.cardsFromSets += cards;
      }
    } catch (error) {
      console.error(`Buying the prices of "${purchase.set}" failed`, error);
      break;
    }
  }
  result.calls = ((await keyCallsUsed()) ?? usedBefore!) - usedBefore!;
  return { ...result, elapsedMs: Date.now() - startedAt };
}
