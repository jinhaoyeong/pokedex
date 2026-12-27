"use client";

import { ClientPrice } from "@/components/client-price";
import { buildExactPrintPopulationQuery } from "@/lib/market/population-search";
import { buildPriceComparison, describeQuote, RAW_GRADE } from "@/lib/market/price-comparison";
import { gradeName, otherPriceSites } from "@/lib/market/slab-tiles";
import type { SaleRecord, TcgCard } from "@/types/pokemon";

/** What each marketplace says the card is worth at the chosen grade, cheapest first. */
export function CardPriceComparison({
  card,
  sales,
  grade,
}: {
  card: TcgCard;
  sales: SaleRecord[];
  grade: string;
}) {
  const { quotes, estimateUsd } = buildPriceComparison(card, sales, grade);
  const search = [buildExactPrintPopulationQuery(card), grade === RAW_GRADE ? "" : grade]
    .filter(Boolean)
    .join(" ");
  const name = gradeName(grade);

  return (
    <section className="sheet mx-sheet mc" aria-label="Price comparison">
      <header className="sheet-band">
        <h2 className="sheet-band-title">Compare {name} prices</h2>
      </header>
      {quotes.length ? (
        <ul className="mc-quotes">
          {quotes.map((quote, index) => (
            <li key={`${quote.source}-${quote.basis}`} className="mc-quote">
              <div className="min-w-0">
                {quote.url ? (
                  <a className="mo-sale-title" href={quote.url} target="_blank" rel="noopener noreferrer">
                    {quote.source}
                  </a>
                ) : (
                  <span className="mo-sale-title">{quote.source}</span>
                )}
                <p className="mc-basis">{describeQuote(quote)}</p>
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
            No marketplace has a real {name} price for this card yet
            {estimateUsd ? ", so the price above is our estimate." : "."}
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
          They do not let other apps show their numbers, so each link opens a search for this card.
        </p>
      </div>
    </section>
  );
}
