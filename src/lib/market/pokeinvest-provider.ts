import "server-only";

import {
  isHostCircuitOpen,
  recordHostFailure,
  recordHostSuccess,
  runGovernedHostRequest,
} from "@/lib/market/host-governor";
import { isSamePrint } from "@/lib/market/market-snapshot";
import { CRAWLER_USER_AGENT, PublicPageBlockedError } from "@/lib/public-page-fetch";
import { POKEINVEST_SOURCE, POKEINVEST_URL } from "@/lib/market/pokeinvest-credit";
import { isPromoSet, listedSetName, setKey } from "@/lib/market/pokeinvest-sets";
import { marketplaceQuotes } from "@/lib/market/price-comparison";
import { compareSpecies } from "@/lib/pokemon-name-db.server";
import type {
  ActiveListing,
  GradedPrice,
  GradingService,
  MarketQuote,
  PsaPopulationSnapshot,
  SaleRecord,
  TcgCard,
} from "@/types/pokemon";

/**
 * Slab prices, population and sales from PokeInvest's public API
 * (https://www.pokeinvest.io/developers). Crawler only.
 *
 * Search answers with the PSA 10 price and PSA total of up to 25 cards, 300
 * times a day. Prices at every grade, counts at every grade and recent sales
 * cost one call each. Its hosted tools (https://www.pokeinvest.io/mcp) answer
 * the same by card name, and count towards the same 300 as searches. Without a
 * key there are also 30 short price answers and 50 plain calls a day. With
 * POKEINVEST_API_KEY searches stay free, and everything else shares 1,000 calls
 * a month: one per card and part, or one per 10 cards for a whole set. No limit
 * is ever worked around: the first refusal ends that kind of request for the run.
 * Its terms allow storing and showing the numbers when the screen credits
 * PokeInvest, and forbid passing on the raw data, so never commit the database.
 */
const HOST = "www.pokeinvest.io";
const TIMEOUT_MS = 10_000;
const MIN_INTERVAL_MS = 1_500;
/** The most one search returns. */
const SEARCH_LIMIT = 25;
/** Enough for a recent-sales list without holding PokeInvest's full record. */
const SALES_LIMIT = 20;
/** Read for the median per marketplace; only the medians are kept. */
const SALES_READ = 150;
const SALES_DAYS = 365;
const MARKET_SALES_DAYS = 90;
/** Cards of a set that must agree before its numbering is trusted without a name. */
const MIN_NUMBERING_MATCHES = 3;

export const hasPokeInvestKey = () => Boolean(process.env.POKEINVEST_API_KEY?.trim());

/** What reading a card's detail needs to know about it. */
export type PokeInvestMatch = Pick<PokeInvestSearchCard, "id" | "name" | "page_url" | "psa_10_usd" | "psa_population">;

export type PokeInvestSearchCard = {
  id: string;
  name: string;
  number: string | null;
  set: string;
  type: "card" | "sealed";
  page_url?: string | null;
  psa_10_usd?: number | null;
  psa_population?: number | null;
};

export type PokeInvestPrices = {
  pokeinvest_id?: string;
  /** Only the hosted tools say which card they answered for. */
  name?: string;
  set_name?: string;
  page_url?: string | null;
  tcgplayer_id?: string | null;
  other_printings?: Array<{ name?: string; pokeinvest_id?: string }>;
  ungraded?: {
    basis?: "median" | "last";
    median_usd?: number | null;
    low_usd?: number | null;
    sales?: number;
    newest_sale?: { date?: string | null } | null;
  } | null;
  graded?: Array<{
    grader?: string;
    grade?: string;
    basis?: "median" | "last";
    median_usd?: number | null;
    sales?: number;
    newest_sale?: { date?: string | null } | null;
  }>;
  population?: { cgc_total?: number | null; psa_total?: number | null };
  best_live_listing?: {
    grade?: string;
    total_usd?: number;
    url?: string;
    checked_at?: string | null;
  } | null;
};

