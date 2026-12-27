# AGENTS.md

## Cursor Cloud specific instructions

### Product overview

**PokePokedex** is a single Next.js 16 app (Pokemon TCG card search, pricing, and portfolio/binder). There is no monorepo, database, or docker-compose — only the Next.js dev server is required locally.

### Services

| Service | Required | Command |
|---------|----------|---------|
| Next.js app | Yes | `npm run dev` → http://localhost:3000 |

External APIs (Pokemon TCG API, TCGdex, etc.) are called over HTTPS at runtime. Outbound network is needed for live search and pricing; the app degrades gracefully when sources fail.

### Standard commands

See `package.json` scripts:

- **Install:** `npm install`
- **Seed name DB:** `npm run db:seed` (builds `data/pokemon-names.sqlite` from PokeAPI; required for multilingual search aliases)
- **Seed sets DB:** `npm run db:seed:sets` (builds `data/pokemon-sets.sqlite` for fast set search)
- **Seed cards index:** `npm run db:seed:cards-index` (EN/JP card identities, 1998–2026 sets → `pokemon-cards-index.sqlite`)
- **Seed all local DBs:** `npm run db:seed:all` (names + sets + cards index)
- **Export learned cards:** `npm run db:export:cards-cache` (writes high-trust cards from `pokemon-cards-cache.sqlite` into `data/pokemon-cards-seed.json` for new deploys)
- **Set up the database:** `npm run db:setup` signs in to Neon, creates the project, saves `DATABASE_URL` to `.env.local`, creates the tables and fills them; safe to rerun, and it uses an existing `DATABASE_URL` when there is one. `-- --copy-url` copies the address for Vercel. Guide: `.claude/skills/setup-database/SKILL.md`
- **Crawl market snapshots:** `npm run crawl:market` (needs the cards index; stores raw price, 7-day move and PSA data in the gitignored `data/pokemon-market-snapshots.sqlite`). Defaults to 50 cards; `CRAWL_MAX=0` walks the full catalog. Cards still owed a PSA lookup go first, then new cards alternate with the oldest refreshes, so a capped daily run keeps growing. Safe to interrupt and rerun. Knobs: `CRAWL_MAX`, `CRAWL_CONCURRENCY`, `CRAWL_DELAY_MS`, `CRAWL_LANG` (`all`/`en`/`ja`), `CRAWL_TTL_HOURS`, `CRAWL_DETAIL_MAX`
- **Publish market snapshots:** optional now that the site looks prices up itself. `npm run crawl:publish` copies crawled rows newer than the site's own to the Postgres table `market_snapshots`, which is what the deployed app reads (needs `DATABASE_URL` and `npm run db:migrate`)
- **Dev:** `npm run dev`
- **Lint:** `npm run lint`
- **Typecheck:** `npm run typecheck`
- **Build:** `npm run build`
- **Production run:** `npm run start` (after build)
- **Unit tests:** `npm test` (`node --test` via `tsx` on `test/*.test.ts`)

### Context and token discipline

Keep context usage low and avoid carrying stale history across tasks.

- Start each task with a short plan and search only the files directly related to the request.
- Do not scan the whole repository unless the task clearly requires cross-cutting investigation.
- Prefer reading targeted file sections instead of entire files when possible.
- Do not open large logs, generated files, lockfiles, dependency folders, or build output unless required.
- Summarize findings briefly instead of pasting large outputs or repeating prior reasoning.
- Keep answers concise by default unless the user explicitly asks for detail.
- Use subagents only for clearly separate, high-noise work such as broad repo search, large log analysis, or multi-module investigation.
- Do not use subagents for simple edits, small bug fixes, documentation tweaks, or formatting tasks.
- If a subagent is used, ask it to return only a short summary, changed files, key findings, and next steps.
- When a task becomes long or research-heavy, create a short state summary and recommend `/compact`.
- When switching to an unrelated task, recommend `/clear` and start fresh.
- Preserve durable project decisions in this file instead of relying on old chat history.

### Environment variables (optional)

