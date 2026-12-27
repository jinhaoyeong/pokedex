"use client";

import { useState } from "react";

import { ClientPrice } from "@/components/client-price";
import { PokeInvestCredit } from "@/components/pokeinvest-credit";
import { isPokeInvestSource, POKEINVEST_URL } from "@/lib/market/pokeinvest-credit";
import { buildExactPrintPopulationQuery } from "@/lib/market/population-search";
import { formatMarketDate, priceAtGrade, RAW_GRADE } from "@/lib/market/price-comparison";
import {
  countGrades,
  ebaySearchHref,
  findLowestListing,
  gradeName,
  tilesShowCensus,
  topGrades,
  type SlabTileGroup,
} from "@/lib/market/slab-tiles";
import type { SaleRecord, TcgCard } from "@/types/pokemon";

function shareLabel(count: number, total: number) {
  const percent = (count / total) * 100;
  return percent < 1 ? "Under 1%" : `${Math.round(percent)}%`;
}

/** What is known about the counts, said once under the tiles that show them. */
function populationNotes(card: TcgCard, groups: SlabTileGroup[], isRefreshing: boolean) {
  const census = card.psaPopulation;
  const parallel = card.populationBreakdown?.englishParallel;
  const parallelTotal = parallel?.totalCertified ?? 0;
  const hasCounts = census.grades.length > 0 || typeof census.totalCertified === "number";
  const newerTotals = groups.filter((group) => group.countsAreOlder).map((group) => group.service);
  return [
    tilesShowCensus(census)
      ? [
          `Counts from ${census.source || "a public census"}`,
          census.fetchedAt ? `, read ${formatMarketDate(census.fetchedAt)}` : "",
          census.grades.length ? "." : ". Only the total is known so far, not the count at each grade.",
        ].join("")
      : hasCounts
        ? null
        : isRefreshing
          ? "Checking for a population count…"
          : "No population count has been found for this print yet.",
    newerTotals.length
      ? `The ${newerTotals.join(" and ")} total is newer than the counts at each grade, so they add up to less.`
      : null,
    tilesShowCensus(census) ? census.warning : null,
    parallel && parallelTotal > 0
      ? `The English release has ${parallelTotal.toLocaleString("en-US")} PSA copies. They are not counted here.`
      : null,
  ].filter(Boolean);
}

/**
 * The page's only list of grades, and its only grade control: every price and
 * count is on a tile, and the chosen tile is what the chart, the comparison and
 * the sales below are about.
 */
