import { parseCardFinishId } from "@/lib/card-finish";
import { normalizePrintName, normalizePrintNumber } from "@/lib/market/market-snapshot";
import type { CardFinishId, CardLanguageCode } from "@/types/pokemon";

/**
 * Lines up TCGplayer's catalog, as published daily by https://tcgcsv.com, with
 * our own prints. A set is recognised by the cards in it, because the two name
 * their sets differently, and a product is only used when it is the ordinary
 * version of exactly one of our prints.
 */

export type TcgplayerProduct = {
  productId: number;
  name: string;
  imageUrl?: string;
  extendedData?: Array<{ name: string; value: string }>;
};

export type TcgplayerPrice = {
  productId: number;
  subTypeName: string;
  marketPrice?: number | null;
  lowPrice?: number | null;
  midPrice?: number | null;
};

export type CatalogPrint = {
  slug: string;
  language: CardLanguageCode;
  setId: string;
  collectorNumber: string;
  name: string;
  /** Japanese prints: the Pokemon named on the card, or null when no known one is. */
  species?: string | null;
  /** Japanese prints: the English name, when the printed one is known. */
  englishName?: string | null;
  hasPicture?: boolean;
};

export type GroupMatch = { setId: string; products: Record<string, string> };

/** Names the Pokemon in an English title, or null for a Trainer, Item or Energy card. */
export type SpeciesReader = (title: string) => string | null;

/** Words in brackets that only describe the ordinary card, such as "(Full Art)" or "(199)". */
const PLAIN_NOTE =
  /^(?:[a-z]{0,3}\d+[a-z]?|[a-z!?]|(?:(?:alpha|omega) - )?(?:\d+ )?(?:(?:texture|shiny|alternate) )?full art|(?:\d+ )?secret(?: rare)?|alternate art(?: secret)?|alt art|shiny|prime|special|gold|rainbow|alpha|omega|supporter|team plasma|(?:\d+ )?delta(?: species)?|legend|top|bottom|\w+ forme|professor .+|turo|sada|juniper|sycamore)$/i;
/** A version worth a different price: another foil, a stamp, or one handed out at an event. */
const SPECIAL_NOTE =
  /cosmos?|cracked|pattern|mirror|stamp|reverse|holo|staff|place|final|champion|winner|\btop\s|worlds|league|jumbo|error|metal|celebration/i;

/** Newer Energy cards are listed by the letter of their type, as in "Nitro R Energy". */
const ENERGY_LETTERS: Record<string, string> = {
  G: "Grass", R: "Fire", W: "Water", L: "Lightning", P: "Psychic", F: "Fighting", D: "Darkness", M: "Metal",
};

/** Decks, reprints and shops' own stamps reuse the numbers of the set they came from. */
const COPYING_GROUP =
  /world championship|prize pack|trick or trade|shadowless|no rarity|battle academy|deck exclusives|blister|miscellaneous|jumbo|league & championship|player placement|professor program|mega evolution energies|exclusives|countdown|holiday/i;

/** Promo groups say on every card where it was handed out, as in "(McDonald's)". */
const PROMO_GROUP = /promotional cards$/i;

/** Fewer agreeing cards than this can be a coincidence. */
const MIN_AGREED = 3;
const MIN_AGREED_SHARE = 0.5;
/** Japanese sets before 2001 have no card numbers, so many more Pokemon have to agree. */
const MIN_SPECIES_AGREED = 12;
const MIN_SPECIES_SHARE = 0.45;
/** A starter deck repeats a few cards of a set without being that set. */
const MIN_SET_SHARE = 0.12;
/** Up to this share of differing names is put down to misspelt ones in our own catalog. */
const MAX_MISNAMED_SHARE = 0.1;

type ReadProduct = {
  productId: number;
  name: string;
  title: string;
  /** Empty for Japanese cards printed without one. */
  number: string;
  isPlain: boolean;
  isSpecial: boolean;
};

