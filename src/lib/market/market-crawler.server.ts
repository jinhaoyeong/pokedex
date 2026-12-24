import "server-only";

import type Database from "better-sqlite3";

import {
  isHostCircuitOpen,
  recordHostFailure,
  recordHostSuccess,
  runGovernedHostRequest,
} from "@/lib/market/host-governor";
import {
  buildSnapshotCard,
  canonicalSnapshotSlug,
  isFreshTimestamp,
  isSamePrint,
  mergeSnapshotPsa,
  quoteFromTcgdexCard,
  resolveWeekMove,
  withSnapshotMarket,
  type CrawlTarget,
  type SnapshotMarket,
  type SnapshotPsa,
} from "@/lib/market/market-snapshot";
import {
  readObservations,
  readStoredPsa,
  recordObservation,
  writeSnapshot,
  writeStoredPsa,
  type PsaCrawlStatus,
  type SnapshotDb,
  type SnapshotStatus,
} from "@/lib/market/market-snapshot-store.server";
import {
  crawlPriceChartingProductPage,
  fetchPriceChartingMarketPrice,
  isPriceChartingApiConfigured,
} from "@/lib/market/pricecharting-provider";
import {
  createPokeInvestLookup,
  readMarketplaceQuotes,
  readPokeInvestPsa,
  readPokeInvestSales,
  type PokeInvestLookup,
  type PokeInvestMatch,
  type PokeInvestPrices,
  type SetPrint,
} from "@/lib/market/pokeinvest-provider";
import { resolveJapanesePrintedNameToEnglishSync } from "@/lib/pokemon-name-db.server";
import type { TcgdexCardBrief, TcgdexCardResponse } from "@/lib/pokemon-tcg/api-types";
import { isPokemonTcgPocketPrint } from "@/lib/pokemon-tcg/tcg-pocket";
import { TCGDEX_API_BASE_URL } from "@/lib/pokemon-tcg/tcgdex-normalizers";
import { buildTcgdexSetIdCandidate } from "@/lib/pokemon-tcg/text-and-collector-utils";
import { CRAWLER_USER_AGENT, PublicPageBlockedError } from "@/lib/public-page-fetch";
import { cardMomentumScore } from "@/lib/trending";
import type { GradedPrice, PricePoint, PsaPopulationSnapshot, TcgCard } from "@/types/pokemon";

const TCGDEX_HOST = "api.tcgdex.net";
const TCGDEX_TIMEOUT_MS = 10_000;
/** PriceCharting asks for one API call a second; a lookup makes up to two. */
const PRICECHARTING_MIN_INTERVAL_MS = 2_500;
const HISTORY_POINTS = 60;
/** Slab prices and counts move slowly and the source's allowance is small. */
export const PSA_REFRESH_MS = 7 * 86_400_000;

export type PsaLookup = {
  status: PsaCrawlStatus;
  error?: string;
  gradedPrices?: GradedPrice[];
  population?: PsaPopulationSnapshot | null;
  sourceId?: string;
  /** Set when the lookup brought prices at every grade, not only a summary. */
  every?: Pick<SnapshotPsa, "lowestListing" | "cgcTotal" | "rawQuote">;
};

/** Network edges of the crawler, replaceable in tests. */
export type CrawlSources = {
  /** Finds the catalog record for this exact print, or null when none agrees. */
  fetchCatalogCard: (target: CrawlTarget) => Promise<TcgdexCardResponse | null>;
  fetchPsa: (card: TcgCard) => Promise<PsaLookup>;
};

export type CrawlOutcome = {
  slug: string;
  name: string;
  status: SnapshotStatus;
  error?: string;
  market?: SnapshotMarket;
  psaStatus?: PsaCrawlStatus;
};

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** For a lookup a visitor waits on: no queue, and a slow answer is given up on early. */
const LIVE_TCGDEX_TIMEOUT_MS = 3_000;