- `MARKET_DATA_CACHE=false` — disables in-memory server-side market cache

**Market data:** first-paint Grade Values come from the first-party guide (`data/pokedex-market-guide.json` seed ∪ aggregated binder/vault observations in Postgres `market_observations`) plus free catalog identity/prices (Pokemon TCG API / TCGdex). When those have no PSA 9/10 book, `slab-estimate-v2` shows labelled **Estimate** rows from exact-print catalog raw × era/rarity, compresses runaway premiums on high-value raw cards, and learns guarded cohort ratios from authenticated first-party observations. Estimates never write to `market_observations`, seed export, headline consensus, or binder/portfolio totals. Rollback with `ESTIMATED_GRADE_VALUES=false`. `FIRST_PARTY_MARKET_ONLY` defaults on: grading and population do not call competitor APIs or scrape HTML; set it to `false` only to restore legacy external enrichment and optional eBay Browse validation. When no verified grading-company population snapshot exists, the UI may show a separately labelled PokePokedex collection census aggregated anonymously from cloud-vault graded holdings; it is never presented as official cards graded. PriceCharting, Collectr, and similar appraisal APIs are not required. Identity failures and widened price conflicts are stored in `market_estimate_diagnostics` when Postgres is configured, otherwise structured server logs.

### Dev server notes

