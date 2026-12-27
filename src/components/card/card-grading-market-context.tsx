"use client";

import { createContext, useContext } from "react";

import { useCardGradingMarket } from "@/hooks/use-card-grading-market";
import type { TcgCard } from "@/types/pokemon";

type CardGradingMarketContextValue = ReturnType<typeof useCardGradingMarket>;

const CardGradingMarketContext = createContext<CardGradingMarketContextValue | null>(null);

export function CardGradingMarketProvider({
  card,
  isWaiting = false,
  children,
}: {
  card: TcgCard;
  /** The chosen finish is still being looked up, so nothing else is asked for yet. */
  isWaiting?: boolean;
  children: React.ReactNode;
}) {
  const market = useCardGradingMarket(card, isWaiting);

  return (
    <CardGradingMarketContext.Provider value={market}>{children}</CardGradingMarketContext.Provider>
  );
}

export function useManagedCardGradingMarket() {
  return useContext(CardGradingMarketContext);
}
