// Runtime-neutral core of the signup-approval Edge Function.
//
// index.ts wires this to Deno with real dependencies; unit tests inject fakes.
//
//   POST { action: 'request' }            the caller, a waiting account, asks for approval
//                                         -> one email to the administrator
//   POST { action: 'approved', user_id }  the caller is an administrator who just approved user_id
//                                         -> one email to that person
//   200 { sent: boolean }                 false: nothing to send (already sent, or not waiting)
//   400 / 401 / 403 / 405 / 502 { error: { code } }
//
// This function only sends email. Approval itself is decided in the database
// (set_account_access), so a failed email never changes who has access.
//
// Log hygiene: no addresses, tokens or mail server replies, only fixed codes.

export type NoticeKind = 'request' | 'approval';

/** One hand-out of a notice; finishing names it, so a late reply cannot close a newer one. */
export interface NoticeClaim {
  email: string;
  claimed_at: string;
}

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

export interface SignupApprovalDeps {
  /** Resolve the verified Supabase user id from the Authorization header, or null. */
  verifyUser: (authHeader: string) => Promise<string | null>;
  isAdmin: (userId: string) => Promise<boolean>;
  /** Handed out once; null when there is nothing to send. */
  claimNotice: (kind: NoticeKind, userId: string) => Promise<NoticeClaim | null>;
  finishNotice: (kind: NoticeKind, userId: string, claimedAt: string, sent: boolean) => Promise<void>;
  sendMail: (mail: Mail) => Promise<void>;
  /** Where requests for approval go. */
  adminAddress: string;
  appUrl: string;
  log: (message: string) => void;
}

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_BODY_CHARS = 1_000;

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

const refuse = (status: number, code: string) => reply(status, { error: { code } });

/** Plain text only, and no approve link: mail scanners open every link they find. */
export function requestMail(email: string, adminAddress: string, appUrl: string): Mail {
  return {
    to: adminAddress,
    subject: `New sign-up: ${email}`,
    text: [
      `${email} signed up for Fitness Activity Coach and is waiting for your approval.`,
      '',
      'Approve or decline in the app, under More > Approvals:',
      `${appUrl}#/settings/approvals`,
      '',
      'They cannot use the app until you approve them.',
    ].join('\n'),
  };
}

export function approvedMail(email: string, appUrl: string): Mail {
  return {
    to: email,
    subject: 'You can now use Fitness Activity Coach',
    // The link may open another browser than the one they signed up in, which
    // is still signed in. Without this they end up resetting a password.
    text: [
      'Your account has been approved.',
      '',
      'If you still have the app open from signing up, go back to it and tap Check again. You don\'t need to sign in again.',
      '',
      'Otherwise, sign in here:',
      appUrl,
    ].join('\n'),
  };
}

export function createSignupApprovalHandler(deps: SignupApprovalDeps) {
  async function notify(kind: NoticeKind, userId: string, mailFor: (email: string) => Mail): Promise<Response> {
    const claim = await deps.claimNotice(kind, userId);
    if (!claim) return reply(200, { sent: false });
    try {
      await deps.sendMail(mailFor(claim.email));
    } catch {
      deps.log(`signup-approval ${kind} email failed`);
      await deps.finishNotice(kind, userId, claim.claimed_at, false);
      return refuse(502, 'email_failed');
    }
    try {
      await deps.finishNotice(kind, userId, claim.claimed_at, true);
    } catch {
      // The email is out. Reporting a failure would invite a second one.
      deps.log(`signup-approval ${kind} email sent but not recorded`);
    }
    return reply(200, { sent: true });
  }

  return async function handle(req: Request): Promise<Response> {
    if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
    if (req.method !== 'POST') return refuse(405, 'method_not_allowed');
    try {
      const authHeader = req.headers.get('Authorization');
      const caller = authHeader ? await deps.verifyUser(authHeader) : null;
      if (!caller) return refuse(401, 'unauthenticated');

      let body: { action?: unknown; user_id?: unknown } | null = null;
      try {
        const text = await req.text();
        if (text.length <= MAX_BODY_CHARS) body = JSON.parse(text);
      } catch {
        // Answered below as an invalid request.
      }

      if (body?.action === 'request') {
        // The account is always the caller's own, never one named in the body.
        return await notify('request', caller, (email) => requestMail(email, deps.adminAddress, deps.appUrl));
      }
      if (body?.action === 'approved' && typeof body.user_id === 'string' && UUID.test(body.user_id)) {
        if (!(await deps.isAdmin(caller))) return refuse(403, 'forbidden');
        return await notify('approval', body.user_id, (email) => approvedMail(email, deps.appUrl));
      }
      return refuse(400, 'invalid_request');
    } catch {
      deps.log('signup-approval unexpected fault');
      return refuse(500, 'internal');
    }
  };
}