async function fetchTcgdex<T>(
  pathname: string,
  minIntervalMs: number,
  live = false,
): Promise<T | null> {
  const spacing = live ? { minIntervalMs: 0, bypassQueue: true } : { minIntervalMs, jitterMs: 50 };
  return runGovernedHostRequest(TCGDEX_HOST, spacing, async () => {
    try {
      const response = await fetch(`${TCGDEX_API_BASE_URL}/${pathname}`, {
        headers: { "User-Agent": CRAWLER_USER_AGENT },
        signal: AbortSignal.timeout(live ? LIVE_TCGDEX_TIMEOUT_MS : TCGDEX_TIMEOUT_MS),
      });
      if (response.status === 404) {
        recordHostSuccess(TCGDEX_HOST);
        return null;
      }
      if (!response.ok) {
        throw new Error(`TCGdex returned HTTP ${response.status}`);
      }
      const body = (await response.json()) as T;
      recordHostSuccess(TCGDEX_HOST);
      return body;
    } catch (error) {
      recordHostFailure(TCGDEX_HOST, {
        threshold: 5,
        cooldownMs: 5 * 60_000,
        openImmediately: /HTTP (401|403|429)/.test(errorMessage(error)),
      });
      throw error;
    }
  });
}

function onlyPsa(input: {
  gradedPrices: GradedPrice[];
  population: PsaPopulationSnapshot | null;
}): Pick<PsaLookup, "status" | "gradedPrices" | "population"> {
  const gradedPrices = input.gradedPrices.filter((price) => price.service === "PSA");
  const grades = (input.population?.grades ?? []).filter((grade) => grade.service === "PSA");
  const population =
    input.population && grades.length
      ? {
          ...input.population,
          grades,
          service: "PSA" as const,
          totalCertified: grades.reduce((sum, grade) => sum + grade.count, 0),
        }
      : null;
  return {
    status: gradedPrices.length || population ? "ok" : "no_match",
    gradedPrices,
    population,
  };
}

/**
 * PSA prices and population from PriceCharting: the official API when a token
 * is configured, otherwise its public product page.
 */
async function fetchPsaFromPriceCharting(card: TcgCard, minIntervalMs: number): Promise<PsaLookup> {
  if (card.language !== "en" && !card.englishName) {
    return { status: "no_match", error: "No English name to match this print safely" };
  }

  const identity = {
    language: card.language,
    name: card.name,
    englishName: card.englishName,
    setName: card.setName,
    setEnglishName: card.setEnglishName,
    setCode: card.setCode,
    collectorNumber: card.collectorNumber,
    setPrintedTotal: card.setPrintedTotal,
    setTotal: card.setTotal,
    rarity: card.rarity,
    finish: card.finish,
  };
  const intervalMs = Math.max(minIntervalMs, PRICECHARTING_MIN_INTERVAL_MS);

  try {
    const found = isPriceChartingApiConfigured()
      ? await runGovernedHostRequest("pricecharting-api", { minIntervalMs: intervalMs }, () =>
          fetchPriceChartingMarketPrice(identity, undefined, { allowPublicHtml: false }),
        )
      : await crawlPriceChartingProductPage(identity, { minIntervalMs: intervalMs });
    return found ? onlyPsa(found) : { status: "no_match" };
  } catch (error) {
    return {
      status: error instanceof PublicPageBlockedError ? "blocked" : "error",
      error: errorMessage(error),
    };
  }
}

/** What a match knows: the PSA 10 price and PSA total, or every grade when its prices were opened. */
export function psaFromPokeInvest(
  match: PokeInvestMatch | null,
  prices: PokeInvestPrices | null = null,
): PsaLookup {
  const found = match ? readPokeInvestPsa(match, prices, null) : null;
  return found?.gradedPrices.length || found?.population
    ? {
        ...(prices
          ? {
              every: {
                lowestListing: found.lowestListing,
                cgcTotal: found.cgcTotal,
                rawQuote: found.rawQuote,
              },
            }
          : {}),
        status: "ok",
        gradedPrices: found.gradedPrices,
        population: found.population,
        sourceId: match?.id,
      }
    : { status: "no_match", error: "PokeInvest does not list this print" };
}