export function CardMarketOverview({
  card,
  groups,
  sales,
  grade,
  onSelectGrade,
  isCheckingGrades,
  isCheckingPopulation,
}: {
  card: TcgCard;
  groups: SlabTileGroup[];
  /** Accepted sales, newest first. */
  sales: SaleRecord[];
  grade: string;
  onSelectGrade: (grade: string) => void;
  /** Slab prices are still being looked up. */
  isCheckingGrades: boolean;
  isCheckingPopulation: boolean;
}) {
  const [isExpanded, setIsExpanded] = useState(false);
  const top = topGrades(groups, grade);
  const gradeCount = countGrades(groups);
  const isLong = countGrades(top) < gradeCount;
  const listed = isExpanded ? groups : top;
  const name = gradeName(grade);
  const rawPrice = priceAtGrade(card, RAW_GRADE);
  const price = priceAtGrade(card, grade);
  const listing = findLowestListing(card.activeListings, grade);
  const latest = sales.find((sale) => sale.condition === grade && sale.price > 0);
  const group = groups.find(({ tiles }) => tiles.some((tile) => tile.grade === grade));
  const count = group?.tiles.find((tile) => tile.grade === grade)?.count ?? 0;
  const search = [buildExactPrintPopulationQuery(card), grade === RAW_GRADE ? "" : grade]
    .filter(Boolean)
    .join(" ");
  const usesPokeInvest =
    card.gradedPrices.some((row) => isPokeInvestSource(row.source)) ||
    isPokeInvestSource(card.psaPopulation.source) ||
    // Only PokeInvest supplies these.
    Boolean(card.psaPopulation.latestPsaTotal || card.psaPopulation.cgcTotal) ||
    Boolean(card.marketQuotes?.some((quote) => quote.basis === "sales")) ||
    sales.some((sale) => sale.sourceUrl?.startsWith(POKEINVEST_URL));
  const notes = populationNotes(card, groups, isCheckingPopulation);

  return (
    <section className="sheet mx-sheet mo" aria-label="Grades and population">
      <div className="mo-lead">
        <div className="mo-price" aria-live="polite">
          <p className="mo-grade">
            {grade === RAW_GRADE ? "Raw card" : name}
            {price?.isEstimate ? <span className="mx-flag">Estimate</span> : null}
          </p>
          {price ? (
            <ClientPrice amountUsd={price.amountUsd} className="mx-figure mo-figure" />
          ) : (
            <p className="mx-figure-absent mo-figure">No price yet</p>
          )}
          <p className="mx-note mo-lead-note">
            {price?.note ?? `No ${name} sale or price has been found for this card.`}
          </p>
          {price?.estimate ? (
            <p className="mx-note">
              Likely between <ClientPrice amountUsd={price.estimate.lowUsd} /> and{" "}
              <ClientPrice amountUsd={price.estimate.highUsd} />.
            </p>
          ) : null}
        </div>

        <dl className="mo-stats">
          {latest ? (
            <div>
              <dt>Latest sale</dt>
              <dd>
                <ClientPrice amountUsd={latest.price} />
              </dd>
              <dd className="mo-stat-note">
                {latest.source}, {formatMarketDate(latest.date)}
              </dd>
            </div>
          ) : null}
          {listing ? (
            <div>
              <dt>Lowest on sale</dt>
              <dd>
                <ClientPrice amountUsd={listing.priceUsd} />
              </dd>
              <dd className="mo-stat-note">
                {listing.source}, checked {formatMarketDate(listing.fetchedAt)}
              </dd>
            </div>
          ) : null}
          {group?.total && count ? (
            <div>
              <dt>Share of {group.service} copies</dt>
              <dd>{shareLabel(count, group.total)}</dd>
              <dd className="mo-stat-note">got this grade</dd>
            </div>
          ) : null}
        </dl>

        <a
          className="mo-buy"
          href={listing?.listingUrl ?? ebaySearchHref(search)}
          target="_blank"
          rel="noopener noreferrer"
        >
          {!listing ? "Search eBay" : listing.source === "eBay" ? "View on eBay" : "View listing"}
        </a>
      </div>

      <div className="mo-groups" data-short={isLong && !isExpanded ? "" : undefined}>
        <div className="mo-group" role="group" aria-label="Ungraded">
          <p className="mx-label">Ungraded</p>
          <div className="mo-tiles">
            <button
              type="button"
              className="mo-tile"
              aria-pressed={grade === RAW_GRADE}
              onClick={() => onSelectGrade(RAW_GRADE)}
            >
              <span className="mo-tile-count">Raw</span>
              {rawPrice ? <ClientPrice amountUsd={rawPrice.amountUsd} className="mo-tile-price" /> : null}
            </button>
          </div>
        </div>
        {listed.map(({ service, total, tiles }) => {
          const hasCounts = tiles.some((tile) => tile.count !== null);
          return (
            <div
              key={service}
              className="mo-group"
              data-chosen={tiles.some((tile) => tile.grade === grade) ? "" : undefined}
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
                      onClick={() => onSelectGrade(tile.grade)}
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
            </div>
          );
        })}
      </div>

      <footer className="mo-foot">
        {isLong ? (
          <button
            type="button"
            className="mo-all"
            aria-expanded={isExpanded}
            onClick={() => setIsExpanded(!isExpanded)}
          >
            {isExpanded ? "Show fewer" : `Show all ${gradeCount} grades`}
          </button>
        ) : null}
        <div className="mo-notes">
          {isCheckingGrades && !groups.length ? (
            <p className="mx-note" role="status">
              Checking graded prices…
            </p>
          ) : groups.length ? null : (
            <p className="mx-note">No graded price has been found for this card yet.</p>
          )}
          {notes.map((note) => (
            <p key={note} className="mx-note">
              {note}
            </p>
          ))}
        </div>
        {usesPokeInvest ? <PokeInvestCredit className="mx-note" /> : null}
      </footer>
    </section>
  );
}
