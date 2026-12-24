import assert from "node:assert/strict";
import test from "node:test";

import { formatCardDisplayName, formatSetDisplayName } from "../src/lib/card-display-name";
import { withEnglishName } from "../src/lib/english-card-name.server";
import type { TcgCard } from "../src/types/pokemon";

const japanese = (name: string, extra: Partial<TcgCard> = {}) =>
  ({ language: "ja", name, localizedName: name, setId: "SV1a", setCode: "SV1a", setName: "トリプレットビート", ...extra }) as TcgCard;

test("Japanese cards are named in English with a tag, even when the catalog repeats the Japanese name", () => {
  const names = ["カエデ", "パルデア ケンタロス", "ピカチュウ", "エリカのウツドン"].map((name) =>
    formatCardDisplayName(withEnglishName(japanese(name, { englishName: name }))),
  );
  assert.deepEqual(names, ["Katy (JP)", "Paldean Tauros (JP)", "Pikachu (JP)", "Erika's Weepinbell (JP)"]);
  assert.equal(formatSetDisplayName(withEnglishName(japanese("カエデ"))), "Triplet Beat");
  assert.equal(formatSetDisplayName(withEnglishName(japanese("カエデ", { setName: "SV1a" }))), "Triplet Beat");
  assert.equal(formatCardDisplayName(japanese("ミュウex (Mew ex)")), "Mew ex (JP)");
});

test("English cards and names nobody has translated stay as they are", () => {
  const english = { language: "en", name: "Pikachu", setName: "Base" } as TcgCard;
  assert.equal(formatCardDisplayName(withEnglishName(english)), "Pikachu");
  assert.equal(formatCardDisplayName(withEnglishName(japanese("ゆめのカード"))), "ゆめのカード (JP)");
});
