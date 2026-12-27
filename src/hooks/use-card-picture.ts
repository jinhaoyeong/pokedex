"use client";

import { useCallback, useState, type SyntheticEvent } from "react";

/**
 * images.pokemontcg.io answers a picture it does not have with a drawing of the
 * card's back, always this size. Browsers show it like any other picture and
 * never report an error, so it has to be recognised.
 */
const CARD_BACK = { width: 640, height: 892 };

export function isCardBack(image: Pick<HTMLImageElement, "src" | "naturalWidth" | "naturalHeight">) {
  return (
    image.src.includes("images.pokemontcg.io") &&
    image.naturalWidth === CARD_BACK.width &&
    image.naturalHeight === CARD_BACK.height
  );
}

/** The picture of the product this card is sold as, for when the catalog's own is missing. */
export function soldCardPicture(slug: string | undefined) {
  return slug ? `/api/card-image?card=${encodeURIComponent(slug)}` : "";
}

/** Shows the first of several pictures that exists. `src` is empty when none does. */
export function useCardPicture(candidates: string[]) {
  const sources = [...new Set(candidates.filter((source) => source && source !== "/icon.svg"))];
  const key = sources.join("\n");
  const [failed, setFailed] = useState({ key, count: 0 });
  const count = failed.key === key ? failed.count : 0;
  const src = sources[count] ?? "";

  const check = useCallback(
    (image: HTMLImageElement | null, isError = false) => {
      if (image && (isError || (image.complete && (!image.naturalWidth || isCardBack(image))))) {
        setFailed({ key, count: count + 1 });
      }
    },
    [key, count],
  );
  return {
    src,
    imageProps: {
      // A picture can be done before the page is ready to listen for it.
      ref: check,
      onLoad: (event: SyntheticEvent<HTMLImageElement>) => check(event.currentTarget),
      onError: (event: SyntheticEvent<HTMLImageElement>) => check(event.currentTarget, true),
    },
  };
}
