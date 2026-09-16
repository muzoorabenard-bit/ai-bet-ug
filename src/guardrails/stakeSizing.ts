import type { Settings } from "../db/types.js";

export interface StakeSizingInput {
  modelProbability: number;
  settings: Pick<Settings, "current_bankroll" | "min_viable_stake">;
}

export type StakeSizingResult =
  | { abstain: false; stake: number; stakeTierPct: number }
  | { abstain: true; reason: string };

// 2026-09-17: replaced fractional-Kelly sizing (guardrails/kelly.ts, now
// deleted) per explicit user decision. Kelly sizes by *edge* — model
// probability vs. what the bookmaker's price implies — and a real case
// (Barcelona, model p=0.839) showed why that frustrated the user: BetPawa's
// live odds (1.05) implied an even higher probability (95.2%) than the
// model's own estimate, so Kelly's edge came out negative and the bet got
// sized down to the flat no-edge floor despite being a "High confidence"
// pick. The user's call: stake should scale with how confident the model
// is, full stop — settings.kelly_fraction_cap and settings.min_edge_pct are
// no longer read by anything (left in the settings table/type rather than
// migrated away, same as kill_switch/weekly_drawdown_limit_pct above).
//
// This is a deliberate, acknowledged tradeoff, not an oversight: it gives up
// Kelly's only real protection — refusing to size up bets where the market
// has already priced in (or past) the model's own confidence. A
// probability-tiered bet on a short-priced, no-value favorite is exactly
// the trade being made here. "bet every match" (2026-08-24) still holds —
// there's no abstain path for low probability, only a smaller tier.
// Raised 2026-09-17 (same day as the tiers themselves) from 5%/3%/2%/1% to
// 15%/10%/5%/3% per explicit user decision to risk more on high-probability
// picks. No daily/per-bet cap currently constrains this in practice —
// settings.max_stake_per_bet/max_daily_stake_total are effectively
// unlimited (1,000,000 each, set 2026-09-14) — so multiple high-probability
// picks landing the same day can stack to a large fraction of bankroll (two
// 85%+ picks losing the same day is a 30% bankroll hit).
const TIERS: { minProbability: number; bankrollPct: number }[] = [
  { minProbability: 0.85, bankrollPct: 0.15 },
  { minProbability: 0.7, bankrollPct: 0.1 },
  { minProbability: 0.55, bankrollPct: 0.05 },
  { minProbability: 0, bankrollPct: 0.03 },
];

export function computeStake(input: StakeSizingInput): StakeSizingResult {
  const { modelProbability: p, settings } = input;

  if (!(p > 0 && p < 1)) {
    return { abstain: true, reason: `invalid model probability ${p} (must be between 0 and 1)` };
  }

  const tier = TIERS.find((t) => p >= t.minProbability)!;
  const stake = Math.max(settings.current_bankroll * tier.bankrollPct, settings.min_viable_stake);

  return { abstain: false, stake, stakeTierPct: tier.bankrollPct };
}
