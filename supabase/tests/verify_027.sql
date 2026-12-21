-- Local Postgres verification for migrations 025, 026, and 027.
-- Run against a disposable Postgres container after supabase_stub.sql and
-- scripts/bootstrap-local-db.mjs.

\set ON_ERROR_STOP on

DO $$
DECLARE
  u_keep uuid := '11111111-1111-1111-1111-111111111111';
  u_del  uuid := '22222222-2222-2222-2222-222222222222';
  u_new  uuid := '33333333-3333-3333-3333-333333333333';
  v_plan_id uuid;
  v_day_id uuid;
  v_plan_ex_id uuid;
  v_supp_id uuid;
  v_workout_id uuid;
  v_routine_id uuid;
  v_daily_id uuid;
  v_bucket_limit bigint;
  v_bucket_mimes text[];
  v_prof public.profiles%ROWTYPE;
  v_old_updated_at timestamptz;
  v_new_updated_at timestamptz;
  v_count integer;
  v_raised boolean;
BEGIN
  -- 0. Verify 025 bucket limits applied
  SELECT file_size_limit, allowed_mime_types
    INTO v_bucket_limit, v_bucket_mimes
    FROM storage.buckets
   WHERE id = 'progress-photos';
  ASSERT v_bucket_limit = 10485760, '025 file_size_limit mismatch';
  ASSERT v_bucket_mimes = ARRAY['image/jpeg', 'image/png', 'image/webp'], '025 allowed_mime_types mismatch';

  -- 1. Verify fresh signup trigger yields NULL for all 8 body columns
  INSERT INTO auth.users (id, email) VALUES (u_new, 'fresh@example.test');
  SELECT * INTO v_prof FROM public.profiles WHERE id = u_new;
  ASSERT FOUND, 'handle_new_user did not insert profile';
  ASSERT v_prof.age IS NULL, 'profiles.age should default to NULL';
  ASSERT v_prof.height_cm IS NULL, 'profiles.height_cm should default to NULL';
  ASSERT v_prof.weight_lb IS NULL, 'profiles.weight_lb should default to NULL';
  ASSERT v_prof.bodyfat_pct IS NULL, 'profiles.bodyfat_pct should default to NULL';
  ASSERT v_prof.goal_bodyfat_pct IS NULL, 'profiles.goal_bodyfat_pct should default to NULL';
  ASSERT v_prof.goal_weight_lb IS NULL, 'profiles.goal_weight_lb should default to NULL';
  ASSERT v_prof.training_years IS NULL, 'profiles.training_years should default to NULL';
  ASSERT v_prof.training_time IS NULL, 'profiles.training_time should default to NULL';

  -- 2. Verify BEFORE UPDATE trigger bumps profiles.updated_at
  v_old_updated_at := '2020-01-01 00:00:00+00'::timestamptz;
  ALTER TABLE public.profiles DISABLE TRIGGER profiles_touch;
  UPDATE public.profiles SET updated_at = v_old_updated_at WHERE id = u_new;
  ALTER TABLE public.profiles ENABLE TRIGGER profiles_touch;

  UPDATE public.profiles SET age = 32 WHERE id = u_new;
  SELECT updated_at INTO v_new_updated_at FROM public.profiles WHERE id = u_new;
  ASSERT v_new_updated_at > v_old_updated_at, 'profiles.updated_at was not bumped on UPDATE';

  -- 3. Verify coaching_flags constraint accepts all 5 allowed flags and rejects others
  UPDATE public.profiles
     SET coaching_flags = ARRAY[
       'knee_limited',
       'shoulder_limited',
       'habit_casein',
       'habit_snack_3pm',
       'habit_caffeine_cutoff'
     ]::text[]
   WHERE id = u_new;

  v_raised := false;
  BEGIN
    UPDATE public.profiles
       SET coaching_flags = ARRAY['knee_limited', 'invalid_flag']::text[]
     WHERE id = u_new;
  EXCEPTION WHEN check_violation THEN
    v_raised := true;
  END;
  ASSERT v_raised, 'coaching_flags constraint failed to reject unknown flag';

  -- 4. Seed two synthetic users (u_keep and u_del) with full child rows
  INSERT INTO auth.users (id, email) VALUES (u_keep, 'keep@example.test');
  INSERT INTO auth.users (id, email) VALUES (u_del, 'del@example.test');

  -- Seed rows for u_del across user tables
  INSERT INTO public.daily_logs (user_id, log_date, day_of_week)
  VALUES (u_del, '2026-12-20', 'Sunday') RETURNING id INTO v_daily_id;

  INSERT INTO public.weekly_summaries (user_id, week_start)
  VALUES (u_del, '2026-12-14');

  INSERT INTO public.recommendations (user_id, log_date, rule_id, message, severity)
  VALUES (u_del, '2026-12-20', 'r1', 'msg', 'info');

  INSERT INTO public.workouts (user_id, workout_date, status)
  VALUES (u_del, '2026-12-20', 'active') RETURNING id INTO v_workout_id;

  INSERT INTO public.routines (user_id, day_of_week, name)
  VALUES (u_del, 'Monday', 'Upper') RETURNING id INTO v_routine_id;

  INSERT INTO public.macro_calc_attempts (user_id)
  VALUES (u_del);

  INSERT INTO public.user_supplements (user_id, slug, name, dose_amount, dose_unit)
  VALUES (u_del, 'creatine', 'Creatine', 5, 'g') RETURNING id INTO v_supp_id;

  INSERT INTO public.supplement_logs (user_id, supplement_id, log_date)
  VALUES (u_del, v_supp_id, '2026-12-20');

  INSERT INTO public.training_plans (user_id, name)
  VALUES (u_del, 'Plan A') RETURNING id INTO v_plan_id;

  INSERT INTO public.plan_days (plan_id, user_id, week_index, day_index, name)
  VALUES (v_plan_id, u_del, 1, 1, 'Day 1') RETURNING id INTO v_day_id;

  INSERT INTO public.plan_exercises (plan_day_id, user_id, exercise_id, exercise_name, muscle_group)
  VALUES (v_day_id, u_del, 'bench', 'Bench', 'Chest') RETURNING id INTO v_plan_ex_id;

  INSERT INTO public.plan_sets (plan_exercise_id, user_id, set_index)
  VALUES (v_plan_ex_id, u_del, 1);

  INSERT INTO public.custom_exercises (user_id, name, muscle_group)
  VALUES (u_del, 'My Curl', 'Arms');

  INSERT INTO public.body_measurements (user_id, measured_on, chest_in)
  VALUES (u_del, '2026-12-20', 40);

  INSERT INTO public.progress_photos (user_id, taken_on, storage_path)
  VALUES (u_del, '2026-12-20', u_del::text || '/photo1.jpg');

  INSERT INTO public.overload_decisions (user_id, exercise_id, workout_date, decision)
  VALUES (u_del, 'bench', '2026-12-20', 'accept');

  -- Also seed a storage object for u_keep so we prove other users' photos do not block u_del
  INSERT INTO storage.objects (bucket_id, name, owner)
  VALUES ('progress-photos', u_keep::text || '/keep.jpg', u_keep);

  -- 5. Unauthenticated call must fail with 28000
  PERFORM set_config('request.jwt.claim.sub', '', true);
  v_raised := false;
  BEGIN
    PERFORM public.delete_own_account();
  EXCEPTION WHEN SQLSTATE '28000' THEN
    v_raised := true;
  END;
  ASSERT v_raised, 'delete_own_account must fail when unauthenticated';

  -- 6. With a remaining photo for u_del, delete_own_account must raise 'photos_remaining' and delete NOTHING
  INSERT INTO storage.objects (bucket_id, name, owner)
  VALUES ('progress-photos', u_del::text || '/photo1.jpg', u_del);

  PERFORM set_config('request.jwt.claim.sub', u_del::text, true);
  v_raised := false;
  BEGIN
    PERFORM public.delete_own_account();
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM = 'photos_remaining' THEN
      v_raised := true;
    ELSE
      RAISE EXCEPTION 'Unexpected error message: %', SQLERRM;
    END IF;
  END;
  ASSERT v_raised, 'delete_own_account must raise photos_remaining when storage objects remain';

  SELECT count(*) INTO v_count FROM auth.users WHERE id = u_del;
  ASSERT v_count = 1, 'u_del auth.users row must remain after photos_remaining refusal';
  SELECT count(*) INTO v_count FROM public.training_plans WHERE user_id = u_del;
  ASSERT v_count = 1, 'u_del training_plans row must remain after photos_remaining refusal';
  SELECT count(*) INTO v_count FROM public.daily_logs WHERE user_id = u_del;
  ASSERT v_count = 1, 'u_del daily_logs row must remain after photos_remaining refusal';

  -- 7. Remove u_del's storage object (simulating Storage API delete) while leaving protect_objects_delete ENABLED during RPC!
  ALTER TABLE storage.objects DISABLE TRIGGER protect_objects_delete;
  DELETE FROM storage.objects WHERE bucket_id = 'progress-photos' AND owner = u_del;
  ALTER TABLE storage.objects ENABLE TRIGGER protect_objects_delete;

  -- Now call delete_own_account() with protect_objects_delete active and 0 photos for u_del
  PERFORM set_config('request.jwt.claim.sub', u_del::text, true);
  PERFORM public.delete_own_account();

  -- Verify u_del is gone from auth.users and every public table
  SELECT count(*) INTO v_count FROM auth.users WHERE id = u_del;
  ASSERT v_count = 0, 'u_del still in auth.users';
  SELECT count(*) INTO v_count FROM public.profiles WHERE id = u_del OR user_id = u_del;
  ASSERT v_count = 0, 'u_del still in profiles';
  SELECT count(*) INTO v_count FROM public.daily_logs WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in daily_logs';
  SELECT count(*) INTO v_count FROM public.weekly_summaries WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in weekly_summaries';
  SELECT count(*) INTO v_count FROM public.recommendations WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in recommendations';
  SELECT count(*) INTO v_count FROM public.user_settings WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in user_settings';
  SELECT count(*) INTO v_count FROM public.workouts WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in workouts';
  SELECT count(*) INTO v_count FROM public.routines WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in routines';
  SELECT count(*) INTO v_count FROM public.macro_calc_attempts WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in macro_calc_attempts';
  SELECT count(*) INTO v_count FROM public.user_supplements WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in user_supplements';
  SELECT count(*) INTO v_count FROM public.supplement_logs WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in supplement_logs';
  SELECT count(*) INTO v_count FROM public.training_plans WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in training_plans';
  SELECT count(*) INTO v_count FROM public.plan_days WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in plan_days';
  SELECT count(*) INTO v_count FROM public.plan_exercises WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in plan_exercises';
  SELECT count(*) INTO v_count FROM public.plan_sets WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in plan_sets';
  SELECT count(*) INTO v_count FROM public.custom_exercises WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in custom_exercises';
  SELECT count(*) INTO v_count FROM public.body_measurements WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in body_measurements';
  SELECT count(*) INTO v_count FROM public.progress_photos WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in progress_photos';
  SELECT count(*) INTO v_count FROM public.overload_decisions WHERE user_id = u_del;
  ASSERT v_count = 0, 'u_del still in overload_decisions';

  -- Verify u_keep is completely untouched
  SELECT count(*) INTO v_count FROM auth.users WHERE id = u_keep;
  ASSERT v_count = 1, 'u_keep was affected';
  SELECT count(*) INTO v_count FROM public.profiles WHERE id = u_keep;
  ASSERT v_count = 1, 'u_keep profile was affected';
  SELECT count(*) INTO v_count FROM storage.objects WHERE owner = u_keep;
  ASSERT v_count = 1, 'u_keep storage object was affected';

  RAISE NOTICE 'ALL_027_ASSERTIONS_PASSED';
END $$;
