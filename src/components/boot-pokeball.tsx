"use client";

import { useLayoutEffect, useRef, type CSSProperties } from "react";

import { openingKeyframes, type OpeningPart } from "@/lib/pokeball-opening";

/** The ball comes to rest, then the lid swings open. */
const SETTLE_MS = 130;
const SWING_MS = 760;
/** By now the lid is up and light is pouring out, so the app can start to show. */
export const OPENING_REVEAL_MS = SETTLE_MS + 590;

const SPARKS = [
  { x: "-4.6rem", y: "-6.4rem", size: "0.8rem", delay: "0ms", star: true },
  { x: "-2.4rem", y: "-8.6rem", size: "0.28rem", delay: "40ms" },
  { x: "0.6rem", y: "-9.4rem", size: "1rem", delay: "10ms", star: true },
  { x: "3.2rem", y: "-7.9rem", size: "0.3rem", delay: "60ms" },
  { x: "5.2rem", y: "-5.8rem", size: "0.85rem", delay: "25ms", star: true },
  { x: "-6rem", y: "-3.6rem", size: "0.26rem", delay: "70ms" },
  { x: "6.3rem", y: "-3rem", size: "0.28rem", delay: "45ms" },
];

/** A cartoon Poke Ball that rocks on the ground while loading, then pops open. */
export function BootPokeball({ opening }: { opening: boolean }) {
  const root = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const ball = root.current;
    if (!opening || !ball || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      return;
    }
    const animations: Animation[] = [];

    // Come to rest from wherever the rocking is, so nothing jumps.
    for (const part of ball.querySelectorAll<HTMLElement>("[data-rocks]")) {
      const from = getComputedStyle(part).transform;
      part.style.animation = "none";
      animations.push(
        part.animate(
          { transform: [from === "none" ? "translateX(0)" : from, "translateX(0)"] },
          { duration: SETTLE_MS, easing: "ease-out", fill: "both" },
        ),
      );
    }

    const frames = openingKeyframes();
    for (const part of ball.querySelectorAll<HTMLElement>("[data-part]")) {
      animations.push(
        part.animate(
          { transform: frames[part.dataset.part as OpeningPart] },
          { duration: SWING_MS, delay: SETTLE_MS, fill: "both" },
        ),
      );
    }
    return () => animations.forEach((animation) => animation.cancel());
  }, [opening]);

  return (
    <div
      ref={root}
      className={`boot-ball${opening ? " boot-ball--open" : ""}`}
      style={{ "--settle": `${SETTLE_MS}ms` } as CSSProperties}
      aria-hidden="true"
    >
      <span className="boot-ball__halo" />
      <span className="boot-ball__shadow" data-rocks />
      <div className="boot-ball__squash">
        <div className="boot-ball__body" data-rocks>
          <div className="boot-ball__layer" data-part="lid">
            <span className="boot-ball__half boot-ball__half--lid">
              <span className="boot-ball__light boot-ball__light--lid" data-rocks />
            </span>
            <span className="boot-ball__ring boot-ball__ring--ink" data-part="lid-ink" />
            <span className="boot-ball__ring boot-ball__ring--lid" data-part="lid-rim" />
          </div>
          <span className="boot-ball__half boot-ball__half--bowl">
            <span className="boot-ball__light boot-ball__light--bowl" data-rocks />
          </span>
          <span className="boot-ball__ring boot-ball__ring--ink" data-part="bowl-ink" />
          <span className="boot-ball__ring boot-ball__ring--bowl" data-part="bowl-rim" />
          <div className="boot-ball__layer" data-part="hinge">
            <span className="boot-ball__hinge" />
          </div>
          <span className="boot-ball__beam" />
          <span className="boot-ball__band" />
          <div className="boot-ball__layer" data-part="button">
            <span className="boot-ball__button">
              <span className="boot-ball__button-lamp" />
            </span>
          </div>
        </div>
      </div>
      <span className="boot-ball__sparks">
        {SPARKS.map((spark) => (
          <i
            key={spark.x}
            className={spark.star ? "boot-ball__star" : undefined}
            style={
              {
                "--x": spark.x,
                "--y": spark.y,
                "--size": spark.size,
                "--delay": spark.delay,
              } as CSSProperties
            }
          />
        ))}
      </span>
    </div>
  );
}
