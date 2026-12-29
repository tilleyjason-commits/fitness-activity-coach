-- 031_signup_approval.sql
-- New accounts wait for an administrator before they can use the app.
--
--   * account_access holds one status per account. No client role can read or
--     write it: profiles is writable by its owner, so a status stored there
--     could be changed by the person it is meant to stop.
--   * A RESTRICTIVE policy on every user table is ANDed with the existing
--     ownership policies, so an account that is not approved can neither read
--     nor write app data, whatever client it uses.
--   * Accounts that exist when this first runs stay approved. New ones start as
--     pending, written by the sign-up trigger.
--   * Administrators are set by hand (is_admin); nothing in the app grants it.
--
-- An account that is not approved can still delete itself, photos included.
-- Idempotent. Per AGENTS.md, apply to the live project first, then merge.

DO $$
BEGIN
  IF to_regclass('public.account_access') IS NULL THEN
    CREATE TABLE public.account_access (
      user_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
      status text NOT NULL DEFAULT 'pending'
        CONSTRAINT account_access_status_allowed CHECK (status IN ('pending', 'approved', 'declined')),
      is_admin boolean NOT NULL DEFAULT false,
      decided_at timestamptz,
      -- *_claimed_at stops two requests sending the same email; *_sent_at is final.
      request_claimed_at timestamptz,
      request_sent_at timestamptz,
      approval_claimed_at timestamptz,
      approval_sent_at timestamptz,
      CONSTRAINT account_access_admin_is_approved CHECK (NOT is_admin OR status = 'approved')
    );
    -- Only when the table is new: a second run must not approve people who wait.
    -- They are not new, so no email about them is due either.
    INSERT INTO public.account_access (user_id, status, decided_at, request_sent_at, approval_sent_at)
    SELECT id, 'approved', now(), now(), now() FROM auth.users;
  END IF;
END;
$$;

ALTER TABLE public.account_access ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.account_access FROM PUBLIC, anon, authenticated;

-- Body of 005 plus the last insert.
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  INSERT INTO public.profiles (id, user_id)
  VALUES (NEW.id, NEW.id)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.user_settings (user_id)
  VALUES (NEW.id)
  ON CONFLICT (user_id) DO NOTHING;

  INSERT INTO public.account_access (user_id)
  VALUES (NEW.id)
  ON CONFLICT (user_id) DO NOTHING;

  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.handle_new_user() FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- What the signed-in account may do
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.is_approved()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM account_access WHERE user_id = auth.uid() AND status = 'approved');
$$;
REVOKE ALL ON FUNCTION public.is_approved() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.is_approved() TO authenticated;

-- An account without a row counts as pending, never as approved.
CREATE OR REPLACE FUNCTION public.my_access()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object('status', COALESCE(max(status), 'pending'),
                            'is_admin', COALESCE(bool_or(is_admin), false))
    FROM account_access WHERE user_id = auth.uid();
$$;
REVOKE ALL ON FUNCTION public.my_access() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_access() TO authenticated;

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'body_measurements', 'custom_exercises', 'daily_logs', 'exercise_logs', 'meal_foods', 'meal_logs',
    'overload_decisions', 'plan_days', 'plan_exercises', 'plan_sets', 'profiles', 'progress_photos',
    'recommendations', 'routine_items', 'routines', 'supplement_logs', 'training_plans', 'user_settings',
    'user_supplements', 'weekly_summaries', 'workout_cardio', 'workout_exercises', 'workout_sets', 'workouts'
  ] LOOP
    EXECUTE format('DROP POLICY IF EXISTS "approved accounts only" ON public.%I', t);
    -- The sub-select runs the check once per query instead of once per row.
    EXECUTE format(
      'CREATE POLICY "approved accounts only" ON public.%I AS RESTRICTIVE FOR ALL TO authenticated '
      'USING ((SELECT public.is_approved())) WITH CHECK ((SELECT public.is_approved()))', t);
  END LOOP;
END;
$$;

-- Photos: no new or changed files. Reading and deleting one's own stay possible,
-- because deleting an account has to remove its files first.
DROP POLICY IF EXISTS "approved accounts only insert" ON storage.objects;
CREATE POLICY "approved accounts only insert" ON storage.objects
  AS RESTRICTIVE FOR INSERT TO authenticated
  WITH CHECK (bucket_id <> 'progress-photos' OR (SELECT public.is_approved()));
