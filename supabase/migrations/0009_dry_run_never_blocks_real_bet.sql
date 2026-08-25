-- 2026-08-25: a dry-run simulation must never permanently block a real
-- placement attempt on the same match. This bit today: dry_run defaulted to
-- true on every recommendation until earlier today, so a manual dry-run test
-- run this morning (verifying an unrelated selector fix) left a
-- 'dry_run_success' row behind, and the duplicate-submission guard then
-- refused to let the real bet through for the rest of the day -- a real
-- opportunity skipped for a bookkeeping reason, not a risk one.
--
-- The guard's actual job (per its original comment) is stopping the SAME
-- REAL bet from being submitted twice -- dry_run_success was never a
-- meaningful signal for that, since no real money or BetPawa state was ever
-- touched. Narrowing it to in_progress/success only keeps the real
-- protection (never place a live bet twice) while no longer conflating it
-- with "we already simulated this once."
--
-- Applied directly against the live database 2026-08-25 (via supabase db
-- query) ahead of this file's commit, to unblock a same-day match before
-- kickoff -- this file documents/replays that change for anyone re-running
-- migrations from scratch.

drop index if exists uq_bet_placements_active_attempt;

create unique index if not exists uq_bet_placements_active_attempt
  on bet_placements(recommended_bet_id)
  where status in ('in_progress', 'success');
