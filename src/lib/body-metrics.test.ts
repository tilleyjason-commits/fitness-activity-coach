import { describe, expect, it } from 'vitest';
import { bodyMetricRange, validateBodyMetric } from './body-metrics';

describe('validateBodyMetric shared bounds (#11)', () => {
  it('enforces age 13–100', () => {
    expect(validateBodyMetric('age', '12', 'us')).toMatch(/13.*100/);
    expect(validateBodyMetric('age', '13', 'us')).toBeNull();
    expect(validateBodyMetric('age', '100', 'us')).toBeNull();
    expect(validateBodyMetric('age', '101', 'us')).toMatch(/13.*100/);
    expect(validateBodyMetric('age', '500', 'metric')).toMatch(/13.*100/);
  });

  it('enforces height 100–250 cm in metric and equivalent 39.4–98.4 in in US', () => {
    expect(bodyMetricRange('height', 'metric')).toEqual({ min: 100, max: 250, unit: 'cm' });
    expect(bodyMetricRange('height', 'us')).toEqual({ min: 39.4, max: 98.4, unit: 'in' });

    expect(validateBodyMetric('height', '99.9', 'metric')).toMatch(/100.*250 cm/);
    expect(validateBodyMetric('height', '100', 'metric')).toBeNull();
    expect(validateBodyMetric('height', '250', 'metric')).toBeNull();
    expect(validateBodyMetric('height', '250.1', 'metric')).toMatch(/100.*250 cm/);

    expect(validateBodyMetric('height', '39.3', 'us')).toMatch(/39\.4.*98\.4 in/);
    expect(validateBodyMetric('height', '39.4', 'us')).toBeNull();
    expect(validateBodyMetric('height', '98.4', 'us')).toBeNull();
    expect(validateBodyMetric('height', '98.5', 'us')).toMatch(/39\.4.*98\.4 in/);
  });

  it('enforces weight & goal weight 70–700 lb in US and equivalent 31.8–317.5 kg in metric', () => {
    expect(bodyMetricRange('weight', 'us')).toEqual({ min: 70, max: 700, unit: 'lb' });
    expect(bodyMetricRange('weight', 'metric')).toEqual({ min: 31.8, max: 317.5, unit: 'kg' });

    for (const field of ['weight', 'goalWeight'] as const) {
      expect(validateBodyMetric(field, '69.9', 'us')).toMatch(/70.*700 lb/);
      expect(validateBodyMetric(field, '70', 'us')).toBeNull();
      expect(validateBodyMetric(field, '700', 'us')).toBeNull();
      expect(validateBodyMetric(field, '700.1', 'us')).toMatch(/70.*700 lb/);

      expect(validateBodyMetric(field, '31.7', 'metric')).toMatch(/31\.8.*317\.5 kg/);
      expect(validateBodyMetric(field, '31.8', 'metric')).toBeNull();
      expect(validateBodyMetric(field, '317.5', 'metric')).toBeNull();
      expect(validateBodyMetric(field, '317.6', 'metric')).toMatch(/31\.8.*317\.5 kg/);
    }
  });

  it('enforces body fat and goal body fat 3–70%', () => {
    for (const field of ['bodyfat', 'goalBodyfat'] as const) {
      expect(validateBodyMetric(field, '2.9', 'us')).toMatch(/3.*70%/);
      expect(validateBodyMetric(field, '3', 'us')).toBeNull();
      expect(validateBodyMetric(field, '70', 'metric')).toBeNull();
      expect(validateBodyMetric(field, '70.1', 'metric')).toMatch(/3.*70%/);
    }
  });

  it('enforces training years 0–80 and respects required option', () => {
    expect(validateBodyMetric('trainingYears', '-0.5', 'us')).toMatch(/0.*80 years/);
    expect(validateBodyMetric('trainingYears', '0', 'us')).toBeNull();
    expect(validateBodyMetric('trainingYears', '80', 'us')).toBeNull();
    expect(validateBodyMetric('trainingYears', '80.5', 'us')).toMatch(/0.*80 years/);

    expect(validateBodyMetric('age', '', 'us')).toBeNull();
    expect(validateBodyMetric('age', '', 'us', { required: true })).toBe('This field is required');
  });

  it('requires a whole-number age (profiles.age is an integer column)', () => {
    expect(validateBodyMetric('age', '13.5', 'us')).toMatch(/whole number/i);
    expect(validateBodyMetric('age', '35.0', 'us')).toBeNull();
    expect(validateBodyMetric('age', '35', 'metric')).toBeNull();
  });
});
