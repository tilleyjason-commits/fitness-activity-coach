import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import LogSleep from '~/pages/LogSleep';
import LogSubjective from '~/pages/LogSubjective';
import LogWeight from '~/pages/LogWeight';
import type { DailyLog } from '~/lib/types';

/**
 * These forms write into a row that holds other fields. A save must carry only
 * what the user edited, so a failed (or stale) read can never null out values
 * the form did not show. Real useDailyLog and queue, synthetic database.
 */

const navigateMock = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => navigateMock,
}));

const AUTH_VALUE = { user: { id: 'u1' } };
vi.mock('~/context/AuthContext', () => ({ useAuth: () => AUTH_VALUE }));

const db = {
  getDailyLog: vi.fn(),
  upsertDailyLog: vi.fn(),
  getPreferredUnits: vi.fn(),
  getProfile: vi.fn(),
  getRecentWeighIns: vi.fn(),
};
vi.mock('~/lib/db', () => ({
  getDailyLog: (...a: unknown[]) => db.getDailyLog(...a),
  upsertDailyLog: (...a: unknown[]) => db.upsertDailyLog(...a),
  getPreferredUnits: (...a: unknown[]) => db.getPreferredUnits(...a),
  getProfile: (...a: unknown[]) => db.getProfile(...a),
  getRecentWeighIns: (...a: unknown[]) => db.getRecentWeighIns(...a),
}));

function savedRow(overrides: Partial<DailyLog> = {}): DailyLog {
  return {
    id: 'log-1',
    user_id: 'u1',
    log_date: '2026-12-21',
    weekly_weight_lb: 180,
    weekly_waist_inches: 34,
    bedtime: '22:30:00',
    waketime: '06:00:00',
    sleep_quality: 4,
    early_wake: true,
    last_caffeine_time: '13:00:00',
    last_screen_time: '21:30:00',
    energy_score: 4,
    stress_score: 2,
    hunger_score: 3,
    notes: 'keep me',
    ...overrides,
  } as DailyLog;
}

/** The patch sent to the database, without the row key fields. */
function sentPatch(): Record<string, unknown> {
  expect(db.upsertDailyLog).toHaveBeenCalledTimes(1);
  const patch = { ...(db.upsertDailyLog.mock.calls[0][0] as Record<string, unknown>) };
  for (const key of ['user_id', 'log_date', 'day_of_week']) delete patch[key];
  return patch;
}

const show = (page: JSX.Element) => render(<MemoryRouter>{page}</MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  db.getPreferredUnits.mockResolvedValue('us');
  db.getProfile.mockResolvedValue(null);
  db.getRecentWeighIns.mockResolvedValue([]);
  db.upsertDailyLog.mockImplementation(async (row: Partial<DailyLog>) => savedRow(row));
});

