import dns from "node:dns";

try {
  dns.setDefaultResultOrder("ipv4first");
} catch {
  // Node without setDefaultResultOrder
}

const DATABASE_URL_KEYS = [
  "DATABASE_URL",
  "POSTGRES_URL",
  "POSTGRES_PRISMA_URL",
  "POSTGRES_URL_NON_POOLING",
  "SUPABASE_POOLER_URL",
] as const;

const PROJECT_REF_ENV_KEYS = [
  "NEXT_PUBLIC_SUPABASE_URL",
  "SUPABASE_URL",
  "DATABASE_URL",
  "POSTGRES_URL",
  "POSTGRES_PRISMA_URL",
  "POSTGRES_URL_NON_POOLING",
  "DIRECT_URL",
  "SUPABASE_POOLER_URL",
] as const;

/** Vercel city codes → AWS regions used by Supavisor (`aws-0-<region>.pooler.supabase.com`). */
const VERCEL_REGION_TO_AWS: Record<string, string> = {
  sin1: "ap-southeast-1",
  syd1: "ap-southeast-2",
  hnd1: "ap-northeast-1",
  kix1: "ap-northeast-3",
  icn1: "ap-northeast-2",
  iad1: "us-east-1",
  cle1: "us-east-2",
  sfo1: "us-west-1",
  pdx1: "us-west-2",
  lhr1: "eu-west-2",
  dub1: "eu-west-1",
  cdg1: "eu-west-3",
  fra1: "eu-central-1",
  arn1: "eu-north-1",
  gru1: "sa-east-1",
};

export function isSupabaseHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return (
      host.endsWith(".supabase.co") ||
      host.endsWith(".supabase.com") ||
      host.includes("pooler.supabase")
    );
  } catch {
    return false;
  }
}

/** A server on this machine or a private network, such as "localhost" or a Docker service name. */
function isLocalHost(host: string) {
  return !host.includes(".") || host === "127.0.0.1" || host.endsWith(".localhost");
}

/** A complete address at any Postgres host other than Supabase. */
function isOtherPostgresUrl(url: string) {
  return URL.canParse(url) && !isSupabaseHost(url);
}

/**
 * `channel_binding` is for libpq. This driver would send it to the server as a
 * setting, which Postgres refuses. Neon includes it in the address it gives out.
 */
export function withoutLibpqOnlyParams(url: string) {
  if (!URL.canParse(url)) {
    return url;
  }
  const parsed = new URL(url);
  if (!parsed.searchParams.has("channel_binding")) {
    return url;
  }
  parsed.searchParams.delete("channel_binding");
  return parsed.toString();
}

export function isPooledSupabaseUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.hostname.toLowerCase().includes("pooler.supabase") || parsed.port === "6543";
  } catch {
    return false;
  }
}

/** Transaction-mode Supavisor (port 6543). Session-mode is the same host on 5432. */
export function isTransactionPooledSupabaseUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.port === "6543" && isPooledSupabaseUrl(url);
  } catch {
    return false;
  }
}

/**
 * Session-mode pooler (port 5432) caps clients at `pool_size` (often 15) and
 * returns `(EMAXCONNSESSION) max clients reached in session mode`.
 * Next.js/dev and serverless should use transaction mode (6543) instead.
 */
export function rewriteSupabaseSessionPoolerToTransaction(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (!host.includes("pooler.supabase")) {
      return url;
    }

    const port = parsed.port || "5432";
    if (port !== "5432") {
      return url;
    }

    parsed.port = "6543";
    parsed.protocol = "postgresql:";
    return parsed.toString();
  } catch {
    return url;
  }
}

