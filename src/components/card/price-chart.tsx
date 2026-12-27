"use client";

import { useMemo, useState } from "react";

import { useCurrency } from "@/components/currency-provider";
import { formatCurrency } from "@/lib/cards";
import { gradeName } from "@/lib/market/slab-tiles";
import { classifyMarketHistory } from "@/lib/market/market-history";
import { resolveGuideChartValue } from "@/lib/market/price-chart-guide";
import { readSettings } from "@/lib/settings-store";
import type {
  GradedPrice,
  MarketHistorySummary,
  PricePoint,
  SaleRecord,
} from "@/types/pokemon";

type ChartRange = "1m" | "3m" | "6m" | "1y" | "all";
type PreparedPoint = PricePoint & {
  dateMs: number;
  isProjected?: boolean;
};
type ChartDatum = {
  date: string;
  dateMs: number;
  value: number;
  x: number;
  pointIndex: number;
  isProjected?: boolean;
};

const RANGE_LABELS: Array<{ value: ChartRange; label: string }> = [
  { value: "1m", label: "30D" },
  { value: "3m", label: "90D" },
  { value: "6m", label: "180D" },
  { value: "1y", label: "1Y" },
  { value: "all", label: "Max" },
];

/** Blue, checked against the panel: coral would read as an alert, not a price. */
const LINE_COLOR = "#3987e5";

const FALLBACK_NOW_MS = Date.UTC(2026, 0, 1);
const SPARSE_RANGE_FILL_THRESHOLD = 0.85;
const DAY_MS = 24 * 60 * 60 * 1000;
const PREVIEW_SALE_SOURCE_PATTERN =
  /static grail preview|bundled grail preview|premium preview composite|preview model|partial cached/i;
const CHART_PLOT_LEFT_X = 2;
const CHART_PLOT_RIGHT_X = 98;
const Y_AXIS_LABEL_MIN_Y = 8;
const Y_AXIS_LABEL_MAX_Y = 92;
const Y_AXIS_LABEL_MIN_GAP = 13;

