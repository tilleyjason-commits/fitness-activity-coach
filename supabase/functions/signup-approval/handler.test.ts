import { describe, expect, it, vi } from 'vitest';
import { createSignupApprovalHandler, type Mail, type NoticeClaim, type SignupApprovalDeps } from './handler.ts';

const NEW_USER = 'a0000000-0000-0000-0000-000000000002';
const CLAIMED_AT = '2026-12-29T12:00:00.123456+00:00';
const ADMIN = 'a0000000-0000-0000-0000-000000000001';

function setup() {
  const deps = {
    verifyUser: vi.fn(async (header: string) => header.replace('Bearer ', '') || null),
    isAdmin: vi.fn(async (id: string) => id === ADMIN),
    claimNotice: vi.fn(async (): Promise<NoticeClaim | null> => ({ email: 'new@example.test', claimed_at: CLAIMED_AT })),
    finishNotice: vi.fn(async () => undefined),
    sendMail: vi.fn(async (_mail: Mail): Promise<void> => undefined),
    adminAddress: 'owner@example.test',
    appUrl: 'https://app.test/',
    log: vi.fn((_message: string) => undefined),
  };
  const handle = createSignupApprovalHandler(deps satisfies SignupApprovalDeps);
  const post = (body: unknown, caller: string | null = NEW_USER) =>
    handle(
      new Request('https://fn.test', {
        method: 'POST',
        headers: caller ? { Authorization: `Bearer ${caller}` } : {},
        body: typeof body === 'string' ? body : JSON.stringify(body),
      }),
    );
  return { deps, handle, post };
}

describe('signup-approval', () => {
  it('emails the administrator about the caller, with a page to open and no approve link', async () => {
    const { deps, post } = setup();
    const res = await post({ action: 'request', user_id: ADMIN });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: true });
    expect(deps.claimNotice).toHaveBeenCalledExactlyOnceWith('request', NEW_USER);
    const [mail] = deps.sendMail.mock.calls[0];
    expect(mail.to).toBe('owner@example.test');
    expect(mail.subject).toBe('New sign-up: new@example.test');
    expect(mail.text.match(/https?:\S+/g)).toEqual(['https://app.test/#/settings/approvals']);
    expect(deps.finishNotice).toHaveBeenCalledExactlyOnceWith('request', NEW_USER, CLAIMED_AT, true);
  });

  it('sends nothing when there is nothing to claim', async () => {
    const { deps, post } = setup();
    deps.claimNotice.mockResolvedValue(null);
    const res = await post({ action: 'request' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: false });
    expect(deps.sendMail).not.toHaveBeenCalled();
    expect(deps.finishNotice).not.toHaveBeenCalled();
  });

  it('gives the claim back when the email fails, and logs no address or server text', async () => {
    const { deps, post } = setup();
    deps.sendMail.mockRejectedValue(new Error('535 new@example.test rejected'));
    const res = await post({ action: 'request' });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: { code: 'email_failed' } });
    expect(deps.finishNotice).toHaveBeenCalledExactlyOnceWith('request', NEW_USER, CLAIMED_AT, false);
    expect(JSON.stringify(deps.log.mock.calls)).not.toMatch(/@|535/);
  });

  it('still reports success when only recording it failed', async () => {
    const { deps, post } = setup();
    deps.finishNotice.mockRejectedValue(new Error('db down'));
    const res = await post({ action: 'request' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: true });
  });

  it('tells the approved person when an administrator asks', async () => {
    const { deps, post } = setup();
    const res = await post({ action: 'approved', user_id: NEW_USER }, ADMIN);
    expect(res.status).toBe(200);
    expect(deps.claimNotice).toHaveBeenCalledExactlyOnceWith('approval', NEW_USER);
    expect(deps.sendMail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ to: 'new@example.test', text: expect.stringContaining('https://app.test/') }),
    );
    const [mail] = deps.sendMail.mock.calls[0];
    // The button on the waiting screen (WaitingForApproval.tsx).
    expect(mail.text).toContain('go back to it and tap Check again');
    expect(mail.text.match(/https?:\S+/g)).toEqual(['https://app.test/']);
  });

  it('refuses the approval email to anyone else', async () => {
    const { deps, post } = setup();
    const res = await post({ action: 'approved', user_id: NEW_USER }, NEW_USER);
    expect(res.status).toBe(403);
    expect(deps.claimNotice).not.toHaveBeenCalled();
  });

  it('refuses callers that are not signed in', async () => {
    const { deps, post } = setup();
    expect((await post({ action: 'request' }, null)).status).toBe(401);
    const invalid = setup();
    invalid.deps.verifyUser.mockResolvedValue(null);
    expect((await invalid.post({ action: 'request' })).status).toBe(401);
    expect(deps.claimNotice).not.toHaveBeenCalled();
    expect(invalid.deps.claimNotice).not.toHaveBeenCalled();
  });

  it.each([
    ['not JSON', '{'],
    ['null', 'null'],
    ['an unknown action', { action: 'approve', user_id: NEW_USER }],
    ['a missing account', { action: 'approved' }],
    ['a malformed account', { action: 'approved', user_id: 'x' }],
    ['an oversized body', { action: 'request', pad: 'x'.repeat(2000) }],
  ])('refuses %s', async (_label, body) => {
    const { deps, post } = setup();
    expect((await post(body, ADMIN)).status).toBe(400);
    expect(deps.sendMail).not.toHaveBeenCalled();
  });

  it('answers the preflight and refuses other methods', async () => {
    const { handle } = setup();
    expect((await handle(new Request('https://fn.test', { method: 'OPTIONS' }))).status).toBe(200);
    expect((await handle(new Request('https://fn.test'))).status).toBe(405);
  });

  it('answers 500 without details when the database is unavailable', async () => {
    const { deps, post } = setup();
    deps.claimNotice.mockRejectedValue(new Error('secret detail'));
    const res = await post({ action: 'request' });
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('secret');
    expect(deps.sendMail).not.toHaveBeenCalled();
  });
});
