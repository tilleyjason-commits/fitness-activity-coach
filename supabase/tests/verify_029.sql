-- Local Postgres verification for migration 029 (after supabase_stub.sql and
-- scripts/bootstrap-local-db.mjs). Runs as the authenticated role, so the row
-- policies apply exactly as they do for the app.

\set ON_ERROR_STOP on

INSERT INTO auth.users (id, email) VALUES
  ('55555555-5555-5555-5555-555555555555', 'conflict-a@example.test'),
  ('66666666-6666-6666-6666-666666666666', 'conflict-b@example.test');

-- Accounts made after migration 031 wait for approval.
UPDATE public.account_access SET status = 'approved'
 WHERE user_id IN ('55555555-5555-5555-5555-555555555555', '66666666-6666-6666-6666-666666666666');

SET ROLE authenticated;

DO $$
DECLARE
  u uuid := '55555555-5555-5555-5555-555555555555';
  s1 uuid := gen_random_uuid();
  s2 uuid := gen_random_uuid();
  s3 uuid := gen_random_uuid();
  d date := '2026-12-01';
  bench jsonb := '[{"exercise_id":"bench","exercise_name":"Bench Press","muscle_group":"Chest","target_sets":1,"target_reps":8,"sets":[{"reps":8,"weight":100,"rir":2,"completed":true}]}]';
  curl jsonb := '[{"exercise_id":"curl","exercise_name":"Curl","muscle_group":"Arms","target_sets":1,"target_reps":8,"sets":[{"reps":8,"weight":30,"rir":2,"completed":true}]}]';
  r jsonb;
  names text;
