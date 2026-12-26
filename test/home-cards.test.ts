import assert from "node:assert/strict";
import test from "node:test";

import { cardSlugFromParam } from "../src/lib/card-slug-param";
import { HOME_FAN, HOME_RING, homeCardPicture } from "../src/data/home-cards";

test("the home page line-up is fixed, complete and free of repeats", () => {
  assert.equal(HOME_FAN.length, 5);
  assert.equal(HOME_RING.length, 24);

  const all = [...HOME_FAN, ...HOME_RING];
  assert.equal(new Set(all.map((card) => card.slug)).size, all.length);
  for (const card of all) {
    assert.match(card.slug, /^[a-z0-9]+-[A-Za-z0-9]+$/);
    assert.ok(card.name && card.set && card.glow, card.slug);
    assert.match(homeCardPicture(card, "small"), /^https:\/\/images\.pokemontcg\.io\/[^/]+\/[^/]+\.png$/);
  }
});

test("a card address works with its plus sign written either way", () => {
  assert.equal(cardSlugFromParam("ja--SM5%2B-054"), "ja--SM5+-054");
  assert.equal(cardSlugFromParam("ja--SM5+-054"), "ja--SM5+-054");
  // Not valid encoding, so it is left alone instead of failing the page.
  assert.equal(cardSlugFromParam("base1-4%"), "base1-4%");
});
