import { isEstimatedGradePrice } from "@/lib/market/grade-row-merge";
import { cgcPopulationSearchHref, psaPopulationSearchHref } from "@/lib/market/population-search";
import { RAW_GRADE } from "@/lib/market/price-comparison";
import { usesEnglishParallelPsaPopulation } from "@/lib/psa-population-attribution";
import type {
  ActiveListing,
  GradedPrice,
  GradingService,
  MarketQuote,
  PsaPopulationSnapshot,
  SaleRecord,
} from "@/types/pokemon";

export type SlabTile = {
  /** The app's full grade label, such as "CGC 10 Pristine". */
  grade: string;
  /** The grade alone, for a tile already under its grader's name. */
  label: string;
  /** Copies at this grade, or null when nobody has published a count. */
  count: number | null;
  /** A real price. */
  priceUsd: number | null;
  /** Worked out from the raw price, and only set while no real one is known. */
  estimateUsd: number | null;
};

export type SlabTileGroup = {
  service: GradingService;
  /** Copies graded by this company, or null when unknown. */
  total: number | null;
  /** The total is newer than the counts, so they add up to less. */
  countsAreOlder: boolean;
  tiles: SlabTile[];
};

/** The two with long lists first, so the short ones can share a line after them. */
const GRADERS: GradingService[] = ["PSA", "CGC", "BGS", "SGC", "TAG"];
/** "PSA 9.5", "BGS 10 Black". Combined rows such as "PSA+CGC 10" belong to no one grader. */
const SLAB_GRADE = /^(PSA|BGS|CGC|SGC|TAG) (\d+(?:\.\d+)?)(?: (.+))?$/;

/**
 * Whether these are copies of this very print that a company graded, not copies
 * people hold here or the English release's count standing in for a Japanese card.
 */
export function isPrintCensus(census: PsaPopulationSnapshot) {
  return census.populationKind !== "collection" && !usesEnglishParallelPsaPopulation(census);
}

/** Whether a grade label belongs to exactly one grading company. */
export function isSlabGrade(grade: string) {
  return SLAB_GRADE.test(grade);
}

/** Whether the tiles already say all this census knows, so it needs no list of its own. */
export function tilesShowCensus(census: PsaPopulationSnapshot) {
  return (
    isPrintCensus(census) &&
    (census.grades.length > 0 || typeof census.totalCertified === "number") &&
    census.grades.every(({ grade }) => isSlabGrade(grade))
  );
}

type SlabSource = {
  gradedPrices: GradedPrice[];
  /** Per-marketplace prices, most sales first. They fill grades the price guide lacks. */
  marketQuotes?: MarketQuote[];
  psaPopulation: PsaPopulationSnapshot;
  recentSales?: SaleRecord[];
};

/** Every grade with a count, a price, an estimate or a recorded sale, grouped by grader, best grade first. */
export function buildSlabTileGroups(card: SlabSource): SlabTileGroup[] {
  const tiles = new Map<string, SlabTile & { service: string; rank: number }>();
  const tileFor = (grade: string) => {
    const [, service, number, tier] = grade.match(SLAB_GRADE) ?? [];
    if (!service) {
      return null;
    }
    let tile = tiles.get(grade);
    if (!tile) {
      tile = {
        service,
        grade,
        label: tier ? `${number} ${tier}` : number,
        count: null,
        priceUsd: null,
        estimateUsd: null,
        // A Pristine or Black Label 10 stands above a plain 10.
        rank: Number(number) + (tier ? 0.1 : 0),
      };
      tiles.set(grade, tile);
    }
    return tile;
  };

  const census = isPrintCensus(card.psaPopulation) ? card.psaPopulation : null;
  for (const { grade, count } of census?.grades ?? []) {
    const tile = tileFor(grade);
    if (tile) {
      tile.count = count;
    }
  }
  for (const price of card.gradedPrices) {
    const tile = price.value > 0 ? tileFor(price.grade) : null;
    if (tile) {
      tile[isEstimatedGradePrice(price) ? "estimateUsd" : "priceUsd"] = price.value;
    }
  }
  for (const quote of card.marketQuotes ?? []) {
    const tile = quote.priceUsd > 0 ? tileFor(quote.grade) : null;
    if (tile && tile.priceUsd === null) {
      tile.priceUsd = quote.priceUsd;
    }
  }
  for (const sale of card.recentSales ?? []) {
    tileFor(sale.condition);
  }

  return GRADERS.flatMap((service) => {
    const own = [...tiles.values()]
      .filter((tile) => tile.service === service)
      .sort((left, right) => right.rank - left.rank);
    const counted = own.reduce((sum, tile) => sum + (tile.count ?? 0), 0);
    const published =
      service === "CGC"
        ? census?.cgcTotal
        : service === "PSA" && !census?.grades.length
          ? census?.totalCertified
          : service === "PSA"
            ? census?.latestPsaTotal
            : null;
    // A PSA-only census counts half grades in its total that it does not list.
    const listed =
      service === "PSA" && census?.grades.every(({ grade }) => grade.startsWith("PSA "))
        ? census.totalCertified
        : null;
    const total = Math.max(counted, published ?? 0, listed ?? 0) || null;
    return own.length || total
      ? [
          {
            service,
            total,
            countsAreOlder: counted > 0 && (published ?? 0) > counted,
            tiles: own.map(({ grade, label, count, priceUsd, estimateUsd }) => ({
              grade,
              label,
              count,
              priceUsd,
              estimateUsd: priceUsd === null ? estimateUsd : null,
            })),
          },
        ]
      : [];
  });
}

