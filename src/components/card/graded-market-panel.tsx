"use client";

import { useMemo, useState, useSyncExternalStore } from "react";

import { useManagedCardGradingMarket } from "@/components/card/card-grading-market-context";
import { CardMarketOverview } from "@/components/card/card-market-overview";
import { CardMarketSkeleton } from "@/components/card/card-market-skeleton";
import { CardPopulationSheet } from "@/components/card/card-population-sheet";
import { CardPriceComparison } from "@/components/card/card-price-comparison";
import { CardRecentSales, type ListedSale } from "@/components/card/card-recent-sales";
import { PriceChart } from "@/components/card/price-chart";
import { filterSalesForFinish, finishListing } from "@/lib/card-finish";
import { POKEINVEST_URL } from "@/lib/market/pokeinvest-credit";
import { priceAtGrade, RAW_GRADE } from "@/lib/market/price-comparison";
import { buildSlabTileGroups, openingGrade, tilesShowCensus } from "@/lib/market/slab-tiles";
import {
  DEFAULT_APP_SETTINGS,
  readSettings,
  subscribeToSettings,
} from "@/lib/settings-store";
import type { PsaPopulationSnapshot, SaleRecord, TcgCard } from "@/types/pokemon";

const PREVIEW_SALE_SOURCE_PATTERN =
  /static grail preview|bundled grail preview|premium preview composite|preview model|partial cached/i;

function text(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}

function listingUrlOf(sale: SaleRecord) {
  const sourceUrl = text(sale.sourceUrl);
  const address =
    text(sale.listingUrl) ||
    // PokeInvest's page is about the card, so it must not be offered as the listing.
    (sourceUrl.startsWith(POKEINVEST_URL) ? "" : sourceUrl) ||
    text((sale as SaleRecord & { url?: unknown }).url);

  try {
    const parsed = new URL(address);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** Sales of this print and finish, newest first, with blanks filled so a row can always be drawn. */
function listSales(card: TcgCard): ListedSale[] {
  const recorded = Array.isArray(card.recentSales) ? card.recentSales : [];
  // A reverse holo or 1st Edition has its own list, whatever a seller's title leaves out.
  const own =
    finishListing(card.finish) === "ordinary" ? filterSalesForFinish(recorded, card.finish) : recorded;
  return own
    .filter(
      (sale) =>
        !PREVIEW_SALE_SOURCE_PATTERN.test(
          [sale.source, sale.listingUrl, sale.sourceUrl].filter(Boolean).join(" "),
        ),
    )
    .map((sale) => {
      const time = Date.parse(text(sale.date));
      return {
        ...sale,
        title: text(sale.title) || "Untitled sold listing",
        condition: text(sale.condition) || RAW_GRADE,
        source: text(sale.source) || "Unknown source",
        warning: text(sale.warning) || undefined,
        listingUrl: listingUrlOf(sale),
        date: Number.isNaN(time) ? text(sale.date) : new Date(time).toISOString().slice(0, 10),
        price: Number.isFinite(sale.price) && sale.price > 0 ? sale.price : 0,
      };
    })
    .sort((left, right) => right.date.localeCompare(left.date));
}

function hasCounts(census: PsaPopulationSnapshot) {
  return census.grades.length > 0 || typeof census.totalCertified === "number";
}

/**
 * Prices, grades, population and sales. One grade is chosen at a time, on the
 * tiles, and everything under them is about that grade.
 */
export function GradedMarketPanel({ card: pageCard }: { card: TcgCard }) {
  const market = useManagedCardGradingMarket();
  const card = market?.enrichedCard ?? pageCard;
  const [chosenGrade, setChosenGrade] = useState<string | null>(null);
  const preferredGrader = useSyncExternalStore(
    subscribeToSettings,
    () => readSettings().defaultGradeFamily,
    () => DEFAULT_APP_SETTINGS.defaultGradeFamily,
  );
  const sales = useMemo(() => listSales(card), [card]);
  const groups = useMemo(
    () =>
      buildSlabTileGroups({
        gradedPrices: card.gradedPrices,
        marketQuotes: card.marketQuotes,
        psaPopulation: card.psaPopulation,
        recentSales: sales,
      }),
    [card.gradedPrices, card.marketQuotes, card.psaPopulation, sales],
  );
  const isLoadingFull = Boolean(market?.isLoadingFull);
  const isLoadingCore = Boolean(market?.isLoadingCore);

  if (
    isLoadingCore &&
    !card.gradedPrices.some((price) => price.value > 0) &&
    !hasCounts(card.psaPopulation)
  ) {
    return <CardMarketSkeleton />;
  }

  const grade =
    chosenGrade ?? openingGrade(groups, priceAtGrade(card, RAW_GRADE) !== null, preferredGrader);
  const price = priceAtGrade(card, grade);

  return (
    <>
      <CardMarketOverview
        card={card}
        groups={groups}
        sales={sales}
        grade={grade}
        onSelectGrade={setChosenGrade}
        isCheckingGrades={isLoadingCore && !isLoadingFull}
        isCheckingPopulation={isLoadingCore || isLoadingFull || Boolean(market?.isCheckingPopulation)}
      />
      <div className="mx-pair">
        <PriceChart
          points={card.priceHistory}
          recentSales={sales}
          grade={grade}
          priceUsd={price?.amountUsd}
          estimate={price?.estimate}
          marketHistory={card.marketHistory}
        />
        <CardPriceComparison card={card} sales={sales} grade={grade} />
      </div>
      <CardRecentSales
        sales={sales}
        grade={grade}
        followsGrade={chosenGrade !== null}
        isLoading={isLoadingFull}
        onShowAll={market?.requestFullMarket}
      />
      {hasCounts(card.psaPopulation) && !tilesShowCensus(card.psaPopulation) ? (
        <CardPopulationSheet card={card} />
      ) : null}
    </>
  );
}
