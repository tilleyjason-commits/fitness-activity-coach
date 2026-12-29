import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Login from '~/pages/Login';

const auth = {
  user: null as { id: string } | null,
  loading: false,
  passwordRecovery: false,
  signIn: vi.fn(),
  signUp: vi.fn(),
  verifySignupCode: vi.fn(),
  resendSignupCode: vi.fn(),
  resetPassword: vi.fn(),
  verifyRecoveryCode: vi.fn(),
};

vi.mock('~/context/AuthContext', () => ({ useAuth: () => auth }));
vi.mock('~/lib/supabase', () => ({ isSupabaseConfigured: true }));

beforeEach(() => {
  vi.resetAllMocks();
  auth.user = null;
  auth.passwordRecovery = false;
});

function renderLogin() {
  return render(
    <MemoryRouter initialEntries={['/login']}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/" element={<p>home</p>} />
        <Route path="/reset-password" element={<p>new password form</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

const button = (name: RegExp) => screen.getByRole('button', { name });
const codeField = () => screen.getByLabelText(/^code/i);

async function signUpNeedingCode() {
  auth.signUp.mockResolvedValue({ error: null, needsConfirmation: true });
  const user = userEvent.setup();
  renderLogin();
  await user.click(button(/create an account/i));
  await user.type(screen.getByLabelText(/^email$/i), 'new@example.com');
  await user.type(screen.getByLabelText(/^password$/i), 'long-enough');
  await user.click(button(/^create account$/i));
  await screen.findByLabelText(/^code/i);
  return user;
}

async function requestReset() {
  auth.resetPassword.mockResolvedValue(null);
  const user = userEvent.setup();
  renderLogin();
  await user.click(button(/forgot your password/i));
  await user.type(screen.getByLabelText(/^email$/i), 'me@example.com');
  await user.click(button(/^send reset code$/i));
  await screen.findByLabelText(/^code/i);
  return user;
}

describe('confirming a new account with a code', () => {
  it('asks for the code after sign-up and verifies it', async () => {
    auth.verifySignupCode.mockResolvedValue(null);
    const user = await signUpNeedingCode();
    expect(screen.queryByLabelText(/^password$/i)).not.toBeInTheDocument();
    await user.type(codeField(), '12345678');
    await user.click(button(/^confirm account$/i));
    expect(auth.verifySignupCode).toHaveBeenCalledWith('new@example.com', '12345678');
  });

  it('does not claim an account was created, because the address may already have one', async () => {
    await signUpNeedingCode();
    expect(screen.queryByText(/account created|we emailed you/i)).not.toBeInTheDocument();
    expect(screen.getByText(/already have an account with this email/i)).toBeInTheDocument();
  });

  it('accepts a code pasted with spaces or dashes', async () => {
    auth.verifySignupCode.mockResolvedValue(null);
    const user = await signUpNeedingCode();
    await user.click(codeField());
    await user.paste(' 1234-5678 ');
    await user.click(button(/^confirm account$/i));
    expect(auth.verifySignupCode).toHaveBeenCalledWith('new@example.com', '12345678');
  });

  it.each(['1234567', '123456789', '1234abcd'])('refuses %s without asking the server', async (value) => {
    const user = await signUpNeedingCode();
    await user.type(codeField(), value);
    await user.click(button(/^confirm account$/i));
    expect(await screen.findByRole('alert')).toHaveTextContent(/8-digit code/i);
    expect(auth.verifySignupCode).not.toHaveBeenCalled();
  });

  it('keeps the code step open when the code is refused', async () => {
    auth.verifySignupCode.mockResolvedValue('That code is wrong or has expired.');
    const user = await signUpNeedingCode();
    await user.type(codeField(), '12345678');
    await user.click(button(/^confirm account$/i));
    expect(await screen.findByRole('alert')).toHaveTextContent(/wrong or has expired/i);
    expect(codeField()).toBeInTheDocument();
  });

  it('sends a new sign-up code, not a reset', async () => {
    auth.resendSignupCode.mockResolvedValue(null);
    const user = await signUpNeedingCode();
    await user.type(codeField(), '12345678');
    await user.click(button(/send a new code/i));
    expect(auth.resendSignupCode).toHaveBeenCalledWith('new@example.com');
    expect(codeField()).toHaveValue('');
    expect(auth.resetPassword).not.toHaveBeenCalled();
    expect(await screen.findByText(/new code/i, { selector: 'p' })).toBeInTheDocument();
  });

  it('shows why a new code could not be sent, and keeps the one typed', async () => {
    auth.resendSignupCode.mockResolvedValue('email rate limit exceeded');
    const user = await signUpNeedingCode();
    await user.type(codeField(), '12345678');
    await user.click(button(/send a new code/i));
    expect(await screen.findByRole('alert')).toHaveTextContent(/rate limit/i);
    expect(codeField()).toHaveValue('12345678');
  });

  it('lets someone enter a code they already have, without signing up again', async () => {
    auth.verifySignupCode.mockResolvedValue(null);
    const user = userEvent.setup();
    renderLogin();
    await user.click(button(/create an account/i));
    await user.click(button(/already have a code/i));
    await user.type(screen.getByLabelText(/^email$/i), 'new@example.com');
    await user.type(codeField(), '12345678');
    await user.click(button(/^confirm account$/i));
    expect(auth.verifySignupCode).toHaveBeenCalledWith('new@example.com', '12345678');
    expect(auth.signUp).not.toHaveBeenCalled();
  });

  it('skips the code step when sign-up signs the user in', async () => {
    auth.signUp.mockResolvedValue({ error: null, needsConfirmation: false });
    const user = userEvent.setup();
    renderLogin();
    await user.click(button(/create an account/i));
    await user.type(screen.getByLabelText(/^email$/i), 'new@example.com');
    await user.type(screen.getByLabelText(/^password$/i), 'long-enough');
    await user.click(button(/^create account$/i));
    expect(screen.queryByLabelText(/^code/i)).not.toBeInTheDocument();
  });

  it('offers the code step again when an unconfirmed account signs in', async () => {
    auth.signIn.mockResolvedValue('Email not confirmed');
    const user = userEvent.setup();
    renderLogin();
    expect(screen.queryByRole('button', { name: /enter your code/i })).not.toBeInTheDocument();
    await user.type(screen.getByLabelText(/^email$/i), 'new@example.com');
    await user.type(screen.getByLabelText(/^password$/i), 'long-enough');
    await user.click(button(/^sign in$/i));
    await user.click(await screen.findByRole('button', { name: /enter your code/i }));
    expect(codeField()).toBeInTheDocument();
    expect(button(/^confirm account$/i)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});

describe('resetting a password with a code', () => {
  it('asks for the code after the reset email and verifies it', async () => {
    auth.verifyRecoveryCode.mockResolvedValue(null);
    const user = await requestReset();
    expect(screen.getByText(/if an account exists/i)).toBeInTheDocument();
    await user.type(codeField(), '87654321');
    await user.click(button(/^continue$/i));
    expect(auth.verifyRecoveryCode).toHaveBeenCalledWith('me@example.com', '87654321');
    expect(auth.verifySignupCode).not.toHaveBeenCalled();
  });

  it('sends a new reset code, not a sign-up code', async () => {
    const user = await requestReset();
    await user.type(codeField(), '12345678');
    await user.click(button(/send a new code/i));
    expect(auth.resetPassword).toHaveBeenCalledTimes(2);
    expect(codeField()).toHaveValue('');
    expect(auth.resendSignupCode).not.toHaveBeenCalled();
  });

  it('lets someone enter a code they already have, without sending another email', async () => {
    // A phone may reload the app while the user reads the email.
    auth.verifyRecoveryCode.mockResolvedValue(null);
    const user = userEvent.setup();
    renderLogin();
    await user.click(button(/forgot your password/i));
    await user.click(button(/already have a code/i));
    await user.type(screen.getByLabelText(/^email$/i), 'me@example.com');
    await user.type(codeField(), '87654321');
    await user.click(button(/^continue$/i));
    expect(auth.verifyRecoveryCode).toHaveBeenCalledWith('me@example.com', '87654321');
    expect(auth.resetPassword).not.toHaveBeenCalled();
  });

  it('goes to the new-password form, not the app, once the code is accepted', () => {
    auth.user = { id: 'user-1' };
    auth.passwordRecovery = true;
    renderLogin();
    expect(screen.getByText('new password form')).toBeInTheDocument();
  });

  it('goes to the app for an ordinary sign-in', () => {
    auth.user = { id: 'user-1' };
    renderLogin();
    expect(screen.getByText('home')).toBeInTheDocument();
  });
});

describe('moving between the steps', () => {
  it('clears the old code and message on the way back to sign-in', async () => {
    const user = await requestReset();
    await user.type(codeField(), '1234');
    await user.click(button(/back to sign in/i));
    expect(screen.queryByText(/if an account exists/i)).not.toBeInTheDocument();
    await user.click(button(/forgot your password/i));
    await user.click(button(/already have a code/i));
    expect(codeField()).toHaveValue('');
  });

  it('cannot leave a step while its request runs, so a late reply cannot reopen it', async () => {
    let finish: (value: null) => void = () => {};
    auth.resetPassword.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const user = userEvent.setup();
    renderLogin();
    await user.click(button(/forgot your password/i));
    await user.type(screen.getByLabelText(/^email$/i), 'me@example.com');
    await user.click(button(/^send reset code$/i));
    expect(button(/back to sign in/i)).toBeDisabled();
    expect(button(/already have a code/i)).toBeDisabled();
    expect(screen.getByLabelText(/^email$/i)).toBeDisabled();
    await act(async () => finish(null));
    expect(button(/back to sign in/i)).toBeEnabled();
    expect(codeField()).toBeInTheDocument();
  });
});