BEGIN
  PERFORM set_config('request.jwt.claim.sub', u::text, true);

  r := sync_workout(s1, NULL, 'phone', d, bench);
  ASSERT r->>'outcome' = 'saved' AND r->>'version' = '1', 'first save: ' || r;
  r := sync_workout(s1, NULL, 'phone', d, bench);
  ASSERT r->>'version' = '2', 'retry after a lost response must not conflict: ' || r;
  r := sync_workout(s1, 2, 'laptop', d, bench);
  ASSERT r->>'version' = '3', 'another device with the current version may save: ' || r;

  r := sync_workout(s1, 2, 'phone', d, curl);
  ASSERT r->>'outcome' = 'conflict', 'an outdated version must be refused: ' || r;
  r := sync_workout(s2, NULL, 'phone', d, curl);
  ASSERT r->>'outcome' = 'conflict' AND r->>'session_id' = s1::text, 'a second active workout must be refused: ' || r;
  BEGIN
    PERFORM sync_workout(s1, 3, 'phone', d + 1, curl);
    ASSERT false, 'a workout must not move to another day';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;
  r := sync_workout(s2, NULL, 'phone', d, curl, '[]', true);
  ASSERT r->>'outcome' = 'conflict', 'an auto-loaded routine must be refused: ' || r;
  r := sync_workout(s1, 2, 'phone', d, curl, '[]', false, '{"exertion":7}');
  ASSERT r->>'outcome' = 'conflict', 'finishing an outdated version must be refused: ' || r;
  SELECT string_agg(exercise_name, ',') INTO names FROM workout_exercises WHERE workout_id = s1;
  ASSERT names = 'Bench Press', 'a refused save must change nothing: ' || names;
  ASSERT (SELECT count(*) = 1 AND bool_and(status = 'active') FROM workouts WHERE user_id = u), 'still one active';

  BEGIN
    PERFORM save_workout(d, curl);
    ASSERT false, 'an old app version must not overwrite a versioned workout';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;

  r := sync_workout(s1, 3, 'phone', d, curl, '[]', false,
                    '{"started_at":"2026-12-01T10:00:00Z","rest_seconds":90,"exertion":7}');
  ASSERT r->>'outcome' = 'saved', 'finish: ' || r;
  ASSERT (SELECT status = 'completed' AND exertion = 7 AND rest_seconds = 90 AND started_at IS NOT NULL
            AND finished_at IS NOT NULL FROM workouts WHERE id = s1), 'finish fields';
  SELECT string_agg(x.exercise_name, ',') INTO names
    FROM exercise_logs x JOIN daily_logs l ON l.id = x.daily_log_id WHERE l.user_id = u AND l.log_date = d;
  ASSERT names = 'Curl', 'the day summary must match the finished contents: ' || COALESCE(names, 'none');

  r := sync_workout(s1, 3, 'phone', d, bench, '[]', false, '{}');
  ASSERT r->>'outcome' = 'finished' AND (r->>'same_writer')::boolean, 'repeated finish: ' || r;
  r := sync_workout(s1, 4, 'laptop', d, bench);
  ASSERT r->>'outcome' = 'finished' AND NOT (r->>'same_writer')::boolean, 'late save: ' || r;
  r := sync_workout(s2, NULL, 'laptop', d, bench, '[]', true);
  ASSERT r->>'outcome' = 'finished', 'an auto-loaded routine must not follow a finished workout: ' || r;
  SELECT string_agg(exercise_name, ',') INTO names FROM workout_exercises WHERE workout_id = s1;
  ASSERT names = 'Curl', 'a finished workout must never change: ' || names;

  r := sync_workout(s2, NULL, 'laptop', d, bench);
  ASSERT r->>'outcome' = 'saved', 'an intentional repeat is still allowed: ' || r;
  r := sync_workout(s3, 5, 'laptop', '2026-12-02', bench);
  ASSERT r->>'outcome' = 'gone', 'a removed workout must not come back by itself: ' || r;

  r := sync_workout(s3, NULL, 'laptop', '2026-12-03', curl, '[]', true);
  ASSERT r->>'outcome' = 'saved', 'auto-load: ' || r;
  r := sync_workout(gen_random_uuid(), NULL, 'phone', '2026-12-03', bench);
  ASSERT r->>'outcome' = 'saved', 'an untouched auto-load is replaced without asking: ' || r;
  ASSERT (SELECT count(*) FROM workouts WHERE user_id = u AND workout_date = '2026-12-03') = 1, 'replaced, not added';

  -- Another account cannot see or change these rows by id.
  PERFORM set_config('request.jwt.claim.sub', '66666666-6666-6666-6666-666666666666', true);
  r := sync_workout(s2, 1, 'phone', d, curl);
  ASSERT r->>'outcome' = 'gone', 'cross-account id: ' || r;
  BEGIN
    PERFORM sync_workout(s2, NULL, 'phone', d, curl);
    ASSERT false, 'cross-account insert must fail';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    PERFORM write_workout_children(s2, curl, '[]');
    ASSERT false, 'cross-account children must be refused';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  PERFORM set_config('request.jwt.claim.sub', u::text, true);
  SELECT string_agg(exercise_name, ',') INTO names FROM workout_exercises WHERE workout_id = s2;
  ASSERT names = 'Bench Press', 'untouched by the other account: ' || COALESCE(names, 'none');
  PERFORM save_workout('2026-12-05', bench);
  PERFORM save_workout('2026-12-05', curl);
  ASSERT (SELECT version = 2 FROM workouts WHERE user_id = u AND workout_date = '2026-12-05'), 'old writer still works';

  r := sync_workout(gen_random_uuid(), NULL, 'laptop', '2026-12-06', bench, '[]', true);
  PERFORM save_workout('2026-12-06', curl);
  ASSERT (SELECT version = 2 AND NOT auto_seeded AND last_writer IS NULL FROM workouts
           WHERE user_id = u AND workout_date = '2026-12-06'), 'an old app version may take an untouched auto-load';

  RAISE NOTICE 'ALL_029_ASSERTIONS_PASSED';
END $$;

RESET ROLE;
DO $$
BEGIN
  ASSERT NOT has_function_privilege('anon', 'public.sync_workout(uuid,integer,text,date,jsonb,jsonb,boolean,jsonb)', 'EXECUTE'), 'anon sync';
  ASSERT NOT has_function_privilege('anon', 'public.write_workout_children(uuid,jsonb,jsonb)', 'EXECUTE'), 'anon children';
END $$;