export function extractSupabaseProjectRef(
  value: string | undefined,
): string | null {
  if (!value?.trim()) {
    return null;
  }

  try {
    const parsed = new URL(value);
    const host = parsed.hostname.toLowerCase();
    const hosted = host.match(/^([a-z0-9]+)\.supabase\.co$/i);
    if (hosted) {
      return hosted[1];
    }

    const dbHost = host.match(/^db\.([a-z0-9]+)\.supabase\.co$/i);
    if (dbHost) {
      return dbHost[1];
    }

    const user = decodeURIComponent(parsed.username);
    const userRef = user.match(/^postgres\.([a-z0-9]+)$/i);
    if (userRef) {
      return userRef[1];
    }
  } catch {
    const hosted = value.match(/https?:\/\/([a-z0-9]+)\.supabase\.co/i);
    if (hosted) {
      return hosted[1];
    }
  }

  return null;
}

export function resolveSupabaseProjectRef(
  env: NodeJS.Dict<string | undefined> = process.env,
): string | null {
  for (const key of PROJECT_REF_ENV_KEYS) {
    const ref = extractSupabaseProjectRef(env[key]);
    if (ref) {
      return ref;
    }
  }

  return null;
}

export function extractSupabasePoolerRegion(value: string | undefined): string | null {
  if (!value?.trim()) {
    return null;
  }

  try {
    const host = new URL(value).hostname.toLowerCase();
    const matched = host.match(/^aws-(?:\d+-)?([a-z0-9-]+)\.pooler\.supabase\./i);
    return matched?.[1] ?? null;
  } catch {
    return null;
  }
}

export function resolveSupabasePoolerRegion(
  env: NodeJS.Dict<string | undefined> = process.env,
): string | null {
  const explicit = env.SUPABASE_REGION?.trim().replace(/^aws-(?:\d+-)?/, "") ?? "";
  if (explicit) {
    return explicit;
  }

  for (const key of PROJECT_REF_ENV_KEYS) {
    const region = extractSupabasePoolerRegion(env[key]);
    if (region) {
      return region;
    }
  }

  const vercelRegion = env.VERCEL_REGION?.trim().toLowerCase();
  if (vercelRegion && VERCEL_REGION_TO_AWS[vercelRegion]) {
    return VERCEL_REGION_TO_AWS[vercelRegion];
  }

  return null;
}

function withProjectRefUsername(user: string, projectRef: string | null): string {
  const normalized = user.trim() || "postgres";
  if (!projectRef || normalized.includes(".")) {
    return normalized;
  }

  return `${normalized}.${projectRef}`;
}

/**
 * The transaction pooler requires `postgres.<project-ref>` as the database
 * user. A copied URI that still uses `postgres` fails with "Tenant or user
 * not found". Direct `db.<ref>.supabase.co` hosts need the same username
 * when rewritten onto port 6543.
 */
export function rewriteSupabasePoolerUsername(
  url: string,
  env: NodeJS.Dict<string | undefined> = process.env,
): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    const usesPoolerUser =
      host.includes("pooler.supabase") || parsed.port === "6543" || host.startsWith("db.");

    if (!usesPoolerUser) {
      return url;
    }

    const user = decodeURIComponent(parsed.username);
    if (!user || user.includes(".")) {
      return url;
    }

    const ref = resolveSupabaseProjectRef(env) ?? extractSupabaseProjectRef(url);
    if (!ref) {
      return url;
    }

    parsed.username = withProjectRefUsername(user, ref);
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * Vercel is IPv4-only. Direct `db.<ref>.supabase.co:5432` is IPv6-only unless
 * the project has the IPv4 add-on, so signed-in Settings fail to sync.
 * Prefer the shared Supavisor host when the region is known; otherwise use
 * the dedicated pooler port (6543) on the same db host.
 */
