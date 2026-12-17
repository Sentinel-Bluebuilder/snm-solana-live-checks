import { useEffect, useRef, useState } from 'react';
import { useApp } from '../store/app';
import { WithdrawIcon } from './WithdrawIcon';
import { MIcon } from './MIcon';
import { rich, t } from '../i18n';

/**
 * Single global confirm-modal. The app's Zustand store holds at most one
 * `confirmPrompt` at a time; any component can call `confirm({...})` and
 * await the user's answer. Supports:
 *   • yes/no mode
 *   • "type MONIKER to confirm" gate (for destructive actions on nodes)
 */
export function ConfirmModal() {
  const { confirmPrompt, resolveConfirm } = useApp();
  const [typed, setTyped] = useState('');
  const cancelRef = useRef<HTMLButtonElement | null>(null);
  const confirmRef = useRef<HTMLButtonElement | null>(null);
  const asked = Boolean(confirmPrompt);
  const typing = Boolean(confirmPrompt?.requireType);
  const danger = confirmPrompt?.tone === 'danger';

  // The dialog takes the focus when it opens, so the keyboard acts on it and not on the button
  // behind it. A destructive question lands on Cancel; any other lands on its confirm button, so
  // Enter still answers yes as before. A prompt with a word to type focuses its field.
  useEffect(() => {
    if (asked && !typing) (danger ? cancelRef : confirmRef).current?.focus();
  }, [asked, typing, danger]);

  useEffect(() => {
    setTyped('');
    const onKey = (e: KeyboardEvent) => {
      if (!confirmPrompt) return;
      if (e.key === 'Escape') {
        // This question only, not the window it was asked from.
        e.stopImmediatePropagation();
        resolveConfirm(false);
        return;
      }
      // Enter confirms only harmless prompts: a destructive action needs a deliberate click (or the typed phrase).
      // Enter on a focused button is that button's own click (Cancel must cancel), so it is left alone here.
      if (e.target instanceof HTMLButtonElement) return;
      if (e.key === 'Enter' && !confirmPrompt.requireType && confirmPrompt.tone !== 'danger') resolveConfirm(true);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [confirmPrompt, resolveConfirm]);

  if (!confirmPrompt) return null;
  const requireMatch = confirmPrompt.requireType?.trim();
  const canConfirm = !requireMatch || typed.trim() === requireMatch;

  const toneColor =
    confirmPrompt.tone === 'danger'
      ? 'var(--red)'
      : confirmPrompt.tone === 'warning'
        ? 'var(--yellow)'
        : 'var(--accent)';
  const iconName =
    confirmPrompt.tone === 'danger'
      ? 'delete_forever'
      : confirmPrompt.tone === 'warning'
        ? 'warning'
        : 'help';
  const confirmBtnClass =
    confirmPrompt.tone === 'danger'
      ? 'btn btn-danger'
      : confirmPrompt.tone === 'warning'
        ? 'btn btn-secondary'
        : 'btn btn-primary';

  return (
    <div
      className="fixed inset-0 z-[60] grid place-items-center no-drag"
      style={{ background: 'rgba(0,0,0,0.6)', backdropFilter: 'blur(4px)' }}
      onClick={(e) => e.target === e.currentTarget && resolveConfirm(false)}
    >
      <div
        role="alertdialog"
        aria-modal="true"
        aria-label={t(confirmPrompt.title)}
        className="w-[440px] max-w-[90vw] p-6"
        style={{
          background: 'var(--bg-card-solid)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius-lg)',
          boxShadow: 'var(--shadow-elev)',
        }}
      >
        {confirmPrompt.withdrawalAmount ? (
          <>
            <div className="flex items-center gap-2.5 font-medium">
              <span className="grid h-8 w-8 shrink-0 place-items-center rounded-lg" style={{ color: 'var(--accent-bright)', background: 'var(--accent-dim)' }}>
                <WithdrawIcon size={19} />
              </span>
              <h2 className="text-base">{t(confirmPrompt.title)}</h2>
            </div>
            <div className="mt-4 rounded-lg border px-4 py-3" style={{ borderColor: 'var(--border)', background: 'var(--bg-input)' }}>
              <div className="flex items-center gap-3">
                <img alt="" className="h-7 w-7 object-contain" src="./brand/sentinel-shield-transparent.png" />
                <div className="min-w-0">
                  <div className="text-xs" style={{ color: 'var(--text-dim)' }}>{t('Ready to withdraw')}</div>
                  <div className="mt-0.5 text-2xl font-medium leading-tight tabular-nums">
                    <bdi>{confirmPrompt.withdrawalAmount}</bdi>{' '}
                    <span className="text-sm" style={{ color: 'var(--text-dim)' }}>tDVPN</span>
                  </div>
                </div>
              </div>
              <dl className="mt-3 flex items-baseline justify-between gap-3 border-t pt-2.5 text-xs" style={{ borderColor: 'var(--border)' }}>
                <dt style={{ color: 'var(--text-dim)' }}>{t('Destination')}</dt>
                <dd className="font-medium">{t('App wallet')}</dd>
              </dl>
            </div>
            <p className="mt-3 text-xs leading-relaxed" style={{ color: 'var(--text-dim)' }}>{confirmPrompt.body}</p>
          </>
        ) : <div className="flex items-start gap-3">
          <div
            className="h-10 w-10 rounded-lg grid place-items-center flex-shrink-0 mt-0.5"
            style={{
              background: `color-mix(in srgb, ${toneColor} 15%, transparent)`,
              color: toneColor,
            }}
          >
            <MIcon name={iconName} size={22} />
          </div>
          <div className="flex-1 min-w-0 pt-1">
            <div className="text-base font-medium leading-6" style={{ color: 'var(--text)' }}>
              {t(confirmPrompt.title)}
            </div>
            {confirmPrompt.body && (
              <div className="mt-1.5 text-sm leading-relaxed break-words whitespace-pre-line" style={{ color: 'var(--text-dim)' }}>
                {t(confirmPrompt.body)}
              </div>
            )}
          </div>
        </div>}

        {requireMatch && (
          <div className="mt-4">
            <div className="field-label" id="confirm-type-label">
              {rich('Type <0/> to confirm', undefined, [<span className="font-mono" style={{ color: 'var(--text)' }}>
                {requireMatch}
              </span>])}
            </div>
            <input
              autoFocus
              aria-labelledby="confirm-type-label"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              className="field-input font-mono"
            />
          </div>
        )}

        <div className="mt-6 flex items-center justify-end gap-2">
          <button ref={cancelRef} className="btn btn-secondary" onClick={() => resolveConfirm(false)}>
            {confirmPrompt.cancelLabel ?? t('Cancel')}
          </button>
          <button
            ref={confirmRef}
            className={confirmBtnClass}
            disabled={!canConfirm}
            onClick={() => resolveConfirm(true)}
          >
            {confirmPrompt.confirmLabel ?? t('Confirm')}
          </button>
        </div>
      </div>
    </div>
  );
}
