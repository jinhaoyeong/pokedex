import type {
  CardEditionFilter,
  CardFinishId,
  CardFinishMarket,
  LiveSearchResponse,
  SaleRecord,
  SearchResult,
  TcgCard,
} from "@/types/pokemon";

type PriceBucket = {
  market?: number | null;
  mid?: number | null;
  low?: number | null;
  marketPrice?: number | null;
  midPrice?: number | null;
  lowPrice?: number | null;
};

const FINISH_META: Record<CardFinishId, { label: string; shortLabel: string }> = {
  normal: { label: "Non-holo", shortLabel: "Non-holo" },
  holofoil: { label: "Holo", shortLabel: "Holo" },
  reverseHolofoil: { label: "Reverse holo", shortLabel: "Reverse" },
  unlimitedHolofoil: { label: "Unlimited holo", shortLabel: "Unlimited" },
  firstEditionHolofoil: { label: "1st Edition holo", shortLabel: "1st Ed holo" },
  firstEditionNormal: { label: "1st Edition non-holo", shortLabel: "1st Ed" },
};

const BUCKET_TO_FINISH: Record<string, CardFinishId> = {
  normal: "normal",
  unlimited: "normal",
  unlimitednormal: "normal",
  holofoil: "holofoil",
  holo: "holofoil",
  holofoilunlimited: "unlimitedHolofoil",
  unlimitedholofoil: "unlimitedHolofoil",
  reverseholofoil: "reverseHolofoil",
  reverse: "reverseHolofoil",
  reverseholo: "reverseHolofoil",
  "1steditionholofoil": "firstEditionHolofoil",
  firsteditionholofoil: "firstEditionHolofoil",
  "1stedition": "firstEditionHolofoil",
  firstedition: "firstEditionHolofoil",
  "1steditionnormal": "firstEditionNormal",
  firsteditionnormal: "firstEditionNormal",
};

const TCGDEX_VARIANT_TO_FINISH: Record<string, CardFinishId> = {
  normal: "normal",
  holo: "holofoil",
  reverse: "reverseHolofoil",
  firstedition: "firstEditionHolofoil",
};

const HOLO_RARITY =
  /\b(holo|holofoil|ultra rare|secret rare|illustration rare|special illustration|hyper rare|rainbow rare|gold rare|full art|alternate art|gx|vmax|vstar|\bv\b|ex|tag team)\b/i;

/**
 * The only rarities ever sold in more than one finish. Everything above them (AR,
 * SAR, SIR, SR, UR, full arts, ex, V...) comes one way, whatever a catalog calls it.
 */
const SEVERAL_FINISHES_RARITY = /^(?:c|u|r|common|uncommon|rare|rare holo|holo rare)$|\bpromo\b/i;
const UNKNOWN_RARITY = /^(?:|-|none|unknown|localized release)$/i;

const INHERENT_HOLO_NAME =
  /\b(ex|gx|vmax|vstar|v-union|\bv\b|mega|full art|illustration rare|special illustration|secret rare|hyper rare|rainbow rare|gold rare|alternate art|sir|sar|ur)\b/i;

const REVERSE_SALE = /\breverse(?:\s|-)?holo(?:foil)?\b|\breverse\s+h\b|\brh\b/i;
const HOLO_SALE = /\bholo(?:foil)?\b|\bfoil\b/i;
const FIRST_EDITION_SALE = /\b1st(?:\s|-)?ed(?:ition)?\b|\bfirst\s+edition\b/i;

export const CARD_FINISH_ORDER: CardFinishId[] = [
  "normal",
  "holofoil",
  "reverseHolofoil",
  "unlimitedHolofoil",
  "firstEditionHolofoil",
  "firstEditionNormal",
];

/** English WOTC / e-Card expansions that printed both Unlimited and 1st Edition. */
const FIRST_EDITION_SET_IDS = new Set([
  "base1",
  "base2",
  "jungle",
  "base3",
  "fossil",
  "base5",
  "teamrocket",
  "gym1",
  "gym2",
  "neo1",
  "neo2",
  "neo3",
  "neo4",
]);

// English 1st Editions ended with Neo Destiny. The e-Card sets had them in Japan only.
const NO_FIRST_EDITION_SET_IDS = new Set(["base4", "base6", "lc", "ecard1", "ecard2", "ecard3"]);

/** Later sets named after Team Rocket, which are not the Team Rocket set of 2000. */
const LATER_TEAM_ROCKET_SETS = /\bteam rocket returns\b|\bglory of team rocket\b|\bdestined rivals\b/i;

