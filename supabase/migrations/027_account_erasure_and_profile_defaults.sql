-- 027_account_erasure_and_profile_defaults.sql
-- Smoke-test fixes (#1, #2, #21 DB part, coaching flags):
--   1. Replace public.delete_own_account() so it never runs SQL DELETE on
--      storage.objects (blocked by Supabase's statement-level
--      protect_objects_delete trigger even when 0 rows match). Instead, refuse
--      with 'photos_remaining' if any progress-photos object remains under the
--      caller's folder so the client removes objects via the Storage API first.
--   2. Drop the drifted single-person column defaults on public.profiles so
--      new signups start with NULL body fields and land in the setup wizard.
--   3. Keep public.profiles.updated_at current on every UPDATE via a trigger.
--   4. Extend profiles_coaching_flags_allowed to include the opt-in habit flags.
-- Idempotent and transaction-safe. Per AGENTS.md, apply to the live project
-- first, then merge.

CREATE OR REPLACE FUNCTION public.delete_own_account()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, storage
AS $$
DECLARE
  uid uuid := auth.uid();
BEGIN
  IF uid IS NULL THEN
    RAISE EXCEPTION 'not authenticated' USING ERRCODE = '28000';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM storage.objects
     WHERE bucket_id = 'progress-photos'
       AND (storage.foldername(name))[1] = uid::text
  ) THEN
    RAISE EXCEPTION 'photos_remaining'
      USING ERRCODE = 'P0001',
            DETAIL = 'Remove progress photos through the Storage API before deleting the account.';
  END IF;

  DELETE FROM public.plan_sets WHERE user_id = uid;
  DELETE FROM public.plan_exercises WHERE user_id = uid;
  DELETE FROM public.plan_days WHERE user_id = uid;
  DELETE FROM public.training_plans WHERE user_id = uid;
  DELETE FROM public.custom_exercises WHERE user_id = uid;
  DELETE FROM public.body_measurements WHERE user_id = uid;
  DELETE FROM public.progress_photos WHERE user_id = uid;
  DELETE FROM public.overload_decisions WHERE user_id = uid;
  DELETE FROM auth.users WHERE id = uid;
END;
$$;

REVOKE ALL ON FUNCTION public.delete_own_account() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_own_account() TO authenticated;

ALTER TABLE public.profiles
  ALTER COLUMN age DROP DEFAULT,
  ALTER COLUMN height_cm DROP DEFAULT,
  ALTER COLUMN weight_lb DROP DEFAULT,
  ALTER COLUMN bodyfat_pct DROP DEFAULT,
  ALTER COLUMN goal_bodyfat_pct DROP DEFAULT,
  ALTER COLUMN goal_weight_lb DROP DEFAULT,
  ALTER COLUMN training_years DROP DEFAULT,
  ALTER COLUMN training_time DROP DEFAULT;

CREATE OR REPLACE FUNCTION public.touch_profiles_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS profiles_touch ON public.profiles;
CREATE TRIGGER profiles_touch
  BEFORE UPDATE ON public.profiles
  FOR EACH ROW
  EXECUTE FUNCTION public.touch_profiles_updated_at();

ALTER TABLE public.profiles
  DROP CONSTRAINT IF EXISTS profiles_coaching_flags_allowed;

ALTER TABLE public.profiles
  ADD CONSTRAINT profiles_coaching_flags_allowed
  CHECK (
    coaching_flags <@ ARRAY[
      'knee_limited',
      'shoulder_limited',
      'habit_casein',
      'habit_snack_3pm',
      'habit_caffeine_cutoff'
    ]::text[]
  );
