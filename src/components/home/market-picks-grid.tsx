"use client";

import Link from "next/link";

import { ClientPrice } from "@/components/client-price";
import { ListCardImage } from "@/components/card/list-card-image";
import { HoloTilt } from "@/components/fx/holo-tilt";
import { WeekChange } from "@/components/week-change";
import { useLivePicks } from "@/hooks/use-live-picks";
import { formatCardDisplayName, formatSetDisplayName } from "@/lib/card-display-name";
import { stashCardForNavigation } from "@/lib/client-catalog-cache";
import { getHeadlineMarketPriceUsd } from "@/lib/localized-set-market";
import { TODAYS_PICKS_LIMIT } from "@/lib/preview-constants";
import type { TcgCard } from "@/types/pokemon";

export function MarketPicksGrid({ initialCards }: { initialCards: TcgCard[] }) {
  const cards = (useLivePicks() ?? initialCards).slice(0, TODAYS_PICKS_LIMIT);

  return (
    <div className="grid gap-4 sm:grid-cols-3 sm:gap-5">
      {cards.map((card, index) => (
        <Link
          key={`${card.slug}__${index}`}
          href={`/cards/${card.slug}`}
          onClick={() => stashCardForNavigation(card)}
          className="basecamp-market-card basecamp-market-card--pick group grid min-w-0 grid-cols-[6rem_minmax(0,1fr)] gap-4 rounded-2xl p-4 transition duration-200 hover:-translate-y-1 sm:grid-cols-[7rem_minmax(0,1fr)] sm:p-5 lg:grid-cols-1 lg:p-6"
        >
          <HoloTilt className="basecamp-market-image list-card-art-frame relative aspect-[0.72/1] overflow-hidden rounded-xl lg:mx-auto lg:w-full lg:max-w-[9.5rem]">
            <ListCardImage
              src={card.image}
              slug={card.slug}
              alt={formatCardDisplayName(card)}
              setCode={card.setCode}
              number={card.collectorNumber}
              className="absolute inset-0 h-full w-full object-contain p-1.5 transition duration-200 group-hover:scale-[1.03]"
            />
          </HoloTilt>

          <div className="flex min-w-0 flex-col">
            <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-[var(--text-faint)]">
              Live pick {index + 1}
            </p>
            <h3 className="mt-1 break-words text-base font-semibold leading-tight text-white sm:text-lg">
              {formatCardDisplayName(card)}
            </h3>
            <p className="mt-1.5 break-words text-sm leading-5 text-slate-400">
              {[formatSetDisplayName(card), card.collectorNumber && `#${card.collectorNumber}`].filter(Boolean).join(" · ")}
            </p>
            <div className="mt-auto min-w-0 space-y-2 pt-3">
              <span className="result-chip inline-flex max-w-full truncate">{card.rarity}</span>
              <div className="flex min-w-0 items-baseline justify-between gap-2">
                <ClientPrice
                  amountUsd={getHeadlineMarketPriceUsd(card)}
                  className="market-pick-price block min-w-0 truncate text-base font-semibold tabular-nums leading-tight text-[var(--text)] sm:text-lg"
                />
                <WeekChange card={card} />
              </div>
            </div>
          </div>
        </Link>
      ))}
    </div>
  );
}
