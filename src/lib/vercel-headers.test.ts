import { describe, expect, it } from 'vitest';
import vercelConfig from '../../vercel.json';

interface VercelHeaderRule {
  source: string;
  headers: { key: string; value: string }[];
}

describe('vercel.json headers', () => {
  it('sets immutable long-term caching on hashed /assets/* files without altering security headers', () => {
    const rules = (vercelConfig.headers ?? []) as VercelHeaderRule[];

    const globalRule = rules.find((rule) => rule.source === '/(.*)');
    expect(globalRule).toBeDefined();
    const globalHeaderKeys = (globalRule?.headers ?? []).map((h) => h.key);
    expect(globalHeaderKeys).toEqual(
      expect.arrayContaining([
        'Content-Security-Policy',
        'X-Content-Type-Options',
        'Referrer-Policy',
        'Permissions-Policy',
        'Strict-Transport-Security',
      ]),
    );
    expect(globalHeaderKeys).not.toContain('Cache-Control');

    const assetsRule = rules.find((rule) => rule.source === '/assets/(.*)');
    expect(assetsRule).toBeDefined();
    expect(assetsRule?.headers).toContainEqual({
      key: 'Cache-Control',
      value: 'public, max-age=31536000, immutable',
    });

    // Entry shell, service worker, and manifests must NOT be matched by an immutable rule.
    const immutableSources = rules
      .filter((rule) =>
        rule.headers.some(
          (h) => h.key.toLowerCase() === 'cache-control' && h.value.includes('immutable'),
        ),
      )
      .map((rule) => new RegExp(`^${rule.source}$`));

    for (const unhashedPath of ['/', '/index.html', '/sw.js', '/manifest.webmanifest', '/asset-manifest.json']) {
      expect(immutableSources.some((re) => re.test(unhashedPath))).toBe(false);
    }
    expect(immutableSources.some((re) => re.test('/assets/index-ABC123.js'))).toBe(true);
  });
});
