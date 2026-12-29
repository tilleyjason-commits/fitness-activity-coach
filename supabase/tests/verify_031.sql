-- Local Postgres verification for migration 031 (after supabase_stub.sql and
-- scripts/bootstrap-local-db.mjs). Puts the old state back, migrates twice, and
-- acts as each kind of account through the authenticated role.

\set ON_ERROR_STOP on

BEGIN;
-- An account from before the migration.
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('a0000000-0000-0000-0000-000000000001', 'owner@example.test', now()),
  ('a0000000-0000-0000-0000-000000000004', 'member@example.test', now());
DROP TABLE public.account_access;
-- CASCADE takes the policies that use it along.
DROP FUNCTION public.is_approved() CASCADE;
DROP FUNCTION public.my_access(), public.is_access_admin(uuid), public.list_account_access(),
  public.set_account_access(uuid, text), public.claim_access_notice(text, uuid),
  public.finish_access_notice(text, uuid, timestamptz, boolean);

\ir ../migrations/031_signup_approval.sql

UPDATE public.account_access SET is_admin = true WHERE user_id = 'a0000000-0000-0000-0000-000000000001';
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('a0000000-0000-0000-0000-000000000002', 'new@example.test', now()),
  ('a0000000-0000-0000-0000-000000000003', 'unconfirmed@example.test', NULL);

-- A second run must not approve the people who are waiting.
\ir ../migrations/031_signup_approval.sql

DO $$
DECLARE
  missing text;
BEGIN
  ASSERT (SELECT status = 'approved' AND is_admin FROM public.account_access
           WHERE user_id = 'a0000000-0000-0000-0000-000000000001'), 'existing accounts stay approved';
  ASSERT (SELECT count(*) = 2 AND bool_and(status = 'pending' AND NOT is_admin) FROM public.account_access
           WHERE user_id IN ('a0000000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-000000000003')),
    'new accounts wait, also after a second run';

  -- Catches a user table added later without the approval rule.
  SELECT string_agg(c.relname, ', ') INTO missing
    FROM pg_class c
   WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
     AND c.relname NOT IN ('account_access', 'macro_calc_attempts')
     AND NOT (c.relrowsecurity
              AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND NOT p.polpermissive
                            AND p.polname = 'approved accounts only' AND p.polcmd = '*'));
  ASSERT missing IS NULL, 'tables without the approval rule: ' || missing;
  ASSERT NOT has_table_privilege('authenticated', 'public.account_access', 'select,insert,update,delete')
     AND NOT has_table_privilege('anon', 'public.account_access', 'select,insert,update,delete'), 'table is closed to clients';
  ASSERT NOT has_function_privilege('authenticated', 'public.claim_access_notice(text,uuid)', 'execute')
     AND NOT has_function_privilege('authenticated', 'public.finish_access_notice(text,uuid,timestamptz,boolean)', 'execute')
     AND NOT has_function_privilege('authenticated', 'public.is_access_admin(uuid)', 'execute')
     AND NOT has_function_privilege('anon', 'public.set_account_access(uuid,text)', 'execute')
     AND NOT has_function_privilege('anon', 'public.list_account_access()', 'execute')
     AND NOT has_function_privilege('anon', 'public.my_access()', 'execute'), 'function grants';
END;
$$;

