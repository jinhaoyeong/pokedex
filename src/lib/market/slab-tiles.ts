import { isEstimatedGradePrice } from "@/lib/market/grade-row-merge";
import { usesEnglishParallelPsaPopulation } from "@/lib/psa-population-attribution";
import type {
  ActiveListing,
  GradedPrice,
  GradingService,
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
  /** Real price only. Estimates stay in the grade table, where they are labelled. */
  priceUsd: number | null;
};

export type SlabTileGroup = {
  service: GradingService;
  /** Copies graded by this company, or null when unknown. */
  total: number | null;
  /** The total is newer than the counts, so they add up to less. */
  countsAreOlder: boolean;
  tiles: SlabTile[];
};

const GRADERS: GradingService[] = ["PSA", "BGS", "CGC", "SGC", "TAG"];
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

type SlabSource = {
  gradedPrices: GradedPrice[];
  psaPopulation: PsaPopulationSnapshot;
  recentSales?: SaleRecord[];
};

/** Every grade with a count, a real price or a recorded sale, grouped by grader, best grade first. */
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
    const tile = price.value > 0 && !isEstimatedGradePrice(price) ? tileFor(price.grade) : null;
    if (tile) {
      tile.priceUsd = price.value;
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
    const total = Math.max(counted, published ?? 0) || null;
    return own.length || total
      ? [
          {
            service,
            total,
            countsAreOlder: counted > 0 && (total ?? 0) > counted,
            tiles: own.map(({ grade, label, count, priceUsd }) => ({ grade, label, count, priceUsd })),
          },
        ]
      : [];
  });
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
