// Supabase Edge Function (Deno) — signup-approval
//
// Emails the administrator when a new account waits for approval, and the
// person when they were approved. See handler.ts for the contract.
//
// Required secrets:
//   SMTP_USER  Gmail address that sends the emails (and receives the requests)
//   SMTP_PASS  Google app password for that address
// Optional: APPROVAL_NOTICE_TO (send requests elsewhere), APP_URL, SMTP_HOST, SMTP_PORT
// (SUPABASE_URL / SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY injected automatically)

import { createClient } from 'npm:@supabase/supabase-js@2';
import nodemailer from 'npm:nodemailer@7.0.11';
import { createSignupApprovalHandler, type Mail, type NoticeClaim } from './handler.ts';

const env = (name: string, fallback = '') => Deno.env.get(name) || fallback;
const supabaseUrl = env('SUPABASE_URL');
const noSession = { auth: { persistSession: false, autoRefreshToken: false } };

const service = createClient(supabaseUrl, env('SUPABASE_SERVICE_ROLE_KEY'), noSession);

async function rpc<T>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await service.rpc(name, args);
  if (error) throw new Error(`${name} failed: ${error.code ?? 'unknown'}`);
  return data as T;
}

async function verifyUser(authHeader: string): Promise<string | null> {
  const client = createClient(supabaseUrl, env('SUPABASE_ANON_KEY'), {
    ...noSession,
    global: { headers: { Authorization: authHeader } },
  });
  const { data, error } = await client.auth.getUser();
  return error || !data.user ? null : data.user.id;
}

async function sendMail(mail: Mail): Promise<void> {
  const user = env('SMTP_USER');
  const pass = env('SMTP_PASS');
  if (!user || !pass) throw new Error('SMTP is not configured');
  const port = Number(env('SMTP_PORT', '465'));
  const transport = nodemailer.createTransport({
    host: env('SMTP_HOST', 'smtp.gmail.com'),
    port,
    // Supabase blocks ports 25 and 587 for Edge Functions; 465 is TLS from the start.
    secure: port === 465,
    // Google shows app passwords in groups of four; the spaces are not part of them.
    auth: { user, pass: pass.replace(/\s+/g, '') },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
  try {
    await transport.sendMail({ from: { name: 'Fitness Activity Coach', address: user }, ...mail });
  } finally {
    transport.close();
  }
}

Deno.serve(
  createSignupApprovalHandler({
    verifyUser,
    isAdmin: (userId) => rpc<boolean>('is_access_admin', { p_user_id: userId }),
    claimNotice: (kind, userId) => rpc<NoticeClaim | null>('claim_access_notice', { p_kind: kind, p_user_id: userId }),
    finishNotice: (kind, userId, claimedAt, sent) =>
      rpc<void>('finish_access_notice', { p_kind: kind, p_user_id: userId, p_claimed_at: claimedAt, p_sent: sent }),
    sendMail,
    adminAddress: env('APPROVAL_NOTICE_TO', env('SMTP_USER')),
    appUrl: env('APP_URL', 'https://fitness-coach-xi-nine.vercel.app/'),
    log: (message) => console.error(message),
  }),
);