describe('after a failed read', () => {
  beforeEach(() => {
    db.getDailyLog.mockRejectedValue(new Error('TypeError: Failed to fetch'));
  });

  it('weigh-in: a waist-only save does not touch the stored weight', async () => {
    const user = userEvent.setup();
    show(<LogWeight />);
    await screen.findByRole('alert');
    await user.type(screen.getByLabelText(/waist/i), '33');
    await user.click(screen.getByRole('button', { name: /save weigh-in/i }));
    await waitFor(() => expect(db.upsertDailyLog).toHaveBeenCalled());
    expect(sentPatch()).toEqual({ weekly_waist_inches: 33 });
  });

  it('sleep: rating quality does not clear times, caffeine or early waking', async () => {
    const user = userEvent.setup();
    show(<LogSleep />);
    await screen.findByRole('alert');
    await user.click(screen.getByRole('radio', { name: /3 of 5/i }));
    await user.click(screen.getByRole('button', { name: /save sleep/i }));
    await waitFor(() => expect(db.upsertDailyLog).toHaveBeenCalled());
    expect(sentPatch()).toEqual({ sleep_quality: 3 });
  });

  it('check-in: a note does not clear the scores', async () => {
    const user = userEvent.setup();
    show(<LogSubjective />);
    await screen.findByRole('alert');
    await user.type(screen.getByLabelText(/notes/i), 'tired');
    await user.click(screen.getByRole('button', { name: /save check-in/i }));
    await waitFor(() => expect(db.upsertDailyLog).toHaveBeenCalled());
    expect(sentPatch()).toEqual({ notes: 'tired' });
  });

  it.each([
    ['weigh-in', <LogWeight key="w" />, /save weigh-in/i],
    ['sleep', <LogSleep key="s" />, /save sleep/i],
    ['check-in', <LogSubjective key="c" />, /save check-in/i],
  ])('%s: an untouched form writes nothing and does not look saved', async (_name, page, button) => {
    const user = userEvent.setup();
    show(page);
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: button }));
    expect(await screen.findByText(/nothing to save yet/i)).toBeInTheDocument();
    expect(db.upsertDailyLog).not.toHaveBeenCalled();
    expect(navigateMock).not.toHaveBeenCalled();
  });

  it('offers Retry, and a successful retry fills the untouched fields but keeps the edit', async () => {
    const user = userEvent.setup();
    show(<LogWeight />);
    await screen.findByRole('alert');
    await user.type(screen.getByLabelText(/waist/i), '33');
    db.getDailyLog.mockResolvedValue(savedRow());
    await user.click(screen.getByRole('button', { name: /retry/i }));
    await waitFor(() => expect(screen.getByLabelText(/weight \(lb\)/i)).toHaveValue(180));
    expect(screen.getByLabelText(/waist/i)).toHaveValue(33);
  });
});

describe('with the row loaded', () => {
  beforeEach(() => {
    db.getDailyLog.mockResolvedValue(savedRow());
  });

  it('clearing a field on purpose still clears it', async () => {
    const user = userEvent.setup();
    show(<LogSubjective />);
    const notes = await screen.findByLabelText(/notes/i);
    await waitFor(() => expect(notes).toHaveValue('keep me'));
    await user.clear(notes);
    await user.click(screen.getByRole('button', { name: /save check-in/i }));
    await waitFor(() => expect(db.upsertDailyLog).toHaveBeenCalled());
    expect(sentPatch()).toEqual({ notes: null });
  });

  it('clearing last caffeine also clears the derived cutoff flag', async () => {
    const user = userEvent.setup();
    show(<LogSleep />);
    const caffeine = await screen.findByLabelText(/last caffeine/i);
    await waitFor(() => expect(caffeine).toHaveValue('13:00'));
    await user.clear(caffeine);
    await user.click(screen.getByRole('button', { name: /save sleep/i }));
    await waitFor(() => expect(db.upsertDailyLog).toHaveBeenCalled());
    expect(sentPatch()).toEqual({ last_caffeine_time: null, caffeine_cutoff_respected: null });
  });

  it('a metric waist edit does not resend a rounded weight', async () => {
    db.getPreferredUnits.mockResolvedValue('metric');
    const user = userEvent.setup();
    show(<LogWeight />);
    const waist = await screen.findByLabelText(/waist \(cm\)/i);
    await waitFor(() => expect(screen.getByLabelText(/weight \(kg\)/i)).toHaveValue(81.6));
    await user.clear(waist);
    await user.type(waist, '85');
    await user.click(screen.getByRole('button', { name: /save weigh-in/i }));
    await waitFor(() => expect(db.upsertDailyLog).toHaveBeenCalled());
    expect(sentPatch()).not.toHaveProperty('weekly_weight_lb');
  });

  it('saving with no edits just goes home', async () => {
    const user = userEvent.setup();
    show(<LogWeight />);
    await waitFor(() => expect(screen.getByLabelText(/weight \(lb\)/i)).toHaveValue(180));
    await user.click(screen.getByRole('button', { name: /save weigh-in/i }));
    await waitFor(() => expect(navigateMock).toHaveBeenCalledWith('/'));
    expect(db.upsertDailyLog).not.toHaveBeenCalled();
  });
});
