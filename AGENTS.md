# AGENTS.md — fitness-activity-coach

Project context for any AI agent (Hermes, Claude Code, Codex, …) working in this repo.
This file is injected into every session in this directory. Keep it accurate.

## What this is

Mobile-first React + Vite + Tailwind workout/nutrition logger with a rules-engine coach and a
Supabase backend. Check out at `~/dev/fitness-activity-coach`.

## Accounts — personal profile only

This repo belongs to the **personal** Hermes profile. Use the profile-scoped CLI wrappers, never a
bare `gh` / `supabase` / `vercel` login.

| Service | Identity | Access |
|---|---|---|
| GitHub | `tilleyjason-commits/fitness-activity-coach` | admin + push, via personal `gh` wrapper |
| Supabase | project ref `pctsrnaevhjeahbnrjfm` | via hosted connector alias `fitness` (project uses CLI wrapper) |
| Vercel | project `fitness-coach`, team `tilleyjason-9341s-projects` | personal `vercel` wrapper only |

Church/ministry accounts (Simplicity, GatherWell, `alfwc-church-mgmt`, `simplicity-staging`)
belong to the **ministry** profile. Never log in as, or deploy to, those from here.

## Branch and deploy rules

1. Branch from fresh `main` as `fix/...`. **Never push to `main` — a push deploys.**
2. Open a PR, wait for the `verify` and `smoke` checks, merge with `--merge` (history uses merge
   commits), then confirm the Deploy run on `main` succeeded.
3. Push a branch with personal credentials:
   `git -c credential.helper= -c "credential.helper=!<personal gh wrapper> auth git-credential" push -u origin <branch>`
   — bare `git` uses the wrong login.
4. Stage only the paths you changed: `git add -A -- src` (plus `supabase/` for migrations).
   **Never `git add -A` blindly** — the tree may carry unrelated hosting changes.

## Local gate

```bash
npm ci                                  # first time in a checkout; node_modules may be absent
npx tsc --noEmit
npx eslint .
npm run build
NODE_OPTIONS=--no-experimental-webstorage npx vitest run
```

On Node 25+ the built-in `localStorage` shadows jsdom's and every test fails with
`localStorage.clear` undefined — the `NODE_OPTIONS` flag is required locally. CI uses Node 22 and
needs no flag. `npm run verify` runs lint + typecheck + test + build.

## Database changes

Migrations go to the **live project first** (migration file + connector SQL + a `schema_migrations`
row), then to the PR. Code must tolerate both states. Migrations 015–019 do not exist; the next
number follows the highest applied. Newest applied is **030**.

- `profiles.coaching_flags` (`text[]`, default `'{}'`) is opt-in; the check constraint allows only
  `knee_limited`, `shoulder_limited`, `habit_casein`, `habit_snack_3pm`, `habit_caffeine_cutoff`.
  A new flag needs a migration that extends `profiles_coaching_flags_allowed`.