/** PokeInvest first; PriceCharting for prints it does not list or when it fails. */
function createPsaSource(
  minIntervalMs: number,
  pokeInvest: PokeInvestLookup,
): CrawlSources["fetchPsa"] {
  return async (card) => {
    let failure: string | undefined;
    try {
      const found = psaFromPokeInvest(await pokeInvest.find(card));
      if (found.status === "ok") {
        return found;
      }
    } catch (error) {
      failure = errorMessage(error);
    }
    const fallback = await fetchPsaFromPriceCharting(card, minIntervalMs);
    if (fallback.status === "ok") {
      return fallback;
    }
    if (failure) {
      const error = [failure, fallback.error].filter(Boolean).join("; ");
      return { ...fallback, status: "error", error };
    }
    // The main source answered and does not list this print, so there is nothing to retry soon.
    return {
      ...fallback,
      status: "no_match",
      error: ["PokeInvest does not list this print", fallback.error].filter(Boolean).join("; "),
    };
  };
}

/** Our own cards in a set, for checking that a source numbers the set as we do. */
export function createSetPrintsReader(index: InstanceType<typeof Database>) {
  const sets = new Map<string, SetPrint[]>();
  return (card: TcgCard): SetPrint[] => {
    const key = `${card.language}:${card.setId}`;
    let prints = sets.get(key);
    if (!prints) {
      prints = index
        .prepare(
          `SELECT COALESCE(localized_name, name) AS name, collector_number AS collectorNumber
           FROM cards_index WHERE language_code = ? AND set_id = ?`,
        )
        .all(card.language, card.setId) as SetPrint[];
      sets.set(key, prints);
    }
    return prints;
  };
}

/** Sets whose TCGdex id cannot be derived from the Pokemon TCG API id. */
const TCGDEX_SET_IDS: Record<string, string> = {
  base6: "lc",
  bp: "bog",
  cel25c: "cel25cc",
  fut20: "fut2020",
  hsp: "hgssp",
  mcd11: "2011bw",
  mcd12: "2012bw",
  mcd14: "2014xy",
  mcd15: "2015xy",
  mcd16: "2016xy",
  mcd17: "2017sm",
  mcd18: "2018sm",
  mcd19: "2019sm",
  mcd21: "2021swsh",
  mcd22: "2022swsh",
  pgo: "swsh10.5",
  rsv10pt5: "sv10.5w",
  tk1a: "tk-ex-latia",
  tk1b: "tk-ex-latio",
  tk2a: "tk-ex-p",
  tk2b: "tk-ex-m",
  zsv10pt5: "sv10.5b",
};

/**
 * TCGdex pads some set ids (`sv08`), dots others (`swsh4.5sv`) and leaves the
 * rest alone (`base1`), so every guess is checked against its real set list.
 */
export function resolveTcgdexSetId(setId: string, knownIds: ReadonlySet<string>): string | null {
  const id = setId.trim().toLowerCase();
  const candidates = [
    TCGDEX_SET_IDS[id],
    id,
    buildTcgdexSetIdCandidate(id),
    id.replace(/pt5/, ".5"),
    id.replace(/^([a-z]+\d)5(?=[a-z]*$)/, "$1.5"),
  ];
  return candidates.find((candidate) => candidate && knownIds.has(candidate)) ?? null;
}

