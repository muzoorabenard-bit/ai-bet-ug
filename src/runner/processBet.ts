import type { RecommendedBet, Settings } from "../db/types.js";
import * as recommendedBets from "../db/recommendedBets.repo.js";
import * as betPlacements from "../db/betPlacements.repo.js";
import * as bankroll from "../db/bankroll.repo.js";
import { checkPreflightGuardrails, checkStakeGuardrails } from "../guardrails/checkGuardrails.js";
import { computeStake } from "../guardrails/stakeSizing.js";
import { betPawaClient } from "../betpawa/index.js";
import type { ResolveStake } from "../betpawa/types.js";
import { notifyTelegram } from "../notify/telegram.js";
import { logger } from "./logger.js";

// A pre-submission failure retries automatically (nothing was ever
// submitted, so no duplicate-bet risk) — but not forever. Kickoff-timing
// guardrails naturally cut this off as the match approaches regardless;
// this cap exists purely for the case of a persistently broken
// match/selector, so it eventually surfaces as a real 'failed' alert
// instead of quietly retrying every cycle for days.
//
// Raised from 10 to 30 (2026-08-25): a real BetPawa slow patch (the same
// one documented earlier — networkidle/login-page timeouts) burned through
// 7 of 10 attempts in ~15 minutes' worth of manual retries with a match's
// kickoff still 5 hours out, which risked giving up while there was still
// plenty of time left before the market closed. 30 attempts at the normal
// 30-minute cron cadence covers a full 15-hour degraded window before
// surfacing a "needs review" alert.
const MAX_PRESUBMIT_ATTEMPTS = 30;

