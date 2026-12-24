#!/usr/bin/env node
/**
 * Sets up the app's database in one go. Safe to run again: it reuses what
 * exists and never replaces a DATABASE_URL you already have.
 *
 *   npm run db:setup                 Neon: sign in, create the project, fill it
 *   npm run db:setup -- --copy-url   copy the address, to paste into Vercel
 *
 * With a DATABASE_URL already in .env.local, from any Postgres host, the Neon
 * steps are skipped and that database is set up instead. The address contains
 * the password, so it goes straight to .env.local and is never printed.
 *
 * Neon accounts made through Vercel can only create databases in Vercel. The
 * command then lists the clicks, and finds the new database on its next run.
 *
 * NEON_ORG_ID picks the organization when your Neon account has several, and
 * NEON_PROJECT_ID picks a project that has another name.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import nextEnv from "@next/env";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

import {
  buildPostgresOptions,
  isSupabaseHost,
  resolveDatabaseUrl,
} from "../src/db/connection-options.ts";

const ENV_FILE = path.join(process.cwd(), ".env.local");
const PROJECT_NAME = "pokepokedex";
/** Singapore. */
const REGION = "aws-ap-southeast-1";
const NEON_CLI = ["--yes", "neonctl@9"];

const step = (text) => console.log(`\n[setup] ${text}`);

function neon(args, { quiet = false } = {}) {
  const result = spawnSync("npx", [...NEON_CLI, ...args, "--no-analytics"], {
    encoding: "utf8",
    stdio: ["inherit", "pipe", quiet ? "ignore" : "inherit"],
  });
  return { ok: result.status === 0, out: (result.stdout ?? "").trim() };
}

function neonJson(args) {
  const { ok, out } = neon([...args, "--output", "json"]);
  if (!ok) {
    throw new Error("Neon did not accept that request; its message is above.");
  }
  return JSON.parse(out);
}

/** The id of this app's Neon project, creating it when the account allows that. */
function findOrCreateProject() {
  const pinnedProject = process.env.NEON_PROJECT_ID?.trim();
  if (pinnedProject) {
    return pinnedProject;
  }

  const listed = neonJson(["orgs", "list"]);
  const pinnedOrg = process.env.NEON_ORG_ID?.trim();
  const orgs = (Array.isArray(listed) ? listed : (listed.organizations ?? [])).filter(
    (org) => !pinnedOrg || org.id === pinnedOrg,
  );
  if (!orgs.length) {
    throw new Error("Your Neon account has no organization to use. Check NEON_ORG_ID if you set it.");
  }

  for (const org of orgs) {
    const result = neonJson(["projects", "list", "--org-id", org.id]);
    const projects = Array.isArray(result) ? result : (result.projects ?? []);
    const match = projects.find((project) => project.name?.toLowerCase() === PROJECT_NAME);
    if (match) {
      step(`Using your existing Neon project "${match.name}"`);
      return match.id;
    }
  }

  const open = orgs.filter((org) => org.managed_by !== "vercel");
  if (!open.length) {
    console.log(`
Your Neon account is managed by Vercel, so the database has to be created there:
  1. Open https://vercel.com/marketplace/neon, click Install and choose "Create
     New Neon Account". It adds to the account you have; "Link Existing" fails
  2. Choose Singapore, turn Auth off, and keep the Free plan
  3. Set Resource Name to ${PROJECT_NAME}, then Create
  4. Connect it to this app's Vercel project, for Production and Preview, with
     no Connection Name. That also gives the live site its DATABASE_URL`);
    throw new Error("Once it exists, run npm run db:setup again to fill it.");
  }
  if (open.length > 1) {
    console.log(open.map((org) => `  ${org.id}  ${org.name}`).join("\n"));
    throw new Error("Choose one of these organizations: NEON_ORG_ID=<id> npm run db:setup");
  }

  step(`Creating the Neon project "${PROJECT_NAME}" in Singapore`);
  const created = neonJson([
    "projects",
    "create",
    "--name",
    PROJECT_NAME,
    "--region-id",
    REGION,
    "--no-secrets",
    "--org-id",
    open[0].id,
  ]);
  return created.project?.id ?? created.id;
}

function getNeonAddress() {
  step("Checking your Neon sign-in");
  if (!neon(["me", "--output", "json"], { quiet: true }).ok) {
    console.log("Your browser will open. Sign in or create a free account, then approve access.");
    const login = spawnSync("npx", [...NEON_CLI, "login"], { stdio: "inherit" });
    if (login.status !== 0) {
      throw new Error("Neon sign-in did not finish. Run npm run db:setup to try again.");
    }
  }

  const id = findOrCreateProject();
  const { ok, out } = neon(["connection-string", "--project-id", id, "--pooled"]);
  if (!ok || !URL.canParse(out)) {
    throw new Error(
      "Neon did not return the database address. Copy DATABASE_URL from the database's page in Neon or Vercel into .env.local, then run npm run db:setup again.",
    );
  }
  return out;
}

