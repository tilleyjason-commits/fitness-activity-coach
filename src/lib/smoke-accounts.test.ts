import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import workflow from '../../.github/workflows/smoke.yml?raw';
import { signInDisposable } from '../../e2e/smoke-accounts';
import spec from '../../e2e/smoke.spec.ts?raw';

/** The CI smoke test deletes data, so it must first prove whose account it is in. */
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const REAL = '33333333-3333-4333-8333-333333333333';

function client(userId: string | null) {
  const signInWithPassword = vi.fn().mockResolvedValue(
    userId
      ? { data: { user: { id: userId } }, error: null }
      : { data: { user: null }, error: { message: 'Invalid login credentials' } },
  );
  const signOut = vi.fn().mockResolvedValue({ error: null });
  return { api: { auth: { signInWithPassword, signOut } } as unknown as SupabaseClient, signInWithPassword, signOut };
}
const account = (expectedId: string | undefined, otherId: string | undefined = B) => ({
  name: 'SMOKE_USER', email: 'a@example.test', password: 'pw', expectedId, otherId,
});

describe('signInDisposable', () => {
  it('returns the id of the expected account', async () => {
    const { api, signOut } = client(A);
    await expect(signInDisposable(api, account(A))).resolves.toBe(A);
    expect(signOut).not.toHaveBeenCalled();
  });

  it('refuses another account and leaves the devices of its owner signed in', async () => {
    const { api, signOut } = client(REAL);
    await expect(signInDisposable(api, account(A))).rejects.toThrow(/not the expected test account/i);
    // The default scope would sign that person out everywhere.
    expect(signOut).toHaveBeenCalledExactlyOnceWith({ scope: 'local' });
  });

  it('keeps ids and addresses out of the public CI log', async () => {
    const error = await signInDisposable(client(REAL).api, account(A)).catch((e: Error) => e.message);
    expect(error).not.toMatch(/1111|3333|example\.test/);
  });

  it.each([
    ['is missing', undefined, B],
    ['is empty', '', B],
    ['is not an id', 'a@example.test', B],
    ['of the other account is missing', A, undefined],
    ['is the same for both accounts', A, A],
    ['differs only in case', B.toUpperCase(), B],
  ])('does not sign in when the expected id %s', async (_case, expectedId, otherId) => {
    const { api, signInWithPassword } = client(A);
    await expect(signInDisposable(api, { ...account(expectedId), otherId })).rejects.toThrow(/SMOKE_USER/);
    expect(signInWithPassword).not.toHaveBeenCalled();
  });

  it('fails when the sign-in fails', async () => {
    await expect(signInDisposable(client(null).api, account(A))).rejects.toThrow('Invalid login credentials');
  });
});

describe('smoke spec', () => {
  it('signs in to the API only through the identity check', () => {
    expect(spec).not.toContain('signInWithPassword');
    expect(spec.match(/await signInDisposable\(/g)).toHaveLength(6);
  });

  it('checks the identity before the page signs in with the same credentials', () => {
    const tests = spec.split(/\n {2}test\('/).slice(1);
    expect(tests).toHaveLength(4);
    for (const body of tests) {
      const check = body.indexOf('await signInDisposable(');
      const page = body.search(/await signIn(ThroughUi|AndCompleteSetup)\(/);
      expect(check).toBeGreaterThan(-1);
      expect(page).toBeGreaterThan(check);
    }
  });

  it('restores only what it has read', () => {
    for (const name of ['priorCreatinePresence', 'dailyLogExistedBefore']) {
      expect(spec).toContain(`let ${name}: boolean | null = null;`);
      expect(spec).toContain(`if (${name} === false) {`);
      expect(spec).not.toContain(`!${name}`);
    }
    expect(spec).toContain('let creatineCreated = false;');
    expect(spec).toContain('if (creatineCreated && creatineId) {');
  });

  it('signs out everywhere only from accounts that passed the check', () => {
    const signOuts = spec.split('\n').filter((line) => line.includes('.signOut('));
    expect(signOuts).toHaveLength(6);
    for (const line of signOuts) expect(line).toMatch(/^ +if \((api && )?user(A|B)?Id\) await api/);
  });

  it('stops the CI job when an expected id or the project is not configured', () => {
    const required = /for name in ([^;]+); do/.exec(workflow)![1].split(' ');
    expect(required).toEqual(expect.arrayContaining([
      'SMOKE_USER_ID', 'SMOKE_USER_B_ID', 'VITE_SUPABASE_URL', 'VITE_SUPABASE_ANON_KEY',
    ]));
    for (const name of required) {
      // Once for the check, once for the run.
      expect(workflow.match(new RegExp(`^ +${name}: \\$\\{\\{`, 'gm')), name).toHaveLength(2);
    }
  });
});
