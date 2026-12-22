-- Local Postgres verification for migration 028. Run after verify_027.sql's
-- prerequisites (supabase_stub.sql and scripts/bootstrap-local-db.mjs).

\set ON_ERROR_STOP on

DO $$
DECLARE
  u uuid := '44444444-4444-4444-4444-444444444444';
  w uuid;
  e uuid;
  v_rir integer;
  v_fat numeric;
  v_years numeric;
  v_raised boolean := false;
BEGIN
  INSERT INTO auth.users (id, email) VALUES (u, 'rir@example.test');

  UPDATE public.profiles SET bodyfat_pct = 18.5, goal_bodyfat_pct = 12.5, training_years = 1.5 WHERE id = u;
  SELECT bodyfat_pct, training_years INTO v_fat, v_years FROM public.profiles WHERE id = u;
  ASSERT v_fat = 18.5 AND v_years = 1.5, 'decimal profile values must round-trip';

  INSERT INTO public.workouts (user_id, workout_date, status) VALUES (u, '2026-12-01', 'active') RETURNING id INTO w;
  INSERT INTO public.workout_exercises (workout_id, exercise_id, exercise_name, muscle_group, target_sets, target_reps)
  VALUES (w, 'barbell-bench-press', 'Barbell Bench Press', 'Chest', 3, 8) RETURNING id INTO e;
  INSERT INTO public.workout_sets (workout_exercise_id, set_number, reps, weight, rir, completed)
  VALUES (e, 1, 8, 135, 10, true);
  UPDATE public.workouts SET status = 'completed' WHERE id = w;

  SELECT compound_rir INTO v_rir FROM public.daily_logs WHERE user_id = u AND log_date = '2026-12-01';
  ASSERT v_rir = 10, 'finishing at RIR 10 must record the average';

  BEGIN
    UPDATE public.daily_logs SET compound_rir = 11 WHERE user_id = u;
  EXCEPTION WHEN check_violation THEN v_raised := true;
  END;
  ASSERT v_raised, 'RIR above 10 must still be refused';

  RAISE NOTICE 'ALL_028_ASSERTIONS_PASSED';
END $$;
