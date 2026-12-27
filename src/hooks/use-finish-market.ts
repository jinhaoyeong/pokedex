"use client";

import { useEffect, useMemo, useState } from "react";

import type { CardFinishId, PrintMarket, TcgCard } from "@/types/pokemon";

/** A little over the server's own limit. */
const TIMEOUT_MS = 4_000;
/** A lookup that outlasts the server's limit carries on there, and the next request joins it. */
const ATTEMPTS = 3;
const PAUSE_MS = 400;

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
    const ask = async () => {
      const response = await fetch(`/api/cards/${encodeURIComponent(card.slug)}/finish?finish=${finish}`, {
        cache: "no-store",
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(TIMEOUT_MS)]),
      });
      if (response.status === 404) {
        return { complete: true };
      }
      return response.ok ? ((await response.json()) as { market?: PrintMarket; complete: boolean }) : null;
    };
    const askUntilComplete = async () => {
      let market: PrintMarket | null = null;
      for (let attempt = 1; attempt <= ATTEMPTS && !controller.signal.aborted; attempt += 1) {
        const answer = await ask().catch(() => null);
        market = answer?.market ?? market;
        if (answer?.complete) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
      }
      settle(market);
    };
    void askUntilComplete();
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
