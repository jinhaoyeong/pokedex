"use client";

import { useState } from "react";

import { ClientPrice } from "@/components/client-price";
import { PokeInvestCredit } from "@/components/pokeinvest-credit";
import { POKEINVEST_URL } from "@/lib/market/pokeinvest-credit";
import { formatMarketDate } from "@/lib/market/price-comparison";
import { gradeName, saleTypeLabel } from "@/lib/market/slab-tiles";
import type { SaleRecord } from "@/types/pokemon";

const VISIBLE_SALES = 6;

export type ListedSale = SaleRecord & { listingUrl?: string };

/**
 * What the card recently sold for. It follows the grade the visitor chose, and
 * one press brings every other grade back.
 */
export function CardRecentSales({
  sales,
  grade,
  followsGrade,
  isLoading,
  onShowAll,
}: {
  /** Accepted sales, newest first. */
  sales: ListedSale[];
  grade: string;
  /** False until the visitor picks a grade, so the page opens on every sale. */
  followsGrade: boolean;
  isLoading: boolean;
  onShowAll?: () => void;
}) {
  const [scope, setScope] = useState<{ grade: string; onlyGrade: boolean } | null>(null);
  const [isExpanded, setIsExpanded] = useState(false);
  const onlyGrade = scope?.grade === grade ? scope.onlyGrade : followsGrade;
  const atGrade = sales.filter((sale) => sale.condition === grade);
  const listed = onlyGrade ? atGrade : sales;
  const name = gradeName(grade);

  return (
    <section className="sheet mx-sheet" aria-label="Recent sales">
      <header className="sheet-band">
        <h2 className="sheet-band-title">Recent sales</h2>
        {sales.length ? (
          <div className="band-tools">
            <div className="band-seg" role="group" aria-label="Sales to show">
              {[
                { label: `All ${sales.length}`, only: false },
                { label: `${name} ${atGrade.length}`, only: true },
              ].map(({ label, only }) => (
                <button
                  key={String(only)}
                  type="button"
                  className="band-seg-btn"
                  aria-pressed={onlyGrade === only}
                  onClick={() => setScope({ grade, onlyGrade: only })}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
        ) : null}
      </header>
      {listed.length ? (
        <ul className="mo-sales">
          {(isExpanded ? listed : listed.slice(0, VISIBLE_SALES)).map((sale, index) => (
            <li
              key={`${sale.listingUrl ?? sale.title}-${sale.date}-${sale.price}-${index}`}
              className="mo-sale"
            >
              <div className="min-w-0">
                {sale.listingUrl ? (
                  <a className="mo-sale-title" href={sale.listingUrl} target="_blank" rel="noopener noreferrer">
                    {sale.title}
                  </a>
                ) : (
                  <span className="mo-sale-title">{sale.title}</span>
                )}
                {sale.warning ? <p className="mo-sale-flag">{sale.warning}</p> : null}
              </div>
              <p className="mo-sale-meta">
                <span>{gradeName(sale.condition)}</span>
                <span>
                  {sale.source}
                  {sale.saleType && sale.saleType !== "marketplace" ? ` ${saleTypeLabel(sale).toLowerCase()}` : ""}
                </span>
                <span>{sale.date ? formatMarketDate(sale.date) : "Date unknown"}</span>
              </p>
              <div className="mo-sale-value">
                {sale.price > 0 ? <ClientPrice amountUsd={sale.price} /> : <span>Price N/A</span>}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <div className="mx-block">
          <p className="mx-note">
            {isLoading
              ? "Checking recent sales…"
              : sales.length
                ? `No recent ${name} sale has been recorded. Other grades have sold.`
                : "No sales have been collected for this card yet."}
          </p>
        </div>
      )}
      <footer className="mo-foot">
        {listed.length > VISIBLE_SALES ? (
          <button
            type="button"
            className="mo-all"
            aria-expanded={isExpanded}
            onClick={() => {
              if (!isExpanded) {
                onShowAll?.();
              }
              setIsExpanded(!isExpanded);
            }}
          >
            {isExpanded ? "Show fewer" : `Show all ${listed.length}`}
          </button>
        ) : null}
        {sales.some((sale) => sale.sourceUrl?.startsWith(POKEINVEST_URL)) ? (
          <PokeInvestCredit className="mx-note" />
        ) : null}
      </footer>
    </section>
  );
}
