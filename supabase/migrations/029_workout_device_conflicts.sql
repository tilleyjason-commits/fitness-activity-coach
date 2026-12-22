-- Two devices could overwrite each other's copy of the same workout, and an old
-- copy could change or recreate a finished one, because save_workout finds its
-- row by date and always replaces it.
--
-- Each workout now has a client-chosen id and a version. sync_workout refuses a
-- save that is based on an older version written by another device, never
-- touches a completed workout, and finishes in the same transaction as the last
-- save. Refusals are returned as an outcome, not raised, so the app can ask.
--
-- save_workout stays for app versions still open during the rollout.
-- Idempotent. Per AGENTS.md, apply to the live project first, then merge.

ALTER TABLE public.workouts
  ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS last_writer text,
  ADD COLUMN IF NOT EXISTS auto_seeded boolean NOT NULL DEFAULT false;

-- Shared by both writers: replace a workout's exercises, sets and cardio.
-- SECURITY INVOKER, so the row policies still limit it to the caller's rows.
CREATE OR REPLACE FUNCTION public.write_workout_children(
  p_workout_id uuid,
  p_exercises jsonb,
  p_cardio jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_exercise jsonb;
  v_exercise_id uuid;
  v_sort_order int;
  v_log_type text;
BEGIN
  DELETE FROM workout_exercises WHERE workout_id = p_workout_id;
  DELETE FROM workout_cardio WHERE workout_id = p_workout_id;
  FOR v_exercise, v_sort_order IN
    SELECT t.e, (t.ord - 1)::int FROM jsonb_array_elements(COALESCE(p_exercises, '[]'::jsonb))
      WITH ORDINALITY AS t(e, ord)
  LOOP
    v_log_type := COALESCE(NULLIF(v_exercise->>'log_type', ''), 'weight_reps');
    IF v_log_type NOT IN ('weight_reps', 'reps', 'duration', 'reps_duration') THEN
      RAISE EXCEPTION 'log_type is invalid';
    END IF;
    IF char_length(COALESCE(v_exercise->>'notes', '')) > 500 THEN
      RAISE EXCEPTION 'exercise note is too long';
    END IF;
    IF v_exercise ? 'rest_seconds'
       AND v_exercise->>'rest_seconds' IS NOT NULL
       AND (v_exercise->>'rest_seconds')::int NOT BETWEEN 0 AND 600 THEN
      RAISE EXCEPTION 'rest_seconds is outside allowed bounds';
    END IF;
    IF v_exercise ? 'superset_group'
       AND v_exercise->>'superset_group' IS NOT NULL
       AND (v_exercise->>'superset_group')::int NOT BETWEEN 1 AND 20 THEN
      RAISE EXCEPTION 'superset_group is outside allowed bounds';
    END IF;

    INSERT INTO workout_exercises
      (workout_id, exercise_id, exercise_name, muscle_group,
       target_sets, target_reps, target_weight, sort_order,
       log_type, notes, rest_seconds, superset_group)
    VALUES
      (p_workout_id, v_exercise->>'exercise_id', v_exercise->>'exercise_name',
       v_exercise->>'muscle_group', (v_exercise->>'target_sets')::int,
       (v_exercise->>'target_reps')::int,
       COALESCE((v_exercise->>'target_weight')::numeric, 0), v_sort_order,
       v_log_type, NULLIF(v_exercise->>'notes', ''),
       (v_exercise->>'rest_seconds')::int,
       (v_exercise->>'superset_group')::int)
    RETURNING id INTO v_exercise_id;

    INSERT INTO workout_sets
      (workout_exercise_id, set_number, reps, weight, rir, completed, set_type, duration_seconds)
    SELECT v_exercise_id,
           COALESCE((s.val->>'set_number')::int, s.ord::int),
           COALESCE((s.val->>'reps')::int, 0),
           COALESCE((s.val->>'weight')::numeric, 0),
           (s.val->>'rir')::int,
           COALESCE((s.val->>'completed')::boolean, false),
           CASE
             WHEN COALESCE(NULLIF(s.val->>'set_type', ''), 'working') IN ('working', 'warmup')
               THEN COALESCE(NULLIF(s.val->>'set_type', ''), 'working')
             ELSE NULL
           END,
           (s.val->>'duration_seconds')::int
      FROM jsonb_array_elements(COALESCE(v_exercise->'sets', '[]'::jsonb))
        WITH ORDINALITY AS s(val, ord);
    IF EXISTS (
      SELECT 1 FROM workout_sets ws
       WHERE ws.workout_exercise_id = v_exercise_id
         AND (ws.set_type IS NULL
              OR (ws.duration_seconds IS NOT NULL AND ws.duration_seconds NOT BETWEEN 0 AND 7200))
    ) THEN
      RAISE EXCEPTION 'workout set type or duration is outside allowed bounds';
    END IF;
  END LOOP;

  INSERT INTO workout_cardio
    (workout_id, equipment_id, equipment_name, equipment_category,
     duration_minutes, distance_miles, sort_order)
  SELECT p_workout_id, t.c->>'equipment_id', t.c->>'equipment_name',
         t.c->>'equipment_category', COALESCE((t.c->>'duration_minutes')::int, 0),
         COALESCE((t.c->>'distance_miles')::numeric, 0), (t.ord - 1)::int
    FROM jsonb_array_elements(COALESCE(p_cardio, '[]'::jsonb)) WITH ORDINALITY AS t(c, ord);
END;
$$;

REVOKE ALL ON FUNCTION public.write_workout_children(uuid, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.write_workout_children(uuid, jsonb, jsonb) TO authenticated;

CREATE OR REPLACE FUNCTION public.save_workout(
  p_workout_date date,
  p_exercises jsonb DEFAULT '[]'::jsonb,
  p_cardio jsonb DEFAULT '[]'::jsonb
) RETURNS uuid
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_workout_id uuid;
  v_writer text;
  v_auto_seeded boolean;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'save_workout requires an authenticated user' USING ERRCODE = '28000';
  END IF;
  IF p_workout_date IS NULL THEN RAISE EXCEPTION 'workout date is required'; END IF;
  PERFORM public.validate_workout_payload(p_exercises, p_cardio);

  PERFORM pg_advisory_xact_lock(
    hashtextextended('save_workout:' || v_user::text || ':' || p_workout_date::text, 0)
  );
  SELECT id, last_writer, auto_seeded INTO v_workout_id, v_writer, v_auto_seeded FROM workouts
   WHERE user_id = v_user AND workout_date = p_workout_date AND status = 'active'
   ORDER BY created_at DESC LIMIT 1
   FOR UPDATE;
  -- An untouched auto-loaded routine is free to take; anything else is not.
  IF v_writer IS NOT NULL AND NOT v_auto_seeded THEN
    RAISE EXCEPTION 'this workout was changed by a newer version of the app; reload to continue';
  END IF;
  IF v_workout_id IS NULL THEN
    INSERT INTO workouts (user_id, workout_date, status)
    VALUES (v_user, p_workout_date, 'active') RETURNING id INTO v_workout_id;
  ELSE
    UPDATE workouts
       SET updated_at = now(), version = version + 1, last_writer = NULL, auto_seeded = false
     WHERE id = v_workout_id;
  END IF;
  PERFORM public.write_workout_children(v_workout_id, p_exercises, p_cardio);
  RETURN v_workout_id;
END;
$$;

REVOKE ALL ON FUNCTION public.save_workout(date, jsonb, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.save_workout(date, jsonb, jsonb) TO authenticated;

-- Outcomes:
--   saved     written (and completed when p_finish is given)
--   conflict  another device saved a different version, or another active
--             workout already exists for the date; nothing was changed
--   finished  the workout is already completed; nothing was changed
--   gone      the workout was replaced or removed elsewhere; nothing was changed
CREATE OR REPLACE FUNCTION public.sync_workout(
  p_session_id uuid,
  p_base_version integer,
  p_writer text,
  p_workout_date date,
  p_exercises jsonb DEFAULT '[]'::jsonb,
  p_cardio jsonb DEFAULT '[]'::jsonb,
  p_auto_seeded boolean DEFAULT false,
  p_finish jsonb DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public
AS $$
DECLARE
  v_user uuid := auth.uid();
  v_row workouts%ROWTYPE;
  v_other workouts%ROWTYPE;
  v_version integer;
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'sync_workout requires an authenticated user' USING ERRCODE = '28000';
  END IF;
  IF p_session_id IS NULL OR p_workout_date IS NULL THEN
    RAISE EXCEPTION 'workout id and date are required';
  END IF;
  IF p_writer IS NULL OR char_length(p_writer) NOT BETWEEN 1 AND 64 THEN
    RAISE EXCEPTION 'workout writer is invalid';
  END IF;
  PERFORM public.validate_workout_payload(p_exercises, p_cardio);

  PERFORM pg_advisory_xact_lock(
    hashtextextended('save_workout:' || v_user::text || ':' || p_workout_date::text, 0)
  );

  SELECT * INTO v_row FROM workouts WHERE id = p_session_id AND user_id = v_user FOR UPDATE;
  IF FOUND THEN
    -- The date is what the lock above covers, and a row never changes days.
    IF v_row.workout_date <> p_workout_date THEN
      RAISE EXCEPTION 'workout date does not match the saved workout';
    END IF;
    IF v_row.status = 'completed' THEN
      RETURN jsonb_build_object('outcome', 'finished', 'version', v_row.version,
                                'session_id', v_row.id,
                                'same_writer', v_row.last_writer IS NOT DISTINCT FROM p_writer);
    END IF;
    -- The same device may be ahead of its own last known version: its previous
    -- save landed but the response was lost.
    IF v_row.version IS DISTINCT FROM p_base_version
       AND v_row.last_writer IS DISTINCT FROM p_writer THEN
      RETURN jsonb_build_object('outcome', 'conflict', 'version', v_row.version, 'session_id', v_row.id);
    END IF;
    UPDATE workouts
       SET version = version + 1, last_writer = p_writer, updated_at = now(),
           auto_seeded = COALESCE(p_auto_seeded, false)
     WHERE id = p_session_id
    RETURNING version INTO v_version;
  ELSE
    SELECT * INTO v_other FROM workouts
     WHERE user_id = v_user AND workout_date = p_workout_date AND status = 'active'
     ORDER BY created_at DESC LIMIT 1
     FOR UPDATE;
    IF FOUND THEN
      -- Only a routine that loaded by itself and was never touched may be
      -- replaced without asking, and never by another one of those.
      IF NOT v_other.auto_seeded OR COALESCE(p_auto_seeded, false) THEN
        RETURN jsonb_build_object('outcome', 'conflict', 'version', v_other.version, 'session_id', v_other.id);
      END IF;
      DELETE FROM workouts WHERE id = v_other.id;
    ELSIF p_base_version IS NOT NULL THEN
      RETURN jsonb_build_object('outcome', 'gone');
    ELSIF COALESCE(p_auto_seeded, false) AND EXISTS (
      SELECT 1 FROM workouts
       WHERE user_id = v_user AND workout_date = p_workout_date AND status = 'completed'
    ) THEN
      RETURN jsonb_build_object('outcome', 'finished', 'same_writer', false);
    END IF;
    INSERT INTO workouts (id, user_id, workout_date, status, version, last_writer, auto_seeded)
    VALUES (p_session_id, v_user, p_workout_date, 'active', 1, p_writer, COALESCE(p_auto_seeded, false))
    RETURNING version INTO v_version;
  END IF;

  PERFORM public.write_workout_children(p_session_id, p_exercises, p_cardio);

  IF p_finish IS NOT NULL THEN
    -- Fires the summary trigger over the rows written just above.
    UPDATE workouts
       SET status = 'completed', auto_seeded = false, finished_at = now(), updated_at = now(),
           started_at = COALESCE((p_finish->>'started_at')::timestamptz, started_at),
           rest_seconds = COALESCE((p_finish->>'rest_seconds')::int, rest_seconds),
           exertion = COALESCE((p_finish->>'exertion')::int, exertion),
           session_note = COALESCE(NULLIF(p_finish->>'session_note', ''), session_note)
     WHERE id = p_session_id;
  END IF;
  RETURN jsonb_build_object('outcome', 'saved', 'version', v_version);
END;
$$;

REVOKE ALL ON FUNCTION public.sync_workout(uuid, integer, text, date, jsonb, jsonb, boolean, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.sync_workout(uuid, integer, text, date, jsonb, jsonb, boolean, jsonb) TO authenticated;
