import type { Settings } from "../db/types.js";

export interface KellyInput {
  modelProbability: number;
  odds: number; // real decimal odds observed live on BetPawa
  settings: Pick<Settings, "min_edge_pct">;
}

export type KellyResult =
  | { abstain: false; stake: number; noEdgeFlat?: boolean }
  | { abstain: true; reason: string };

// 2026-08-25: Kelly sizing removed entirely, per explicit user decision —
// every bet stakes one of two flat amounts, never scaled by edge size or
// bankroll. This followed directly from 2026-08-24's "bet on every match"
// change: once a no-edge bet already had to fall back to a flat stake
// (Kelly has nothing to offer when there's no edge), a bet WITH edge was
// the only remaining case still using proportional sizing — flattening it
// too means the whole system now has one simple rule instead of two.
const NO_EDGE_FLAT_STAKE = 2000;
const EDGE_FLAT_STAKE = 4000;

/**
 * Decides whether a bet has edge (model's probability > the market's
 * implied probability, 1/odds) and returns the corresponding flat stake.
 * Never abstains — every bet places one of the two flat amounts above.
 */
export function computeKellyStake(input: KellyInput): KellyResult {
  const { modelProbability: p, odds, settings } = input;

  if (odds <= 1) {
    return { abstain: true, reason: `invalid odds ${odds} (must be > 1)` };
  }

  const edgePct = (p - 1 / odds) * 100;
  const hasEdge = edgePct >= settings.min_edge_pct;

  if (!hasEdge) {
    return { abstain: false, stake: NO_EDGE_FLAT_STAKE, noEdgeFlat: true };
  }

  return { abstain: false, stake: EDGE_FLAT_STAKE };
}
