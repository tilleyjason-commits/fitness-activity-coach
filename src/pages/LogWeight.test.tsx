import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import LogWeight from '~/pages/LogWeight';

const navigateMock = vi.fn();
vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => navigateMock };
});

const AUTH_VALUE = { user: { id: 'u1' } };
vi.mock('~/context/AuthContext', () => ({
  useAuth: () => AUTH_VALUE,
}));

const saveMock = vi.fn();
const dailyLogHook = {
  log: null,
  loading: false,
  saving: false,
  error: null as string | null,
  save: (...a: unknown[]) => saveMock(...a),
  reload: vi.fn(),
};
vi.mock('~/hooks/useDailyLog', () => ({
  useDailyLog: () => dailyLogHook,
}));

const db = {
  getPreferredUnits: vi.fn(),
  getProfile: vi.fn(),
  getRecentWeighIns: vi.fn(),
};
vi.mock('~/lib/db', () => ({
  getPreferredUnits: (...a: unknown[]) => db.getPreferredUnits(...a),
  getProfile: (...a: unknown[]) => db.getProfile(...a),
  getRecentWeighIns: (...a: unknown[]) => db.getRecentWeighIns(...a),
}));

function renderLogWeight() {
  return render(
    <MemoryRouter initialEntries={['/log/weight']}>
      <LogWeight />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  db.getPreferredUnits.mockResolvedValue('us');
  db.getProfile.mockResolvedValue(null);
  db.getRecentWeighIns.mockResolvedValue([]);
  saveMock.mockResolvedValue({ id: 'log-1' });
});

describe('LogWeight range validation (#11)', () => {
  it.each(['0', '69.9', '700.1', '5000'])('rejects out-of-range US weigh-in %s lb', async (bad) => {
    const user = userEvent.setup();
    renderLogWeight();
    await screen.findByLabelText(/weight \(lb\)/i);

    await user.type(screen.getByLabelText(/weight \(lb\)/i), bad);
    await user.click(screen.getByRole('button', { name: /save weigh-in/i }));

    expect(saveMock).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/70.*700.*lb/);
  });

  it.each(['70', '700'])('accepts boundary US weigh-in %s lb', async (ok) => {
    const user = userEvent.setup();
    renderLogWeight();
    await screen.findByLabelText(/weight \(lb\)/i);

    await user.type(screen.getByLabelText(/weight \(lb\)/i), ok);
    await user.click(screen.getByRole('button', { name: /save weigh-in/i }));

    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
  });

  it.each(['31.7', '317.6'])('rejects out-of-range metric weigh-in %s kg', async (bad) => {
    db.getPreferredUnits.mockResolvedValue('metric');
    const user = userEvent.setup();
    renderLogWeight();
    const input = await screen.findByLabelText(/weight \(kg\)/i);

    await user.type(input, bad);
    await user.click(screen.getByRole('button', { name: /save weigh-in/i }));

    expect(saveMock).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/31\.8.*317\.5.*kg/);
  });

  it.each(['31.8', '317.5'])('accepts boundary metric weigh-in %s kg', async (ok) => {
    db.getPreferredUnits.mockResolvedValue('metric');
    const user = userEvent.setup();
    renderLogWeight();
    const input = await screen.findByLabelText(/weight \(kg\)/i);

    await user.type(input, ok);
    await user.click(screen.getByRole('button', { name: /save weigh-in/i }));

    await waitFor(() => expect(saveMock).toHaveBeenCalledTimes(1));
  });
});
