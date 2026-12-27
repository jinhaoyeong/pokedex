"use client";

import { soldCardPicture, useCardPicture } from "@/hooks/use-card-picture";
import { listCardImageDisplaySrc } from "@/lib/list-card-image";

function ArtlessPlate({ setCode, number }: { setCode?: string; number?: string }) {
  return (
    <span className="card-artless">
      <span className="card-artless-code">
        {[setCode, number ? `#${number}` : null].filter(Boolean).join(" ")}
      </span>
      <span className="card-artless-note">No artwork on file</span>
    </span>
  );
}

/**
 * Thumbnail art for Dex, scan, and other card grids. Always uses the list-sized
 * URL (never hi-res), and a native img so Chrome actually requests the file
 * inside a HoloTilt transform.
 */
export function ListCardImage({
  alt,
  src,
  slug,
  priority = false,
  setCode,
  number,
  className = "absolute inset-0 h-full w-full object-contain",
}: {
  alt: string;
  src: string;
  slug?: string;
  priority?: boolean;
  setCode?: string;
  number?: string;
  className?: string;
}) {
  const picture = useCardPicture([listCardImageDisplaySrc(src), src, soldCardPicture(slug)]);

  if (!picture.src) {
    return <ArtlessPlate setCode={setCode} number={number} />;
  }

  return (
    // Native img: Next/Image `loading=lazy` never fires inside .holo-tilt's
    // transform, so catalog tiles sat empty even after the list JSON returned.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      key={picture.src}
      src={picture.src}
      alt={alt}
      width={245}
      height={342}
      loading={priority ? "eager" : "lazy"}
      fetchPriority={priority ? "high" : "low"}
      decoding="async"
      draggable={false}
      className={className}
      {...picture.imageProps}
    />
  );
}
