import type { Settings } from "../db/types.js";

export interface KellyInput {
  modelProbability: number;
  odds: number; // real decimal odds observed live on BetPawa
  bankroll: number;
  settings: Pick<Settings, "kelly_fraction_cap" | "min_edge_pct" | "min_viable_stake">;
}

export type KellyResult =
  | { abstain: false; stake: number; fullKellyFraction: number; appliedFraction: number; noEdgeFlat?: boolean }
  | { abstain: true; reason: string };

// 2026-08-24: explicit user decision to never abstain on a match for lack of
// edge — "we need to bet on every match." Kelly's formula has no stake to
// offer when there's no edge (f* is mathematically <= 0 exactly when the
// model's probability doesn't beat the market's implied probability), so
// there's no Kelly-derived number to fall back to here — this flat amount is
// a deliberate override of the model's judgment, not a sizing calculation.
const NO_EDGE_FLAT_STAKE = 2000;

/**
 * Fractional Kelly: f* = p - (1-p)/b, where b = odds - 1. Stake is capped at
 * settings.kelly_fraction_cap of full Kelly (default quarter-Kelly).
 *
 * Never abstains for lack of edge — falls back to NO_EDGE_FLAT_STAKE instead
 * (see its comment). Still abstains when the resulting *Kelly* stake is too
 * small to be meaningful — a too-small Kelly stake must never be rounded UP
 * to a floor, since that silently overrides the sizing discipline in the
 * wrong direction (a bigger bet than Kelly endorsed).
 */
export function computeKellyStake(input: KellyInput): KellyResult {
  const { modelProbability: p, odds, bankroll, settings } = input;

  if (odds <= 1) {
    return { abstain: true, reason: `invalid odds ${odds} (must be > 1)` };
  }

  const b = odds - 1;
  const q = 1 - p;
  const fullKellyFraction = p - q / b;

  if (fullKellyFraction <= 0) {
    return {
      abstain: false,
      stake: NO_EDGE_FLAT_STAKE,
      fullKellyFraction,
      appliedFraction: 0,
      noEdgeFlat: true,
    };
  }

  const edgePct = (p - 1 / odds) * 100;
  if (edgePct < settings.min_edge_pct) {
    return {
      abstain: false,
      stake: NO_EDGE_FLAT_STAKE,
      fullKellyFraction,
      appliedFraction: 0,
      noEdgeFlat: true,
    };
  }

  const appliedFraction = settings.kelly_fraction_cap * fullKellyFraction;
  const stake = Math.round(bankroll * appliedFraction * 100) / 100;

  if (stake < settings.min_viable_stake) {
    return {
      abstain: true,
      reason: `computed stake ${stake} is below min_viable_stake ${settings.min_viable_stake}`,
    };
  }

  return { abstain: false, stake, fullKellyFraction, appliedFraction };
}
