import { useEffect, useState } from 'react';
import { useKeptState } from '../lib/kept-answers';
import { MIcon } from '../components/MIcon';
import { fmtDVPN, fmtSol, shortAddr, figure } from '../lib/format';
import type { AppEvent } from '../../../shared/types';
import './nodes.css';
import { dateFormat, numberFormat, t } from '../i18n';

const WALLET_EVENTS = new Set(['withdraw-sent', 'withdraw-failed', 'withdraw-unsure', 'wallet-created', 'wallet-restored', 'funds-swept', 'bond-withdrawn']);
const nodeAmount = figure;
const PAGE_SIZES = [10, 25, 50, 100];
const PAGE_SIZE_KEY = 'wallet.activity.pageSize';
const dayFormat = dateFormat({ day: 'numeric', month: 'short', year: 'numeric' });
const timeFormat = dateFormat({ hour: '2-digit', minute: '2-digit' });

function savedPageSize() {
  try {
    const value = Number(localStorage.getItem(PAGE_SIZE_KEY));
    return PAGE_SIZES.includes(value) ? value : PAGE_SIZES[0];
  } catch (err) {
    console.warn('[wallet] saved page size unavailable', (err as Error)?.message ?? String(err));
    return PAGE_SIZES[0];
  }
}

export function WalletHistory({ nodeId }: { nodeId?: string }) {
  // The last list shows at once after a reload or a return here, and is read again underneath (screen audit 2026-12-16).
  const [history, setHistory] = useKeptState<AppEvent[] | null>('wallet:history', null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let active = true;
    let latest = 0;
    async function load() {
      const request = ++latest;
      try {
        const all = await window.api.events.list(5000);
        if (!active || request !== latest) return;
        setHistory(all.filter((event) => WALLET_EVENTS.has(event.kind)));
        setError(false);
      } catch (err) {
        console.warn('[wallet] activity read failed', (err as Error)?.message ?? String(err));
        if (active && request === latest) setError(true);
      }
    }
    const unsubscribe = window.api.events.onChanged(() => void load());
    void load();
    return () => { active = false; unsubscribe(); };
  }, [retry]);

  const events = nodeId ? history?.filter((event) => event.relatedNodeId === nodeId) : history;
  return (
    <section className="card wl-activity" aria-labelledby="wl-history-title">
      <header className="wl-panel-head">
        <h2 id="wl-history-title">{t('Wallet activity')}</h2>
        {events && <span>{events.length} {events.length === 1 ? t('event') : t('events')}</span>}
      </header>
      {error && <div className="wl-history-error" role="status">
        {t('Couldn’t refresh wallet activity.')}
        <button className="btn btn-secondary btn-sm" onClick={() => setRetry((n) => n + 1)}>{t('Retry')}</button>
      </div>}
      <HistoryTable
        key={nodeId ?? 'app'}
        events={events ?? []}
        nodeView={!!nodeId}
        emptyMessage={error ? null : events ? t('No wallet activity recorded yet.') : t('Loading activity…')}
      />
    </section>
  );
}

