import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import SetupWizard from '~/pages/SetupWizard';

/**
 * Regression: the wizard used to call navigate('/') even when the profile save
 * failed, silently dropping the user's onboarding data. It must navigate only
 * after a successful save, and on failure keep the entered values on screen
 * with an accessible, retryable error.
 */

const navigateMock = vi.fn();

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => navigateMock };
});

const upsertProfileMock = vi.fn();
const savePreferredUnitsMock = vi.fn();
const getProfileMock = vi.fn();
vi.mock('~/lib/db', () => ({
  getProfile: (...args: unknown[]) => getProfileMock(...args),
  upsertProfile: (...args: unknown[]) => upsertProfileMock(...args),
  savePreferredUnits: (...args: unknown[]) => savePreferredUnitsMock(...args),
}));

vi.mock('~/lib/access', () => ({
  getMyAccess: () => Promise.resolve({ status: 'approved', isAdmin: false }),
}));

vi.mock('~/context/AuthContext', () => ({
  useAuth: () => ({
    user: { id: 'user-abc' },
    session: null,
    loading: false,
    signIn: vi.fn(),
    signUp: vi.fn(),
    signOut: vi.fn(),
  }),
}));

async function fillWizardToFinish() {
  const user = userEvent.setup();
  render(
    <MemoryRouter
      initialEntries={['/setup']}
    >
      <SetupWizard />
    </MemoryRouter>,
  );

  await user.type(screen.getByLabelText(/age/i), '40');
  await user.type(screen.getByLabelText(/height/i), '72');
  await user.click(screen.getByRole('button', { name: /continue/i }));

  await user.type(screen.getByLabelText(/current weight/i), '210');
  await user.type(screen.getByLabelText(/body fat/i), '24');
  await user.click(screen.getByRole('button', { name: /continue/i }));

  return user;
}

describe('SetupWizard training_time mapping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getProfileMock.mockResolvedValue(null);
    savePreferredUnitsMock.mockResolvedValue(undefined);
  });

  // The wizard's coarse choice must save a representative HH:MM — Settings
  // and resolveMealTiming treat training_time as a time, and 'Morning' used
  // to corrupt both ("Morni" in the time input, broken meal-slot hints).
  it.each([
    ['Morning', '07:00'],
    ['Midday', '11:00'],
    ['Afternoon', '15:00'],
    ['Evening', '18:00'],
  ])('saves %s as %s', async (choice, expected) => {
    upsertProfileMock.mockResolvedValue({ id: 'user-abc', user_id: 'user-abc' });
    const user = userEvent.setup();
    render(
      <MemoryRouter
        initialEntries={['/setup']}
      >
        <SetupWizard />
      </MemoryRouter>,
    );

    await user.type(screen.getByLabelText(/age/i), '40');
    await user.type(screen.getByLabelText(/height/i), '72');
    await user.selectOptions(screen.getByLabelText(/i usually train/i), choice);
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByLabelText(/current weight/i), '210');
    await user.type(screen.getByLabelText(/body fat/i), '24');
    await user.click(screen.getByRole('button', { name: /continue/i }));

    // The summary keeps the human label, not the raw time.
    expect(screen.getByText(choice)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /start first log/i }));
    const payload = upsertProfileMock.mock.calls[0][0] as Record<string, unknown>;
    expect(payload.training_time).toBe(expected);
  });
});

describe('SetupWizard save behavior', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getProfileMock.mockResolvedValue(null);
    savePreferredUnitsMock.mockResolvedValue(undefined);
  });

  it('navigates home only after a successful save', async () => {
    upsertProfileMock.mockResolvedValue({ id: 'user-abc', user_id: 'user-abc' });
    const user = await fillWizardToFinish();

    await user.click(screen.getByRole('button', { name: /start first log/i }));

    expect(upsertProfileMock).toHaveBeenCalledTimes(1);
    const payload = upsertProfileMock.mock.calls[0][0] as Record<string, unknown>;
    expect(payload.id).toBe('user-abc');
    expect(payload.user_id).toBe('user-abc');
    expect(payload.age).toBe(40);
    expect(payload.height_cm).toBe(182.9);
    expect(navigateMock).toHaveBeenCalledWith('/macros');
  });

  it('stays on the wizard with an accessible retryable error when the save fails', async () => {
    upsertProfileMock.mockRejectedValue(new Error('null value in column "user_id"'));
    const user = await fillWizardToFinish();

    await user.click(screen.getByRole('button', { name: /start first log/i }));

    // Must NOT leave the page on failure.
    expect(navigateMock).not.toHaveBeenCalled();

    // Accessible error the user can act on.
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/user_id|failed|save/i);

    // Entered values are preserved (summary still shows them).
    expect(screen.getByText('210 lb')).toBeInTheDocument();
    expect(screen.getByText('24%')).toBeInTheDocument();

    // Retry succeeds and only then navigates.
    upsertProfileMock.mockResolvedValue({ id: 'user-abc', user_id: 'user-abc' });
    await user.click(screen.getByRole('button', { name: /start first log/i }));
    expect(upsertProfileMock).toHaveBeenCalledTimes(2);
    expect(navigateMock).toHaveBeenCalledWith('/macros');
  });
});

