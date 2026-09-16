import type { Page } from "playwright";
import type { RecommendedBet } from "../db/types.js";
import { SELECTORS } from "./selectors.js";
import { findMarketCardButtons, getMarketCardButtonHandle } from "./marketCard.js";
import { readBalance } from "./session.js";
import { AbstainError, PreSubmitError, type ResolveStake } from "./types.js";

export interface PlaceBetFlowResult {
  observedOdds: number;
  stake: number;
  kellyFractionApplied?: number;
  noEdgeFlat?: boolean;
  balanceCapped?: boolean;
  slipRef?: string;
}

// Floor below which a real-balance-capped stake isn't worth attempting —
// avoids submitting a dust-sized bet just because a sliver of balance
// remained after clamping. Independent of settings.min_viable_stake (a
// stake-sizing concern); this one only ever fires post-cap.
const MIN_STAKE_AFTER_BALANCE_CAP = 100;

const ODDS_MOVEMENT_TOLERANCE = 0.1; // abort live placement if odds moved against us by more than this

// Maps recommended_bets.selection to the exact label BetPawa shows on the
// button, per market. Double Chance/BTTS/Over-Under selections already match
// BetPawa's own labels 1:1 (chosen that way in analyze-matches's bridge
// code); 1X2 and Draw No Bet's Home/Away need translating to 1/2 (same
// numeric convention BetPawa uses for both markets).
export const SELECTION_LABELS: Record<string, Record<string, string>> = {
  "1X2": { Home: "1", Draw: "X", Away: "2" },
  "Double Chance": { "1X": "1X", X2: "X2", "12": "12" },
  BTTS: { Yes: "Yes", No: "No" },
  "Over/Under 2.5": { "Over 2.5": "Over 2.5", "Under 2.5": "Under 2.5" },
  "Draw No Bet": { Home: "1", Away: "2" },
};

/**
 * Navigates to the given bet's match page, locates the right market card and
 * selection button, verifies the odds on offer, resolves the real stake via
 * the injected callback (stake sizing happens in processBet.ts, not here —
 * see resolveStake's doc comment in betpawa/types.ts), and either:
 * - dryRun=true: stops before any confirm click, returns the observed odds/stake only.
 * - dryRun=false: clicks through to confirm and returns the slip reference.
 *
 * Throws AbstainError when resolveStake declines (no edge / guardrail
 * blocked) — the runner treats that as a deliberate skip, not a failure.
 * Throws a plain Error on any unexpected state (unsupported market,
 * selection not found, odds moved beyond tolerance, balance didn't move as
 * expected) — the runner treats that as a 'failed' placement.
 */