function isPrice(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function getPointValue(point: PricePoint, grade: string): number | undefined {
  if (grade === "Ungraded") {
    if (typeof point.gradeValues?.Ungraded === "number") {
      return point.gradeValues.Ungraded;
    }

    if (!point.gradeValues || Object.keys(point.gradeValues).length === 0) {
      return point.value;
    }

    return undefined;
  }

  const graded = point.gradeValues?.[grade];
  return typeof graded === "number" ? graded : undefined;
}

function parseDateValue(date: string, index: number) {
  const relativeLabels: Record<string, number> = {
    "30d": 30,
    "7d": 7,
    "1d": 1,
    trend: 0.5,
    now: 0,
  };
  const relativeDays = relativeLabels[date.toLowerCase()];

  if (typeof relativeDays === "number") {
    return FALLBACK_NOW_MS - relativeDays * 24 * 60 * 60 * 1000 + index;
  }

  const parsed = Date.parse(date);

  if (!Number.isNaN(parsed)) {
    return parsed;
  }

  return FALLBACK_NOW_MS - (5 - index) * 24 * 60 * 60 * 1000;
}

function formatAxisDate(date: string) {
  const relativeLabels: Record<string, string> = {
    "30d": "30d",
    "7d": "7d",
    "1d": "1d",
    trend: "Trend",
    now: "Now",
  };
  const relative = relativeLabels[date.toLowerCase()];

  if (relative) {
    return relative;
  }

  const parsed = new Date(date);

  if (Number.isNaN(parsed.getTime())) {
    return date;
  }

  return parsed.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function rangeStartDate(range: ChartRange, latestDateMs: number) {
  const days = rangeDays(range);
  return days === null ? Number.NEGATIVE_INFINITY : latestDateMs - days * DAY_MS;
}

function rangeDays(range: ChartRange) {
  if (range === "1m") return 30;
  if (range === "3m") return 90;
  if (range === "6m") return 180;
  if (range === "1y") return 365;
  return null;
}

function isRelativeCatalogDate(date: string) {
  return ["30d", "7d", "1d", "trend", "now"].includes(date.toLowerCase());
}

function todayUtcMs() {
  const now = new Date();
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
}

function isPreviewSale(sale: SaleRecord) {
  return PREVIEW_SALE_SOURCE_PATTERN.test(
    [sale.source, sale.listingUrl, sale.sourceUrl, (sale as SaleRecord & { url?: string }).url]
      .filter(Boolean)
      .join(" "),
  );
}

function normalizeSaleGrade(sale: SaleRecord) {
  return sale.condition?.trim() || "Ungraded";
}

function medianPrice(values: number[]) {
  const sorted = values.filter((value) => value > 0).sort((left, right) => left - right);
  if (!sorted.length) {
    return 0;
  }

  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function buildSaleHistoryPoints(recentSales: SaleRecord[]) {
  const grouped = new Map<string, { date: string; grade: string; prices: number[] }>();

  for (const sale of recentSales) {
    if (isPreviewSale(sale)) {
      continue;
    }

    const parsed = Date.parse(sale.date);
    if (
      Number.isNaN(parsed) ||
      typeof sale.price !== "number" ||
      !Number.isFinite(sale.price) ||
      sale.price <= 0
    ) {
      continue;
    }

    const date = new Date(parsed).toISOString().slice(0, 10);
    const grade = normalizeSaleGrade(sale);
    const key = `${date}::${grade}`;
    const entry = grouped.get(key) ?? { date, grade, prices: [] };
    entry.prices.push(sale.price);
    grouped.set(key, entry);
  }

  const byDate = new Map<string, PricePoint>();

  for (const entry of grouped.values()) {
    const value = medianPrice(entry.prices);
    if (!(value > 0)) {
      continue;
    }

    const existing = byDate.get(entry.date);
    const gradeValues = {
      ...(existing?.gradeValues ?? {}),
      [entry.grade]: value,
    };

    byDate.set(entry.date, {
      date: entry.date,
      value:
        entry.grade === "Ungraded"
          ? value
          : existing?.value && existing.value > 0
            ? existing.value
            : 0,
      gradeValues,
    });
  }

  return [...byDate.values()].sort((left, right) => Date.parse(left.date) - Date.parse(right.date));
}

function mergeChartHistoryPoints(history: PricePoint[], sales: PricePoint[]): PricePoint[] {
  if (!sales.length) {
    return history;
  }

  if (!history.length) {
    return sales;
  }

  const byDate = new Map<string, PricePoint>();

  for (const point of history) {
    byDate.set(point.date, {
      ...point,
      gradeValues: point.gradeValues ? { ...point.gradeValues } : undefined,
    });
  }

  for (const point of sales) {
    const existing = byDate.get(point.date);

    if (!existing) {
      byDate.set(point.date, {
        ...point,
        gradeValues: point.gradeValues ? { ...point.gradeValues } : undefined,
      });
      continue;
    }

    byDate.set(point.date, {
      ...existing,
      value: point.value > 0 ? point.value : existing.value,
      gradeValues: {
        // A slab sale on the same day must not hide the raw price of that day.
        ...(existing.gradeValues ?? (existing.value > 0 ? { Ungraded: existing.value } : {})),
        ...(point.gradeValues ?? {}),
      },
      // Sale-backed days are real comps, not guide projections.
      isProjected: false,
    });
  }

  return [...byDate.values()].sort((left, right) => {
    const leftMs = Date.parse(left.date);
    const rightMs = Date.parse(right.date);
    if (!Number.isNaN(leftMs) && !Number.isNaN(rightMs)) {
      return leftMs - rightMs;
    }
    return left.date.localeCompare(right.date);
  });
}

function pointsForRange(points: PreparedPoint[], startDateMs: number) {
  if (startDateMs === Number.NEGATIVE_INFINITY) {
    return points;
  }

  return points.filter((point) => point.dateMs >= startDateMs);
}

function xForDate(dateMs: number, minDateMs: number, maxDateMs: number) {
  if (maxDateMs <= minDateMs) {
    return 50;
  }

  const span = Math.max(maxDateMs - minDateMs, 1);
  const percent = Math.max(0, Math.min(100, ((dateMs - minDateMs) / span) * 100));
  return CHART_PLOT_LEFT_X + (percent / 100) * (CHART_PLOT_RIGHT_X - CHART_PLOT_LEFT_X);
}

function buildAnchoredPoints(points: PricePoint[]) {
  return points
    .map((point, index) => ({
      ...point,
      dateMs: parseDateValue(point.date, index),
    }))
    .sort((left, right) => left.dateMs - right.dateMs);
}

function nearestPointIndex(mousePercent: number, points: Array<{ x: number }>) {
  if (!points.length) {
    return null;
  }

  let bestIndex = 0;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (let index = 0; index < points.length; index += 1) {
    const distance = Math.abs(points[index].x - mousePercent);
    if (distance < bestDistance) {
      bestDistance = distance;
      bestIndex = index;
    }
  }

  return bestIndex;
}

function getScaleConfig(values: number[], options?: { preferLinear?: boolean }) {
  const positiveValues = values.filter((value) => value > 0);

  if (!positiveValues.length) {
    return {
      useLog: false,
      mapValue: (value: number) => value,
      minMapped: 0,
      maxMapped: 1,
      label: "Linear scale",
    };
  }

  const minRaw = Math.min(...positiveValues);
  const maxRaw = Math.max(...positiveValues);
  // Single-grade detail charts stay linear like the binder trend. Log compression
  // only helps when comparing wildly different grade bands on one axis.
  const useLog =
    !options?.preferLinear && minRaw > 0 && maxRaw / minRaw >= 12;
  const mappedValues = positiveValues.map((value) => (useLog ? Math.log10(value + 1) : value));
  const minMapped = Math.min(...mappedValues);
  const maxMapped = Math.max(...mappedValues);

  return {
    useLog,
    mapValue: (value: number) => (useLog ? Math.log10(value + 1) : value),
    minMapped,
    maxMapped,
    label: useLog ? "Compressed scale" : "Linear scale",
  };
}

function getPaddedScaleValues(values: number[]) {
  const positiveValues = values.filter((value) => value > 0);

  if (!positiveValues.length) {
    return positiveValues;
  }

  if (positiveValues.length === 1) {
    const value = positiveValues[0];
    const padding = Math.max(value * 0.28, 1);

    return [Math.max(0.01, value - padding), value, value + padding];
  }

  const min = Math.min(...positiveValues);
  const max = Math.max(...positiveValues);
  const span = Math.max(max - min, max * 0.08, 1);
  const padding = Math.max(span * 0.22, max * 0.05, 1);

  return [Math.max(0.01, min - padding), ...positiveValues, max + padding];
}

function yForValue(
  value: number,
  mapValue: (value: number) => number,
  minMapped: number,
  mappedRange: number,
) {
  const y = 100 - ((mapValue(value) - minMapped) / mappedRange) * 100;
  return Math.max(0, Math.min(100, y));
}

function getYAxisTickLabels(
  values: number[],
  mapValue: (value: number) => number,
  minMapped: number,
  mappedRange: number,
) {
  const labels = values
    .map((value, index) => ({
      value,
      index,
      y: yForValue(value, mapValue, minMapped, mappedRange),
      labelY: yForValue(value, mapValue, minMapped, mappedRange),
    }))
    .sort((left, right) => left.y - right.y);

  for (let index = 0; index < labels.length; index += 1) {
    labels[index].labelY = Math.min(
      Math.max(labels[index].labelY, Y_AXIS_LABEL_MIN_Y),
      Y_AXIS_LABEL_MAX_Y,
    );

    if (index > 0 && labels[index].labelY < labels[index - 1].labelY + Y_AXIS_LABEL_MIN_GAP) {
      labels[index].labelY = labels[index - 1].labelY + Y_AXIS_LABEL_MIN_GAP;
    }
  }

  const overflow = labels[labels.length - 1]?.labelY - Y_AXIS_LABEL_MAX_Y;
  if (overflow > 0) {
    for (const label of labels) {
      label.labelY -= overflow;
    }
  }

  for (let index = labels.length - 2; index >= 0; index -= 1) {
    if (labels[index].labelY > labels[index + 1].labelY - Y_AXIS_LABEL_MIN_GAP) {
      labels[index].labelY = labels[index + 1].labelY - Y_AXIS_LABEL_MIN_GAP;
    }
  }

  const underflow = Y_AXIS_LABEL_MIN_Y - (labels[0]?.labelY ?? Y_AXIS_LABEL_MIN_Y);
  if (underflow > 0) {
    for (const label of labels) {
      label.labelY += underflow;
    }
  }

  return labels.sort((left, right) => left.index - right.index);
}

function straightPathFromPoints(
  points: ChartDatum[],
  mapValue: (value: number) => number,
  minMapped: number,
  mappedRange: number,
) {
  return points
    .map((point, index) => {
      const y = yForValue(point.value, mapValue, minMapped, mappedRange);
      return `${index === 0 ? "M" : "L"} ${point.x} ${y}`;
    })
    .join(" ");
}

function areaPathFromPoints(
  points: ChartDatum[],
  mapValue: (value: number) => number,
  minMapped: number,
  mappedRange: number,
) {
  if (points.length < 2) {
    return "";
  }

  const linePath = straightPathFromPoints(points, mapValue, minMapped, mappedRange);
  const first = points[0];
  const last = points[points.length - 1];

  return `${linePath} L ${last.x} 100 L ${first.x} 100 Z`;
}

function inverseMappedValue(value: number, useLog: boolean) {
  return useLog ? 10 ** value - 1 : value;
}

function interpolatedValueAtX({
  points,
  x,
  mapValue,
  useLog,
  requireDrawnSegment = false,
}: {
  points: ChartDatum[];
  x: number;
  mapValue: (value: number) => number;
  useLog: boolean;
  requireDrawnSegment?: boolean;
}) {
  if (!points.length) {
    return null;
  }

  if (requireDrawnSegment && points.length < 2) {
    return null;
  }

  if (points.length === 1) {
    return Math.abs(x - points[0].x) <= 1.5 ? points[0].value : null;
  }

  const first = points[0];
  const last = points[points.length - 1];
  const edgeTolerance = 0.0001;

  if (x < first.x - edgeTolerance || x > last.x + edgeTolerance) {
    return null;
  }

  if (x <= first.x) {
    return first.value;
  }

  if (x >= last.x) {
    return last.value;
  }

  for (let index = 0; index < points.length - 1; index += 1) {
    const left = points[index];
    const right = points[index + 1];

    if (x < left.x || x > right.x) {
      continue;
    }

    const span = Math.max(right.x - left.x, 0.0001);
    const ratio = (x - left.x) / span;
    const mappedLeft = mapValue(left.value);
    const mappedRight = mapValue(right.value);
    return inverseMappedValue(mappedLeft + (mappedRight - mappedLeft) * ratio, useLog);
  }

  return last.value;
}

function splitSeriesPoints(points: ChartDatum[]) {
  if (points.length <= 1) {
    return {
      mainPoints: points,
      projectedPoints: [] as ChartDatum[],
      leadInPoints: [] as ChartDatum[],
    };
  }

  let firstRealIndex = 0;
  while (firstRealIndex < points.length && points[firstRealIndex].isProjected) {
    firstRealIndex += 1;
  }

  if (firstRealIndex >= points.length) {
    return {
      mainPoints: points,
      projectedPoints: [] as ChartDatum[],
      leadInPoints: [] as ChartDatum[],
    };
  }

  const leadInPoints =
    firstRealIndex > 0
      ? [points[firstRealIndex - 1], points[firstRealIndex]]
      : ([] as ChartDatum[]);
  const withoutLeadIn = points.slice(firstRealIndex);
  const lastPoint = withoutLeadIn[withoutLeadIn.length - 1];

  if (!lastPoint.isProjected) {
    return {
      mainPoints: withoutLeadIn,
      projectedPoints: [] as ChartDatum[],
      leadInPoints,
    };
  }

  return {
    mainPoints: withoutLeadIn.slice(0, -1),
    projectedPoints: withoutLeadIn.slice(-2),
    leadInPoints,
  };
}

/**
 * One grade's price over time. A grade nobody has sold in the period keeps its
 * own dashed line; it never borrows another grade's.
 */
export function PriceChart({
  points,
  recentSales = [],
  grade,
  priceUsd,
  estimate,
  marketHistory,
}: {
  points: PricePoint[];
  recentSales?: SaleRecord[];
  grade: string;
  /** What the page says this grade is worth now. */
  priceUsd?: number;
  estimate?: GradedPrice["estimate"] | null;
  marketHistory?: MarketHistorySummary;
}) {
  const [selectedRange, setSelectedRange] = useState<ChartRange>(
    () => readSettings().defaultChartRange,
  );
  const [hoverX, setHoverX] = useState<number | null>(null);
  const { currency, exchangeRates } = useCurrency();
  const historyStatus = useMemo(
    () => (marketHistory ?? classifyMarketHistory(points, recentSales)).status,
    [marketHistory, points, recentSales],
  );

  const chartModel = useMemo(() => {
    // Never let a handful of sold comps wipe denser catalog/guide history.
    const anchoredPoints = buildAnchoredPoints(
      mergeChartHistoryPoints(points, buildSaleHistoryPoints(recentSales)),
    );
    const latestDateMs = anchoredPoints.length
      ? Math.max(todayUtcMs(), ...anchoredPoints.map((point) => point.dateMs))
      : FALLBACK_NOW_MS;
    const startDateMs = rangeStartDate(selectedRange, latestDateMs);
    const visiblePoints = pointsForRange(anchoredPoints, startDateMs);
    // The whole calendar window stays on screen so 30D, 90D and 1Y look
    // different. Gaps are bridged with dashes instead of zooming in.
    const domainMinDateMs =
      selectedRange === "all" ? (anchoredPoints[0]?.dateMs ?? latestDateMs) : startDateMs;
    const domainMaxDateMs = latestDateMs;
    const priceNow = isPrice(priceUsd) ? priceUsd : undefined;
    const held = (value: number, dateMs: number, pointIndex: number): ChartDatum => ({
      date: new Date(dateMs).toISOString().slice(0, 10),
      dateMs,
      value,
      x: xForDate(dateMs, domainMinDateMs, domainMaxDateMs),
      pointIndex,
      isProjected: true,
    });
    const heldLine = (value: number) => [
      held(value, domainMinDateMs, 0),
      held(value, domainMaxDateMs, 1),
    ];

    let line = visiblePoints.flatMap((point, pointIndex): ChartDatum[] => {
      const value = getPointValue(point, grade);
      return isPrice(value)
        ? [
            {
              date: point.date,
              dateMs: point.dateMs,
              value,
              x: xForDate(point.dateMs, domainMinDateMs, domainMaxDateMs),
              pointIndex,
              isProjected: point.isProjected,
            },
          ]
        : [];
    });

    if (!line.length) {
      const lastKnown = anchoredPoints
        .filter((point) => point.dateMs < startDateMs)
        .map((point) => getPointValue(point, grade))
        .filter(isPrice)
        .at(-1);
      // The price shown on the page wins over an older sale that disagrees with it.
      const value =
        priceNow && (!lastKnown || Math.abs(lastKnown - priceNow) / priceNow > 0.25)
          ? priceNow
          : lastKnown;
      line = value ? heldLine(value) : [];
    }

    const firstReal = line.find((point) => !point.isProjected);
    if (firstReal && line[0].dateMs > domainMinDateMs + 2 * DAY_MS) {
      line = [held(firstReal.value, domainMinDateMs, -1), ...line];
    }

    const last = line.at(-1);
    if (priceNow && last && !last.isProjected && domainMaxDateMs - last.dateMs > 2 * DAY_MS) {
      line = [...line, held(priceNow, domainMaxDateMs, line.length)];
    }

    // With one snapshot and no sales, a leftover history value would contradict
    // the price beside the chart.
    const hasSold = recentSales.some((sale) => normalizeSaleGrade(sale) === grade);
    if (priceNow && !hasSold && (historyStatus === "snapshot_only" || historyStatus === "unavailable")) {
      const value = resolveGuideChartValue(priceNow, line.map((point) => point.value), historyStatus);
      line = value ? heldLine(value) : line;
    }

    if (!line.length) {
      return null;
    }

    const dated = line.filter((point) => !point.isProjected);
    const spanDays = dated.length > 1 ? (dated[dated.length - 1].dateMs - dated[0].dateMs) / DAY_MS : 0;
    const wantedDays = rangeDays(selectedRange);
    const values = line.map((point) => point.value);
    const high = Math.max(...values);
    const low = Math.min(...values);
    const scale = getScaleConfig(getPaddedScaleValues(values), { preferLinear: true });
    const { mainPoints, projectedPoints, leadInPoints } = splitSeriesPoints(line);

    return {
      ...scale,
      mappedRange: Math.max(scale.maxMapped - scale.minMapped, 1),
      mainPoints,
      projectedPoints,
      leadInPoints,
      hoverPoints: [
        ...leadInPoints.slice(0, 1),
        ...mainPoints,
        ...projectedPoints.slice(mainPoints.length || leadInPoints.length ? 1 : 0),
      ],
      hasDatedPoint: dated.length > 0,
      hasCatalogDates: dated.some((point) => isRelativeCatalogDate(point.date)),
      isSparse:
        wantedDays !== null &&
        (dated.length < 3 || spanDays < wantedDays * SPARSE_RANGE_FILL_THRESHOLD),
      hasDashes: line.some((point) => point.isProjected),
      high,
      low,
      ticks: high - low > 0.01 ? [high, (high + low) / 2, low] : [high],
      axisLabels: [formatAxisDate(new Date(domainMinDateMs).toISOString()), "Today"],
    };
  }, [grade, historyStatus, points, priceUsd, recentSales, selectedRange]);

  const name = gradeName(grade);
  const money = (amountUsd: number) => formatCurrency(amountUsd, currency, exchangeRates);
  const yOf = (value: number) =>
    chartModel
      ? yForValue(value, chartModel.mapValue, chartModel.minMapped, chartModel.mappedRange)
      : 0;
  const pathOf = (line: ChartDatum[]) =>
    chartModel && line.length > 1
      ? straightPathFromPoints(line, chartModel.mapValue, chartModel.minMapped, chartModel.mappedRange)
      : "";
  const hoverValue =
    chartModel && hoverX !== null
      ? interpolatedValueAtX({
          points: chartModel.hoverPoints,
          x: hoverX,
          mapValue: chartModel.mapValue,
          useLog: chartModel.useLog,
          requireDrawnSegment: true,
        })
      : null;
  const hovered =
    chartModel && hoverX !== null && hoverValue !== null
      ? {
          x: hoverX,
          y: yOf(hoverValue),
          value: hoverValue,
          point: chartModel.hoverPoints[nearestPointIndex(hoverX, chartModel.hoverPoints) ?? 0],
        }
      : null;
  const note = !chartModel
    ? null
    : !chartModel.hasDatedPoint
      ? `No dated ${name} price in this period. The dashed line holds ${estimate ? "our estimate" : "the last known price"}.`
      : chartModel.hasCatalogDates
        ? "Only the marketplace's own averages are known for this period."
        : chartModel.isSparse
          ? "Few dated prices in this period. Dashed parts are filled in, not sales."
          : chartModel.hasDashes
            ? "Dashed parts are filled in, not sales."
            : null;
  const areaPath = chartModel?.hasDatedPoint
    ? areaPathFromPoints(
        chartModel.mainPoints,
        chartModel.mapValue,
        chartModel.minMapped,
        chartModel.mappedRange,
      )
    : "";
  const markers = chartModel
    ? chartModel.mainPoints.length <= 6
      ? chartModel.mainPoints
      : chartModel.mainPoints.slice(-1)
    : [];

  return (
    <section className="sheet mx-sheet mx-chart" aria-label={`${name} price chart`}>
      <header className="sheet-band">
        <h2 className="sheet-band-title">{name} price chart</h2>
        <div className="band-tools">
          <div className="band-seg" role="group" aria-label="Chart range">
            {RANGE_LABELS.map((range) => (
              <button
                key={range.value}
                type="button"
                onClick={() => {
                  setHoverX(null);
                  setSelectedRange(range.value);
                }}
                aria-pressed={selectedRange === range.value}
                className="band-seg-btn"
              >
                {range.label}
              </button>
            ))}
          </div>
        </div>
      </header>

      {chartModel ? (
        <div className="mx-chart-body">
          <div className="mx-plot">
            <div
              className="mx-plot-area"
              onPointerLeave={() => setHoverX(null)}
              onPointerMove={(event) => {
                const bounds = event.currentTarget.getBoundingClientRect();
                const percent = ((event.clientX - bounds.left) / Math.max(bounds.width, 1)) * 100;
                setHoverX(Math.max(0, Math.min(100, percent)));
              }}
            >
              <svg
                viewBox="0 0 100 100"
                preserveAspectRatio="none"
                className="absolute inset-0 h-full w-full overflow-visible"
                aria-hidden="true"
              >
                {[20, 40, 60, 80].map((y) => (
                  <line
                    key={y}
                    x1="0"
                    x2="100"
                    y1={y}
                    y2={y}
                    stroke="rgba(255,255,255,0.07)"
                    strokeWidth="1"
                    vectorEffect="non-scaling-stroke"
                  />
                ))}
                {areaPath ? <path d={areaPath} fill={LINE_COLOR} fillOpacity="0.09" /> : null}
                {[
                  { d: pathOf(chartModel.leadInPoints), dashed: true },
                  { d: pathOf(chartModel.mainPoints), dashed: !chartModel.hasDatedPoint },
                  { d: pathOf(chartModel.projectedPoints), dashed: true },
                ].map(({ d, dashed }, index) =>
                  d ? (
                    <path
                      key={index}
                      d={d}
                      fill="none"
                      stroke={LINE_COLOR}
                      strokeWidth="2.2"
                      strokeOpacity={dashed ? 0.75 : 1}
                      strokeDasharray={dashed ? "3 4" : undefined}
                      vectorEffect="non-scaling-stroke"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  ) : null,
                )}
              </svg>

              {chartModel.hasDatedPoint
                ? markers.map((point, index) => (
                    <span
                      key={`${point.date}-${point.value}`}
                      className={`pointer-events-none absolute rounded-full border-2 border-slate-950 ${
                        index === markers.length - 1 ? "h-2.5 w-2.5" : "h-2 w-2"
                      }`}
                      style={{
                        left: `${point.x}%`,
                        top: `${yOf(point.value)}%`,
                        transform: "translate(-50%, -50%)",
                        backgroundColor: LINE_COLOR,
                      }}
                    />
                  ))
                : null}

              {hovered ? (
                <>
                  <span
                    className="pointer-events-none absolute top-0 bottom-0 w-px bg-white/20"
                    style={{ left: `${hovered.x}%`, transform: "translateX(-50%)" }}
                  />
                  <span
                    className="pointer-events-none absolute h-3.5 w-3.5 rounded-full border-2 border-[#050816]"
                    style={{
                      left: `${hovered.x}%`,
                      top: `${hovered.y}%`,
                      transform: "translate(-50%, -50%)",
                      backgroundColor: LINE_COLOR,
                      boxShadow: "0 0 0 3px rgba(255,255,255,0.14)",
                    }}
                  />
                  <div
                    className="pointer-events-none absolute z-10 min-w-[6.75rem] rounded-xl border border-white/10 bg-slate-950/94 px-3 py-2 text-sm shadow-xl"
                    style={{
                      left: `${Math.min(Math.max(hovered.x, 14), 86)}%`,
                      top: `${hovered.y}%`,
                      transform:
                        hovered.y < 28
                          ? "translate(-50%, 0.75rem)"
                          : "translate(-50%, calc(-100% - 0.75rem))",
                    }}
                  >
                    <p className="text-[11px] font-medium text-slate-300">
                      {formatAxisDate(hovered.point.date)}
                    </p>
                    <p className="mt-1 whitespace-nowrap font-bold text-white">{money(hovered.value)}</p>
                    {hovered.point.isProjected && estimate ? (
                      <p className="mt-1 text-[11px] text-slate-300">
                        Estimate, {money(estimate.lowUsd)} – {money(estimate.highUsd)}
                      </p>
                    ) : null}
                  </div>
                </>
              ) : null}
            </div>

            {getYAxisTickLabels(
              chartModel.ticks,
              chartModel.mapValue,
              chartModel.minMapped,
              chartModel.mappedRange,
            ).map(({ value, labelY }, index) => (
              <span key={index} className="mx-plot-tick" style={{ top: `${labelY}%` }}>
                {money(value)}
              </span>
            ))}
          </div>

          <div className="mx-chart-axis">
            {chartModel.axisLabels.map((label) => (
              <span key={label}>{label}</span>
            ))}
          </div>
          {note ? <p className="mx-chart-note">{note}</p> : null}
        </div>
      ) : (
        <div className="mx-empty">
          <p className="mx-empty-note">No {name} price has been recorded yet, so there is nothing to draw.</p>
        </div>
      )}
    </section>
  );
}