function HistoryTable({ events, nodeView, emptyMessage }: {
  events: AppEvent[];
  nodeView: boolean;
  emptyMessage: string | null;
}) {
  const showAmount = !nodeView || events.length === 0 || events.some(event => event.amountDVPN !== undefined || event.nodeOutflowDVPN !== undefined);
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(savedPageSize);
  const pages = Math.max(1, Math.ceil(events.length / size));
  const current = Math.min(page, pages);
  const start = (current - 1) * size;
  const end = Math.min(start + size, events.length);
  useEffect(() => { if (page > pages) setPage(pages); }, [page, pages]);

  function changeSize(next: number) {
    setSize(next);
    setPage(1);
    try { localStorage.setItem(PAGE_SIZE_KEY, String(next)); }
    catch (err) { console.warn('Wallet activity page size could not be saved', err); }
  }

  return (
    <>
      <table className="tbl tbl-tall wl-ledger" aria-labelledby="wl-history-title">
        <colgroup>
          <col />
          <col className="wl-date-col" />
          {showAmount && <col className="wl-amount-col" />}
          <col className="wl-transaction-col" />
        </colgroup>
        <thead><tr>
          <th scope="col">{t('Activity')}</th><th scope="col">{t('Date & time')}</th>
          {showAmount && <th scope="col" className="wl-money">{t('Amount')}</th>}
          <th scope="col">{t('Transaction')}</th>
        </tr></thead>
        <tbody>
          {events.length === 0 && emptyMessage && (
            <tr className="wl-history-status">
              <td colSpan={showAmount ? 4 : 3}><p role="status">{emptyMessage}</p></td>
            </tr>
          )}
          {events.slice(start, end).map((event) => {
            const failed = event.kind === 'withdraw-failed';
            const amount = nodeView ? event.nodeOutflowDVPN ?? event.amountDVPN : event.amountDVPN;
            const sol = showAmount && !failed ? event.amountSOL : undefined;
            const hasAmount = showAmount && !failed && typeof amount === 'number' && amount !== 0;
            // Event signs describe the app wallet. Node history shows the magnitude of the recorded movement.
            const credit = !nodeView && hasAmount && amount > 0;
            const date = new Date(event.timestamp);
            return (
              <tr key={event.id}>
                <td className="wl-event-copy">
                  <h3 className="tbl-line" title={t(event.title)}>{t(event.title)}</h3>
                  {event.destination && nodeView && <p title={event.destination}>{t('Destination')}: {shortAddr(event.destination, 8, 6)}</p>}
                  {event.subtitle && <p className="tbl-sub" title={t(event.subtitle)}>{t(event.subtitle)}</p>}
                </td>
                <td><time dateTime={event.timestamp}>
                  <span className="tbl-line">{dayFormat.format(date)}</span>
                  <small className="tbl-sub">{timeFormat.format(date)}</small>
                </time></td>
                {showAmount && <td className="wl-money">
                  {hasAmount ? <span className={credit ? 'tbl-line wl-credit' : 'tbl-line'}><bdi dir="ltr">{credit ? '+' : ''}{nodeView ? nodeAmount.format(Math.abs(amount)) : fmtDVPN(amount, Math.abs(amount) < 0.01 ? 6 : 2)}</bdi> <small>tDVPN</small></span> : sol ? null : '—'}
                  {sol ? <span className="tbl-line"><bdi dir="ltr">{fmtSol(sol)}</bdi> <small>SOL</small></span> : null}
                </td>}
                <td>{event.txHash ?
                  <a className="wl-tx-link" title={event.txHash} aria-label={t('View {title} on Solana Explorer', { title: t(event.title) })}
                    href={`https://explorer.solana.com/tx/${encodeURIComponent(event.txHash)}?cluster=devnet`} target="_blank" rel="noreferrer">
                    <span>{shortAddr(event.txHash, 5, 4)}</span><MIcon name="open_in_new" size={13} />
                  </a> : <span className={failed ? 'wl-failed' : undefined}>{failed ? t('Failed') : '—'}</span>}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {events.length > 0 && <footer className="wl-pager">
        <span aria-live="polite">{pages > 1 ? t('Showing {start} to {end} of {events}', { start: start + 1, end, events: events.length }) : null}</span>
        <div className="wl-page-size">
          <span id="wl-size-label">{t('Rows per page')}</span>
          <div className="nd-hosting" role="group" aria-labelledby="wl-size-label">
            {PAGE_SIZES.map((n) => <button type="button" key={n} aria-pressed={size === n} onClick={() => changeSize(n)}>{n}</button>)}
          </div>
        </div>
        <nav aria-label={t('Wallet activity pages')}>
          <button className="btn btn-secondary btn-sm" disabled={current === 1} onClick={() => setPage(current - 1)} aria-label={t('Previous page')} title={t('Previous page')}>
            <MIcon name="chevron_left" size={16} />
          </button>
          <span>{t('Page {current} of {pages}', { current, pages })}</span>
          <button className="btn btn-secondary btn-sm" disabled={current === pages} onClick={() => setPage(current + 1)} aria-label={t('Next page')} title={t('Next page')}>
            <MIcon name="chevron_right" size={16} />
          </button>
        </nav>
      </footer>}
    </>
  );
}