describe('SetupWizard unit toggle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getProfileMock.mockResolvedValue(null);
    savePreferredUnitsMock.mockResolvedValue(undefined);
  });

  it('converts what was already typed instead of reinterpreting the digits', async () => {
    upsertProfileMock.mockResolvedValue({ id: 'user-abc', user_id: 'user-abc' });
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/setup']}>
        <SetupWizard />
      </MemoryRouter>,
    );
    await user.type(screen.getByLabelText(/age/i), '40');
    await user.type(screen.getByLabelText(/height/i), '72');
    await user.click(screen.getByRole('button', { name: /metric/i }));
    expect(screen.getByLabelText(/height/i)).toHaveValue(182.9);
    await user.click(screen.getByRole('button', { name: /^us/i }));
    expect(screen.getByLabelText(/height/i)).toHaveValue(72);
  });

  it('stores canonical values and the chosen unit system after toggling mid-entry', async () => {
    upsertProfileMock.mockResolvedValue({ id: 'user-abc', user_id: 'user-abc' });
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/setup']}>
        <SetupWizard />
      </MemoryRouter>,
    );
    await user.type(screen.getByLabelText(/age/i), '40');
    await user.type(screen.getByLabelText(/height/i), '72');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.type(screen.getByLabelText(/current weight/i), '200');
    await user.click(screen.getByRole('button', { name: /metric/i }));
    expect(screen.getByLabelText(/current weight/i)).toHaveValue(90.7);
    await user.type(screen.getByLabelText(/body fat/i), '24');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    await user.click(screen.getByRole('button', { name: /start first log/i }));
    const payload = upsertProfileMock.mock.calls[0][0] as Record<string, unknown>;
    expect(payload.height_cm).toBe(182.9);
    expect(payload.weight_lb).toBe(200);
    expect(savePreferredUnitsMock).toHaveBeenCalledWith('user-abc', 'metric');
  });
});

describe('SetupWizard on an already-complete profile', () => {
  it('redirects home instead of letting the profile be overwritten', async () => {
    getProfileMock.mockResolvedValue({ id: 'user-abc', user_id: 'user-abc', age: 40, height_cm: 182.9 });
    render(
      <MemoryRouter initialEntries={['/setup']}>
        <Routes>
          <Route path="/setup" element={<SetupWizard />} />
          <Route path="/" element={<p>home screen</p>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('home screen')).toBeInTheDocument();
  });
});

describe('SetupWizard shared range validation (#11)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getProfileMock.mockResolvedValue(null);
    savePreferredUnitsMock.mockResolvedValue(undefined);
    upsertProfileMock.mockResolvedValue({ id: 'user-abc', user_id: 'user-abc' });
  });

  it('rejects upper/lower out-of-range values across all three steps in US mode', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/setup']}>
        <SetupWizard />
      </MemoryRouter>,
    );

    // Step 1: out of bounds age (12), height (98.5 in), training years (81)
    await user.type(screen.getByLabelText(/age/i), '12');
    await user.type(screen.getByLabelText(/height/i), '98.5');
    await user.type(screen.getByLabelText(/training experience/i), '81');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    const step1Alerts = screen.getAllByRole('alert').map((a) => a.textContent).join(' | ');
    expect(step1Alerts).toMatch(/13.*100/);
    expect(step1Alerts).toMatch(/39\.4.*98\.4.*in/);
    expect(step1Alerts).toMatch(/0.*80/);

    // Fix Step 1 to valid lower/upper boundaries
    await user.clear(screen.getByLabelText(/age/i));
    await user.type(screen.getByLabelText(/age/i), '13');
    await user.clear(screen.getByLabelText(/height/i));
    await user.type(screen.getByLabelText(/height/i), '39.4');
    await user.clear(screen.getByLabelText(/training experience/i));
    await user.type(screen.getByLabelText(/training experience/i), '80');
    await user.click(screen.getByRole('button', { name: /continue/i }));

    // Step 2: out of bounds weight (701) and body fat (2)
    await user.type(screen.getByLabelText(/current weight/i), '701');
    await user.type(screen.getByLabelText(/body fat/i), '2');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    const step2Alerts = screen.getAllByRole('alert').map((a) => a.textContent).join(' | ');
    expect(step2Alerts).toMatch(/70.*700.*lb/);
    expect(step2Alerts).toMatch(/3.*70%/);

    // Fix Step 2 to valid boundaries
    await user.clear(screen.getByLabelText(/current weight/i));
    await user.type(screen.getByLabelText(/current weight/i), '70');
    await user.clear(screen.getByLabelText(/body fat/i));
    await user.type(screen.getByLabelText(/body fat/i), '70');
    await user.click(screen.getByRole('button', { name: /continue/i }));

    // Step 3: out of bounds goal weight (5000) and goal body fat (71)
    await user.type(screen.getByLabelText(/goal weight/i), '5000');
    await user.type(screen.getByLabelText(/goal body fat/i), '71');
    await user.click(screen.getByRole('button', { name: /start first log/i }));
    expect(upsertProfileMock).not.toHaveBeenCalled();
    const step3Alerts = screen.getAllByRole('alert').map((a) => a.textContent).join(' | ');
    expect(step3Alerts).toMatch(/70.*700.*lb/);
    expect(step3Alerts).toMatch(/3.*70%/);

    // Fix Step 3 and finish
    await user.clear(screen.getByLabelText(/goal weight/i));
    await user.type(screen.getByLabelText(/goal weight/i), '700');
    await user.clear(screen.getByLabelText(/goal body fat/i));
    await user.type(screen.getByLabelText(/goal body fat/i), '3');
    await user.click(screen.getByRole('button', { name: /start first log/i }));
    expect(upsertProfileMock).toHaveBeenCalledTimes(1);
  });

  it('validates metric bounds in metric mode', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/setup']}>
        <SetupWizard />
      </MemoryRouter>,
    );
    await user.click(screen.getByRole('button', { name: /metric/i }));
    await user.type(screen.getByLabelText(/age/i), '100');
    await user.type(screen.getByLabelText(/height/i), '251');
    await user.click(screen.getByRole('button', { name: /continue/i }));
    expect(screen.getByRole('alert')).toHaveTextContent(/100.*250.*cm/);
  });
});
