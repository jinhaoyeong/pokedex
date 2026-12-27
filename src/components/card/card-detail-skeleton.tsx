import { CardMarketSkeleton } from "@/components/card/card-market-skeleton";
import { ListCardImage } from "@/components/card/list-card-image";
import { formatCardDisplayName, formatSetDisplayName } from "@/lib/card-display-name";
import type { TcgCard } from "@/types/pokemon";

/**
 * The route-level fallback, shown while the card record resolves, and with
 * `card` while the prices of a known card are being looked up. It states
 * the same shapes the page settles into — a record sheet, then the grades,
 * the chart and the comparison — rather than three pulsing rounded boxes in the old
 * glass-card style the page itself no longer uses.
 */
export function CardDetailSkeleton({ card }: { card?: TcgCard }) {
  return (
    <main
      className="app-main app-frame card-detail-main flex w-full flex-col"
      aria-busy="true"
      aria-live="polite"
    >
      <div className="card-detail-breadcrumb flex items-center gap-3 text-sm font-bold text-slate-400">
        <span className="mx-skeleton-bar w-24" />
        <span>/</span>
        <span className="mx-skeleton-bar w-40 max-w-[55vw]" />
      </div>

      <section className="sheet cd-sheet">
        <header className="sheet-band">
          <h2 className="sheet-band-title">Card record</h2>
        </header>
        <div className="cd-body">
          <div className="cd-art-col">
            {card ? (
              <div className="cd-art relative overflow-hidden">
                <ListCardImage
                  src={card.image}
                  slug={card.slug}
                  alt={formatCardDisplayName(card)}
                  priority
                  setCode={card.setCode}
                  number={card.collectorNumber}
                />
              </div>
            ) : (
              <div className="cd-art mx-skeleton-plate" />
            )}
          </div>
          <div className="cd-main">
            {card ? (
              <>
                <p className="cd-set-line">
                  {formatSetDisplayName(card)} {card.collectorNumber ? `#${card.collectorNumber}` : null}
                </p>
                <h1 className="cd-title">{formatCardDisplayName(card)}</h1>
                <p className="cd-subtitle">Getting live prices…</p>
              </>
            ) : (
              <>
                <span className="mx-skeleton-bar w-32" />
                <span className="mx-skeleton-bar mx-skeleton-bar--lg mt-4 w-2/3" />
              </>
            )}
            <span className="mx-skeleton-bar mt-6 w-full" />
          </div>
        </div>
      </section>

      <section className="space-y-4 sm:space-y-5">
        <div className="cd-section-head">
          <div>
            <p className="cd-section-eyebrow">Market intelligence</p>
            <h2 className="cd-section-title">Price, grades and population</h2>
          </div>
        </div>
        <CardMarketSkeleton />
      </section>
    </main>
  );
}
