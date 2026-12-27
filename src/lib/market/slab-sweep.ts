/**
 * Which searches bring the most cards. PokeInvest's search is free and answers
 * with up to 25 cards, each with its PSA 10 price and PSA total. A set's name
 * alone brings its best-known cards, and the first digits of a number after it
 * ("Surging Sparks 12") bring that whole block of the set.
 */

export const ROWS_PER_SEARCH = 25;
/** PSA totals grow slowly, and there are weeks of cards still to ask about. */
export const SWEEP_AGAIN_MS = 45 * 86_400_000;
/** A search for one card alone has to be worth it. */
const SINGLE_USD = 5;

export type SweepCard = {
  slug: string;
  name: string;
  number: string;
  valueUsd: number;
  /** No PSA data, or old data. */
  isDue: boolean;
  /** Also sold as a reverse holo, which the answer lists as a row of its own. */
  hasReverse: boolean;
};

/** What a search brought: every row of the answer, and those that were this set's. */
export type SweepAnswer = { at: string; rows: number; own: number };

/** Answers by what was asked: the first characters of a number, or `=` and a whole one. */
export type SweepProgress = Record<string, SweepAnswer>;

export type SweepSet = {
  key: string;
  /** As PokeInvest's search knows it, "Japanese" included. */
  searchName: string;
  /** Part of a bigger set there, so its name alone would bring other cards. */
  isPart: boolean;
  /** Only TCGplayer has this set, so PokeInvest is not expected to know its cards. */
  isUnlikely: boolean;
  cards: SweepCard[];
  progress: SweepProgress;
};

export type SweepSearch = { block: string; query: string; score: number };

export function sweepNumber(collectorNumber: string) {
  return collectorNumber.split("/")[0].trim().replace(/^0+(?=\d)/, "").toUpperCase();
}

const worth = (cards: SweepCard[]) =>
  cards
    .filter((card) => card.isDue)
    .map((card) => Math.log2(1 + card.valueUsd) + 0.05)
    .sort((left, right) => right - left)
    .slice(0, ROWS_PER_SEARCH)
    .reduce((sum, value) => sum + value, 0);

/** The cards a set's name alone would bring: its best known, which are mostly its most valuable. */
const bestKnown = (cards: SweepCard[]) =>
  [...cards].sort((left, right) => right.valueUsd - left.valueUsd).slice(0, ROWS_PER_SEARCH);
/** With fewer of those missing, the set's blocks bring more. */
const LEAST_NEW = 5;

const expectedRows = (cards: SweepCard[]) =>
  cards.reduce((sum, card) => sum + (card.hasReverse ? 2 : 1), 0);

/** The searches still worth making for a set, given what the earlier ones brought. */
export function openSearches(set: SweepSet, nowMs: number): SweepSearch[] {
  const asked = (block: string): SweepAnswer | undefined => {
    const answer = set.progress[block];
    return answer && nowMs - Date.parse(answer.at) < SWEEP_AGAIN_MS ? answer : undefined;
  };
  const single = (card: SweepCard): SweepSearch[] => {
    const number = sweepNumber(card.number);
    const block = `=${number}`;
    return card.isDue && card.valueUsd >= SINGLE_USD && number && !asked(block)
      ? [{ block, query: `${card.name} ${set.searchName} ${number}`, score: worth([card]) }]
      : [];
  };

  if (!set.cards.some((card) => card.isDue)) {
    return [];
  }
  const answers = Object.keys(set.progress).flatMap((block) =>
    block.startsWith("=") ? [] : (asked(block) ?? []),
  );
  const isUnknown =
    answers.length > 0 &&
    answers.every((answer) => answer.own === 0) &&
    (answers.length > 1 || answers[0].rows < ROWS_PER_SEARCH);
  if (isUnknown) {
    // Its name means something else to the search, as "Fossil" does, or it is not listed.
    return set.isUnlikely ? [] : set.cards.flatMap(single);
  }

  const visit = (block: string, cards: SweepCard[]): SweepSearch[] => {
    if (!cards.some((card) => card.isDue)) {
      return [];
    }
    const answer = asked(block);
    if (answer && answer.rows < ROWS_PER_SEARCH) {
      // It was a whole answer, so what is still missing is not listed.
      return [];
    }
    const expected = block || cards.length <= ROWS_PER_SEARCH ? cards : bestKnown(cards);
    const isWorthAsking = block
      ? expectedRows(cards) <= ROWS_PER_SEARCH
      : !set.isPart && (expected === cards || expected.filter((card) => card.isDue).length >= LEAST_NEW);
    if (!answer && isWorthAsking) {
      return [{ block, query: `${set.searchName} ${block}`.trim(), score: worth(expected) }];
    }
    const blocks = new Map<string, SweepCard[]>();
    const whole: SweepCard[] = [];
    for (const card of cards) {
      const next = sweepNumber(card.number).slice(0, block.length + 1);
      if (next.length > block.length) {
        blocks.set(next, [...(blocks.get(next) ?? []), card]);
      } else {
        whole.push(card);
      }
    }
    return [...whole.flatMap(single), ...[...blocks].flatMap(([next, inBlock]) => visit(next, inBlock))];
  };
  return visit("", set.cards);
}