export async function processBet(bet: RecommendedBet, settings: Settings): Promise<void> {
  const log = logger.child({ recommendedBetId: bet.id });

  // 1. Preflight guardrails — everything checkable before the real stake is
  // known. Checked before claiming the row or touching the browser.
  const [activePlacementCount, stakePlacedTodayTotal] = await Promise.all([
    betPlacements.countActivePlacements(bet.id),
    betPlacements.sumPlacedStakeToday(),
  ]);

  const preflightResult = checkPreflightGuardrails({ bet, settings, activePlacementCount });

  if (!preflightResult.allowed) {
    log.warn({ reason: preflightResult.reason }, "preflight guardrail blocked bet, skipping");
    await recommendedBets.setStatus(bet.id, "skipped", preflightResult.reason);
    return;
  }

  // 2. Claim (conditional update) — loses the race gracefully if another
  // process already claimed this row.
  const claimed = await recommendedBets.claimForProcessing(bet.id);
  if (!claimed) {
    log.info("bet was claimed by another process, skipping");
    return;
  }

  // The global dry_run_default can only make things safer, never less safe:
  // it forces dry-run even if the row itself says dry_run=false.
  const dryRun = bet.dry_run || settings.dry_run_default;
  const attemptNumber = await betPlacements.nextAttemptNumber(bet.id);

  const placement = await betPlacements.startPlacement({
    recommendedBetId: bet.id,
    attemptNumber,
    dryRun,
  });

  log.info({ dryRun, attemptNumber }, "placement started");

  // 3. The real stake is decided here, once the real odds are known (see
  // resolveStake's doc comment in betpawa/types.ts) — sized purely by model
  // confidence (see guardrails/stakeSizing.ts; 2026-09-17, replaced
  // edge-over-market-price Kelly sizing per explicit user decision) + a
  // second guardrail pass against that number, never the flat
  // recommended_stake Project Pi wrote days in advance. observedOdds is
  // still read (odds-movement tolerance is checked earlier in
  // placeBet.ts) but no longer feeds the stake amount itself.
  const resolveStake: ResolveStake = async () => {
    if (bet.model_probability === null) {
      return { abstain: true, reason: "recommended_bets.model_probability is not set — cannot decide a stake" };
    }

    const sizing = computeStake({
      modelProbability: bet.model_probability,
      settings,
    });

    if (sizing.abstain) {
      return { abstain: true, reason: sizing.reason };
    }

    const stakeGuardrailResult = checkStakeGuardrails({
      stake: sizing.stake,
      settings,
      stakePlacedTodayTotal,
    });

    if (!stakeGuardrailResult.allowed) {
      return { abstain: true, reason: stakeGuardrailResult.reason };
    }

    return {
      abstain: false,
      stake: sizing.stake,
      kellyFractionApplied: sizing.stakeTierPct,
    };
  };

  try {
    const result = await betPawaClient.execute(bet, { dryRun, resolveStake });

    if (!result.ok) {
      if (result.abstained) {
        await betPlacements.completePlacement(placement.id, {
          status: "aborted_guardrail",
          error_message: result.errorMessage,
        });
        await recommendedBets.setStatus(bet.id, "skipped", result.errorMessage);
        log.info({ reason: result.errorMessage }, "abstained — no edge or a stake guardrail blocked the computed amount");
        return;
      }

      if (result.preSubmitFailure) {
        await betPlacements.completePlacement(placement.id, {
          status: "failed",
          error_message: result.errorMessage,
        });

        if (attemptNumber < MAX_PRESUBMIT_ATTEMPTS) {
          // Nothing was submitted — safe to retry. Revert the claim so the
          // next poll cycle's getApprovedActionable() picks this row back
          // up (still gated by kickoff-timing/duplicate guardrails as usual).
          await recommendedBets.setStatus(
            bet.id,
            "approved",
            `attempt ${attemptNumber} failed before submission, will retry: ${result.errorMessage}`,
          );
          log.warn({ attemptNumber, reason: result.errorMessage }, "pre-submission failure, will retry next cycle");
          if (attemptNumber === 1) {
            await notifyTelegram(
              `🔄 Placement attempt failed before submitting (will retry automatically)\n` +
                `${bet.league}: ${bet.home_team} vs ${bet.away_team}\n${bet.market} — ${bet.selection}\n${result.errorMessage}`,
            );
          }
        } else {
          await recommendedBets.setStatus(
            bet.id,
            "failed",
            `gave up after ${attemptNumber} pre-submission attempts: ${result.errorMessage}`,
          );
          await notifyTelegram(
            `⚠️ PLACEMENT FAILED after ${attemptNumber} attempts — needs review\n` +
              `${bet.league}: ${bet.home_team} vs ${bet.away_team}\n${bet.market} — ${bet.selection}\n${result.errorMessage}`,
          );
        }
        return;
      }

      // Genuinely-ambiguous post-confirm-click failure (balance didn't move
      // as expected) — handled inline here, not via throw/catch below, so
      // result.screenshotPath survives (a bare `throw new Error(message)`
      // would lose it). No automatic retry: see the catch block's comment
      // for why a blind retry here risks placing the bet twice.
      const errorMessage = result.errorMessage ?? "betPawaClient reported failure with no message";
      log.error({ errorMessage, screenshotPath: result.screenshotPath }, "placement failed");
      await betPlacements.completePlacement(placement.id, {
        status: "failed",
        error_message: errorMessage,
        screenshot_path: result.screenshotPath,
      });
      await recommendedBets.setStatus(bet.id, "failed", errorMessage);
      await notifyTelegram(
        `⚠️ PLACEMENT FAILED — needs review\n${bet.league}: ${bet.home_team} vs ${bet.away_team}\n` +
          `${bet.market} — ${bet.selection}\n${errorMessage}` +
          (result.screenshotPath ? `\n📸 Screenshot captured — see the "run-once" workflow run's artifacts on GitHub` : ""),
      );
      return;
    }

    await betPlacements.completePlacement(placement.id, {
      status: dryRun ? "dry_run_success" : "success",
      submitted_odds: result.submittedOdds,
      stake_placed: result.stakePlaced,
      kelly_fraction_applied: result.kellyFractionApplied,
      bookmaker_slip_ref: result.slipRef,
      screenshot_path: result.screenshotPath,
    });

    await recommendedBets.setStatus(bet.id, "placed");

    if (!dryRun && result.stakePlaced) {
      await bankroll.appendEntry({
        changeAmount: -result.stakePlaced,
        reason: "stake_placed",
        betPlacementId: placement.id,
        notes: `${bet.league}: ${bet.home_team} v ${bet.away_team} — ${bet.market}/${bet.selection}`,
      });
    }

    log.info(
      { dryRun, stake: result.stakePlaced, slipRef: result.slipRef, balanceCapped: result.balanceCapped },
      "placement completed",
    );

    const label = dryRun ? "🧪 DRY RUN" : "✅ BET PLACED";
    const tierPct = result.kellyFractionApplied ? `${(result.kellyFractionApplied * 100).toFixed(0)}% bankroll` : undefined;
    await notifyTelegram(
      `${label}${tierPct ? ` (${tierPct} tier)` : ""}` +
        `${result.balanceCapped ? " (⚠️ stake reduced to fit real BetPawa balance)" : ""}\n` +
        `${bet.league}: ${bet.home_team} vs ${bet.away_team}\n${bet.market} — ${bet.selection}\n` +
        `Stake: ${result.stakePlaced} UGX @ ${result.submittedOdds}` +
        (result.slipRef ? `\nSlip: ${result.slipRef}` : ""),
    );
  } catch (err) {
    const errorMessage = err instanceof Error ? err.message : String(err);
    log.error({ errorMessage }, "placement failed");

    // Reached only for failures NOT already handled above as retryable
    // (preSubmitFailure) or as a deliberate abstain: either a genuinely
    // ambiguous post-confirm-click failure (we don't know if the bet went
    // through — see the balance-delta comment in placeBet.ts, a blind retry
    // here risks placing it twice) or a deterministic structural error
    // (unsupported market/selection) that retrying could never fix. Both
    // stay 'failed' with no automatic retry — this notification is the only
    // thing that surfaces "this needs a human" in fully-autonomous mode.
    await betPlacements.completePlacement(placement.id, {
      status: "failed",
      error_message: errorMessage,
    });
    await recommendedBets.setStatus(bet.id, "failed", errorMessage);

    await notifyTelegram(
      `⚠️ PLACEMENT FAILED — needs review\n${bet.league}: ${bet.home_team} vs ${bet.away_team}\n` +
        `${bet.market} — ${bet.selection}\n${errorMessage}`,
    );
  }
}
