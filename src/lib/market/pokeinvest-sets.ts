/**
 * Which of our sets PokeInvest sells whole, and what is worth buying with a
 * month's calls. A set costs one call per 10 cards, reverse holos and boxes
 * included, so it only pays when enough of its cards are wanted. Otherwise the
 * wanted cards are asked for one by one.
 */

/** Cards in one TCGplayer group, and those worth grading that have no recent slab prices. */
export type SetNeed = {
  name: string;
  language: "en" | "ja";
  cards: number;
  wanted: Array<{ slug: string; productId: number; priceUsd: number }>;
};

/** `set` is PokeInvest's name for it. Cards are bought singly when it is null. */
export type SlabPurchase =
  | { set: string; calls: number; wanted: string[] }
  | { set: null; calls: 1; slug: string; productId: number };

/** Our groups are named "SWSH07: Evolving Skies", "SM - Team Up" or "EX Dragon". */
function setKeys(name: string) {
  const bare = name.replace(/^[a-z0-9.&]+(?:\s*:\s*|\s+-\s+)/i, "");
  // A subset such as "Hidden Fates: Shiny Vault" is sold with the set it belongs to.
  return [name, bare, bare.split(":")[0], bare.split(":").at(-1)!].map(setKey).filter(Boolean);
}

export function setKey(name: string) {
  const words = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\b(?:pokemon|japanese|the|and|vs)\b/g, " ")
    .replace(/^\s*ex\s+|\s+ex\s*$/g, " ")
    .replace(/(\S.*)\s+base set\s*$/, "$1");
  // The Japanese set "VS" is nothing but a word left out above.
  return words.replace(/\s+/g, "") || name.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** PokeInvest's names for sets whose name here is another translation, or not in English. */
const LISTED_NAMES: Record<string, string> = {
  ADV1: "EX Ruby & Sapphire Expansion Pack",
  BW2: "Red Collection",
  BW4: "Dark Rush",
  BW7: "Plasma Gale",
  BW8a: "Spiral Force",
  BW9: "Megalo Cannon",
  CP1: "Double Crisis",
  CP5: "Dream Shine Collection",
  E1: "Expedition Expansion Pack",
  PCG6: "Holon Research",
  S2: "Rebel Clash",
  S3a: "Legendary Heartbeat",
  S4a: "Shiny Star V",
  S5a: "Matchless Fighter",
  "S8a-P": "25th Anniversary Promo",
  SM11: "Miracle Twins",
  SM12a: "Tag All Stars",
  "SM1+": "Strength Expansion Pack Sun & Moon",
  SM3H: "Battle Rainbow",
  SMD: "Ash vs Rocket Deck Kit",
  SV2a: "Scarlet & Violet 151",
  VS1: "VS",
  XY7: "Bandit Ring",
  tcg23803: "ex Starter Decks",
  tcg23817: "Classic Blastoise",
  tcg23818: "Classic Charizard",
  tcg23819: "Classic Venusaur",
  tcg23865: "Sword & Shield Family",
  tcg23973: "Space-Time",
  xy0: "Kalos Starter",
};

/** Cards we file as a set of their own, which PokeInvest lists in the set they were sold with. */
const SUBSET = /[\s:]+(?:shiny vault|trainer gallery|galarian gallery|classic collection)$/i;

/** What PokeInvest calls one of our sets, as far as that is known. Every series' promos are one set there. */
export function listedSetName({ setId, setEnglishName = "" }: { setId?: string; setEnglishName?: string }) {
  const listed = LISTED_NAMES[setId ?? ""];
  if (listed) {
    return listed;
  }
  if (isPromoSet({ setId, setEnglishName })) {
    return "Promo";
  }
  return setEnglishName
    .replace(/^Japanese\s+/i, "")
    .replace(SUBSET, "")
    .replace(/^McDonald[’']s (?:Collection|Promos) (?=\d{4}$)/i, "McDonalds ")
    .replace(/^.*\bTrainer Kit:\s*/i, "");
}

/** Our sets PokeInvest files under "Promo": the Black Star promos and Japan's "XY-P" kind. */
export function isPromoSet({ setId = "", setEnglishName = "" }: { setId?: string; setEnglishName?: string }) {
  return /\bblack star promos\b/i.test(setEnglishName) || /^[A-Z]+[a-z]?-P$/.test(setId);
}

const callsForSet = (cards: number) => Math.ceil(cards / 10);

/**
 * The best use of calls first: sets by how many wanted cards each call brings,
 * then the most valuable of the remaining cards. PokeInvest's list leaves out
 * Japanese sets, whose size is taken from ours.
 */
export function planPurchases(
  needs: SetNeed[],
  listed: Record<string, { count: number }>,
): SlabPurchase[] {
  const english = new Map(
    Object.entries(listed)
      .filter(([name]) => !/\b(?:Japanese|Chinese|Korean)\b/.test(name))
      .map(([name, { count }]) => [setKey(name), { name, count }]),
  );
  const sets = new Map<string, { set: string; calls: number; wanted: SetNeed["wanted"] }>();
  const singles: SetNeed["wanted"] = [];
  for (const need of needs) {
    const found = setKeys(need.name).map((key) => english.get(key)).find(Boolean);
    const set =
      need.language === "ja"
        ? { name: `Japanese ${need.name.replace(/^[a-z0-9.&]+\s*:\s*/i, "")}`, count: need.cards }
        : found;
    if (!set) {
      singles.push(...need.wanted);
      continue;
    }
    const entry = sets.get(set.name) ?? { set: set.name, calls: callsForSet(set.count), wanted: [] };
    entry.wanted.push(...need.wanted);
    sets.set(set.name, entry);
  }

  const whole: Array<Extract<SlabPurchase, { set: string }>> = [];
  for (const { set, calls, wanted } of sets.values()) {
    if (wanted.length > calls) {
      whole.push({ set, calls, wanted: wanted.map((card) => card.slug) });
    } else {
      singles.push(...wanted);
    }
  }
  return [
    ...whole.sort((left, right) => right.wanted.length / right.calls - left.wanted.length / left.calls),
    ...singles
      .sort((left, right) => right.priceUsd - left.priceUsd)
      .map(({ slug, productId }) => ({ set: null, calls: 1 as const, slug, productId })),
  ];
}