function readProduct(product: TcgplayerProduct): ReadProduct | null {
  const printed = product.extendedData?.find((entry) => entry.name === "Number")?.value;
  if (!printed && !product.extendedData?.some((entry) => /^(?:Rarity|HP|Card ?Type)$/.test(entry.name))) {
    // Boxes, packs and other sealed products carry none of what is printed on a card.
    return null;
  }
  const notes = [...product.name.matchAll(/[([]([^)\]]+)[)\]]/g)].map((match) => match[1].trim());
  const title = product.name
    .replace(/\s*[([][^)\]]*[)\]]/g, "")
    .replace(/\s+-\s+(?:[A-Za-z]*\d+[A-Za-z]?(?:\s*\/\s*[A-Za-z-]*\d*)?|[A-Z]\/[A-Z]+)\s*$/, "")
    .replace(/\b([GRWLPFDM])(?= Energy$)/, (letter) => ENERGY_LETTERS[letter])
    .replace(/\s+Star$/, "")
    .trim();
  return {
    productId: product.productId,
    title,
    name: normalizePrintName(title.replace(/\s*δ\s*$/, "")),
    number: normalizePrintNumber(printed?.split("/")[0] ?? ""),
    isPlain: notes.every((note) => PLAIN_NOTE.test(note)),
    isSpecial: notes.some((note) => SPECIAL_NOTE.test(note)),
  };
}

const printName = (print: CatalogPrint) => normalizePrintName(print.name.replace(/\s*[δ☆★]\s*/g, " "));

type Prints = { sets: Map<string, CatalogPrint[]>; byNumber: Map<string, CatalogPrint[]> };

/** Prepared once per language, because every group is compared with every set. */
export function indexPrints(prints: CatalogPrint[]): Prints {
  const sets = new Map<string, CatalogPrint[]>();
  const byNumber = new Map<string, CatalogPrint[]>();
  const add = (map: Map<string, CatalogPrint[]>, key: string, print: CatalogPrint) => {
    const list = map.get(key);
    if (list) {
      list.push(print);
    } else {
      map.set(key, [print]);
    }
  };
  for (const print of prints) {
    add(sets, print.setId, print);
    add(byNumber, normalizePrintNumber(print.collectorNumber), print);
  }
  return { sets, byNumber };
}

/**
 * "same" needs evidence. A Japanese print whose name holds no known Pokemon says
 * nothing: it is a Trainer, or one of the misspelt names in the oldest sets.
 */
function compare(print: CatalogPrint, product: ReadProduct, speciesOf: SpeciesReader) {
  if (print.language === "en") {
    const name = printName(print);
    return name === product.name || (name.length > 4 && product.name.startsWith(name)) ||
      (product.name.length > 4 && name.startsWith(product.name))
      ? "same"
      : "different";
  }
  // Two Pokemon on one card can be named in either order.
  const species = product.title.includes("&") ? null : speciesOf(product.title);
  if (!species || !print.species) {
    return "unknown";
  }
  return species === print.species ? "same" : "different";
}

/** The items that are the only one in their list with that Pokemon, or that name. */
function soleBy<T>(items: T[], keyOf: (item: T) => string | null | undefined) {
  const found = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    if (key) {
      found.set(key, [...(found.get(key) ?? []), item]);
    }
  }
  return new Map([...found].flatMap(([key, list]) => (list.length === 1 ? [[key, list[0]]] : [])));
}

/** For sets printed without numbers: the Pokemon that appear on exactly one card on both sides. */
function matchBySpecies(
  cards: ReadProduct[],
  prints: Prints,
  speciesOf: SpeciesReader,
  knownSetId?: string | null,
  isPossible: (setId: string) => boolean = () => true,
): GroupMatch | null {
  const products = soleBy(cards, (card) => speciesOf(card.title));
  const ranked = [...prints.sets]
    .filter(([setId]) => isPossible(setId))
    .map(([setId, list]) => {
      const ours = soleBy(list, (print) => print.species);
      const shared = [...ours].filter(([species]) => products.has(species));
      // Measured against the larger side: a set of all 151 Pokemon holds every older one too.
      return { setId, shared, share: shared.length / Math.max(1, ours.size, products.size) };
    })
    .sort((left, right) => right.share - left.share);
  const known = ranked.find(({ setId }) => setId === knownSetId);
  const best = known ?? ranked[0];
  if (
    !best ||
    best.shared.length < MIN_SPECIES_AGREED ||
    best.share < MIN_SPECIES_SHARE ||
    (!known && best.share < 1.5 * (ranked[1]?.share ?? 0))
  ) {
    return null;
  }
  const matched = Object.fromEntries(
    best.shared.map(([species, print]) => [products.get(species)!.productId, print.slug]),
  );
  // The set is known now, so its Trainers can be told by a name that only one card has on either side.
  const used = new Set(Object.values(matched));
  const titled = soleBy(cards, (card) => card.name);
  const named = soleBy(prints.sets.get(best.setId)!, (print) => print.englishName && normalizePrintName(print.englishName));
  for (const [name, print] of named) {
    const product = titled.get(name);
    if (product && !matched[product.productId] && !used.has(print.slug)) {
      matched[product.productId] = print.slug;
    }
  }
  return { setId: best.setId, products: matched };
}