/** Finds catalog records, remembering each set's list. */
export function createCatalogSource(
  minIntervalMs: number,
  live = false,
): CrawlSources["fetchCatalogCard"] {
  const setBriefs = new Map<string, Promise<TcgdexCardBrief[]>>();
  let englishSetIds: Promise<Set<string>> | null = null;

  const loadEnglishSetIds = () => {
    if (!englishSetIds) {
      englishSetIds = fetchTcgdex<Array<{ id: string }>>("en/sets", minIntervalMs, live).then((sets) => {
        if (!sets?.length) {
          throw new Error("TCGdex returned no English set list");
        }
        return new Set(sets.map((set) => set.id));
      });
      englishSetIds.catch(() => {
        englishSetIds = null;
      });
    }
    return englishSetIds;
  };

  // The two catalogs number cards differently, so the English record is found
  // through its set list by number and name instead of by guessing its id.
  const englishBriefs = (setId: string) => {
    const known = setBriefs.get(setId);
    if (known) {
      return known;
    }
    const loading = loadEnglishSetIds().then(async (knownIds) => {
      const id = resolveTcgdexSetId(setId, knownIds);
      const set = id
        ? await fetchTcgdex<{ cards?: TcgdexCardBrief[] }>(
            `en/sets/${encodeURIComponent(id)}`,
            minIntervalMs,
            live,
          )
        : null;
      return set?.cards ?? [];
    });
    setBriefs.set(setId, loading);
    // A failed set list must be retried by the next card, not remembered as empty.
    loading.catch(() => setBriefs.delete(setId));
    return loading;
  };

  return async (target) => {
    const id =
      target.language === "en"
        ? (await englishBriefs(target.setId)).find((brief) => isSamePrint(target, brief))?.id
        : target.cardId;
    const card = id
      ? await fetchTcgdex<TcgdexCardResponse>(
          `${target.language}/cards/${encodeURIComponent(id)}`,
          minIntervalMs,
          live,
        )
      : null;
    return card && isSamePrint(target, card) ? card : null;
  };
}

export function createNetworkSources(
  minIntervalMs: number,
  pokeInvest = createPokeInvestLookup(minIntervalMs),
): CrawlSources {
  return {
    fetchCatalogCard: createCatalogSource(minIntervalMs),
    fetchPsa: createPsaSource(minIntervalMs, pokeInvest),
  };
}

function observedHistory(db: SnapshotDb, slug: string, source: string): PricePoint[] {
  return readObservations(db, slug)
    .filter((point) => point.source === source)
    .slice(-HISTORY_POINTS)
    .map((point) => ({
      date: point.observedOn,
      value: point.priceUsd,
      pointType: "guide-snapshot" as const,
    }));
}

/** Crawls one print and commits the result. Never throws for a source failure. */
export async function crawlCard(
  db: SnapshotDb,
  target: CrawlTarget,
  sources: CrawlSources,
  nowMs = Date.now(),
): Promise<CrawlOutcome> {
  const slug = canonicalSnapshotSlug(target.language, target.cardId);
  const base = {
    slug,
    language: target.language,
    attemptedAt: new Date(nowMs).toISOString(),
  };
  const finish = (status: SnapshotStatus, error?: string): CrawlOutcome => {
    writeSnapshot(db, { ...base, status, error });
    return { slug, name: target.name, status, error };
  };

  let catalog: TcgdexCardResponse | null;
  try {
    catalog = await sources.fetchCatalogCard(target);
  } catch (error) {
    return finish("error", errorMessage(error));
  }

  if (!catalog) {
    return finish("pending", "No catalog record agreed on both number and name");
  }

  const card = buildSnapshotCard({
    target,
    catalog,
    englishName:
      target.language === "ja" ? resolveJapanesePrintedNameToEnglishSync(target.name) : undefined,
  });
  const quote = card.finish ? quoteFromTcgdexCard(catalog, card.finish, nowMs) : null;
  // A print nobody sells raw right now can still have slab prices and counts.
  const status: SnapshotStatus = quote ? "ok" : "unpriced";
  const priceError = quote ? undefined : "No marketplace published a recent price for this finish";
  if (quote) {
    recordObservation(db, slug, {
      observedOn: quote.asOf.slice(0, 10),
      source: quote.source,
      priceUsd: quote.priceUsd,
    });
  }
  const market: SnapshotMarket | undefined = quote
    ? {
        finish: quote.finish,
        priceUsd: quote.priceUsd,
        source: quote.source,
        asOf: quote.asOf,
        weekMove: resolveWeekMove(quote, readObservations(db, slug)),
        priceHistory: observedHistory(db, slug, quote.source),
        quotes: quote.quotes,
      }
    : undefined;

  const stored = readStoredPsa(db, slug, nowMs);
  const lookup: PsaLookup = isFreshTimestamp(stored?.fetchedAt, PSA_REFRESH_MS, nowMs)
    ? { status: "ok" }
    : await sources.fetchPsa(card);
  const psa =
    lookup.gradedPrices?.length || lookup.population
      ? mergeSnapshotPsa(
          stored,
          {
            gradedPrices: lookup.gradedPrices,
            population: lookup.population,
            sourceId: lookup.sourceId,
            fetchedAt: base.attemptedAt,
            ...(lookup.every ? { ...lookup.every, pricesAt: base.attemptedAt } : {}),
          },
          nowMs,
        )
      : undefined;

  writeSnapshot(db, {
    ...base,
    catalogSlug: catalog.id ? canonicalSnapshotSlug(target.language, catalog.id) : undefined,
    status,
    error: priceError,
    card,
    market,
    momentumScore: market ? cardMomentumScore(withSnapshotMarket(card, market)) : 0,
    psaStatus: lookup.status,
    psaError: lookup.error,
    psa,
  });
  return {
    slug,
    name: target.name,
    status,
    market,
    psaStatus: lookup.status,
    error: priceError ?? lookup.error,
  };
}

