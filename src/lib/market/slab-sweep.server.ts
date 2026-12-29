import "server-only";

import { eq, sql } from "drizzle-orm";

import { withCacheDb } from "@/db/safe-db";
import { apiPopulationCache, marketSnapshots } from "@/db/schema";
import { isInherentHoloPrint, isKnownRarity } from "@/lib/card-finish";
import { loadCatalogIndex, type CatalogPrint } from "@/lib/catalog-search.server";
import { toCard } from "@/lib/catalog-set-browse.server";
import { withEnglishName } from "@/lib/english-card-name.server";
import { withKnownFinishes, type CatalogPrice } from "@/lib/market/catalog-market";
import { loadCatalogPrices } from "@/lib/market/catalog-prices.server";
import {
  canMatch,
  liveLookupsEnabled,
  openLookupDb,
  SAVE_TIMEOUT_MS,
  saveLookup,
} from "@/lib/market/live-market-lookup.server";
import { psaFromPokeInvest } from "@/lib/market/market-crawler.server";
import { pauseLookups, searchesKeptFromSweep, takeLookup } from "@/lib/market/market-lookup-allowance.server";
import { isFreshTimestamp, mergeSnapshotPsa } from "@/lib/market/market-snapshot";
import { loadSnapshots } from "@/lib/market/market-snapshot-reader.server";
import { writeSnapshot } from "@/lib/market/market-snapshot-store.server";
import {
  createPokeInvestLookup,
  matchPokeInvestCard,
  setSearchQuery,
  type PokeInvestLookup,
  type PokeInvestSearchCard,
} from "@/lib/market/pokeinvest-provider";
import { isPromoSet, listedSetName } from "@/lib/market/pokeinvest-sets";
import {
  openSearches,
  sweepNumber,
  SWEEP_AGAIN_MS,
  type SweepCard,
  type SweepProgress,
  type SweepSearch,
  type SweepSet,
} from "@/lib/market/slab-sweep";
import { isOwnGroupSet } from "@/lib/market/tcgplayer-catalog";
import type { TcgCard } from "@/types/pokemon";

/**
 * Uses the free searches visitors do not need to give every card its PSA 10 price and
 * PSA total, the most valuable first. One search answers for a block of a set,
 * so the whole catalog takes weeks instead of years. Every other grade still
 * comes when a card is opened, or from the key's monthly calls.
 */

const PACE_MS = 1_500;
const REQUEST_TIMEOUT_MS = 12_000;
const INDEX_WAIT_MS = 20_000;
/** Enough to store the last answer before the function is stopped. */
const STOP_BEFORE_MS = 8_000;
/** Reverse holos are listed beside their cards since these sets. */
const FIRST_REVERSE_YEAR = 2002;
const PROGRESS = "slab_search";

type Print = CatalogPrint & { isDue: boolean };
type SetState = SweepSet & { language: "en" | "ja"; setId: string; prints: Print[]; open: SweepSearch[] };

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const bestSearch = (set: SetState) =>
  set.open.reduce<SweepSearch | null>((best, next) => (!best || next.score > best.score ? next : best), null);

