# AI Bet UG

A soccer value-betting runner for the top 5 European leagues (EPL, La Liga, Serie A, Bundesliga, Ligue 1). Picks come from **Project Pi** (`../project-pi`, a separate repo whose `analyze-matches` Supabase Edge Function shares this exact Supabase project — see "Where picks come from" below); this repo's job is turning an approved pick into an actual BetPawa bet. Supabase holds all state (recommended bets, placements, settings, bankroll); a local Node/TypeScript process polls it and drives Playwright to place bets on BetPawa.

## ⚠️ Read this before flipping anything live

- BetPawa has no public betting API. Automated placement means Playwright driving your own logged-in account through their real website. This almost certainly breaches their Terms of Service — risk of account limitation, bet voiding, or forfeiture of funds. That's a risk you accepted going in; this project just tries to make the engineering side of it as safe as possible.
- **Fully autonomous as of 2026-08-16 — no human reviews an individual bet before it places for real.** Earlier versions of this project required a human to manually flip every `recommended_bets` row to `approved` in Supabase Studio before anything could place, regardless of dry-run state. That gate is gone by deliberate operator choice: `resolve-events` now auto-approves a bet the moment its BetPawa URL resolves (`src/db/recommendedBets.repo.ts`'s `autoApprove`), on its own daily schedule (`.github/workflows/resolve-events.yml`). **2026-09-14: the weekly drawdown breaker and kill switch were removed entirely, per explicit operator decision.** What's left standing between a Claude pick and real money is purely: the stake caps and the duplicate-placement guard — see "Money management" below (as of 2026-09-17, stake sizing no longer has any abstain-on-no-edge path either — every valid pick gets a tiered stake). There is no automated stop-loss anymore and no sanity check on whether an individual pick actually makes sense.
- `settings.dry_run_default` still exists and still governs whether an approved bet places for real or simulates — check it before assuming anything below is live.
- **Pre-submission failures retry automatically; post-submission ones don't (2026-08-22).** A failure before the confirm button is ever clicked (page load, market card lookup, odds read — nothing submitted yet) is safe to retry, since there's no risk of a duplicate bet — `processBet.ts` reverts the row to `approved` and the next cycle tries again, up to 10 attempts (`PreSubmitError` in `betpawa/types.ts`). A failure from the confirm click onward stays genuinely ambiguous (did it go through or not?) and is never auto-retried — a blind retry there risks placing the same bet twice, a worse outcome than missing it. Both cases notify Telegram; only the second needs you to actually look at anything.

## Setup

1. `npm install`
2. `npx playwright install chromium` (or `npm run playwright:install`)
3. Copy `.env.example` to `.env` and fill in:
   - `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` — from **this project's own Supabase project** (also Project Pi's — they're deliberately the same project). Service-role key only — it bypasses RLS and must never be shipped to a browser/frontend.
   - `BETPAWA_PHONE` / `BETPAWA_PASSWORD` — your own account. Never commit this file, never paste these into chat.
4. Apply the schema to your Supabase project — either:
   - Paste each file in `supabase/migrations/` into the Supabase SQL Editor in order, or
   - Run `SUPABASE_DB_URL="postgresql://postgres:<db-password>@db.<project-ref>.supabase.co:5432/postgres" npm run migrate` (the DB password is under Project Settings → Database — this is a one-off env var for this command only, never put it in `.env`). Tracks applied files in a `schema_migrations` table, so re-running is safe.
5. Sanity-check RLS: in Supabase Studio, confirm the `settings` table has exactly one row. Then confirm the anon/public key **cannot** read any of the four ai-bet-ug tables (RLS is enabled with zero policies granted to anon/authenticated — only the service-role key, used solely by this local runner, can access them).

## Where picks come from

Project Pi computes a Poisson model + a heuristic "Pressure Model" + situational signals (relegation desperation, draw-trap flags) from football-data.org fixtures/stats, then asks Claude to pick a bet. Its `analyze-matches` function (in the separate `project-pi` repo, not here) writes to its own `recommendations` table **and**, in the same run, bridges into this project's `recommended_bets` — mapping `bet_type`/`pick` onto BetPawa's actual market vocabulary: `1X2`, `Double Chance`, `BTTS`, `Over/Under 2.5`, `Draw No Bet`. Over/Under 2.5 was briefly retired (2026-08-16) as too risky, then reinstated (2026-08-17) by operator call. Draw No Bet was excluded from the very start of this project ("no confirmed BetPawa market for it yet") until 2026-08-22, when live recon confirmed BetPawa does offer it ("Draw No Bet | Full Time", labels "1"/"2") — it's the one market with a genuine void/push outcome (a draw refunds the stake; see `determineOutcomeForBet` in `settle-results`), and `model_probability` for it is `P(win | not a draw)` rather than the raw Poisson win probability, since Kelly needs the probability conditional on the bet actually resolving. Persists `model_probability` and `pi_match_id` (links back to Project Pi's own `matches` row, used by settlement — see below), and leaving `bookmaker_event_url` null (a Deno edge function can't run Playwright). `recommended_stake` (a flat confidence-tier number) is written too but is purely an **advisory display value** for the human approval step — it never governs real money; see "Money management" below for what actually decides the stake.

That URL gets filled in automatically once a day (05:20 UTC, via `.github/workflows/poll.yml`), or manually any time:

```sh
npm run resolve-events
```

Fuzzy-matches each pending bet's team names (`src/betpawa/resolveMatch.ts`) against the relevant BetPawa league page (league→id map in `src/betpawa/leagues.ts`) and fills in `bookmaker_event_url`. Best-effort and conservative — leaves it null and logs a warning rather than guessing wrong; those rows stay `pending_review` (i.e. never auto-approved, never placed) until someone pastes a URL in manually. On a successful resolve, the bet is **auto-approved in the same step** (see the autonomy note above) — there's no separate review between "URL found" and "eligible to place."

Status as of 2026-08-16: verified working end-to-end against real fixtures (`recommendations` had been silently stalled since 2026-05-11 on exhausted Anthropic credits — topped up and fixed, along with three bugs found in the process: extended-thinking mode silently eating the whole `max_tokens` budget on some matches with no text output — fixed by disabling `thinking` and raising `max_tokens` to 2000; one match's failure aborting the whole batch instead of just that match — fixed with per-match error isolation; and a dedup check comparing recommendation-insertion time against the *fixture's* date rather than checking match_id existence outright — fixed, was silently producing duplicate picks whenever analysis ran the night before a fixture's date).

## Money management: flat staking and settlement

**A note on targets**: this system is built for a realistic, sustainable weekly return with strict risk controls — not to force any specific profit target. Treat any single good week as upside, not the baseline.

**Pure probability-tiered stake sizing (2026-09-17, replacing fractional-Kelly sizing from 2026-09-14)** — the real stake is decided in `processBet.ts`'s `resolveStake` callback, invoked from inside `placeBet.ts` right after the real odds are read live from BetPawa (not a second page navigation — see the doc comment on `ResolveStake` in `betpawa/types.ts` for why). `src/guardrails/stakeSizing.ts`'s `computeStake` sizes the stake purely off `model_probability` in fixed tiers (currently: ≥85% → 15% of `current_bankroll`, ≥70% → 10%, ≥55% → 5%, below that → 3% — raised from an initial 5%/3%/2%/1% the same day, per explicit user decision to risk more on high-probability picks), floored at `settings.min_viable_stake`. **This is a deliberate, explicit tradeoff, not an oversight**: Kelly was removed specifically because it sizes by *edge* (model probability vs. what BetPawa's live odds imply), and a real case — a "High confidence" 83.9%-probability pick where BetPawa's odds implied an even higher 95.2% — got sized down to the no-edge floor under Kelly despite being a strong pick by the model's own read. The new formula ignores the bookmaker's price entirely, so it also means the system will now size its biggest stakes into short-priced favorites even when the market has already fully (or over-) priced that outcome — the classic slow-bleed way favorites-bettors lose money long-run, since one loss at a short price erases many wins' profit. `settings.kelly_fraction_cap`/`min_edge_pct` are no longer read by anything (left in the `settings` schema, same as `kill_switch`/`weekly_drawdown_limit_pct` above). The "bet on every match" rule from 2026-08-24 still holds — there's no abstain path for low probability, only the lowest tier. `bet_placements.kelly_fraction_applied` (name unchanged for now) holds the tier fraction applied (e.g. `0.05`), and the Telegram notification shows it as "N% bankroll tier".

**Settlement pipeline** (lives in Project Pi — `supabase/functions/settle-results/index.ts`, hourly cron): the piece that closes the loop nothing else in this project ever did before — checking whether a placed bet actually won. Three idempotent phases, each re-deriving its own worklist every run (a crash between phases just means the next scheduled run resumes cleanly): (1) fetch real results from football-data.org for matches whose kickoff has passed, (2) settle Project Pi's own `recommendations.result` dashboard column, (3) settle `bet_placements` (`result`/`payout`/`settled_at`) and update the bankroll via the atomic `append_bankroll_entry()` Postgres function — the only legal way to write `bankroll_ledger` now, since settlement (Project Pi, on its own schedule) and the poll loop (this repo) are two independent, concurrent writers. Verified end-to-end this session with synthetic won-bet data (correct win/payout/ledger entry, confirmed idempotent on replay).

**No automated stop-loss (removed 2026-09-14).** The weekly drawdown breaker and kill switch were deleted per explicit operator decision — `pollLoop.ts` no longer checks realized P&L or halts betting for any reason short of the per-bet/per-day stake caps below. Nothing now stops a bad run before it happens; `week_start_bankroll`/`weekly_drawdown_limit_pct` remain in the `settings` schema but are unread.

**Before trusting any of this with real stakes**: `settings.max_stake_per_bet`/`max_daily_stake_total` were raised to effectively-unlimited (1,000,000 / 1,000,000) per explicit user decision on 2026-09-14 — with no automated stop-loss (see above) and no per-bet cap, the tier percentages in `guardrails/stakeSizing.ts` are now the *primary* real-money risk control (15%/10%/5%/3% of `current_bankroll` by probability tier, as of 2026-09-17). Unlike Kelly, these tiers have no mathematical relationship to edge or long-run growth — they're a direct expression of risk tolerance, tunable in that one file. At these percentages, two 85%+-tier picks landing (and losing) the same day is a ~30% bankroll hit, with nothing in the system currently capping how many high-tier picks can land on one day. The model's probability estimates also haven't been backtested against real outcomes yet (the backtest framework in `project-pi` exists specifically to check this once enough settled fixtures accumulate — see that repo's `BACKTEST_ASSESSMENT.md`), so a probability-tiered stake is only ever as trustworthy as that unverified number. `settings.min_viable_stake` (currently 500) is a floor under every tier, not a ceiling.

## Proving the state machine (no real BetPawa involved)

`src/betpawa/index.ts` exports `realClient` (see "BetPawa automation status" below) — for pipeline-only testing that never opens a browser, temporarily swap it to `stubClient` (simulates the shape of a placement, including exercising the `resolveStake` callback with a fake odds value, so stake-sizing/guardrail behavior gets tested too), then swap back to `realClient` afterward. This lets you verify guardrails, dry-run, and the duplicate-placement guard in isolation before any real automation risk.

```sh
npm run seed-fake-bet     # inserts one fake recommended_bet, status='pending_review'
```

Then in Supabase Studio, flip that row's `status` to `approved`.

```sh
npm run run-once          # runs a single poll cycle
```

You should see a `dry_run_success` row appear in `bet_placements` and the `recommended_bets` row move to `placed`. Try seeding + approving the same bet twice in quick succession and running `run-once` — the second attempt should be blocked by the duplicate-placement guard (backed by a Postgres partial unique index, not just application logic).

## BetPawa automation status

`src/betpawa/index.ts` exports `realClient` — **live as of 2026-08-16**. Login, dry-run, and one real placement (Double Chance/X2 on RCD Espanyol de Barcelona v Levante UD, stake UGX 2, slip #12654578206) have all been verified against the live site.

Two site-specific quirks baked into the code: it's a client-rendered SPA (`session.ts`/`placeBet.ts` wait for a fixed delay after navigation rather than `networkidle`, since match pages stream live odds continuously and never go idle), and the mobile-number field wants the **local number without the `256` prefix** (stripped automatically from `BETPAWA_PHONE`).

**Important lesson from that first live bet**: `SELECTORS.betSlip.confirmationBanner` was an unverified guess and turned out wrong — the "Place bet" click succeeded for real (balance dropped by exactly the stake) but the banner selector never matched, so `placeBetFlow` threw and the bet was initially recorded as `failed` even though it had genuinely succeeded. **`placeBet.ts` no longer trusts the banner as the success signal** — it reads the account balance before and after clicking confirm and treats a balance drop matching the stake as the authoritative success signal, regardless of whether any banner text matched. The banner selector is now purely a best-effort bonus for capturing a slip reference; a miss there is harmless and no longer fails the placement. If you ever see a `failed` bet_placements row for a live (non-dry-run) attempt, still double check BetPawa's "My Bets" / balance manually before re-approving — the balance check is much more reliable than a banner guess, but "manually verify before any retry" remains the right instinct any time a live placement errors.

To run a dry-run proof before trusting a new market/selection combo (or after any code change to the placement path) — since approval is now automatic, the only manual lever left is `dry_run_default` itself:

1. With `settings.dry_run_default = true`, let `resolve-events` auto-approve a bet normally, then `npm run run-once` — this really logs into BetPawa, navigates to the match, reads live odds for the right market/selection, fills the stake, and stops. Check `bet_placements.submitted_odds` looks sane for the market.
2. Only after a clean dry run: flip `settings.dry_run_default = false` (globally — there's no longer a manual per-bet review step to scope it to a single row). The very next bet that auto-approves will place for real.

## Running continuously

```sh
npm start
```

Polls every `POLL_INTERVAL_SECONDS` (default 30s). Stop it with Ctrl+C — there is no kill switch to leave on as a no-op anymore (removed 2026-09-14). `resolve-events` isn't part of this loop — it runs on its own schedule (see below) since it only needs to happen roughly once a day, not every poll cycle. Useful for local testing, but `npm start` only acts while this process is actually running on some machine — see below for running independent of any one PC.

## Running independent of any one PC (GitHub Actions)

`.github/workflows/poll.yml` has two scheduled jobs: `run-once` (`npm run run-once`, every 30 min — places anything already `approved`) and `resolve-events` (`npm run resolve-events`, daily at 05:20 UTC, 15 min after Project Pi's `analyze-matches` cron — resolves fresh picks' BetPawa URLs and, in fully-autonomous mode, auto-approves them in the same step). Both run on GitHub's infrastructure, not a continuously-running process. Nothing in the system is time-critical until a bet is already approved — real odds are read live from BetPawa at execution time regardless of how long a `recommended_bets` row sat `approved` first — so these scheduled cadences lose nothing versus true continuous polling.

**One-time setup**, since this needs your GitHub account access I don't have in this session:

1. Create a **private** GitHub repo for this project (private matters here — the code and README document real automated bet placement that breaches BetPawa's ToS; keep that out of a public repo even though secrets themselves are equally safe either way).
2. `git remote add origin <your-repo-url>` and `git push -u origin main`.
3. In the repo's Settings → Secrets and variables → Actions, add: `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `BETPAWA_PHONE`, `BETPAWA_PASSWORD` (same values as your local `.env`).
4. Confirm it works: Actions tab → "Poll loop" → Run workflow (manual trigger via `workflow_dispatch` runs both jobs, don't wait for the schedule) → check both the `run-once` and `resolve-events` job logs.

**Real tradeoff worth knowing**: `storageState/betpawa.json` (the saved login session) is gitignored on purpose — it's a live session credential, not something to commit. That means every Actions run logs in fresh, from a GitHub-hosted runner's datacenter IP rather than a stable home IP, and never reuses a session. That's a meaningfully different fingerprint than how the one real bet this project has placed so far was tested (this PC, one persistent session). It's a plausible contributor to account-review risk on top of the automation risk already accepted — worth watching "My Bets"/account status a bit more closely once this is live, especially in the first few days.

Also watch Actions usage under repo Settings → Billing if the repo is private (~2000 free minutes/month) — loosen the cron in `poll.yml` (e.g. `*/45 * * * *` or hourly) if it's burning through the budget faster than expected.

## Notifications (Telegram)

With per-bet human review gone (see "Fully autonomous" above), Telegram is the only thing that tells you something happened without opening Supabase. `src/notify/telegram.ts` is a best-effort side channel — a Telegram failure never breaks placement or settlement, it just logs and moves on. Fires on:

- **Placement** (`processBet.ts`) — a bet places (dry-run or real, clearly labeled) or fails outright (a failed placement needs a human to review and manually re-approve it — with nobody watching Studio by default, this is the only thing that surfaces that).
- **Settlement** (win/loss/void — lives in the separate `project-pi` repo's `settle-results` function, since that's where settlement runs).

Uses a **dedicated bot** ("AI Bet UG Alerts"), not project-pi's existing Telegram setup. That existing setup turned out to be a shared-project trap: `project-pi`'s Supabase project (`vkaprrhkmbbhagcidaka`) is also the backend for an unrelated app, **`project-lydia`** (SMS finance tracking + meeting reminders, via `telegram-webhook`/`sms-ingest`/`lydia-meeting`), which already owned the generic secret names `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID` on that project for its own, different bot. Reusing those names for this feature's first version silently redirected/broke Lydia's bot (2026-08-16) until caught and fixed. `settle-results` now reads `AI_BET_TELEGRAM_BOT_TOKEN`/`AI_BET_TELEGRAM_CHAT_ID` instead — deliberately distinct names, own bot, no collision.

**If you ever add a Supabase secret on the `project-pi` project**: check `supabase secrets list --project-ref vkaprrhkmbbhagcidaka` first and never reuse an existing generic-sounding name without confirming what else on that project depends on it.

Set `TELEGRAM_BOT_TOKEN`/`TELEGRAM_CHAT_ID` in **this repo's own** `.env` locally and as **this repo's own** GitHub Actions secrets (same pattern as the other four — these are ai-bet-ug's own Node/Actions secrets, a completely separate store from project-pi's Supabase secrets, so no collision risk here) to enable placement/failure/drawdown notifications. Leave both unset to disable — nothing else changes, notifications just silently no-op.
