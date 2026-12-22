import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import Settings from '~/pages/Settings';
import type { Profile } from '~/lib/types';

const AUTH_VALUE = {
  user: { id: 'user-1', email: 'athlete@example.com' },
  signOut: vi.fn(),
};
vi.mock('~/context/AuthContext', () => ({
  useAuth: () => AUTH_VALUE,
}));

const db = {
  getProfile: vi.fn(),
  getPreferredUnits: vi.fn(),
  savePreferredUnits: vi.fn(),
  upsertProfile: vi.fn(),
};
vi.mock('~/lib/db', () => ({
  getProfile: (...a: unknown[]) => db.getProfile(...a),
  getPreferredUnits: (...a: unknown[]) => db.getPreferredUnits(...a),
  savePreferredUnits: (...a: unknown[]) => db.savePreferredUnits(...a),
  upsertProfile: (...a: unknown[]) => db.upsertProfile(...a),
}));

function makeProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    id: 'user-1',
    user_id: 'user-1',
    age: 35,
    height_cm: 180,
    weight_lb: 180,
    bodyfat_pct: 20,
    goal_bodyfat_pct: 15,
    goal_weight_lb: 170,
    training_years: 3,
    training_time: '09:00',
    coaching_flags: [],
    ...overrides,
  };
}

function renderSettings() {
  return render(
    <MemoryRouter>
      <Settings />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  db.getProfile.mockResolvedValue(makeProfile());
  db.getPreferredUnits.mockResolvedValue('us');
  db.savePreferredUnits.mockResolvedValue(undefined);
  db.upsertProfile.mockImplementation(async (p: Profile) => p);
});

describe('Settings body metric range validation (#11)', () => {
  it('blocks saving out-of-range metrics in US mode and shows inline alerts', async () => {
    const user = userEvent.setup();
    renderSettings();
    await screen.findByDisplayValue('35');

    const age = screen.getByLabelText(/^age$/i);
    await user.clear(age);
    await user.type(age, '500');

    const height = screen.getByLabelText(/^height/i);
    await user.clear(height);
    await user.type(height, '400');

    const weight = screen.getByLabelText(/^weight/i);
    await user.clear(weight);
    await user.type(weight, '5000');

    const bodyfat = screen.getByLabelText(/^body fat/i);
    await user.clear(bodyfat);
    await user.type(bodyfat, '2');

    const goalWeight = screen.getByLabelText(/^goal weight/i);
    await user.clear(goalWeight);
    await user.type(goalWeight, '69');

    const goalBf = screen.getByLabelText(/^goal body fat/i);
    await user.clear(goalBf);
    await user.type(goalBf, '71');

    const years = screen.getByLabelText(/^training years/i);
    await user.clear(years);
    await user.type(years, '81');

    await user.click(screen.getByRole('button', { name: /save profile/i }));

    expect(db.upsertProfile).not.toHaveBeenCalled();
    const alerts = screen.getAllByRole('alert');
    expect(alerts.map((a) => a.textContent).join(' | ')).toMatch(/13.*100/);
    expect(alerts.map((a) => a.textContent).join(' | ')).toMatch(/39\.4.*98\.4.*in/);
    expect(alerts.map((a) => a.textContent).join(' | ')).toMatch(/70.*700.*lb/);
    expect(alerts.map((a) => a.textContent).join(' | ')).toMatch(/3.*70%/);
    expect(alerts.map((a) => a.textContent).join(' | ')).toMatch(/0.*80/);
  });

  it('validates metric display bounds after conversion and accepts exact boundaries', async () => {
    db.getPreferredUnits.mockResolvedValue('metric');
    db.getProfile.mockResolvedValue(
      makeProfile({
        age: 13,
        height_cm: 100,
        weight_lb: 70,
        bodyfat_pct: 3,
        goal_weight_lb: 700,
        goal_bodyfat_pct: 70,
        training_years: 0,
      }),
    );
    const user = userEvent.setup();
    renderSettings();
    await screen.findByDisplayValue('13');

    // Out-of-bounds in metric: 99 cm and 31.7 kg should fail.
    const height = screen.getByLabelText(/height \(cm\)/i);
    await user.clear(height);
    await user.type(height, '99');
    const weight = screen.getByLabelText(/^weight \(kg\)/i);
    await user.clear(weight);
    await user.type(weight, '31.7');
    await user.click(screen.getByRole('button', { name: /save profile/i }));
    expect(db.upsertProfile).not.toHaveBeenCalled();
    expect(screen.getAllByRole('alert').map((a) => a.textContent).join(' | ')).toMatch(/100.*250.*cm/);
    expect(screen.getAllByRole('alert').map((a) => a.textContent).join(' | ')).toMatch(/31\.8.*317\.5.*kg/);

    // Exact metric boundaries pass.
    await user.clear(height);
    await user.type(height, '250');
    await user.clear(weight);
    await user.type(weight, '317.5');
    await user.click(screen.getByRole('button', { name: /save profile/i }));
    await waitFor(() => expect(db.upsertProfile).toHaveBeenCalledTimes(1));
  });
});

