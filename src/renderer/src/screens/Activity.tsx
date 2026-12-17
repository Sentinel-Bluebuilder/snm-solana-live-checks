import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { keptAnswer, useKeptState } from '../lib/kept-answers';
import { PageHeader } from '../components/PageHeader';
import { MIcon } from '../components/MIcon';
import { useApp } from '../store/app';
import { fmtDVPNExact, fmtSol, shortAddr } from '../lib/format';
import { KIND_TONE } from '../lib/events';
import { TablePager, usePager } from '../components/TablePager';
import type { AppEvent, EventKind } from '../../../shared/types';
import './nodes.css';
import './activity.css';
import { type Msg, intlLocale, msg, rich, t } from '../i18n';

const PAGE_SIZE_KEY = 'activity.pageSize';

const compactTable = () => window.matchMedia('(max-width: 1200px)');

function subscribeToTableWidth(onChange: () => void) {
  const media = compactTable();
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

const showTypeColumn = () => !compactTable().matches;

const KIND_GROUPS: { id: string; label: Msg; kinds: EventKind[] }[] = [
  {
    id: 'deploy',
    label: msg('Deployments'),
    kinds: ['deploy-started', 'deploy-succeeded', 'deploy-failed'],
  },
  {
    id: 'node',
    label: msg('Node lifecycle'),
    kinds: [
      'node-started',
      'node-stopped',
      'node-restarted',
      'node-removed',
      'node-online',
      'node-unreachable',
      'node-registered',
    ],
  },
  {
    id: 'wallet',
    label: msg('Wallet'),
    kinds: ['wallet-created', 'wallet-restored', 'wallet-logout', 'balance-refreshed', 'store-recovered', 'nodes-recovered'],
  },
  {
    id: 'chain',
    label: msg('On chain'),
    kinds: ['specs-reported', 'specs-publish-failed', 'node-repriced', 'node-protocol-changed', 'node-hns-changed', 'node-redeemed', 'node-delisted', 'node-closed', 'bond-withdrawn', 'funds-swept'],
  },
  {
    id: 'withdraw',
    label: msg('Transfers'),
    kinds: ['withdraw-sent', 'withdraw-failed', 'withdraw-unsure'],
  },
  {
    id: 'test',
    label: msg('Test sessions'),
    kinds: ['node-test-passed', 'node-test-failed'],
  },
];

const KIND_LABEL: Record<EventKind, Msg> = {
  'wallet-created': msg('Wallet created'),
  'wallet-restored': msg('Wallet restored'),
  'wallet-logout': msg('Wallet logout'),
  'deploy-started': msg('Deploy started'),
  'deploy-succeeded': msg('Deploy succeeded'),
  'deploy-failed': msg('Deploy failed'),
  'node-started': msg('Node started'),
  'node-stopped': msg('Node stopped'),
  'node-restarted': msg('Node restarted'),
  'node-removed': msg('Node removed'),
  'node-unreachable': msg('Node down'),
  'node-online': msg('Node online'),
  'node-registered': msg('Node registered'),
  'specs-reported': msg('Specs reporting'),
  'specs-publish-failed': msg('Specs publish failed'),
  'withdraw-sent': msg('Transfer'),
  'withdraw-failed': msg('Transfer failed'),
  'withdraw-unsure': msg('Transfer not confirmed'),
  'balance-refreshed': msg('Balance refreshed'),
  'node-repriced': msg('Prices updated'),
  'node-protocol-changed': msg('Protocol changed'),
  'node-hns-changed': msg('HNS resolver'),
  'node-redeemed': msg('Vouchers redeemed'),
  'node-delisted': msg('Node delisted'),
  'node-closed': msg('Node closed (unbonding)'),
  'bond-withdrawn': msg('Bond returned'),
  'funds-swept': msg('Node key swept'),
  'node-test-passed': msg('Test session passed'),
  'node-test-failed': msg('Test session failed'),
  'store-recovered': msg('App data recovered'),
  'nodes-recovered': msg('Nodes recovered'),
};

const TONE_COLOR: Record<'ok' | 'err' | 'warn' | 'accent', string> = {
  ok: 'var(--green)',
  err: 'var(--red)',
  warn: 'var(--yellow)',
  accent: 'var(--accent)',
};

export function Activity({ scopeId, kinds }: { scopeId?: string; kinds?: EventKind[] } = {}) {
  const { nodes, navigate, route } = useApp();
  const showType = useSyncExternalStore(subscribeToTableWidth, showTypeColumn);
  const columnCount = showType ? 6 : 5;
  const initial =
    route.name === 'activity'
      ? { kinds: route.kinds, nodeId: route.nodeId }
      : { kinds, nodeId: undefined };
  // The last list shows at once after a reload or a return here, and is read again underneath (screen audit 2026-12-16).
  const eventsKey = `events:${scopeId ?? 'all'}`;
  const [events, setEvents] = useKeptState<AppEvent[]>(eventsKey, []);
  const [loading, setLoading] = useState(() => keptAnswer(eventsKey) === undefined);
  const [search, setSearch] = useState('');
  const [nodeId, setNodeId] = useState<'all' | string>(initial.nodeId ?? 'all');
  const [enabledKinds, setEnabledKinds] = useState<Set<EventKind>>(
    () =>
      new Set(
        initial.kinds && initial.kinds.length > 0
          ? initial.kinds
          : KIND_GROUPS.flatMap((g) => g.kinds),
      ),
  );

  const firstLoadRef = useRef(keptAnswer(eventsKey) === undefined);
  const cancelledRef = useRef(false);
  const [failed, setFailed] = useState(false);
  const load = useCallback(async () => {
    if (firstLoadRef.current) setLoading(true);
    try {
      const next = await window.api.events.list(5000);
      if (!cancelledRef.current) {
        setEvents(scopeId ? next.filter((event) => event.relatedNodeId === scopeId) : next);
        setFailed(false);
      }
    } catch (err) {
      // Said on the page: an unreadable record must not look like "No activity yet".
      console.warn('activity could not be read', err);
      if (!cancelledRef.current) setFailed(true);
    } finally {
      if (firstLoadRef.current && !cancelledRef.current) setLoading(false);
      firstLoadRef.current = false;
    }
  }, [scopeId]);

  useEffect(() => {
    cancelledRef.current = false;
    void load();
    // A batch deploy adds events many times a second: reload at most once a second, not per event.
    let timer: ReturnType<typeof setTimeout> | null = null;
    const off = window.api.events.onChanged(() => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void load();
      }, 1000);
    });
    return () => {
      cancelledRef.current = true;
      if (timer) clearTimeout(timer);
      off();
    };
  }, [load]);

  const nodeNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const n of nodes) m.set(n.id, n.moniker);
    return m;
  }, [nodes]);

  const allKinds = useMemo(() => KIND_GROUPS.flatMap((g) => g.kinds), []);
  const allOn = enabledKinds.size === allKinds.length;

  const setAll = (on: boolean) => {
    setEnabledKinds(on ? new Set(allKinds) : new Set());
  };

  const kindCounts = useMemo(() => {
    const m = new Map<EventKind, number>();
    const q = search.trim().toLowerCase();
    for (const e of events) {
      if (nodeId !== 'all' && e.relatedNodeId !== nodeId) continue;
      if (q) {
        const moniker = e.relatedNodeId ? nodeNameById.get(e.relatedNodeId) ?? '' : '';
        const haystack = [
          e.title,
          e.subtitle,
          e.kind,
          t(KIND_LABEL[e.kind]),
          e.txHash ?? '',
          moniker,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) continue;
      }
      m.set(e.kind, (m.get(e.kind) ?? 0) + 1);
    }
    return m;
  }, [events, search, nodeId, nodeNameById]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return events.filter((e) => {
      if (!enabledKinds.has(e.kind)) return false;
      if (nodeId !== 'all' && e.relatedNodeId !== nodeId) return false;
      if (!q) return true;
      const moniker = e.relatedNodeId ? nodeNameById.get(e.relatedNodeId) ?? '' : '';
      const haystack = [
        e.title,
        e.subtitle,
        e.kind,
        t(KIND_LABEL[e.kind]),
        e.txHash ?? '',
        moniker,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [events, search, nodeId, enabledKinds, nodeNameById]);

  const totalShown = filtered.length;
  const totalAll = events.length;

  // Which type chip is on: all kinds, exactly one group's kinds, or a custom set (from a link).
  const activeGroup = allOn
    ? 'all'
    : (KIND_GROUPS.find(
        (g) => g.kinds.length === enabledKinds.size && g.kinds.every((k) => enabledKinds.has(k)),
      )?.id ?? 'custom');
  const groupCount = (kinds: EventKind[]) => kinds.reduce((n, k) => n + (kindCounts.get(k) ?? 0), 0);
  const filtersOn = search.trim() !== '' || nodeId !== 'all' || !allOn;
  const clearFilters = () => {
    setSearch('');
    setNodeId('all');
    setAll(true);
  };

  // ─── Pagination (same footer as My Nodes) ───
  const pager = usePager(totalShown, PAGE_SIZE_KEY);
  const { setPage } = pager;
  useEffect(() => {
    setPage(0);
  }, [search, nodeId, enabledKinds, setPage]);
  const pageDays = groupByDay(filtered.slice(pager.rowStart, pager.rowEnd));
  const fitTen = !scopeId && pager.pageSize === 10;
  const fullPage = fitTen && pager.rowEnd - pager.rowStart === 10;
  // The count beside a day is the whole day's, also when its events go on on the next page.
  const perDay = useMemo(() => new Map(groupByDay(filtered).map(([day, list]) => [day, list.length])), [filtered]);
  const openNode = (id: string) => navigate({ name: 'node-details', id });

  return (
    <div className={scopeId ? 'flex flex-col gap-3' : 'ac-page flex flex-col gap-3'}>
      {!scopeId && <PageHeader
        title={t('Activity')}
        subtitle={t('Everything this app has done: deploys, nodes, wallet and tests.')}
        right={
          <button className="btn btn-secondary" onClick={() => void load()} disabled={loading}>
            <MIcon name="refresh" size={14} />
            {loading ? t('Loading…') : t('Refresh')}
          </button>
        }
      />}

      <div className="ac-card card overflow-hidden">
        <div className="ac-query-row">
          <div className="act-search ac-search">
            <span className="act-search-ic" aria-hidden>
              <MIcon name="search" size={16} />
            </span>
            <input
              className="field-input"
              placeholder={t('Search node, transaction or event')}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              aria-label={t('Search activity')}
            />
            {search && (
              <button type="button" className="act-clear" onClick={() => setSearch('')} title={t('Clear search')} aria-label={t('Clear search')}>
                <MIcon name="close" size={14} />
              </button>
            )}
          </div>
          {scopeId ? <button className="btn btn-secondary" onClick={() => void load()} disabled={loading}>
            <MIcon name="refresh" size={14} />
            {loading ? t('Loading…') : t('Refresh')}
          </button> : <label className="nd-protocol">
            <span>{t('Node')}</span>
            <select className="field-input" value={nodeId} onChange={(e) => setNodeId(e.target.value)}>
              <option value="all">{t('All nodes')}</option>
              {nodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.moniker}
                </option>
              ))}
            </select>
          </label>}
        </div>
        <div className="nd-filters">
          <span className="sr-only" role="status">{t('{totalShown} of {totalAll} events shown', { totalShown, totalAll })}</span>
          <div className="nd-hosting ac-types" role="group" aria-label={t('Filter by event type')}>
            <button type="button" aria-pressed={activeGroup === 'all'} onClick={() => setAll(true)}>
              {rich('All<0/>', undefined, [<span>{groupCount(allKinds)}</span>])}
            </button>
            {KIND_GROUPS.map((g) => (
              <button type="button" key={g.id} aria-pressed={activeGroup === g.id} onClick={() => setEnabledKinds(new Set(g.kinds))}>
                {t(g.label)}<span>{groupCount(g.kinds)}</span>
              </button>
            ))}
            {activeGroup === 'custom' && (
              <button type="button" aria-pressed onClick={() => setAll(true)} title={t('Opened from a link. Click for every type.')}>
                {rich('{size} types<0/>', { size: enabledKinds.size }, [<span>{totalShown}</span>])}
              </button>
            )}
          </div>
          {filtersOn && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={clearFilters}>
              {t('Clear filters')}
            </button>
          )}
        </div>

        <div key={pager.page} className="ac-scroll overflow-auto">
          <table aria-label={t('Activity')} className={`tbl tbl-tall ac-table ${fitTen ? 'ac-ten' : ''} ${fullPage ? 'ac-full-ten' : ''} ${pageDays.length > 1 ? 'ac-multiple-days' : ''}`}>
            <thead>
              <tr>
                <th scope="col" className="ac-time-col">{t('Time')}</th>
                <th scope="col" className="ac-event-col">{t('Event')}</th>
                {showType && <th scope="col" className="ac-type-col">{t('Type')}</th>}
                <th scope="col" className="ac-node-col">{t('Node')}</th>
                <th scope="col" className="ac-amount-col">{t('Amount')}</th>
                <th scope="col" className="ac-transaction-col">{t('Transaction')}</th>
              </tr>
            </thead>
            <tbody>
              {totalShown === 0 ? (
                <tr className="ac-status-row">
                  <td colSpan={columnCount}>
                    {loading ? (
                      <div className="loading-state" role="status">{t('Loading activity…')}</div>
                    ) : failed && totalAll === 0 ? (
                      <div className="empty-state" role="alert">
                        <MIcon name="error" size={24} />
                        <div className="empty-state-title">{t('The activity record could not be read')}</div>
                        <button className="btn btn-secondary" onClick={() => void load()}>{t('Retry')}</button>
                      </div>
                    ) : (
                      <div className="empty-state" role="status">
                        <MIcon name={totalAll === 0 ? 'history' : 'filter_alt'} size={24} />
                        <div className="empty-state-title">{totalAll === 0 ? t('No activity yet') : t('No matching events')}</div>
                        <div className="empty-state-body">
                          {totalAll === 0
                            ? t('Deploys, restarts, payouts and withdrawals show up here.')
                            : t('Try another search, node or type.')}
                        </div>
                      </div>
                    )}
                  </td>
                </tr>
              ) : pageDays.map(([day, list]) => (
                <DayRows
                  key={day}
                  label={dayLabel(list[0].timestamp)}
                  list={list}
                  total={perDay.get(day) ?? list.length}
                  nodeNameById={nodeNameById}
                  openNode={openNode}
                  showType={showType}
                />
              ))}
            </tbody>
          </table>
        </div>
        {totalShown > 0 && <TablePager pager={pager} />}
      </div>
    </div>
  );
}