export function setHasFirstEditionPrints(card: {
  setId?: string | null;
  setCode?: string | null;
  setName?: string | null;
  setEnglishName?: string | null;
}) {
  const id = (card.setId || card.setCode || "").trim().toLowerCase();
  if (id && NO_FIRST_EDITION_SET_IDS.has(id)) {
    return false;
  }
  if (id && FIRST_EDITION_SET_IDS.has(id)) {
    return true;
  }

  const name = `${card.setEnglishName ?? ""} ${card.setName ?? ""}`.replace(/\s+/g, " ").trim();
  if (
    /\bbase set\s*2\b/i.test(name) ||
    /\blegendary collection\b/i.test(name) ||
    LATER_TEAM_ROCKET_SETS.test(name)
  ) {
    return false;
  }

  return (
    /\b(jungle|fossil|team rocket|gym heroes|gym challenge|neo (genesis|discovery|revelation|destiny)|expedition(?: base set)?|aquapolis|skyridge)\b/i.test(
      name,
    ) ||
    /\bbase set\b/i.test(name) ||
    /^base$/i.test((card.setName ?? "").trim())
  );
}

function firstEditionCounterpartId(markets: CardFinishMarket[]): CardFinishId | null {
  if (
    markets.some(
      (market) => market.id === "firstEditionHolofoil" || market.id === "firstEditionNormal",
    )
  ) {
    return null;
  }

  if (markets.some((market) => market.id === "holofoil" || market.id === "unlimitedHolofoil")) {
    return "firstEditionHolofoil";
  }

  if (markets.some((market) => market.id === "normal")) {
    return "firstEditionNormal";
  }

  return null;
}

function positivePrice(value?: number | null) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function bucketMarketUsd(bucket: PriceBucket) {
  return (
    positivePrice(bucket.market) ||
    positivePrice(bucket.marketPrice) ||
    positivePrice(bucket.mid) ||
    positivePrice(bucket.midPrice) ||
    positivePrice(bucket.low) ||
    positivePrice(bucket.lowPrice)
  );
}