/** One card of a set's answer. Its date is written differently from a single card's. */
export type PokeInvestSetCard = {
  pokeinvest_id: string;
  tcgplayer_id?: string | null;
  name: string;
  sealed?: boolean;
  ungraded?: SetPrice | null;
  graded?: Array<SetPrice & { grader?: string; grade?: string }>;
};

type SetPrice = {
  basis?: "median" | "last";
  median_usd?: number | null;
  sales?: number;
  newest_sale_date?: string | null;
};

export type PokeInvestSales = {
  pokeinvest_id?: string;
  sales?: Array<{
    date?: string;
    price_usd?: number;
    platform?: string;
    sale_type?: string;
    title?: string | null;
    url?: string | null;
    grader?: string | null;
    grade?: string | null;
    status?: string;
    outlier?: boolean | null;
  }>;
};

export type PokeInvestPopulation = {
  pokeinvest_id?: string;
  tcgplayer_id?: string | null;
  name?: string;
  population?: Record<string, number | null>;
  psa_last_updated?: string | null;
};

export type PokeInvestPsa = {
  gradedPrices: GradedPrice[];
  population: PsaPopulationSnapshot | null;
  lowestListing: ActiveListing | null;
  cgcTotal?: number;
  /** What ungraded copies sell for, across every marketplace PokeInvest reads. */
  rawQuote?: MarketQuote;
};

/** The parts of a card's slab data that are due, one call each. */
export type PokeInvestParts = { prices: boolean; census: boolean; sales: boolean };

/** What one detail lookup brought back. A part is null when it was not asked for or not allowed. */
export type PokeInvestDetail = {
  prices: PokeInvestPrices | null;
  census: PokeInvestPopulation | null;
  sales: PokeInvestSales | null;
};

/**
 * Limits for lookups made while a visitor waits. Many server instances share one
 * day's allowance, so each request asks for permission first, and a refusal is
 * reported so that every instance stops.
 */
export type LivePokeInvest = {
  timeoutMs: number;
  take: (allowance: PokeInvestAllowance) => Promise<boolean>;
  refused: (allowance: PokeInvestAllowance, retryAfterMs: number | null) => Promise<void>;
  /** The calls PokeInvest has counted for our key this month, sent with its answers. */
  counted?: (used: number) => Promise<void>;
};

/** `search` covers searches and the hosted tools, which PokeInvest counts together. */
export type PokeInvestAllowance = "search" | "answers" | "calls";

/** The day's (or month's) allowance for this kind of request is used up. */
class PokeInvestAllowanceError extends Error {
  constructor(
    message: string,
    readonly retryAfterMs: number | null,
  ) {
    super(message);
  }
}

/** Series names PokeInvest puts in front of a set we store without one ("151"). */
const SERIES_PREFIXES = ["scarletviolet", "swordshield", "sunmoon", "xy", "blackwhite"];

function isSameSet(card: TcgCard, candidate: Pick<PokeInvestSearchCard, "set" | "number">) {
  const [, region, name] = candidate.set.match(/^(?:(Japanese|Korean|Chinese)\s+)?(.*)$/i)!;
  if ((region?.toLowerCase() === "japanese") !== (card.language === "ja")) {
    return false;
  }
  if (region && card.language === "en") {
    return false;
  }
  if (setKey(name) === "promo") {
    // One set for the promos of every series, so the number has to say which: "155/XY-P" or "SWSH050".
    return (
      isPromoSet(card) &&
      (card.language === "ja"
        ? candidate.number?.split("/")[1]?.toUpperCase() === card.setId.toUpperCase()
        : /^[a-z]+\d/i.test(card.collectorNumber))
    );
  }
  const ours = setKey(listedSetName(card));
  const theirs = setKey(name);
  return (
    Boolean(ours) &&
    (ours === theirs ||
      SERIES_PREFIXES.some((prefix) => theirs === prefix + ours || ours === prefix + theirs))
  );
}