describe('Settings coaching habit toggles (#12b)', () => {
  it('renders three habit switches when coaching_flags column is present and saves them', async () => {
    const user = userEvent.setup();
    renderSettings();
    await screen.findByDisplayValue('35');

    const form = screen.getByRole('form', { name: /profile editor/i });
    const casein = within(form).getByRole('switch', { name: /casein/i });
    const snack = within(form).getByRole('switch', { name: /3pm snack/i });
    const caffeine = within(form).getByRole('switch', { name: /caffeine cutoff/i });
    expect(casein).toHaveAttribute('aria-checked', 'false');
    expect(snack).toHaveAttribute('aria-checked', 'false');
    expect(caffeine).toHaveAttribute('aria-checked', 'false');

    await user.click(casein);
    await user.click(snack);
    await user.click(caffeine);
    await user.click(within(form).getByRole('button', { name: /save profile/i }));

    await waitFor(() => expect(db.upsertProfile).toHaveBeenCalledTimes(1));
    const saved = db.upsertProfile.mock.calls[0][0] as Profile;
    expect(saved.coaching_flags?.sort()).toEqual([
      'habit_caffeine_cutoff',
      'habit_casein',
      'habit_snack_3pm',
    ]);
  });

  it('hides all coaching toggles when loaded profile row lacks coaching_flags', async () => {
    const legacy = makeProfile();
    delete legacy.coaching_flags;
    db.getProfile.mockResolvedValue(legacy);
    renderSettings();
    await screen.findByDisplayValue('35');

    const form = screen.getByRole('form', { name: /profile editor/i });
    expect(within(form).queryByRole('switch', { name: /casein/i })).not.toBeInTheDocument();
    expect(within(form).queryByRole('switch', { name: /3pm snack/i })).not.toBeInTheDocument();
    expect(within(form).queryByRole('switch', { name: /caffeine cutoff/i })).not.toBeInTheDocument();
  });
});

