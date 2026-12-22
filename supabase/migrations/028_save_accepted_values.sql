-- The app accepts RIR 0-10 and decimal body fat / training years, but these
-- columns did not: an average RIR above 4 aborted the workout-complete trigger
-- (so Finish failed), and 18.5 % body fat or 1.5 years was refused outright.
-- Widens what is accepted; no stored value changes. Idempotent.
-- Per AGENTS.md, apply to the live project first, then merge.

ALTER TABLE public.daily_logs
  DROP CONSTRAINT IF EXISTS daily_logs_compound_rir_check,
  DROP CONSTRAINT IF EXISTS daily_logs_isolation_rir_check;

ALTER TABLE public.daily_logs
  ADD CONSTRAINT daily_logs_compound_rir_check CHECK (compound_rir BETWEEN 0 AND 10),
  ADD CONSTRAINT daily_logs_isolation_rir_check CHECK (isolation_rir BETWEEN 0 AND 10);

ALTER TABLE public.profiles
  ALTER COLUMN bodyfat_pct TYPE numeric(4, 1),
  ALTER COLUMN goal_bodyfat_pct TYPE numeric(4, 1),
  ALTER COLUMN training_years TYPE numeric(4, 1);
