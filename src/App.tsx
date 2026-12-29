import { HashRouter, Navigate, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { useAuth } from '~/context/AuthContext';
import { ProfileProvider } from '~/context/ProfileContext';
import type { Profile } from '~/lib/types';
import { NavBar } from '~/components/NavBar';
import { ReminderScheduler } from '~/components/ReminderScheduler';
import { WaitingForApproval } from '~/components/WaitingForApproval';
import { AdminContext, APPROVALS_PATH, getMyAccess, type AccessStatus } from '~/lib/access';
import { getProfile } from '~/lib/db';
import { forgetProfileComplete, resolveProfileGate, type ProfileGateOutcome } from '~/lib/profile-gate';
import { lazy, Suspense, useEffect, useState } from 'react';

const Login = lazy(() => import('~/pages/Login'));
const Dashboard = lazy(() => import('~/pages/Dashboard'));
const TrainingPage = lazy(() => import('~/pages/TrainingPage'));
const RoutinesPage = lazy(() => import('~/pages/RoutinesPage'));
const PlansPage = lazy(() => import('~/pages/PlansPage'));
const LogHub = lazy(() => import('~/pages/LogHub'));
const LogTraining = lazy(() => import('~/pages/LogTraining'));
const LogNutrition = lazy(() => import('~/pages/LogNutrition'));
const LogSupplements = lazy(() => import('~/pages/LogSupplements'));
const LogSleep = lazy(() => import('~/pages/LogSleep'));
const LogSubjective = lazy(() => import('~/pages/LogSubjective'));
const LogWeight = lazy(() => import('~/pages/LogWeight'));
const MacroTrackerPage = lazy(() => import('~/pages/MacroTrackerPage'));
const WeeklySummary = lazy(() => import('~/pages/WeeklySummary'));
const Settings = lazy(() => import('~/pages/Settings'));
const ManageSupplements = lazy(() => import('~/pages/ManageSupplements'));
const Approvals = lazy(() => import('~/pages/Approvals'));
const SetupWizard = lazy(() => import('~/pages/SetupWizard'));
const ResetPassword = lazy(() => import('~/pages/ResetPassword'));

function LoadingScreen({ stalled = false }: { stalled?: boolean }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-4 px-6 text-center">
      <Loader2 className="h-8 w-8 animate-spin text-emerald-500" aria-label="Loading" />
      {stalled && (
        <div role="status" className="space-y-3">
          <p className="text-sm text-slate-600 dark:text-slate-300">
            Still connecting. Your session is not lost.
          </p>
          <div className="flex justify-center gap-3">
            <button type="button" className="btn-primary" onClick={() => window.location.reload()}>
              Try again
            </button>
            <a href="#/login" className="rounded-xl border border-slate-300 px-4 py-2 text-sm font-semibold text-slate-700 dark:border-slate-600 dark:text-slate-200">
              Sign in again
            </a>
          </div>
        </div>
      )}
    </div>
  );
}

