interface DailyFormNoticeProps {
  /** Save or sync status from useDailyLog. */
  error: string | null;
  /** Non-null when this day's saved entries could not be read. */
  loadError: string | null;
  /** The user pressed Save without entering anything and nothing is loaded. */
  nothingToSave: boolean;
  onRetry: () => void;
}

/** Status line above a daily form's Save button. */
export function DailyFormNotice({ error, loadError, nothingToSave, onRetry }: DailyFormNoticeProps) {
  const message = error ?? loadError;
  return (
    <>
      {message && (
        <div className="mb-3 flex items-center justify-between gap-3">
          <p role="alert" className="text-sm text-red-600 dark:text-red-400">
            {message}
          </p>
          {loadError && (
            <button
              type="button"
              onClick={onRetry}
              className="min-h-11 shrink-0 rounded-xl border border-slate-300 px-4 text-sm font-semibold dark:border-slate-600"
            >
              Retry
            </button>
          )}
        </div>
      )}
      {nothingToSave && (
        <p role="status" className="mb-3 text-sm text-slate-600 dark:text-slate-300">
          Nothing to save yet. Fill in at least one field.
        </p>
      )}
    </>
  );
}
