import assert from "node:assert/strict";
import test from "node:test";

import {
  everyCardOfTcgplayerGroup,
  indexPrints,
  leftoverCards,
  matchTcgplayerGroup,
  soldCardId,
  withoutReplacedCards,
} from "@/lib/market/tcgplayer-catalog";

const listed = (productId: number, name: string, number?: string, facts: Record<string, string> = {}) => ({
  productId,
  name,
  imageUrl: `https://tcgplayer-cdn.tcgplayer.com/product/${productId}_200w.jpg`,
  extendedData: Object.entries({ ...(number ? { Number: number } : {}), Rarity: "Promo", ...facts }).map(
    ([key, value]) => ({ name: key, value }),
  ),
});

test("a group no catalog lists keeps every card, stamped versions and unnumbered ones included", () => {
  const cards = everyCardOfTcgplayerGroup([
    listed(1, "Pikachu - 42/146 (2014 Movie Promo)", "042/146", { HP: "60" }),
    listed(2, "Meganium - 001 [Staff]", "001", { HP: "160" }),
    listed(3, "Ancient Mew", undefined, { HP: "30" }),
    listed(4, "Machamp 068/165 (Cosmos Holo)", "068/165", { HP: "150" }),
    listed(5, "Water Energy (2007-2008 League Promo)"),
    listed(6, "Code Card - Battle Academy 2024", "1", { Rarity: "Code Card" }),
    { productId: 7, name: "Booster Box", extendedData: [] },
  ]);
  assert.deepEqual(
    cards.map((card) => [card.name, card.number, card.printedTotal, card.supertype]),
    [
      ["Pikachu (2014 Movie Promo)", "042", 146, "Pokemon"],
      ["Meganium [Staff]", "001", null, "Pokemon"],
      ["Ancient Mew", "", null, "Pokemon"],
      ["Machamp (Cosmos Holo)", "068", 165, "Pokemon"],
      ["Water Energy (2007-2008 League Promo)", "", null, "Energy"],
    ],
  );
  assert.equal(cards[0].picture, "https://tcgplayer-cdn.tcgplayer.com/product/1_in_1000x1000.jpg");
});

test("a set held under two spellings stays matched with the one it had before", () => {
  const prints = indexPrints(
    ["SM3+", "SM3p"].flatMap((setId) =>
      ["ピカチュウ", "ミュウ", "イーブイ", "ゼクロム"].map((name, at) => ({
        slug: `ja--${setId}-00${at + 1}`,
        language: "ja" as const,
        setId,
        collectorNumber: `00${at + 1}`,
        name,
        species: ["Pikachu", "Mew", "Eevee", "Zekrom"][at],
      })),
    ),
  );
  const products = ["Pikachu", "Mew", "Eevee", "Zekrom"].map((name, at) => listed(at + 1, name, `00${at + 1}/072`));
  const match = (known?: string) =>
    matchTcgplayerGroup({ name: "SM3+: Shining Legends" }, products, prints, (title) => title, known);
  assert.equal(match(), null);
  assert.equal(match("SM3+")?.setId, "SM3+");
  assert.equal(Object.keys(match("SM3+")!.products).length, 4);
});

test("a deck is not filed as the set whose cards it reprints when that set cannot be it", () => {
  const names = ["Pikachu", "Mew", "Eevee", "Zekrom"];
  const prints = indexPrints(
    names.map((species, at) => ({
      slug: `ja--SEK-00${at + 1}`,
      language: "ja" as const,
      setId: "SEK",
      collectorNumber: `00${at + 1}`,
      name: species,
      species,
    })),
  );
  const products = names.map((name, at) => listed(at + 1, name, `00${at + 1}/020`));
  const match = (isPossible?: (setId: string) => boolean) =>
    matchTcgplayerGroup({ name: "Battle Starter Deck" }, products, prints, (title) => title, null, isPossible)?.setId;
  assert.equal(match(), "SEK");
  assert.equal(match((setId) => setId !== "SEK"), undefined);
});

test("a card sold without a number or a rarity is still a card, and a box is not", () => {
  const facts = (name: string, value: string) => ({ productId: 1, name: "Rattata", extendedData: [{ name, value }] });
  assert.equal(everyCardOfTcgplayerGroup([facts("HP", "50")]).length, 1);
  assert.equal(everyCardOfTcgplayerGroup([facts("CardType", "Trainer")]).length, 1);
  assert.equal(everyCardOfTcgplayerGroup([facts("Description", "10 packs")]).length, 0);
});

test("a set's unrecognisable cards are replaced by the ones it is sold with, and only those", () => {
  const ours = (number: string, name: string, hasPicture: boolean) => ({
    slug: `ja--VS1-${number}`,
    language: "ja" as const,
    setId: "VS1",
    collectorNumber: number,
    name,
    hasPicture,
  });
  const prints = [ours("001", "ハヤトのピジョット", true), ours("002", "フォークナーの恐怖", false)];
  const products = [
    listed(10, "Falkner's Pidgeot", "001/141"),
    listed(11, "Falkner's Fearow", "002/141"),
    listed(12, "Falkner's Fearow (Staff Stamp)", "002/141"),
  ];
  const match = { setId: "VS1", products: {} };
  assert.deepEqual(leftoverCards(products, match, prints).map((card) => card.name), ["Falkner's Fearow"]);
  assert.deepEqual(leftoverCards(products, match, [prints[0]]), [], "a set whose cards all have pictures is left alone");

  const rows = [
    { cardId: "VS1-001", setId: "VS1", imageUrl: "https://a/1.jpg" },
    { cardId: "VS1-002", setId: "VS1", imageUrl: null },
    { cardId: soldCardId("VS1", 1234), setId: "VS1", imageUrl: "https://a/3.jpg" },
    { cardId: "neo3-001", setId: "neo3", imageUrl: null },
    { cardId: soldCardId("SV-P", 1235), setId: "SV-P", imageUrl: "https://a/4.jpg" },
    ...["001", "002", "003"].map((number) => ({ cardId: `SV-P-${number}`, setId: "SV-P", imageUrl: null })),
  ];
  assert.deepEqual(
    withoutReplacedCards(rows).map((row) => row.cardId),
    ["VS1-001", "VS1-p1234", "neo3-001", "SV-P-p1235", "SV-P-001", "SV-P-002", "SV-P-003"],
  );
});