function ProfileLoadError({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3 px-6 text-center">
      <p role="alert" className="text-sm text-slate-700 dark:text-slate-200">
        We could not load your profile. Check your connection and try again.
      </p>
      <button type="button" className="btn-primary" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

interface GateState {
  userId: string;
  outcome: ProfileGateOutcome | Exclude<AccessStatus, 'approved'>;
  profile: Profile | null;
  /** null: the lookup failed, so nobody knows. */
  isAdmin: boolean | null;
}

/** Decides what a signed-in account sees. Rejects when the lookups fail. */
async function lookUpGate(userId: string): Promise<GateState> {
  // An account that is not approved gets an empty profile, never an error.
  const [access, profile] = await Promise.all([getMyAccess(), getProfile(userId)]);
  if (access.status !== 'approved') {
    forgetProfileComplete(userId);
    return { userId, outcome: access.status, profile: null, isAdmin: false };
  }
  return {
    userId,
    outcome: resolveProfileGate(userId, { ok: true, profile }),
    profile,
    isAdmin: access.isAdmin,
  };
}

/**
 * Redirects unauthenticated visitors to /login and new users to /setup, and
 * holds accounts that are not approved on a waiting screen.
 */
function AuthGuard() {
  const { user, loading, stalled } = useAuth();
  const onApprovals = useLocation().pathname === APPROVALS_PATH;
  const [profileState, setProfileState] = useState<GateState | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!user || loading) return;
    let active = true;
    // Same-user token refresh must not blank the tree. Clearing profileState
    // here unmounts TrainingPage and drops unsaved sets.
    setProfileState((prev) => (prev?.userId === user.id ? prev : null));
    lookUpGate(user.id)
      .then((next) => {
        if (active) setProfileState(next);
      })
      .catch(() => {
        // A user who is known to have finished setup keeps working offline;
        // anyone else sees a retry screen (never the app, never skipped onboarding).
        if (active) {
          setProfileState({
            userId: user.id,
            outcome: resolveProfileGate(user.id, { ok: false }),
            profile: null,
            isAdmin: null,
          });
        }
      });
    return () => {
      active = false;
    };
  }, [user, loading, attempt]);

  if (loading) return <LoadingScreen stalled={stalled} />;
  // Only the page from the approval email is reopened after signing in: after an
  // ordinary log-out the next person should start at home.
  if (!user) return <Navigate to="/login" replace state={onApprovals ? { returnTo: APPROVALS_PATH } : null} />;
  // Do not redirect to setup until this specific user's profile lookup settles.
  // The old boolean initialized false and redirected every existing user to
  // /setup before the async lookup could complete.
  if (profileState === null || profileState.userId !== user.id) return <LoadingScreen />;
  if (profileState.outcome === 'error') {
    return (
      <ProfileLoadError
        onRetry={() => {
          setProfileState(null);
          setAttempt((n) => n + 1);
        }}
      />
    );
  }
  if (profileState.outcome === 'pending' || profileState.outcome === 'declined') {
    const { userId } = profileState;
    return (
      <WaitingForApproval
        status={profileState.outcome}
        onCheckAgain={async () => {
          const next = await lookUpGate(userId);
          // The person may have logged out, or switched account, meanwhile.
          setProfileState((prev) => (prev?.userId === userId ? next : prev));
        }}
      />
    );
  }
  if (profileState.outcome === 'needs-setup') {
    if (!onApprovals) return <Navigate to="/setup" replace />;
    // Approving needs no profile, and an account that cannot approve has to be
    // told so. The rest of the app does need one, so there is no menu here.
    return (
      <main className="mx-auto w-full max-w-md px-4 py-6">
        <AdminContext.Provider value={profileState.isAdmin}>
          <Outlet />
        </AdminContext.Provider>
      </main>
    );
  }

  // Phone: single column with the tab bar fixed to the bottom. Desktop (md+):
  // the same column, centred beside a sticky nav rail.
  return (
    <ProfileProvider userId={user.id} initialProfile={profileState.profile}>
      <div className="mx-auto flex min-h-screen w-full max-w-6xl">
        <ReminderScheduler />
        <NavBar />
        <main className="mx-auto w-full max-w-md px-4 pb-28 pt-6 md:max-w-2xl md:pb-10 md:pt-8 lg:max-w-3xl">
          <AdminContext.Provider value={profileState.isAdmin}>
            <Outlet />
          </AdminContext.Provider>
        </main>
      </div>
    </ProfileProvider>
  );
}

/** Opening a recovery email signs the user in; send them to the new-password form, not the dashboard. */
function RecoveryRedirect() {
  const { passwordRecovery } = useAuth();
  const navigate = useNavigate();
  useEffect(() => {
    if (passwordRecovery) navigate('/reset-password', { replace: true });
  }, [passwordRecovery, navigate]);
  return null;
}

/** HashRouter keeps client-side routes compatible with static GitHub Pages hosting. */
export default function App() {
  return (
    <HashRouter>
      <RecoveryRedirect />
      <Suspense fallback={<LoadingScreen />}>
        <Routes>
          <Route path="/login" element={<Login />} />
          <Route path="/reset-password" element={<ResetPassword />} />
          {/* Outside the AuthGuard so no NavBar renders; SetupWizard checks auth itself. */}
          <Route path="/setup" element={<SetupWizard />} />
          <Route element={<AuthGuard />}>
            <Route path="/" element={<Dashboard />} />
            <Route path="/training" element={<TrainingPage />} />
            <Route path="/routines" element={<RoutinesPage />} />
            <Route path="/plans" element={<PlansPage />} />
            <Route path="/log" element={<LogHub />} />
            <Route path="/log/training" element={<LogTraining />} />
            <Route path="/log/nutrition" element={<LogNutrition />} />
            <Route path="/log/supplements" element={<LogSupplements />} />
            <Route path="/log/sleep" element={<LogSleep />} />
            <Route path="/log/subjective" element={<LogSubjective />} />
            <Route path="/log/weight" element={<LogWeight />} />
            <Route path="/macros" element={<MacroTrackerPage />} />
            <Route path="/weekly" element={<WeeklySummary />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="/settings/supplements" element={<ManageSupplements />} />
            <Route path={APPROVALS_PATH} element={<Approvals />} />
          </Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </HashRouter>
  );
}
