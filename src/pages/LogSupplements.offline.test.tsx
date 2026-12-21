import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { format } from 'date-fns';
import LogSupplements from '~/pages/LogSupplements';
import type { UserSupplement } from '~/lib/types';

/**
 * End-to-end offline supplement logging tests using the real useSupplements
 * and useSupplementDay hooks against mocked db.ts boundaries.
 */

const USER = 'user-supp-1';
const TODAY = format(new Date(), 'yyyy-MM-dd');

const authState: { user: { id: string } | null } = { user: { id: USER } };

const db = {
  listSupplements: vi.fn(),
  addSupplement: vi.fn(),
  updateSupplement: vi.fn(),
  deleteSupplement: vi.fn(),
  getSupplementLogs: vi.fn(),
  setSupplementTaken: vi.fn(),
};

vi.mock('~/context/AuthContext', () => ({
  useAuth: () => ({
    user: authState.user,
    session: null,
    loading: false,
    signIn: async () => null,
    signUp: async () => null,
    signOut: async () => {},
  }),
}));

vi.mock('~/lib/db', () => ({
  listSupplements: (...a: unknown[]) => db.listSupplements(...a),
  addSupplement: (...a: unknown[]) => db.addSupplement(...a),
  updateSupplement: (...a: unknown[]) => db.updateSupplement(...a),
  deleteSupplement: (...a: unknown[]) => db.deleteSupplement(...a),
  getSupplementLogs: (...a: unknown[]) => db.getSupplementLogs(...a),
  setSupplementTaken: (...a: unknown[]) => db.setSupplementTaken(...a),
}));

const SUPPLEMENTS: UserSupplement[] = [
  {
    id: 'supp-1',
    user_id: USER,
    slug: 'creatine',
    name: 'Creatine',
    dose_amount: 5,
    dose_unit: 'g',
    instructions: null,
    active: true,
    sort_order: 0,
    created_at: '2026-07-01T00:00:00Z',
    updated_at: '2026-07-01T00:00:00Z',
  },
  {
    id: 'supp-2',
    user_id: USER,
    slug: 'omega-3',
    name: 'Fish Oil',
    dose_amount: null,
    dose_unit: null,
    instructions: null,
    active: true,
    sort_order: 1,
    created_at: '2026-07-01T00:00:00Z',
    updated_at: '2026-07-01T00:00:00Z',
  },
];

function renderPage() {
  return render(
    <MemoryRouter initialEntries={['/log/supplements']}>
      <LogSupplements />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  authState.user = { id: USER };
  db.listSupplements.mockResolvedValue(SUPPLEMENTS);
  db.getSupplementLogs.mockResolvedValue([]);
  db.setSupplementTaken.mockResolvedValue(undefined);
});

describe('LogSupplements offline queue & friendly errors (Issue #14)', () => {
  it('queues an offline toggle with optimistic UI, plain will-sync copy (no raw RPC text), and flushes on online', async () => {
    db.setSupplementTaken.mockRejectedValueOnce(
      new Error('Supplement save failed (set_supplement_taken): TypeError: Failed to fetch'),
    );
    const user = userEvent.setup();
    renderPage();

    const fishOil = await screen.findByRole('switch', { name: /Fish Oil/ });
    await user.click(fishOil);

    // Switch stays checked optimistically and queued in localStorage.
    await waitFor(() => expect(fishOil).toHaveAttribute('aria-checked', 'true'));
    expect(localStorage.getItem(`fac-supplement-offline-queue-v1:${USER}`)).toContain('supp-2');
    // Plain copy — never raw RPC/TypeError strings, and never claims Saved yet.
    expect(screen.queryByText(/set_supplement_taken|TypeError|Failed to fetch/i)).toBeNull();
    expect(screen.getByText(/will sync|saved on this device/i)).toBeInTheDocument();
    expect(screen.queryByText(/^Saved$/)).toBeNull();

    // Reconnect flushes without reload.
    db.setSupplementTaken.mockResolvedValueOnce(undefined);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });

    await waitFor(() => {
      expect(localStorage.getItem(`fac-supplement-offline-queue-v1:${USER}`)).toBeNull();
    });
    expect(db.setSupplementTaken).toHaveBeenCalledWith('supp-2', TODAY, true, USER);
  });

  it('does not say Saved after a partial flush and retries the remaining failure on Retry click', async () => {
    db.setSupplementTaken
      .mockRejectedValueOnce(new Error('Supplement save failed (set_supplement_taken): TypeError: Failed to fetch'))
      .mockRejectedValueOnce(new Error('Supplement save failed (set_supplement_taken): TypeError: Failed to fetch'));
    const user = userEvent.setup();
    renderPage();

    const creatine = await screen.findByRole('switch', { name: /Creatine/ });
    const fishOil = screen.getByRole('switch', { name: /Fish Oil/ });
    await user.click(creatine);
    await user.click(fishOil);

    await waitFor(() => {
      const raw = localStorage.getItem(`fac-supplement-offline-queue-v1:${USER}`);
      expect(raw && JSON.parse(raw)).toHaveLength(2);
    });

    // Reconnect: first succeeds, second still fails -> partial flush MUST NOT announce Saved.
    db.setSupplementTaken
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Supplement save failed (set_supplement_taken): TypeError: Failed to fetch'));

    act(() => {
      window.dispatchEvent(new Event('online'));
    });

    await waitFor(() => {
      const raw = localStorage.getItem(`fac-supplement-offline-queue-v1:${USER}`);
      expect(raw && JSON.parse(raw)).toHaveLength(1);
    });
    expect(screen.queryByText(/^Saved$/)).toBeNull();

    // Clicking Retry makes a real new save attempt for the remaining item.
    const callsBefore = db.setSupplementTaken.mock.calls.length;
    db.setSupplementTaken.mockResolvedValueOnce(undefined);
    await user.click(screen.getByRole('button', { name: /retry|sync/i }));

    await waitFor(() => expect(db.setSupplementTaken.mock.calls.length).toBeGreaterThan(callsBefore));
    await waitFor(() => {
      expect(localStorage.getItem(`fac-supplement-offline-queue-v1:${USER}`)).toBeNull();
    });
  });

  it('replaces raw DB/network load errors with plain copy and a Retry button', async () => {
    db.getSupplementLogs.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    renderPage();

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).not.toMatch(/TypeError|Failed to fetch|relation/i);
    expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument();
  });
});