type SlabTarget = { slug: string; card: TcgCard };

/**
 * Cards whose prices at every grade, counts at every grade or recent sales are
 * missing or a week old. The strongest movers and the most valuable cards take
 * turns, because the daily allowance covers only a few dozen cards.
 */
export function selectSlabTargets(db: SnapshotDb, nowMs = Date.now()): SlabTarget[] {
  const cutoff = new Date(nowMs - PSA_REFRESH_MS).toISOString();
  const rows = db
    .prepare(
      `WITH ranked AS (
         SELECT slug, card_json, psa_json, psa_total_certified,
           ROW_NUMBER() OVER (ORDER BY momentum_score DESC, market_price_usd DESC, slug) AS by_move,
           ROW_NUMBER() OVER (ORDER BY market_price_usd DESC, slug) AS by_price
         FROM market_snapshots
         WHERE card_json IS NOT NULL AND psa_json IS NOT NULL
       )
       SELECT slug, card_json FROM ranked
       WHERE COALESCE(json_extract(psa_json, '$.pricesAt'), '') < @cutoff
          OR COALESCE(json_extract(psa_json, '$.censusAt'), '') < @cutoff
          OR COALESCE(json_extract(psa_json, '$.salesAt'), '') < @cutoff
       ORDER BY MIN(by_move, by_price), by_move`,
    )
    .all({ cutoff }) as Array<{ slug: string; card_json: string }>;
  return rows.map((row) => ({ slug: row.slug, card: JSON.parse(row.card_json) as TcgCard }));
}

/** Collects whatever slab detail is due for one card and stores it. */
export async function crawlSlabDetail(
  db: SnapshotDb,
  target: SlabTarget,
  pokeInvest: Pick<PokeInvestLookup, "find" | "collect" | "canCollect">,
  nowMs = Date.now(),
): Promise<{ prices: boolean; census: boolean; sales: boolean } | null> {
  const stored = readStoredPsa(db, target.slug, nowMs);
  const isDue = (collectedAt?: string) => !isFreshTimestamp(collectedAt, PSA_REFRESH_MS, nowMs);
  const due = {
    prices: isDue(stored?.pricesAt),
    census: isDue(stored?.censusAt),
    sales: isDue(stored?.salesAt),
  };
  if (!stored || !pokeInvest.canCollect(due)) {
    return null;
  }
  const match = stored.sourceId
    ? {
        id: stored.sourceId,
        name: target.card.name,
        page_url: stored.gradedPrices[0]?.sourceUrl ?? stored.population?.sourceUrl,
      }
    : await pokeInvest.find(target.card);
  if (!match) {
    return null;
  }

  const answer = await pokeInvest.collect(match, due);
  const got = {
    prices: Boolean(answer.prices),
    census: Boolean(answer.census),
    sales: Boolean(answer.sales),
  };
  if (!got.prices && !got.census && !got.sales) {
    return got;
  }

  const at = new Date(nowMs).toISOString();
  const read = readPokeInvestPsa(match, answer.prices, answer.census);
  writeStoredPsa(
    db,
    target.slug,
    mergeSnapshotPsa(
      stored,
      {
        // Detail does not renew the summary's own date.
        fetchedAt: stored.fetchedAt,
        sourceId: match.id,
        cgcTotal: read.cgcTotal,
        ...(got.prices
          ? {
              gradedPrices: read.gradedPrices,
              lowestListing: read.lowestListing,
              rawQuote: read.rawQuote,
              pricesAt: at,
            }
          : {}),
        ...(got.census ? { population: read.population, censusAt: at } : {}),
        ...(got.sales
          ? {
              recentSales: readPokeInvestSales(match, answer.sales),
              saleQuotes: readMarketplaceQuotes(answer.sales, nowMs),
              salesAt: at,
            }
          : {}),
      },
      nowMs,
    ),
    at,
  );
  return got;
}