describe('Settings quirks and live regions (#21, #24)', () => {
  it('saves NULL when Training time is cleared and keeps blank when loaded as NULL', async () => {
    const user = userEvent.setup();
    renderSettings();
    await screen.findByDisplayValue('35');

    const timeInput = screen.getByLabelText(/^training time$/i);
    expect(timeInput).toHaveValue('09:00');
    await user.clear(timeInput);
    expect(timeInput).toHaveValue('');

    await user.click(screen.getByRole('button', { name: /save profile/i }));
    await waitFor(() => expect(db.upsertProfile).toHaveBeenCalledTimes(1));
    expect((db.upsertProfile.mock.calls[0][0] as Profile).training_time).toBeNull();
  });

  it('displays blank Training time after reload when stored as NULL', async () => {
    db.getProfile.mockResolvedValue(makeProfile({ training_time: null }));
    renderSettings();
    await screen.findByDisplayValue('35');

    expect(screen.getByLabelText(/^training time$/i)).toHaveValue('');
  });

  it('persists units immediately on toggle, converts unsaved inputs, and announces status', async () => {
    const user = userEvent.setup();
    renderSettings();
    await screen.findByDisplayValue('35');

    const weight = screen.getByLabelText(/^weight/i);
    await user.clear(weight);
    await user.type(weight, '200');

    await user.click(screen.getByRole('button', { name: /metric/i }));

    await waitFor(() => expect(db.savePreferredUnits).toHaveBeenCalledWith('user-1', 'metric'));
    expect(screen.getByLabelText(/^weight \(kg\)/i)).toHaveValue(90.7);
    await waitFor(() => expect(unitsStatus()).toHaveTextContent(/unit preference saved/i));
  });

  it('shows an alert if saving units on toggle fails', async () => {
    db.savePreferredUnits.mockRejectedValueOnce(new Error('network down'));
    const user = userEvent.setup();
    renderSettings();
    await screen.findByDisplayValue('35');

    await user.click(screen.getByRole('button', { name: /metric/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/network down|units/i);
  });

  it('announces "Profile updated." inside a role="status" live region (#24)', async () => {
    const user = userEvent.setup();
    renderSettings();
    await screen.findByDisplayValue('35');

    await user.click(screen.getByRole('button', { name: /save profile/i }));

    await waitFor(() => expect(profileStatus()).toHaveTextContent(/profile updated/i));
  });

  it('announces save errors inside role="alert" (characterization control)', async () => {
    db.upsertProfile.mockRejectedValueOnce(new Error('save exploded'));
    const user = userEvent.setup();
    renderSettings();
    await screen.findByDisplayValue('35');

    await user.click(screen.getByRole('button', { name: /save profile/i }));

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/save exploded/i);
  });
});

function unitsStatus(): HTMLElement {
  return screen.getByRole('status', { name: /units save status/i });
}

function profileStatus(): HTMLElement {
  return screen.getByRole('status', { name: /profile save status/i });
}

describe('Settings review suggestions', () => {
  it('serializes quick unit toggles so saves cannot finish out of order (#6)', async () => {
    let releaseFirst!: () => void;
    db.savePreferredUnits
      .mockImplementationOnce(() => new Promise<void>((resolve) => { releaseFirst = resolve; }))
      .mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderSettings();
    await screen.findByDisplayValue('35');

    await user.click(screen.getByRole('button', { name: /metric/i }));
    await user.click(screen.getByRole('button', { name: /^us/i }));
    // The second save waits for the first one in flight.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(db.savePreferredUnits).toHaveBeenCalledTimes(1);
    expect(db.savePreferredUnits).toHaveBeenLastCalledWith('user-1', 'metric');

    releaseFirst();
    await waitFor(() => expect(db.savePreferredUnits).toHaveBeenCalledTimes(2));
    expect(db.savePreferredUnits.mock.calls.map((c) => c[1])).toEqual(['metric', 'us']);
  });

  it('keeps persistent, initially empty status regions and never nests an alert in a live region (#7)', async () => {
    const user = userEvent.setup();
    renderSettings();
    await screen.findByDisplayValue('35');

    const units = unitsStatus();
    const profileRegion = profileStatus();
    expect(units).toHaveAttribute('role', 'status');
    expect(profileRegion).toHaveAttribute('role', 'status');
    expect(units).toBeEmptyDOMElement();
    expect(profileRegion).toBeEmptyDOMElement();

    await user.click(screen.getByRole('button', { name: /metric/i }));
    await waitFor(() => expect(unitsStatus()).toHaveTextContent(/unit preference saved/i));
    expect(unitsStatus()).toBe(units);

    db.upsertProfile.mockRejectedValueOnce(new Error('save exploded'));
    await user.click(screen.getByRole('button', { name: /save profile/i }));
    const alert = await screen.findByRole('alert');
    expect(alert.closest('[aria-live]')).toBeNull();

    await user.click(screen.getByRole('button', { name: /save profile/i }));
    await waitFor(() => expect(profileStatus()).toHaveTextContent(/profile updated/i));
    expect(profileStatus()).toBe(profileRegion);
  });

  it('round-trips untouched canonical values across unit toggles without drift (#8)', async () => {
    const user = userEvent.setup();
    renderSettings();
    await screen.findByDisplayValue('35');

    await user.click(screen.getByRole('button', { name: /metric/i }));
    expect(screen.getByLabelText(/^weight \(kg\)/i)).toHaveValue(81.6);
    await user.click(screen.getByRole('button', { name: /^us/i }));
    expect(screen.getByLabelText(/^weight \(lb\)/i)).toHaveValue(180);
    expect(screen.getByLabelText(/^goal weight \(lb\)/i)).toHaveValue(170);

    await user.click(screen.getByRole('button', { name: /metric/i }));
    await user.click(screen.getByRole('button', { name: /save profile/i }));
    await waitFor(() => expect(db.upsertProfile).toHaveBeenCalledTimes(1));
    const saved = db.upsertProfile.mock.calls[0][0] as Profile;
    expect(saved.weight_lb).toBe(180);
    expect(saved.goal_weight_lb).toBe(170);
    expect(saved.height_cm).toBe(180);
  });

  it('still converts a typed-but-unsaved value when toggling units (#8 control)', async () => {
    const user = userEvent.setup();
    renderSettings();
    await screen.findByDisplayValue('35');

    const weight = screen.getByLabelText(/^weight/i);
    await user.clear(weight);
    await user.type(weight, '90');
    await user.click(screen.getByRole('button', { name: /^us/i }));
    await user.click(screen.getByRole('button', { name: /metric/i }));
    await user.click(screen.getByRole('button', { name: /save profile/i }));
    await waitFor(() => expect(db.upsertProfile).toHaveBeenCalledTimes(1));
    // 90 lb typed in US mode, toggled to metric (40.8 kg), saved as ~90 lb.
    expect((db.upsertProfile.mock.calls[0][0] as Profile).weight_lb).toBeCloseTo(90, 0);
  });

  it('rejects a decimal age with an inline error and does not save (#9)', async () => {
    const user = userEvent.setup();
    renderSettings();
    await screen.findByDisplayValue('35');

    const age = screen.getByLabelText(/^age$/i);
    await user.clear(age);
    await user.type(age, '35.5');
    await user.click(screen.getByRole('button', { name: /save profile/i }));

    expect(db.upsertProfile).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/whole number/i);
  });
});

describe('Settings when the profile cannot be loaded', () => {
  it.each([
    ['units', db.getPreferredUnits],
    ['profile', db.getProfile],
  ])('offers Retry instead of a blank editor when the %s read fails', async (_name, read) => {
    const working = read.getMockImplementation();
    read.mockRejectedValue(new Error('TypeError: Failed to fetch'));
    const user = userEvent.setup();
    renderSettings();

    const retry = await screen.findByRole('button', { name: /retry/i });
    expect(screen.queryByRole('button', { name: /save profile/i })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^age$/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no profile yet/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/failed to fetch/i)).not.toBeInTheDocument();
    // The rest of the page stays usable.
    expect(screen.getByRole('button', { name: 'Log out' })).toBeInTheDocument();

    read.mockImplementation(working!);
    await user.click(retry);
    await waitFor(() => expect(screen.getByLabelText(/^age$/i)).toHaveValue(35));
    expect(screen.getByRole('button', { name: /save profile/i })).toBeEnabled();
    expect(db.upsertProfile).not.toHaveBeenCalled();
  });
});
