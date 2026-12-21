import { describe, expect, it } from 'vitest';

const sourceFiles = import.meta.glob<string>(
  [
    '../**/*.{ts,tsx,js,jsx,json,css}',
    '../../rules/**/*.json',
    '../../public/**/*.{js,webmanifest,json}',
    '../../index.html',
  ],
  { query: '?raw', import: 'default', eager: true },
);

/**
 * Common UTF-8-decoded-as-Windows-1252/Latin-1 mojibake sequences, written with
 * Unicode escapes so this test file itself stays mojibake-free.
 */
const MOJIBAKE_PATTERNS: { label: string; regex: RegExp }[] = [
  { label: 'UTF-8 punctuation mojibake (E2 80 xx)', regex: /\u00e2\u20ac./ },
  { label: 'UTF-8 arrow mojibake (E2 86 xx)', regex: /\u00e2\u2020./ },
  {
    label: 'UTF-8 Latin-1 mojibake (C3 xx)',
    regex: /\u00c3[\u0080-\u00bf\u00d7\u00f7\u2013-\u2026\u2030\u2039\u203a\u2122\u0152\u0153\u0160\u0161\u0178\u017d\u017e\u0192\u02c6\u02dc]/,
  },
  { label: 'UTF-8 symbol mojibake (C2 xx)', regex: /\u00c2[\u00a0-\u00bf]/ },
  { label: 'UTF-8 emoji mojibake (F0 9F)', regex: /\u00f0\u0178/ },
  { label: 'UTF-8 variation selector mojibake (EF B8)', regex: /\u00ef\u00b8/ },
  { label: 'Unicode replacement character', regex: /\ufffd/ },
  // A byte-order mark is invisible in editors and can break tooling that
  // expects plain UTF-8; flag it anywhere, not only at the start of a file.
  { label: 'UTF-8 byte-order mark (U+FEFF)', regex: /\ufeff/ },
];

describe('UTF-8 source hygiene (no mojibake)', () => {
  it('contains no mis-encoded UTF-8 sequences in src/, rules/, public/, or index.html', () => {
    const entries = Object.entries(sourceFiles);
    expect(entries.length).toBeGreaterThan(50);
    expect(entries.some(([key]) => key.endsWith('/pages/LogTraining.tsx'))).toBe(true);
    expect(entries.some(([key]) => key.endsWith('/rules/rules.json'))).toBe(true);

    const violations: string[] = [];
    for (const [file, content] of entries) {
      const lines = content.split(/\r?\n/);
      lines.forEach((line, index) => {
        for (const { label, regex } of MOJIBAKE_PATTERNS) {
          if (regex.test(line)) {
            violations.push(`${file}:${index + 1} [${label}]: ${line.trim()}`);
            break;
          }
        }
      });
    }

    expect(violations).toEqual([]);
  });
});