/** Spends the day's allowance on slab detail, one card at a time, and stops when it is used up. */
export async function runSlabDetailCrawl(
  db: SnapshotDb,
  pokeInvest: Pick<PokeInvestLookup, "find" | "collect" | "canCollect">,
  options: {
    max: number;
    signal?: AbortSignal;
    onCard?: (slug: string, got: NonNullable<Awaited<ReturnType<typeof crawlSlabDetail>>>) => void;
  },
) {
  const totals = { cards: 0, prices: 0, census: 0, sales: 0 };
  let stoppedBy: string | null = null;
  for (const target of selectSlabTargets(db)) {
    if (options.signal?.aborted || (options.max > 0 && totals.cards >= options.max)) {
      break;
    }
    if (!pokeInvest.canCollect({ prices: true, census: true, sales: true })) {
      stoppedBy = "today's PokeInvest allowance is used up";
      break;
    }
    let got: Awaited<ReturnType<typeof crawlSlabDetail>>;
    try {
      got = await crawlSlabDetail(db, target, pokeInvest);
    } catch (error) {
      stoppedBy = errorMessage(error);
      break;
    }
    if (got && (got.prices || got.census || got.sales)) {
      totals.cards += 1;
      totals.prices += got.prices ? 1 : 0;
      totals.census += got.census ? 1 : 0;
      totals.sales += got.sales ? 1 : 0;
      options.onCard?.(target.slug, got);
    }
  }
  return { ...totals, stoppedBy };
}

type IndexRow = {
  slug: string;
  card_id: string;
  language_code: string;
  set_id: string;
  collector_number: string;
  printed_total: number | null;
  name: string;
  rarity: string | null;
  supertype: string | null;
  image_url: string | null;
  release_year: number | null;
};

const CHASE_RARITIES = [
  "Special Illustration Rare",
  "Illustration Rare",
  "Hyper Rare",
  "Mega Hyper Rare",
  "Rare Secret",
  "Rare Rainbow",
  "Rare Ultra",
  "Ultra Rare",
  "Rare Holo Star",
  "Rare Shining",
  "Rare Shiny GX",
  "Shiny Ultra Rare",
  "Amazing Rare",
  "Trainer Gallery Rare Holo",
];

/**
 * Prints due for a crawl: first the ones whose slab lookup was cut short, then
 * uncrawled prints alternating with the longest-unrefreshed ones, so every
 * daily run both grows the catalog and keeps it current. Within the first two,
 * chase cards and secret rares lead, newest sets first, with English and
 * Japanese interleaved.
 */
