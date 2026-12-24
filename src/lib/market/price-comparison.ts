import { isEstimatedGradePrice } from "@/lib/market/grade-row-merge";
import { isPokeInvestSource } from "@/lib/market/pokeinvest-credit";
import type { GradedPrice, MarketQuote, SaleRecord, TcgCard } from "@/types/pokemon";

export const RAW_GRADE = "Ungraded";

function median(values: number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const value =
    sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return Math.round(value * 100) / 100;
}

/** One median per marketplace and grade, most sales first. */
export function marketplaceQuotes(
  sales: Array<{ source: string; condition: string; price: number; date: string }>,
): MarketQuote[] {
  const groups = new Map<string, typeof sales>();
  for (const sale of sales) {
    if (sale.price > 0) {
      const key = `${sale.source}|${sale.condition}`;
      groups.set(key, [...(groups.get(key) ?? []), sale]);
    }
  }
  return [...groups.values()]
    .map((group): MarketQuote => ({
      source: group[0].source,
      grade: group[0].condition,
      priceUsd: median(group.map((sale) => sale.price)),
      basis: "sales",
      saleCount: group.length,
      asOf: group.reduce((latest, sale) => (sale.date > latest ? sale.date : latest), ""),
    }))
    .sort((left, right) => right.saleCount! - left.saleCount!);
}

/** "TCGPlayer market price via TCGdex" is TCGplayer's price, whoever delivered it. */
function sourceName(source: string) {
  if (/tcgplayer/i.test(source)) {
    return "TCGplayer";
  }
  return /cardmarket/i.test(source) ? "Cardmarket" : source;
}

function quoteFromGrade(price: GradedPrice): MarketQuote {
  const source = sourceName(price.source ?? "Price guide");
  return {
    source,
    grade: price.grade,
    priceUsd: price.value,
    basis: isPokeInvestSource(price.source) ? "sales" : "market",
    ...(price.saleCount ? { saleCount: price.saleCount } : {}),
    asOf: price.lastSoldAt ?? "",
    ...(price.sourceUrl ? { url: price.sourceUrl } : {}),
  };
}

export type PriceComparison = {
  grade: string;
  /** Cheapest first, one per source. */
  quotes: MarketQuote[];
  /** Set only when no source has a real price at this grade. */
  estimateUsd: number | null;
};

type ComparedCard = Pick<TcgCard, "gradedPrices" | "marketQuotes">;

/** What every source says the card is worth at one grade. */
export function buildPriceComparison(
  card: ComparedCard,
  sales: SaleRecord[],
  grade: string,
): PriceComparison {
  const atGrade = card.gradedPrices.filter((price) => price.grade === grade && price.value > 0);
  const stored = card.marketQuotes ?? [];
  const hasStoredSales = stored.some((quote) => quote.basis === "sales" && quote.grade !== RAW_GRADE);
  const found = [
    ...stored,
    ...atGrade.filter((price) => !isEstimatedGradePrice(price)).map(quoteFromGrade),
    // Rows stored before medians were kept still have the sales they came from.
    ...(hasStoredSales ? [] : marketplaceQuotes(sales.filter((sale) => !sale.warning))),
  ].filter((quote) => quote.grade === grade && quote.priceUsd > 0);

  const bySource = new Map<string, MarketQuote>();
  for (const quote of found) {
    // TCGplayer has both a market price and sales; they are different numbers.
    const key = `${quote.source}|${quote.basis}`;
    if (!bySource.has(key)) {
      bySource.set(key, quote);
    }
  }
  const quotes = [...bySource.values()].sort((left, right) => left.priceUsd - right.priceUsd);
  return {
    grade,
    quotes,
    estimateUsd: quotes.length ? null : (atGrade.find(isEstimatedGradePrice)?.value ?? null),
  };
}

const COMPARED_GRADES = [RAW_GRADE, ...Array.from({ length: 10 }, (_, index) => `PSA ${10 - index}`)];

/** The grades worth offering: raw, then each PSA grade some source has a price for. */
export function comparableGrades(card: ComparedCard, sales: SaleRecord[]) {
  return COMPARED_GRADES.filter((grade) => {
    const { quotes, estimateUsd } = buildPriceComparison(card, sales, grade);
    return grade === RAW_GRADE || quotes.length > 0 || estimateUsd !== null;
  });
}
