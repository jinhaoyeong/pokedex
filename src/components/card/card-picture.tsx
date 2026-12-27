"use client";

import Image from "next/image";

import { soldCardPicture, useCardPicture } from "@/hooks/use-card-picture";

/** A card's picture filling its frame, for the binder and other small frames. */
export function CardPicture({
  src,
  slug,
  alt,
  sizes,
  priority,
}: {
  src: string;
  slug?: string;
  alt: string;
  sizes: string;
  priority?: boolean;
}) {
  const picture = useCardPicture([src, soldCardPicture(slug)]);
  return (
    <Image
      // A new element for each source, so an answer about the last one is never taken for this one.
      key={picture.src}
      src={picture.src || "/icon.svg"}
      alt={alt}
      fill
      sizes={sizes}
      priority={priority}
      unoptimized
      className="object-contain"
      {...(picture.src ? picture.imageProps : {})}
    />
  );
}
