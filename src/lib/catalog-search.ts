/**
 * Finds cards by what people type: a name, a number ("55/165"), a set, or any
 * mix, with or without accents, apostrophes, hyphens and small typing mistakes.
 * Works on a small copy of the whole catalog, so nothing is missed because an
 * outside site was slow or lists its cards differently.
 */

export type SearchPrint = {
  slug: string;
  language: string;
  /** English names, of the card and of its set. */
  name: string;
  setName: string;
  /** What is printed on the card when that is not English. */
  printed: string;
  setId: string;
  /** Other ids the set goes by. */
  setIds: string[];
  number: string;
  totals: Array<number | null | undefined>;
  rarity: string;
  year: number | null;
  /** Dollars. Only says how sought after a card is, never shown. */
  value: number;
  releasedAt: string;
  /** A stamped or decked copy of a card, listed after the card itself. */
  isCopy?: boolean;
};

type Entry<T> = {
  print: T;
  /** Words with a space on both sides, so " mew " never finds Mewtwo. */
  names: string;
  joined: string;
  sets: string;
  setWords: number;
  codes: string[];
  number: string;
  extras: string;
};

export type CatalogIndex<T extends SearchPrint = SearchPrint> = {
  entries: Entry<T>[];
  /** Every word of an English card name, with how many cards have it. */
  vocabulary: Map<string, number>;
  /** Words that are a card's whole name, such as "mew". */
  wholeNames: Set<string>;
};

const JAPANESE = /[\u3040-\u30ff\u3400-\u9fff]/;

/** "Farfetch'd" and "farfetchd", "Poké Ball" and "poke ball" become the same words. */
export function plainWords(value: string): string[] {
  return (
    value
      .normalize("NFKD")
      // Accents only: taking apart ガ for good would make it カ.
      .replace(/[\u0300-\u036f]/g, "")
      .normalize("NFKC")
      .toLowerCase()
      .replace(/['’‘`´]/g, "")
      .replace(/♀/g, " female ")
      .replace(/♂/g, " male ")
      .replace(/[★☆]/g, " gold star ")
      .replace(/δ/g, " delta species ")
      .replace(/◇/g, " prism star ")
      .replace(/(?<![\da-z])\/|\/(?![a-z]*\d)/g, " ")
      .split(/[^\p{L}\p{N}/!?]+/u)
      .filter((word) => /[\p{L}\p{N}]/u.test(word) || /^[!?]$/.test(word))
  );
}

/** "085" and "85", "SWSH020" and "swsh20" are the same number. */
export function plainNumber(value: string): string {
  const text = value.toLowerCase().split("/")[0].replace(/[^a-z\d!?]/g, "");
  return text.replace(/^([a-z]*)0+(?=\d)/, "$1");
}

const RARITY_SHORT: Array<[RegExp, string]> = [
  [/^special illustration rare$/i, "sir sar alt art alternate"],
  [/^special art rare$/i, "sir sar alt art alternate"],
  [/^(illustration|art) rare$/i, "ir ar alt art alternate"],
  [/^(ultra rare|rare ultra)$/i, "ur fa full art"],
  [/^(hyper rare|mega hyper rare)$/i, "hr gold"],
  [/^(secret rare|rare secret)$/i, "sr"],
  [/^super rare$/i, "sr fa full art"],
  [/^(double rare)$/i, "rr"],
  [/^rare rainbow$/i, "rr"],
  [/^promo$/i, "promos"],
];

function splitNote(name: string): [string, string] {
  const title = name.replace(/\s*\([^)]*\)/g, " ").trim();
  return title ? [title, [...name.matchAll(/\(([^)]*)\)/g)].map(([, note]) => note).join(" ")] : [name, ""];
}

function remember<T>(work: (text: string) => T) {
  const known = new Map<string, T>();
  return (text: string) => {
    let result = known.get(text);
    if (result === undefined) {
      result = work(text);
      known.set(text, result);
    }
    return result;
  };
}

const spaced = (words: string[]) => ` ${words.join(" ")} `;