/** Fills in an empty DATABASE_URL line, or adds one, leaving the rest of the file alone. */
function saveAddress(url) {
  const current = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, "utf8") : "";
  // Next.js expands an unescaped "$" in this file as a variable.
  const line = `DATABASE_URL="${url.replaceAll("$", "\\$")}"`;
  const emptyLine = /^DATABASE_URL=(""|'')?[ \t]*$/m;
  const next = emptyLine.test(current)
    ? current.replace(emptyLine, () => line)
    : `${current}${current && !current.endsWith("\n") ? "\n" : ""}${line}\n`;
  fs.writeFileSync(ENV_FILE, next, { mode: 0o600 });
  // The mode above only applies to a new file.
  fs.chmodSync(ENV_FILE, 0o600);
}

/** Neon's pooler is for the app; its own advice is to migrate on the direct address. */
function migrationUrl(url) {
  const direct = new URL(url);
  if (direct.hostname.endsWith(".neon.tech")) {
    direct.hostname = direct.hostname.replace("-pooler.", ".");
  }
  return direct.toString();
}

function connect(url) {
  return postgres(url, {
    ...buildPostgresOptions(url),
    max: 1,
    connect_timeout: 30,
    onnotice: () => {},
  });
}

async function createTables(url) {
  const sql = connect(url);
  try {
    await migrate(drizzle(sql), { migrationsFolder: "./drizzle" });
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function runScript(name) {
  const result = spawnSync("npm", ["run", "-s", name], { stdio: "inherit" });
  if (result.status !== 0) {
    throw new Error(`"npm run ${name}" failed; its message is above. Fix that, then run npm run db:setup again.`);
  }
}

async function report(url) {
  const sql = connect(url);
  try {
    const [row] = await sql`
      select (select count(*)::int from cards_catalog) as cards,
             (select count(*)::int from market_snapshots) as prices,
             pg_size_pretty(pg_database_size(current_database())) as size`;
    console.log(`${row.cards} catalog cards, ${row.prices} cards with market data, ${row.size} used`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

function copyAddress(url) {
  const [command, ...args] =
    process.platform === "darwin"
      ? ["pbcopy"]
      : process.platform === "win32"
        ? ["clip"]
        : ["xclip", "-selection", "clipboard"];
  if (spawnSync(command, args, { input: url }).status !== 0) {
    throw new Error("Could not reach the clipboard. Copy DATABASE_URL from .env.local instead.");
  }
  console.log("Copied. In Vercel: Settings > Environment Variables > DATABASE_URL, paste, save, redeploy.");
}

async function main() {
  nextEnv.loadEnvConfig(process.cwd(), true, { info() {}, error: console.error });
  let url = process.env.DATABASE_URL?.trim() ? resolveDatabaseUrl() : "";

  if (process.argv.includes("--copy-url")) {
    if (!url) {
      throw new Error("There is no database yet. Run npm run db:setup first.");
    }
    copyAddress(url);
    return;
  }

  if (url) {
    const host = isSupabaseHost(url) ? "Supabase" : new URL(url).hostname;
    step(`Using the DATABASE_URL you already have (${host})`);
  } else {
    process.env.DATABASE_URL = getNeonAddress();
    url = resolveDatabaseUrl();
    saveAddress(url);
    console.log("Saved the address to .env.local");
  }
  // The scripts below read these. An old DIRECT_URL would send them elsewhere.
  process.env.DATABASE_URL = url;
  process.env.DIRECT_URL = migrationUrl(url);

  step("Creating the tables");
  await createTables(process.env.DIRECT_URL);
  console.log("Tables are up to date");

  const hasFile = (name) => fs.existsSync(path.join(process.cwd(), "data", name));
  if (process.env.MARKET_SNAPSHOT_DB_PATH || hasFile("pokemon-market-snapshots.sqlite")) {
    step("Copying the crawled market data");
    runScript("crawl:publish");
  }
  if (hasFile("pokemon-cards-index.sqlite")) {
    step("Importing the card catalog (the slowest part, a few minutes)");
    runScript("db:seed:supabase-catalog");
  }

  step("Done");
  await report(url);
  console.log(`
Next, for the live site:
  - Database connected from Vercel's Storage page: only redeploy
  - Any other database: npm run db:setup -- --copy-url, paste it in Vercel as
    DATABASE_URL (Settings > Environment Variables), then redeploy

Restart npm run dev to use the new database on this computer.`);
}

main().catch((error) => {
  const cause = error.cause?.message ? ` (${error.cause.message})` : "";
  console.error(`\n[setup] ${error.message.split("\n")[0].slice(0, 400)}${cause}`);
  process.exit(1);
});
