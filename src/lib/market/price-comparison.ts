import { isEstimatedGradePrice } from "@/lib/market/grade-row-merge";
import { ASKING_PRICE_NOTE } from "@/lib/market/market-price-note";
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
    basis: isPokeInvestSource(price.source)
      ? "sales"
      : price.warning === ASKING_PRICE_NOTE
        ? "asking"
        : "market",
    // "Latest sale only": the price is one sale's, however many there were.
    ...(price.saleCount ? { saleCount: /^latest sale only/i.test(price.warning ?? "") ? 1 : price.saleCount } : {}),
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

type ComparedCard = Pick<TcgCard, "gradedPrices" | "marketQuotes"> & { marketPriceUsd?: number };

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

const quoteDate = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
  year: "numeric",
});

export function formatMarketDate(value: string) {
  const time = Date.parse(value);
  return Number.isNaN(time) ? value : quoteDate.format(time);
}

/** "Median of 8 sales · Nov 29, 2026" */
export function describeQuote(quote: MarketQuote) {
  const count = quote.saleCount ?? 0;
  return [
    quote.basis === "asking"
      ? ASKING_PRICE_NOTE
      : quote.basis === "market"
      ? quote.source === "Cardmarket"
        ? "European trend price"
        : "Market price"
      : count > 1
        ? `Median of ${count.toLocaleString("en-US")} sales`
        : count
          ? "One sale"
          : "Median of recent sales",
    formatMarketDate(quote.asOf),
  ]
    .filter(Boolean)
    .join(" · ");
}

export type PriceAtGrade = {
  amountUsd: number;
  /** Where the number comes from, in a few words. */
  note: string;
  /** Set when the number is worked out from the raw price, not taken from a sale. */
  estimate: GradedPrice["estimate"] | null;
  isEstimate: boolean;
};

/**
 * The one price the page gives a grade: the price guide's, else the marketplace
 * with the most sales, and our own estimate only when neither has one.
 */
export function priceAtGrade(card: ComparedCard, grade: string): PriceAtGrade | null {
  const rows = card.gradedPrices.filter((price) => price.grade === grade && price.value > 0);
  const real = rows.find((price) => !isEstimatedGradePrice(price));
  const quote = real
    ? quoteFromGrade(real)
    : (card.marketQuotes ?? []).find((stored) => stored.grade === grade && stored.priceUsd > 0);
  if (!real && grade === RAW_GRADE && (card.marketPriceUsd ?? 0) > 0) {
    // The page's own headline price, so the raw card never shows two numbers.
    return { amountUsd: card.marketPriceUsd!, note: "Market price", estimate: null, isEstimate: false };
  }
  if (quote) {
    return {
      amountUsd: quote.priceUsd,
      note: real?.warning
        ? [quote.source, real.warning.replace(/\.$/, ""), formatMarketDate(quote.asOf)].filter(Boolean).join(" · ")
        : `${quote.source} · ${describeQuote(quote)}`,
      estimate: null,
      isEstimate: false,
    };
  }
  return rows.length
    ? {
        amountUsd: rows[0].value,
        note: "Worked out from the raw price. No real sale has been found yet.",
        estimate: rows[0].estimate ?? null,
        isEstimate: true,
      }
    : null;
}
