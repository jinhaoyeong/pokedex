---
name: setup-database
description: Set up, move or repair this app's Postgres database (Neon by default). Use when asked to connect Neon, replace Supabase, set DATABASE_URL, fill a new database, get crawled data onto the live site, or when db:migrate or crawl:publish cannot connect.
---

# Set up the database

One command does it all, and running it again is safe:

```bash
npm run db:setup
```

It signs in to Neon, creates or reuses the project `pokepokedex` in Singapore,
saves the pooled address to `.env.local`, creates the tables, publishes the
crawled market data and imports the card catalog. When `.env.local` already has
a `DATABASE_URL`, from any Postgres host, it sets up that database instead.

## Rules

- The address contains the password. Never print it, read `.env.local` aloud, or
  ask for it in chat. To check whether it is set, show only the name:
  `sed 's/=.*/=<set>/' .env.local`
- Signing in, creating the account and approving access are the user's to do, in
  their browser. Run the command in their Terminal panel so they can see it.
- `.env.local` stays out of git. This repository is public.
- Never delete the old Supabase project. Binders and settings that people saved to
  their accounts are only there until they are copied over.

## Neon accounts made through Vercel

Neon refuses to create projects in an organization that Vercel manages ("organization
is managed by Vercel"). The command prints these steps for the user instead:

1. Open https://vercel.com/marketplace/neon, click Install and choose **Create New Neon
   Account**. Despite the name it adds a database to the existing installation. **Link
   Existing Neon Account** ends in "No eligible organizations found": close that window
   and start again.
2. Choose Singapore, turn Auth off (this app signs people in with Clerk) and keep the
   Free plan. The plan applies to every database in the installation, so changing it
   also changes the user's other apps.
3. Set Resource Name to `pokepokedex`, then Create.
4. Connect it to this app's Vercel project for Production and Preview. Leave Connection
   Name empty, because it would rename `DATABASE_URL`, and leave database branches for
   Preview off, so previews read the filled database.

Then run the command again: it finds the project by name and fills it. The live site
already has its `DATABASE_URL`, so step 3 below is only a redeploy. Other
projects in that organization belong to other apps: never use or change them.

If Vercel says the project already has `DATABASE_URL`, an old database is still set. The
user deletes it under Settings > Environment Variables, then connects again. A secret
cannot be renamed or read back there, so check first that the old address can still be
had from its own host. Sites already deployed keep the old value until a redeploy. A
Connection Name gets past the message too, but the app would not find the address.

## Steps

1. Run `npm run db:setup` and wait for the user to finish signing in.
2. It ends with the number of catalog cards and cards with market data. Both
   should be above zero. No market data means `npm run crawl:market` has not run
   on this computer yet.
3. Live site: a push to `redesign/premium-black` deploys it to Production, and only new
   deployments see a changed variable. Unless Vercel's Storage page is connected, the user first runs `npm run db:setup -- --copy-url`, pastes the address in
   Vercel as `DATABASE_URL` (Settings > Environment Variables) and redeploys the
   branch. Old Supabase variables there can stay; `DATABASE_URL` wins over them.
4. After each `npm run crawl:market`, `npm run crawl:publish` sends what changed.

## When it fails

| Message | What to do |
|---|---|
| Neon sign-in did not finish | Run it again and approve access in the browser |
| Choose one of these organizations | `NEON_ORG_ID=<id> npm run db:setup`, with an id from the list |
| The project has another name | `NEON_PROJECT_ID=<id> npm run db:setup` |
| `ECONNREFUSED`, `ENOTFOUND` or a timeout | The saved address is wrong or that database is down. To start over on Neon, the user removes the `DATABASE_URL` line from `.env.local` and runs it again |
| `extension "vector" is not available` | That host lacks an extension the app needs (`vector` and `pg_trgm`). Use Neon |
| Live pages lack stored prices, local ones have them | The site runs far from the database. `regions` in `vercel.json` must be the one nearest to it (`sin1` for Singapore) |
| `relation ... does not exist` | The tables are missing: run it again |

Connection rules live in `src/db/connection-options.ts`, the tables in `drizzle/`.
