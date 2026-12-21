import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';

/**
 * Open/close state for an inline confirmation plus focus return to its trigger.
 *
 * The trigger usually unmounts (or is disabled) while the confirmation is open,
 * so focus is restored in an effect that runs after the commit that re-mounts or
 * re-enables it — never synchronously from the click handler.
 */
export function useInlineConfirm<T extends HTMLElement = HTMLButtonElement>() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<T | null>(null);
  const [restoreRequest, setRestoreRequest] = useState(0);

  useEffect(() => {
    if (restoreRequest === 0) return;
    triggerRef.current?.focus();
  }, [restoreRequest]);

  const show = useCallback(() => setOpen(true), []);
  /** Close and send focus back to the trigger (Cancel, Escape, failed confirm). */
  const cancel = useCallback(() => {
    setOpen(false);
    setRestoreRequest((n) => n + 1);
  }, []);
  /** Close without touching focus (successful confirm, or an external reset). */
  const dismiss = useCallback(() => setOpen(false), []);

  return { open, triggerRef, show, cancel, dismiss };
}

interface ConfirmInlineProps {
  /** The question; labels the alertdialog. */
  title: ReactNode;
  /** What confirming does; describes the alertdialog. */
  description: ReactNode;
  confirmLabel: ReactNode;
  cancelLabel?: string;
  onConfirm: () => void;
  /** Cancel button and Escape. */
  onCancel: () => void;
  busy?: boolean;
  className?: string;
}

/**
 * Inline destructive confirmation (role=alertdialog). Focus moves to the safe
 * Cancel button when it opens; Escape cancels. Pair it with useInlineConfirm so
 * Cancel, Escape and a failed confirm return focus to the trigger.
 */
export function ConfirmInline({
  title,
  description,
  confirmLabel,
  cancelLabel = 'Cancel',
  onConfirm,
  onCancel,
  busy = false,
  className = '',
}: ConfirmInlineProps) {
  const id = useId();
  const titleId = `${id}-title`;
  const descriptionId = `${id}-description`;
  const cancelRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelRef.current?.focus();
  }, []);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key !== 'Escape' || busy) return;
    event.preventDefault();
    event.stopPropagation();
    onCancel();
  }

  return (
    <div
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onKeyDown={handleKeyDown}
      className={`rounded-xl border border-red-300 bg-red-50 p-3 dark:border-red-500/40 dark:bg-red-900/20 ${className}`}
    >
      <p
        id={titleId}
        className="break-words [overflow-wrap:anywhere] text-sm font-semibold text-red-700 dark:text-red-300"
      >
        {title}
      </p>
      <p
        id={descriptionId}
        className="mb-2.5 mt-1 break-words [overflow-wrap:anywhere] text-sm text-red-700 dark:text-red-300"
      >
        {description}
      </p>
      <div className="flex flex-wrap gap-2">
        <button
          ref={cancelRef}
          type="button"
          onClick={onCancel}
          disabled={busy}
          className="min-h-11 flex-1 rounded-xl border border-slate-300 bg-white px-3 text-sm font-semibold text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
        >
          {cancelLabel}
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={busy}
          className="flex min-h-11 min-w-0 flex-1 items-center justify-center gap-1.5 break-words [overflow-wrap:anywhere] rounded-xl bg-red-600 px-3 text-sm font-semibold text-white transition-colors hover:bg-red-700 disabled:opacity-50"
        >
          {confirmLabel}
        </button>
      </div>
    </div>
  );
}