// ─── Parts ───

/** A day divider, then that day's events on this page. */
function DayRows({
  label,
  list,
  total,
  nodeNameById,
  openNode,
  showType,
}: {
  label: string;
  list: AppEvent[];
  total: number;
  nodeNameById: Map<string, string>;
  openNode: (id: string) => void;
  showType: boolean;
}) {
  return (
    <>
      <tr className="ac-day tbl-group">
        <td colSpan={showType ? 6 : 5}>
          {label}
          <span>{total} {total === 1 ? t('event') : t('events')}</span>
        </td>
      </tr>
      {list.map((e) => (
        <EventRow
          key={e.id}
          e={e}
          daySummary={`${label}, ${total} ${total === 1 ? t('event') : t('events')}`}
          moniker={e.relatedNodeId ? nodeNameById.get(e.relatedNodeId) ?? null : null}
          openNode={openNode}
          showType={showType}
        />
      ))}
    </>
  );
}

/** One event: time, what happened, its type, its node, the amount, and the transaction. */
function EventRow({ e, daySummary, moniker, openNode, showType }: { e: AppEvent; daySummary: string; moniker: string | null; openNode: (id: string) => void; showType: boolean }) {
  const tone = KIND_TONE[e.kind];
  const ts = new Date(e.timestamp);
  const type = t(KIND_LABEL[e.kind]);
  return (
    <tr>
      <td className="mono-inline" style={{ color: 'var(--text-muted)', whiteSpace: 'nowrap' }} title={ts.toLocaleString(intlLocale())}>
        {ts.toLocaleTimeString(intlLocale(), { hour: '2-digit', minute: '2-digit' })}
        <span className="ac-event-date" title={daySummary}>
          {ts.toLocaleDateString(intlLocale(), { month: 'short', day: 'numeric', year: ts.getFullYear() !== new Date().getFullYear() ? 'numeric' : undefined })}
        </span>
      </td>
      <td className="ac-event-cell">
        <div className="ac-event-content">
          <span className="act-dot" style={{ background: tone === 'accent' ? 'var(--border-hover)' : TONE_COLOR[tone] }} aria-hidden />
          <div className="ac-event-text">
            <div className="tbl-line" style={{ color: 'var(--text)', fontWeight: 500 }} title={t(e.title)}>
              {t(e.title)}
            </div>
            {e.subtitle && (
              <div className="tbl-sub" title={t(e.subtitle)}>
                {t(e.subtitle)}
              </div>
            )}
          </div>
        </div>
      </td>
      {showType && <td className="ac-type-col uppercase text-[11px] tracking-wider" style={{ color: 'var(--text-muted)' }}>
        <span className="tbl-line" title={type}>{type}</span>
      </td>}
      <td className="ac-node-cell">
        {moniker && e.relatedNodeId ? (
          <button type="button" className="act-link node-name-label" dir="auto" onClick={() => openNode(e.relatedNodeId!)} title={t('Open {moniker}', { moniker })}>
            {moniker}
          </button>
        ) : (
          <span className="act-none">{'—'}</span>
        )}
      </td>
      <td className="mono-inline">
        {typeof e.amountDVPN === 'number' && e.amountDVPN !== 0 ? (
          <span style={{ color: e.amountDVPN > 0 ? 'var(--green)' : 'var(--text)' }}>
            <bdi dir="ltr">{e.amountDVPN > 0 ? '+' : ''}{fmtDVPNExact(e.amountDVPN)}</bdi> tDVPN
          </span>
        ) : e.amountSOL ? null : (
          <span className="act-none">{'—'}</span>
        )}
        {e.amountSOL ? <div><bdi dir="ltr">{fmtSol(e.amountSOL)}</bdi> SOL</div> : null}
      </td>
      <td style={{ whiteSpace: 'nowrap' }}>
        {e.txHash ? (
          <a
            className="act-tx"
            href={`https://explorer.solana.com/tx/${e.txHash}?cluster=devnet`}
            target="_blank"
            rel="noopener noreferrer"
            title={t('Open on Solana Explorer (devnet)')}
          >
            {shortAddr(e.txHash, 4, 4)}
            <MIcon name="open_in_new" size={12} />
          </a>
        ) : (
          <span className="act-none">{'—'}</span>
        )}
      </td>
    </tr>
  );
}

// ─── Day grouping ───

function groupByDay(list: AppEvent[]): [string, AppEvent[]][] {
  const m = new Map<string, AppEvent[]>();
  for (const e of list) {
    const k = new Date(e.timestamp).toDateString();
    const arr = m.get(k);
    if (arr) arr.push(e);
    else m.set(k, [e]);
  }
  return [...m.entries()];
}

function dayLabel(iso: string): string {
  const d = new Date(iso);
  const today = new Date();
  const yest = new Date();
  yest.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return t('Today');
  if (d.toDateString() === yest.toDateString()) return t('Yesterday');
  return d.toLocaleDateString(intlLocale(), {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric',
  });
}