-- What an account that is not approved can do. Called for pending and declined.
CREATE FUNCTION pg_temp.expect_locked(p_label text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  n int;
  u uuid := auth.uid();
BEGIN
  SELECT count(*) INTO n FROM public.profiles;
  ASSERT n = 0, p_label || ': reads own profile';
  UPDATE public.profiles SET age = 40 WHERE id = u;
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, p_label || ': changes own profile';
  BEGIN
    INSERT INTO public.daily_logs (user_id, log_date, day_of_week) VALUES (u, '2026-12-01', 'Tuesday');
    ASSERT false, p_label || ': writes a daily log';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM public.sync_workout(gen_random_uuid(), NULL, 'phone', '2026-12-01', '[]');
    ASSERT false, p_label || ': saves a workout';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO storage.objects (bucket_id, name) VALUES ('progress-photos', u::text || '/x.jpg');
    ASSERT false, p_label || ': uploads a photo';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  ASSERT public.consume_macro_calc_quota() = '{"allowed": false, "reason": "not_approved"}'::jsonb, p_label || ': uses paid AI';
  BEGIN
    PERFORM public.set_account_access(u, 'approved');
    ASSERT false, p_label || ': approves itself';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM * FROM public.list_account_access();
    ASSERT false, p_label || ': lists accounts';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.account_access SET status = 'approved' WHERE user_id = u;
    ASSERT false, p_label || ': edits the status table';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END;
$$;

GRANT USAGE ON SCHEMA storage TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON storage.objects TO authenticated;
SET LOCAL ROLE authenticated;

SELECT set_config('request.jwt.claim.sub', 'a0000000-0000-0000-0000-000000000002', true);
DO $$ BEGIN
  ASSERT public.my_access() = '{"status": "pending", "is_admin": false}'::jsonb, 'pending status';
  PERFORM pg_temp.expect_locked('pending');
END $$;

RESET ROLE;
DO $$
DECLARE
  c jsonb;
BEGIN
  ASSERT public.claim_access_notice('approval', 'a0000000-0000-0000-0000-000000000004') IS NULL, 'no email about an account from before';
  UPDATE public.account_access SET status = 'approved' WHERE user_id = 'a0000000-0000-0000-0000-000000000003';
  ASSERT public.claim_access_notice('approval', 'a0000000-0000-0000-0000-000000000003') IS NULL, 'no email to an unconfirmed address';
  UPDATE public.account_access SET status = 'pending' WHERE user_id = 'a0000000-0000-0000-0000-000000000003';
  ASSERT public.claim_access_notice('request', 'a0000000-0000-0000-0000-000000000003') IS NULL, 'no notice before the email is confirmed';
  ASSERT public.claim_access_notice('approval', 'a0000000-0000-0000-0000-000000000002') IS NULL, 'no approval notice while pending';
  ASSERT public.claim_access_notice('request', 'a0000000-0000-0000-0000-000000000001') IS NULL, 'no request from an approved account';
  c := public.claim_access_notice('request', 'a0000000-0000-0000-0000-000000000002');
  ASSERT c->>'email' = 'new@example.test', 'first claim';
  ASSERT public.claim_access_notice('request', 'a0000000-0000-0000-0000-000000000002') IS NULL, 'a claim is exclusive';
  PERFORM public.finish_access_notice('request', 'a0000000-0000-0000-0000-000000000002', (c->>'claimed_at')::timestamptz - interval '1 second', false);
  ASSERT public.claim_access_notice('request', 'a0000000-0000-0000-0000-000000000002') IS NULL, 'an older attempt must not release a newer claim';
  PERFORM public.finish_access_notice('request', 'a0000000-0000-0000-0000-000000000002', (c->>'claimed_at')::timestamptz, false);
  ASSERT public.claim_access_notice('request', 'a0000000-0000-0000-0000-000000000002') IS NOT NULL, 'a failed email can be tried again';
  UPDATE public.account_access SET request_claimed_at = now() - interval '6 minutes' WHERE user_id = 'a0000000-0000-0000-0000-000000000002';
  c := public.claim_access_notice('request', 'a0000000-0000-0000-0000-000000000002');
  ASSERT c IS NOT NULL, 'an abandoned claim expires';
  PERFORM public.finish_access_notice('request', 'a0000000-0000-0000-0000-000000000002', (c->>'claimed_at')::timestamptz, true);
  UPDATE public.account_access SET request_claimed_at = NULL WHERE user_id = 'a0000000-0000-0000-0000-000000000002';
  ASSERT public.claim_access_notice('request', 'a0000000-0000-0000-0000-000000000002') IS NULL, 'a sent notice is never repeated';
END $$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'a0000000-0000-0000-0000-000000000001', true);
DO $$ BEGIN
  ASSERT public.my_access() = '{"status": "approved", "is_admin": true}'::jsonb, 'admin status';
  ASSERT (SELECT count(*) = 1 FROM public.profiles), 'an approved account reads only its own profile';
  ASSERT (SELECT count(*) = 1 FROM public.list_account_access() l
           WHERE l.email = 'new@example.test' AND l.status = 'pending' AND l.confirmed), 'list: waiting';
  ASSERT (SELECT count(*) = 1 FROM public.list_account_access() l
           WHERE l.email = 'unconfirmed@example.test' AND NOT l.confirmed), 'list: unconfirmed';
  BEGIN
    PERFORM public.set_account_access('a0000000-0000-0000-0000-000000000003', 'approved');
    ASSERT false, 'an unconfirmed address must not be approved';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM public.set_account_access('a0000000-0000-0000-0000-000000000001', 'declined');
    ASSERT false, 'an administrator must not be locked out';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM public.set_account_access('a0000000-0000-0000-0000-000000000002', 'pending');
    ASSERT false, 'only approved or declined';
  EXCEPTION WHEN invalid_parameter_value THEN NULL;
  END;
  BEGIN
    PERFORM public.set_account_access('a0000000-0000-0000-0000-00000000dead', 'approved');
    ASSERT false, 'unknown account';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;
  PERFORM public.set_account_access('a0000000-0000-0000-0000-000000000002', 'approved');
