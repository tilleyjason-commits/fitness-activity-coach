import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '~/App';

/** The link in the approval email, opened signed out or with the wrong account. Real login, setup and approvals pages. */

const mocks = vi.hoisted(() => ({
  user: null as { id: string; email: string } | null,
  passwordRecovery: false,
  signOut: vi.fn(),
  getMyAccess: vi.fn(),
  getProfile: vi.fn(),
  listAccountAccess: vi.fn(),
}));

vi.mock('~/context/AuthContext', () => ({
  useAuth: () => ({
    user: mocks.user,
    loading: false,
    stalled: false,
    passwordRecovery: mocks.passwordRecovery,
    signOut: mocks.signOut,
  }),
}));
vi.mock('~/lib/access', async (original) => ({
  ...(await original<typeof import('~/lib/access')>()),
  getMyAccess: mocks.getMyAccess,
  listAccountAccess: mocks.listAccountAccess,
}));
vi.mock('~/lib/db', () => ({ getProfile: mocks.getProfile }));
vi.mock('~/components/ReminderScheduler', () => ({ ReminderScheduler: () => null }));
vi.mock('~/pages/Dashboard', () => ({ default: () => <p>Home page</p> }));
vi.mock('~/pages/Settings', () => ({ default: () => <p>Settings page</p> }));
vi.mock('~/pages/ResetPassword', () => ({ default: () => <p>New password page</p> }));

const OWNER = { id: 'owner', email: 'owner@example.test' };
const OTHER = { id: 'other', email: 'other@example.test' };
const COMPLETE = { age: 40, height_cm: 180 };
const LINK = '#/settings/approvals';
const CANNOT = /this account cannot approve people/i;

// See App.access.test.tsx: the first load of a page can outlast a test's wait.
beforeAll(async () => {
  await Promise.all([import('~/pages/Approvals'), import('~/pages/SetupWizard'), import('~/pages/Login')]);
}, 60_000);

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  window.location.hash = LINK;
  mocks.user = null;
  mocks.passwordRecovery = false;
  mocks.getMyAccess.mockResolvedValue({ status: 'approved', isAdmin: true });
  mocks.getProfile.mockResolvedValue(COMPLETE);
  mocks.listAccountAccess.mockResolvedValue([]);
  mocks.signOut.mockResolvedValue(undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

const loginForm = () => screen.findByRole('button', { name: 'Sign in' });

describe('approval email link', () => {
  it('opens the approvals page after signing in', async () => {
    const view = render(<App />);
    await loginForm();
    mocks.user = OWNER;
    view.rerender(<App />);
    expect(await screen.findByText('Nobody is waiting.')).toBeInTheDocument();
    expect(window.location.hash).toBe(LINK);
  });

  it('does not reopen any other page after signing in', async () => {
    window.location.hash = '#/settings';
    const view = render(<App />);
    await loginForm();
    mocks.user = OWNER;
    view.rerender(<App />);
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });

  it('still asks for a new password first after a reset code', async () => {
    const view = render(<App />);
    await loginForm();
    mocks.user = OWNER;
    mocks.passwordRecovery = true;
    view.rerender(<App />);
    expect(await screen.findByText('New password page')).toBeInTheDocument();
  });

  it.each([
    ['with a finished profile', COMPLETE],
    ['that never finished setup', null],
  ])('tells an account %s that it cannot approve, and comes back after switching', async (_label, profile) => {
    const user = userEvent.setup();
    mocks.user = OTHER;
    mocks.getProfile.mockResolvedValue(profile);
    mocks.getMyAccess.mockResolvedValue({ status: 'approved', isAdmin: false });
    const view = render(<App />);
    expect(await screen.findByText(CANNOT)).toBeInTheDocument();
    expect(screen.getByText('Signed in as other@example.test')).toBeInTheDocument();
    expect(mocks.listAccountAccess).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Log out' }));
    expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith('local');
    mocks.user = null;
    view.rerender(<App />);
    await loginForm();

    mocks.user = OWNER;
    mocks.getProfile.mockResolvedValue(COMPLETE);
    mocks.getMyAccess.mockResolvedValue({ status: 'approved', isAdmin: true });
    view.rerender(<App />);
    expect(await screen.findByText('Nobody is waiting.')).toBeInTheDocument();
    expect(screen.queryByText(CANNOT)).not.toBeInTheDocument();
  });

  it('lets an administrator who never finished setup approve, and asks for setup elsewhere', async () => {
    const user = userEvent.setup();
    mocks.user = OWNER;
    mocks.getProfile.mockResolvedValue(null);
    render(<App />);
    expect(await screen.findByText('Nobody is waiting.')).toBeInTheDocument();
    // The rest of the app needs a profile, so its menu stays hidden.
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: 'Back' }));
    expect(await screen.findByRole('heading', { name: 'Set up your profile' })).toBeInTheDocument();
  });

  it('does not claim the account cannot approve when the check itself failed', async () => {
    localStorage.setItem('fac-profile-complete-v1:owner', '1');
    mocks.user = OWNER;
    mocks.getMyAccess.mockRejectedValue(new Error('Failed to fetch'));
    render(<App />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not check whether this account can approve/i);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByText(CANNOT)).not.toBeInTheDocument();
  });
});

describe('setup page', () => {
  beforeEach(() => {
    window.location.hash = '#/setup';
    mocks.user = OTHER;
    mocks.getProfile.mockResolvedValue(null);
    mocks.getMyAccess.mockResolvedValue({ status: 'approved', isAdmin: false });
  });

  it('shows the account and logs out on this device only', async () => {
    const user = userEvent.setup();
    const view = render(<App />);
    expect(await screen.findByText('Signed in as other@example.test')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Log out' }));
    expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith('local');
    mocks.user = null;
    view.rerender(<App />);
    expect(await loginForm()).toBeInTheDocument();
  });

  it('says so when logging out fails, and allows another try', async () => {
    mocks.signOut.mockRejectedValue(new Error('boom'));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Log out' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not log out right now. Try again.');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Log out' })).toBeEnabled());
  });
});
