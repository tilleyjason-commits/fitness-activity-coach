# Deployment order and operations notes

## Release order (strict)

Ship in this order — each step depends on the previous one being live:

1. **Database migrations** (`supabase/migrations/`), in filename order:
   - `009_profile_ownership.sql` — profiles `id`/`user_id` contract (backfill + CHECK).
   - `010_macro_rate_limit.sql` — `macro_calc_attempts` table + `consume_macro_calc_quota()` RPC.
   - `011_transactional_saves.sql` — transactional replacement RPCs (`save_workout`, `save_routine`, `save_meal`, `delete_meal`, `replace_exercise_logs`).
   - `012_fix_workout_set_rls.sql` — separates workout-exercise and set inserts so the set RLS policy can observe the newly inserted parent row.
   - `013_user_supplements.sql` — normalized per-user supplement definitions/logs plus the authenticated `set_supplement_taken` RPC.
   - `014_expand_meal_slots.sql` — widens the `meal_logs.meal_slot` CHECK to the seven canonical slots (adds `pre_workout_snack`, `bedtime_snack`).
   - `021_routine_set_targets.sql` — optional `routine_items.set_targets` jsonb plus `save_routine` / `validate_routine_payload` support for per-set last-completed reps/weight. **Must be live before the frontend that selects/sends `set_targets`.** Legacy rows stay valid (no backfill).

   - `031_signup_approval.sql` — `account_access` plus a restrictive "approved accounts only" policy on every user table. Existing accounts stay approved. **Every new user table needs the same policy**; `supabase/tests/verify_031.sql` lists any that miss it. Administrators are set by hand: `UPDATE public.account_access SET is_admin = true WHERE user_id = '<id>';`

   Apply with `supabase db push` (or paste into the SQL editor in order).
   Migration 014 is intentionally **not** idempotent: it fails closed if the
   expected `meal_logs_meal_slot_check` constraint is absent (schema history
   diverged). Apply each numbered migration once through Supabase's migration
   history.

2. **Edge Function**: `supabase functions deploy calculate-macros`.
   The function *fails closed* if `consume_macro_calc_quota()` is missing, so the
   migration must be applied first. Required function secret: `OPENROUTER_API_KEY`.
   `SUPABASE_URL`/`SUPABASE_ANON_KEY` are injected automatically.
   Provider policy: typed meals and photos go only to **OpenRouter**, limited to
   providers that keep nothing (`zdr`, `data_collection: 'deny'`). There is no
   second service: on failure the user retries or enters the meal manually.
   The function must also be **redeployed before the 014 frontend**: its
   request allowlist must recognize `pre_workout_snack`/`bedtime_snack` before
   users can calculate those meals with AI. Separately, migration 014 must be
   live before the frontend can save either new slot. Ship in the order
   migration 014 → redeploy `calculate-macros` → frontend.

   `supabase functions deploy signup-approval` emails the administrator about a
   new account and the person once approved. It needs migration 031 and the
   secrets `SMTP_USER` (Gmail address; it also receives the requests) and
   `SMTP_PASS` (Google app password), or optionally `APPROVAL_NOTICE_TO`. It uses
   port 465, because Supabase blocks 25 and 587 for functions. Without the
   secrets no email is sent, but requests still show under More > Approvals.

3. **Web frontend**: merge to `main` → GitHub Actions runs quality gates
   (lint, typecheck, unit/component tests, build) and then deploys to GitHub Pages.
   The new frontend calls the RPCs from step 1 and expects the step-2 auth/quota
   behavior, so deploy it last.

Deploying the frontend before the migrations would break workout/routine/meal
saves (the repository methods call the RPCs and deliberately have **no**
delete-then-insert fallback).

## calculate-macros policy constants

Rate limits live in **one place**: the `DECLARE` block of
`consume_macro_calc_quota()` in `010_macro_rate_limit.sql`
(10 attempts per rolling hour, 30 per UTC day). Adjust there and re-apply; no
frontend or Edge Function change needed.

## Error contract (calculate-macros)

| Status | code | Meaning |
| --- | --- | --- |
| 401 | `unauthenticated` | Missing/invalid user JWT (anon key alone is rejected) |
| 400 | `invalid_request` | Bad body (empty description / unknown meal slot) |
| 429 | `rate_limited` | App per-user quota exhausted (`retry_after_seconds` included) |
| 503 | `provider_unavailable` | AI service unavailable, too slow or not configured |
| 502 | `provider_invalid_output` | Model output unparseable |
| 500 | `internal` | Unexpected fault only |

## CI / smoke tests

- `deploy.yml` blocks GitHub Pages deployment on install → lint → typecheck →
  unit/component tests → production build.
- Authenticated Playwright smoke (`npm run test:e2e`) reads credentials from the
  gitignored `.env.smoke.local` (`SMOKE_USER_EMAIL`, `SMOKE_USER_PASSWORD`,
  `SMOKE_USER_ID`, and the same three for the second account: `SMOKE_USER_B_*`).
  The run deletes data, so it first checks that each sign-in has the expected
  user id and stops otherwise. Never commit these values. In CI it runs after the quality
  gate for same-repository PRs and can also be triggered manually after merge;
  it requires the same names as GitHub secrets. It never runs on fork PRs.
- The two-account suites (RLS isolation, per-user supplement/meal-slot
  ownership) additionally need a **second** disposable Supabase auth user via
  `SMOKE_USER_B_EMAIL` / `SMOKE_USER_B_PASSWORD` (locally in
  `.env.smoke.local`, in CI as repo secrets of the same names). The `smoke`
  job now fails outright — instead of silently `test.skip()`-ing the
  two-account suites — if any of the five `SMOKE_USER*` secrets are missing,
  since those suites are the isolation coverage that would catch a
  cross-account data leak.
