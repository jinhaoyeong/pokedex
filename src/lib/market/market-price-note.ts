/** Said of a price that only comes from what sellers ask. */
export const ASKING_PRICE_NOTE = "Asking price, no recent sale";

/** Whether the raw price a card shows is only what somebody wants for it. */
export function isAskingPrice(card: {
  gradedPrices?: Array<{ grade: string; warning?: string }>;
}) {
  return Boolean(
    card.gradedPrices?.some(
      (price) => price.grade === "Ungraded" && price.warning === ASKING_PRICE_NOTE,
    ),
  );
}
