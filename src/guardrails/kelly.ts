import type { Settings } from "../db/types.js";

export interface KellyInput {
  modelProbability: number;
  odds: number; // real decimal odds observed live on BetPawa
  settings: Pick<Settings, "min_edge_pct" | "kelly_fraction_cap" | "current_bankroll" | "min_viable_stake">;
}

export type KellyResult =
  | { abstain: false; stake: number; noEdgeFlat?: boolean; kellyFraction?: number }
  | { abstain: true; reason: string };

// 2026-09-14: flat stakes removed, per explicit user decision, in favor of
// fractional-Kelly sizing scaled by edge and current bankroll — but the
// "bet on every match" rule (2026-08-24) stays: true Kelly abstains with no
// edge (f* <= 0 whenever modelProbability <= impliedProbability), which
// would silently reintroduce skipped matches. Instead, a no-edge match
// falls back to a flat percentage of bankroll (NO_EDGE_BANKROLL_PCT) rather
// than abstaining or using a fixed UGX amount, so every match still gets a
// bet and the amount still scales with bankroll size either way.
const NO_EDGE_BANKROLL_PCT = 0.02;

/**
 * Full Kelly criterion: f* = (b*p - q) / b, where b = net decimal odds
 * (odds - 1), p = model's win probability, q = 1 - p. Scaled down by
 * settings.kelly_fraction_cap (fractional Kelly — reduces variance versus
 * full Kelly, standard practice since full Kelly is very aggressive).
 * Never abstains: no-edge matches get a flat 2%-of-bankroll stake instead
 * of the mathematically-correct zero, per the "bet every match" policy.
 */
export function computeKellyStake(input: KellyInput): KellyResult {
  const { modelProbability: p, odds, settings } = input;

  if (odds <= 1) {
    return { abstain: true, reason: `invalid odds ${odds} (must be > 1)` };
  }

  const edgePct = (p - 1 / odds) * 100;
  const hasEdge = edgePct >= settings.min_edge_pct;

  if (!hasEdge) {
    const stake = Math.max(settings.current_bankroll * NO_EDGE_BANKROLL_PCT, settings.min_viable_stake);
    return { abstain: false, stake, noEdgeFlat: true };
  }

  const b = odds - 1;
  const q = 1 - p;
  const fullKellyFraction = (b * p - q) / b;
  const kellyFraction = fullKellyFraction * settings.kelly_fraction_cap;
  const stake = Math.max(settings.current_bankroll * kellyFraction, settings.min_viable_stake);

  return { abstain: false, stake, kellyFraction };
}
