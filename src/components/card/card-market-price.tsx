"use client";

import { useEffect, useState } from "react";

import { ClientPrice } from "@/components/client-price";
import { useManagedCardGradingMarket } from "@/components/card/card-grading-market-context";
import { buildGradingMarketParams } from "@/lib/grading-market-params";
import { getHeadlineMarketPriceUsd } from "@/lib/localized-set-market";
import { ASKING_PRICE_NOTE, isAskingPrice } from "@/lib/market/market-price-note";
import { priceAtGrade, RAW_GRADE } from "@/lib/market/price-comparison";
import { shouldShowNmSecondary } from "@/lib/price/priced-payload";
import type { PriceConsensus, TcgCard } from "@/types/pokemon";

/** The same number the raw tile shows, which can come from sales alone. */
const rawPriceUsd = (card: TcgCard) =>
  getHeadlineMarketPriceUsd(card) || (priceAtGrade(card, RAW_GRADE)?.amountUsd ?? 0);

export function CardMarketPrice({
  card,
  className,
  prefetchEnriched = false,
  isLoading = false,
  managedMarket,
}: {
  card: TcgCard;
  className?: string;
  prefetchEnriched?: boolean;
  /** The chosen finish is still being looked up. */
  isLoading?: boolean;
  managedMarket?: {
    amountUsd: number;
    consensus?: PriceConsensus;
  };
}) {
  const sharedMarket = useManagedCardGradingMarket();
  const usesManagedMarket = Boolean(managedMarket || sharedMarket || prefetchEnriched);
  const [ownAmountUsd, setAmountUsd] = useState(() => getHeadlineMarketPriceUsd(card));
  const amountUsd = usesManagedMarket ? rawPriceUsd(card) : ownAmountUsd;
  const [consensus, setConsensus] = useState<PriceConsensus | undefined>(card.priceConsensus);

  const resolvedAmountUsd =
    managedMarket?.amountUsd ??
    (Number.isFinite(sharedMarket?.headlinePriceUsd) && (sharedMarket?.headlinePriceUsd ?? 0) > 0
      ? sharedMarket!.headlinePriceUsd
      : null) ??
    amountUsd;
  const resolvedConsensus =
    managedMarket?.consensus ??
    sharedMarket?.priceConsensus ??
    (usesManagedMarket ? card.priceConsensus : consensus);
  const hasResolvedPrice = Number.isFinite(resolvedAmountUsd) && resolvedAmountUsd > 0;
  const isResolvingMarket = Boolean(
    prefetchEnriched &&
      !hasResolvedPrice &&
      (isLoading || sharedMarket?.isLoadingCore || sharedMarket?.isLoadingFull),
  );

  useEffect(() => {
    if (usesManagedMarket) {
      return;
    }

    const controller = new AbortController();

    fetch(`/api/grading-market?${buildGradingMarketParams(card).toString()}`, {
      cache: "no-store",
      signal: controller.signal,
    })
      .then((response) => response.json())
      .then((data) => {
        if (!data || controller.signal.aborted) {
          return;
        }

        const mergedCard: TcgCard = {
          ...card,
          marketPriceUsd: card.marketPriceUsd,
          gradedPrices: data.gradedPrices?.length ? data.gradedPrices : card.gradedPrices,
          priceConsensus: data.priceConsensus ?? card.priceConsensus,
        };

        setAmountUsd(getHeadlineMarketPriceUsd(mergedCard));
        setConsensus(mergedCard.priceConsensus);
      })
      .catch(() => undefined);

    return () => controller.abort();
  }, [card, usesManagedMarket]);

  return (
    <>
      {isResolvingMarket ? (
        <span
          className={`market-price-skeleton block h-[1.15em] max-w-[12rem] animate-pulse rounded-md bg-white/10 ${className ?? ""}`}
          aria-label="Loading market price"
        />
      ) : hasResolvedPrice ? (
        <>
          <ClientPrice amountUsd={resolvedAmountUsd} className={className} />
          {isAskingPrice(card) ? (
            <p className="mt-1.5 text-[11px] leading-5 text-[var(--text-faint)]">{ASKING_PRICE_NOTE}</p>
          ) : resolvedConsensus ? (
            <p className="mt-1.5 text-[11px] leading-5 text-[var(--text-faint)]">
              {resolvedConsensus.sourceCount} {resolvedConsensus.sourceCount === 1 ? "source" : "sources"} ·{" "}
              {Math.round(resolvedConsensus.confidenceScore * 100)}% confidence
            </p>
          ) : null}
          {shouldShowNmSecondary(resolvedAmountUsd, card.nmMarketUsd) ? (
            <p className="mt-1 text-[11px] leading-5 text-slate-400">
              TCGPlayer NM <ClientPrice amountUsd={card.nmMarketUsd!} className="text-slate-300" />
            </p>
          ) : null}
        </>
      ) : (
        <span className="market-price-pending block">Market Pending</span>
      )}
    </>
  );
}
