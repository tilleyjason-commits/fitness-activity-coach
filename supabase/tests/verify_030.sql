-- Local Postgres verification for migration 030 (after supabase_stub.sql and
-- scripts/bootstrap-local-db.mjs). Puts the old state back, runs the migration
-- on it twice, and checks what is left.

\set ON_ERROR_STOP on

INSERT INTO auth.users (id, email) VALUES
  ('77777777-7777-7777-7777-777777777777', 'recs-a@example.test'),
  ('88888888-8888-8888-8888-888888888888', 'recs-b@example.test');

ALTER TABLE public.recommendations DROP CONSTRAINT recommendations_user_date_rule_key;

-- message = what the row is; 'keep ...' must survive, 'drop ...' must not.
INSERT INTO public.recommendations (user_id, log_date, rule_id, message, severity, passed, dismissed, created_at) VALUES
  -- A dismissal wins, even over newer rows.
  ('77777777-7777-7777-7777-777777777777', '2026-12-01', 'dismissed', 'keep dismissed', 'high', false, true,  '2026-12-01 08:00Z'),
  ('77777777-7777-7777-7777-777777777777', '2026-12-01', 'dismissed', 'drop active',    'high', false, false, '2026-12-01 09:00Z'),
  ('77777777-7777-7777-7777-777777777777', '2026-12-01', 'dismissed', 'drop resolved',  'high', true,  true,  '2026-12-01 10:00Z'),
  -- Then a resolved row.
  ('77777777-7777-7777-7777-777777777777', '2026-12-01', 'resolved',  'keep resolved',  'high', true,  true,  '2026-12-01 08:00Z'),
  ('77777777-7777-7777-7777-777777777777', '2026-12-01', 'resolved',  'drop active',    'high', false, false, '2026-12-01 09:00Z'),
  -- Then the newest.
  ('77777777-7777-7777-7777-777777777777', '2026-12-01', 'active',    'drop older',     'high', false, false, '2026-12-01 08:00Z'),
  ('77777777-7777-7777-7777-777777777777', '2026-12-01', 'active',    'keep newest',    'high', false, false, '2026-12-01 09:00Z'),
  -- Another day or another user is not a copy.
  ('77777777-7777-7777-7777-777777777777', '2026-12-02', 'active',    'keep other day', 'high', false, false, '2026-12-01 08:00Z'),
  ('88888888-8888-8888-8888-888888888888', '2026-12-01', 'active',    'keep other user','high', false, false, '2026-12-01 08:00Z');

\ir ../migrations/030_unique_recommendations.sql
\ir ../migrations/030_unique_recommendations.sql

DO $$
DECLARE
  v_left text[];
  v_raised boolean := false;
BEGIN
  SELECT array_agg(message ORDER BY message) INTO v_left FROM public.recommendations
  WHERE user_id IN ('77777777-7777-7777-7777-777777777777', '88888888-8888-8888-8888-888888888888');
  ASSERT v_left = ARRAY['keep dismissed', 'keep newest', 'keep other day', 'keep other user', 'keep resolved'],
    'wrong rows left: ' || v_left::text;

  BEGIN
    INSERT INTO public.recommendations (user_id, log_date, rule_id, message, severity)
    VALUES ('77777777-7777-7777-7777-777777777777', '2026-12-01', 'active', 'copy', 'high');
  EXCEPTION WHEN unique_violation THEN v_raised := true;
  END;
  ASSERT v_raised, 'a second row for the same user, day and rule must be refused';

  RAISE NOTICE 'ALL_030_ASSERTIONS_PASSED';
END $$;