DROP POLICY IF EXISTS "approved accounts only update" ON storage.objects;
CREATE POLICY "approved accounts only update" ON storage.objects
  AS RESTRICTIVE FOR UPDATE TO authenticated
  USING (bucket_id <> 'progress-photos' OR (SELECT public.is_approved()))
  WITH CHECK (bucket_id <> 'progress-photos' OR (SELECT public.is_approved()));

-- Body of 010 plus the approval check. This function bypasses row policies, and
-- it is what stands between an account and the paid AI service.
CREATE OR REPLACE FUNCTION public.consume_macro_calc_quota()
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  -- Centralized limits; adjust here only.
  c_hour_limit CONSTANT INT := 10;   -- attempts per rolling hour
  c_day_limit  CONSTANT INT := 30;   -- attempts per UTC day
  v_user UUID := auth.uid();
  v_hour_count INT;
  v_day_count INT;
  v_oldest_in_hour TIMESTAMPTZ;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'consume_macro_calc_quota requires an authenticated user'
      USING ERRCODE = '28000';
  END IF;
  IF NOT public.is_approved() THEN
    RETURN jsonb_build_object('allowed', false, 'reason', 'not_approved');
  END IF;

  -- Serialize concurrent attempts for this user (atomic check-then-insert).
  PERFORM pg_advisory_xact_lock(hashtextextended('macro_quota:' || v_user::text, 0));

  SELECT count(*), min(attempted_at)
    INTO v_hour_count, v_oldest_in_hour
    FROM macro_calc_attempts
   WHERE user_id = v_user
     AND attempted_at > now() - interval '1 hour';

  SELECT count(*)
    INTO v_day_count
    FROM macro_calc_attempts
   WHERE user_id = v_user
     AND timezone('utc', attempted_at)::date = timezone('utc', now())::date;

  IF v_hour_count >= c_hour_limit THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'reason', 'hour',
      'retry_after_seconds',
      GREATEST(1, EXTRACT(EPOCH FROM (v_oldest_in_hour + interval '1 hour' - now()))::int)
    );
  END IF;

  IF v_day_count >= c_day_limit THEN
    RETURN jsonb_build_object(
      'allowed', false,
      'reason', 'day',
      'retry_after_seconds',
      GREATEST(1, EXTRACT(EPOCH FROM (
        (timezone('utc', now())::date + 1)::timestamp AT TIME ZONE 'utc' - now()
      ))::int)
    );
  END IF;

  INSERT INTO macro_calc_attempts (user_id) VALUES (v_user);

  RETURN jsonb_build_object(
    'allowed', true,
    'hour_remaining', c_hour_limit - v_hour_count - 1,
    'day_remaining', c_day_limit - v_day_count - 1
  );
END;
$$;
REVOKE ALL ON FUNCTION public.consume_macro_calc_quota() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.consume_macro_calc_quota() TO authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Administrator actions
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.is_access_admin(p_user_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM account_access WHERE user_id = p_user_id AND is_admin AND status = 'approved');
$$;
REVOKE ALL ON FUNCTION public.is_access_admin(uuid) FROM PUBLIC, anon, authenticated;