- Use **tmux** for long-running `npm run dev` sessions in Cloud Agent VMs.
- First request to `/search` or card pages may be slow while external APIs respond.
- Portfolio/binder state on `/portfolio` is stored in **browser localStorage**; persistence is per-browser session, not server-side.
- **Cloud vault (optional):** `/portfolio/vault` + `/api/portfolio` provide server-side portfolios backed by any Postgres with the `pg_trgm` and `vector` extensions (Neon is the intended host; Supabase addresses still work) through Drizzle ORM (schema in `src/db/schema.ts`, migrations in `drizzle/`) and Clerk auth (`src/proxy.ts`). Requires `DATABASE_URL`, `NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY`, `CLERK_SECRET_KEY`; without them the app runs exactly as before and the vault shows a setup notice. Apply schema with `npm run db:migrate` (or `db:push`) so `market_observations` can store first-party binder/vault reports and `market_estimate_diagnostics` can store withheld/widened estimate reviews. The auth proxy matcher never touches the existing public APIs.
- **Region:** `vercel.json` runs the site in Singapore (`sin1`), beside the Neon database. Page reads give up after 1 to 2.5 seconds, and from another continent just opening a connection takes that long, so stored prices silently disappear. Move both together.
- **Market snapshots:** the empty Dex landing ranks cards by the 7-day move stored by `npm run crawl:market`; search tiles and card detail read the same rows with no network calls, and everything behaves as before when the database is missing. Raw prices come from TCGdex, because the Pokemon TCG API's prices stopped updating. A 7-day move is measured inside one marketplace: our own week-old price once a week of crawls exists, until then Cardmarket's 1-day average against its 7-day average, withheld when its `trend` disagrees on direction (`trend` alone lags and shows falling cards as gainers). The 7-day move shown anywhere comes only from `card.weekMove`, never from `priceHistory`, which can mix marketplaces. Slab prices, population and sales come from PokeInvest's public API: a search (300 a day without a key) gives the PSA 10 price and PSA total of up to 25 cards, so one set search serves many cards; prices at every grade for PSA/BGS/CGC/SGC/TAG (30 a day), counts at every grade and recent sales (50 a day together) are then collected for the biggest movers and most valuable cards, or from the monthly allowance of `POKEINVEST_API_KEY` (see "PokeInvest key"); PriceCharting is the fallback. The first refusal ends that kind of request for the run. Japanese cards without an English name match by set, number and Pokemon species, never by number alone. Pages read snapshots through `market-snapshot-reader.server.ts`: the local file when present, otherwise Postgres. Never commit the snapshot database or PokeInvest data: this repository is public and its terms forbid handing its data out. Alt and Assetra are not crawled because their terms do not allow it, nor is Collectr, whose terms could not be read. PokeInvest's terms require the "Prices by PokeInvest" link on any screen showing its numbers (`src/components/pokeinvest-credit.tsx`). The crawler identifies itself, never uses the reader proxy, and stops asking a host that refuses it; estimates are never stored.
- **Live lookups:** the site collects prices itself, so nobody has to run the crawler. Opening a card with nothing stored shows its picture and name, asks `/api/cards/[slug]?live=1`, and paints every price together (`live-market-lookup.server.ts`; the whole answer takes at most 3.2 seconds, `LIVE_ANSWER_MS`, so prices show within 5 seconds of opening the page, and the lookup carries on in the background after that). The print's missing facts are fetched beside its prices, never before them: for new sets they never come and used to cost 2 seconds. Search and set pages ask `/api/live-prices` for tiles without a recent price, which hold their place until it answers. Both reuse the crawler's sources and matching, save to `market_snapshots`, and skip whatever is recent: raw prices for 20 hours, slab data for 7 days. Old prices are shown as stored and refreshed for the next visit. Start a lookup only from a request the open page makes, never from the server page: browsers load the first four results ahead of time and search engines load everything, and each would spend one. Anything that matches or rewrites Japanese cards must first await `loadJapaneseNames()`, which uses the bundled name file or else Postgres, and skip them when it returns false. PokeInvest's daily limits are counted across all instances in `market_lookup_usage` (290 searches and tool calls together, of which search pages may use 170 and the daily fill 250; 29 every-grade answers; 48 counts and sales). Opening a card asks PokeInvest's `get_card_prices` tool by name, which answers with every grade in one call, and falls back to a search. The tools and searches share one limit, and a refusal pauses that kind for as long as PokeInvest asks. Never spread requests over keys or addresses to get past them. When they are used up, raw prices still come live from TCGdex. `/api/cron/refresh-prices` refreshes stored raw prices daily, movers first. `LIVE_MARKET_LOOKUPS=false` turns lookups off. Tests: `test/live-market-lookup.test.ts`.
- **Daily prices for the whole catalog:** `/api/cron/sync-prices` copies TCGplayer's market price for about 29,000 cards into `catalog_prices` once a day from the files https://tcgcsv.com publishes (`tcgplayer-sync.server.ts`; matching is in `tcgplayer-catalog.ts`). Its rules: once a day from a scheduled job, never while a visitor waits, a named User-Agent, a pause between requests. Which TCGplayer product is which card is kept in `tcgplayer_groups` and worked out again monthly, or every 3 days for new sets. A match needs the number and the name (or the Pokemon, for Japanese cards) to agree. Tiles and card pages use this price when nothing newer is stored, so a card never opened before still has one. `/api/cron/fill-slabs` spends what visitors left of PokeInvest's day on the biggest movers and most valuable cards without PSA data. The Vercel Hobby plan runs each job once a day, at some point within its hour.
- **Set pages:** `catalog-set-browse.server.ts` lists a set from `cards_catalog`, lays stored prices over all of it, sorts, then cuts pages, so the order always matches the prices shown. It returns null when we do not hold the whole set (`pokemon_sets_dict.total`), and the old live path takes over. `catalog-sync.server.ts` keeps the catalog whole at the start of `/api/cron/sync-prices`: English from the Pokemon TCG API (it often errors, so it retries), Japanese from TCGdex, and sets TCGdex has no list for from TCGplayer's own group, with its pictures. TCGdex numbers the Classic Collection (`30th-c`) differently from `me55c`, so never map those two by number. PriceCharting refuses automated requests, so its set guide is not asked while `FIRST_PARTY_MARKET_ONLY` is on.
- **Name searches:** `searchCatalogByName` in `catalog-set-browse.server.ts` answers Japanese searches, and sorted English ones, from `cards_catalog`, with stored prices laid over every match before sorting and paging. Cards found by name on the official Japanese site (`official-*`) have no collector number, so no price can ever match them. A query in Japanese script is translated to English first, and only Latin accents are stripped, because stripping all marks turns ガ into カ. It returns null when nothing or too much matches, and the old live path takes over. Its Japanese names come from `data/pokemon-names.sqlite`, read into memory by `openInMemory`: the seed scripts leave every file in WAL mode, and on the read-only live site such a file opens but each query fails without a word. `pokemon-sets.sqlite` still has that fault, on purpose for now: it is older than `pokemon_sets_dict`, which the live site therefore uses. To test like the live site, make `data/` read-only and delete the `-shm` and `-wal` files.
- **Japanese sets and prices:** the "+" sets keep their pictures and prices under `SM5+`, not TCGdex's `SM5p` (`catalogSetIdCandidates`). About 1,800 old Japanese cards are only sold as 1st Edition, so that price is shown for `ja--` cards with no other finish, never for English ones. The daily sync also adds promo sets and start decks that only TCGplayer lists (`newSetOf`), but not groups without printed numbers (Diamond & Pearl DP1 to DP5) or groups sharing one set code.
- **PokeInvest key:** a free one (1,000 calls a month, back to zero on the 1st) belongs in `.env.local` and in Vercel as `POKEINVEST_API_KEY`; never commit or print it. With it, searches and the set list are not counted, every other request is one call, and `set-prices/{set}` is one per 10 cards listed, reverse holos and boxes included. Each answer's `x-calls-used` header is the true count, stored as kind `key` in `market_lookup_usage`. Visitors may run 250 calls ahead of an even pace over the month and the daily fill may not (`keyCallCeiling`). `/api/cron/fill-slabs` then runs `slab-key-fill.server.ts`: the most valuable single cards by TCGplayer product number, PSA's count at every grade, then whole sets where more cards are worth $10 than the set costs calls (`planPurchases`), which is mostly sets from before 2012. What was asked about is stored even when nothing is listed, or it would be bought again. Because calls are few, bought prices are renewed after 60 days by the fill or 30 by a visit, and shown for up to 90. Without the key everything works as described above. Tests: `test/pokeinvest-key.test.ts`.
- **Card ids:** when the Pokemon TCG API is slow, lists come from TCGdex with its own ids (`sv08.5-001` for `sv8pt5-1`). Look stored prices up through `catalogSlugCandidates` in `tcgdex-set-ids.ts`. Those lists also carry a guessed price and finish ("Early market estimate"); `hasRealPrice` in `stored-price.ts` tells a guess from a price, and a guess never outranks one. Finished searches are saved in Postgres for 6 hours, so raise `SEARCH_CACHE_KEY_VERSION` when a fix changes what a search returns.
- **Price comparison:** `price-comparison.ts` lists every source's price at one grade (TCGplayer, Cardmarket, PokeInvest, and the median sale on eBay, Goldin, Fanatics Collect and others). An estimate is shown only when no source has a real price. Alt, Collectr, Shiny, PSA's report and PriceCharting are links only: their terms or their servers refuse automated reading, so never copy their prices.
- **Finishes:** a card's finishes come from what is sold (`withKnownFinishes` in `catalog-market.ts`: the daily TCGplayer prices, then our stored copy), never from its rarity, because a finish guessed wrong hid 312 cards' stored grades. Rarity only says which cards come one way (`isInherentHoloPrint`: everything except Common, Uncommon, Rare, Rare Holo and promos), and those never show finish buttons. A reverse holo and a 1st Edition have their own stored row (`finishSlug`: `ecard1-55-reverse-holo`), with their own grades, counts and sales. They are looked up only when somebody chooses the finish (`/api/cards/[slug]/finish`), and such a row must never appear as a card of its own. A price that only comes from sellers' asks is labelled so. Tests: `test/card-finishes.test.ts`.
- **Card page layout:** the grade tiles (`card-market-overview.tsx`) are the page's only list of grades and its only grade control. The chart, the comparison and the sales under them are about the chosen grade, so never add a second list, selector or population total. `priceAtGrade` in `price-comparison.ts` gives the one price of a grade: the price guide's, else the marketplace with the most sales, else our estimate. `price-chart.tsx` draws that grade only and never falls back to another one. Counts the tiles cannot show honestly (collection census, English release, PSA and CGC combined) go in `card-population-sheet.tsx`. Sheets side by side use `.mx-pair`, which gives them one height, so pair only sheets that fill it. More than 24 tiles open on `topGrades` with a "Show all" button; screens under 1200px then also hide the third grader onwards.
- **Currency:** show every amount through `ClientPrice`, never as `$` with a number, or it ignores the currency chosen in Settings.
- **Names:** Japanese cards are shown as "Pikachu (JP)" everywhere through `formatCardDisplayName` and `formatSetDisplayName`, never by the printed name. The catalog's own `english_name` column repeats the Japanese name for most cards, so server code calls `withEnglishName`, which reads `data/japanese-card-names.json`.
- **Card page prices never change after they appear:** the server page reads the stored row first (`stored-card-market.server.ts`, up to 2 seconds, enough for a sleeping Neon database to wake), so the first paint already has every stored grade. `loadSnapshots` returns null when the database did not answer, which is not the same as nothing stored: then no estimates are shown, nothing is edge-cached, and the follow-up request retries once. Slab prices and counts saved inside catalog rows by earlier page views are dropped, because nothing says how old they are. `/api/cards` only adds catalog facts, and `/api/price` never replaces a stored price. Tests: `test/card-detail-stable-prices.test.ts`.
- **Learning cache:** successful searches and card views write through to `data/pokemon-cards-cache.sqlite` (query→card affinity, trust scores, user corrections). Optional `TURSO_DATABASE_URL` + `TURSO_AUTH_TOKEN` sync learned cards across serverless instances.

