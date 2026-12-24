"use client";

import { useMemo } from "react";

import { ClientPrice } from "@/components/client-price";
import { PokeInvestCredit } from "@/components/pokeinvest-credit";
import { buildExactPrintPopulationQuery } from "@/lib/market/population-search";
import { buildPriceComparison, comparableGrades, RAW_GRADE } from "@/lib/market/price-comparison";
import { otherPriceSites } from "@/lib/market/slab-tiles";
import type { MarketQuote, SaleRecord, TcgCard } from "@/types/pokemon";

const quoteDate = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
  year: "numeric",
});

function describe(quote: MarketQuote) {
  const time = Date.parse(quote.asOf);
  return [
    quote.basis === "market"
      ? quote.source === "Cardmarket"
        ? "European trend price"
        : "Market price"
      : quote.saleCount
        ? `Median of ${quote.saleCount.toLocaleString("en-US")} ${quote.saleCount === 1 ? "sale" : "sales"}`
        : "Median of recent sales",
    Number.isNaN(time) ? "" : quoteDate.format(time),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** What each marketplace says the card is worth at one grade, cheapest first. */
export function CardPriceComparison({
  card,
  sales,
  grade: chosen,
  onSelectGrade,
}: {
  card: TcgCard;
  sales: SaleRecord[];
  grade: string | null;
  onSelectGrade: (grade: string | null) => void;
}) {
  const grades = useMemo(() => {
    const comparable = comparableGrades(card, sales);
    return chosen && !comparable.includes(chosen) ? [...comparable, chosen] : comparable;
  }, [card, sales, chosen]);
  const grade = chosen ?? RAW_GRADE;
  const { quotes, estimateUsd } = useMemo(
    () => buildPriceComparison(card, sales, grade),
    [card, sales, grade],
  );
  const search = [buildExactPrintPopulationQuery(card), grade === RAW_GRADE ? "" : grade]
    .filter(Boolean)
    .join(" ");
  const label = grade === RAW_GRADE ? "raw" : grade;

  return (
    <section className="sheet mx-sheet mc" aria-label="Price comparison">
      <header className="sheet-band">
        <h2 className="sheet-band-title">Compare prices</h2>
      </header>
      <div className="mc-grades" role="group" aria-label="Grade to compare">
        {grades.map((option) => (
          <button
            key={option}
            type="button"
            className="mc-grade"
            aria-pressed={option === grade}
            onClick={() => onSelectGrade(option === RAW_GRADE ? null : option)}
          >
            {option === RAW_GRADE ? "Raw" : option}
          </button>
        ))}
      </div>
      {quotes.length ? (
        <ul className="mc-quotes">
          {quotes.map((quote, index) => (
            <li key={`${quote.source}-${quote.basis}`} className="mc-quote">
              <div className="min-w-0">
                {quote.url ? (
                  <a className="mo-sale-type" href={quote.url} target="_blank" rel="noopener noreferrer">
                    {quote.source}
                  </a>
                ) : (
                  <span className="mo-sale-type">{quote.source}</span>
                )}
                <p className="mo-sale-meta">{describe(quote)}</p>
              </div>
              <div className="mo-sale-value">
                <ClientPrice amountUsd={quote.priceUsd} />
                {index === 0 && quotes.length > 1 ? <p className="mc-lowest">Lowest</p> : null}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <div className="mx-block">
          <p className="mx-note">
            No source has a real {label} price for this card yet.
            {estimateUsd ? (
              <>
                {" "}
                Our estimate from the raw price is <ClientPrice amountUsd={estimateUsd} />.
              </>
            ) : null}
          </p>
        </div>
      )}
      <div className="mc-sites">
        <p className="mx-label">Check other sites</p>
        <p className="mc-links">
          {otherPriceSites(search).map((site) => (
            <a key={site.name} className="mc-link" href={site.href} target="_blank" rel="noopener noreferrer">
              {site.name}
            </a>
          ))}
        </p>
        <p className="mx-note">
          These sites do not let other apps show their prices, so each link opens a search for this card.
        </p>
        {quotes.some((quote) => quote.basis === "sales") ? <PokeInvestCredit className="mx-note" /> : null}
      </div>
    </section>
  );
}
