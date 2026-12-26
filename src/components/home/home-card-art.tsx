"use client";

import Image from "next/image";
import { useState } from "react";

import { homeCardPicture, type HomeCard } from "@/data/home-cards";

/** A line-up card's picture, straight from its source if resizing is not available. */
export function HomeCardArt({
  card,
  alt,
  sizes,
  priority = false,
}: {
  card: HomeCard;
  alt: string;
  sizes: string;
  priority?: boolean;
}) {
  const [direct, setDirect] = useState(false);
  return (
    <Image
      src={homeCardPicture(card, direct ? "small" : "large")}
      alt={alt}
      fill
      sizes={sizes}
      priority={priority}
      unoptimized={direct}
      onError={() => setDirect(true)}
      draggable={false}
      className="object-contain"
    />
  );
}
