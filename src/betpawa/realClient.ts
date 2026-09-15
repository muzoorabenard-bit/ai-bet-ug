import type { BetPawaClient, BetPawaExecutionResult } from "./types.js";
import { AbstainError, PreSubmitError } from "./types.js";
import { openSession, closeSession, type BetPawaSession } from "./session.js";
import { placeBetFlow } from "./placeBet.js";
import { captureConfirmation } from "./screenshot.js";

/**
 * Real Playwright-driven BetPawa client — wired into index.ts as of
 * 2026-08-16. Login, dry-run, and one real live placement (slip
 * #12654578206) have all been verified against the live site.
 */
export const realClient: BetPawaClient = {
  async execute(bet, { dryRun, resolveStake }): Promise<BetPawaExecutionResult> {
    // openSession() itself is inside the try now (2026-08-22 fix) — it used
    // to be outside, so a login/homepage-load failure (seen live: BetPawa's
    // page rendering degraded, stuck on loading skeletons) propagated as an
    // uncaught, unclassified error instead of the retryable PreSubmitError
    // it actually is — nothing was ever submitted at that point.
    let session: BetPawaSession | undefined;

    try {
      try {
        session = await openSession();
      } catch (err) {
        // Nothing was ever submitted if we can't even log in — always safe
        // to retry, regardless of the underlying error's own type.
        throw new PreSubmitError(
          `failed to open BetPawa session: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const result = await placeBetFlow(session.page, bet, { dryRun, resolveStake });

      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          submittedOdds: result.observedOdds,
          stakePlaced: result.stake,
          kellyFractionApplied: result.kellyFractionApplied,
          noEdgeFlat: result.noEdgeFlat,
          balanceCapped: result.balanceCapped,
        };
      }

      const screenshotPath = await captureConfirmation(session.page, bet.id);

      return {
        ok: true,
        dryRun: false,
        submittedOdds: result.observedOdds,
        stakePlaced: result.stake,
        kellyFractionApplied: result.kellyFractionApplied,
        noEdgeFlat: result.noEdgeFlat,
        balanceCapped: result.balanceCapped,
        slipRef: result.slipRef,
        screenshotPath,
      };
    } catch (err) {
      if (err instanceof AbstainError) {
        return { ok: false, dryRun, errorMessage: err.message, abstained: true };
      }
      if (err instanceof PreSubmitError) {
        return { ok: false, dryRun, errorMessage: err.message, preSubmitFailure: true };
      }

      // 2026-09-15: genuinely-ambiguous post-confirm failures (balance
      // didn't move as expected) previously gave no way to see what BetPawa
      // actually showed — only the balance delta. A screenshot here is a
      // zero-selector-dependency way to see the real page state (an error
      // toast, a stake-limit dialog, anything) without needing to know
      // BetPawa's exact DOM in advance. Best-effort: a screenshot failure
      // must never mask the real error.
      let screenshotPath: string | undefined;
      if (session) {
        try {
          screenshotPath = await captureConfirmation(session.page, bet.id);
        } catch {
          // ignored — see comment above
        }
      }

      return {
        ok: false,
        dryRun,
        errorMessage: err instanceof Error ? err.message : String(err),
        screenshotPath,
      };
    } finally {
      if (session) await closeSession(session);
    }
  },
};
