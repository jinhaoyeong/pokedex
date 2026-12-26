"use client";

import Link from "next/link";
import { useRef, useState, type CSSProperties, type MouseEvent, type PointerEvent } from "react";

import { HoloTilt } from "@/components/fx/holo-tilt";
import { HomeCardArt } from "@/components/home/home-card-art";
import type { HomeCard } from "@/data/home-cards";

/**
 * The hero centrepiece — a wide, cinematic fan of holographic cards that plays
 * the role of the reference site's full-width hero image. Cards tilt under the
 * cursor and sit on a soft glowing platform.
 */
export function HeroShowcase({ cards }: { cards: HomeCard[] }) {
  const [touchActiveIndex, setTouchActiveIndex] = useState<number | null>(null);
  const lastPointerTypeRef = useRef<PointerEvent<HTMLAnchorElement>["pointerType"] | "unknown">(
    "unknown",
  );

  if (!cards.length) {
    return null;
  }

  // The fan has five fixed slots (1 = far left … 5 = far right). When fewer
  // than five cards are available, centre them on the middle slot so the
  // arrangement never drifts to one side.
  const startSlot = Math.floor((5 - cards.length) / 2);

  const handleShowcaseClick = (event: MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;

    if (!target?.closest(".showcase-card")) {
      setTouchActiveIndex(null);
    }
  };

  const handleCardPointerDown = (event: PointerEvent<HTMLAnchorElement>) => {
    lastPointerTypeRef.current = event.pointerType;
  };

  const handleCardClick = (event: MouseEvent<HTMLAnchorElement>, index: number) => {
    const isTouchLike =
      lastPointerTypeRef.current === "touch" || lastPointerTypeRef.current === "pen";

    if (isTouchLike && touchActiveIndex !== index) {
      event.preventDefault();
      setTouchActiveIndex(index);
    }
  };

  return (
    <div className="showcase" onClick={handleShowcaseClick}>
      <span className="showcase-glow" aria-hidden="true" />
      <div className={`showcase-stage ${touchActiveIndex !== null ? "is-touch-open" : ""}`}>
        {cards.map((card, index) => (
          <Link
            key={card.slug}
            href={`/cards/${card.slug}`}
            onPointerDown={handleCardPointerDown}
            onClick={(event) => handleCardClick(event, index)}
            className={`showcase-card showcase-card-${startSlot + index + 1} ${
              touchActiveIndex === index ? "is-touch-active" : ""
            }`}
            aria-label={`${card.name}, ${card.set}`}
          >
            {/* A light in the artwork's own colour that brightens on hover. */}
            <span
              className="showcase-card-aura"
              aria-hidden="true"
              style={{ "--glow": card.glow } as CSSProperties}
            />
            <HoloTilt className="showcase-card-inner" max={22}>
              <HomeCardArt card={card} alt={card.name} sizes="192px" priority />
              {/* Fine holographic weave — a micro-dot + parallel-line pattern
                 that surfaces on hover and tracks the cursor, mimicking a real
                 foil card catching the light. */}
              <span className="holo-weave" aria-hidden="true" />
            </HoloTilt>
          </Link>
        ))}
      </div>
      <span className="showcase-floor" aria-hidden="true" />
    </div>
  );
}
