"use client";

import { ClientPrice } from "@/components/client-price";
import { finishShortLabel, shouldShowFinishSwitcher } from "@/lib/card-finish";
import type { CardFinishId, TcgCard } from "@/types/pokemon";

export function CardFinishSwitcher({
  card,
  selected,
  onSelect,
}: {
  card: TcgCard;
  selected: CardFinishId;
  onSelect: (finish: CardFinishId) => void;
}) {
  const finishes = card.finishMarkets ?? [];

  if (!shouldShowFinishSwitcher(card)) {
    return null;
  }

  return (
    <div className="mt-3">
      <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-slate-400">
        Print finish
      </p>
      <div className="segment-control mt-1.5 flex-wrap gap-1.5">
        {finishes.map((finish) => {
          const isActive = finish.id === selected;

          return (
            <button
              key={finish.id}
              type="button"
              onClick={() => onSelect(finish.id)}
              className={`segment-btn ${isActive ? "segment-btn--active" : ""}`}
              aria-pressed={isActive}
            >
              {finishShortLabel(finish.id)}
              {finish.ungradedUsd > 0 ? (
                <ClientPrice
                  amountUsd={finish.ungradedUsd}
                  className="ml-1 text-[10px] font-semibold opacity-80"
                />
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}
