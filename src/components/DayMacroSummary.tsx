import type { MacroTargets } from '~/lib/constants';
import { DEFAULT_TARGETS } from '~/lib/constants';

interface DayMacroSummaryProps {
  calories: number;
  protein: number;
  carbs: number;
  fat: number;
  targets?: MacroTargets;
}

/**
 * Compact sticky daily totals bar for the macro tracker. Keeps all four macro
 * figures and both calorie/protein progress bars visible without crowding out
 * the meal cards on a 390px phone.
 */
export function DayMacroSummary({
  calories,
  protein,
  carbs,
  fat,
  targets = DEFAULT_TARGETS,
}: DayMacroSummaryProps) {
  // Rounded down, so 100% never sits next to "close".
  const pct = Math.min(100, Math.floor((calories / targets.calories) * 100));
  const proteinPct = Math.min(100, Math.round((protein / targets.proteinG) * 100));
  const status =
    calories > targets.caloriesMax
      ? { bar: 'bg-red-500', text: 'text-red-600 dark:text-red-400', label: 'over target' }
      : calories >= targets.caloriesMin
        ? { bar: 'bg-emerald-500', text: 'text-emerald-600 dark:text-emerald-400', label: 'on track' }
        : calories >= targets.caloriesMin * 0.8
          ? { bar: 'bg-amber-500', text: 'text-amber-600 dark:text-amber-400', label: 'close' }
          : { bar: 'bg-slate-400', text: 'text-slate-500 dark:text-slate-400', label: 'in progress' };

  const cells = [
    { label: 'Calories', value: calories.toLocaleString(), target: targets.calories.toLocaleString() },
    { label: 'Protein', value: `${Math.round(protein)}g`, target: `${targets.proteinG}g` },
    { label: 'Carbs', value: `${Math.round(carbs)}g`, target: `${targets.carbsG}g` },
    { label: 'Fat', value: `${Math.round(fat)}g`, target: `${targets.fatG}g` },
  ];

  return (
    <section
      className="card sticky bottom-20 z-10 mt-4 px-3 py-2.5 shadow-lg md:bottom-4 md:p-4"
      aria-label="Daily total"
    >
      <h2 className="sr-only">Daily total</h2>
      <div className="mb-2 grid grid-cols-4 gap-1.5 text-center md:mb-3 md:gap-2">
        {cells.map(({ label, value, target }) => (
          <div key={label}>
            <p className="text-[11px] text-slate-500 dark:text-slate-400 md:text-xs">{label}</p>
            <p className="text-sm font-bold tabular-nums md:text-base">{value}</p>
            <p className="hidden text-xs text-slate-500 dark:text-slate-400 md:block">/ {target}</p>
          </div>
        ))}
      </div>
      <div className="grid grid-cols-2 gap-3">
        <div>
          <div className="mb-1 flex items-baseline justify-between text-[11px] md:text-xs">
            <span className="font-medium text-slate-500 dark:text-slate-400">Protein</span>
            <span className="font-semibold tabular-nums">
              {Math.round(protein)}/{targets.proteinG}g
            </span>
          </div>
          <div
            className="h-1.5 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700 md:h-2"
            role="progressbar"
            aria-valuenow={proteinPct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="Protein vs target"
          >
            <div
              className={`h-full transition-all ${proteinPct >= 100 ? 'bg-emerald-500' : 'bg-sky-500'}`}
              style={{ width: `${proteinPct}%` }}
            />
          </div>
        </div>
        <div>
          <div className="mb-1 flex items-baseline justify-between text-[11px] md:text-xs">
            <span className={`font-medium ${status.text}`}>{status.label}</span>
            <span className="font-semibold tabular-nums">{pct}%</span>
          </div>
          <div
            className="h-1.5 overflow-hidden rounded-full bg-slate-200 dark:bg-slate-700 md:h-2"
            role="progressbar"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="Calories vs target"
          >
            <div className={`h-full ${status.bar} transition-all`} style={{ width: `${pct}%` }} />
          </div>
        </div>
      </div>
    </section>
  );
}
