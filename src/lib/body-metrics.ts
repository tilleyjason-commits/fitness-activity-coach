import {
  heightFromCm,
  heightUnitLabel,
  weightFromLb,
  weightUnitLabel,
  type UnitSystem,
} from './units';

export type BodyMetricField =
  | 'age'
  | 'height'
  | 'weight'
  | 'goalWeight'
  | 'bodyfat'
  | 'goalBodyfat'
  | 'trainingYears';

/** Canonical bounds (age years, height cm, weight lb, body fat %, training years). */
export const BODY_METRIC_BOUNDS = {
  age: { min: 13, max: 100 },
  heightCm: { min: 100, max: 250 },
  weightLb: { min: 70, max: 700 },
  bodyfatPct: { min: 3, max: 70 },
  trainingYears: { min: 0, max: 80 },
} as const;

const FIELD_LABELS: Record<BodyMetricField, string> = {
  age: 'an age',
  height: 'a height',
  weight: 'a weight',
  goalWeight: 'a goal weight',
  bodyfat: 'a body fat %',
  goalBodyfat: 'a goal body fat %',
  trainingYears: 'training experience',
};

export function bodyMetricRange(
  field: BodyMetricField,
  units: UnitSystem,
): { min: number; max: number; unit: string } {
  switch (field) {
    case 'age':
      return { ...BODY_METRIC_BOUNDS.age, unit: '' };
    case 'height':
      return {
        min: heightFromCm(BODY_METRIC_BOUNDS.heightCm.min, units),
        max: heightFromCm(BODY_METRIC_BOUNDS.heightCm.max, units),
        unit: heightUnitLabel(units),
      };
    case 'weight':
    case 'goalWeight':
      return {
        min: weightFromLb(BODY_METRIC_BOUNDS.weightLb.min, units),
        max: weightFromLb(BODY_METRIC_BOUNDS.weightLb.max, units),
        unit: weightUnitLabel(units),
      };
    case 'bodyfat':
    case 'goalBodyfat':
      return { ...BODY_METRIC_BOUNDS.bodyfatPct, unit: '%' };
    case 'trainingYears':
      return { ...BODY_METRIC_BOUNDS.trainingYears, unit: 'years' };
  }
}

/**
 * Validate a typed body-metric string in the user's current display units
 * (bounds converted via src/lib/units.ts). Returns an inline error message or
 * null when valid.
 */
export function validateBodyMetric(
  field: BodyMetricField,
  raw: string,
  units: UnitSystem,
  options: { required?: boolean } = {},
): string | null {
  const trimmed = raw.trim();
  if (trimmed === '') {
    return options.required ? 'This field is required' : null;
  }
  const value = Number(trimmed);
  const { min, max, unit } = bodyMetricRange(field, units);
  if (!Number.isFinite(value) || value < min || value > max) {
    const label = FIELD_LABELS[field];
    const suffix = unit === '%' ? '%' : unit ? ` ${unit}` : '';
    return `Enter ${label} between ${min} and ${max}${suffix}`;
  }
  if (field === 'age' && !Number.isInteger(value)) {
    return 'Enter your age as a whole number';
  }
  return null;
}
