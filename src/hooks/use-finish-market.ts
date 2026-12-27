"use client";

import { useEffect, useMemo, useState } from "react";

import type { CardFinishId, PrintMarket, TcgCard } from "@/types/pokemon";

/** A little over the server's own limit. */
const TIMEOUT_MS = 4_000;

type Answers = Record<string, PrintMarket | null>;

/**
 * The card with the grades of the chosen finish. They are asked for the first
 * time somebody chooses it, and until the answer is in `isLoading` holds their
 * place, so no number is shown and then replaced.
 */
export function useFinishMarket(card: TcgCard, finish: CardFinishId) {
  const [answers, setAnswers] = useState<Answers>({});
  const key = `${card.slug}:${finish}`;
  const isWanted = Boolean(card.finishMarkets?.find((market) => market.id === finish)?.needsLookup);
  const isLoading = isWanted && !(key in answers);

  useEffect(() => {
    if (!isLoading) {
      return;
    }
    const controller = new AbortController();
    const settle = (market: PrintMarket | null) => {
      if (!controller.signal.aborted) {
        setAnswers((current) => ({ ...current, [key]: market }));
      }
    };
    fetch(`/api/cards/${encodeURIComponent(card.slug)}/finish?finish=${finish}`, {
      cache: "no-store",
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT_MS)]),
    })
      .then(async (response) => (response.ok ? ((await response.json()) as { market?: PrintMarket }) : {}))
      .then(({ market }) => settle(market ?? null))
      .catch(() => settle(null));
    return () => controller.abort();
  }, [card.slug, finish, isLoading, key]);

  const answer = answers[key];
  const withAnswer = useMemo(
    () =>
      answer
        ? {
            ...card,
            finishMarkets: card.finishMarkets?.map((market) =>
              market.id === finish
                ? {
                    ...market,
                    ungradedUsd: answer.marketPriceUsd || market.ungradedUsd,
                    market: { ...market.market, ...answer },
                  }
                : market,
            ),
          }
        : card,
    [answer, card, finish],
  );
  return { card: withAnswer, isLoading };
}
