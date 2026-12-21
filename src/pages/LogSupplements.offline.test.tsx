import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { format } from 'date-fns';
import LogSupplements from '~/pages/LogSupplements';
import { enqueueSupplementToggle } from '~/lib/supplement-offline-queue';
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

describe('LogSupplements pending notices after a live save drains the queue', () => {
  it('clears another toggle\'s "will sync" notice when the post-save flush syncs it', async () => {
    enqueueSupplementToggle(USER, TODAY, 'supp-1', true, 'TypeError: Failed to fetch');
    let creatineAttempts = 0;
    db.setSupplementTaken.mockImplementation(async (id: string) => {
      if (id === 'supp-1') {
        creatineAttempts += 1;
        if (creatineAttempts === 1) throw new TypeError('Failed to fetch');
      }
    });
    const user = userEvent.setup();
    renderPage();

    await waitFor(() => expect(creatineAttempts).toBe(1));
    expect(await screen.findByText(/saved on this device/i)).toBeInTheDocument();

    // A live Fish Oil toggle succeeds; the drain after it syncs Creatine.
    await user.click(screen.getByRole('switch', { name: /Fish Oil/ }));

    await waitFor(() => expect(localStorage.getItem(`fac-supplement-offline-queue-v1:${USER}`)).toBeNull());
    await waitFor(() => expect(screen.queryByText(/saved on this device/i)).toBeNull());
  });
});

describe('LogSupplements server rejections (not connectivity problems)', () => {
  const QUEUE_KEY = `fac-supplement-offline-queue-v1:${USER}`;
  const NOT_OWNED = new Error(
    'Supplement save failed (set_supplement_taken): supplement not owned by caller',
  );

  function queued() {
    const raw = localStorage.getItem(QUEUE_KEY);
    return raw ? (JSON.parse(raw) as { supplementId: string; status?: string }[]) : [];
  }

  async function toggleFishOilRejected(user: ReturnType<typeof userEvent.setup>) {
    db.setSupplementTaken.mockRejectedValue(NOT_OWNED);
    renderPage();
    const fishOil = await screen.findByRole('switch', { name: /Fish Oil/ });
    await user.click(fishOil);
    await waitFor(() => expect(queued()).toHaveLength(1));
    return fishOil;
  }

  it('keeps the toggle on the device and says plainly the server did not accept it', async () => {
    const user = userEvent.setup();
    await toggleFishOilRejected(user);

    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent(/server didn.t accept this change/i);
    expect(notice).not.toHaveTextContent(/will sync|connection|offline|couldn.t reach/i);
    expect(notice).not.toHaveTextContent(/not owned|set_supplement_taken/i);
    expect(screen.getByRole('button', { name: /^Retry$/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Discard$/ })).toBeInTheDocument();
    expect(screen.queryByText(/^Saved$/)).toBeNull();
    expect(queued()[0].status).toBe('rejected');
  });

  it('does not auto-retry a rejected toggle on focus, online or tab resume', async () => {
    const user = userEvent.setup();
    await toggleFishOilRejected(user);
    const calls = db.setSupplementTaken.mock.calls.length;

    act(() => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('online'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(db.setSupplementTaken.mock.calls.length).toBe(calls);
    expect(queued()).toHaveLength(1);
  });

  it('Retry makes a new save attempt for a rejected toggle', async () => {
    const user = userEvent.setup();
    await toggleFishOilRejected(user);
    const calls = db.setSupplementTaken.mock.calls.length;
    db.setSupplementTaken.mockResolvedValue(undefined);

    await user.click(screen.getByRole('button', { name: /^Retry$/ }));

    await waitFor(() => expect(db.setSupplementTaken.mock.calls.length).toBe(calls + 1));
    expect(db.setSupplementTaken).toHaveBeenLastCalledWith('supp-2', TODAY, true, USER);
    await waitFor(() => expect(queued()).toHaveLength(0));
  });

  it.each([
    ['400 not owned', 400, 'P0001', 'Supplement save failed (set_supplement_taken): supplement not owned by caller'],
    ['409 conflict', 409, '23505', 'Supplement save failed (set_supplement_taken): duplicate key value violates unique constraint'],
  ])('a %s answer (with its HTTP status) stays rejected and is not retried on focus', async (_label, status, code, message) => {
    db.setSupplementTaken.mockRejectedValue(Object.assign(new Error(message), { status, code }));
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('switch', { name: /Fish Oil/ }));
    await waitFor(() => expect(queued()).toHaveLength(1));
    expect(queued()[0].status).toBe('rejected');
    expect(await screen.findByRole('alert')).toHaveTextContent(/server didn.t accept this change/i);

    const calls = db.setSupplementTaken.mock.calls.length;
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(db.setSupplementTaken.mock.calls.length).toBe(calls);
    expect(queued()).toHaveLength(1);
  });

  it('Discard removes the rejected toggle and reloads it from the server', async () => {
    const user = userEvent.setup();
    const fishOil = await toggleFishOilRejected(user);
    expect(fishOil).toHaveAttribute('aria-checked', 'true');
    const reads = db.getSupplementLogs.mock.calls.length;

    await user.click(screen.getByRole('button', { name: /^Discard$/ }));

    await waitFor(() => expect(queued()).toHaveLength(0));
    await waitFor(() => expect(db.getSupplementLogs.mock.calls.length).toBeGreaterThan(reads));
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: /Fish Oil/ })).toHaveAttribute('aria-checked', 'false'),
    );
    expect(screen.queryByText(/server didn.t accept/i)).toBeNull();
  });
});

describe('LogSupplements temporary server failures (not rejections)', () => {
  const QUEUE_KEY = `fac-supplement-offline-queue-v1:${USER}`;

  function queued() {
    const raw = localStorage.getItem(QUEUE_KEY);
    return raw ? (JSON.parse(raw) as { supplementId: string; status?: string }[]) : [];
  }

  it.each([
    ['503 HTML gateway page', 503, 'Supplement save failed (set_supplement_taken): <html><body>503 Service Temporarily Unavailable</body></html>'],
    ['429 rate limit', 429, 'Supplement save failed (set_supplement_taken): API rate limit exceeded'],
    ['empty 502', 502, 'Supplement save failed (set_supplement_taken): '],
  ])('%s stays pending with will-sync copy and is retried on focus', async (_label, status, message) => {
    db.setSupplementTaken.mockRejectedValue(Object.assign(new Error(message), { status }));
    const user = userEvent.setup();
    renderPage();
    const fishOil = await screen.findByRole('switch', { name: /Fish Oil/ });
    await user.click(fishOil);
    await waitFor(() => expect(queued()).toHaveLength(1));

    expect(queued()[0].status).not.toBe('rejected');
    expect(fishOil).toHaveAttribute('aria-checked', 'true');
    const notice = await screen.findByText(/saved on this device/i);
    expect(notice).toHaveTextContent(/will sync automatically/i);
    expect(screen.queryByText(/didn.t accept/i)).toBeNull();
    expect(screen.queryByText(/html|set_supplement_taken/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /^Discard$/ })).toBeNull();

    const calls = db.setSupplementTaken.mock.calls.length;
    db.setSupplementTaken.mockResolvedValue(undefined);
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => expect(db.setSupplementTaken.mock.calls.length).toBe(calls + 1));
    expect(db.setSupplementTaken).toHaveBeenLastCalledWith('supp-2', TODAY, true, USER);
    await waitFor(() => expect(queued()).toHaveLength(0));
  });
});