-- Accounts that never entered their emailed code are listed as unconfirmed, so
-- nobody is approved under an address they have not proved is theirs.
CREATE OR REPLACE FUNCTION public.list_account_access()
RETURNS TABLE (user_id uuid, email text, status text, is_admin boolean, confirmed boolean, created_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.is_access_admin(auth.uid()) THEN
    RAISE EXCEPTION 'administrator access required' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT u.id, u.email::text, COALESCE(a.status, 'pending'), COALESCE(a.is_admin, false),
           u.email_confirmed_at IS NOT NULL, u.created_at
      FROM auth.users u LEFT JOIN account_access a ON a.user_id = u.id
     ORDER BY u.created_at DESC, u.id;
END;
$$;
REVOKE ALL ON FUNCTION public.list_account_access() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.list_account_access() TO authenticated;

CREATE OR REPLACE FUNCTION public.set_account_access(p_user_id uuid, p_status text)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NOT public.is_access_admin(auth.uid()) THEN
    RAISE EXCEPTION 'administrator access required' USING ERRCODE = '42501';
  END IF;
  IF p_status IS NULL OR p_status NOT IN ('approved', 'declined') THEN
    RAISE EXCEPTION 'status must be approved or declined' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM account_access WHERE user_id = p_user_id AND is_admin) THEN
    RAISE EXCEPTION 'an administrator account cannot be changed here' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_user_id) THEN
    RAISE EXCEPTION 'account not found' USING ERRCODE = 'P0002';
  END IF;
  IF p_status = 'approved'
     AND NOT EXISTS (SELECT 1 FROM auth.users WHERE id = p_user_id AND email_confirmed_at IS NOT NULL) THEN
    RAISE EXCEPTION 'account email is not confirmed' USING ERRCODE = '22023';
  END IF;

  INSERT INTO account_access AS a (user_id, status, decided_at)
  VALUES (p_user_id, p_status, now())
  ON CONFLICT (user_id) DO UPDATE
     SET status = EXCLUDED.status, decided_at = EXCLUDED.decided_at,
         -- A new approval is announced again; repeating the same answer is not.
         approval_claimed_at = NULL, approval_sent_at = NULL
   WHERE a.status <> EXCLUDED.status AND NOT a.is_admin;
END;
$$;
REVOKE ALL ON FUNCTION public.set_account_access(uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_account_access(uuid, text) TO authenticated;

-- ---------------------------------------------------------------------------
-- Emails, sent by the signup-approval Edge Function (service role only)
-- ---------------------------------------------------------------------------

-- Returns {email, claimed_at} once. NULL: nothing to send. A claim that never
-- finished (the function died) can be taken again after 5 minutes.
CREATE OR REPLACE FUNCTION public.claim_access_notice(p_kind text, p_user_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_claim jsonb;
BEGIN
  IF p_kind = 'request' THEN
    UPDATE account_access a SET request_claimed_at = now()
      FROM auth.users u
     WHERE a.user_id = p_user_id AND u.id = a.user_id AND u.email_confirmed_at IS NOT NULL
       AND a.status = 'pending' AND a.request_sent_at IS NULL
       AND (a.request_claimed_at IS NULL OR a.request_claimed_at < now() - interval '5 minutes')
    RETURNING jsonb_build_object('email', u.email, 'claimed_at', a.request_claimed_at) INTO v_claim;
  ELSIF p_kind = 'approval' THEN
    UPDATE account_access a SET approval_claimed_at = now()
      FROM auth.users u
     WHERE a.user_id = p_user_id AND u.id = a.user_id AND u.email_confirmed_at IS NOT NULL
       AND a.status = 'approved' AND NOT a.is_admin AND a.approval_sent_at IS NULL
       AND (a.approval_claimed_at IS NULL OR a.approval_claimed_at < now() - interval '5 minutes')
    RETURNING jsonb_build_object('email', u.email, 'claimed_at', a.approval_claimed_at) INTO v_claim;
  ELSE
    RAISE EXCEPTION 'unknown notice' USING ERRCODE = '22023';
  END IF;
  RETURN v_claim;
END;
$$;
REVOKE ALL ON FUNCTION public.claim_access_notice(text, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_access_notice(text, uuid) TO service_role;

-- Not sent: give the claim back so the next attempt can try at once. Only the
-- claim that was handed out is closed, never a newer one.
CREATE OR REPLACE FUNCTION public.finish_access_notice(p_kind text, p_user_id uuid, p_claimed_at timestamptz, p_sent boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF p_kind = 'request' THEN
    UPDATE account_access
       SET request_sent_at = CASE WHEN p_sent THEN now() ELSE request_sent_at END, request_claimed_at = NULL
     WHERE user_id = p_user_id AND request_claimed_at = p_claimed_at;
  ELSIF p_kind = 'approval' THEN
    UPDATE account_access
       SET approval_sent_at = CASE WHEN p_sent THEN now() ELSE approval_sent_at END, approval_claimed_at = NULL
     WHERE user_id = p_user_id AND approval_claimed_at = p_claimed_at;
  ELSE
    RAISE EXCEPTION 'unknown notice' USING ERRCODE = '22023';
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.finish_access_notice(text, uuid, timestamptz, boolean) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.finish_access_notice(text, uuid, timestamptz, boolean) TO service_role;

GRANT EXECUTE ON FUNCTION public.is_access_admin(uuid) TO service_role;
