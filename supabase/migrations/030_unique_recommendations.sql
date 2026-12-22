-- The app saves one recommendation per user, day and rule, but nothing enforced
-- it: two tabs or devices that evaluated the same day at once each inserted a
-- row. Home then counted the advice twice, and dismissing one copy left the other.
--
-- Keeps one row of each group and makes the key unique. In order of preference:
--   1. a row the user dismissed (passed = false, dismissed = true), so hidden
--      advice stays hidden;
--   2. a resolved row (passed = true): the app used to resolve only one copy,
--      which left the other active by mistake. If the rule still fails, the next
--      evaluation of that day brings it back;
--   3. the newest row.
-- App versions still open during the rollout keep working: their insert is
-- refused only when another tab or device was first, and Home offers Retry.
-- Idempotent. Per AGENTS.md, apply to the live project first, then merge.

-- One block, so the cleanup and the key succeed or fail together.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'public.recommendations'::regclass
      AND conname = 'recommendations_user_date_rule_key'
  ) THEN
    RETURN;
  END IF;

  -- Taken before reading, so no copy can be added between the cleanup and the key.
  LOCK TABLE public.recommendations IN ACCESS EXCLUSIVE MODE;

  DELETE FROM public.recommendations r
  USING (
    SELECT id,
           row_number() OVER (
             PARTITION BY user_id, log_date, rule_id
             ORDER BY (dismissed IS TRUE AND passed IS NOT TRUE) DESC,
                      (passed IS TRUE) DESC,
                      created_at DESC NULLS LAST,
                      id
           ) AS place
    FROM public.recommendations
    WHERE log_date IS NOT NULL
  ) ranked
  WHERE ranked.id = r.id
    AND ranked.place > 1;

  ALTER TABLE public.recommendations
    ADD CONSTRAINT recommendations_user_date_rule_key UNIQUE (user_id, log_date, rule_id);
END $$;
