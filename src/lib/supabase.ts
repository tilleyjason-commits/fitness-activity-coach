import { createClient } from '@supabase/supabase-js';

const url = import.meta.env.VITE_SUPABASE_URL;
const anonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

/** True when real credentials are present; the Login page surfaces a warning otherwise. */
export const isSupabaseConfigured = Boolean(url && anonKey);

if (!isSupabaseConfigured) {
  console.warn(
    'Supabase is not configured. Copy .env.example to .env.local and set VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY.',
  );
}

/**
 * PostgREST retries GET/HEAD network errors for 7s (1s+2s+4s) unless the
 * error is an AbortError. When the browser already knows it is offline, fail
 * REST reads immediately so pages render offline error/queued UI instead of
 * stalling on loading skeletons. Writes (POST/PATCH/RPC), auth, Edge
 * Functions and Storage always pass through. Exported for its unit tests.
 */
export const offlineAwareFetch: typeof fetch = (input, init) => {
  const urlString = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
  if (
    typeof navigator !== 'undefined' &&
    navigator.onLine === false &&
    urlString.includes('/rest/v1/') &&
    (method === 'GET' || method === 'HEAD')
  ) {
    const err = new Error('Offline');
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  return fetch(input, init);
};

export const supabase = createClient(
  url ?? 'https://placeholder.supabase.co',
  anonKey ?? 'placeholder-anon-key',
  {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
    },
    global: {
      fetch: offlineAwareFetch,
    },
  },
);
