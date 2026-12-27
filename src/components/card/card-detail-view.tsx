"use client";

import { useMemo, useState } from "react";
import Link from "next/link";

import { CardDetailBackButton } from "@/components/card/card-detail-back-button";
import { CardCorrectionPanel } from "@/components/card/card-correction-panel";
import { CardDataConfidence } from "@/components/card/card-data-confidence";
import { CardDetailFacts } from "@/components/card/card-detail-facts";
import { CardDetailImage } from "@/components/card/card-detail-image";
import { CardFinishSwitcher } from "@/components/card/card-finish-switcher";
import { CardGradingMarketProvider } from "@/components/card/card-grading-market-context";
import { CardMarketPrice } from "@/components/card/card-market-price";
import { CardMarketSkeleton } from "@/components/card/card-market-skeleton";
import { GradedMarketPanel } from "@/components/card/graded-market-panel";
import { AddToPortfolioButton } from "@/components/portfolio/add-to-portfolio-button";
import { formatCardDisplayName, formatSetDisplayName, isEnglish } from "@/lib/card-display-name";
import {
  inferPrimaryFinish,
  parseCardFinishId,
  shouldShowFinishSwitcher,
  showCardFinish,
} from "@/lib/card-finish";
import { useFinishMarket } from "@/hooks/use-finish-market";
import { buildSetSearchHref } from "@/lib/set-search-href";
import type { CardFinishId, TcgCard } from "@/types/pokemon";

function SectionHeading({
  eyebrow,
  title,
  description,
}: {
  eyebrow: string;
  title: string;
  description?: string;
}) {
  return (
    <div className="cd-section-head">
      <div>
        <p className="cd-section-eyebrow">{eyebrow}</p>
        <h2 className="cd-section-title">{title}</h2>
      </div>
      {description ? <p className="cd-section-note">{description}</p> : null}
    </div>
  );
}