END $$;

SELECT set_config('request.jwt.claim.sub', 'a0000000-0000-0000-0000-000000000002', true);
DO $$
DECLARE
  n int;
BEGIN
  ASSERT public.my_access()->>'status' = 'approved', 'approved status';
  UPDATE public.profiles SET age = 40 WHERE id = auth.uid();
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 1, 'an approved account changes its profile';
  INSERT INTO public.daily_logs (user_id, log_date, day_of_week) VALUES (auth.uid(), '2026-12-02', 'Wednesday');
  INSERT INTO storage.objects (bucket_id, name) VALUES ('progress-photos', auth.uid()::text || '/x.jpg');
  ASSERT (public.consume_macro_calc_quota()->>'allowed')::boolean, 'an approved account uses AI estimates';
  BEGIN
    PERFORM public.set_account_access('a0000000-0000-0000-0000-000000000003', 'declined');
    ASSERT false, 'an approved account is not an administrator';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

RESET ROLE;
DO $$
DECLARE
  c jsonb := public.claim_access_notice('approval', 'a0000000-0000-0000-0000-000000000002');
BEGIN
  ASSERT c->>'email' = 'new@example.test', 'approval notice';
  PERFORM public.finish_access_notice('approval', 'a0000000-0000-0000-0000-000000000002', (c->>'claimed_at')::timestamptz - interval '1 second', false);
  ASSERT public.claim_access_notice('approval', 'a0000000-0000-0000-0000-000000000002') IS NULL, 'an older approval attempt must not release a newer claim';
  PERFORM public.finish_access_notice('approval', 'a0000000-0000-0000-0000-000000000002', (c->>'claimed_at')::timestamptz, true);
  ASSERT public.claim_access_notice('approval', 'a0000000-0000-0000-0000-000000000002') IS NULL, 'announced once';
END $$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', 'a0000000-0000-0000-0000-000000000001', true);
SELECT public.set_account_access('a0000000-0000-0000-0000-000000000002', 'approved');
RESET ROLE;
DO $$ BEGIN
  ASSERT public.claim_access_notice('approval', 'a0000000-0000-0000-0000-000000000002') IS NULL, 'the same answer again sends nothing';
END $$;
SET LOCAL ROLE authenticated;
SELECT public.set_account_access('a0000000-0000-0000-0000-000000000002', 'declined');
SELECT set_config('request.jwt.claim.sub', 'a0000000-0000-0000-0000-000000000002', true);
DO $$ BEGIN
  ASSERT public.my_access()->>'status' = 'declined', 'removed status';
  PERFORM pg_temp.expect_locked('removed');
  -- Needed to delete the account: its own photos stay visible to it.
  ASSERT (SELECT count(*) = 1 FROM storage.objects), 'a removed account can still find its photos';
  UPDATE storage.objects SET name = auth.uid()::text || '/renamed.jpg' WHERE bucket_id = 'progress-photos';
  ASSERT NOT FOUND, 'a removed account must not change its photos';
END $$;

RESET ROLE;
DO $$ BEGIN
  ASSERT (SELECT count(*) = 1 FROM public.daily_logs WHERE user_id = 'a0000000-0000-0000-0000-000000000002'), 'removing access keeps the data';
END $$;
ROLLBACK;

\echo 'verify_031 passed'