async function loadSets(nowMs: number): Promise<SetState[] | null> {
  const [index, stored, progress] = await Promise.all([
    loadCatalogIndex(INDEX_WAIT_MS),
    withCacheDb(
      (db) =>
        db
          .select({ slug: marketSnapshots.slug, psaFetchedAt: marketSnapshots.psaFetchedAt })
          .from(marketSnapshots)
          .where(sql`${marketSnapshots.psaJson} is not null`),
      { timeoutMs: SAVE_TIMEOUT_MS },
    ),
    withCacheDb(
      (db) =>
        db
          .select({ key: apiPopulationCache.cacheKey, answers: apiPopulationCache.gradingDataJson })
          .from(apiPopulationCache)
          .where(eq(apiPopulationCache.kind, PROGRESS)),
      { timeoutMs: SAVE_TIMEOUT_MS },
    ),
  ]);
  if (!index || !stored || !progress) {
    return null;
  }
  const known = new Set(
    stored
      .filter((row) => isFreshTimestamp(row.psaFetchedAt?.toISOString(), SWEEP_AGAIN_MS, nowMs))
      .map((row) => row.slug),
  );
  const answered = new Map(progress.map((row) => [row.key, row.answers as SweepProgress]));
  const sets = new Map<string, SetState>();
  for (const { print } of index.entries) {
    const language = print.language === "ja" ? "ja" : "en";
    const key = `slab-search:${language}:${print.setId}`;
    const set = sets.get(key) ?? {
      key,
      language,
      setId: print.setId,
      searchName: "",
      isPart: false,
      isUnlikely: isOwnGroupSet(print.setId),
      cards: [],
      prints: [],
      progress: answered.get(key) ?? {},
      open: [],
    };
    // A copy is listed as a version of the card it copies, which is not this one.
    const isDue = !known.has(print.slug) && !print.isCopy && Boolean(sweepNumber(print.number));
    set.prints.push({ ...print, isDue });
    sets.set(key, set);
  }
  for (const set of sets.values()) {
    const [first] = set.prints;
    const card = withEnglishName(toCard(first.row, first.set));
    set.searchName = card.setEnglishName ? setSearchQuery(card) : "";
    set.isPart = listedSetName(card) !== card.setEnglishName && (isPromoSet(card) || set.language === "en");
    // Promos of every series are one set there, and only a number such as SWSH050 tells them apart.
    const isPlaced = (print: Print) =>
      set.language === "ja" || !isPromoSet(card) || /^[a-z]+\d/i.test(print.number);
    set.cards = set.prints.map((print): SweepCard => ({
      slug: print.slug,
      name: print.name,
      number: print.number,
      valueUsd: print.value,
      isDue: print.isDue && isPlaced(print),
      hasReverse:
        set.language === "en" &&
        (print.year ?? 0) >= FIRST_REVERSE_YEAR &&
        isKnownRarity(print.rarity) &&
        !isInherentHoloPrint(print.rarity, print.name),
    }));
    set.open = set.searchName ? openSearches(set, nowMs) : [];
  }
  return [...sets.values()];
}

/** Our card for a row of an answer, as the page opens it: that finish decides which version it is. */
function cardOf(print: CatalogPrint, daily: CatalogPrice | undefined): TcgCard {
  const card = withKnownFinishes(withEnglishName(toCard(print.row, print.set)), { daily });
  // Prices are kept elsewhere, with their date.
  return { ...card, finishMarkets: card.finishMarkets?.map((market) => ({ ...market, ungradedUsd: 0 })) };
}

/** The cards an answer is about, whichever set was asked for. Each has exactly one matching row. */
async function matchRows(rows: PokeInvestSearchCard[], byNumber: Map<string, Print[]>) {
  const possible = [
    ...new Set(rows.flatMap((row) => byNumber.get(sweepNumber(row.number ?? "")) ?? [])),
  ].filter((print) => {
    // Cheap first, because most cards with this number are in other sets.
    const card = withEnglishName(toCard(print.row, print.set));
    return rows.some((row) => matchPokeInvestCard({ ...card, finish: "normal" }, [{ ...row, name: row.name.replace(/\s*\[[^\]]+\]/, "") }]));
  });
  const daily = possible.length ? await loadCatalogPrices(possible.map((print) => print.slug), SAVE_TIMEOUT_MS) : new Map();
  return possible.flatMap((print) => {
    const card = cardOf(print, daily.get(print.slug));
    const row = matchPokeInvestCard(card, rows);
    return row ? [{ print, card, row }] : [];
  });
}

async function storeMatches(matches: Awaited<ReturnType<typeof matchRows>>) {
  const useful = matches.filter(({ row }) => psaFromPokeInvest(row).status === "ok");
  if (!useful.length) {
    return 0;
  }
  const stored = await loadSnapshots(useful.map(({ card }) => card.slug), { timeoutMs: SAVE_TIMEOUT_MS });
  if (!stored) {
    throw new Error("The database did not answer");
  }
  const nowMs = Date.now();
  const at = new Date(nowMs).toISOString();
  const db = openLookupDb(stored.values());
  try {
    for (const { card, row } of useful) {
      const known = stored.get(card.slug);
      const { gradedPrices, population, sourceId } = psaFromPokeInvest(row);
      writeSnapshot(db, {
        slug: known?.card.slug ?? card.slug,
        language: card.language,
        status: known?.market ? "ok" : "unpriced",
        // The row's date says how old its raw price is, which this does not touch.
        attemptedAt: known?.updatedAt ?? at,
        card: known?.card ?? card,
        psaStatus: "ok",
        psa: mergeSnapshotPsa(known?.psa ?? null, { gradedPrices, population, sourceId, fetchedAt: at }, nowMs),
      });
    }
    await saveLookup(db);
  } finally {
    db.close();
  }
  return useful.length;
}