export function selectCrawlTargets(
  index: InstanceType<typeof Database>,
  db: SnapshotDb,
  options: { language: "en" | "ja" | "all"; ttlMs: number; max: number; nowMs?: number },
): CrawlTarget[] {
  const cutoff = new Date((options.nowMs ?? Date.now()) - options.ttlMs).toISOString();
  const crawled = new Map(
    (
      db
        .prepare("SELECT slug, status, attempted_at, psa_status FROM market_snapshots")
        .all() as Array<{
        slug: string;
        status: SnapshotStatus;
        attempted_at: string;
        psa_status: PsaCrawlStatus | null;
      }>
    ).map((row) => [row.slug, row]),
  );
  const rows = index
    .prepare(
      `WITH ranked AS (
         SELECT *,
           CASE
             WHEN rarity IN (${CHASE_RARITIES.map(() => "?").join(",")}) THEN 0
             WHEN printed_total > 0 AND CAST(collector_number AS INTEGER) > printed_total THEN 0
             WHEN rarity LIKE '%Holo%' OR rarity = 'Double Rare' THEN 1
             ELSE 2
           END AS tier
         FROM cards_index
         WHERE language_code IN ('en', 'ja') AND (? = 'all' OR language_code = ?)
       )
       SELECT * FROM (
         SELECT *, ROW_NUMBER() OVER (
           PARTITION BY language_code ORDER BY tier, release_year DESC, slug
         ) AS position FROM ranked
       ) ORDER BY position, language_code`,
    )
    .iterate(...CHASE_RARITIES, options.language, options.language) as IterableIterator<IndexRow>;

  const waiting: CrawlTarget[] = [];
  const unseen: CrawlTarget[] = [];
  const stale: Array<{ target: CrawlTarget; attemptedAt: string }> = [];
  for (const row of rows) {
    const language = row.language_code as CrawlTarget["language"];
    const slug = canonicalSnapshotSlug(language, row.card_id);
    const last = crawled.get(slug);
    // A card whose slab lookup was refused or failed is due again at once.
    const isWaiting = last?.psa_status === "blocked" || last?.psa_status === "error";
    if (
      (last && !isWaiting && last.status !== "error" && last.attempted_at >= cutoff) ||
      // Synthetic ids for pokemon-card.com records have no TCGdex counterpart.
      row.card_id.startsWith("official-") ||
      isPokemonTcgPocketPrint({ id: row.card_id, slug })
    ) {
      continue;
    }
    const target: CrawlTarget = {
      slug,
      cardId: row.card_id,
      language,
      setId: row.set_id,
      collectorNumber: row.collector_number,
      printedTotal: row.printed_total,
      name: row.name,
      rarity: row.rarity || null,
      supertype: row.supertype || null,
      imageUrl: row.image_url || null,
      releaseYear: row.release_year,
    };
    if (isWaiting) {
      waiting.push(target);
    } else if (last) {
      stale.push({ target, attemptedAt: last.attempted_at });
    } else {
      unseen.push(target);
    }
  }

  // Slab searches run out daily, so cards still owed one go first. The rest
  // alternates, or a capped daily run would refresh the same top cards forever.
  stale.sort((a, b) => a.attemptedAt.localeCompare(b.attemptedAt));
  const targets = [...waiting];
  for (let i = 0; i < Math.max(unseen.length, stale.length); i += 1) {
    targets.push(...[unseen[i], stale[i]?.target].filter((target) => target !== undefined));
  }
  return options.max > 0 ? targets.slice(0, options.max) : targets;
}

/** Works through the queue, committing each card, so a stopped run resumes where it left off. */
export async function runMarketCrawl(
  db: SnapshotDb,
  targets: CrawlTarget[],
  options: {
    concurrency: number;
    sources: CrawlSources;
    signal?: AbortSignal;
    onOutcome?: (outcome: CrawlOutcome, done: number) => void;
  },
) {
  let next = 0;
  let done = 0;
  let stoppedBy: string | null = null;

  const worker = async () => {
    while (next < targets.length && !options.signal?.aborted) {
      // Raw prices all come from TCGdex. Without it the rest of the queue would
      // only collect errors, so leave those cards for the next run.
      if (isHostCircuitOpen(TCGDEX_HOST)) {
        stoppedBy = `${TCGDEX_HOST} is refusing or failing requests`;
        return;
      }
      const target = targets[next];
      next += 1;
      const outcome = await crawlCard(db, target, options.sources);
      done += 1;
      options.onOutcome?.(outcome, done);
    }
  };

  await Promise.all(Array.from({ length: Math.max(1, options.concurrency) }, worker));
  return { done, stoppedBy: options.signal?.aborted ? "interrupted" : stoppedBy };
}