export function rewriteSupabaseDirectToPooler(
  url: string,
  env: NodeJS.Dict<string | undefined> = process.env,
): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();

    if (host.includes("pooler.supabase")) {
      return rewriteSupabaseSessionPoolerToTransaction(url);
    }

    const dbHost = host.match(/^db\.([a-z0-9]+)\.supabase\.co$/i);
    if (!dbHost) {
      return url;
    }

    const projectRef = dbHost[1];
    const user = withProjectRefUsername(
      decodeURIComponent(parsed.username),
      projectRef,
    );
    const region = resolveSupabasePoolerRegion(env);

    if (region) {
      parsed.hostname = `aws-0-${region}.pooler.supabase.com`;
      parsed.port = "6543";
      parsed.username = user;
      parsed.protocol = "postgresql:";
      return parsed.toString();
    }

    if (parsed.port !== "6543") {
      parsed.port = "6543";
    }
    parsed.username = user;
    return parsed.toString();
  } catch {
    return url;
  }
}

export function normalizeSupabaseRuntimeUrl(
  url: string,
  env: NodeJS.Dict<string | undefined> = process.env,
): string {
  return rewriteSupabaseSessionPoolerToTransaction(
    rewriteSupabaseDirectToPooler(rewriteSupabasePoolerUsername(url, env), env),
  );
}

export function resolveDatabaseUrl(env: NodeJS.Dict<string | undefined> = process.env): string {
  // Someone who points DATABASE_URL at another host has moved. Supabase addresses
  // left in the other variables must not win over it.
  const chosen = env.DATABASE_URL?.trim();
  if (chosen && isOtherPostgresUrl(chosen)) {
    return withoutLibpqOnlyParams(chosen);
  }

  const values = DATABASE_URL_KEYS.map((key) => env[key]?.trim()).filter(
    (value): value is string => Boolean(value),
  );

  const resolved =
    values.find((url) => isTransactionPooledSupabaseUrl(url)) ??
    values.find((url) => isPooledSupabaseUrl(url)) ??
    values[0] ??
    "";
  if (!resolved || isOtherPostgresUrl(resolved)) {
    return withoutLibpqOnlyParams(resolved);
  }
  return normalizeSupabaseRuntimeUrl(resolved, env);
}

/** Whether to demand TLS, for an address that does not settle it with `sslmode`. */
function needsTls(url: string) {
  if (isSupabaseHost(url)) {
    return true;
  }
  if (!URL.canParse(url)) {
    return false;
  }
  const { hostname, searchParams } = new URL(url);
  return !searchParams.has("sslmode") && !searchParams.has("ssl") && !isLocalHost(hostname);
}

export function buildPostgresOptions(
  url: string,
  env: NodeJS.Dict<string | undefined> = process.env,
) {
  const poolMax = Number.parseInt(env.DATABASE_POOL_MAX ?? "", 10);
  const onVercel = Boolean(env.VERCEL);
  const supabase = isSupabaseHost(url);

  // Transaction-mode Supavisor multiplexes queries, so a tiny client pool is
  // enough. A large `max` against session-mode (port 5432, pool_size 15) is
  // what surfaces as EMAXCONNSESSION during Next.js HMR / concurrent pages.
  const defaultMax = supabase ? (onVercel ? 1 : 3) : onVercel ? 3 : 10;

  return {
    prepare: false as const,
    max: Number.isFinite(poolMax) && poolMax > 0 ? poolMax : defaultMax,
    idle_timeout: 20,
    max_lifetime: 60 * 10,
    connect_timeout: supabase ? 10 : 5,
    // Left out rather than undefined: the driver lets this key, even when it is
    // undefined, replace the address's own `sslmode` and connects without TLS.
    ...(needsTls(url) ? { ssl: "require" as const } : {}),
  };
}

export function isPoolSaturatedError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /EMAXCONNSESSION|EMAXCONNTRANS|max clients reached|too many clients|remaining connection slots/i.test(
    message,
  );
}

export function isRetryableDbError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return (
    isPoolSaturatedError(error) ||
    /connect|timeout|ECONN|ENETUNREACH|ENOTFOUND|EAI_AGAIN|SSL|closed|terminat|row-level security|42501|permission denied|Tenant or user not found|Could not sync Clerk user|Cannot access public\.users|account table/i.test(
      message,
    )
  );
}
