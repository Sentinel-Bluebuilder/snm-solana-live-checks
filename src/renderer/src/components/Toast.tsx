import { useEffect, useRef } from 'react';
import { useApp } from '../store/app';
import { MIcon } from './MIcon';
import { t } from '../i18n';

/**
 * Toast stack, rendered as a fixed-position portal in the top-right.
 * Toasts are pushed onto the Zustand store from anywhere in the app via
 * `useApp.getState().pushToast(...)`.
 */
export function ToastStack() {
  const { toasts, dismissToast } = useApp();
  // Each toast gets its own timer once; pushing or dismissing a sibling must not restart the others.
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const live = new Set(toasts.map((t) => t.id));
    for (const t of toasts) {
      if (!timers.current.has(t.id)) {
        timers.current.set(t.id, setTimeout(() => dismissToast(t.id), t.durationMs ?? 5000));
      }
    }
    for (const [id, timer] of timers.current) {
      if (!live.has(id)) {
        clearTimeout(timer);
        timers.current.delete(id);
      }
    }
  }, [toasts, dismissToast]);
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  return (
    <div className="fixed top-4 end-4 z-50 flex flex-col gap-2 max-w-sm w-[360px]">
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={[
            'toast no-drag card-elev px-4 py-3 flex items-start gap-3 text-sm',
            toast.tone === 'success' && 'border-success/40',
            toast.tone === 'error' && 'border-danger/40',
            toast.tone === 'warn' && 'border-warning/40',
          ]
            .filter(Boolean)
            .join(' ')}
        >
          <MIcon
            name={
              toast.tone === 'success'
                ? 'check_circle'
                : toast.tone === 'error'
                ? 'error'
                : toast.tone === 'warn'
                ? 'warning'
                : 'info'
            }
            size={20}
            className={
              toast.tone === 'success'
                ? 'text-success'
                : toast.tone === 'error'
                ? 'text-danger'
                : toast.tone === 'warn'
                ? 'text-warning'
                : 'text-accent'
            }
          />
          <div className="flex-1 min-w-0">
            <div className="font-medium text-text">{t(toast.title)}</div>
            {toast.body && <div className="text-text-muted text-xs mt-0.5 break-words">{t(toast.body)}</div>}
          </div>
          <button
            onClick={() => dismissToast(toast.id)}
            className="text-text-dim hover:text-text"
            aria-label={t('Dismiss')}
          >
            <MIcon name="close" size={16} />
          </button>
        </div>
      ))}
    </div>
  );
}
