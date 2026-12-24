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
import type { GradedPrice, PsaPopulationSnapshot, TcgCard } from "@/types/pokemon";

/**
 * PSA prices and population from PokeInvest's public API
 * (https://www.pokeinvest.io/developers). Crawler only.
 *
 * Search needs no key and answers with the PSA 10 price and PSA total. The
 * price at every grade and the count at every grade cost one call each, from
 * 50 a day without a key or the monthly allowance of POKEINVEST_API_KEY.
 * Its terms allow showing the numbers when the screen credits PokeInvest.
 */
const HOST = "www.pokeinvest.io";
const TIMEOUT_MS = 10_000;
const MIN_INTERVAL_MS = 1_000;
const SEARCH_LIMIT = 10;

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
  graded?: Array<{
    grader?: string;
    grade?: string;
    basis?: "median" | "last";
    median_usd?: number | null;
    sales?: number;
    newest_sale?: { date?: string | null } | null;
  }>;
};

export type PokeInvestPopulation = {
  pokeinvest_id?: string;
  population?: Record<string, number | null>;
  psa_last_updated?: string | null;
};

export type PokeInvestPsa = {
  gradedPrices: GradedPrice[];
  population: PsaPopulationSnapshot | null;
};

/** The call allowance is used up. Search keeps working without it. */
class PokeInvestAllowanceError extends Error {}

function normalizeSet(value: string) {
  return value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/&/g, "and")
    .replace(/^pokemon\s+/, "")
    .replace(/[^a-z0-9]+/g, "");
}

/** Series names PokeInvest puts in front of a set we store without one ("151"). */
const SERIES_PREFIXES = ["scarletandviolet", "swordandshield", "sunandmoon", "xy", "blackandwhite"];

function isSameSet(card: TcgCard, candidateSet: string) {
  const [, region, name] = candidateSet.match(/^(?:(Japanese|Korean|Chinese)\s+)?(.*)$/i)!;
  if ((region?.toLowerCase() === "japanese") !== (card.language === "ja")) {
    return false;
  }
  if (region && card.language === "en") {
    return false;
  }
  const ours = normalizeSet(card.setEnglishName ?? "");
  const theirs = normalizeSet(name);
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

/** The one search result that is this exact print, or null when none or several are. */
export function matchPokeInvestCard(
  card: TcgCard,
  candidates: PokeInvestSearchCard[],
): PokeInvestSearchCard | null {
  const name = card.language === "en" ? card.name : card.englishName;
  if (!name) {
    return null;
  }

  const matches = candidates.filter((candidate) => {
    const [, title, variant = ""] =
      candidate.name.replace(/\s*#\S+$/, "").match(/^(.*?)(?:\s*\[([^\]]+)\])?$/) ?? [];
    return (
      candidate.type === "card" &&
      variant.toLowerCase() === variantFor(card) &&
      isSamePrint(
        { name, collectorNumber: card.collectorNumber },
        { name: title, localId: candidate.number?.split("/")[0] },
      ) &&
      isSameSet(card, candidate.set)
    );
  });
  return matches.length === 1 ? matches[0] : null;
}

function positive(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function pageUrl(match: PokeInvestSearchCard) {
  return match.page_url?.startsWith(`${POKEINVEST_URL}/`) ? match.page_url : POKEINVEST_URL;
}

export function readPokeInvestPsa(
  match: PokeInvestSearchCard,
  prices: PokeInvestPrices | null,
  census: PokeInvestPopulation | null,
): PokeInvestPsa {
  const sourceUrl = pageUrl(match);
  const row = { source: POKEINVEST_SOURCE, sourceUrl, service: "PSA", evidenceType: "guide_snapshot" } as const;

  const gradedPrices: GradedPrice[] = (prices?.graded ?? []).flatMap((entry) => {
    const value = positive(entry.median_usd);
    return entry.grader === "PSA" && entry.grade && value
      ? [
          {
            ...row,
            grade: `PSA ${entry.grade}`,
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
  const total = positive(counts.total) || positive(match.psa_population);
  const lastRead = census?.psa_last_updated ?? null;

  return {
    gradedPrices,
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

async function request<T>(pathname: string, minIntervalMs: number): Promise<T | null> {
  const key = process.env.POKEINVEST_API_KEY?.trim();
  return runGovernedHostRequest(
    HOST,
    { minIntervalMs: Math.max(minIntervalMs, MIN_INTERVAL_MS) },
    async () => {
      const response = await fetch(`${POKEINVEST_URL}/api/${pathname}`, {
        headers: { "User-Agent": CRAWLER_USER_AGENT, ...(key ? { "X-API-Key": key } : {}) },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      }).catch((error) => {
        recordHostFailure(HOST, { threshold: 5, cooldownMs: 5 * 60_000 });
        throw error;
      });
      if (response.status === 404) {
        return null;
      }
      if (response.status === 429 && !pathname.startsWith("search")) {
        throw new PokeInvestAllowanceError("PokeInvest call allowance is used up");
      }
      if (!response.ok) {
        const refused = [401, 403, 429].includes(response.status);
        recordHostFailure(HOST, { threshold: 5, cooldownMs: 60 * 60_000, openImmediately: refused });
        const message = `PokeInvest returned HTTP ${response.status}`;
        throw refused ? new PublicPageBlockedError(response.status, message) : new Error(message);
      }
      const body = (await response.json()) as T;
      recordHostSuccess(HOST);
      return body;
    },
  );
}

/** One lookup per crawl run, so a spent allowance is asked about only once. */
export function createPokeInvestLookup(minIntervalMs: number) {
  let allowanceSpent = false;

  const detail = async <T extends { pokeinvest_id?: string }>(kind: string, id: string) => {
    if (allowanceSpent) {
      return null;
    }
    try {
      const answer = await request<T>(`${kind}/${encodeURIComponent(id)}`, minIntervalMs);
      return answer?.pokeinvest_id === id ? answer : null;
    } catch (error) {
      if (!(error instanceof PokeInvestAllowanceError)) {
        throw error;
      }
      allowanceSpent = true;
      return null;
    }
  };

  return async (card: TcgCard): Promise<PokeInvestPsa | null> => {
    const name = card.language === "en" ? card.name : card.englishName;
    if (!name || !card.setEnglishName) {
      return null;
    }
    if (isHostCircuitOpen(HOST)) {
      throw new Error("PokeInvest is refusing or failing requests");
    }

    const query = [
      name,
      card.collectorNumber.replace(/^0+(?=\d)/, ""),
      card.language === "ja" ? "Japanese" : "",
      card.setEnglishName,
    ]
      .filter(Boolean)
      .join(" ");
    const found = await request<{ cards?: PokeInvestSearchCard[] }>(
      `search?${new URLSearchParams({ q: query, limit: String(SEARCH_LIMIT) })}`,
      minIntervalMs,
    );
    const match = matchPokeInvestCard(card, found?.cards ?? []);
    if (!match) {
      return null;
    }

    const prices = await detail<PokeInvestPrices>("prices", match.id);
    const census = await detail<PokeInvestPopulation>("population", match.id);
    const psa = readPokeInvestPsa(match, prices, census);
    return psa.gradedPrices.length || psa.population ? psa : null;
  };
}
