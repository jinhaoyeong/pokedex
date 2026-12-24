"use client";

import { useMemo } from "react";

import { ClientPrice } from "@/components/client-price";
import { PokeInvestCredit } from "@/components/pokeinvest-credit";
import { isEstimatedGradePrice } from "@/lib/market/grade-row-merge";
import { isPokeInvestSource, POKEINVEST_URL } from "@/lib/market/pokeinvest-credit";
import { buildExactPrintPopulationQuery } from "@/lib/market/population-search";
import {
  buildSlabTileGroups,
  ebaySearchHref,
  findLowestListing,
  saleTypeLabel,
} from "@/lib/market/slab-tiles";
import type { SaleRecord, TcgCard } from "@/types/pokemon";

const VISIBLE_SALES = 5;
const RAW_GRADE = "Ungraded";

const saleDate = new Intl.DateTimeFormat("en-US", {
  day: "numeric",
  month: "short",
  timeZone: "UTC",
  year: "numeric",
});

function formatSaleDate(value: string) {
  const time = Date.parse(value);
  return Number.isNaN(time) ? value : saleDate.format(time);
}

/**
 * The market at a glance: lowest price on sale, copies at each grade by
 * grader, and what recently sold. Choosing a tile narrows all three to that
 * grade; choosing it again shows everything.
 */