export function CardDetailView({ card: pageCard }: { card: TcgCard }) {
  const availableFinishes = (pageCard.finishMarkets ?? []).map((market) => market.id);
  const [selectedFinish, setSelectedFinish] = useState<CardFinishId>(() => {
    const requested =
      typeof window === "undefined"
        ? null
        : parseCardFinishId(new URLSearchParams(window.location.search).get("finish"));
    if (requested && (availableFinishes.length === 0 || availableFinishes.includes(requested))) {
      return requested;
    }
    return (
      pageCard.finish ??
      inferPrimaryFinish(pageCard.rarity, availableFinishes, pageCard.englishName ?? pageCard.name)
    );
  });
  const { card, isLoading: isFinishLoading } = useFinishMarket(pageCard, selectedFinish);
  const displayCard = useMemo(
    () => showCardFinish(card, selectedFinish),
    [card, selectedFinish],
  );
  const setHref = buildSetSearchHref(card);
  const typeLabel = displayCard.types.join(", ") || "Type pending";
  const displayName = formatCardDisplayName(displayCard);
  const displaySetName = formatSetDisplayName(displayCard);
  const printedName =
    displayCard.language !== "en" && displayCard.localizedName && !isEnglish(displayCard.localizedName)
      ? displayCard.localizedName
      : null;
  // The set's English name is above the title; only its printed name is new here.
  const printedSet =
    displayCard.language !== "en" &&
    displayCard.setLocalizedName &&
    !isEnglish(displayCard.setLocalizedName)
      ? displayCard.setLocalizedName
      : null;
  const setSizeLabel =
    displayCard.setPrintedTotal ?? displayCard.setTotal
      ? `${displayCard.setPrintedTotal ?? "?"}/${displayCard.setTotal ?? displayCard.setPrintedTotal}`
      : "Not listed";
  // With one finish there is nothing to switch, so it is a fact like the others.
  const onlyFinish = shouldShowFinishSwitcher(card)
    ? null
    : (card.finishMarkets?.find((market) => market.id === selectedFinish) ?? card.finishMarkets?.[0])
        ?.label;
  const primaryFacts = [
    { label: "Set", value: displayCard.setCode, href: setHref },
    { label: "No.", value: displayCard.collectorNumber ? `#${displayCard.collectorNumber}` : "Not numbered" },
    { label: "Rarity", value: displayCard.rarity || "Not listed" },
    { label: "HP", value: displayCard.hp && displayCard.hp !== "-" ? displayCard.hp : "N/A" },
    { label: "Type", value: typeLabel },
  ];
  const secondaryFacts = [
    { label: "Artist", value: displayCard.artist || "Not listed" },
    { label: "Stage", value: displayCard.stage ?? "Not listed" },
    {
      label: "Dex",
      value: displayCard.dexIds?.length
        ? displayCard.dexIds.map((id) => `#${id}`).join(", ")
        : "Not listed",
    },
    onlyFinish ? { label: "Finish", value: onlyFinish } : { label: "Set size", value: setSizeLabel },
  ];
  const mobileSummary = [
    displayCard.setCode,
    displayCard.collectorNumber && `#${displayCard.collectorNumber}`,
    displayCard.rarity,
    displayCard.hp && displayCard.hp !== "-" ? `${displayCard.hp} HP` : null,
    typeLabel,
  ]
    .filter(Boolean)
    .join(" · ");
  const showAttacks = Boolean(card.attacks?.length);
  const legalFormats = [
    card.legalities?.standard ? "Standard" : null,
    card.legalities?.expanded ? "Expanded" : null,
  ].filter(Boolean);

  return (
    <CardGradingMarketProvider
      key={`${card.slug}:${selectedFinish}:${isFinishLoading}`}
      card={displayCard}
      isWaiting={isFinishLoading}
    >
      <main className="app-main app-frame card-detail-main flex w-full flex-col">
        <nav
          aria-label="Card detail breadcrumb"
          className="card-detail-breadcrumb flex flex-wrap items-center gap-2 text-sm font-bold text-slate-300 sm:gap-3"
        >
          <CardDetailBackButton />
          <span className="card-detail-breadcrumb-separator text-slate-500">/</span>
          <Link href={setHref} className="breadcrumb-link card-detail-set-link min-w-0 text-slate-300">
            {displaySetName}
          </Link>
          <span className="card-detail-breadcrumb-separator text-slate-500">/</span>
          <span className="card-detail-breadcrumb-current min-w-0 text-[var(--text)]">{displayName}</span>
        </nav>

        <section className="sheet cd-sheet">
          <header className="sheet-band">
            <h2 className="sheet-band-title">Card record</h2>
            <p className="sheet-meta">
              <span>{card.setCode}</span>
              {card.collectorNumber ? <span>#{card.collectorNumber}</span> : null}
              <span>{card.languageLabel}</span>
            </p>
          </header>

          <div className="cd-body">
            <aside className="cd-art-col">
              <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start lg:block">
                <CardDetailImage
                  src={card.image}
                  slug={card.slug}
                  alt={displayName}
                  priority
                  sizes="(max-width: 639px) 184px, (max-width: 1024px) 120px, 320px"
                  className="cd-art"
                />
                <div className="min-w-0 flex-1 max-sm:text-center lg:hidden">
                  <p className="cd-set-line">
                    <Link href={setHref}>{displaySetName}</Link> / {card.languageLabel}
                  </p>
                  <h1 className="cd-title">{displayName}</h1>
                  {printedName ? <p className="cd-subtitle">{printedName}</p> : null}
                </div>
              </div>
            </aside>

            <div className="cd-main">
              <div className="hidden lg:block">
                <p className="cd-set-line">
                  <Link href={setHref}>{displaySetName}</Link> / {card.languageLabel}
                </p>
                <h1 className="cd-title">{displayName}</h1>
                {printedName ? (
                  <p className="cd-subtitle">
                    Printed name: {printedName}
                    {printedSet ? ` (${printedSet})` : null}
                  </p>
                ) : null}
              </div>

              <div className="cd-record">
                <div className="cd-record-head">
                  <p className="cd-fact-label">Print details</p>
                  <CardDataConfidence card={card} compact />
                </div>
                <CardDetailFacts
                  summaryLine={mobileSummary}
                  primaryFacts={primaryFacts}
                  secondaryFacts={secondaryFacts}
                />
                <CardFinishSwitcher
                  card={card}
                  selected={selectedFinish}
                  onSelect={setSelectedFinish}
                />
              </div>
            </div>

            <aside className="headline-market-aside cd-market-col lg:col-start-2 xl:col-start-3 xl:row-start-1 xl:self-start">
              <div className="cd-market-head">
                <div>
                  <p className="cd-fact-label">Raw market value</p>
                  <p className="cd-market-note">Ungraded copy</p>
                </div>
                <a href="#market-intelligence" className="cd-market-link">
                  See grades
                </a>
              </div>

              <div className="cd-market-value">
                <CardMarketPrice
                  key={`${displayCard.slug}:${selectedFinish}`}
                  card={displayCard}
                  prefetchEnriched
                  isLoading={isFinishLoading}
                  className="headline-market-price figure-mono"
                />
              </div>

              <div className="cd-portfolio">
                <AddToPortfolioButton card={displayCard} embedded />
              </div>
            </aside>
          </div>
        </section>

        <section id="market-intelligence" className="scroll-mt-6 space-y-4 sm:space-y-5">
          <SectionHeading
            eyebrow="Market intelligence"
            title="Price, grades and population"
            description="Pick a grade to see its price, chart, sources and sales."
          />
          {isFinishLoading ? (
            <CardMarketSkeleton />
          ) : (
            <GradedMarketPanel key={`${displayCard.slug}:${selectedFinish}`} card={displayCard} />
          )}
        </section>

        <section className="space-y-4 sm:space-y-5">
          <SectionHeading
            eyebrow="Card record"
            title="Gameplay and sources"
          />

          <div className="grid gap-5">
            {showAttacks ? (
              <section className="sheet mx-sheet">
                <header className="sheet-band">
                  <h2 className="sheet-band-title">Attacks</h2>
                </header>
                <div className="cd-attacks">
                  {card.attacks!.map((attack) => (
                    <article
                      key={`${attack.name}-${attack.damage ?? "effect"}`}
                      className="cd-attack"
                    >
                      <div className="cd-attack-head">
                        <h3 className="cd-attack-name">{attack.name}</h3>
                        {attack.damage ? (
                          <span className="cd-attack-damage">{attack.damage}</span>
                        ) : null}
                      </div>
                      {attack.cost?.length ? (
                        <p className="cd-attack-cost">{attack.cost.join(" · ")}</p>
                      ) : null}
                      {attack.effect ? (
                        <p className="cd-attack-effect">{attack.effect}</p>
                      ) : null}
                    </article>
                  ))}
                </div>
              </section>
            ) : null}

            <section className="sheet mx-sheet">
              <header className="sheet-band">
                <h2 className="sheet-band-title">Catalog notes</h2>
              </header>
              <ul className="cd-sources">
                <li className="cd-source">
                  <p className="cd-source-name">
                    {legalFormats.length
                      ? `Legal in ${legalFormats.join(" and ")}`
                      : "Not listed as legal in Standard or Expanded"}
                  </p>
                </li>
                {card.sources.slice(0, 4).map((source, index) => (
                  <li key={`${source.source}-${index}`} className="cd-source">
                    <p className="cd-source-name">{source.source}</p>
                    {source.note ? (
                      <p className="cd-source-note">{source.note}</p>
                    ) : null}
                  </li>
                ))}
              </ul>
            </section>
          </div>
        </section>

        <CardCorrectionPanel slug={card.slug} />
      </main>
    </CardGradingMarketProvider>
  );
}
