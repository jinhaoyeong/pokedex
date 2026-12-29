import "server-only";

import { and, eq, notLike, sql } from "drizzle-orm";

import { getDb } from "@/db/client";
import { cardsCatalog, catalogPrices, pokemonSetsDict, tcgplayerGroups } from "@/db/schema";
import { englishCardName } from "@/lib/english-card-name.server";
import { resolveLocalizedSetEnglishName } from "@/lib/localized-set-market";
import { catalogAsks, withCatalogHistory } from "@/lib/market/catalog-market";
import { canonicalSnapshotSlug } from "@/lib/market/market-snapshot";
import { catalogSetIdCandidates, isFormerSetId } from "@/lib/market/tcgdex-set-ids";
import {
  cardsOfTcgplayerGroup,
  everyCardOfTcgplayerGroup,
  groupSetCode,
  indexPrints,
  isOwnGroupSet,
  isSoldCardId,
  leftoverCards,
  listedRarity,
  matchTcgplayerGroup,
  ownGroupSetId,
  plainSetName,
  readTcgplayerAsks,
  readTcgplayerPrices,
  soldCardId,
  tcgplayerPicture,
  type CatalogPrint,
  type GroupMatch,
  type TcgplayerPrice,
  type TcgplayerProduct,
} from "@/lib/market/tcgplayer-catalog";
import {
  loadJapaneseNames,
  speciesInEnglishTitle,
  speciesOnJapaneseCard,
} from "@/lib/pokemon-name-db.server";

/**
 * Copies TCGplayer's market prices for the whole catalog into our own database,
 * from the files https://tcgcsv.com publishes once a day. Its rules: read them
 * once a day from a scheduled job and never while a visitor waits, look at
 * last-updated.txt first, name the application, and leave a pause between
 * requests. Safe to stop and run again: finished groups are not read twice.
 */
const BASE_URL = "https://tcgcsv.com";
const USER_AGENT = "PokePokedex/1.0.0";
const PAUSE_MS = 100;
const REQUEST_TIMEOUT_MS = 15_000;
const CATEGORIES = [
  { id: 3, language: "en" },
  { id: 85, language: "ja" },
] as const;

const DAY_MS = 86_400_000;
/** Which product is which card only changes while a set is new. */
const PRODUCTS_MAX_AGE_MS = 30 * DAY_MS;
/** Japanese cards matched before this are matched once more, because their Trainers can now be told apart. */
const MATCHING_CHANGED_AT = Date.parse("2026-12-27T07:30:00Z");
const NEW_SET_MS = 120 * DAY_MS;
const NEW_SET_PRODUCTS_MAX_AGE_MS = 3 * DAY_MS;
const WRITE_BATCH = 500;
/** A group with fewer of a set's cards than this is a starter deck that shares its code. */
const MIN_WHOLE_SHARE = 0.8;
/** Fewer cards than this are a gift box, not a set worth its own page. */
const MIN_NEW_SET_CARDS = 10;
/** Released further apart than this, a group and a set only share a code or some cards. Promos run for years. */
const MAX_APART_MS = 3 * 365 * DAY_MS;

type Group = { groupId: number; name: string; publishedOn?: string };
type StoredGroup = typeof tcgplayerGroups.$inferSelect;
type Language = (typeof CATEGORIES)[number]["language"];