function normalizeBucketKey(key: string) {
  return key.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

export function finishLabel(id: CardFinishId) {
  return FINISH_META[id].label;
}

export function finishShortLabel(id: CardFinishId) {
  return FINISH_META[id].shortLabel;
}

export function parseCardFinishId(value?: string | null): CardFinishId | null {
  if (!value) {
    return null;
  }

  if (value in FINISH_META) {
    return value as CardFinishId;
  }

  return BUCKET_TO_FINISH[normalizeBucketKey(value)] ?? null;
}

export function finishContextText(rarity?: string | null, name?: string | null) {
  return [rarity, name].filter(Boolean).join(" ");
}

/** Catalogs that do not know a rarity still fill the field in. */
export function isKnownRarity(rarity?: string | null) {
  return !UNKNOWN_RARITY.test(rarity?.trim() ?? "");
}

/** Only printed one way, always with foil, so there is no finish to choose. */
export function isInherentHoloPrint(rarity?: string | null, name?: string | null) {
  const known = rarity?.trim() ?? "";
  if (isKnownRarity(known) && !SEVERAL_FINISHES_RARITY.test(known)) {
    return true;
  }
  // "Mega Turbo" is an ordinary uncommon.
  return !/^(?:c|u|common|uncommon)$/i.test(known) && INHERENT_HOLO_NAME.test(name ?? "");
}

export function standardFinishesForRarity(
  rarity?: string | null,
  name?: string | null,
): CardFinishId[] {
  const text = finishContextText(rarity, name);

  if (/\b1st(?:\s|-)?ed/i.test(text) || /\bfirst edition\b/i.test(text)) {
    return HOLO_RARITY.test(text) || INHERENT_HOLO_NAME.test(name ?? "")
      ? ["firstEditionHolofoil"]
      : ["firstEditionNormal", "firstEditionHolofoil"];
  }

  if (isInherentHoloPrint(rarity, name) || /\bpromo\b/i.test(text)) {
    return ["holofoil"];
  }

  if (/rare holo/i.test(text) || HOLO_RARITY.test(text)) {
    return ["holofoil", "reverseHolofoil"];
  }

  if (/\b(common|uncommon)\b/i.test(text)) {
    return ["normal", "reverseHolofoil"];
  }

  return ["normal", "holofoil", "reverseHolofoil"];
}

export function inferPrimaryFinish(
  rarity?: string | null,
  available: CardFinishId[] = [],
  name?: string | null,
): CardFinishId {
  const unique = [...new Set(available)];

  if (unique.length === 1) {
    return unique[0];
  }

  const has = (id: CardFinishId) => unique.includes(id);

  if (/\b1st(?:\s|-)?ed/i.test(rarity ?? "") || /\bfirst edition\b/i.test(rarity ?? "")) {
    if (has("firstEditionHolofoil")) return "firstEditionHolofoil";
    if (has("firstEditionNormal")) return "firstEditionNormal";
  }

  if (isInherentHoloPrint(rarity, name)) {
    if (has("holofoil")) return "holofoil";
    if (has("unlimitedHolofoil")) return "unlimitedHolofoil";
    if (!unique.length) return "holofoil";
  }

  // A Rare Holo also sold without foil comes from a theme deck. The holo is the card itself.
  if (/\bholo\b/i.test(rarity ?? "") && has("holofoil")) return "holofoil";
  if (has("normal")) return "normal";
  if (has("holofoil")) return "holofoil";
  if (unique[0]) return unique[0];
  if (/\b(common|uncommon)\b/i.test(rarity ?? "")) return "normal";
  return "holofoil";
}

export function shouldShowFinishSwitcher(
  card: Pick<TcgCard, "finishMarkets" | "rarity" | "name" | "englishName"> &
    Partial<Pick<TcgCard, "setId" | "setCode" | "setName" | "setEnglishName">>,
) {
  const finishes = card.finishMarkets ?? [];
  if (isInherentHoloPrint(card.rarity, card.englishName ?? card.name)) {
    // Shining cards of 2001 and 2002 are the exception: they have a 1st Edition.
    return (
      setHasFirstEditionPrints(card) &&
      finishes.some((market) => isFirstEditionFinish(market.id) && market.ungradedUsd > 0) &&
      finishes.length > 1
    );
  }

  return finishes.length > 1;
}

/** One finish as the page and tiles list it. */
export function finishMarket(id: CardFinishId, ungradedUsd: number): CardFinishMarket {
  return { id, ...FINISH_META[id], ungradedUsd };
}

/** Sets with a 1st Edition call their ordinary holo "unlimited". */
export function isSameFinish(left?: CardFinishId | null, right?: CardFinishId | null) {
  const plain = (id?: CardFinishId | null) => (id === "unlimitedHolofoil" ? "holofoil" : id);
  return plain(left) === plain(right);
}

/**
 * Finishes that grading companies and marketplaces list as a card of their own.
 * The ordinary print, holo or not, is simply the card.
 */
export function finishListing(id?: CardFinishId | null): "ordinary" | "reverse" | "first" {
  return id === "reverseHolofoil" ? "reverse" : isFirstEditionFinish(id) ? "first" : "ordinary";
}

const LISTING_SUFFIX = { ordinary: "", reverse: "-reverse-holo", first: "-1st-edition" };

/** Where a finish keeps its own stored prices: beside the card, under a longer name. */
export function finishSlug(slug: string, finish?: CardFinishId | null) {
  const suffix = LISTING_SUFFIX[finishListing(finish)];
  return suffix && !slug.endsWith(suffix) ? `${slug}${suffix}` : slug;
}

/** The card a stored name belongs to, and the finish it names. */
export function splitFinishSlug(slug: string): { slug: string; finish: CardFinishId | null } {
  if (slug.endsWith(LISTING_SUFFIX.reverse)) {
    return { slug: slug.slice(0, -LISTING_SUFFIX.reverse.length), finish: "reverseHolofoil" };
  }
  const { baseId, finish } = splitEditionCardId(slug);
  return { slug: baseId, finish };
}

export function extractFinishMarketsFromPriceMap(
  priceMap?: Record<string, PriceBucket | null | undefined> | null,
): CardFinishMarket[] {
  if (!priceMap) {
    return [];
  }

  const byFinish = new Map<CardFinishId, number>();

  for (const [key, bucket] of Object.entries(priceMap)) {
    if (!bucket || typeof bucket !== "object") {
      continue;
    }

    const finish = BUCKET_TO_FINISH[normalizeBucketKey(key)];
    if (!finish) {
      continue;
    }

    const value = bucketMarketUsd(bucket);
    const current = byFinish.get(finish) ?? 0;
    if (value > current) {
      byFinish.set(finish, value);
    } else if (!byFinish.has(finish)) {
      byFinish.set(finish, 0);
    }
  }

  return CARD_FINISH_ORDER.filter((id) => byFinish.has(id)).map((id) => ({
    id,
    ...FINISH_META[id],
    ungradedUsd: byFinish.get(id) ?? 0,
  }));
}

export function extractFinishIdsFromTcgdexVariants(
  variants?: Record<string, boolean> | null,
): CardFinishId[] {
  if (!variants) {
    return [];
  }

  return Object.entries(variants)
    .filter(([, enabled]) => enabled)
    .map(([key]) => TCGDEX_VARIANT_TO_FINISH[normalizeBucketKey(key)])
    .filter((id): id is CardFinishId => Boolean(id));
}

export function mergeFinishMarkets(
  priced: CardFinishMarket[],
  variantIds: CardFinishId[] = [],
): CardFinishMarket[] {
  const byFinish = new Map(priced.map((market) => [market.id, market]));

  for (const id of variantIds) {
    if (!byFinish.has(id)) {
      byFinish.set(id, { id, ...FINISH_META[id], ungradedUsd: 0 });
    }
  }

  return CARD_FINISH_ORDER.filter((id) => byFinish.has(id)).map((id) => byFinish.get(id)!);
}

export function attachFinishMarketsToCard(
  card: TcgCard,
  options: {
    priceMap?: Record<string, PriceBucket | null | undefined> | null;
    variantIds?: CardFinishId[];
  } = {},
): TcgCard {
  const priced = extractFinishMarketsFromPriceMap(options.priceMap);
  const variantIds = options.variantIds ?? [];
  const cardName = card.englishName ?? card.name;
  const inherentHolo = isInherentHoloPrint(card.rarity, cardName);
  const specialized =
    card.id.endsWith("-1st-edition") ||
    card.slug.endsWith("-1st-edition") ||
    card.id.endsWith("-unlimited") ||
    card.slug.endsWith("-unlimited");
  const existingIds = (card.finishMarkets ?? []).map((market) => market.id);
  const allowed = inherentHolo
    ? (["holofoil"] as CardFinishId[])
    : specialized && existingIds.length
      ? existingIds
      : priced.length || variantIds.length
        ? variantIds
        : standardFinishesForRarity(card.rarity, cardName);
  const finishMarkets = mergeFinishMarkets(
    inherentHolo
      ? priced.filter((market) => market.id === "holofoil" || market.id === "unlimitedHolofoil")
      : priced,
    allowed,
  );
  const firstEditionId =
    !inherentHolo && setHasFirstEditionPrints(card)
      ? firstEditionCounterpartId(finishMarkets)
      : null;
  const editionMarkets = firstEditionId
    ? mergeFinishMarkets(finishMarkets, [firstEditionId])
    : finishMarkets;
  const finish =
    card.finish && editionMarkets.some((market) => market.id === card.finish)
      ? card.finish
      : inferPrimaryFinish(
          card.rarity,
          editionMarkets.map((market) => market.id),
          cardName,
        );
  const headlineUsd = card.marketPriceUsd > 0 ? card.marketPriceUsd : 0;
  const pricedFinishMarkets = editionMarkets.map((market) => {
    if (
      market.id === finish &&
      !(market.ungradedUsd > 0) &&
      headlineUsd > 0 &&
      !isFirstEditionFinish(market.id)
    ) {
      return { ...market, ungradedUsd: headlineUsd };
    }
    return market;
  });
  const selectedPriced = pricedFinishMarkets.find((market) => market.id === finish);
  const ungradedUsd =
    selectedPriced && selectedPriced.ungradedUsd > 0
      ? selectedPriced.ungradedUsd
      : specialized
        ? 0
        : card.marketPriceUsd;

  return {
    ...card,
    finish,
    finishMarkets: pricedFinishMarkets,
    marketPriceUsd: ungradedUsd > 0 ? ungradedUsd : specialized ? 0 : card.marketPriceUsd,
  };
}

export function catalogProviderCardId(cardId?: string | null) {
  const clean = cardId?.trim();
  if (!clean) {
    return "";
  }

  return splitEditionCardId(clean).baseId;
}

export function selectFinishMarketUsd(
  priceMap?: Record<string, PriceBucket | null | undefined> | null,
  finish?: CardFinishId | null,
) {
  const markets = extractFinishMarketsFromPriceMap(priceMap);
  if (!markets.length) {
    return 0;
  }

  if (finish) {
    const direct = markets.find((market) => market.id === finish)?.ungradedUsd ?? 0;
    if (direct > 0) {
      return direct;
    }

    // TCGPlayer files Unlimited holo as `holofoil`, not `unlimitedHolofoil`.
    if (finish === "unlimitedHolofoil") {
      return markets.find((market) => market.id === "holofoil")?.ungradedUsd ?? 0;
    }
    if (finish === "holofoil") {
      return markets.find((market) => market.id === "unlimitedHolofoil")?.ungradedUsd ?? 0;
    }

    return 0;
  }

  const preferred =
    markets.find((market) => market.id === "holofoil") ??
    markets.find((market) => market.id === "unlimitedHolofoil") ??
    markets.find((market) => market.id === "normal");
  return preferred?.ungradedUsd ?? 0;
}

/**
 * The card as the page should show it for a finish. When that is the finish the
 * card already has, its slab prices, population and sales are for this very print
 * and stay; dropping them left every page with only a raw price until a second
 * request brought them back.
 */
export function showCardFinish(card: TcgCard, finish: CardFinishId): TcgCard {
  const own =
    card.finish ??
    inferPrimaryFinish(
      card.rarity,
      (card.finishMarkets ?? []).map((market) => market.id),
      card.englishName ?? card.name,
    );
  const listed = card.finishMarkets?.find((market) => market.id === finish);
  // A 1st Edition print must never inherit the Unlimited price or its slabs.
  const priceIsAnotherPrints =
    isFirstEditionFinish(finish) && Boolean(listed) && listed?.ungradedUsd !== card.marketPriceUsd;
  // What is known about every finish is for the switcher, not for the card shown.
  const finishMarkets = card.finishMarkets?.map(({ id, label, shortLabel, ungradedUsd }) => ({
    id,
    label,
    shortLabel,
    ungradedUsd,
  }));
  if (own !== finish && listed?.market) {
    return { ...applySelectedFinish(card, finish), ...listed.market, finish, finishMarkets };
  }
  if (own !== finish || priceIsAnotherPrints) {
    return applySelectedFinish({ ...card, finishMarkets }, finish);
  }
  return finishMarkets?.length
    ? { ...card, finish, finishMarkets }
    : {
        ...card,
        finish,
        finishMarkets: [{ id: finish, ...FINISH_META[finish], ungradedUsd: card.marketPriceUsd }],
      };
}

export function applySelectedFinish(card: TcgCard, finish: CardFinishId): TcgCard {
  const markets = card.finishMarkets?.length
    ? card.finishMarkets
    : [{ id: finish, ...FINISH_META[finish], ungradedUsd: card.marketPriceUsd }];
  const selected = markets.find((market) => market.id === finish) ?? markets[0];
  const ungradedUsd = selected && selected.ungradedUsd > 0 ? selected.ungradedUsd : 0;
  const existingUngraded = card.gradedPrices.find((price) => price.grade === "Ungraded");
  // PSA 9/10 on the shared card are the headline (usually Unlimited) finish.
  // Keep only the ungraded row here; edition-specific slabs are applied after
  // expansion from that finish's PriceCharting guide row.
  const nextUngraded = existingUngraded
    ? [{ ...existingUngraded, value: ungradedUsd }]
    : [{ grade: "Ungraded", value: ungradedUsd, populationCount: 0 }];

  const productUrl = card.marketIdentity?.priceChartingProductUrl ?? "";
  const identityMatchesFinish =
    !productUrl || productUrlMatchesFinish(productUrl, finish, card.rarity);
  const marketIdentity = card.marketIdentity
    ? {
        ...card.marketIdentity,
        priceChartingProductUrl: identityMatchesFinish
          ? card.marketIdentity.priceChartingProductUrl
          : null,
        priceChartingProductId: identityMatchesFinish
          ? card.marketIdentity.priceChartingProductId
          : null,
      }
    : card.marketIdentity;

  return {
    ...card,
    finish,
    finishMarkets: markets,
    marketIdentity,
    marketPriceUsd: ungradedUsd,
    gradedPrices: nextUngraded,
    recentSales: [],
    psaPopulation: {
      ...card.psaPopulation,
      status: "pending",
      totalCertified: null,
      grades: [],
      note: `Looking up ${FINISH_META[finish].label} population for this print.`,
    },
    // The chart, the comparison and the move are about the finish the card already had.
    ...(!card.finish || card.finish === finish
      ? {}
      : { priceHistory: [], marketQuotes: undefined, weekMove: null }),
    marketHistory: undefined,
    historyUnavailable: undefined,
    priceConsensus:
      ungradedUsd > 0
        ? {
            finalEstimateUsd: ungradedUsd,
            confidence: "medium",
            confidenceScore: 0.62,
            sourceCount: 1,
            sampleCount: 0,
            methodology: `Finish-specific ${FINISH_META[finish].label} market, not a shared unlimited headline.`,
            sources: [
              {
                source: "Selected print finish",
                value: ungradedUsd,
                confidence: "medium",
                confidenceScore: 0.62,
                evidenceType: "guide_snapshot",
                note: `${FINISH_META[finish].label} ungraded market for this Dex tile.`,
              },
            ],
          }
        : undefined,
  };
}

export function saleMatchesFinish(sale: SaleRecord, finish?: CardFinishId | null) {
  if (!finish) {
    return true;
  }

  const haystack = [sale.title, sale.condition, sale.source].filter(Boolean).join(" ");
  const isReverse = REVERSE_SALE.test(haystack);
  const isFirstEdition = FIRST_EDITION_SALE.test(haystack);
  const isHolo = HOLO_SALE.test(haystack) && !isReverse;

  switch (finish) {
    case "reverseHolofoil":
      return isReverse;
    case "firstEditionHolofoil":
      return isFirstEdition && !isReverse;
    case "firstEditionNormal":
      return isFirstEdition && !isHolo && !isReverse;
    case "holofoil":
    case "unlimitedHolofoil":
      return isHolo && !isFirstEdition;
    case "normal":
      return !isReverse && !isHolo;
    default:
      return true;
  }
}

export function filterSalesForFinish(sales: SaleRecord[], finish?: CardFinishId | null) {
  if (!finish || !sales.length) {
    return sales;
  }

  const matched = sales.filter((sale) => saleMatchesFinish(sale, finish));
  if (matched.length) {
    return matched;
  }

  // 1st edition / reverse must not inherit the unlimited/raw sold list.
  if (isFirstEditionFinish(finish) || finish === "reverseHolofoil") {
    return [];
  }

  return sales;
}

export function priceChartingFinishSuffixes(finish?: CardFinishId | null) {
  switch (finish) {
    case "reverseHolofoil":
      return ["-reverse-holo", "-reverse"];
    case "firstEditionHolofoil":
      return ["-1st-edition"];
    case "firstEditionNormal":
      return ["-1st-edition"];
    case "unlimitedHolofoil":
      return ["", "-unlimited"];
    case "holofoil":
      // Promo and modern holos live on the unsuffixed PriceCharting product
      // (`/pikachu-swsh020`). Trying `-holo` first 404s and burns the detail budget.
      return ["", "-holo"];
    case "normal":
    default:
      return [""];
  }
}

const PRICECHARTING_FINISH_TOKEN =
  "(?:reverse-holo|reverse|1st-edition-holo|1st-edition|unlimited|holo|shadowless)";
const PRICECHARTING_COLLECTOR_TOKEN = "(?:\\d+[a-z]?|[a-z]{1,8}\\d+[a-z]{0,4})";

function usesInfixPriceChartingFinish(finish?: CardFinishId | null) {
  return finish === "firstEditionHolofoil" || finish === "firstEditionNormal";
}

export function stripPriceChartingFinishFromProductUrl(url: string) {
  return url
    .replace(/\/$/, "")
    .replace(new RegExp(`-${PRICECHARTING_FINISH_TOKEN}$`, "i"), "")
    .replace(
      new RegExp(`-${PRICECHARTING_FINISH_TOKEN}(?=-${PRICECHARTING_COLLECTOR_TOKEN}$)`, "i"),
      "",
    );
}

function priceChartingProductPrefixAndSlug(url: string) {
  const match = url.match(/^(https?:\/\/[^/]+\/(?:game|pop\/item)\/[^/]+\/)(.+)$/i);
  if (!match) {
    return null;
  }

  return { prefix: match[1], slug: match[2] };
}

function splitPriceChartingNameAndNumber(slug: string) {
  const match = slug.match(new RegExp(`^(.+)-(${PRICECHARTING_COLLECTOR_TOKEN})$`, "i"));
  if (!match) {
    return null;
  }

  return { name: match[1], number: match[2] };
}

export function productUrlMatchesFinish(
  url: string,
  finish?: CardFinishId | null,
  rarity?: string | null,
) {
  if (!finish) {
    return true;
  }

  const path = url.toLowerCase();
  const isReverse = /reverse/.test(path);
  const isFirstEdition = /1st-edition|first-edition|1st edition|first edition/.test(path);
  const namedHolo = /(?:^|[/\s-])holo(?:foil)?(?:[/\s-]|$)/.test(path);

  if (finish === "reverseHolofoil") {
    return isReverse;
  }

  if (finish === "firstEditionHolofoil" || finish === "firstEditionNormal") {
    return isFirstEdition && !isReverse;
  }

  if (finish === "normal") {
    return !isReverse && !isFirstEdition && !namedHolo;
  }

  if (finish === "holofoil" || finish === "unlimitedHolofoil") {
    if (isReverse || isFirstEdition) {
      return false;
    }

    if (/\b(common|uncommon)\b/i.test(rarity ?? "")) {
      return namedHolo;
    }

    return true;
  }

  return !isReverse && !isFirstEdition;
}

export function withPriceChartingFinishSuffixes(
  url: string,
  finish?: CardFinishId | null,
  rarity?: string | null,
) {
  const stripped = stripPriceChartingFinishFromProductUrl(url);
  const parsed = priceChartingProductPrefixAndSlug(stripped);
  const split = parsed ? splitPriceChartingNameAndNumber(parsed.slug) : null;
  const candidates = [
    ...new Set(
      priceChartingFinishSuffixes(finish).map((suffix) => {
        if (usesInfixPriceChartingFinish(finish) && parsed && split && suffix) {
          // PriceCharting 1st-edition products are /charizard-1st-edition-4.
          // Appending /charizard-4-1st-edition is a search-results page, not sales.
          return `${parsed.prefix}${split.name}-${suffix.replace(/^-/, "")}-${split.number}`;
        }

        return `${stripped}${suffix}`;
      }),
    ),
  ];
  const matched = candidates.filter((candidate) => productUrlMatchesFinish(candidate, finish, rarity));
  return matched.length ? matched : candidates;
}

export function mageryFinishQueryToken(finish?: CardFinishId | null) {
  switch (finish) {
    case "reverseHolofoil":
      return "reverse holo";
    case "firstEditionHolofoil":
    case "firstEditionNormal":
      return "1st edition";
    case "holofoil":
    case "unlimitedHolofoil":
      return "holo";
    default:
      return "";
  }
}

export function splitEditionCardId(id: string): {
  baseId: string;
  finish: CardFinishId | null;
} {
  if (id.endsWith("-1st-edition")) {
    return {
      baseId: id.slice(0, -"-1st-edition".length),
      finish: "firstEditionHolofoil",
    };
  }
  if (id.endsWith("-unlimited")) {
    return {
      baseId: id.slice(0, -"-unlimited".length),
      finish: "unlimitedHolofoil",
    };
  }
  return { baseId: id, finish: null };
}

export function splitOfficialJapaneseCardSlugId(id: string): {
  officialCardId: string;
  finish: CardFinishId | null;
} {
  const { baseId, finish } = splitEditionCardId(id);
  return {
    officialCardId: baseId.replace(/^official-/, ""),
    finish,
  };
}

export function isFirstEditionFinish(finish?: CardFinishId | null) {
  return finish === "firstEditionHolofoil" || finish === "firstEditionNormal";
}

function cardHasFirstEditionPrint(card: TcgCard) {
  return (
    isFirstEditionFinish(card.finish) ||
    card.id.endsWith("-1st-edition") ||
    card.slug.endsWith("-1st-edition") ||
    (card.finishMarkets ?? []).some((market) => isFirstEditionFinish(market.id))
  );
}

function cardHasUnlimitedPrint(card: TcgCard) {
  if ((card.finishMarkets ?? []).some((market) => !isFirstEditionFinish(market.id))) {
    return true;
  }

  if (card.id.endsWith("-1st-edition") || card.slug.endsWith("-1st-edition")) {
    return false;
  }

  return !isFirstEditionFinish(card.finish);
}

export function cardMatchesEditionFilter(card: TcgCard, edition: CardEditionFilter = "all") {
  if (edition === "all") {
    return true;
  }

  if (edition === "1st") {
    return cardHasFirstEditionPrint(card);
  }

  return cardHasUnlimitedPrint(card);
}

export function searchPrintIdentityKey(card: Pick<TcgCard, "id" | "setId" | "setCode" | "collectorNumber" | "language">) {
  const set = (card.setId || card.setCode || "").trim().toLowerCase();
  const number = (card.collectorNumber ?? "").trim().toLowerCase();
  const language = (card.language || "en").toLowerCase();

  if (set && number) {
    return `${language}::${set}::${number}`;
  }

  return `${language}::${splitEditionCardId(card.id).baseId.toLowerCase()}`;
}

function isSpecializedEditionCard(card: TcgCard) {
  return (
    card.id.endsWith("-1st-edition") ||
    card.slug.endsWith("-1st-edition") ||
    card.id.endsWith("-unlimited") ||
    card.slug.endsWith("-unlimited") ||
    ((card.finishMarkets?.length ?? 0) === 1 && Boolean(card.finish))
  );
}

function unlimitedCounterpartFor(firstEdition: CardFinishId, markets: CardFinishMarket[]) {
  const allowed: CardFinishId[] =
    firstEdition === "firstEditionNormal"
      ? ["normal"]
      : ["unlimitedHolofoil", "holofoil"];
  return markets.find((market) => allowed.includes(market.id));
}

export function expandEditionSearchCards(card: TcgCard): TcgCard[] {
  if (isSpecializedEditionCard(card)) {
    return [card];
  }

  const markets = card.finishMarkets ?? [];
  const firstEdition = markets.find((market) => isFirstEditionFinish(market.id));
  if (!firstEdition) {
    return [card];
  }

  const unlimited = unlimitedCounterpartFor(firstEdition.id, markets);
  if (!unlimited) {
    return [card];
  }

  const unlimitedCard = {
    ...applySelectedFinish(card, unlimited.id),
    finishMarkets: markets.filter((market) => !isFirstEditionFinish(market.id)),
  };
  const firstEditionCard = {
    ...applySelectedFinish(
      {
        ...card,
        id: `${card.id}-1st-edition`,
        slug: `${card.slug}-1st-edition`,
      },
      firstEdition.id,
    ),
    finishMarkets: markets.filter((market) => isFirstEditionFinish(market.id)),
  };

  if (!(firstEdition.ungradedUsd > 0)) {
    firstEditionCard.marketPriceUsd = 0;
    firstEditionCard.gradedPrices = firstEditionCard.gradedPrices.map((price) =>
      price.grade === "Ungraded" ? { ...price, value: 0 } : price,
    );
  }

  return [unlimitedCard, firstEditionCard];
}

export function expandJapaneseEditionSearchCards(card: TcgCard): TcgCard[] {
  return expandEditionSearchCards(card);
}

export function expandSearchResultEditions(results: SearchResult[]): SearchResult[] {
  const seenIds = new Set<string>();
  const expanded: SearchResult[] = [];

  for (const result of results) {
    for (const [index, card] of expandEditionSearchCards(result.card).entries()) {
      if (seenIds.has(card.id)) {
        continue;
      }
      seenIds.add(card.id);
      expanded.push({
        ...result,
        card,
        score: index === 0 ? result.score : Math.max(1, result.score - 0.05),
      });
    }
  }

  return expanded;
}

function isCanonicalEditionId(id: string) {
  return !id.endsWith("-1st-edition") && !id.endsWith("-unlimited");
}

function finishMarketsFromCard(card: TcgCard): CardFinishMarket[] {
  if (card.finishMarkets?.length) {
    return card.finishMarkets;
  }

  if (card.finish) {
    return [
      {
        id: card.finish,
        ...FINISH_META[card.finish],
        ungradedUsd: card.marketPriceUsd > 0 ? card.marketPriceUsd : 0,
      },
    ];
  }

  if (isCanonicalEditionId(card.id) && card.marketPriceUsd > 0) {
    const id = inferPrimaryFinish(
      card.rarity,
      [],
      card.englishName ?? card.name,
    );
    return [
      {
        id,
        ...FINISH_META[id],
        ungradedUsd: card.marketPriceUsd,
      },
    ];
  }

  return [];
}

function mergePricedFinishMarkets(markets: CardFinishMarket[]): CardFinishMarket[] {
  const byFinish = new Map<CardFinishId, CardFinishMarket>();

  for (const market of markets) {
    const current = byFinish.get(market.id);
    if (!current || market.ungradedUsd > current.ungradedUsd) {
      byFinish.set(market.id, market);
    }
  }

  return CARD_FINISH_ORDER.filter((id) => byFinish.has(id)).map((id) => byFinish.get(id)!);
}

function pickCanonicalEditionResult(group: SearchResult[]): SearchResult {
  const unsuffixed = group.filter(
    (result) =>
      isCanonicalEditionId(result.card.id) && isCanonicalEditionId(result.card.slug),
  );

  if (!unsuffixed.length) {
    return group[0]!;
  }

  return unsuffixed.reduce((best, result) =>
    result.card.marketPriceUsd > best.card.marketPriceUsd ? result : best,
  );
}

function mergeEditionSearchGroup(group: SearchResult[]): SearchResult {
  const canonical = pickCanonicalEditionResult(group);
  const finishMarkets = mergePricedFinishMarkets(
    group.flatMap((result) => finishMarketsFromCard(result.card)),
  );
  const primary = inferPrimaryFinish(
    canonical.card.rarity,
    finishMarkets.map((market) => market.id),
    canonical.card.englishName ?? canonical.card.name,
  );
  const headline =
    finishMarkets.find((market) => market.id === primary)?.ungradedUsd ??
    canonical.card.marketPriceUsd;
  const baseId = splitEditionCardId(canonical.card.id).baseId;
  const baseSlug = splitEditionCardId(canonical.card.slug).baseId;

  return {
    ...canonical,
    card: {
      ...canonical.card,
      id: baseId,
      slug: baseSlug,
      finish: primary,
      finishMarkets,
      marketPriceUsd: headline > 0 ? headline : canonical.card.marketPriceUsd,
    },
  };
}

/** One Dex tile per print. Holo / reverse / 1st Edition stay on finish chips, not extra cards. */
export function collapseSearchResultEditions(results: SearchResult[]): SearchResult[] {
  const groups = new Map<string, SearchResult[]>();

  for (const result of results) {
    const key = searchPrintIdentityKey(result.card);
    const group = groups.get(key);
    if (group) {
      group.push(result);
    } else {
      groups.set(key, [result]);
    }
  }

  const collapsed: SearchResult[] = [];
  for (const group of groups.values()) {
    collapsed.push(group.length === 1 ? group[0]! : mergeEditionSearchGroup(group));
  }

  return collapsed;
}

export function collapseSearchResponseEditions(response: LiveSearchResponse): LiveSearchResponse {
  return {
    ...response,
    results: collapseSearchResultEditions(response.results),
  };
}

export function filterSearchResultsByEdition(
  results: SearchResult[],
  edition: CardEditionFilter = "all",
) {
  if (edition === "all") {
    return results;
  }

  return results.filter((result) => cardMatchesEditionFilter(result.card, edition));
}

function preferredEditionFinish(
  card: TcgCard,
  edition: Exclude<CardEditionFilter, "all">,
): CardFinishId | null {
  const markets = card.finishMarkets ?? [];

  if (edition === "1st") {
    return (
      markets.find((market) => isFirstEditionFinish(market.id))?.id ??
      (isFirstEditionFinish(card.finish) ? card.finish : null)
    );
  }

  return (
    markets.find((market) => !isFirstEditionFinish(market.id))?.id ??
    (!isFirstEditionFinish(card.finish) && card.finish ? card.finish : null)
  );
}

export function applyEditionFilterToSearchResponse(
  response: LiveSearchResponse,
  edition: CardEditionFilter = "all",
): LiveSearchResponse {
  if (edition === "all") {
    return response;
  }

  const results = filterSearchResultsByEdition(response.results, edition).map((result) => {
    const finish = preferredEditionFinish(result.card, edition);
    if (!finish || result.card.finish === finish) {
      return result;
    }

    return {
      ...result,
      card: applyEditionFinish(result.card, finish),
    };
  });

  return {
    ...response,
    results,
    totalCount: response.totalCount == null ? null : results.length,
  };
}

export function applyEditionFinish(card: TcgCard, finish: CardFinishId): TcgCard {
  const markets = card.finishMarkets ?? [];
  const resolved =
    finish === "firstEditionHolofoil" && !markets.some((market) => market.id === finish)
      ? (markets.find((market) => market.id === "firstEditionNormal")?.id ?? finish)
      : finish;
  const selected = markets.find((market) => market.id === resolved);
  const next = applySelectedFinish(card, resolved);
  return selected ? { ...next, finishMarkets: [selected] } : next;
}

export function ensureFirstEditionSearchMarkets(card: TcgCard): TcgCard {
  if (
    card.id.endsWith("-1st-edition") ||
    card.slug.endsWith("-1st-edition") ||
    card.id.endsWith("-unlimited") ||
    card.slug.endsWith("-unlimited")
  ) {
    return card;
  }

  const markets = card.finishMarkets ?? [];
  const firstEditionId = setHasFirstEditionPrints(card)
    ? firstEditionCounterpartId(markets)
    : null;
  if (!firstEditionId) {
    return card;
  }

  return {
    ...card,
    finishMarkets: mergeFinishMarkets(markets, [firstEditionId]),
  };
}

export function expandSearchResponseEditions(response: LiveSearchResponse): LiveSearchResponse {
  const results = expandSearchResultEditions(
    response.results.map((result) => ({
      ...result,
      card: ensureFirstEditionSearchMarkets(result.card),
    })),
  );

  return {
    ...response,
    results,
    totalCount: response.totalCount == null ? null : Math.max(response.totalCount, results.length),
  };
}