/** PokeInvest marks every print that is not the ordinary one, as in "Mew ex [Metal] #205". */
function variantFor(card: TcgCard) {
  switch (card.finish) {
    case "firstEditionHolofoil":
    case "firstEditionNormal":
      return "1st edition";
    case "reverseHolofoil":
      return "reverse holo";
    default:
      return "";
  }
}

function readCandidate(candidate: Pick<PokeInvestSearchCard, "name" | "number">) {
  const [, title, variant = ""] =
    candidate.name.replace(/\s*#\S+$/, "").match(/^(.*?)(?:\s*\[([^\]]+)\])?$/) ?? [];
  return {
    title: title ?? candidate.name,
    variant: variant.toLowerCase(),
    number: candidate.number?.split("/")[0] ?? "",
  };
}

function sameNumber(left: string, right: string) {
  // The name is not in question here, so both sides are given the same one.
  return isSamePrint({ name: "x", collectorNumber: left }, { name: "x", localId: right });
}

/** One of our own cards in a set, for checking that a source numbers the set as we do. */
export type SetPrint = { name: string; collectorNumber: string };

/**
 * Whether PokeInvest numbers a Japanese set the way our index does, shown by the
 * Pokemon in it: enough of them name the same species at the same number, and
 * none names a different one.
 */
export function isSetNumberingShared(
  card: TcgCard,
  prints: SetPrint[],
  candidates: PokeInvestSearchCard[],
) {
  let agreed = 0;
  for (const candidate of candidates) {
    if (candidate.type !== "card" || !isSameSet(card, candidate)) {
      continue;
    }
    const { title, number } = readCandidate(candidate);
    const print = prints.find((entry) => sameNumber(entry.collectorNumber, number));
    const species = print ? compareSpecies(print.name, title) : "neither";
    if (species === "different") {
      return false;
    }
    agreed += species === "same" ? 1 : 0;
  }
  return agreed >= MIN_NUMBERING_MATCHES;
}

/**
 * The one search result that is this exact print, or null when none or several
 * are. Set, language, number and variant always have to agree, and so does the
 * name. A Japanese card we have no English name for is accepted when both names
 * are about the same species, or, for a Trainer or Energy card, when the set is
 * known to be numbered alike (`isNumberingShared`).
 */
export function matchPokeInvestCard(
  card: TcgCard,
  candidates: PokeInvestSearchCard[],
  isNumberingShared = false,
): PokeInvestSearchCard | null {
  const name = card.language === "en" ? card.name : card.englishName;
  const printedName = card.localizedName ?? card.name;

  const matches = candidates.filter((candidate) => {
    const { title, variant, number } = readCandidate(candidate);
    if (
      candidate.type !== "card" ||
      variant !== variantFor(card) ||
      !sameNumber(card.collectorNumber, number) ||
      !isSameSet(card, candidate)
    ) {
      return false;
    }
    if (name) {
      // Only one side writes these: "Mewtwo δ" here, "Typhlosion Prime" there.
      return isSamePrint(
        { name: name.replace(/\s*δ/g, ""), collectorNumber: card.collectorNumber },
        { name: title.replace(/\s+Prime$/, ""), localId: number },
      );
    }
    const species = card.language === "ja" ? compareSpecies(printedName, title) : "different";
    return species === "same" || (species === "neither" && isNumberingShared);
  });
  return matches.length === 1 ? matches[0] : null;
}

function positive(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function pageUrl(match: PokeInvestMatch) {
  return match.page_url?.startsWith(`${POKEINVEST_URL}/`) ? match.page_url : POKEINVEST_URL;
}

const GRADERS: GradingService[] = ["PSA", "BGS", "CGC", "SGC", "TAG"];

/** Our label for a grade: "PSA 9", "CGC 10 Pristine", "BGS 10 Black", or null for other graders. */
function gradeLabel(grader?: string | null, grade?: string | null) {
  const service = GRADERS.find((entry) => entry === grader);
  const number = grade?.match(/\d+(?:\.\d+)?/)?.[0];
  if (!service || !grade || !number) {
    return null;
  }
  const tier = /pristine/i.test(grade) ? " Pristine" : /black/i.test(grade) ? " Black" : "";
  return { service, grade: `${service} ${number}${tier}` };
}

function readListing(prices: PokeInvestPrices | null, title: string): ActiveListing | null {
  const listing = prices?.best_live_listing;
  if (!listing?.url?.startsWith("https://") || !positive(listing.total_usd) || !listing.checked_at) {
    return null;
  }
  return {
    title,
    priceUsd: listing.total_usd!,
    grade: listing.grade ?? "Ungraded",
    source: /(^|\.)ebay\./.test(new URL(listing.url).hostname) ? "eBay" : "Marketplace",
    listingUrl: listing.url,
    fetchedAt: listing.checked_at,
  };
}

export function readPokeInvestSales(
  match: PokeInvestMatch,
  answer: PokeInvestSales | null,
): SaleRecord[] {
  return countedSales(answer).slice(0, SALES_LIMIT).map(({ sale, slab }): SaleRecord => {
    const saleType = (["auction", "best_offer", "marketplace"] as const).find(
      (type) => type === sale.sale_type,
    );
    return {
      date: sale.date!,
      title: sale.title?.trim() || match.name,
      condition: slab?.grade ?? "Ungraded",
      price: sale.price_usd!,
      source: sale.platform?.trim() || "Marketplace",
      service: slab?.service ?? "RAW",
      evidenceType: "sold_comp",
      sourceUrl: pageUrl(match),
      ...(sale.url?.startsWith("https://") ? { listingUrl: sale.url } : {}),
      ...(saleType ? { saleType } : {}),
      ...(sale.outlier ? { warning: "Far from other sales at this grade" } : {}),
    };
  });
}

/** Sales that can be shown. A slab from a grader the app does not know must not pass for a raw sale. */
function countedSales(answer: PokeInvestSales | null) {
  return (answer?.sales ?? []).flatMap((sale) => {
    const slab = gradeLabel(sale.grader, sale.grade);
    return !sale.date || !positive(sale.price_usd) || sale.status === "held" || (sale.grader && !slab)
      ? []
      : [{ sale, slab }];
  });
}

/** What each marketplace's own recent sales come to, grade by grade. */
export function readMarketplaceQuotes(answer: PokeInvestSales | null, nowMs: number): MarketQuote[] {
  const since = new Date(nowMs - MARKET_SALES_DAYS * 86_400_000).toISOString().slice(0, 10);
  return marketplaceQuotes(
    countedSales(answer)
      .filter(({ sale }) => sale.date! >= since && !sale.outlier && sale.platform?.trim())
      .map(({ sale, slab }) => ({
        source: sale.platform!.trim(),
        condition: slab?.grade ?? "Ungraded",
        price: sale.price_usd!,
        date: sale.date!,
      })),
  );
}

export function readPokeInvestPsa(
  match: PokeInvestMatch,
  prices: PokeInvestPrices | null,
  census: PokeInvestPopulation | null,
): PokeInvestPsa {
  const sourceUrl = pageUrl(match);
  const row = { source: POKEINVEST_SOURCE, sourceUrl, evidenceType: "guide_snapshot" } as const;

  const gradedPrices: GradedPrice[] = (prices?.graded ?? []).flatMap((entry) => {
    const value = positive(entry.median_usd);
    const slab = gradeLabel(entry.grader, entry.grade);
    return slab && value
      ? [
          {
            ...row,
            ...slab,
            value,
            populationCount: 0,
            saleCount: entry.sales,
            lastSoldAt: entry.newest_sale?.date ?? null,
            // "last" is a single recent sale, used when too few sold for a median.
            confidence: entry.basis === "median" ? "medium" : "low",
            ...(entry.basis === "last" ? { warning: "Latest sale only, too few for a median." } : {}),
          },
        ]
      : [];
  });
  if (!gradedPrices.length && positive(match.psa_10_usd)) {
    gradedPrices.push({
      ...row,
      service: "PSA",
      grade: "PSA 10",
      value: match.psa_10_usd!,
      populationCount: 0,
      confidence: "medium",
    });
  }

  const counts = census?.population ?? {};
  const grades = Array.from({ length: 10 }, (_, index) => 10 - index).flatMap((grade) => {
    const count = counts[`psa_${grade}`];
    return typeof count === "number"
      ? [{ grade: `PSA ${grade}`, count, service: "PSA" as const, evidenceType: "population" as const, sourceUrl }]
      : [];
  });
  // The price answer carries the PSA total too, which a search match may be missing.
  const total =
    positive(counts.total) ||
    positive(prices?.population?.psa_total) ||
    positive(match.psa_population);
  const raw = prices?.ungraded;
  const lastRead = census?.psa_last_updated ?? null;

  return {
    gradedPrices,
    lowestListing: readListing(prices, match.name),
    cgcTotal: positive(prices?.population?.cgc_total) || undefined,
    rawQuote: positive(raw?.median_usd)
      ? {
          source: POKEINVEST_SOURCE,
          grade: "Ungraded",
          priceUsd: raw!.median_usd!,
          basis: "sales",
          saleCount: raw!.sales,
          asOf: raw!.newest_sale?.date ?? new Date().toISOString().slice(0, 10),
          url: sourceUrl,
        }
      : undefined,
    population: total
      ? {
          status: "verified",
          totalCertified: total,
          grades,
          source: POKEINVEST_SOURCE,
          sourceUrl,
          fetchedAt: lastRead ?? new Date().toISOString(),
          service: "PSA",
          evidenceType: "population",
          populationKind: "certified",
          note: lastRead
            ? `PSA population report as read by PokeInvest on ${lastRead}.`
            : "PSA population total as reported by PokeInvest.",
        }
      : null,
  };
}

/** A call to one of the hosted tools, or a path of the plain API. */
type PokeInvestCall = string | { tool: string; arguments: Record<string, string | number> };

type ToolAnswer = {
  error?: { message?: string };
  result?: { isError?: boolean; structuredContent?: Record<string, unknown> };
};

/** The tool's own answer, or null when it knows no such card. */
function readToolAnswer({ error, result }: ToolAnswer) {
  const problem = error?.message ?? (result?.isError ? String(result.structuredContent?.error ?? "") : null);
  if (problem !== null && /\b(limit|quota|allowance|too many)\b/i.test(problem)) {
    throw new PokeInvestAllowanceError(problem, null);
  }
  if (error) {
    throw new Error(`PokeInvest could not answer: ${problem}`);
  }
  return result?.isError ? null : (result?.structuredContent ?? null);
}

async function request<T>(
  call: PokeInvestCall,
  minIntervalMs: number,
  live?: LivePokeInvest,
): Promise<T | null> {
  const key = process.env.POKEINVEST_API_KEY?.trim();
  return runGovernedHostRequest(
    HOST,
    live
      ? { minIntervalMs: 0, bypassQueue: true }
      : { minIntervalMs: Math.max(minIntervalMs, MIN_INTERVAL_MS) },
    async () => {
      const isTool = typeof call !== "string";
      const response = await fetch(`${POKEINVEST_URL}/${isTool ? "mcp" : `api/${call}`}`, {
        headers: {
          "User-Agent": CRAWLER_USER_AGENT,
          ...(key ? { "X-API-Key": key } : {}),
          ...(isTool
            ? { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }
            : {}),
        },
        ...(isTool
          ? {
              method: "POST",
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params: { name: call.tool, arguments: call.arguments },
              }),
            }
          : {}),
        signal: AbortSignal.timeout(live?.timeoutMs ?? TIMEOUT_MS),
      }).catch((error) => {
        recordHostFailure(HOST, { threshold: 5, cooldownMs: 5 * 60_000 });
        throw error;
      });
      const counted = Number(response.headers.get("x-calls-used"));
      if (key && counted > 0) {
        await live?.counted?.(counted);
      }
      if (response.status === 404) {
        return null;
      }
      if (response.status === 429) {
        const seconds = Number(response.headers.get("retry-after") ?? "");
        throw new PokeInvestAllowanceError(
          "PokeInvest call allowance is used up",
          seconds > 0 ? seconds * 1_000 : null,
        );
      }
      if (!response.ok) {
        const refused = [401, 403].includes(response.status);
        recordHostFailure(HOST, { threshold: 5, cooldownMs: 60 * 60_000, openImmediately: refused });
        const message = `PokeInvest returned HTTP ${response.status}`;
        throw refused ? new PublicPageBlockedError(response.status, message) : new Error(message);
      }
      const body = await response.json();
      recordHostSuccess(HOST);
      return (isTool ? readToolAnswer(body as ToolAnswer) : body) as T | null;
    },
  );
}

