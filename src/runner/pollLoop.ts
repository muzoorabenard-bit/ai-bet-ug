import { env } from "../config/env.js";
import { getSettings, rolloverWeekIfDue } from "../db/settings.repo.js";
import { getApprovedActionable } from "../db/recommendedBets.repo.js";
import { processBet } from "./processBet.js";
import { logger } from "./logger.js";

export async function runOneCycle(): Promise<void> {
  let settings = await getSettings();
  settings = await rolloverWeekIfDue(settings);

  const candidates = await getApprovedActionable();
  if (candidates.length === 0) {
    logger.debug("no approved actionable bets");
    return;
  }

  logger.info({ count: candidates.length }, "processing approved bets");

  // Sequential, not parallel: avoids concurrent BetPawa sessions racing on
  // one account/browser context. Re-fetches settings (specifically
  // current_bankroll) before each bet rather than reusing the snapshot from
  // above — stake sizing (guardrails/stakeSizing.ts) is a function of
  // current_bankroll, so on a multi-fixture cycle each bet must see the
  // balance after prior bets in this same cycle already staked (and after
  // any concurrent settlement write from project-pi), not a stale figure
  // shared across the whole cycle.
  for (const bet of candidates) {
    settings = await getSettings();
    await processBet(bet, settings);
  }
}

export async function startPollLoop(): Promise<void> {
  logger.info({ intervalSeconds: env.POLL_INTERVAL_SECONDS }, "starting poll loop");

  // eslint-disable-next-line no-constant-condition
  while (true) {
    try {
      await runOneCycle();
    } catch (err) {
      logger.error({ err }, "poll cycle failed unexpectedly");
    }
    await sleep(env.POLL_INTERVAL_SECONDS * 1000);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