export function CardMarketOverview({
  card,
  sales,
  grade,
  onSelectGrade,
  onViewAll,
  isLoadingSales,
  isCheckingGrades,
}: {
  card: TcgCard;
  /** Accepted sales, newest first. */
  sales: SaleRecord[];
  grade: string | null;
  onSelectGrade: (grade: string | null) => void;
  onViewAll: () => void;
  isLoadingSales: boolean;
  /** Slab prices are still being looked up and none are known yet. */
  isCheckingGrades: boolean;
}) {
  const groups = useMemo(
    () =>
      buildSlabTileGroups({
        gradedPrices: card.gradedPrices,
        psaPopulation: card.psaPopulation,
        recentSales: sales,
      }),
    [card.gradedPrices, card.psaPopulation, sales],
  );
  const priceAt = (wanted: string) =>
    card.gradedPrices.find((price) => price.grade === wanted && !isEstimatedGradePrice(price))?.value ?? 0;
  const rawPrice = priceAt(RAW_GRADE);
  const matching = grade ? sales.filter((sale) => sale.condition === grade) : sales;
  const listing = findLowestListing(card.activeListings, grade);
  const latest = matching.find((sale) => sale.price > 0);
  const marketPrice = priceAt(grade ?? RAW_GRADE);
  const estimate = groups
    .flatMap((group) => group.tiles)
    .find((tile) => tile.grade === grade)?.estimateUsd;
  const lead = listing
    ? {
        label: "Lowest price",
        amountUsd: listing.priceUsd,
        note: `${listing.grade} on ${listing.source}, checked ${formatSaleDate(listing.fetchedAt)}`,
      }
    : latest
      ? {
          label: "Latest sale",
          amountUsd: latest.price,
          note: `${latest.condition} on ${latest.source}, ${formatSaleDate(latest.date)}`,
        }
      : marketPrice > 0
        ? {
            label: "Market price",
            amountUsd: marketPrice,
            note: `${grade ?? RAW_GRADE}. No live listing or sale has been collected yet.`,
          }
        : estimate
          ? {
              label: "Estimated price",
              amountUsd: estimate,
              note: `${grade}, worked out from the raw price. No real price has been found yet.`,
            }
          : null;
  const search = [buildExactPrintPopulationQuery(card), grade === RAW_GRADE ? "" : grade]
    .filter(Boolean)
    .join(" ");
  const usesPokeInvest =
    card.gradedPrices.some((price) => isPokeInvestSource(price.source)) ||
    isPokeInvestSource(card.psaPopulation.source) ||
    // Only PokeInvest supplies these two.
    Boolean(card.psaPopulation.latestPsaTotal || card.psaPopulation.cgcTotal) ||
    sales.some((sale) => sale.sourceUrl?.startsWith(POKEINVEST_URL));
  const toggle = (next: string) => onSelectGrade(next === grade ? null : next);

  return (
    <section className="sheet mx-sheet mo" aria-label="Market overview">
      <div className="mo-lead">
        <div className="min-w-0">
          <p className="mx-label">{lead?.label ?? "Lowest price"}</p>
          {lead ? (
            <ClientPrice amountUsd={lead.amountUsd} className="mx-figure mo-figure" />
          ) : (
            <p className="mx-figure-absent mo-figure">None found yet</p>
          )}
          <p className="mx-note mo-lead-note">
            {lead?.note ?? `No ${grade ? `${grade} ` : ""}price, live listing or sale has been collected yet.`}
          </p>
        </div>
        <a
          className="mo-buy"
          href={listing?.listingUrl ?? ebaySearchHref(search)}
          target="_blank"
          rel="noopener noreferrer"
        >
          {!listing ? "Search eBay" : listing.source === "eBay" ? "View on eBay" : "View listing"}
        </a>
      </div>

      <div className="mo-groups">
        <div className="mo-group" role="group" aria-label="Ungraded">
          <p className="mx-label">Ungraded</p>
          <div className="mo-tiles">
            <button
              type="button"
              className="mo-tile"
              aria-pressed={grade === RAW_GRADE}
              onClick={() => toggle(RAW_GRADE)}
            >
              <span className="mo-tile-count">Raw</span>
              {rawPrice > 0 ? <ClientPrice amountUsd={rawPrice} className="mo-tile-price" /> : null}
            </button>
          </div>
        </div>
        {groups.map(({ service, total, countsAreOlder, tiles }) => {
          const hasCounts = tiles.some((tile) => tile.count !== null);
          return (
            <div
              key={service}
              className="mo-group"
              role="group"
              aria-label={`${service} ${hasCounts ? "population" : "grades"}`}
            >
              <p className="mx-label">
                {service}{" "}
                {hasCounts || total
                  ? "population"
                  : tiles.some((tile) => tile.estimateUsd === null)
                    ? "prices"
                    : "estimates"}
                {total ? <span className="mo-total"> {total.toLocaleString("en-US")}</span> : null}
              </p>
              {tiles.length ? (
                <div className="mo-tiles">
                  {tiles.map((tile) => (
                    <button
                      key={tile.grade}
                      type="button"
                      className="mo-tile"
                      aria-pressed={grade === tile.grade}
                      aria-label={[
                        tile.grade,
                        tile.count === null ? "" : `${tile.count.toLocaleString("en-US")} graded`,
                        tile.estimateUsd ? "estimated price" : "",
                      ]
                        .filter(Boolean)
                        .join(", ")}
                      onClick={() => toggle(tile.grade)}
                    >
                      <span className="mo-tile-grade">{tile.label}</span>
                      {hasCounts ? (
                        <span className="mo-tile-count">
                          {tile.count === null ? "–" : tile.count.toLocaleString("en-US")}
                        </span>
                      ) : null}
                      {tile.priceUsd ? (
                        <ClientPrice amountUsd={tile.priceUsd} className="mo-tile-price" />
                      ) : tile.estimateUsd ? (
                        <span className="mo-tile-price">
                          Est. <ClientPrice amountUsd={tile.estimateUsd} />
                        </span>
                      ) : null}
                    </button>
                  ))}
                </div>
              ) : null}
              {countsAreOlder ? (
                <p className="mx-note mo-group-note">
                  The total is newer than the counts at each grade, so they add up to less.
                </p>
              ) : null}
            </div>
          );
        })}
      </div>

      {isCheckingGrades && !groups.length ? (
        <div className="mx-block" role="status">
          <p className="mx-note">Checking PSA prices and population…</p>
        </div>
      ) : null}

      <header className="sheet-band mo-band">
        <h2 className="sheet-band-title">Recent transactions</h2>
        {grade ? (
          <button type="button" className="band-action" onClick={() => onSelectGrade(null)}>
            {grade} · Clear
          </button>
        ) : null}
      </header>
      {matching.length ? (
        <ul className="mo-sales">
          {matching.slice(0, VISIBLE_SALES).map((sale, index) => (
            <li key={`${sale.listingUrl ?? sale.title}-${sale.date}-${sale.price}-${index}`} className="mo-sale">
              <span className="mo-sale-source">{sale.source}</span>
              <div className="min-w-0">
                {sale.listingUrl ? (
                  <a
                    className="mo-sale-type"
                    href={sale.listingUrl}
                    title={sale.title}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {saleTypeLabel(sale)}
                  </a>
                ) : (
                  <span className="mo-sale-type">{saleTypeLabel(sale)}</span>
                )}
                <p className="mo-sale-meta">
                  {formatSaleDate(sale.date)}
                  {grade ? null : (
                    <>
                      {" · "}
                      <span className="whitespace-nowrap">{sale.condition}</span>
                    </>
                  )}
                </p>
              </div>
              <div className="mo-sale-value">
                {sale.price > 0 ? <ClientPrice amountUsd={sale.price} /> : <span>Price N/A</span>}
                {sale.warning ? <p className="mo-sale-flag">{sale.warning}</p> : null}
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <div className="mx-block">
          <p className="mx-note">
            {isLoadingSales
              ? "Checking sold listings..."
              : grade && sales.length
                ? `No recorded ${grade} sale yet. Other grades have sold.`
                : "No sales have been collected for this card yet."}
          </p>
        </div>
      )}
      <footer className="mo-foot">
        {sales.length ? (
          <button type="button" className="mo-all" onClick={onViewAll}>
            View all {matching.length > VISIBLE_SALES ? matching.length : ""}
          </button>
        ) : null}
        {usesPokeInvest ? <PokeInvestCredit className="mx-note" /> : null}
      </footer>
    </section>
  );
}