export async function placeBetFlow(
  page: Page,
  bet: RecommendedBet,
  opts: { dryRun: boolean; resolveStake: ResolveStake },
): Promise<PlaceBetFlowResult> {
  const heading = (SELECTORS.marketHeadings as Record<string, string>)[bet.market];
  if (!heading) {
    throw new Error(`unsupported market '${bet.market}' — no known BetPawa market heading`);
  }
  const labelMap = SELECTION_LABELS[bet.market];
  const wantedLabel = labelMap?.[bet.selection];
  if (!wantedLabel) {
    throw new Error(`unrecognized selection '${bet.selection}' for market '${bet.market}'`);
  }
  if (!bet.bookmaker_event_url) {
    throw new Error("recommended_bets.bookmaker_event_url is not set — cannot navigate to the match");
  }

  // Match pages stream live odds continuously (websocket/polling), so
  // "networkidle" never fires here — domcontentloaded + a fixed wait instead.
  // Wrapped: a slow/degraded BetPawa page load (seen live 2026-08-22 — page
  // shell rendered but real content stayed on loading skeletons indefinitely)
  // is exactly the transient case PreSubmitError exists for.
  try {
    await page.goto(bet.bookmaker_event_url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForTimeout(4000);
  } catch (err) {
    throw new PreSubmitError(`failed to load match page: ${err instanceof Error ? err.message : String(err)}`);
  }

  const buttons = await findMarketCardButtons(page, heading);
  if (!buttons) {
    throw new PreSubmitError(`could not locate the "${heading}" market card on the match page`);
  }
  const target = buttons.find((b) => b.label === wantedLabel);
  if (!target) {
    throw new PreSubmitError(`could not find selection '${wantedLabel}' within the "${heading}" market card`);
  }

  const observedOdds = Number.parseFloat(target.odds);
  if (Number.isNaN(observedOdds)) {
    throw new PreSubmitError(`could not parse odds "${target.odds}"`);
  }

  // bookmaker_odds is null for picks sourced from Project Pi (no real odds
  // available at prediction time) — only compare when we actually have a
  // reference to compare against.
  if (bet.bookmaker_odds !== null) {
    const movement = Math.abs(observedOdds - bet.bookmaker_odds);
    if (movement > ODDS_MOVEMENT_TOLERANCE) {
      throw new PreSubmitError(
        `odds moved beyond tolerance: expected ~${bet.bookmaker_odds}, observed ${observedOdds}`,
      );
    }
  }

  const stakeDecision = await opts.resolveStake(observedOdds);
  if (stakeDecision.abstain) {
    throw new AbstainError(stakeDecision.reason);
  }
  const { kellyFractionApplied, noEdgeFlat } = stakeDecision;

  // Stake sizing (processBet.ts/guardrails/stakeSizing.ts) works off
  // settings.current_bankroll — our own tracked ledger, not BetPawa's real
  // balance. That figure can
  // drift from reality (a missed deposit, a misrecorded settlement, a prior
  // ambiguous "balance didn't move as expected" failure that may or may not
  // have actually deducted). The live page balance can't drift — it's
  // ground truth — so it's read here, before committing to an amount, and
  // used as a hard cap. Because each bet in a poll cycle re-reads this
  // fresh, a stake that succeeds immediately reduces what the *next* bet in
  // the same cycle can request too — no separate cross-bet bookkeeping
  // needed, and the total placed across a cycle can never exceed the real
  // balance.
  const availableBalance = await readBalance(page);
  const balanceCapped = stakeDecision.stake > availableBalance;
  // Rounded to 2dp (currency), not just clamped — a raw Kelly float like
  // 8839.223214285717 filled into BetPawa's stake input verbatim triggers
  // its own "Please enter a valid stake" validation and disables the PLACE
  // BET button, which surfaces here as the exact same generic "balance
  // didn't move" error as an actual insufficient-funds rejection would.
  // Root-caused 2026-09-15 via the screenshot captured on failure (see
  // realClient.ts) — three real attempts at three very different stake
  // sizes (full-Kelly and quarter-Kelly) all failed identically, and every
  // screenshot showed this same malformed-input error, nothing to do with
  // balance or a BetPawa-side stake limit.
  const stake = Math.round(Math.min(stakeDecision.stake, availableBalance) * 100) / 100;
  if (stake < MIN_STAKE_AFTER_BALANCE_CAP) {
    throw new AbstainError(
      `real balance (${availableBalance.toFixed(2)}) is below the minimum worth attempting ` +
        `(wanted ${stakeDecision.stake}, floor ${MIN_STAKE_AFTER_BALANCE_CAP})`,
    );
  }

  // Re-located fresh at click time via label-within-card, not clicked via
  // target.dataTestId directly — BetPawa reuses the same data-test-id across
  // every line of an Over/Under card (seen live 2026-08-25: 6 buttons, one
  // shared id), so a bare `[data-test-id="..."]` locator throws a Playwright
  // strict-mode violation instead of picking the right one.
  try {
    const buttonHandle = await getMarketCardButtonHandle(page, heading, wantedLabel);
    if (!buttonHandle) {
      throw new Error(`could not re-locate selection '${wantedLabel}' within the "${heading}" market card at click time`);
    }
    await buttonHandle.click();
  } catch (err) {
    throw new PreSubmitError(
      `failed to click selection '${wantedLabel}': ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  await page.waitForSelector(SELECTORS.betSlip.stakeInput, { timeout: 10000 });
  await page.fill(SELECTORS.betSlip.stakeInput, String(stake));

  if (opts.dryRun) {
    return { observedOdds, stake, kellyFractionApplied, noEdgeFlat, balanceCapped };
  }

  // Balance delta is the authoritative success/failure signal, not any
  // single confirmation-banner selector — verified 2026-08-16 to match the
  // real stake deducted exactly (a banner-only check silently missed a
  // real, successful placement because the selector guess was wrong: the
  // click went through, the money moved, and the code still reported
  // 'failed'). A banner match is still attempted below purely as a
  // best-effort bonus for the slip reference; it never blocks success.
  const balanceBefore = await readBalance(page);
  await page.click(SELECTORS.betSlip.confirmButton);
  await page.waitForTimeout(3000);
  const balanceAfter = await readBalance(page);

  const actualDeducted = balanceBefore - balanceAfter;
  if (Math.abs(actualDeducted - stake) > 0.01) {
    throw new Error(
      `balance did not decrease by the expected stake after clicking confirm — expected -${stake}, ` +
        `observed ${(-actualDeducted).toFixed(2)} (balance ${balanceBefore} -> ${balanceAfter}). ` +
        `Check BetPawa "My Bets" manually before any retry — the click may or may not have gone through.`,
    );
  }

  let slipRef: string | undefined;
  try {
    const banner = await page.waitForSelector(SELECTORS.betSlip.confirmationBanner, { timeout: 5000 });
    slipRef = (await banner.textContent())?.trim();
  } catch {
    // No banner match — not an error. Success is already confirmed above via
    // the balance delta; the real slip id is visible in BetPawa's "My Bets".
  }

  return { observedOdds, stake, kellyFractionApplied, noEdgeFlat, balanceCapped, slipRef };
}
