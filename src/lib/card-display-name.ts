import { LANGUAGE_LABELS } from "@/lib/search-constants";
import type { CardLanguageCode, TcgCard } from "@/types/pokemon";

const SHORT_LANGUAGE_TAGS: Record<CardLanguageCode, string> = {
  en: "EN",
  ja: "JP",
  ko: "KO",
  "zh-cn": "CN",
  "zh-tw": "TW",
  fr: "FR",
  de: "DE",
  es: "ES",
  it: "IT",
  pt: "PT",
  "pt-br": "BR",
  "pt-pt": "PT",
  nl: "NL",
  pl: "PL",
  ru: "RU",
  id: "ID",
  th: "TH",
};

/** Has no Japanese, Chinese or Korean characters. */
export function isEnglish(name: string) {
  return !/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(name);
}

/** The English in "Pikachu" or "ピカチュウ (Pikachu)", if there is any. */
export function englishPart(name: string | null | undefined): string | undefined {
  const whole = name?.trim();
  if (!whole || isEnglish(whole)) {
    return whole || undefined;
  }
  const bracketed = whole.match(/\(([^)]+)\)\s*$/)?.[1]?.trim();
  return bracketed && isEnglish(bracketed) ? bracketed : undefined;
}

/**
 * How a card is named everywhere: English cards by their name, other prints by
 * their English name with a short language tag, e.g. "Pikachu (JP)".
 */
export function formatCardDisplayName(
  card: Pick<TcgCard, "name" | "englishName" | "localizedName"> & Partial<Pick<TcgCard, "language">>,
): string {
  if (!card.language || card.language === "en") {
    return card.name;
  }

  const englishName =
    englishPart(card.englishName) ??
    englishPart(card.name) ??
    englishPart(card.localizedName) ??
    card.name.trim();
  if (/\([A-Z]{2}\)$/.test(englishName)) {
    return englishName;
  }
  const languageTag = SHORT_LANGUAGE_TAGS[card.language] ?? card.language.toUpperCase();

  return `${englishName} (${languageTag})`;
}

/** The set in English, whatever language the card is printed in. */
export function formatSetDisplayName(
  card: Pick<TcgCard, "setName" | "setEnglishName"> & Partial<Pick<TcgCard, "language">>,
) {
  if (!card.language || card.language === "en") {
    return card.setName;
  }
  return englishPart(card.setEnglishName) ?? englishPart(card.setName) ?? card.setName;
}

export function formatCardLanguageTag(language: CardLanguageCode) {
  return SHORT_LANGUAGE_TAGS[language] ?? LANGUAGE_LABELS[language] ?? language.toUpperCase();
}