/**
 * Which of the cards in an opened answer is this print. Set, number, variant and
 * name have to agree, as in a search. TCGplayer's own product number proves the
 * card on its own, which covers sets the two sites name differently.
 */
export function matchOpenedCard(
  card: TcgCard,
  opened: PokeInvestPrices,
  tcgplayerId?: number | null,
): PokeInvestSearchCard | null {
  const printings = [
    { name: opened.name, pokeinvest_id: opened.pokeinvest_id, page_url: opened.page_url },
    ...(opened.other_printings ?? []),
  ];
  const listed = printings.flatMap((printing): PokeInvestSearchCard[] =>
    printing.name && printing.pokeinvest_id
      ? [
          {
            id: printing.pokeinvest_id,
            name: printing.name,
            number: printing.name.match(/#(\S+)$/)?.[1] ?? null,
            set: (opened.set_name ?? "").replace(/^Pok[eé]mon\s+/i, ""),
            type: "card",
            page_url: "page_url" in printing ? (printing.page_url as string | null) : null,
          },
        ]
      : [],
  );
  const matched = matchPokeInvestCard(card, listed);
  if (matched || !tcgplayerId || opened.tcgplayer_id !== String(tcgplayerId)) {
    return matched;
  }
  const sameVariant = listed.filter((entry) => readCandidate(entry).variant === variantFor(card));
  return sameVariant.length === 1 ? sameVariant[0] : null;
}

/** The print's own row in its set's answer, found by TCGplayer's product number. */
export function pickSetCard(
  card: TcgCard,
  rows: PokeInvestSetCard[],
  tcgplayerId: number,
): PokeInvestSetCard | null {
  const own = rows.filter(
    (row) =>
      !row.sealed &&
      row.tcgplayer_id === String(tcgplayerId) &&
      readCandidate({ name: row.name, number: null }).variant === variantFor(card),
  );
  return own.length === 1 ? own[0] : null;
}

/** A set's answer for one card, in the shape a single card's answer has. */
export function pricesFromSetCard(row: PokeInvestSetCard): PokeInvestPrices {
  const dated = <T extends SetPrice>({ newest_sale_date: date, ...price }: T) => ({
    ...price,
    newest_sale: { date: date ?? null },
  });
  return {
    pokeinvest_id: row.pokeinvest_id,
    name: row.name,
    tcgplayer_id: row.tcgplayer_id,
    ungraded: row.ungraded ? dated(row.ungraded) : null,
    graded: (row.graded ?? []).map(dated),
  };
}

const SALES = { days: SALES_DAYS, limit: SALES_READ };

export function setSearchQuery(card: TcgCard) {
  const series = card.language === "ja" && isPromoSet(card) ? ` ${card.setId}` : "";
  return `${card.language === "ja" ? "Japanese " : ""}${listedSetName(card)}${series}`;
}

/** The search that names one print, or null when too little is known about it. */
export function exactSearchQuery(card: TcgCard): string | null {
  const name = card.language === "en" ? card.name : card.englishName;
  const number = card.collectorNumber.replace(/^0+(?=\d)/, "");
  return card.setEnglishName
    ? [name, setSearchQuery(card), number].filter(Boolean).join(" ")
    : null;
}

/** One lookup per crawl run, so sets are searched once and a spent allowance is asked about once. */
export function createPokeInvestLookup(
  minIntervalMs: number,
  /** Every card we index in this card's set, needed only to check a set's numbering. */
  printsInSet: (card: TcgCard) => SetPrint[] = () => [],
  live?: LivePokeInvest,
) {
  const hasKey = hasPokeInvestKey();
  const spent: Record<PokeInvestAllowance, boolean> = {
    search: false,
    answers: false,
    calls: false,
  };
  const sets = new Map<string, Promise<PokeInvestSearchCard[]>>();

  const ask = async <T>(allowance: PokeInvestAllowance, call: PokeInvestCall) => {
    if (spent[allowance]) {
      return null;
    }
    if (live && !(await live.take(allowance))) {
      spent[allowance] = true;
      return null;
    }
    try {
      return await request<T>(call, minIntervalMs, live);
    } catch (error) {
      if (!(error instanceof PokeInvestAllowanceError)) {
        throw error;
      }
      spent[allowance] = true;
      await live?.refused(allowance, error.retryAfterMs);
      return null;
    }
  };

  const TOOLS = { prices: "get_card_prices", population: "get_population", sales: "get_sales" };

  const detail = async <T extends { pokeinvest_id?: string }>(
    kind: keyof typeof TOOLS,
    id: string,
    options: Record<string, number> = {},
  ) => {
    const query = new URLSearchParams(Object.entries(options).map(([key, value]) => [key, String(value)]));
    let answer = await ask<T>("calls", `${kind}/${encodeURIComponent(id)}${query.size ? `?${query}` : ""}`);
    if (!answer && spent.calls && !hasKey) {
      answer = await ask<T>("search", { tool: TOOLS[kind], arguments: { card: id, ...options } });
    }
    return answer?.pokeinvest_id === id ? answer : null;
  };

  const prices = async (id: string): Promise<PokeInvestPrices | null> => {
    if (!hasKey) {
      const answer = await ask<PokeInvestPrices & { card?: { id?: string } }>(
        "answers",
        `price?${new URLSearchParams({ q: id })}`,
      );
      if (answer?.card?.id === id) {
        return answer;
      }
    }
    return detail<PokeInvestPrices>("prices", id);
  };

  const search = async (query: string) => {
    if (isHostCircuitOpen(HOST)) {
      throw new Error("PokeInvest is refusing or failing requests");
    }
    const found = await ask<{ cards?: PokeInvestSearchCard[] }>(
      "search",
      `search?${new URLSearchParams({ q: query, limit: String(SEARCH_LIMIT) })}`,
    );
    // Not an answer, so the card must not be recorded as unlisted.
    if (spent.search) {
      throw new Error("Today's PokeInvest searches are used up");
    }
    return found?.cards ?? [];
  };

  /** The set's best-known cards: one request that usually answers for many of ours. */
  const searchSet = (setQuery: string) => {
    let found = sets.get(setQuery);
    if (!found) {
      found = search(setQuery);
      sets.set(setQuery, found);
      found.catch(() => sets.delete(setQuery));
    }
    return found;
  };

  return {
    /** The answer to one search, for matching several cards against it. */
    searchCards: search,

    /**
     * Every grade of whatever card a name fits best, in one call. Null when there is
     * no allowance left. What came back still has to be checked with `pickOpened`.
     */
    async open(name: string): Promise<PokeInvestPrices | null> {
      if (isHostCircuitOpen(HOST)) {
        throw new Error("PokeInvest is refusing or failing requests");
      }
      return ask<PokeInvestPrices>("search", { tool: TOOLS.prices, arguments: { card: name } });
    },

    /** The same by TCGplayer's product number, which only a key can ask for. */
    openProduct(tcgplayerId: number): Promise<PokeInvestPrices | null> {
      return ask<PokeInvestPrices>("calls", `prices/${tcgplayerId}`);
    },

    /** PSA's count at every grade, asked for the same way. */
    openCounts(tcgplayerId: number): Promise<PokeInvestPopulation | null> {
      return ask<PokeInvestPopulation>("calls", `population/${tcgplayerId}`);
    },

    /** Every PokeInvest set we could buy whole, with how many cards it lists. Not counted. */
    async listSets() {
      return (await request<Record<string, { count: number }>>("card-sets", minIntervalMs, live)) ?? {};
    },

    /** Every grade of every card in a set, for one call per 10 cards, claimed beforehand. */
    async openSet(set: string): Promise<PokeInvestSetCard[]> {
      const path = `set-prices/${encodeURIComponent(set)}`;
      return (await request<{ cards?: PokeInvestSetCard[] }>(path, minIntervalMs, live))?.cards ?? [];
    },

    /** The opened answer if it is this exact print, or the print's own answer when it is listed beside it. */
    async pickOpened(card: TcgCard, opened: PokeInvestPrices, tcgplayerId?: number | null) {
      const found = matchOpenedCard(card, opened, tcgplayerId);
      if (!found || found.id === opened.pokeinvest_id) {
        return found && { match: found, prices: opened };
      }
      const answer = await detail<PokeInvestPrices>("prices", found.id);
      return answer && { match: { ...found, page_url: answer.page_url }, prices: answer };
    },

    async find(card: TcgCard): Promise<PokeInvestSearchCard | null> {
      const query = exactSearchQuery(card);
      if (!query) {
        return null;
      }
      const name = card.language === "en" ? card.name : card.englishName;
      // Searching the whole set first pays off when a crawl goes on to its other
      // cards. For one card with a name, the exact search alone is faster.
      const known = live && name ? [] : await searchSet(setSearchQuery(card));
      const inSet = matchPokeInvestCard(card, known);
      if (inSet) {
        return inSet;
      }

      const results = await search(query);
      return matchPokeInvestCard(
        card,
        results,
        !name && isSetNumberingShared(card, printsInSet(card), known),
      );
    },

    /** Asks only for the parts that are due, and only while there is an allowance for them. */
    async collect(match: Pick<PokeInvestMatch, "id">, due: PokeInvestParts): Promise<PokeInvestDetail> {
      if (live) {
        // A visitor is waiting, and one slow part must not cost the others.
        const [census, sales, answer] = await Promise.all([
          due.census ? detail<PokeInvestPopulation>("population", match.id).catch(() => null) : null,
          due.sales ? detail<PokeInvestSales>("sales", match.id, SALES).catch(() => null) : null,
          due.prices ? prices(match.id).catch(() => null) : null,
        ]);
        return { census, sales, prices: answer };
      }
      return {
        census: due.census ? await detail<PokeInvestPopulation>("population", match.id) : null,
        sales: due.sales ? await detail<PokeInvestSales>("sales", match.id, SALES) : null,
        prices: due.prices ? await prices(match.id) : null,
      };
    },

    /** Whether the remaining allowance can answer for any of these parts. */
    canCollect(due: PokeInvestParts) {
      return !spent.calls || (!hasKey && (!spent.search || (due.prices && !spent.answers)));
    },
  };
}

export type PokeInvestLookup = ReturnType<typeof createPokeInvestLookup>;
