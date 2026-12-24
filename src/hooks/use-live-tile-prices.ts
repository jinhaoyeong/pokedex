"use client";

import { useEffect, useMemo, useState } from "react";

import { applySnapshotMarket, type SnapshotMarket } from "@/lib/market/market-snapshot";
import { hasEvidencedPrice, hasStoredMarketPrice } from "@/lib/market/stored-price";
import type { SearchResult } from "@/types/pokemon";

/** The server answers within about four seconds. After that the catalog price has to do. */
const TIMEOUT_MS = 4_500;

type Answer = { key: string; prices: Record<string, SnapshotMarket> };

/**
 * Live prices for search results. A tile whose price is not a recent one holds
 * its place until the lookup answers, so no price is shown and then swapped.
 */
export function useLiveTilePrices(results: SearchResult[], enabled: boolean) {
  const [answer, setAnswer] = useState<Answer | null>(null);

  const wanted = useMemo(
    () =>
      enabled
        ? results
            .map((result) => result.card)
            .filter(
              (card) =>
                (card.language === "en" || card.language === "ja") &&
                !hasStoredMarketPrice(card) &&
                !hasEvidencedPrice(card),
            )
            .map((card) => card.slug)
        : [],
    [enabled, results],
  );
  const key = wanted.join(",");

  useEffect(() => {
    if (!key) {
      return;
    }
    const controller = new AbortController();
    const finish = (prices: Answer["prices"]) => {
      if (!controller.signal.aborted) {
        setAnswer({ key, prices });
      }
    };
    fetch(`/api/live-prices?slugs=${encodeURIComponent(key)}`, {
      cache: "no-store",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT_MS)]),
    })
      .then(async (response) => (response.ok ? await response.json() : { prices: {} }))
      .then((payload: { prices?: Answer["prices"] }) => finish(payload.prices ?? {}))
      .catch(() => finish({}));
    return () => controller.abort();
  }, [key]);

  return useMemo(() => {
    const answered = answer?.key === key;
    const prices = answered ? answer.prices : {};
    return {
      results: results.map((result) => {
        const market = prices[result.card.slug];
        return market ? { ...result, card: applySnapshotMarket(result.card, market) } : result;
      }),
      pending: new Set(answered ? [] : wanted),
    };
  }, [answer, key, results, wanted]);
}
