// Read-only odds capture for project-pi's analytical engine. Navigates and
// reads only — never fills a stake, never clicks "Place bet", never touches
// pollLoop/processBet/placeBet. Reuses the exact same session/resolve/
// market-card code the live placement path already depends on, so there is
// no new BetPawa automation surface to verify — only a new, non-mutating
// use of it.
//
// Writes into project-pi's `matches`/`bookmaker_odds_snapshots` tables
// (same shared Supabase project) — never touches this repo's own
// `recommended_bets`/`bet_placements`/`settings`.

import { openSession, closeSession } from "../betpawa/session.js";
import { resolveBetpawaEventUrl } from "../betpawa/resolveMatch.js";
import { findMarketCardButtons } from "../betpawa/marketCard.js";
import { SELECTORS } from "../betpawa/selectors.js";
import { SELECTION_LABELS } from "../betpawa/placeBet.js";
import { supabase } from "../db/client.js";
import { logger } from "../runner/logger.js";
import type { Page } from "playwright";

// findMarketCardButtons's ancestor-walk (marketCard.ts) can land on a wider
// container than the intended single card — confirmed live 2026-09-14: the
// "Over/Under | Full Time" heading returned 261 buttons for one fixture,
// including handicap lines and correct-score markets, not just the ~12
// goal-line buttons that card actually has. Exact labels never collided in
// practice (only one button is ever labeled exactly "Over 2.5", say), so
// live placement (getMarketCardButtonHandle, same exact-label lookup) isn't
// at risk — but writing every over-collected button here would flood
// bookmaker_odds_snapshots with unrelated markets' prices. Filtering to
// exactly the labels placeBet.ts already knows this market can legitimately
// show (SELECTION_LABELS' values) removes the noise without needing to fix
// marketCard.ts's scoping itself.
const ALLOWED_LABELS: Record<string, Set<string>> = Object.fromEntries(
  Object.entries(SELECTION_LABELS).map(([market, labels]) => [market, new Set(Object.values(labels))]),
);

interface FixtureRow {
  id: string;
  home_team: string;
  away_team: string;
  league: string;
  kickoff_time: string;
}

function parseDateArg(): string {
  const arg = process.argv.find((a) => a.startsWith("--date="));
  return arg ? arg.slice("--date=".length) : new Date().toISOString().slice(0, 10);
}

async function captureOddsForFixture(page: Page, fixture: FixtureRow): Promise<number> {
  const url = await resolveBetpawaEventUrl(page, {
    league: fixture.league,
    homeTeam: fixture.home_team,
    awayTeam: fixture.away_team,
    kickoffAt: fixture.kickoff_time,
  });

  if (!url) {
    logger.warn({ fixtureId: fixture.id }, "no confident BetPawa match found — skipping odds capture");
    return 0;
  }

  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(4000); // client-rendered SPA — same wait used elsewhere against this site

  let written = 0;
  for (const [market, heading] of Object.entries(SELECTORS.marketHeadings)) {
    const buttons = await findMarketCardButtons(page, heading);
    if (!buttons) continue;

    const allowed = ALLOWED_LABELS[market];
    for (const button of buttons) {
      const odds = Number.parseFloat(button.odds.replace(/,/g, ""));
      if (!button.label || Number.isNaN(odds)) continue;
      if (allowed && !allowed.has(button.label)) continue; // discard over-collected buttons from other cards

      const { error } = await supabase.from("bookmaker_odds_snapshots").upsert(
        {
          match_id: fixture.id,
          source: "betpawa",
          market,
          selection: button.label,
          odds,
          captured_at: new Date().toISOString(),
        },
        { onConflict: "match_id,source,market,selection" },
      );
      if (error) {
        logger.error({ fixtureId: fixture.id, market, selection: button.label, error }, "failed to write odds snapshot");
      } else {
        written++;
      }
    }
  }

  return written;
}

async function main() {
  const date = parseDateArg();
  const dayStart = new Date(`${date}T00:00:00Z`).toISOString();
  const dayEnd = new Date(`${date}T23:59:59Z`).toISOString();

  const { data: fixtures, error } = await supabase
    .from("matches")
    .select("id, home_team, away_team, league, kickoff_time")
    .gte("kickoff_time", dayStart)
    .lte("kickoff_time", dayEnd);

  if (error) throw error;
  if (!fixtures?.length) {
    logger.info({ date }, "no fixtures found for this date");
    return;
  }

  logger.info({ date, count: fixtures.length }, "capturing BetPawa odds for fixtures");
  const session = await openSession();

  let totalWritten = 0;
  try {
    for (const fixture of fixtures as FixtureRow[]) {
      const written = await captureOddsForFixture(session.page, fixture);
      totalWritten += written;
      logger.info({ fixtureId: fixture.id, home: fixture.home_team, away: fixture.away_team, written }, "captured");
      await session.page.waitForTimeout(2000); // spacing between fixtures, matching this site's other automation
    }
  } finally {
    await closeSession(session);
  }

  logger.info({ fixtures: fixtures.length, oddsSnapshotsWritten: totalWritten }, "capture-odds done");
}

main().catch((err) => {
  logger.error({ err }, "capture-odds failed");
  process.exit(1);
});
