import { describe, expect, it } from 'vitest';
import sql from '../../supabase/migrations/027_account_erasure_and_profile_defaults.sql?raw';

const flat = sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ');

describe('migration 027 account erasure and profile defaults', () => {
  it('replaces delete_own_account without any DML on storage.objects and refuses remaining photos', () => {
    expect(flat).toMatch(/CREATE OR REPLACE FUNCTION public\.delete_own_account\(\)/i);
    expect(flat).toMatch(/SECURITY DEFINER/i);
    expect(flat).toMatch(/SET search_path = public, auth, storage/i);
    expect(flat).toMatch(/RAISE EXCEPTION 'photos_remaining'/i);
    expect(flat).not.toMatch(/\b(DELETE|UPDATE|INSERT)\b[^;]*\bstorage\.objects\b/i);
    expect(flat).toMatch(/REVOKE ALL ON FUNCTION public\.delete_own_account\(\) FROM PUBLIC, anon/i);
    expect(flat).toMatch(/GRANT EXECUTE ON FUNCTION public\.delete_own_account\(\) TO authenticated/i);
  });

  it('drops the eight drifted profile defaults without touching user rows', () => {
    for (const col of [
      'age',
      'height_cm',
      'weight_lb',
      'bodyfat_pct',
      'goal_bodyfat_pct',
      'goal_weight_lb',
      'training_years',
      'training_time',
    ]) {
      expect(flat).toMatch(new RegExp(`ALTER COLUMN ${col} DROP DEFAULT`, 'i'));
    }
    expect(flat).not.toMatch(/\bUPDATE\s+public\.profiles\b/i);
  });

  it('adds a BEFORE UPDATE trigger on public.profiles to bump updated_at', () => {
    expect(flat).toMatch(/CREATE OR REPLACE FUNCTION public\.touch_profiles_updated_at\(\)/i);
    expect(flat).toMatch(/SET search_path = public/i);
    expect(flat).toMatch(/BEFORE UPDATE ON public\.profiles/i);
  });

  it('extends profiles_coaching_flags_allowed to the five approved flags', () => {
    expect(flat).toMatch(/DROP CONSTRAINT IF EXISTS profiles_coaching_flags_allowed/i);
    for (const flag of [
      'knee_limited',
      'shoulder_limited',
      'habit_casein',
      'habit_snack_3pm',
      'habit_caffeine_cutoff',
    ]) {
      expect(flat).toContain(`'${flag}'`);
    }
  });
});