/** More tiles than this and the list opens on each grader's top grades. */
const LONG_LIST = 24;
const TOP_GRADES = 4;

/**
 * The tiles to open with. A long list keeps PSA's whole grades, which are the ones
 * with a published count, and the best few of every other grader. The chosen grade
 * always stays, and one tile is never hidden alone: the button would save nothing.
 */
export function topGrades(groups: SlabTileGroup[], chosen: string): SlabTileGroup[] {
  if (countGrades(groups) <= LONG_LIST) {
    return groups;
  }
  return groups.map((group) => {
    const tiles = group.tiles.filter(
      (tile, index) =>
        tile.grade === chosen ||
        (group.service === "PSA" ? !tile.label.includes(".") : index < TOP_GRADES),
    );
    return group.tiles.length - tiles.length > 1 ? { ...group, tiles } : group;
  });
}

export function countGrades(groups: SlabTileGroup[]) {
  return groups.reduce((sum, { tiles }) => sum + tiles.length, 0);
}

/**
 * The grade a card opens on: the best priced one of the visitor's preferred
 * grader, otherwise the raw card, otherwise whatever has a price at all.
 */
export function openingGrade(groups: SlabTileGroup[], hasRawPrice: boolean, preferred: string) {
  const bestOf = (tiles: SlabTile[]) => tiles.find((tile) => tile.priceUsd || tile.estimateUsd)?.grade;
  const own = bestOf(groups.find((group) => group.service === preferred)?.tiles ?? []);
  return own ?? (hasRawPrice ? RAW_GRADE : bestOf(groups.flatMap((group) => group.tiles))) ?? RAW_GRADE;
}

/** What a grade is called on screen. */
export function gradeName(grade: string) {
  return grade === RAW_GRADE ? "Raw" : grade;
}

/** The cheapest copy on sale now at this grade, or at any grade when none is chosen. */
export function findLowestListing(listings: ActiveListing[] | undefined, grade: string | null) {
  return (listings ?? [])
    .filter((listing) => listing.priceUsd > 0 && listing.listingUrl && (!grade || listing.grade === grade))
    .reduce<ActiveListing | null>(
      (lowest, listing) => (!lowest || listing.priceUsd < lowest.priceUsd ? listing : lowest),
      null,
    );
}

const SALE_TYPES = { auction: "Auction", best_offer: "Best offer", marketplace: "Sold" } as const;

export function saleTypeLabel(sale: Pick<SaleRecord, "saleType">) {
  return SALE_TYPES[sale.saleType ?? "marketplace"];
}

export function ebaySearchHref(query: string) {
  return `https://www.ebay.com/sch/i.html?${new URLSearchParams({ _nkw: query })}`;
}

function onSite(site: string, query: string) {
  return `https://www.google.com/search?${new URLSearchParams({ q: `site:${site} ${query}` })}`;
}

/**
 * Price sites that do not let other apps copy their numbers, so the visitor
 * opens them. The first three have no search address of their own to link to.
 */
export function otherPriceSites(query: string) {
  return [
    { name: "Alt", href: onSite("alt.xyz", query) },
    { name: "Collectr", href: onSite("getcollectr.com", query) },
    { name: "Shiny", href: onSite("shiny.com", query) },
    { name: "PSA population", href: psaPopulationSearchHref(query) },
    { name: "CGC population", href: cgcPopulationSearchHref(query) },
    {
      name: "PriceCharting",
      href: `https://www.pricecharting.com/search-products?${new URLSearchParams({ q: query, type: "prices" })}`,
    },
    { name: "eBay sold", href: `${ebaySearchHref(query)}&LH_Sold=1&LH_Complete=1` },
  ];
}