/** Our set for one TCGplayer group, and which product is which of our prints. */
export function matchTcgplayerGroup(
  group: { name: string },
  products: TcgplayerProduct[],
  prints: Prints,
  speciesOf: SpeciesReader,
  /** The set it was matched with before. Some sets are held twice, under two spellings of their id. */
  knownSetId?: string | null,
  /** Decks reprint cards of older sets, so what the cards say is not always enough. */
  isPossible: (setId: string) => boolean = () => true,
): GroupMatch | null {
  if (COPYING_GROUP.test(group.name)) {
    return null;
  }
  const cards = products.flatMap((product) => readProduct(product) ?? []);
  const isPromoGroup = PROMO_GROUP.test(group.name);
  const plain = cards.filter((card) => card.isPlain || (isPromoGroup && !card.isSpecial));
  if (plain.every((card) => !card.number)) {
    return matchBySpecies(plain, prints, speciesOf, knownSetId, isPossible);
  }

  const votes = new Map<string, { same: number; different: number }>();
  for (const card of plain) {
    for (const print of prints.byNumber.get(card.number) ?? []) {
      if (!isPossible(print.setId)) {
        continue;
      }
      const verdict = compare(print, card, speciesOf);
      if (verdict !== "unknown") {
        const vote = votes.get(print.setId) ?? { same: 0, different: 0 };
        vote[verdict] += 1;
        votes.set(print.setId, vote);
      }
    }
  }
  const ranked = [...votes].sort(
    ([leftId, left], [rightId, right]) =>
      right.same - left.same || Number(rightId === knownSetId) - Number(leftId === knownSetId),
  );
  const [best, next] = ranked;
  if (
    !best ||
    best[1].same < MIN_AGREED ||
    best[1].same < MIN_SET_SHARE * prints.sets.get(best[0])!.length ||
    best[1].same < MIN_AGREED_SHARE * (best[1].same + best[1].different) ||
    (best[1].same === next?.[1].same && best[0] !== knownSetId)
  ) {
    return null;
  }

  const setId = best[0];
  const inSet = new Map<string, CatalogPrint[]>();
  for (const print of prints.sets.get(setId) ?? []) {
    const number = normalizePrintNumber(print.collectorNumber);
    inSet.set(number, [...(inSet.get(number) ?? []), print]);
  }
  const numbered = new Map<string, ReadProduct[]>();
  for (const card of cards.filter((entry) => !entry.isSpecial)) {
    numbered.set(card.number, [...(numbered.get(card.number) ?? []), card]);
  }
  // A Trainer in a Japanese set can only be told by its number, so the set has to be numbered alike.
  const isNumberedAlike = best[1].different <= best[1].same * MAX_MISNAMED_SHARE;

  const matched: Record<string, string> = {};
  for (const [number, listed] of numbered) {
    // Some cards were only ever sold one way, such as a prerelease promo, and are listed as that.
    const ordinary = listed.filter((card) => card.isPlain);
    const candidates = ordinary.length ? ordinary : listed;
    for (const print of inSet.get(number) ?? []) {
      const same = candidates.filter((card) => compare(print, card, speciesOf) === "same");
      const usable =
        same.length || !isNumberedAlike
          ? same
          : candidates.filter((card) => compare(print, card, speciesOf) === "unknown");
      if (usable.length === 1 && !matched[usable[0].productId]) {
        matched[usable[0].productId] = print.slug;
      }
    }
  }
  return Object.keys(matched).length ? { setId, products: matched } : null;
}