async function readFile(pathname: string) {
  const response = await fetch(`${BASE_URL}/${pathname}`, {
    headers: { "User-Agent": USER_AGENT },
    cache: "no-store",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  await new Promise((done) => setTimeout(done, PAUSE_MS));
  if (!response.ok) {
    throw new Error(`tcgcsv.com returned HTTP ${response.status} for ${pathname}`);
  }
  return response;
}

async function readResults<T>(pathname: string): Promise<T[]> {
  const body = (await (await readFile(pathname)).json()) as { results?: T[] };
  return body.results ?? [];
}

function productsAreDue(group: Group, stored: StoredGroup | undefined, language: Language, nowMs: number) {
  // A group without a set gave us no cards yet: only boxes, or a set that is not out.
  if (!stored?.productsAt || !stored.setId) {
    return true;
  }
  if (language === "ja" && stored.productsAt.getTime() < MATCHING_CHANGED_AT) {
    return true;
  }
  const isNew = nowMs - Date.parse(group.publishedOn ?? "") < NEW_SET_MS;
  // Spread over ten days, so the older sets do not all come due together.
  const maxAge = isNew
    ? NEW_SET_PRODUCTS_MAX_AGE_MS
    : PRODUCTS_MAX_AGE_MS + (group.groupId % 10) * DAY_MS;
  return nowMs - stored.productsAt.getTime() > maxAge;
}

/** Our own cards in one language. Null when they or the Japanese names cannot be read, so nothing can be matched. */
async function loadPrints(language: Language) {
  if (language === "ja" && !(await loadJapaneseNames())) {
    return null;
  }
  const rows = await getDb()
    .select({
      cardId: cardsCatalog.cardId,
      setId: cardsCatalog.setId,
      collectorNumber: cardsCatalog.collectorNumber,
      name: cardsCatalog.name,
      localizedName: cardsCatalog.localizedName,
      imageUrl: cardsCatalog.imageUrl,
    })
    .from(cardsCatalog)
    .where(and(eq(cardsCatalog.languageCode, language), notLike(cardsCatalog.cardId, "official-%")));
  if (!rows.length) {
    return null;
  }
  return indexPrints(
    // Cards that came from a group are worked out from it again. A copy of a set
    // among them would leave the set itself unrecognised.
    rows.filter((row) => !isSoldCardId(row.cardId) && !isOwnGroupSet(row.setId) && !isFormerSetId(row.setId)).map((row): CatalogPrint => {
      const printed = row.localizedName ?? row.name;
      return {
        slug: canonicalSnapshotSlug(language, row.cardId),
        language,
        setId: row.setId,
        collectorNumber: row.collectorNumber,
        name: row.name,
        // Two Pokemon on one card can be named in either order.
        species:
          language === "ja" && !/[&＆]/.test(printed)
            ? (speciesOnJapaneseCard(printed) ?? speciesInEnglishTitle(printed))
            : null,
        englishName: language === "ja" ? englishCardName({ name: printed }) : null,
        hasPicture: Boolean(row.imageUrl) && row.imageUrl !== "/icon.svg",
      };
    }),
  );
}

type ThinSet = {
  setId: string;
  /** Unknown for a set that only TCGplayer lists. */
  total: number | null;
  code: string;
  releaseDate: string;
  /** Given for a set we do not know at all yet. */
  englishName?: string;
};

/** Japanese sets of which we hold less than half, by code and by name. No card catalog lists their cards. */
async function loadThinSets(prints: NonNullable<Awaited<ReturnType<typeof loadPrints>>>) {
  const sets = await getDb()
    .select({
      setId: pokemonSetsDict.setId,
      total: pokemonSetsDict.total,
      code: pokemonSetsDict.code,
      releaseDate: pokemonSetsDict.releaseDate,
    })
    .from(pokemonSetsDict)
    .where(eq(pokemonSetsDict.languageCode, "ja"));
  return new Map(
    sets.flatMap(({ total, ...set }): Array<[string, ThinSet]> => {
      const held = Math.max(
        ...catalogSetIdCandidates(set.setId).map((id) => prints.sets.get(id)?.length ?? 0),
      );
      if (!total || held >= total / 2) {
        return [];
      }
      return [set.setId, resolveLocalizedSetEnglishName(set.setId)].flatMap((name): Array<[string, ThinSet]> =>
        name ? [[plainSetName(name), { ...set, total }]] : [],
      );
    }),
  );
}

/**
 * Promo sets, start decks and the Diamond & Pearl era are in no card catalog.
 * Their code names them, unless several groups share it, as era-wide ones do.
 */
function newSetOf(group: Group, groups: Group[], prints: NonNullable<Awaited<ReturnType<typeof loadPrints>>>) {
  const code = groupSetCode(group.name);
  const isOwn =
    code &&
    groups.filter((other) => groupSetCode(other.name)?.toLowerCase() === code.toLowerCase()).length === 1 &&
    ![...prints.sets.keys()].some((setId) => setId.toLowerCase() === code.toLowerCase());
  return isOwn
    ? {
        setId: code,
        total: null,
        code: code.toUpperCase(),
        releaseDate: (group.publishedOn ?? "").slice(0, 10),
        englishName: group.name.replace(/^[^:]*:\s*/, ""),
      }
    : null;
}

/** Takes a set's cards from the group itself: number, name and picture all belong to the one product. */
async function addSetFromGroup(set: ThinSet, products: TcgplayerProduct[]): Promise<GroupMatch | null> {
  const cards = cardsOfTcgplayerGroup(products);
  if (cards.length < (set.total ? set.total * MIN_WHOLE_SHARE : MIN_NEW_SET_CARDS)) {
    return null;
  }
  const db = getDb();
  if (set.englishName) {
    await db
      .insert(pokemonSetsDict)
      .values({
        setId: set.setId,
        languageCode: "ja",
        name: set.englishName,
        englishName: set.englishName,
        code: set.code,
        series: "",
        releaseDate: set.releaseDate,
        printedTotal: cards.length,
        total: cards.length,
        searchText: `${set.englishName} ${set.setId}`.toLowerCase(),
      })
      .onConflictDoNothing();
  }
  await db
    .insert(cardsCatalog)
    .values(
      cards.map((card) => ({
        slug: canonicalSnapshotSlug("ja", `${set.setId}-${card.number}`),
        cardId: `${set.setId}-${card.number}`,
        languageCode: "ja",
        setId: set.setId,
        setCode: set.code,
        collectorNumber: card.number,
        printedTotal: set.total ?? cards.length,
        name: card.name,
        englishName: card.name,
        rarity: card.rarity,
        supertype: card.supertype,
        imageUrl: card.picture,
        releaseYear: Number.parseInt(set.releaseDate, 10) || null,
        searchText: `${card.name} ${set.setId} ${card.number}`.toLowerCase(),
      })),
    )
    .onConflictDoNothing();
  await db
    .update(pokemonSetsDict)
    .set({ total: cards.length })
    .where(and(eq(pokemonSetsDict.setId, set.setId), eq(pokemonSetsDict.languageCode, "ja")));
  return {
    setId: set.setId,
    products: Object.fromEntries(
      cards.map((card) => [card.productId, canonicalSnapshotSlug("ja", `${set.setId}-${card.number}`)]),
    ),
  };
}

/**
 * Files a whole group as a set of its own: promos, trainer kits, decks, stamped
 * reprints and old Japanese sets that no card catalog lists, so that every card
 * sold can be found. Cards are told apart by their product, not by the number,
 * which many of them share or do not have.
 */
async function addOwnSet(group: Group, language: Language, products: TcgplayerProduct[]): Promise<GroupMatch | null> {
  const cards = everyCardOfTcgplayerGroup(products);
  if (!cards.length) {
    return null;
  }
  const setId = ownGroupSetId(group.groupId);
  const name = group.name.replace(/^[A-Za-z0-9+]+\s*:\s*/, "").trim();
  // Groups without a date of their own carry the minute the file was made.
  const releaseDate = /T00:00:00$/.test(group.publishedOn ?? "") ? group.publishedOn!.slice(0, 10) : "";
  const slugOf = (card: { productId: number }) => canonicalSnapshotSlug(language, `${setId}-${card.productId}`);
  const db = getDb();
  await db
    .insert(pokemonSetsDict)
    .values({
      setId,
      languageCode: language,
      name,
      englishName: name,
      code: "",
      series: "",
      releaseDate,
      printedTotal: cards.length,
      total: cards.length,
      searchText: `${name} ${group.name}`.toLowerCase(),
    })
    .onConflictDoUpdate({
      target: [pokemonSetsDict.setId, pokemonSetsDict.languageCode],
      set: { total: cards.length, printedTotal: cards.length, updatedAt: new Date() },
    });
  for (let start = 0; start < cards.length; start += WRITE_BATCH) {
    await db
      .insert(cardsCatalog)
      .values(
        cards.slice(start, start + WRITE_BATCH).map((card) => ({
          slug: slugOf(card),
          cardId: `${setId}-${card.productId}`,
          languageCode: language,
          setId,
          // Shown as the set's name wherever only the card itself is at hand.
          setCode: name,
          collectorNumber: card.number,
          printedTotal: card.printedTotal,
          name: card.name,
          englishName: card.name,
          rarity: card.rarity,
          supertype: card.supertype,
          imageUrl: card.picture,
          releaseYear: Number.parseInt(releaseDate, 10) || null,
          searchText: `${card.name} ${name} ${card.number}`.toLowerCase(),
        })),
      )
      .onConflictDoNothing();
  }
  return { setId, products: Object.fromEntries(cards.map((card) => [card.productId, slugOf(card)])) };
}

/** Adds the cards of a set that `leftoverCards` finds, each with the name, picture and price it is sold with. */
async function addLeftovers(match: GroupMatch, products: TcgplayerProduct[], prints: CatalogPrint[]): Promise<GroupMatch> {
  const cards = leftoverCards(products, match, prints);
  if (!cards.length) {
    return match;
  }
  const slugOf = (card: { productId: number }) => canonicalSnapshotSlug("ja", soldCardId(match.setId, card.productId));
  await getDb()
    .insert(cardsCatalog)
    .values(
      cards.map((card) => ({
        slug: slugOf(card),
        cardId: soldCardId(match.setId, card.productId),
        languageCode: "ja",
        setId: match.setId,
        setCode: match.setId,
        collectorNumber: card.number,
        printedTotal: card.printedTotal,
        name: card.name,
        englishName: card.name,
        rarity: card.rarity,
        supertype: card.supertype,
        imageUrl: card.picture,
        searchText: `${card.name} ${match.setId} ${card.number}`.toLowerCase(),
      })),
    )
    .onConflictDoNothing();
  return {
    setId: match.setId,
    products: { ...match.products, ...Object.fromEntries(cards.map((card) => [card.productId, slugOf(card)])) },
  };
}

/**
 * The code of the Charizard deck "sC" is also that of Shiny Collection in
 * TCGdex, which lists no cards for it. The deck's cards were filed there, so the
 * set gets the deck's name. The real Shiny Collection is TCGplayer's own group.
 */
async function nameCharizardDeck() {
  const name = "Charizard Starter Set VMAX";
  const isShinyCollection = and(eq(pokemonSetsDict.setId, "SC"), eq(pokemonSetsDict.languageCode, "ja"), eq(pokemonSetsDict.releaseDate, "2013-02-01"));
  const [renamed] = await getDb()
    .update(pokemonSetsDict)
    .set({ name, englishName: name, series: "", releaseDate: "2020-03-27", searchText: `${name} sc`.toLowerCase() })
    .where(isShinyCollection)
    .returning({ setId: pokemonSetsDict.setId });
  if (renamed) {
    await getDb()
      .update(cardsCatalog)
      .set({ releaseYear: 2020 })
      .where(and(eq(cardsCatalog.setId, "SC"), eq(cardsCatalog.languageCode, "ja")));
  }
}

/** Which Japanese sets a group can be: not one of another time, nor one that belongs to the group with its code. */
async function readSetOwners(stored: Iterable<StoredGroup>) {
  const released = new Map(
    (
      await getDb()
        .select({ setId: pokemonSetsDict.setId, releaseDate: pokemonSetsDict.releaseDate })
        .from(pokemonSetsDict)
        .where(eq(pokemonSetsDict.languageCode, "ja"))
    ).map(({ setId, releaseDate }) => [setId, Date.parse(releaseDate)]),
  );
  const owners = new Map<string, number>();
  const note = (group: { groupId: number; name: string }, setId: string | null) => {
    if (setId && groupSetCode(group.name)?.toLowerCase() === setId.toLowerCase()) {
      owners.set(setId, group.groupId);
    }
  };
  const canBe = (group: Group, setId: string) => {
    // Groups without a date of their own carry the minute the file was made.
    const publishedAt = /T00:00:00$/.test(group.publishedOn ?? "") ? Date.parse(group.publishedOn!) : NaN;
    const isOtherTime = Math.abs(publishedAt - (released.get(setId) ?? NaN)) > MAX_APART_MS;
    return !isOtherTime && !isFormerSetId(setId) && (owners.get(setId) ?? group.groupId) === group.groupId;
  };
  for (const group of stored) {
    note(group, group.setId);
  }
  return { canBe, note, isOwned: (setId: string) => owners.has(setId) };
}

/** A main set, such as "ME07: Flowing Fists", which the card catalogs list themselves once it is out. */
function isAwaited(
  group: Group,
  language: Language,
  prints: NonNullable<Awaited<ReturnType<typeof loadPrints>>>,
  isOwned: (setId: string) => boolean,
) {
  if (language === "en") {
    return /^[A-Z]+\d+:/.test(group.name);
  }
  const code = groupSetCode(group.name)?.toLowerCase();
  return Boolean(code) && [...prints.sets.keys()].some((setId) => setId.toLowerCase() === code && !isOwned(setId));
}

/** Most Japanese sets come without pictures or rarities, and the product matched to a card has both. */
async function fillFacts(match: GroupMatch, products: TcgplayerProduct[]) {
  const facts = products.flatMap((product) => {
    const slug = match.products[product.productId];
    return slug
      ? [
          {
            card_id: slug.replace(/^ja--/, ""),
            url: tcgplayerPicture(product),
            rarity: listedRarity(product.extendedData?.find(({ name }) => name === "Rarity")?.value),
          },
        ]
      : [];
  });
  await getDb().execute(sql`
    update cards_catalog as card
    set image_url = case when coalesce(card.image_url, '') in ('', '/icon.svg') then found.url else card.image_url end,
        rarity = coalesce(nullif(card.rarity, ''), found.rarity)
    from jsonb_to_recordset(${JSON.stringify(facts)}::jsonb) as found(card_id text, url text, rarity text)
    where card.card_id = found.card_id
      and card.language_code = 'ja'
      and (coalesce(card.image_url, '') in ('', '/icon.svg') or coalesce(card.rarity, '') = '')`);
}

async function savePrices(
  groupId: number,
  products: Record<string, string>,
  rows: TcgplayerPrice[],
  asOf: string,
) {
  const db = getDb();
  const stored = new Map(
    (await db.select().from(catalogPrices).where(eq(catalogPrices.groupId, groupId))).map((row) => [
      row.slug,
      row,
    ]),
  );
  const today = readTcgplayerPrices(rows);
  const asked = readTcgplayerAsks(rows);
  const values = Object.entries(products).flatMap(([id, slug]) => {
    const productId = Number(id);
    const prices = today.get(productId);
    const asks = asked.get(productId);
    const before = stored.get(slug);
    return prices || asks
      ? [
          {
            slug,
            productId,
            groupId,
            prices: prices
              ? withCatalogHistory(
                  prices,
                  asOf,
                  before?.productId === productId
                    ? { prices: before.prices, asOf: before.asOf.toISOString() }
                    : null,
                )
              : catalogAsks(asks!),
            asOf: new Date(asOf),
          },
        ]
      : [];
  });
  for (let start = 0; start < values.length; start += WRITE_BATCH) {
    await db
      .insert(catalogPrices)
      .values(values.slice(start, start + WRITE_BATCH))
      .onConflictDoUpdate({
        target: catalogPrices.slug,
        set: {
          productId: sql`excluded.product_id`,
          groupId: sql`excluded.group_id`,
          prices: sql`excluded.prices`,
          asOf: sql`excluded.as_of`,
        },
      });
  }
  return values.length;
}

export type TcgplayerSyncResult = {
  asOf: string;
  /** Groups whose prices were read in this run. */
  groups: number;
  prices: number;
  matchedGroups: number;
  failed: number;
  /** Groups left for the next run because the time was up. */
  remaining: number;
  elapsedMs: number;
};

export async function syncTcgplayerPrices({
  forMs,
  nowMs = Date.now(),
}: {
  forMs: number;
  nowMs?: number;
}): Promise<TcgplayerSyncResult> {
  const startedAt = Date.now();
  const db = getDb();
  const asOf = new Date((await (await readFile("last-updated.txt")).text()).trim()).toISOString();
  const result: TcgplayerSyncResult = {
    asOf,
    groups: 0,
    prices: 0,
    matchedGroups: 0,
    failed: 0,
    remaining: 0,
    elapsedMs: 0,
  };
  const stored = new Map((await db.select().from(tcgplayerGroups)).map((row) => [row.groupId, row]));
  await nameCharizardDeck();
  const { canBe, note, isOwned } = await readSetOwners(stored.values());
  const species = new Map<string, string | null>();
  const speciesOf = (title: string) => {
    if (!species.has(title)) {
      species.set(title, speciesInEnglishTitle(title));
    }
    return species.get(title) ?? null;
  };

  const isCurrent = (group: StoredGroup | undefined) =>
    Boolean(group?.pricesAsOf && group.pricesAsOf.getTime() >= Date.parse(asOf));
  const waitingSince = (group: Group) => stored.get(group.groupId)?.pricesAsOf?.getTime() ?? 0;
  const due = [];
  for (const { id: categoryId, language } of CATEGORIES) {
    const allGroups = await readResults<Group>(`tcgplayer/${categoryId}/groups`);
    for (const group of allGroups) {
      const setId = stored.get(group.groupId)?.setId;
      const isMisfiled = language === "ja" && Boolean(setId) && !canBe(group, setId!);
      const needsProducts = isMisfiled || productsAreDue(group, stored.get(group.groupId), language, nowMs);
      if (needsProducts || (stored.get(group.groupId)?.setId && !isCurrent(stored.get(group.groupId)))) {
        due.push({ group, needsProducts, categoryId, language, allGroups });
      }
    }
  }
  // Whatever has waited longest goes first, groups without cards before all. In a fixed order
  // the ones at the end would be missed every day that the time runs out.
  due.sort(
    (left, right) =>
      waitingSince(left.group) - waitingSince(right.group) ||
      Number(left.needsProducts) - Number(right.needsProducts),
  );
  const ours = new Map<Language, Awaited<ReturnType<typeof loadPrints>>>();
  let thinSets = new Map<string, ThinSet>();

  for (const { group, needsProducts, categoryId, language, allGroups } of due) {
    if (Date.now() - startedAt > forMs) {
      result.remaining += 1;
      continue;
    }
    try {
      const known = stored.get(group.groupId);
      let match = known?.setId ? { setId: known.setId, products: known.products } : null;
      let productsAt = known?.productsAt ?? null;
      if (needsProducts) {
        if (!ours.has(language)) {
          const loaded = await loadPrints(language);
          ours.set(language, loaded);
          if (loaded && language === "ja") {
            thinSets = await loadThinSets(loaded);
          }
        }
        const prints = ours.get(language);
        if (prints) {
          const products = await readResults<TcgplayerProduct>(
            `tcgplayer/${categoryId}/${group.groupId}/products`,
          );
          const thinSet =
            language === "ja"
              ? (thinSets.get(plainSetName(groupSetCode(group.name) ?? "")) ?? thinSets.get(plainSetName(group.name)))
              : undefined;
          match =
            (thinSet && canBe(group, thinSet.setId) ? await addSetFromGroup(thinSet, products) : null) ??
            matchTcgplayerGroup(group, products, prints, speciesOf, known?.setId, (setId) =>
              language === "en" || canBe(group, setId),
            );
          const newSet = !match && language === "ja" ? newSetOf(group, allGroups, prints) : null;
          if (newSet) {
            match = await addSetFromGroup(newSet, products);
          }
          if (!match && known?.setId && !isOwnGroupSet(known.setId) && (language === "en" || canBe(group, known.setId))) {
            // Which card is which was settled once, for example when the set was taken from this group.
            match = { setId: known.setId, products: known.products };
          }
          if (!match && !isAwaited(group, language, prints, isOwned)) {
            match = await addOwnSet(group, language, products);
          }
          if (thinSet && match) {
            thinSets = new Map([...thinSets].filter(([, set]) => set.setId !== thinSet.setId));
          }
          if (match && language === "ja") {
            await fillFacts(match, products);
            match = await addLeftovers(match, products, prints.sets.get(match.setId) ?? []);
          }
          if (match && language === "ja") {
            note(group, match.setId);
          }
          productsAt = new Date(nowMs);
        }
      }
      if (match) {
        const rows = await readResults<TcgplayerPrice>(
          `tcgplayer/${categoryId}/${group.groupId}/prices`,
        );
        result.prices += await savePrices(group.groupId, match.products, rows, asOf);
        result.matchedGroups += 1;
      }
      const values = {
        categoryId,
        name: group.name,
        setId: match?.setId ?? null,
        products: match?.products ?? {},
        productsAt,
        pricesAsOf: match ? new Date(asOf) : null,
      };
      await db
        .insert(tcgplayerGroups)
        .values({ groupId: group.groupId, ...values })
        .onConflictDoUpdate({ target: tcgplayerGroups.groupId, set: values });
      result.groups += 1;
    } catch (error) {
      // One bad file must not cost the other sets. It stays due and is read tomorrow.
      console.error(`TCGplayer prices failed for "${group.name}"`, error);
      result.failed += 1;
      if (/HTTP (401|403|429)/.test(String(error)) || result.failed >= 5) {
        throw error;
      }
    }
  }
  return { ...result, elapsedMs: Date.now() - startedAt };
}
