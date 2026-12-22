import { describe, expect, it } from 'vitest';
import sql from '../../supabase/migrations/028_save_accepted_values.sql?raw';

const flat = sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ');

describe('migration 028 accepts every value the app accepts', () => {
  it('allows an average RIR of 0-10 on the day summary', () => {
    for (const column of ['compound_rir', 'isolation_rir']) {
      expect(flat).toContain(
        `ADD CONSTRAINT daily_logs_${column}_check CHECK (${column} BETWEEN 0 AND 10)`,
      );
    }
  });

  it('stores decimal body fat and training years', () => {
    for (const column of ['bodyfat_pct', 'goal_bodyfat_pct', 'training_years']) {
      expect(flat).toContain(`ALTER COLUMN ${column} TYPE numeric(4, 1)`);
    }
  });

  it('does not rewrite user rows', () => {
    expect(flat).not.toMatch(/\b(UPDATE|DELETE|INSERT)\b/i);
  });
});
