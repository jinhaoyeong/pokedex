import assert from "node:assert/strict";
import test from "node:test";

import { isCardBack, soldCardPicture } from "@/hooks/use-card-picture";
import { withDerivedEnglishPrintImage } from "@/lib/pokemon-tcg/english-print-image";

test("the drawing of a card's back that stands for a missing picture is recognised", () => {
  const src = "https://images.pokemontcg.io/swsh12pt5/GG68.png";
  assert.ok(isCardBack({ src, naturalWidth: 640, naturalHeight: 892 }));
  assert.ok(!isCardBack({ src, naturalWidth: 245, naturalHeight: 342 }), "a real picture");
  assert.ok(!isCardBack({ src: "https://assets.tcgdex.net/a.png", naturalWidth: 640, naturalHeight: 892 }));
  assert.equal(soldCardPicture("ja--S6a-094"), "/api/card-image?card=ja--S6a-094");
  assert.equal(soldCardPicture(undefined), "");
});

test("a picture address is right for sets that TCGdex names with a dot", () => {
  const image = (id: string, collectorNumber: string, setId: string) =>
    withDerivedEnglishPrintImage({ id, language: "en", image: "/icon.svg", imageStatus: "placeholder", setId, collectorNumber }).image;
  const host = "https://images.pokemontcg.io";
  assert.equal(image("swsh12.5gg-GG68", "GG68", "swsh12.5gg"), `${host}/swsh12pt5gg/GG68_hires.png`);
  assert.equal(image("swsh12.5-GG68", "GG68", "swsh12.5"), `${host}/swsh12pt5gg/GG68_hires.png`);
  assert.equal(image("swsh12pt5-GG68", "GG68", "swsh12pt5"), `${host}/swsh12pt5gg/GG68_hires.png`);
  assert.equal(image("sv03.5-6", "6", "sv03.5"), `${host}/sv3pt5/6_hires.png`);
});