- The personal profile columns (`age`, `height_cm`, `weight_lb`, `bodyfat_pct`, `goal_bodyfat_pct`,
  `goal_weight_lb`, `training_years`, `training_time`) have **no defaults**: new users go through
  `/setup`. Do not reintroduce defaults (they leaked one person's values into every new account).
  The `profiles_touch` trigger keeps `profiles.updated_at` current on every UPDATE.

## Architecture invariants

- Canonical storage units: **height cm, weight lb, waist inches**.
  `user_settings.preferred_units` is `'lb'|'kg'` and only changes display; convert with
  `src/lib/units.ts`. Convert typed input when the toggle changes — never reinterpret digits.
- Offline queues (`workout-`, `meal-`, `daily-log-offline-queue.ts`) are keyed per user. A
  successful live save must dequeue its date/slot (daily-log: only the fields it wrote); finishing
  a workout dequeues its date; clearing a meal dequeues its slot; flush re-reads the queue before
  each item and removes by id. **Do not quarantine on sign-out.**
- Supplement toggles queue under `fac-supplement-offline-queue-v1:<uid>` with the same rules as
  meals. In both queues network, session and temporary server failures (408, 429, 5xx, statement
  timeout) retry automatically; an item the server refuses stays on the device with Retry and
  Discard and is never auto-retried. `db.ts` writers must keep the HTTP status on the thrown error,
  since `classifySaveError` depends on it. Offline, REST GET/HEAD reads fail fast (`offlineAwareFetch` in `src/lib/supabase.ts`); writes, auth, functions
  and storage pass through.
- Workouts are saved with `sync_workout` (migration 029): a client-chosen id, the version the edit is
  based on, and a per-device writer id. It returns an outcome (`saved`, `conflict`, `finished`,
  `gone`) instead of raising, so the app can ask before replacing another device's copy. A completed
  workout is never changed. `save_workout` remains only for old app versions that are still open.
- A second workout on the same date is a supported flow ("repeat a day"), so neither function may
  refuse to insert an active row when a completed one exists. The one exception is a routine that
  loaded by itself (`p_auto_seeded`).
- Rules engine (`src/lib/evaluate.ts`, `rules/rules.json`): a rule referencing a null/undefined
  context field is **skipped, not failed**. End-of-day triggers (`log.day.complete`) apply only to
  days before today. Do not map supplement booleans (beta-alanine, omega-3) into context with
  `false` defaults — that fails for users who do not take them; gate on the user's supplement list.
  Knee/shoulder rules and the habit rules (casein, 3pm snack, caffeine cutoff) carry
  `requires_flag` and run only when that value is in `profiles.coaching_flags`; a missing column
  means not opted in. Protein thresholds come from `resolveTargets(profile)`. Keep new personal
  rules behind a flag or a profile value.
- Recommendations are re-evaluated from the current `daily_logs` on view, so a stored row can be
  stale. Sync only after the weekly data settles. A dismissal is stored as `passed=false,
  dismissed=true`; live-only items get a row when dismissed. There is one row per user, day and rule
  (unique key, migration 030): treat `23505` as "another tab saved first" and read again.
- List reads filter by the owner's user id as well as relying on row policies. `meal_logs` has no
  `user_id`, so match it through `daily_logs!inner(user_id)`; without `!inner` the filter does not
  drop other rows.
- Meal estimates (typed and photo) go to DeepInfra only, which does not store them. Do not add a
  backup provider: when it is unavailable, show the error with Retry and manual entry. Keep
  `reasoning_effort: 'none'`: thinking uses up `max_tokens` and cuts off photo estimates.
- Settings → Export CSV is a full, sectioned export. Every dataset is read in 1000-row pages
  (PostgREST truncates silently past that) and text cells are formula-safe. Add new user data there.
- `daily_logs.barbell_squat_done` / `barbell_ohp_done` are set by the
  `summarize_completed_workout` trigger from the live workout. `double_progression_followed` is set
  **only** by the backfill form.
- Auth: `AuthContext` exposes `stalled` (slow first lookup — keep the spinner, offer retry).
  `src/lib/profile-gate.ts` decides ready / needs-setup / error; a lookup error lets in only users
  previously seen complete (offline use) and otherwise shows a retry screen.
- Sign-up and password reset use an **8-digit code** from the email (`verifySignupCode`,
  `verifyRecoveryCode`), never a link: company mail scanners open links, which confirmed an account
  before its owner had read the email. Sign-up must not claim an account was created or an email was
  sent, because Supabase answers a taken address the same way.
- `passwordRecovery` sends the user to `/reset-password`. The `PASSWORD_RECOVERY` event sets it, and
  so does a synchronous read of `#...type=recovery` at load, for links in older emails. It is
  cleared by a new password, `SIGNED_OUT`, or a start without a session. Do not clear it on
  `SIGNED_IN`, which auth-js repeats when the tab regains focus. The redirects in `App`
  (`RecoveryRedirect`) and `Login` must agree.
- auth-js reports every server failure with the text `{}`. Show Auth errors through `authErrorText`,
  never `error.message`.
- Sign-out: **Log out** is `signOut({ scope: 'local' })` (this device only); **Log out everywhere**
  is `scope: 'global'` (other devices drop off when their access token expires, within the hour).
  auth-js clears this device and emits `SIGNED_OUT` before returning most global-logout errors, so
  that failure is reported on `/login` through the post-logout notice, not on Settings.
- Passwords: minimum **8** characters on sign-up and reset only. Sign-in accepts older, shorter
  passwords, so never validate length on the sign-in form.
- Account deletion order: remove the user's `progress-photos/<uid>/` objects through the Storage
  API, then call the `delete_own_account` RPC. The RPC refuses with `photos_remaining` while any
  object is left and never runs DML on `storage.objects` (Supabase's `protect_delete` trigger
  blocks it). Then clear the deleted user's per-user localStorage keys
  (`clearDeletedAccountDeviceData`; add any new per-user key or queue there). A lost RPC response is
  confirmed with `auth.getUser()` (`user_not_found`) before reporting failure, and a
  `fac-pending-account-deletion-v1:<uid>` marker lets app start / `SIGNED_OUT` finish the cleanup.
- Progress photos are re-encoded in the browser to JPEG (longest side 2048 px, metadata dropped)
  and stored as `<uid>/<uuid>.jpg`; the original filename never leaves the device.

## UI conventions

- Text buttons: `emerald-700` fill with white text (white on `emerald-500` is only 2.5:1).
  `emerald-500` is for pass dots and icons only.
- Muted text: `slate-500` on light / `slate-400` on dark — **never** the reverse.
- Error text: `text-red-600 dark:text-red-400` with `role="alert"`.
- A failed fetch shows an error **with Retry**, never the empty-state copy ("No routine for today",
  "All clear").
- Modals use `src/hooks/useFocusTrap.ts` plus `role="dialog" aria-modal aria-labelledby`. The trap
  must **not** filter focusable elements by `offsetParent` (always null in jsdom — Tab handling and
  tests break). Query the selector only.
- Keep the correction pages (`/log/training` backfill, `/log/nutrition` daily totals/timing flags):
  they are the only setters for `double_progression_followed` and the casein/snack/dinner flags the
  rules read. Label them as corrections rather than deleting them, unless asked.

## Test pitfalls

- Add tests with each behavior change.
- `vi.mock('~/lib/db', ...)` factories in page tests list exports explicitly, so adding a `db.ts`
  export used by a page means updating those mocks (SetupWizard, `Settings.reminders` tests). When a
  UI string or empty-state behavior changes on purpose, update the tests that assert the old copy
  (LogHub, `Dashboard.today`) instead of keeping the old behavior.
- **Hook mocks in page tests must return stable references** (hoist `const NO_SUPPLEMENTS = []`;
  never `supplements: []` inline). A fresh array per call re-fires Dashboard's recommendation effect
  on every render. It stays hidden until a test triggers a re-render after the page settles (e.g.
  clicking Retry), then loops until the worker dies with a heap OOM ("Worker exited unexpectedly").
  To locate it, count renders from the mock and throw past a cap; write traces with
  `fs.appendFileSync` — worker console output is lost when the worker crashes.

- The CI smoke test (`e2e/smoke.spec.ts`) writes and deletes in the **live** project, and its logs are
  public. Sign in only through `e2e/smoke-accounts.ts`, which compares the user id with
  `SMOKE_USER_ID` / `SMOKE_USER_B_ID` before anything is written.

## Hosting

| Host | URL | Trigger |
|---|---|---|
| GitHub Pages | `https://tilleyjason-commits.github.io/fitness-activity-coach/` | push to `main` |
| Vercel | `https://fitness-coach-xi-nine.vercel.app` | push to `main` (Git-connected) |

`vite.config.ts` sets `base` from `process.env.VERCEL` so a Pages build keeps the repo path. **Do
not hardcode the Pages path into a Vercel build** — asset URLs 404 at the domain root. Do not
connect Git, or let a production deploy run, while `main` still hardcodes the Pages path.
HashRouter means routes need no SPA rewrite.

CI runners are pinned to `ubuntu-24.04` in both workflows — never `ubuntu-latest`, whose
underlying image GitHub swaps on its own schedule (Ubuntu 26 from Oct 2026), changing the build
toolchain with no code change.

Vercel project settings: framework `vite`, build `npm run build`, install `npm ci`, output `dist`,
Node `22.x`. Manual deploys go through the personal `vercel` wrapper:
`--scope tilleyjason-9341s-projects --project fitness-coach`. The CLI uploads the working tree, and
`npm run build` is `tsc --noEmit && vite build`, so a type error in an uncommitted file fails the
deploy. `.vercel/` stays gitignored.

`vercel git connect` fails until the fitness Vercel account has a GitHub login connection. Do not
add that connection on the church Vercel account — two Vercel accounts cannot share one GitHub
login, and connecting it on one removes it from the other.

## Environment variables

Set `VITE_SUPABASE_URL` and the **legacy anon key** on production, preview, and development:

```bash
supabase projects api-keys --project-ref pctsrnaevhjeahbnrjfm --name anon
```

Get the legacy key (type `legacy`), not the short publishable key — the client is not changed.
Env-add and protection-disable rules live in the `hermes-profile-operations` skill.

## Auth emails

Emails are sent through custom SMTP (Gmail with a Google app password, stored only in Supabase).
Without custom SMTP, Supabase's free plan refuses template changes and delivers only to the
project's team. The templates and setup steps are in `docs/SMTP-SETUP.md`; both templates must
contain `{{ .Token }}` and never `{{ .ConfirmationURL }}`. The code length in the Auth settings must
stay 8, because `Login.tsx` accepts exactly 8 digits. When no email arrives, read the Auth logs: a
535 or 534 from Gmail means the app password is wrong or was revoked.

Links in older emails follow `site_url` = `https://fitness-coach-xi-nine.vercel.app/` (sign-up) or
`origin + BASE_URL` (reset), so **do not move `site_url` back to Pages**. Keep the Pages origin,
`http://localhost:5173/**`, and `https://fitness-coach-xi-nine.vercel.app/**` in `uri_allow_list`.

## Do not

- Do not call JEFIT or copy its exercise media when extending screens.
- Do not treat leaked-password protection as available — it is plan-gated (Pro).
- Do not push to `main`, deploy manually from a dirty tree, or mix ministry credentials in.
