import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";

/**
 * The whole catalog as one small text, so a server that just started can search
 * after one quick read instead of reading and naming some 56,000 rows first.
 * Kept by columns: the names of the fields would otherwise be most of it.
 */
export type CatalogCopy<Row, SetRow> = {
  rows: Row[];
  sets: SetRow[];
};

type Columns = Record<string, unknown[]>;

function toColumns(rows: object[]): Columns {
  const fields = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  return Object.fromEntries(
    fields.map((field) => [field, rows.map((row) => (row as Record<string, unknown>)[field] ?? null)]),
  );
}

function fromColumns<T>(columns: Columns): T[] {
  const fields = Object.entries(columns);
  return (fields[0]?.[1] ?? []).map((_, at) => {
    const row: Record<string, unknown> = {};
    for (const [field, values] of fields) {
      row[field] = values[at];
    }
    return row as T;
  });
}

export async function packCatalog<Row extends object, SetRow extends object>(
  copy: CatalogCopy<Row, SetRow>,
): Promise<string> {
  const text = JSON.stringify({ rows: toColumns(copy.rows), sets: toColumns(copy.sets) });
  return (await promisify(gzip)(text)).toString("base64");
}

/** Null when the text is damaged, and then the tables are read instead. */
export async function unpackCatalog<Row, SetRow>(packed: unknown): Promise<CatalogCopy<Row, SetRow> | null> {
  if (typeof packed !== "string") {
    return null;
  }
  try {
    const { rows, sets } = JSON.parse((await promisify(gunzip)(Buffer.from(packed, "base64"))).toString());
    const copy = { rows: fromColumns<Row>(rows), sets: fromColumns<SetRow>(sets) };
    return copy.rows.length ? copy : null;
  } catch {
    return null;
  }
}

/** Cards and prices change in the daily sync, which saves a new copy when it is done. */
const COPY_MAX_AGE_MS = 36 * 60 * 60 * 1000;

/** A copy from before this version of the site can hold names the site has since corrected. */
export function isCopyOutdated(copiedAt: number, siteBuiltAt: number, nowMs = Date.now()): boolean {
  return copiedAt < siteBuiltAt || nowMs - copiedAt > COPY_MAX_AGE_MS;
}
