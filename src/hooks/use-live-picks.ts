"use client";

import { useEffect, useState } from "react";

import type { TcgCard } from "@/types/pokemon";

type LivePicksPayload = { picks?: TcgCard[]; source?: "live" | "static" };

let livePicksPromise: Promise<TcgCard[] | null> | null = null;

function loadLivePicks() {
  livePicksPromise ??= fetch("/api/todays-picks")
    .then((response) => (response.ok ? (response.json() as Promise<LivePicksPayload>) : null))
    .then((payload) => (payload?.source === "live" && payload.picks?.length ? payload.picks : null))
    .catch(() => null)
    .then((picks) => {
      // Asked again on the next visit to the page.
      if (!picks) {
        livePicksPromise = null;
      }
      return picks;
    });
  return livePicksPromise;
}

/** Today's picks follow the market. Null until the live ones are in, and when there are none. */
export function useLivePicks(): TcgCard[] | null {
  const [picks, setPicks] = useState<TcgCard[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    void loadLivePicks().then((loaded) => {
      if (loaded && !cancelled) {
        setPicks(loaded);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return picks;
}