- **Refused sites:** `fetchPublicPageText` and Collectr do nothing while `FIRST_PARTY_MARKET_ONLY` is on, so PriceCharting, Magery and Collectr are never asked from a page and no console error appears. The crawler's `fetchPublicPageDirect` names itself and is not affected.
- **Home page cards:** the fan and the ring are the fixed line-up in `src/data/home-cards.ts`. Only today's picks follow the market.
- **Scroll animation:** never put `filter`, `blur` or `mix-blend-mode` on anything that moves, fades or sits behind scrolling content; use soft gradients and box shadows. The browser moves the hero (`hero-recede`, a CSS scroll timeline), and `hero-scene.tsx` only does so where that is missing. The ring's loop sleeps at the top of the page and hides the strip until `data-awake`, and the wheel over it is left to the browser. A `Reveal` must not wrap other `Reveal`s, or everything fades twice.

- **Loading screen:** `boot-pokeball.tsx` and `boot-splash.css` draw the ball, and `pokeball-opening.ts` works out every shape of the opening from one hinge angle, so the lid never leaves the bowl. Change the angles there, not single transforms in the CSS. The app fades in at `OPENING_REVEAL_MS` and the splash is only removed once it has faded out.

### Smoke test path

Home → Search (`/search`) → search "pikachu" → open a card → `/portfolio` (binder).

### Market-data accuracy audit

Exhaustive prod→local validate-fix automation prompt (raw / graded / population / sold comps / chart rubrics): `.cursor/automations/market-accuracy-audit.md`.

### Git and deploy workflow

**Always land work on `redesign/premium-black`. Do not push completed work to `main`.**

This redesign line lives on `redesign/premium-black`. Cloud agents and contributors must:

1. **Work on `redesign/premium-black`** — check out that branch, pull latest, and commit there (or on a `cursor/*` feature branch that merges into it). Do not push redesign, Dex, or card-detail work to `main`.
2. **Push to `redesign/premium-black` when done** — `git push origin redesign/premium-black` after every completed task (or merge the feature branch into it, then push).
3. **Leave `main` alone** unless the user explicitly asks to update it. `main` currently holds the pre-redesign app.
4. Use clear commit messages. Treat every completed task as production-ready on `redesign/premium-black`.

```bash
git checkout redesign/premium-black
git pull origin redesign/premium-black
# ... make changes, commit ...
git push origin redesign/premium-black
```