export function buildCatalogIndex<T extends SearchPrint>(prints: T[]): CatalogIndex<T> {
  const vocabulary = new Map<string, number>();
  const wholeNames = new Set<string>();
  const sets = new Map<string, { text: string; count: number; codes: string[] }>();
  // Most names, numbers and rarities are on many cards, and taking a text apart is the slow part.
  const wordsOf = remember(plainWords);
  const titleOf = remember((name: string) => {
    const [title, note] = splitNote(name);
    return {
      words: plainWords(title),
      noteWords: plainWords(note),
      // "Team Rocket's Mewtwo" is also about Team Rocket.
      owners: [...name.matchAll(/([\p{L}]+)['’]s\b/gu)].flatMap(([, owner]) => plainWords(owner)),
    };
  });
  const shortRarity = remember((rarity: string) => RARITY_SHORT.find(([pattern]) => pattern.test(rarity))?.[1] ?? "");
  const entries = prints.map((print): Entry<T> => {
    // "Pikachu (Base Set)" is a Pikachu. What is in brackets only tells it from the others.
    const { words, noteWords, owners } = titleOf(print.name);
    if (words.length === 1) {
      wholeNames.add(words[0]);
    }
    for (const word of new Set(words)) {
      if (/^[a-z]{3,}$/.test(word)) {
        vocabulary.set(word, (vocabulary.get(word) ?? 0) + 1);
      }
    }
    const setKey = `${print.language}:${print.setId}`;
    let set = sets.get(setKey);
    if (!set) {
      const setWords = [...new Set(plainWords(print.setName))];
      set = {
        text: spaced(setWords),
        count: setWords.length,
        codes: [...new Set([print.setId, ...print.setIds].map(plainCode))],
      };
      sets.set(setKey, set);
    }
    const number = plainNumber(print.number);
    return {
      print,
      names: spaced([...words, ...owners, ...(JAPANESE.test(print.printed) ? wordsOf(print.printed) : [])]),
      joined: words.join(""),
      sets: set.text,
      setWords: set.count,
      codes: set.codes,
      number,
      extras: spaced([
        ...noteWords,
        ...wordsOf(print.rarity),
        shortRarity(print.rarity),
        number.match(/^[a-z]+(?=\d)/)?.[0] ?? "",
        ...wordsOf(print.number),
      ]),
    };
  });
  return { entries, vocabulary, wholeNames };
}

const plainCode = (value: string) => value.toLowerCase().replace(/[^a-z\d+]/g, "");

/** Names collectors use that are printed on no card. */
const NICKNAMES: Array<[RegExp, string]> = [
  [/\bpikachu illustrator\b/, "illustrator"],
  [/\bmoonbreon\b/, "umbreon vmax 215 evolving skies"],
  [/\bbubble mew\b/, "mew ex 232 paldean fates"],
  [/\bvan gogh pikachu\b/, "pikachu grey felt hat"],
];

/** Words that say nothing about which card is meant, dropped only when nothing answers to all words. */
const FILLER = new Set(
  "pokemon card cards tcg the a an of and in from with alt alternate art full rare holo foil reverse nonholo 1st first edition shadowless unlimited psa bgs cgc raw graded mint nm set price value".split(" "),
);
const JAPANESE_ONLY = new Set(["jp", "jpn", "japan", "japanese"]);
const ENGLISH_ONLY = new Set(["eng", "english"]);

type Match<T> = {
  entry: Entry<T>;
  score: number;
  /** 2 when every name word is whole, 1 when one is only the start of a word. */
  tier: number;
  namedWords: number;
  setWordsFound: number;
  /** A word such as "card" was part of the name, as in "Rare Candy". */
  isFillerNamed: boolean;
};

function matchWord<T extends SearchPrint>(entry: Entry<T>, word: string, anyTotal: boolean) {
  if (/^[a-z]*\d+[a-z]*\/[a-z]*\d+$/.test(word)) {
    const [number, total] = word.split("/");
    const isNumber = plainNumber(number) === entry.number;
    const ofSet = Number(total.replace(/\D/g, ""));
    return isNumber && (anyTotal || entry.print.totals.some((known) => known === ofSet))
      ? { score: 50, by: "number" as const }
      : null;
  }
  if (entry.names.includes(` ${word} `)) {
    return { score: 40, by: "name" as const };
  }
  // Unown and a few others are numbered with a letter.
  if (word === entry.number) {
    return { score: 50, by: "number" as const };
  }
  if (/[\d!?]/.test(word)) {
    const number = plainNumber(word);
    // The set called "151" before every card with that number.
    if (entry.sets === ` ${word} `) {
      return { score: 60, by: "set" as const };
    }
    if (number === entry.number) {
      return { score: 50, by: "number" as const };
    }
    if (entry.codes.includes(plainCode(word))) {
      return { score: 30, by: "code" as const };
    }
    // "svp085", and "20" for SWSH020.
    if (entry.codes.some((code) => plainCode(word) === `${code}${entry.print.number.toLowerCase()}` || number === `${code}${entry.number}`)) {
      return { score: 50, by: "number" as const };
    }
    if (/^\d+$/.test(number) && entry.number.replace(/^[a-z]+/, "") === number) {
      return { score: 25, by: "number" as const };
    }
    if (entry.sets.includes(` ${word} `)) {
      return { score: 15, by: "set" as const };
    }
    if (entry.extras.includes(` ${word} `)) {
      return { score: 8, by: "extra" as const };
    }
    return /^(?:19|20)\d\d$/.test(word) && Number(word) === entry.print.year
      ? { score: 5, by: "extra" as const }
      : null;
  }
  // Japanese is written without spaces, so there a word can be anywhere in the name.
  if (JAPANESE.test(word)) {
    return entry.names.includes(word) ? { score: 30, by: "name-part" as const } : null;
  }
  if (entry.sets.includes(` ${word} `)) {
    // Kept beside the start of a name: "mega" is about names, "base" about a set.
    if (entry.names.includes(` ${word}`)) {
      return { score: 20, by: "name-part" as const };
    }
    return { score: 15, by: "set" as const };
  }
  if (entry.extras.includes(` ${word} `)) {
    return { score: 8, by: "extra" as const };
  }
  if (entry.names.includes(` ${word}`)) {
    return { score: 20, by: "name-part" as const };
  }
  if (entry.codes.includes(word)) {
    return { score: 15, by: "code" as const };
  }
  // "hooh", "mrmime", "lvx"
  if (word.length >= 3 && entry.joined.includes(word)) {
    return { score: 30, by: "name-part" as const };
  }
  return word.length >= 3 && entry.sets.includes(` ${word}`) ? { score: 10, by: "set" as const } : null;
}

function findAll<T extends SearchPrint>(index: CatalogIndex<T>, words: string[], anyTotal = false): Match<T>[] {
  const found: Match<T>[] = [];
  for (const entry of index.entries) {
    const match: Match<T> = { entry, score: 0, tier: 2, namedWords: 0, setWordsFound: 0, isFillerNamed: false };
    let isMatch = true;
    for (const word of words) {
      const part = matchWord(entry, word, anyTotal);
      if (!part) {
        isMatch = false;
        break;
      }
      match.score += part.score;
      if (part.by === "name" || part.by === "name-part") {
        match.namedWords += 1;
        match.isFillerNamed ||= FILLER.has(word);
        match.tier = part.by === "name" ? match.tier : 1;
      } else if (part.by === "set") {
        match.setWordsFound += 1;
      }
    }
    if (isMatch) {
      found.push(match);
    }
  }
  return keepBest(found, words.length);
}

/**
 * "mega" is about cards named so, not about every card of the set Mega
 * Evolution, and "mew" about Mew. Mewtwo only answers when nothing has the
 * whole word. Several words that all name the set are about its cards too.
 */
function keepBest<T extends SearchPrint>(found: Match<T>[], words: number): Match<T>[] {
  const isAboutSet = (match: Match<T>) => match.setWordsFound > 1 && match.setWordsFound === words;
  const named = found.some((match) => match.namedWords)
    ? found.filter((match) => match.namedWords || isAboutSet(match))
    : found;
  const best = Math.max(0, ...named.map((match) => (match.namedWords ? match.tier : 0)));
  return named.filter((match) => !match.namedWords || match.tier === best);
}

/** Letters to change, add, leave out or swap to get from one word to the other. */
function typingMistakes(left: string, right: string, most: number): number {
  if (Math.abs(left.length - right.length) > most) {
    return most + 1;
  }
  let before: number[] = [];
  let row = Array.from({ length: right.length + 1 }, (_, at) => at);
  for (let i = 1; i <= left.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= right.length; j += 1) {
      const same = left[i - 1] === right[j - 1] ? 0 : 1;
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + same);
      if (i > 1 && j > 1 && left[i - 1] === right[j - 2] && left[i - 2] === right[j - 1]) {
        next[j] = Math.min(next[j], before[j - 2] + 1);
      }
    }
    before = row;
    row = next;
  }
  return row[right.length];
}

/** The word of a card name somebody most likely meant, or the word itself. */
export function correctWord(index: CatalogIndex, word: string): string {
  if (!/^[a-z]{4,}$/.test(word) || FILLER.has(word) || index.vocabulary.has(word)) {
    return word;
  }
  const most = word.length < 7 ? 1 : 2;
  let best = { word, mistakes: most + 1, cards: 0 };
  for (const [known, cards] of index.vocabulary) {
    if (known.length < 4) {
      continue;
    }
    const mistakes = typingMistakes(word, known, most);
    if (mistakes < best.mistakes || (mistakes === best.mistakes && mistakes <= most && cards > best.cards)) {
      best = { word: known, mistakes, cards };
    }
  }
  return best.mistakes <= most ? best.word : word;
}

/** Cards that answer to most of what was asked, by how rare the words are, for a search with a word too many. */
function findMost<T extends SearchPrint>(index: CatalogIndex<T>, words: string[]): Match<T>[] {
  const matched = words.map((word) => {
    const cards = new Set<Entry<T>>();
    let named = false;
    for (const entry of index.entries) {
      const part = matchWord(entry, word, true);
      if (part) {
        cards.add(entry);
        named ||= part.by === "name" || part.by === "name-part";
      }
    }
    const rare = cards.size ? Math.log(index.entries.length / cards.size) + 0.1 : 0;
    // In "ancient mew" the card is a Mew.
    return { word, cards, named, weight: index.wholeNames.has(word) ? rare * 3 : rare };
  });
  // Without any word of a name, a guess would only be a pile of cards.
  if (!matched.some(({ named, word }) => named && word.length > 2)) {
    return [];
  }
  const weights = new Map<Entry<T>, { weight: number; words: string[] }>();
  for (const { word, cards, weight } of matched) {
    for (const entry of cards) {
      const known = weights.get(entry) ?? { weight: 0, words: [] };
      weights.set(entry, { weight: known.weight + weight, words: [...known.words, word] });
    }
  }
  const best = Math.max(...[...weights.values()].map(({ weight }) => weight));
  const kept = [...weights.values()].find(({ weight }) => weight === best)!.words;
  return kept.length < words.length ? findAll(index, kept, true) : [];
}

/** Every card that answers a search, best first. */
export function searchCatalogIndex<T extends SearchPrint>(
  index: CatalogIndex<T>,
  asked: string,
  { language = "all", isJapaneseQuery = false }: { language?: string; isJapaneseQuery?: boolean } = {},
): T[] {
  const query = NICKNAMES.reduce(
    (text, [pattern, meant]) => text.replace(pattern, meant),
    plainWords(asked).join(" "),
  );
  let words = [...new Set(query.split(" ").filter(Boolean))];
  const written = words;
  let wanted = language;
  if (words.length > 1 && words.some((word) => JAPANESE_ONLY.has(word) || ENGLISH_ONLY.has(word))) {
    wanted = wanted !== "all" ? wanted : words.some((word) => JAPANESE_ONLY.has(word)) ? "ja" : "en";
    words = words.filter((word) => !JAPANESE_ONLY.has(word) && !ENGLISH_ONLY.has(word));
  }
  if (!words.length) {
    return [];
  }

  const within = (asked: string): CatalogIndex<T> =>
    asked === "all"
      ? index
      : { ...index, entries: index.entries.filter((entry) => entry.print.language === asked) };
  const scope = within(wanted);
  const corrected = () => words.map((word) => correctWord(index, word));
  const meaningful = (from: string[]) => {
    const kept = from.filter((word) => !FILLER.has(word));
    return kept.length ? kept : from;
  };
  const attempts = [
    () => findAll(scope, words),
    () => findAll(scope, words, true),
    () => findAll(scope, corrected(), true),
    () => findAll(scope, meaningful(words), true),
    () => findAll(scope, meaningful(corrected()), true),
    () => findMost(scope, meaningful(corrected())),
  ];
  let tries = 0;
  let found: Match<T>[] = [];
  while (!found.length && tries < attempts.length) {
    found = attempts[tries]();
    tries += 1;
  }
  // "Japanese" can also be part of what a card is called, as in "Ancient Mew (Japanese Exclusive Print)".
  const named = written.length > words.length ? findAll(within(language), written) : [];
  const isAnswered = tries === 1;
  const last = new Set(isAnswered ? named.map((match) => match.entry.print) : []);
  if (named.length) {
    found = isAnswered ? [...found.filter((match) => !last.has(match.entry.print)), ...named] : named;
  }
  // "pokemon card pikachu" is not only about the set Pokemon Card 151.
  if (words.some((word) => FILLER.has(word)) && !found.some((match) => match.isFillerNamed)) {
    const listed = new Set(found.map((match) => match.entry));
    found = [...found, ...findAll(scope, meaningful(words), true).filter((match) => !listed.has(match.entry))];
  }

  const home = isJapaneseQuery ? "ja" : "en";
  const rank = (match: Match<T>) =>
    match.score +
    // "base set" is Base Set before Base Set 2.
    (match.setWordsFound ? (10 * match.setWordsFound) / Math.max(1, match.entry.setWords) : 0) -
    // Also behind the same card in Japanese, but not behind cards that answer worse.
    (match.entry.print.isCopy ? 1 : 0);
  return found
    .map((match) => ({ print: match.entry.print, rank: rank(match) }))
    .sort(
      (left, right) =>
        Number(last.has(left.print)) - Number(last.has(right.print)) ||
        right.rank - left.rank ||
        Number(right.print.language === home) - Number(left.print.language === home) ||
        right.print.value - left.print.value ||
        right.print.releasedAt.localeCompare(left.print.releasedAt) ||
        left.print.number.localeCompare(right.print.number, "en", { numeric: true }),
    )
    .map(({ print }) => print);
}