/** The set code in front of a Japanese group's name: "S6a: Eevee Heroes" is set `S6a`. */
export function groupSetCode(name: string) {
  const code =
    name.match(/^([A-Za-z0-9.+-]+)\s*:/)?.[1] ?? name.match(/^([A-Za-z]+-P) Promotional/)?.[1];
  // Printed with a small letter, filed with a capital one.
  return code?.replace(/^(?:sm|s|m)(?=[A-Z\d])/, (letters) => letters.toUpperCase()) ?? null;
}

/** The set's name without its code or punctuation, to compare with our own name for it. */
export function plainSetName(name: string) {
  return name
    .toLowerCase()
    .replace(/^[a-z0-9.+-]+\s*:/, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** A picture large enough for the card page. Lists ask for a smaller one, see `listCardImageSrc`. */
export function tcgplayerPicture(product: TcgplayerProduct) {
  return product.imageUrl?.replace(/_200w\.jpg$/, "_in_1000x1000.jpg") ?? "";
}

export type ListedCard = {
  productId: number;
  /** As printed, before the slash: `048`. Empty for a card without one. */
  number: string;
  /** What is printed after the slash, when that is a count. */
  printedTotal?: number | null;
  name: string;
  rarity: string;
  supertype: string;
  picture: string;
};

/** The ordinary cards of a group, for a set no card catalog lists. Numbers sold as several cards are left out. */
export function cardsOfTcgplayerGroup(products: TcgplayerProduct[]): ListedCard[] {
  const byNumber = new Map<string, ListedCard[]>();
  for (const product of products) {
    const card = readProduct(product);
    const facts = new Map(product.extendedData?.map(({ name, value }) => [name, value]));
    const number = facts.get("Number")?.split("/")[0].trim();
    if (!card?.isPlain || card.isSpecial || !number) {
      continue;
    }
    const isEnergy = /energy/i.test(facts.get("CardType") ?? "") || / Energy$/.test(card.title);
    byNumber.set(number, [
      ...(byNumber.get(number) ?? []),
      {
        productId: card.productId,
        number,
        name: card.title,
        rarity: facts.get("Rarity") ?? "",
        supertype: facts.has("HP") ? "Pokemon" : isEnergy ? "Energy" : "Trainer",
        picture: tcgplayerPicture(product),
      },
    ]);
  }
  return [...byNumber.values()].flatMap((cards) => (cards.length === 1 ? cards : []));
}

/** The set id of a TCGplayer group that is a set of its own here, because no card catalog lists its cards. */
export const ownGroupSetId = (groupId: number) => `tcg${groupId}`;
export const isOwnGroupSet = (setId: string) => /^tcg\d+$/.test(setId);

/** Decks, stamped reprints and oversized cards: worth finding, but never before the card they copy. */
export const isCopy = (setName: string, cardName: string) =>
  (/miscellaneous|exclusives/i.test(setName) && /[([]/.test(cardName)) ||
  /world championship|prize pack|trick or trade|battle academy|deck exclusives|blister|jumbo|league|professor program|trainer kit|training kit|half deck|constructed/i.test(setName);

/** TCGplayer writes "None" for cards printed without a rarity mark. */
export const listedRarity = (rarity: string | undefined) => (!rarity || /^(?:none|unconfirmed)$/i.test(rarity) ? "" : rarity);

/**
 * Every card of a group, stamped and special versions included, each named as
 * it is sold: "Machamp (Cosmos Holo)". Boxes and code cards are left out.
 */
export function everyCardOfTcgplayerGroup(products: TcgplayerProduct[]): ListedCard[] {
  return products.flatMap((product) => {
    const card = readProduct(product);
    const facts = new Map(product.extendedData?.map(({ name, value }) => [name, value]));
    const rarity = facts.get("Rarity") ?? "";
    if (!card || rarity === "Code Card") {
      return [];
    }
    const [number, total] = (facts.get("Number") ?? "").split("/").map((part) => part.trim());
    const isEnergy = /energy/i.test(facts.get("CardType") ?? facts.get("Card Type") ?? "") || / Energy$/.test(card.title);
    return {
      productId: card.productId,
      number,
      printedTotal: /^\d+$/.test(total ?? "") ? Number(total) : null,
      name: product.name
        .replace(/\s+-\s+(?:[A-Za-z]*\d+[A-Za-z]?\s*\/\s*[A-Za-z-]*\d*|[A-Za-z]*0\d+[A-Za-z]?)(?=\s*(?:[([]|$))/, "")
        .replace(/\s+\d+\/\d+(?=\s*(?:[([]|$))/, "")
        .replace(/\s+/g, " ")
        .trim(),
      rarity: listedRarity(rarity),
      supertype: facts.has("HP") ? "Pokemon" : isEnergy ? "Energy" : "Trainer",
      picture: tcgplayerPicture(product),
    };
  });
}

const SOLD_CARD = /-p\d{4,}$/;
/** Our id for a card of one of our sets that only TCGplayer tells us about. */
export const soldCardId = (setId: string, productId: number) => `${setId}-p${productId}`;
export const isSoldCardId = (cardId: string) => SOLD_CARD.test(cardId);

/**
 * The cards of a matched Japanese group that none of our prints could be shown
 * to be. Our oldest sets hold some under names translated word by word, without
 * a picture, which no card can be recognised by.
 */
export function leftoverCards(products: TcgplayerProduct[], match: GroupMatch, prints: CatalogPrint[]): ListedCard[] {
  const matched = new Set(Object.values(match.products));
  const isKnown = (print: CatalogPrint) => print.hasPicture || matched.has(print.slug);
  if (prints.every(isKnown)) {
    return [];
  }
  const numbers = new Set(prints.filter(isKnown).map((print) => normalizePrintNumber(print.collectorNumber)));
  const left = products.filter((product) => {
    const card = readProduct(product);
    return card && !match.products[product.productId] && !card.isSpecial && !(card.number && numbers.has(card.number));
  });
  return everyCardOfTcgplayerGroup(left);
}

/**
 * Leaves out what `leftoverCards` stands in for: our own cards of such a set
 * that have no picture. Not in sets where it stands in for only a few of them.
 */
export function withoutReplacedCards<T extends { cardId: string; setId: string; imageUrl: string | null }>(rows: T[]): T[] {
  const lacksPicture = (row: T) => !row.imageUrl || row.imageUrl === "/icon.svg";
  const counts = new Map<string, number>();
  for (const row of rows) {
    const change = isSoldCardId(row.cardId) ? 2 : lacksPicture(row) ? -1 : 0;
    counts.set(row.setId, (counts.get(row.setId) ?? 0) + change);
  }
  const replaced = new Set(rows.filter((row) => isSoldCardId(row.cardId) && counts.get(row.setId)! >= 0).map((row) => row.setId));
  return rows.filter((row) => !lacksPicture(row) || !replaced.has(row.setId));
}

export type FinishPrices = Partial<Record<CardFinishId, number>>;

/** Market prices per product and finish, in dollars. */
/** One seller can ask for anything, so above this a second one has to be selling the card too. */
const LONE_ASK_USD = 25;

/**
 * What the cheapest seller asks, for products that have not sold lately and so
 * have no market price in any finish.
 */
export function readTcgplayerAsks(rows: TcgplayerPrice[]): Map<number, FinishPrices> {
  const sold = new Set(rows.filter((row) => (row.marketPrice ?? 0) > 0).map((row) => row.productId));
  const asks = new Map<number, FinishPrices>();
  for (const row of rows) {
    const finish = parseCardFinishId(row.subTypeName);
    const low = row.lowPrice ?? 0;
    const hasSeveralSellers = (row.midPrice ?? 0) > low;
    if (finish && low > 0 && !sold.has(row.productId) && (low <= LONE_ASK_USD || hasSeveralSellers)) {
      asks.set(row.productId, { ...asks.get(row.productId), [finish]: low });
    }
  }
  return asks;
}

export function readTcgplayerPrices(rows: TcgplayerPrice[]): Map<number, FinishPrices> {
  const prices = new Map<number, FinishPrices>();
  for (const row of rows) {
    const finish = parseCardFinishId(row.subTypeName);
    if (finish && typeof row.marketPrice === "number" && row.marketPrice > 0) {
      prices.set(row.productId, { ...prices.get(row.productId), [finish]: row.marketPrice });
    }
  }
  return prices;
}
