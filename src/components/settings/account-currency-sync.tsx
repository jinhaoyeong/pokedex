"use client";

import { useEffect, useRef } from "react";

import { useCurrency } from "@/components/currency-provider";
import { parseSupportedCurrency } from "@/lib/currency-preference";

export function AccountCurrencySync({
  preferredCurrency,
}: {
  preferredCurrency: string | null;
}) {
  const { currency, setCurrency } = useCurrency();
  const appliedRef = useRef(false);

  useEffect(() => {
    if (appliedRef.current) {
      return;
    }

    const parsed = parseSupportedCurrency(preferredCurrency);

    if (!parsed) {
      return;
    }

    appliedRef.current = true;

    if (parsed !== currency) {
      setCurrency(parsed);
    }
  }, [currency, preferredCurrency, setCurrency]);

  return null;
}
