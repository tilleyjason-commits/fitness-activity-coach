import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApprovalsLink } from '~/components/ApprovalsLink';
import { AdminContext, type AccountAccess } from '~/lib/access';
import Approvals from '~/pages/Approvals';

// The real access module over a fake client, so the request names are covered too.
const { rpc, invoke } = vi.hoisted(() => ({ rpc: vi.fn(), invoke: vi.fn() }));
vi.mock('~/lib/supabase', () => ({ supabase: { rpc, functions: { invoke } } }));

vi.mock('~/context/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'me', email: 'me@example.test' }, signOut: vi.fn() }),
}));

const row = (name: string, extra: Partial<Record<string, unknown>> = {}) => ({
  user_id: `id-${name}`,
  email: `${name}@example.test`,
  status: 'pending' as AccountAccess['status'],
  is_admin: false,
  confirmed: true,
  created_at: '2026-12-29T12:00:00Z',
  ...extra,
});

let rows: ReturnType<typeof row>[];
let saveError: { message: string } | null;

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  rows = [
    row('waiting'),
    row('unproven', { confirmed: false }),
    row('member', { status: 'approved' }),
    row('owner', { status: 'approved', is_admin: true }),
    row('refused', { status: 'declined' }),
  ];
  saveError = null;
  rpc.mockImplementation(async (name: string) => {
    if (name === 'list_account_access') return { data: rows, error: null };
    if (name === 'set_account_access') return { data: null, error: saveError };
    throw new Error(`unexpected ${name}`);
  });
  invoke.mockResolvedValue({ data: { sent: true }, error: null });
});

function show(isAdmin = true, page = <Approvals />) {
  return render(
    <MemoryRouter>
      <AdminContext.Provider value={isAdmin}>{page}</AdminContext.Provider>
    </MemoryRouter>,
  );
}
const group = (name: string) => screen.findByRole('region', { name });
const saves = () => rpc.mock.calls.filter(([name]) => name === 'set_account_access');

describe('Approvals', () => {
  it('sorts accounts into waiting, allowed and locked out', async () => {
    show();
    expect(within(await group('Waiting')).getByText('waiting@example.test')).toBeInTheDocument();
    expect(within(await group('Can use the app')).getByText('member@example.test')).toBeInTheDocument();
    expect(within(await group('No access')).getByText('refused@example.test')).toBeInTheDocument();
  });

  it('approves, emails the person and moves them', async () => {
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole('button', { name: 'Approve waiting@example.test' }));
    expect(await screen.findByText('waiting@example.test is approved and has been emailed.')).toBeInTheDocument();
    expect(saves()).toEqual([['set_account_access', { p_user_id: 'id-waiting', p_status: 'approved' }]]);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('signup-approval', {
      body: { action: 'approved', user_id: 'id-waiting' },
    });
    expect(within(await group('Can use the app')).getByText('waiting@example.test')).toBeInTheDocument();
  });

  it('keeps the approval and says so when the email fails', async () => {
    invoke.mockResolvedValue({ data: null, error: new Error('502') });
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole('button', { name: 'Approve waiting@example.test' }));
    expect(await screen.findByText(/is approved, but the email to them could not be sent/)).toBeInTheDocument();
    expect(within(await group('Can use the app')).getByText('waiting@example.test')).toBeInTheDocument();
  });

  it('does not claim an email went out when none did', async () => {
    invoke.mockResolvedValue({ data: { sent: false }, error: null });
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole('button', { name: 'Approve waiting@example.test' }));
    expect(await screen.findByText('waiting@example.test is approved.')).toBeInTheDocument();
  });

  it('changes nothing on screen and sends nothing when the approval is not saved', async () => {
    saveError = { message: 'permission denied' };
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole('button', { name: 'Approve waiting@example.test' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('waiting@example.test was not changed.');
    expect(within(await group('Waiting')).getByText('waiting@example.test')).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Approve waiting@example.test' })).toBeEnabled();
  });

  it('asks before removing access, and Cancel changes nothing', async () => {
    const user = userEvent.setup();
    show();
    const remove = { name: 'Remove access for member@example.test' };
    await user.click(await screen.findByRole('button', remove));
    const question = screen.getByRole('alertdialog');
    expect(question).toHaveTextContent('Remove access for member@example.test?');
    expect(within(question).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.click(within(question).getByRole('button', { name: 'Cancel' }));
    expect(saves()).toEqual([]);
    expect(screen.getByRole('button', remove)).toHaveFocus();

    await user.click(screen.getByRole('button', remove));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove access' }));
    expect(await screen.findByText('member@example.test cannot use the app.')).toBeInTheDocument();
    expect(saves()).toEqual([['set_account_access', { p_user_id: 'id-member', p_status: 'declined' }]]);
    expect(invoke).not.toHaveBeenCalled();
    expect(within(await group('No access')).getByText('member@example.test')).toBeInTheDocument();
  });

  it('closes the question and returns focus when declining fails', async () => {
    saveError = { message: 'Failed to fetch' };
    const user = userEvent.setup();
    show();
    await user.click(await screen.findByRole('button', { name: 'Decline waiting@example.test' }));
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Decline' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('waiting@example.test was not changed.');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Decline waiting@example.test' })).toHaveFocus();
  });

  it('offers no change for administrators, and no approval before the email is confirmed', async () => {
    show();
    const owner = (await screen.findByText('owner@example.test')).closest('li')!;
    expect(within(owner).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve unproven@example.test' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Decline unproven@example.test' })).toBeEnabled();
  });

  it('shows an error with Retry instead of an empty list', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { message: 'Failed to fetch' } });
    const user = userEvent.setup();
    show();
    expect(await screen.findByRole('alert')).toBeInTheDocument();
    expect(screen.queryByText('Nobody is waiting.')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('waiting@example.test')).toBeInTheDocument();
  });

  it('says when nobody is waiting', async () => {
    rows = rows.filter((r) => r.status !== 'pending');
    show();
    expect(await screen.findByText('Nobody is waiting.')).toBeInTheDocument();
  });

  it('reads nothing for someone who is not an administrator', () => {
    show(false);
    expect(screen.getByText(/this account cannot approve people/i)).toBeInTheDocument();
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('ApprovalsLink', () => {
  it('counts the people an administrator can approve now', async () => {
    show(true, <ApprovalsLink />);
    expect(await screen.findByText('1 waiting for your approval')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /approvals/i })).toHaveAttribute('href', '/settings/approvals');
  });

  it('is hidden from everyone else', () => {
    show(false, <ApprovalsLink />);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(rpc).not.toHaveBeenCalled();
  });
});
