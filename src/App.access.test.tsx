import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import App from '~/App';
import { useIsAdmin } from '~/lib/access';

const mocks = vi.hoisted(() => ({
  user: { id: 'u1', email: 'new@example.test' } as { id: string; email: string } | null,
  signOut: vi.fn(),
  getMyAccess: vi.fn(),
  getProfile: vi.fn(),
  requestApproval: vi.fn(),
}));

vi.mock('~/context/AuthContext', () => ({
  useAuth: () => ({ user: mocks.user, loading: false, stalled: false, passwordRecovery: false, signOut: mocks.signOut }),
}));
vi.mock('~/lib/access', async (original) => ({
  ...(await original<typeof import('~/lib/access')>()),
  getMyAccess: mocks.getMyAccess,
  requestApproval: mocks.requestApproval,
}));
vi.mock('~/lib/db', () => ({ getProfile: mocks.getProfile }));
vi.mock('~/components/ReminderScheduler', () => ({ ReminderScheduler: () => null }));
vi.mock('~/pages/Dashboard', () => ({
  default: function Dashboard() {
    return <p>Home page{useIsAdmin() ? ' for an administrator' : ''}</p>;
  },
}));
vi.mock('~/pages/Login', () => ({ default: () => <p>Login page</p> }));
vi.mock('~/pages/Settings', () => ({ default: () => <p>Settings page</p> }));

const PROFILE = { id: 'u1', user_id: 'u1', age: 40, height_cm: 180 };
const COMPLETE_KEY = 'fac-profile-complete-v1:u1';

// The app loads these real pages on demand. On a slow machine the first load
// alone can take longer than a test waits for text.
beforeAll(async () => {
  await Promise.all([import('~/pages/Approvals'), import('~/pages/SetupWizard')]);
}, 60_000);

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  window.location.hash = '#/';
  mocks.user = { id: 'u1', email: 'new@example.test' };
  mocks.getMyAccess.mockResolvedValue({ status: 'pending', isAdmin: false });
  mocks.getProfile.mockResolvedValue(null);
  mocks.requestApproval.mockResolvedValue(undefined);
  mocks.signOut.mockResolvedValue(undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('access gate', () => {
  it('holds a new account on the waiting screen and asks for approval once', async () => {
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Waiting for approval' })).toBeInTheDocument();
    expect(screen.getByText(/new@example\.test/)).toBeInTheDocument();
    expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
    // Sent from an effect, which on a slow machine can run after the screen is already showing.
    await waitFor(() => expect(mocks.requestApproval).toHaveBeenCalledTimes(1));
  });

  it.each(['#/setup', '#/macros', '#/settings/approvals'])('also holds it at %s', async (hash) => {
    window.location.hash = hash;
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Waiting for approval' })).toBeInTheDocument();
  });

  it('lets the person in after approval, starting with setup', async () => {
    const user = userEvent.setup();
    render(<App />);
    const check = await screen.findByRole('button', { name: 'Check again' });
    await user.click(check);
    expect(await screen.findByText('Not approved yet.')).toBeInTheDocument();
    mocks.getMyAccess.mockResolvedValue({ status: 'approved', isAdmin: false });
    await user.click(check);
    expect(await screen.findByRole('heading', { name: 'Set up your profile' })).toBeInTheDocument();
  });

  it('does not say that nothing changed when the check finds a refusal', async () => {
    const user = userEvent.setup();
    render(<App />);
    const check = await screen.findByRole('button', { name: 'Check again' });
    mocks.getMyAccess.mockResolvedValue({ status: 'declined', isAdmin: false });
    await user.click(check);
    expect(await screen.findByRole('heading', { name: 'No access' })).toBeInTheDocument();
    await waitFor(() => expect(check).toBeEnabled());
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    await user.click(check);
    expect(await screen.findByText('Nothing has changed.')).toBeInTheDocument();
  });

  it('says so when checking fails, and keeps the screen', async () => {
    const user = userEvent.setup();
    render(<App />);
    const check = await screen.findByRole('button', { name: 'Check again' });
    mocks.getMyAccess.mockRejectedValue(new Error('Failed to fetch'));
    await user.click(check);
    expect(await screen.findByRole('alert')).toHaveTextContent(/could not check right now/i);
    expect(check).toBeEnabled();
  });

  it('does not let a failed notification hide the screen', async () => {
    mocks.requestApproval.mockRejectedValue(new Error('502'));
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Waiting for approval' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('logs out on this device only', async () => {
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole('button', { name: 'Log out' }));
    expect(mocks.signOut).toHaveBeenCalledExactlyOnceWith('local');
  });

  it('locks out a declined or removed account without asking again, also when it goes offline later', async () => {
    localStorage.setItem(COMPLETE_KEY, '1');
    mocks.getMyAccess.mockResolvedValue({ status: 'declined', isAdmin: false });
    const first = render(<App />);
    expect(await screen.findByRole('heading', { name: 'No access' })).toBeInTheDocument();
    expect(mocks.requestApproval).not.toHaveBeenCalled();
    first.unmount();

    mocks.getMyAccess.mockRejectedValue(new Error('Failed to fetch'));
    mocks.getProfile.mockRejectedValue(new Error('Failed to fetch'));
    render(<App />);
    expect(await screen.findByText(/could not load your profile/i)).toBeInTheDocument();
  });

  it('opens the app for an approved account and passes the role on', async () => {
    mocks.getProfile.mockResolvedValue(PROFILE);
    mocks.getMyAccess.mockResolvedValue({ status: 'approved', isAdmin: true });
    render(<App />);
    expect(await screen.findByText('Home page for an administrator')).toBeInTheDocument();
    expect(mocks.requestApproval).not.toHaveBeenCalled();
  });

  it('keeps working offline for someone who was already in, but not as administrator', async () => {
    localStorage.setItem(COMPLETE_KEY, '1');
    mocks.getMyAccess.mockRejectedValue(new Error('Failed to fetch'));
    mocks.getProfile.mockRejectedValue(new Error('Failed to fetch'));
    render(<App />);
    expect(await screen.findByText('Home page')).toBeInTheDocument();
  });

  it('never opens the app when only the access lookup fails for a new account', async () => {
    mocks.getProfile.mockResolvedValue(PROFILE);
    mocks.getMyAccess.mockRejectedValue(new Error('500'));
    render(<App />);
    expect(await screen.findByText(/could not load your profile/i)).toBeInTheDocument();
  });

  it('tells someone who is not an administrator that they cannot approve', async () => {
    window.location.hash = '#/settings/approvals';
    mocks.getProfile.mockResolvedValue(PROFILE);
    mocks.getMyAccess.mockResolvedValue({ status: 'approved', isAdmin: false });
    render(<App />);
    expect(await screen.findByText(/this account cannot approve people/i)).toBeInTheDocument();
  });

  it('drops a late answer for an account that has logged out', async () => {
    const user = userEvent.setup();
    const view = render(<App />);
    const check = await screen.findByRole('button', { name: 'Check again' });
    let answer!: (value: unknown) => void;
    mocks.getMyAccess.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    mocks.getProfile.mockResolvedValue(PROFILE);
    await user.click(check);
    mocks.user = { id: 'u2', email: 'other@example.test' };
    view.rerender(<App />);
    await waitFor(() => expect(screen.getByText(/other@example\.test/)).toBeInTheDocument());
    await act(async () => answer({ status: 'approved', isAdmin: true }));
    expect(screen.getByRole('heading', { name: 'Waiting for approval' })).toBeInTheDocument();
  });
});