async function saveProgress(set: SetState) {
  const row = {
    kind: PROGRESS,
    language: set.language,
    setCode: set.setId,
    hasSignal: Object.values(set.progress).some((answer) => answer.own > 0),
    gradingDataJson: set.progress,
    fetchedAt: new Date(),
    updatedAt: new Date(),
  };
  await withCacheDb(
    (db) =>
      db
        .insert(apiPopulationCache)
        .values({ cacheKey: set.key, ...row })
        .onConflictDoUpdate({ target: apiPopulationCache.cacheKey, set: row }),
    { timeoutMs: SAVE_TIMEOUT_MS },
  );
}

export type SlabSweepResult = {
  searches: number;
  matched: number;
  /** Searches still open when it stopped, which says how much is left for the next days. */
  left: number;
  stoppedBy: "time" | "allowance" | "error" | "nothing left" | "database";
};

export async function sweepSlabSummaries({
  forMs,
  maxSearches = Infinity,
  pokeInvest = createPokeInvestLookup(0, () => [], {
    timeoutMs: REQUEST_TIMEOUT_MS,
    take: (kind) => takeLookup(kind, { keepSearches: searchesKeptFromSweep() }),
    refused: pauseLookups,
  }),
}: {
  forMs: number;
  maxSearches?: number;
  pokeInvest?: Pick<PokeInvestLookup, "searchCards">;
}): Promise<SlabSweepResult> {
  const startedAt = Date.now();
  const result: SlabSweepResult = { searches: 0, matched: 0, left: 0, stoppedBy: "nothing left" };
  if (!liveLookupsEnabled()) {
    return result;
  }
  const hasNames = await canMatch("ja");
  const sets = (await loadSets(startedAt))?.filter((set) => hasNames || set.language === "en");
  if (!sets) {
    return { ...result, stoppedBy: "database" };
  }
  const byNumber = new Map<string, Print[]>();
  for (const print of sets.flatMap((set) => set.prints)) {
    const number = sweepNumber(print.number);
    if (print.isDue) {
      byNumber.set(number, [...(byNumber.get(number) ?? []), print]);
    }
  }
  const setOf = new Map(sets.flatMap((set) => set.cards.map((card) => [card.slug, { set, card }])));

  while (true) {
    let next: { set: SetState; search: SweepSearch } | null = null;
    for (const set of sets) {
      const search = bestSearch(set);
      if (search && (!next || search.score > next.search.score)) {
        next = { set, search };
      }
    }
    if (!next) {
      break;
    }
    if (Date.now() - startedAt > forMs - STOP_BEFORE_MS || result.searches >= maxSearches) {
      result.stoppedBy = "time";
      break;
    }
    const { set, search } = next;
    const askedAt = Date.now();
    try {
      const rows = await pokeInvest.searchCards(search.query);
      result.searches += 1;
      const matches = await matchRows(rows.filter((row) => row.type === "card"), byNumber);
      result.matched += await storeMatches(matches);
      const touched = new Set([set]);
      for (const { print } of matches) {
        const known = setOf.get(print.slug)!;
        known.card.isDue = false;
        print.isDue = false;
        touched.add(known.set);
        const number = sweepNumber(print.number);
        byNumber.set(number, (byNumber.get(number) ?? []).filter((other) => other !== print));
      }
      const own = matches.filter(({ print }) => print.setId === set.setId).length;
      set.progress = {
        ...set.progress,
        [search.block]: { at: new Date().toISOString(), rows: rows.length, own },
      };
      await saveProgress(set);
      for (const changed of touched) {
        changed.open = openSearches(changed, Date.now());
      }
    } catch (error) {
      const isSpent = error instanceof Error && /used up/.test(error.message);
      if (!isSpent) {
        console.error(`The PSA search for "${search.query}" failed`, error);
      }
      result.stoppedBy = isSpent ? "allowance" : "error";
      break;
    }
    await pause(Math.max(0, PACE_MS - (Date.now() - askedAt)));
  }
  result.left = sets.reduce((sum, set) => sum + set.open.length, 0);
  return result;
}
