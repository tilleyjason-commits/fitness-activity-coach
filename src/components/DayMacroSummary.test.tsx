import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { DayMacroSummary } from './DayMacroSummary';
import { DEFAULT_TARGETS } from '~/lib/constants';

/**
 * Protein is the coaching priority, so it gets its own progress bar next to
 * calories instead of hiding inside the number grid.
 */

describe('DayMacroSummary at the calorie minimum', () => {
  const targets = { ...DEFAULT_TARGETS, calories: 1500, caloriesMin: 1500, caloriesMax: 1650 };

  it.each([
    [1499, 'close', '99'],
    [1500, 'on track', '100'],
    [1650, 'on track', '100'],
    [1651, 'over target', '100'],
  ])('%i calories reads "%s" at %s%%', (calories, label, pct) => {
    render(<DayMacroSummary calories={calories} protein={0} carbs={0} fat={0} targets={targets} />);
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Calories vs target' })).toHaveAttribute('aria-valuenow', pct);
  });
});

describe('DayMacroSummary protein priority', () => {
  it('renders a protein progress bar alongside the calorie bar', () => {
    render(
      <DayMacroSummary calories={1200} protein={100} carbs={120} fat={40} targets={DEFAULT_TARGETS} />,
    );

    const proteinBar = screen.getByRole('progressbar', { name: 'Protein vs target' });
    const expectedPct = Math.min(100, Math.round((100 / DEFAULT_TARGETS.proteinG) * 100));
    expect(proteinBar).toHaveAttribute('aria-valuenow', String(expectedPct));
    expect(screen.getByRole('progressbar', { name: 'Calories vs target' })).toBeInTheDocument();
  });

  it('caps the protein bar at 100%', () => {
    render(
      <DayMacroSummary calories={2500} protein={400} carbs={120} fat={40} targets={DEFAULT_TARGETS} />,
    );
    expect(screen.getByRole('progressbar', { name: 'Protein vs target' })).toHaveAttribute(
      'aria-valuenow',
      '100',
    );
  });
});
