import type { CSSProperties } from 'react';
import { fmtBytes, count as countFormat } from '../lib/format';
import { ReportExport } from '../components/ReportExport';
import { ReportHistory } from '../components/ReportHistory';
import type { Route } from '../store/app';
import { useRefreshing } from '../lib/use-refreshing';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { keepAnswer, keptAnswer, useKeptState } from '../lib/kept-answers';
import { EARNINGS_RANGES, type DeployedNode, type EarningsBar, type EarningsRange, type NodeLiveStatus } from '../../../shared/types';
import { averageDays } from '../lib/on-record';
import {
  PAID_BY,
  usageBytes,
  type PaidBy,
  type UsageExport, type SessionSort, type UsageTableSelection,
  type UsageFilter,
  type UsageMeasure,
  type UsageNodeRow,
  type UsagePeople,
  type UsageQuery,
  type UsageSessionRow,
  type UsageSplit,
  type UsageSummary,
  type UsageUsers,
  type UserSort,
} from '../../../shared/usage';
import { PageHeader } from '../components/PageHeader';
import { NodeReportLink } from '../components/NodeReportLink';
import { ReportShareBar } from '../components/ReportShareBar';
import { MIcon } from '../components/MIcon';
import { CountryFlag } from '../components/CountryFlag';
import { barLabel } from '../components/EarningsChart';
import { UsageChart } from '../components/UsageChart';
import { connectedOf, unnamedText, usersText } from '../lib/users';
import { onNodeRead } from '../lib/node-read';
import { UsersChart } from '../components/UsersChart';
import { TablePager, useInventoryScroll, usePager } from '../components/TablePager';
import { useApp } from '../store/app';
import { countryName } from '../lib/country-name';
import { relativeTime, shortAddr, fmtShare } from '../lib/format';
import {
  DEFAULT_VIEW,
  PAID_BY_COLOR,
  PAID_BY_LABEL,
  PAID_BY_SHORT,
  PROTOCOLS,
  PROTOCOL_IDS,
  clean,
  duration,
  inUnit,
  isFiltered,
  protocolName,
  saveView,
  savedView,
  unitFor,
  withUnit,
  type Unit,
} from '../lib/usage-view';
import { ReportNodeStatus, StatusChip } from './Nodes';
import { reportStatusExamples } from '../lib/report-status-examples';
import { type Msg, dateFormat, msg, numberFormat, t } from '../i18n';
import { Figure } from './earnings-tabs/parts';
import './nodes.css';
import './earnings.css';
import './usage.css';

/**
 * Usage: how many people used the nodes, how much they used, how it was paid, and on which node.
 *
 * Three levels: how many and how much (the strip), how and when (users, then data and time), which
 * node, which user and which session (the tables and their opened rows). Data is the main figure; one switch turns the chart, the
 * payment card and the table to connected time. A filter applies to every figure on the page.
 * Everything comes from the usage ledger (main/services/usage.ts), which also keeps removed nodes.
 */

const RANGE_LABEL: Record<EarningsRange, Msg> = { '24h': msg('24 hours'), '7d': msg('7 days'), '30d': msg('30 days'), '90d': msg('90 days'), all: msg('All time') };
const day = dateFormat({ day: 'numeric', month: 'short', year: 'numeric' });
const dateTime = dateFormat({ day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const clock = dateFormat({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const count = countFormat;
const averageUsers = numberFormat({ maximumFractionDigits: 1 });
const fractionalUsers = numberFormat({ maximumSignificantDigits: 2 });
const perUser = numberFormat({ minimumFractionDigits: 2, maximumFractionDigits: 2 });
const hourLabel = (hour: number): string => clock.format(new Date(2024, 0, 1, hour % 24));
const share = fmtShare;
const ago = (at: number): string => relativeTime(new Date(at).toISOString());

/** Every byte of a row, with those whose direction was not recorded. */
const served = (u: { rx: number; tx: number; mixed: number }): number => usageBytes(u) + u.mixed;

// ─── Data ───

interface UsageData {
  error?: string;
  summary: UsageSummary | null;
  rows: UsageNodeRow[];
  state: 'loading' | 'ready' | 'error';
  /** The view the figures are for; another one while the next answer loads, or when it failed. */
  shown: UsageQuery | null;
  /** Goes up with every answer, so opened rows and the user list are read again as well. */
  loads: number;
  reload: () => void;
}

/** The ledger's answer for a view; the last answer stays on screen while the next one loads. */
function useUsageData(q: UsageQuery): UsageData {
  // The last answer of this view shows at once after a reload or a remount, and is read again underneath.
  const keyOf = `usage:${JSON.stringify(q)}`;
  const [data, setData] = useState<Omit<UsageData, 'reload'>>(() => keptAnswer<Omit<UsageData, 'reload'>>(keyOf) ?? { summary: null, rows: [], state: 'loading', shown: null, loads: 0 });
  const request = useRef(0);
  const reload = useCallback(() => {
    const mine = ++request.current;
    async function read() {
      try {
        const summary = await window.api.usage.summary(q);
        if (mine !== request.current) return;
        const rows = await window.api.usage.nodes(q, summary.end);
        if (mine === request.current) setData(d => {
          const next = { summary, rows, state: 'ready' as const, shown: q, loads: d.loads + 1 };
          keepAnswer(`usage:${JSON.stringify(q)}`, next);
          return next;
        });
      } catch (err) {
        console.warn('usage: read failed', err);
        if (mine === request.current) setData(d => ({ ...d, state: 'error', error: err instanceof Error ? err.message : undefined }));
      }
    }
    void read();
  }, [q]);
  useEffect(() => {
    reload();
    const every = window.setInterval(reload, 60_000);
    // A node was read: the other pages show the new figures at once, so this one does as well.
    const stop = onNodeRead(reload);
    return () => {
      ++request.current;
      window.clearInterval(every);
      stop();
    };
  }, [reload]);
  return { ...data, reload };
}

// ─── Small parts ───

function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T|undefined; options: ReadonlyArray<readonly [T, string, number?]>; onChange: (v: T) => void }) {
  return (
    <div className="nd-hosting" role="group" aria-label={label}>
      {options.map(([key, text, n]) => (
        <button type="button" key={key} aria-pressed={value === key} onClick={() => onChange(key)}>
          {text}
          {n !== undefined && <span>{n}</span>}
        </button>
      ))}
    </div>
  );
}

// Same as the Earnings one: a loading card says so on screen, never a bare box.
const Skeleton = ({ height }: { height: number }) => (
  <div className="er-skeleton loading-region" data-skeleton style={{ height }} role="status" aria-busy="true">
    <span className="er-skeleton-label"><span className="boot-pending-ring" aria-hidden="true" />{t('Loading…')}</span>
  </div>
);

function Protocol({ id }: { id: string }) {
  const p = PROTOCOLS[id as keyof typeof PROTOCOLS];
  return <span className="us-proto">{p && <img src={p.logo} alt="" />}{protocolName(id)}</span>;
}

function PaymentLabel({ method, short = false }: { method: PaidBy; short?: boolean }) {
  const label = t(PAID_BY_LABEL[method]);
  return (
    <span className="us-payment-label">
      <i className="us-dot" aria-hidden="true" style={{ background: PAID_BY_COLOR[method] }} />
      <span className="row-text" title={label}>{short ? t(PAID_BY_SHORT[method]) : label}</span>
    </span>
  );
}

function ExportMenu({ onExport, disabled }: { onExport: (what: UsageExport) => void; disabled: boolean }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    if (disabled) {
      setOpen(false);
      return;
    }
    const away = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      trigger.current?.focus();
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', key);
    };
  }, [open, disabled]);
  const item = (what: UsageExport, text: string) => (
    <button type="button" onClick={() => {
      setOpen(false);
      trigger.current?.focus();
      onExport(what);
    }}>{text}</button>
  );
  return (
    <div className="us-menu" ref={box}>
      <button type="button" ref={trigger} className="btn btn-secondary" disabled={disabled} aria-expanded={open && !disabled} onClick={() => setOpen(!open)} title={t('Save what this page shows as a CSV file')}>
        <MIcon name="download" size={15} />{t('Export CSV')}
      </button>
      {open && !disabled && (
        <div className="us-menu-list">
          {item('usage', t('Usage per node and day'))}
          {item('users', t('Users'))}
          {item('sessions', t('Sessions'))}
          {item('months', t('Months'))}
        </div>
      )}
    </div>
  );
}

// ─── Filter ───

interface Place {
  nodeId: string;
  moniker: string;
  country?: string;
}

function toggled<T extends string>(list: T[] | undefined, value: T): T[] {
  return list?.includes(value) ? list.filter((x) => x !== value) : [...(list ?? []), value];
}

function FilterPanel({ id, filter, places, onChange, locked }: { id: string; locked: boolean; filter: UsageFilter; places: readonly Place[]; onChange: (f: UsageFilter) => void }) {
  const countries = [...new Set([...places.map((p) => p.country?.toUpperCase() ?? ''), ...(filter.country ?? [])])].filter((c) => /^[A-Z]{2}$/.test(c))
    .sort((a, b) => countryName(a).localeCompare(countryName(b)));
  const nodes = [...places].sort((a, b) => a.moniker.localeCompare(b.moniker));
  const set = (patch: UsageFilter) => onChange(clean({ ...filter, ...patch }));
  const option = (key: string, on: boolean, toggle: () => void, text: ReactNode) => (
    <button type="button" key={key || 'none'} className="us-option" aria-pressed={on} onClick={toggle}>{text}</button>
  );
  const group = (label: string, content: ReactNode) => (
    <div className="us-filter-group" role="group" aria-label={label}>
      <span>{label}</span>
      <div className="us-options">{content}</div>
    </div>
  );
  return (
    <section className="card us-filters" id={id} aria-label={t('Filter')}>
      {group(t('Payment'), PAID_BY.map((k) => option(k, Boolean(filter.paidBy?.includes(k)), () => set({ paidBy: toggled(filter.paidBy, k) }), <PaymentLabel method={k} />)))}
      {group(t('Protocol'), [...PROTOCOL_IDS, ''].map((k) => option(k, Boolean(filter.protocol?.includes(k)), () => set({ protocol: toggled(filter.protocol, k) }), <Protocol id={k} />)))}
      {!locked && group(t('Hosting'), (['cloud', 'local', 'unknown'] as const).map((k) => option(k, Boolean(filter.hosting?.includes(k)),
        () => set({ hosting: toggled(filter.hosting, k) }), k === 'cloud' ? t('Cloud') : k === 'local' ? t('Local') : t('Unknown'))))}
      {countries.length > 0 && group(t('Country'), countries.map((k) => option(k, Boolean(filter.country?.includes(k)), () => set({ country: toggled(filter.country, k) }), <><CountryFlag code={k} />{countryName(k)}</>)))}
      {nodes.length > 1 && group(t('Node'), (
        <select className="field-input" aria-label={t('Node')} value={filter.nodeId?.[0] ?? ''} onChange={(e) => set({ nodeId: e.target.value ? [e.target.value] : undefined })}>
          <option value="">{t('All nodes')}</option>
          {nodes.map((n) => <option key={n.nodeId} value={n.nodeId}>{n.moniker}</option>)}
        </select>
      ))}
    </section>
  );
}

function FilterChips({ filter, nodeName, onChange }: { filter: UsageFilter; nodeName: (id: string) => string; onChange: (f: UsageFilter) => void }) {
  const chips: Array<{ key: string; kind: keyof UsageFilter; text: string; remove: () => void }> = [];
  const add = <T extends string>(kind: keyof UsageFilter, list: T[] | undefined, text: (v: T) => string) => {
    for (const v of list ?? []) chips.push({ key: `${kind}:${v}`, kind, text: text(v), remove: () => onChange(clean({ ...filter, [kind]: list!.filter((x) => x !== v) })) });
  };
  add('paidBy', filter.paidBy, (k) => t(PAID_BY_LABEL[k]));
  add('protocol', filter.protocol, (k) => (k ? protocolName(k) : t('Protocol not reported')));
  add('hosting', filter.hosting, (k) => (k === 'cloud' ? t('Cloud') : k === 'local' ? t('Local') : t('Unknown')));
  add('country', filter.country, countryName);
  add('nodeId', filter.nodeId, nodeName);
  return chips.map((c) => (
    <span className="us-chip" key={c.key}>
      <span className={c.kind === 'nodeId' ? 'node-name-label' : undefined} dir="auto" title={c.text}>{c.text}</span>
      <button type="button" onClick={c.remove} aria-label={t('Remove filter {name}', { name: c.text })} title={t('Remove filter {name}', { name: c.text })}><MIcon name="close" size={14} /></button>
    </span>
  ));
}

// ─── How it is paid ───

function PaidCard({ summary, unit, filter, onFilter, standalone }: { standalone?: boolean; summary: UsageSummary; unit: Unit; filter: UsageFilter; onFilter: (f: UsageFilter) => void }) {
  const { measure, byPayment } = summary;
  const main = (k: PaidBy): number => (measure === 'data' ? served(byPayment[k]) : byPayment[k].seconds);
  const total = PAID_BY.reduce((s, k) => s + main(k), 0);
  const only = filter.paidBy?.length === 1 ? filter.paidBy[0] : undefined;
  const bytes = served(summary);
  const dataUnit = unitFor('data', bytes);
  const unreported = byPayment.unknown;
  const hasUnreported = unreported.sessions > 0 || served(unreported) > 0 || unreported.seconds > 0;
  const types = PAID_BY.filter(method => method !== 'unknown' || hasUnreported || only === 'unknown');
  return (
    <section className={standalone ? 'card er-card' : 'er-card'} aria-labelledby="us-paid-title">
      <header className="card-header er-card-h"><h2 className="card-title" id="us-paid-title">{t('Usage by payment type')}</h2></header>
      <div className="er-card-b">
        <div className="us-payment-columns">
          <div className="us-payment-head">
            <span>{t('Payment')}</span>
            <span>{t(measure === 'data' ? 'Data served' : 'Connected time')}</span>
            <span>{t('Share')}</span>
          </div>
          <ul className="us-paid">
            {types.map((method) => {
              const payment = byPayment[method];
              const selected = only === method;
              return (
                <li key={method}>
                  <button type="button" aria-pressed={selected} onClick={() => onFilter(clean({ ...filter, paidBy: selected ? undefined : [method] }))}
                    title={selected ? t('Show all payment types') : t('Show only this payment type')}>
                    <PaymentLabel method={method} />
                    <span className="us-paid-main">{withUnit(main(method), unit)}</span>
                    <span className="us-paid-share">{share(main(method), total)}</span>
                    <ReportShareBar amount={main(method)} total={total} color={PAID_BY_COLOR[method]} />
                    <small>
                      {measure === 'data' ? t('{time} connected', { time: duration(payment.seconds) }) : withUnit(served(payment), dataUnit)}
                      {', '}
                      {payment.sessions === 1 ? t('{count} session', { count: 1 }) : t('{count} sessions', { count: count.format(payment.sessions) })}
                    </small>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
        {hasUnreported && <p className="us-note">{t('Nodes on an older image do not report per GB or per hour.')}</p>}
      </div>
    </section>
  );
}

function FactGroup({ label, heading, children }: { label: string; heading: boolean; children: ReactNode }) {
  if (!heading) return <>{children}</>;
  return <div className="us-history-group">
    <h3 className="card-title">{label}</h3>
    <dl className="er-chart-summary" aria-label={label}>{children}</dl>
  </div>;
}

function UsageChartFacts({ summary, unfilteredLeases, underChart = false }: { summary: UsageSummary; unfilteredLeases: boolean; underChart?: boolean }) {
  const bytes = served(summary);
  const total = summary.measure === 'data' ? bytes : summary.seconds;
  const unit = unitFor(summary.measure, total);
  const dataUnit = unitFor('data', bytes);
  const days = averageDays(summary);
  const barTotal = (b: EarningsBar): number => b.values.reduce((s, v) => s + v, 0);
  const best = summary.bars.reduce<EarningsBar | undefined>((top, b) => (barTotal(b) > (top ? barTotal(top) : 0) ? b : top), undefined);

  const Container = underChart ? 'dl' : 'div';
  return (
    <Container className="us-chart-facts">
        <FactGroup label={t('Traffic')} heading={!underChart}>
          {!underChart && <div className="us-traffic-total"><dt>{t('Total')}</dt><dd>{withUnit(bytes, dataUnit)}</dd></div>}
          <div><dt>{t('Downloaded by users')}</dt><dd>{withUnit(summary.tx, dataUnit)}</dd></div>
          <div><dt>{t('Uploaded by users')}</dt><dd>{withUnit(summary.rx, dataUnit)}</dd></div>
          {!underChart && summary.mixed > 0 && <div><dt>{t('Direction not recorded')}</dt><dd>{withUnit(summary.mixed, dataUnit)}</dd></div>}
        </FactGroup>
      <FactGroup label={t('Trend')} heading={!underChart}>
        <div><dt>{t('Average per day')}</dt><dd>{days === undefined ? '—' : withUnit(total / days, unit)}</dd></div>
        <div><dt>{t('Previous period')}</dt><dd>{summary.previous === undefined ? '—' : withUnit(summary.previous, unit)}</dd></div>
        {best && !underChart && (
          <div>
            <dt>{summary.bucket === 'hour' ? t('Best hour') : summary.bucket === 'day' ? t('Best day') : t('Best week')}</dt>
            <dd title={withUnit(barTotal(best), unit)}>{barLabel(best, summary.bucket)}</dd>
          </div>
        )}
        {/* Over 30 days this would repeat the total. */}
        {!underChart && days !== undefined && summary.coversRange && summary.range !== '24h' && summary.range !== '30d' && bytes > 0 && (
          <div><dt>{t('Estimate for 30 days, at the rate of this range')}</dt><dd>{withUnit((bytes / days) * 30, dataUnit)}</dd></div>
        )}
      </FactGroup>
      <FactGroup label={t('Activity')} heading={!underChart}>
        {!underChart && <div><dt>{t('Sessions')}</dt><dd>{count.format(summary.sessions)}</dd></div>}
        <div><dt>{t('Average per session')}</dt><dd>{summary.sessions > 0 ? duration(summary.seconds / summary.sessions) : '—'}</dd></div>
        <div>
          <dt>{t('Provider leases')}</dt>
          <dd>{summary.leaseProviders === 0 ? t('No provider leases') : summary.leaseProviders === 1 ? t('{count} leasing provider', { count: 1 }) : t('{count} leasing providers', { count: count.format(summary.leaseProviders) })}
            {unfilteredLeases && <small className="er-detail-note">{t('All payment types and protocols')}</small>}
          </dd>
        </div>
      </FactGroup>
    </Container>
  );
}

/** By local hour of day, 24 cells, midnight first. */
function BusiestHours({ hours, measure }: { hours: readonly number[]; measure: UsageMeasure }) {
  const [selected, setSelected] = useState<number | null>(null);
  const top = Math.max(...hours);
  if (!(top > 0)) return null;
  const best = hours.indexOf(top);
  const hour = selected ?? best;
  const sum = hours.reduce((total, value) => total + value, 0);
  const unit = unitFor(measure, top);
  const reading = {
    from: hourLabel(hour), to: hourLabel(hour + 1),
    amount: withUnit(hours[hour], unit), share: fmtShare(hours[hour], sum),
  };
  return (
    <div className="er-hours">
      <div className="er-hours-title">{t('Busiest hours')}</div>
      <div className="er-hours-cells us-hour-cells" role="group" aria-label={t('Usage by hour of the day')}>
        {hours.map((value, h) => {
          const label = `${hourLabel(h)} – ${hourLabel(h + 1)}: ${withUnit(value, unit)}`;
          return <button type="button" key={h} onClick={() => setSelected(h)} aria-pressed={hour === h}
            aria-label={label} title={label} style={{ '--hour-intensity': value > 0 ? 0.18 + 0.82 * (value / top) : 0.06 } as CSSProperties} />;
        })}
      </div>
      <div className="er-hours-axis" aria-hidden>{[0, 6, 12, 18].map((h) => <span key={h}>{hourLabel(h)}</span>)}</div>
      <p className="er-hours-note" aria-live="polite">{hour === best
        ? t('Peak usage was {from}–{to} ({amount}, {share} of total).', reading)
        : t('From {from} to {to}, usage was {amount} ({share} of total).', reading)}</p>
    </div>
  );
}

// ─── Users ───
// One user is one wallet. Sessions whose user the node did not name are never shown as users: they
// turn a count into "at least" and are written out beside it.

function UsageTabStats({ tab, summary }: { tab: 'Users' | 'Sessions'; summary: UsageSummary }) {
  const { people, sessions, seconds } = summary;
  const bytes = served(summary);
  const data = unitFor('data', bytes);
  const time = unitFor('time', seconds);
  const figures = tab === 'Users' ? [
    [t('Users'), usersText(people.users, people.unnamed), people.unnamed ? t('Minimum users this period') : t('Unique wallets this period')],
    [t('New'), count.format(people.fresh), t('Their first session on record started in this range.')],
    [t('Returning'), count.format(people.returning), t('They were connected before this range as well.')],
    [t('Sessions per user'), people.users ? perUser.format((sessions - people.unnamed) / people.users) : '—', t('Identified users')],
  ] : [
    [t('Sessions'), count.format(sessions), t(RANGE_LABEL[summary.range])],
    [t('Connected time'), withUnit(seconds, time), t(sessions === 1 ? '{count} session' : '{count} sessions', { count: count.format(sessions) })],
    [t('Average per session'), sessions ? duration(seconds / sessions) : '—', t('Connected time')],
    [t('Data served'), withUnit(bytes, data), t('Uploads and downloads')],
  ];
  return (
    <dl className="er-strip us-tab-stats" aria-label={t('Selected period')}>
      {figures.map(([label, value, hint]) => (
        <div className="er-kpi" key={label}>
          <dt className="er-label">{label}</dt>
          <dd className="er-figure" title={hint}>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function UsersCard({ summary, filter, onFilter }: { summary: UsageSummary; filter: UsageFilter; onFilter: (f: UsageFilter) => void }) {
  const { people } = summary;
  const only = filter.paidBy?.length === 1 ? filter.paidBy[0] : undefined;
  const types = PAID_BY.filter(method => method !== 'unknown' || only === 'unknown' || people.byPayment.unknown > 0 || summary.byPayment.unknown.sessions > 0);
  let best: EarningsBar | undefined;
  let peak = 0;
  let userPeriods = 0;
  for (const bar of people.bars) {
    const users = bar.values[0] + bar.values[1];
    userPeriods += users;
    if (users > peak) { peak = users; best = bar; }
  }
  const mean = people.bars.length ? userPeriods / people.bars.length : 0;
  return (
    <div className="er-grid">
      <section className="card er-card" aria-labelledby="us-users-title">
        <header className="card-header er-card-h us-trend-header">
          <h2 className="card-title" id="us-users-title">{t('Users over time')}</h2>
        </header>
        <div className="er-card-b">
          <UsersChart people={people} bucket={summary.bucket} height={208} showLegend showCaption={false} />
          {people.unnamed > 0 && <p className="us-trend-note" title={t('Unnamed sessions')}><MIcon name="info" size={14} />{unnamedText(people.unnamed)}</p>}
        </div>
      </section>
      <section className="card er-card us-payment-users" aria-labelledby="us-who-title">
        <header className="card-header er-card-h">
          <h2 className="card-title" id="us-who-title">{t('Users by payment type')}</h2>
          <dl className="us-payment-total"><dt>{t('Identified users')}</dt><dd>{count.format(people.users)}</dd></dl>
        </header>
        <div className="us-payment-body">
          <div className="us-payment-labels" aria-hidden="true">
            <span>{t('Payment')}</span><span>{t('Users')}</span><span>{t('Share')}</span>
          </div>
          <ul className="us-payment-rows">
            {types.map(k => {
              const users = people.byPayment[k];
              const sessions = summary.byPayment[k].sessions;
              const unreported = users === 0 && sessions > 0;
              const hasShare = people.users > 0 && !unreported;
              return (
                <li key={k}>
                  <button type="button" aria-pressed={only === k}
                    onClick={() => onFilter(clean({ ...filter, paidBy: only === k ? undefined : [k] }))}
                    title={only === k ? t('Show all payment types') : t('Show only this payment type')}>
                    <PaymentLabel method={k} />
                    <span className="us-method-count" title={unreported ? unnamedText(sessions) : undefined}>{unreported ? '—' : count.format(users)}</span>
                    <span className="us-method-share">{hasShare ? share(users, people.users) : ''}</span>
                    <ReportShareBar amount={hasShare ? users : 0} total={people.users} color={PAID_BY_COLOR[k]} />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
        <dl className="us-payment-stats">
          <div>
            <dt>{summary.bucket === 'hour' ? t('Most users in an hour') : summary.bucket === 'day' ? t('Most users in a day') : t('Most users in a week')}</dt>
            <dd>{best ? count.format(peak) : '—'}</dd>
            {best && <dd><bdi>{barLabel(best, summary.bucket)}</bdi></dd>}
          </div>
          <div>
            <dt>{summary.bucket === 'hour' ? t('Average hourly users') : summary.bucket === 'day' ? t('Average daily users') : t('Average weekly users')}</dt>
            <dd>{best ? (mean < 1 ? fractionalUsers : averageUsers).format(mean) : '—'}</dd>
            {best && <dd>{t(RANGE_LABEL[summary.range])}</dd>}
          </div>
        </dl>
      </section>
    </div>
  );
}

function UsersTable({ query, end, version, people, onExport, places }: { places: ReadonlyMap<string, Place>; onExport:(selection:UsageTableSelection)=>void; query: UsageQuery; end: number; version: number; people: UsagePeople }) {
  const { measure } = query;
  const connected = connectedOf(people);
  const [chosen, setChosen] = useState<{ key: UserSort; up: boolean } | null>(null);
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<string | null>(null);
  const [list, setList] = useKeptState<UsageUsers | null>(`usage-users:${JSON.stringify(query)}`, null);
  const [failed, setFailed] = useState(false);
  const pager = usePager(list?.total ?? 0, 'usage.users.pageSize');
  const by = chosen ?? { key: measure, up: false };
  // Another search starts on its first page.
  const find = (text: string): void => {
    setSearch(text);
    pager.setPage(0);
  };
  const typed = search.replace(/[^0-9A-Za-z]/g, '').slice(0, 44);
  const page = useMemo(() => ({ limit: pager.pageSize, offset: pager.rowStart, sort: by.key, up: by.up, search: typed || undefined }), [pager.pageSize, pager.rowStart, by.key, by.up, typed]);
  const request = useMemo(() => ({ query, page, end, version }), [query, page, end, version]);
  const [completed, setCompleted] = useState<typeof request>();
  useEffect(() => {
    let live = true;
    window.api.usage.users(request.query, request.page, request.end).then(
      (u) => {
        if (!live) return;
        setList(u);
        setCompleted(request);
        setFailed(false);
      },
      (err: unknown) => {
        console.warn('usage: users not read', err);
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [request]);
  const rows = list?.rows ?? [];
  const data = unitFor('data', rows.reduce((m, u) => Math.max(m, usageBytes(u)), 0));
  const time = unitFor('time', rows.reduce((m, u) => Math.max(m, u.seconds), 0));
  const head = (key: UserSort, label: string, className: string, unit?: string) => (
    <th scope="col" className={className} aria-sort={by.key === key ? (by.up ? 'ascending' : 'descending') : 'none'}>
      <button type="button" className="er-sort" onClick={() => setChosen({ key, up: by.key === key ? !by.up : false })}>
        <span>{label}{unit && <> <span className="er-unit">({unit})</span></>}</span>
        {by.key === key && <MIcon name={by.up ? 'arrow_upward' : 'arrow_downward'} size={12} />}
      </button>
    </th>
  );
  return (
    <section className="card er-card us-user-list" aria-labelledby="us-userlist-title">
      <header className="us-users-h">
        <div className="us-users-intro">
          <h2 id="us-userlist-title" title={t('Traffic and duration cover the full sessions that overlapped this period.')}>{t('Users')} <span>{usersText(people.users, people.unnamed)}</span></h2>
        </div>
        <dl className="us-live-reading">
          <div><dt>{t('Connected now')}</dt><dd className={connected ? undefined : 'us-reading-unknown'} title={connected ? undefined : t('Not known who is connected now')}>{connected ? usersText(connected.users, connected.unnamed) : t('Unknown')}</dd></div>
          <div><dt>{t('Open sessions')}</dt><dd>{connected ? count.format(connected.sessions) : '—'}</dd></div>
          <div><dt>{t('Reporting nodes')}</dt><dd>{count.format(people.nowNodes)}</dd></div>
        </dl>
      </header>
      <div className="us-user-actions">
        <div className="act-search er-search">
          <span className="act-search-ic" aria-hidden><MIcon name="search" size={16} /></span>
          <input className="field-input" value={search} onChange={(e) => find(e.target.value)} placeholder={t('Search wallet address')} aria-label={t('Search users')} />
          {search && <button type="button" className="act-clear" onClick={() => find('')} title={t('Clear search')} aria-label={t('Clear search')}><MIcon name="close" size={14} /></button>}
        </div>
        <button className="btn btn-ghost btn-sm" disabled={!list?.total || failed || completed !== request} onClick={() => onExport({ search: page.search, sort: page.sort, up: page.up })}><MIcon name="download" size={14}/>{t('Export this table')}</button>
      </div>
      {people.unnamed > 0 && list && list.unnamed.sessions > 0 && (
        <p className="er-attention">
          <MIcon name="warning" size={15} className="us-unnamed-warning-icon" />
          <span>{unnamedText(list.unnamed.sessions)} {t('They are not in this list: {data} in {time}.', { data: withUnit(usageBytes(list.unnamed), unitFor('data', usageBytes(list.unnamed))), time: duration(list.unnamed.seconds) }).replace(/\.\.$/, '.')}</span>
        </p>
      )}
      <div className="us-user-scroll">
      <table className="tbl er-table us-users">
        <thead>
          <tr>
            <th scope="col" className="er-l">{t('User')}</th>
            {head('last', t('Last seen'), 'er-l')}
            {head('nodes', t('Nodes'), 'er-r')}
            <th scope="col" className="us-c-paid-by">{t('Paid by')}</th>
            {head('data', t('Data'), 'er-r', data.name)}
            {head('time', t('Connected time'), 'er-r', time.name)}
            {head('sessions', t('Sessions'), 'er-r')}
          </tr>
        </thead>
        {!failed && list && rows.map((u) => {
          const isOpen = open === u.user;
          const toggle = () => setOpen(isOpen ? null : u.user);
          return (
            <tbody key={u.user}>
              <tr className="er-open" onClick={toggle}>
                <td className="er-l">
                  <div className="us-node">
                    <MIcon name={isOpen ? 'expand_more' : 'chevron_right'} size={18} />
                    <button type="button" className="tbl-line er-name er-name-open" title={u.user} aria-expanded={isOpen}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggle();
                      }}>{shortAddr(u.user, 5, 4)}</button>
                  </div>
                </td>
                <td className="er-l" title={dateTime.format(u.lastAt)}>{u.connected ? <span className="us-live">{t('Connected now')}</span> : ago(u.lastAt)}</td>
                <td className="er-r">{count.format(u.nodes)}</td>
                <td className="us-c-paid-by">
                  {u.paidBy.length ? (
                    <ul className="us-payment-methods">
                      {u.paidBy.map(method => <li key={method}><PaymentLabel method={method} short /></li>)}
                    </ul>
                  ) : <span className="us-payment-empty" title={t('Not available')}>—</span>}
                </td>
                <td className={`er-r${measure === 'data' ? ' er-strong' : ''}`}>{inUnit(usageBytes(u), data)}</td>
                <td className={`er-r${measure === 'time' ? ' er-strong' : ''}`}>{inUnit(u.seconds, time)}</td>
                <td className="er-r">{count.format(u.sessions)}</td>
              </tr>
              {isOpen && <tr className="us-detail-row"><td colSpan={7}><div className="us-detail">
                <div className="us-detail-head"><h3 className="us-address">{u.user}</h3><span className="er-count" title={dateTime.format(u.firstAt)}>{t('First seen on {date}', { date: day.format(u.firstAt) })}</span></div>
                <Sessions places={places} user={u.user} query={query} end={end} version={version} />
              </div></td></tr>}
            </tbody>
          );
        })}
      </table>
      </div>
      {failed ? <p className="er-none er-none-pad">{t('The users could not be read.')}</p>
        : !list ? <Skeleton height={160} />
          : rows.length === 0 ? <p className="er-none er-none-pad">{typed ? t('No user matches.') : people.unnamed > 0 ? t('No user is known by name in this range.') : t('No users in this range.')}</p>
            : null}
      {rows.length > 0 && !failed && <TablePager pager={pager} allowJump />}
    </section>
  );
}

// ─── Usage by node ───

interface Row extends UsageNodeRow {
  /** The managed node; undefined once it is removed. */
  node?: DeployedNode;
  status?: NodeLiveStatus;
  bytes: number;
}

type SortKey = 'moniker' | 'users' | 'bytes' | 'tx' | 'rx' | 'seconds' | 'sessions' | 'lastUsedAt';
type NodeFilter = 'all' | 'local' | 'cloud' | 'removed';

const NO_MIX = Object.fromEntries(PAID_BY.map((k) => [k, { bytes: 0, seconds: 0 }])) as UsageNodeRow['byPayment'];

function buildRows(ledger: readonly UsageNodeRow[], nodes: readonly DeployedNode[], statuses: Record<string, NodeLiveStatus>, filtered: boolean): Row[] {
  const managed = new Map(nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const out: Row[] = [];
  const add = (base: UsageNodeRow, node?: DeployedNode) => out.push({
    ...base,
    moniker: node?.moniker || node?.name || base.moniker,
    country: (node?.country ?? base.country)?.toUpperCase(),
    target: node?.target ?? base.target,
    host: node?.host ?? base.host,
    removedAt: node ? undefined : base.removedAt,
    node,
    status: node ? statuses[node.id] : undefined,
    bytes: served(base),
  });
  for (const r of ledger) {
    seen.add(r.nodeId);
    add(r, managed.get(r.nodeId));
  }
  // Nodes without any use yet belong in the list, but not in a filtered one: they match nothing.
  if (!filtered) {
    for (const n of nodes) {
      if (!seen.has(n.id)) add({ nodeId: n.id, moniker: n.moniker || n.name, rx: 0, tx: 0, mixed: 0, seconds: 0, sessions: 0, byPayment: NO_MIX, trend: [], leasedSeconds: 0, users: 0, unnamed: 0, incomplete: false }, n);
    }
  }
  return out;
}

const place = (r: Row): string => (r.target === 'local' ? t('This computer') : (r.host ?? (r.target === 'remote' ? t('Remote server') : '')));

/** The sessions of one node, or of one user on all nodes. */
function Sessions({ nodeId, user, query, end, version, onExport, places }: { places: ReadonlyMap<string, Place>; onExport?:(selection:UsageTableSelection)=>void; nodeId?: string; user?: string; query: UsageQuery; end: number; version: number }) {
  const [list, setList] = useKeptState<{ total: number; rows: UsageSessionRow[] } | null>(`usage-sessions:${JSON.stringify([nodeId ?? null, user ?? null, query])}`, null);
  const [failed, setFailed] = useState(false);
  const pager = usePager(list?.total ?? 0, 'usage.sessions.pageSize');
  const tableScroll = useInventoryScroll(pager);
  const fitPage = Boolean(onExport && !nodeId);
  const showNode = fitPage || Boolean(user);
  const Container = onExport ? 'section' : 'div';
  const [search,setSearch]=useState('');
  const [sort,setSort]=useState<SessionSort>('started');
  const [up,setUp]=useState(false);
  const selection=useMemo(()=>({search:search.trim()||undefined,sort,up}),[search,sort,up]);
  const exportable = Boolean(onExport);
  const request = useMemo(() => ({
    query: nodeId ? { ...query, filter: { ...query.filter, nodeId: [nodeId] } } : query,
    page: { limit: pager.pageSize, offset: pager.rowStart, user, ...(exportable ? selection : {}) },
    end,
    version,
  }), [nodeId, query, pager.pageSize, pager.rowStart, user, exportable, selection, end, version]);
  const [completed, setCompleted] = useState<typeof request>();

  useEffect(() => {
    let live = true;
    window.api.usage.sessions(request.query, request.page, request.end).then(
      (r) => {
        if (!live) return;
        setList(r);
        setCompleted(request);
        setFailed(false);
      },
      (err: unknown) => {
        console.warn('usage: sessions not read', nodeId ?? user, err);
        if (live) setFailed(true);
      },
    );
    return () => {
      live = false;
    };
  }, [request, nodeId, user]);
  const unit = unitFor('data', Math.max(0,...(list?.rows??[]).map(usageBytes)));
  return (
    <Container className={onExport ? 'card er-card us-sessions' : 'us-sessions'}>
      {onExport && <header className="card-header er-card-h">
        <h2 className="card-title" title={t('Traffic and duration cover the full sessions that overlapped this period.')}>{t('Sessions')}</h2>
        <div className="er-tools">
          <input type="search" className="field-input er-search" aria-label={t('Search sessions')} placeholder={t('Search sessions')} value={search} maxLength={160} onChange={e=>{setSearch(e.target.value);pager.setPage(0)}}/>
          <select className="field-input er-select" aria-label={t('Sort by')} value={sort} onChange={e=>{setSort(e.target.value as SessionSort);pager.setPage(0)}}>
            <option value="started">{t('Started')}</option><option value="time">{t('Connected time')}</option><option value="data">{t('Data served')}</option>
          </select>
          <button className="btn btn-ghost btn-sm" aria-label={up?t('Ascending'):t('Descending')} onClick={()=>{setUp(!up);pager.setPage(0)}}><MIcon name={up?'arrow_upward':'arrow_downward'} size={16}/></button>
          <button className="btn btn-ghost btn-sm" disabled={!list?.total || failed || completed !== request} onClick={() => onExport(selection)}><MIcon name="download" size={14}/>{t('Export this table')}</button>
        </div></header>}
      <div className={fitPage ? 'er-inventory-scroll' : 'us-session-scroll'} ref={fitPage ? tableScroll : undefined} key={`${pager.page}-${pager.pageSize}`}>
      <table className="tbl er-table">
        <thead>
          <tr>
            <th scope="col">{t('Started')}</th>
            <th scope="col">{t('Full session duration')}</th>
            <th scope="col" className="us-c-paid-by">{t('Paid by')}</th>
            <th scope="col" className="us-c-protocol">{t('Protocol')}</th>
            {showNode && <th scope="col" className="us-session-node node-flag-head">{t('Node')}</th>}
            {!user && <th scope="col" className="us-c-user">{t('User')}</th>}
            <th scope="col" className="us-session-traffic">{t('Downloaded')} <span className="er-unit">({unit.name})</span></th>
            <th scope="col" className="us-session-traffic">{t('Uploaded')} <span className="er-unit">({unit.name})</span></th>
          </tr>
        </thead>
        <tbody>
          {!failed && list?.rows.map((s) => (
            <tr key={`${s.nodeId}:${s.id}`}>
              <td><time dateTime={new Date(s.startedAt).toISOString()}>{dateTime.format(s.startedAt)}</time></td>
              <td title={s.lost ? t('The node stopped listing this session before its end was read.') : s.closeReason || undefined}>
                {duration(s.seconds)}{s.endedAt === undefined && <span className="us-live">{` ${t('open')}`}</span>}{s.lost && <small>{` ${t('last seen')}`}</small>}
              </td>
              <td className="us-c-paid-by"><PaymentLabel method={s.paidBy} short /></td>
              <td className="us-c-protocol"><Protocol id={s.protocol} /></td>
              {showNode && <td className="us-session-node" title={s.nodeId}>
                <span className="us-session-node-name">
                  <CountryFlag code={places.get(s.nodeId)?.country} />
                  <span className="node-name-label" dir="auto" title={s.moniker}>{s.moniker}</span>
                </span>
              </td>}
              {!user && <td className="us-c-user" title={s.user ?? t('The node did not report the user of this session.')}>{shortAddr(s.user, 4, 4)}</td>}
              <td>{inUnit(s.tx, unit)}</td>
              <td>{inUnit(s.rx, unit)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {failed && <p className="er-none er-none-pad">{t('The sessions could not be read.')}</p>}
      {!failed && !list && <Skeleton height={120} />}
      {!failed && list?.total === 0 && (
        <p className="er-none er-none-pad">{search ? t('No matching sessions.') : t('No sessions on record in this range.')}</p>
      )}
      </div>
      {!failed && !!list?.total && <TablePager pager={pager} allowJump />}
    </Container>
  );
}

function NodeProtocols({ summary, unit }: { summary: UsageSummary; unit: Unit }) {
  const { byProtocol, measure } = summary;
  return (
    <section className="card er-card" aria-labelledby="us-protocols-title">
      <header className="card-header er-card-h"><h2 className="card-title" id="us-protocols-title">{t('Protocols')}</h2></header>
      <div className="er-card-b">
        {byProtocol.length === 0 ? <p className="us-note">{t('No protocol used in this range.')}</p>
          : <dl className="us-protocol-list">{byProtocol.map(p => (
              <div key={p.protocol}><dt><Protocol id={p.protocol} /></dt><dd>{withUnit(measure === 'data' ? p.bytes : p.seconds, unit)}</dd></div>
            ))}</dl>}
      </div>
    </section>
  );
}

function NodesCard({ initial, rows, summary, query, onReport }: { initial?: UsageRoute['list']; onReport:(row:Row)=>void; rows: readonly Row[]; summary: UsageSummary; query: UsageQuery }) {
  const { measure } = query;
  const [filter, setFilter] = useState<NodeFilter>(initial?.filter ?? 'all');
  const [search, setSearch] = useState(initial?.search ?? '');
  const [sort, setSort] = useState<{ key: SortKey; down: boolean } | null>(initial?.sort ?? null);
  // Until a column is chosen, the table follows the Data / Time switch.
  const by = sort ?? { key: measure === 'data' ? ('bytes' as const) : ('seconds' as const), down: true };
  const counts = useMemo(() => ({
    all: rows.length,
    local: rows.filter((r) => r.node && r.target === 'local').length,
    cloud: rows.filter((r) => r.node && r.target !== 'local').length,
    removed: rows.filter((r) => !r.node).length,
  }), [rows]);
  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = rows.filter((r) => {
      if (filter === 'removed' ? r.node : filter === 'local' ? !r.node || r.target !== 'local' : filter === 'cloud' ? !r.node || r.target === 'local' : false) return false;
      return !q || r.moniker.toLowerCase().includes(q) || (r.host ?? '').toLowerCase().includes(q) || (r.country ? countryName(r.country).toLowerCase().includes(q) : false);
    });
    const value = (r: Row): number | string => (by.key === 'moniker' ? r.moniker.toLowerCase() : (r[by.key] ?? -1));
    return list.sort((a, b) => {
      const x = value(a);
      const y = value(b);
      const order = typeof x === 'string' || typeof y === 'string' ? String(x).localeCompare(String(y)) : x - y;
      return (by.down ? -order : order) || a.moniker.localeCompare(b.moniker);
    });
  }, [rows, filter, search, by.key, by.down]);
  const pager = usePager(shown.length, 'usage.nodes.pageSize', initial?.page);
  const tableScroll = useInventoryScroll(pager, initial);
  const statusPreview = window.api.simulation?.active === true && pager.page === 0 && pager.pageSize === 25 && pager.rowEnd === 25
    ? reportStatusExamples() : undefined;
  function rememberList() {
    const { route } = useApp.getState();
    const viewport = tableScroll.current;
    if (route.name !== 'usage' || route.nodeId) return;
    useApp.setState({ route: {
      ...route, tab: 'Nodes', view: route.view ?? query,
      list: { filter, search, sort, page: pager.page, scroll: viewport?.scrollTop ?? 0, pageScroll: viewport?.closest('main')?.scrollTop ?? 0 },
    } });
  }
  const data = unitFor('data', rows.reduce((m, r) => Math.max(m, r.bytes), 0));
  const maxSeconds = rows.reduce((max, row) => Math.max(max, row.seconds), 0);
  const time = unitFor('time', maxSeconds);
  const searchPlaceholder = t('Search node, server or country');
  const head = (key: SortKey, label: string, className: string, unit?: string, fullLabel?: string) => (
    <th scope="col" className={className} aria-sort={by.key === key ? (by.down ? 'descending' : 'ascending') : 'none'}>
      <button type="button" className="er-sort" title={fullLabel} aria-label={fullLabel}
        onClick={() => setSort({ key, down: by.key === key ? !by.down : key !== 'moniker' })}>
        <span>{label}{unit && <> <span className="er-unit">({unit})</span></>}</span>
        {by.key === key && <MIcon name={by.down ? 'arrow_downward' : 'arrow_upward'} size={11} />}
      </button>
    </th>
  );
  const amount = (r: Row, key: UsageMeasure) => (
    <td className={`er-r${key === measure ? ' er-amount' : ''}`}>
      <span className="tbl-line">{key === 'data' ? inUnit(r.bytes, data) : inUnit(r.seconds, time)}</span>
      {key === 'time' && measure === 'time' && <>
        <span className="er-share-track" aria-hidden><i style={{ width: maxSeconds > 0 && r.seconds > 0 ? `${Math.max(2, (r.seconds / maxSeconds) * 100)}%` : 0 }} /></span>
        <span className="sr-only">{summary.seconds > 0 ? t('{share} of the total', { share: share(r.seconds, summary.seconds) }) : ''}</span>
      </>}
    </td>
  );
  return (
    <section className="card er-card er-inventory" aria-labelledby="us-nodes-title">
      <header className="card-header er-card-h">
        <div className="node-report-heading">
          <h2 className="card-title" id="us-nodes-title">{t('Usage by node')}</h2>
          <p className="node-report-hint">{t('Click a node for its usage breakdown.')}</p>
        </div>
        <div className="er-tools">
          <ReportExport disabled={!shown.length} name={'usage-nodes-'+query.range} table={()=>({
            columns:'node_id node host country users unnamed_sessions data_bytes downloaded_bytes uploaded_bytes unknown_direction_bytes connected_seconds sessions leased_seconds last_used_at'.split(' '),
            rows:shown.map(r=>[r.nodeId,r.moniker,r.host??'',r.country??'',r.users,r.unnamed,r.bytes,r.tx,r.rx,r.mixed,r.seconds,r.sessions,r.leasedSeconds,r.lastUsedAt?new Date(r.lastUsedAt).toISOString():''])
          })}/>
          <Segmented label={t('Filter by hosting')} value={filter} onChange={setFilter}
            options={[['all', t('All'), counts.all], ['local', t('Local'), counts.local], ['cloud', t('Cloud'), counts.cloud], ['removed', t('Removed'), counts.removed]]} />
          <div className="act-search er-search" data-placeholder={searchPlaceholder}>
            <span className="act-search-ic" aria-hidden><MIcon name="search" size={16} /></span>
            <input className="field-input" value={search} onChange={(e) => setSearch(e.target.value)}
              placeholder={searchPlaceholder} aria-label={t('Search nodes')} />
            {search && (
              <button type="button" className="act-clear" onClick={() => setSearch('')} title={t('Clear search')} aria-label={t('Clear search')}><MIcon name="close" size={14} /></button>
            )}
          </div>
        </div>
      </header>
      {summary.incompleteNodes > 0 && (
        <p className="er-attention">
          <MIcon name="info" size={15} />
          <span>{summary.incompleteNodes === 1
            ? t('{count} node lists only its newest 500 sessions, so its totals may be low. Restart it to update its image.', { count: 1 })
            : t('{count} nodes list only their newest 500 sessions, so their totals may be low. Restart them to update their image.', { count: summary.incompleteNodes })}</span>
        </p>
      )}
      <div className="er-inventory-scroll" ref={tableScroll} key={`${pager.page}-${pager.pageSize}`}>
      <table className="tbl er-table er-inventory-table us-nodes" data-status-preview={statusPreview ? true : undefined}>
        <thead>
          <tr>
            {head('moniker', t('Node'), 'er-l node-flag-head')}
            <th scope="col" className="er-node-status">{statusPreview ? t('Status preview') : t('Status')}</th>
            {head('users', t('Users'), 'er-r')}
            {head('bytes', t('Data'), 'er-r', data.name)}
            {head('seconds', t('Time'), 'er-r', time.size === 3600 ? 'h' : 'min', `${t('Connected time')} (${time.name})`)}
            {head('tx', 'DL', 'er-r', data.name, `${t('Downloaded')} (${data.name})`)}
            {head('rx', 'UL', 'er-r', data.name, `${t('Uploaded')} (${data.name})`)}
            {head('sessions', t('Sessions'), 'er-r')}
            {head('lastUsedAt', t('Last used'), 'er-r us-c-last')}
          </tr>
        </thead>
        {shown.slice(pager.rowStart, pager.rowEnd).map((r, index) => {
          const where = [r.country ? countryName(r.country) : '', place(r)].filter(Boolean).join(', ');
          const example = statusPreview?.[index];
          const openReport = () => {
            rememberList();
            onReport(r);
          };
          return (
            <tbody key={r.nodeId}>
              <tr onClick={openReport} className="er-open">
                <td className="er-l er-node">
                  <div className="us-node">
                    <NodeReportLink name={r.moniker} label={`${t('View full usage report')}: ${r.moniker}`}
                      onOpen={openReport} country={r.country} detail={where} />
                  </div>
                </td>
                <td className="er-node-status">
                  {example
                    ? <StatusChip {...example} report compact />
                    : <ReportNodeStatus node={r.node} status={r.status} removedAt={r.removedAt} />}
                </td>
                <td className="er-r er-strong" title={r.unnamed > 0 ? unnamedText(r.unnamed) : undefined}>{usersText(r.users, r.unnamed)}</td>
                {amount(r, 'data')}
                {amount(r, 'time')}
                <td className="er-r" title={withUnit(r.tx, data)}>{inUnit(r.tx, data)}</td>
                <td className="er-r" title={withUnit(r.rx, data)}>{inUnit(r.rx, data)}</td>
                <td className="er-r">{count.format(r.sessions)}</td>
                <td className="er-r us-c-last" title={r.lastUsedAt ? dateTime.format(r.lastUsedAt) : undefined}>{r.lastUsedAt ? ago(r.lastUsedAt) : '—'}</td>
              </tr>
            </tbody>
          );
        })}
      </table>
      </div>
      {shown.length === 0 && <p className="er-none er-none-pad">{rows.length === 0 && !isFiltered(query.filter) ? t('No nodes yet.') : t('No nodes match.')}</p>}
      {shown.length > 0 && <TablePager pager={pager} allowJump />}
    </section>
  );
}

// ─── Page ───

const SPLITS: ReadonlyArray<readonly [UsageSplit, Msg]> = [
  ['payment', msg('Payment')], ['protocol', msg('Protocol')], ['node', msg('Node')], ['hosting', msg('Hosting')], ['country', msg('Country')], ['direction', msg('Direction')],
];

type UsageRoute = Extract<Route,{name:'usage'}>;
export function Usage({ report, onReportChange }: {
  report?: UsageRoute;
  onReportChange?: (next: UsageRoute) => void;
} = {}) {
  const nodeId = report?.nodeId;
  function updateReport(patch: Partial<UsageRoute>) {
    if (!report) return;
    if (onReportChange) onReportChange({ ...report, ...patch });
    else {
      const current = useApp.getState().route;
      if (current.name === 'usage' && current.nodeId === nodeId) useApp.setState({ route: { ...current, ...patch } });
    }
  }
  const [historyView, setHistoryView] = useState<import('../../../shared/report-history').HistoryView>(report?.historyView ?? {});
  function updateHistory(next: typeof historyView) {
    setHistoryView(next);
    updateReport({ historyView: next });
  }
  const [tab,setTabState]=useState<NonNullable<UsageRoute['tab']>>(nodeId && report?.tab === 'Nodes' ? 'Overview' : report?.tab ?? 'Overview');
  function setTab(next:NonNullable<UsageRoute['tab']>) {
    setTabState(next);
    updateReport({ tab: next });
  }
  const { nodes, liveStatuses, refreshStatus, refreshNodes, navigate, pushToast, wallet } = useApp();
  const [view, setViewState] = useState<UsageQuery>(()=>{const initial=report?.view??savedView();return nodeId?{...initial,filter:{paidBy:initial.filter.paidBy,protocol:initial.filter.protocol,nodeId:[nodeId]}}:initial});
  const [filtering, setFiltering] = useState(false);
  const filterPanelId = useId();
  const [known, setKnown] = useState<UsageNodeRow[]>([]);
  const { summary, rows: ledger, state, shown, loads, reload, error } = useUsageData(view);
  const [refreshing, startRefresh] = useRefreshing(state === 'error' ? error ?? state : loads);
  const { range, measure, split, filter } = view;
  const shownQuery = shown ?? view;
  const openNodeReport = (row: Pick<Row, 'nodeId' | 'moniker'>) => {
    navigate({ name: 'usage', nodeId: row.nodeId, moniker: row.moniker, view: shownQuery });
  };
  const shownFiltered = isFiltered(shownQuery.filter);
  const visibleFilter = nodeId ? { ...filter, nodeId: undefined } : filter;
  const activeFilterCount = Object.values(visibleFilter).reduce((total, values) => total + (values?.length ?? 0), 0);
  const hasChips = activeFilterCount > 0;

  const setView = (patch: Partial<UsageQuery>) => {
    const next = { ...view, ...patch };
    if (next.measure === 'time' && next.split === 'direction') next.split = 'payment';
    if (nodeId) next.filter={...next.filter,nodeId:[nodeId]};
    setViewState(next);
    const nextHistory=patch.range ? {...historyView, dates:undefined} : historyView;
    setHistoryView(nextHistory);
    updateReport({ view: next, tab, historyView: nextHistory });
    if(!nodeId)saveView(next);
  };

  // The live status is what files usage; it runs once a minute, and is asked here for nodes this window has not seen yet.
  const ids = useMemo(() => nodes.filter(n=>!nodeId||n.id===nodeId).map((n) => n.id).sort().join(','), [nodes,nodeId]);
  useEffect(() => {
    const seen = useApp.getState().liveStatuses;
    for (const id of ids.split(',').filter(Boolean)) {
      if (!seen[id]) void refreshStatus(id).catch((err: unknown) => console.warn('usage: status read failed', id, err));
    }
  }, [ids, refreshStatus]);

  // Names and countries to choose from, removed nodes included, whatever the filter hides.
  const wantNames = !nodeId && (filtering || Boolean(filter.nodeId?.length));
  useEffect(() => {
    if (!wantNames) return;
    let active = true;
    void Promise.resolve().then(() => window.api.usage.nodes({ range: 'all' })).then(
      names => { if (active) setKnown(names); },
      (err: unknown) => { if (active) console.warn('usage: node names not read', err); },
    );
    return () => { active = false; };
  }, [wantNames, ids]);

  const rows = useMemo(() => buildRows(ledger, nodes, liveStatuses, shownFiltered), [ledger, nodes, liveStatuses, shownFiltered]);
  const places = useMemo(() => {
    const all = new Map<string, Place>();
    for (const r of [...known, ...ledger]) all.set(r.nodeId, r);
    for (const n of nodes) all.set(n.id, { nodeId: n.id, moniker: n.moniker || n.name, country: n.country ?? all.get(n.id)?.country });
    return all;
  }, [known, ledger, nodes]);
  const nodeName = useCallback((id: string) => places.get(id)?.moniker ?? shortAddr(id), [places]);

  const refresh = () => {
    startRefresh();
    void refreshNodes();
    void Promise.allSettled(nodes.filter(n=>!nodeId||n.id===nodeId).map((n) => refreshStatus(n.id, true))).then((done) => {
      for (const r of done) if (r.status === 'rejected') console.warn('usage: status read failed', r.reason);
      reload();
    });
  };

  const exportCsv = async (what: UsageExport, selection?:UsageTableSelection) => {
    if (!summary || !shown || (!selection && shown !== view)) return;
    if (!wallet?.address) {
      navigate({ name: 'wallet-setup' });
      return;
    }
    const { walletEpoch } = useApp.getState();
    try {
      const res = await window.api.usage.exportCsv(shown, what, selection, summary.end);
      if (useApp.getState().walletEpoch !== walletEpoch) return;
      if (res.ok) pushToast({ title: t('Usage exported'), body: res.path, tone: 'success' });
      else if (!res.cancelled) pushToast({ title: t('Could not export the usage'), body: res.error, tone: 'error' });
    } catch (err) {
      if (useApp.getState().walletEpoch === walletEpoch) pushToast({ title: t('Could not export the usage'), body: (err as Error).message, tone: 'error' });
    }
  };

  const header = (
    <PageHeader toolbarOnly={!!onReportChange} title={onReportChange ? t('Usage') : nodeId?(places.get(nodeId)?.moniker??report?.moniker??nodeId):t('Usage')}
      titleAction={!onReportChange && nodeId && nodes.some(n => n.id === nodeId) ? {
        label: t('Open node'),
        onClick: () => navigate({ name: 'node-details', id: nodeId, reports: { range, usage: { tab, view, historyView } } }),
      } : undefined}
      breadcrumb={nodeId && ledger.some(r => r.nodeId === nodeId && r.removedAt) ? t('Removed') : undefined} right={<>
      <Segmented label={t('Time range')} value={tab === 'History' && historyView.dates ? undefined : range}
        onChange={r => setView({ range: r })}
        options={EARNINGS_RANGES.map(r => [r, t(RANGE_LABEL[r])] as const)} />
      {summary && (
        <button type="button" className="btn btn-secondary us-filter-toggle" aria-expanded={filtering}
          aria-controls={filtering ? filterPanelId : undefined} data-active={hasChips || undefined} onClick={() => setFiltering(open => !open)}>
          <MIcon name="filter_list" size={15} />{t('Filter')}
          {hasChips && <span className="us-filter-count" aria-hidden="true">{count.format(activeFilterCount)}</span>}
        </button>
      )}
      <button type="button" className="btn btn-secondary" onClick={refresh} disabled={refreshing} aria-busy={refreshing || undefined} title={t('Read the nodes again')}><MIcon name="refresh" size={15} className={refreshing ? 'ring-spin' : ''} />{t('Refresh')}</button>
      <ExportMenu onExport={(what) => void exportCsv(what)} disabled={shown !== view} />
    </>} />
  );

  // The tabs do not depend on the data: drawn while loading too, so they do not pop in and push the page down
  // when the figures arrive (screen audit 2026-12-16).
  const tabNav = <nav className="workspace-nav report-nav" aria-label={t('Usage')}>{(['Overview',...(!nodeId?['Nodes' as const]:[]),'Users','Sessions','History'] as const).map(name=><button key={name} aria-current={tab===name?'page':undefined} onClick={()=>setTab(name)}>{name==='History'?t('History'):t(name)}</button>)}</nav>;
  if (!summary) {
    return (
      <div className="er-page us-page">
        <div className="er-page-heading">{header}<div className="us-report-toolbar">{tabNav}</div></div>
        {state === 'error' ? (
          <div className="card"><div className="empty-state">
            <MIcon name="error" size={24} />
            <div className="empty-state-title">{t('The usage could not be read')}</div>
            {error && <div className="empty-state-body">{t(error)}</div>}
            <button type="button" className="btn btn-secondary" onClick={reload}>{t('Retry')}</button>
          </div></div>
        ) : <><Skeleton height={104} /><Skeleton height={320} /><Skeleton height={240} /></>}
      </div>
    );
  }

  const firstDeployment = tab==='Overview' && !nodeId && nodes.length === 0 && rows.length === 0 && !shownFiltered && !summary.firstAt;

  const bytes = served(summary);
  const data = unitFor('data', bytes);
  const time = unitFor('time', summary.seconds);
  const lease = unitFor('time', summary.leasedSeconds);
  const now = summary.measure === 'data' ? bytes : summary.seconds;
  const chartSplits = SPLITS.filter(([key]) => key !== 'direction' || measure === 'data')
    .map(([key, label]) => [key, t(label)] as const);
  const unfilteredLeases = Boolean(shown?.filter.paidBy || shown?.filter.protocol);
  const changed = range !== DEFAULT_VIEW.range || measure !== DEFAULT_VIEW.measure || split !== DEFAULT_VIEW.split || hasChips;
  const resetView = changed && <button type="button" className="er-link" onClick={() => setView(DEFAULT_VIEW)}>{t('Reset view')}</button>;

  const layoutClass = (tab === 'Nodes' || tab === 'Sessions') && !nodeId ? ' er-inventory-page' : tab === 'Overview' && !onReportChange ? ' report-overview-page us-overview' : '';
  return (
    <div className={`er-page us-page${nodeId ? ' us-node-report' : ''}${layoutClass}`}>
      <div className="er-page-heading">
        {header}
        <div className="us-report-toolbar">
          {tabNav}
          <div className="us-view">
            {!hasChips && resetView}
            {(tab==='Overview'||tab==='Nodes'||tab==='Users')&&<Segmented label={t('Show')} value={measure} onChange={(m) => setView({ measure: m })} options={[['data', t('Data')], ['time', t('Connected time')]]} />}
          </div>
        </div>
      </div>
      {state === 'error' && (
        <p className="er-stale" role="status">
          <MIcon name="error" size={15} />
          <span>{shown !== view ? t('This view could not be read. The figures below are still those of the view before.') : summary.updatedAt ? t('The usage could not be read again. These figures are from {when}.', { when: ago(summary.updatedAt) }) : t('The usage could not be read again.')} {error && t(error)}</span>
          <button type="button" className="er-link" onClick={reload}>{t('Retry')}</button>
        </p>
      )}
      {hasChips && <div className="us-active-filters">
        <div className="us-filter-chips">
          <FilterChips filter={visibleFilter} nodeName={nodeName} onChange={(f) => setView({ filter: f })} />
        </div>
        <div className="us-filter-actions">
          <button type="button" className="er-link" onClick={() => setView({ filter: {} })}>{t('Clear filter')}</button>
          {resetView}
        </div>
      </div>}
      {filtering && <FilterPanel id={filterPanelId} filter={filter} locked={!!nodeId} places={nodeId ? [] : [...places.values()]} onChange={(f) => setView({ filter: f })} />}

      {tab==='Overview'&&<>
      <section className="er-strip report-summary" aria-label={t('Usage summary')}>
        <Figure label={t('Users')} unit={null} value={usersText(summary.people.users, summary.people.unnamed)}
          hint={summary.people.unnamed > 0 ? t('Minimum users this period') : t('Unique wallets this period')} />
        <Figure label={t('Data served')} unit={data.name} value={inUnit(bytes, data)} hint={t('Uploads and downloads')} />
        <Figure label={t('Connected time')} unit={time.name} value={inUnit(summary.seconds, time)} />
        <Figure label={t('Leased time')} unit={lease.name} value={inUnit(summary.leasedSeconds, lease)} />
      </section>



      <div className={`er-grid${nodeId ? ' us-node-overview' : ''}${nodeId && onReportChange ? '' : ' report-overview-grid'}`}>
        {firstDeployment ? (
          <div className="card"><div className="empty-state">
            <span className="er-empty-icon"><MIcon name="data_usage" size={24} /></span>
            <div className="empty-state-title">{t('No usage yet')}</div>
            <div className="empty-state-body">{t('Deploy a node to start serving users. Their data and time are recorded here from the first session.')}</div>
            <button type="button" className="btn btn-primary" onClick={() => navigate({ name: 'deploy-local' })}>{t('Deploy node')}</button>
          </div></div>
        ) : (
          <section className="card er-card" aria-labelledby="us-chart-title">
            <header className="card-header er-card-h us-chart-header">
              <h2 className="card-title" id="us-chart-title">{t(summary.measure === 'data' ? 'Traffic recorded over time' : 'Connected time over time')}</h2>
              <Segmented label={t('Split the chart by')} value={split} onChange={s => setView({ split: s })} options={chartSplits} />
              <select className="field-input er-select us-chart-select" aria-label={t('Split the chart by')} value={split}
                onChange={event => setView({ split: event.target.value as UsageSplit })}>
                {chartSplits.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
              </select>
            </header>
            <div className="er-card-b">
              <UsageChart summary={summary} nodeName={nodeName} height={nodeId ? 174 : undefined} note={summary.updatedAt ? t('Updated {when}', { when: ago(summary.updatedAt) }) : undefined} />
              {nodeId && <UsageChartFacts summary={summary} unfilteredLeases={unfilteredLeases} underChart />}
              {nodeId && summary.mixed > 0 && (summary.split !== 'direction' || summary.measure !== 'data') && <small className="sy-caption">
                {t('Direction not recorded')}: {withUnit(summary.mixed, data)}
              </small>}
            </div>
            <BusiestHours hours={summary.hours} measure={summary.measure} />
          </section>
        )}
        <div className={nodeId ? 'us-node-breakdowns' : 'card report-overview-side'}>
          <PaidCard standalone={!!nodeId} summary={summary} unit={unitFor(summary.measure, now)} filter={filter} onFilter={(f) => setView({ filter: f })} />
          {nodeId && <NodeProtocols summary={summary} unit={unitFor(summary.measure, now)} />}
          {!nodeId && (
            <section className="er-card report-top-nodes us-top-nodes" aria-labelledby="us-top-title">
              <header className="card-header er-card-h">
                <h2 className="card-title" id="us-top-title">{t('Top nodes')}</h2>
                <button className="er-link" onClick={() => setTab('Nodes')}>{t('View all nodes')} ›</button>
              </header>
              <div className="report-top-scroll">
                <table aria-labelledby="us-top-title">
                  <thead><tr>
                    <th scope="col" className="node-flag-head">{t('Node')}</th>
                    <th scope="col" aria-sort={shownQuery.measure === 'data' ? 'descending' : undefined}>{t('Data')} <span className="er-unit">({data.name})</span></th>
                    <th scope="col" aria-sort={shownQuery.measure === 'time' ? 'descending' : undefined}>{t('Connected time')} <span className="er-unit">({time.name})</span></th>
                    <th scope="col">{t('Users')}</th>
                    <th scope="col">{t('Sessions')}</th>
                  </tr></thead>
                  <tbody>
                    {[...rows]
                      .sort((a, b) => shownQuery.measure === 'time' ? b.seconds - a.seconds : b.bytes - a.bytes)
                      .slice(0, 5)
                      .map(r => {
                        const open = () => openNodeReport(r);
                        return (
                          <tr key={r.nodeId} onClick={open}>
                            <th scope="row">
                              <button type="button" title={[r.moniker, r.country && countryName(r.country)].filter(Boolean).join(', ')}
                                onClick={e => { e.stopPropagation(); open(); }}>
                                {r.country && <CountryFlag code={r.country} />}
                                <span className="tbl-line node-name-label" dir="auto">{r.moniker}</span>
                              </button>
                            </th>
                            <td title={fmtBytes(r.bytes, 2)}>{inUnit(r.bytes, data)}</td>
                            <td title={duration(r.seconds)}>{inUnit(r.seconds, time)}</td>
                            <td title={r.unnamed ? unnamedText(r.unnamed) : undefined}>{usersText(r.users, r.unnamed)}</td>
                            <td>{count.format(r.sessions)}</td>
                          </tr>
                        );
                      })}
                  </tbody>
                </table>
              </div>
              {rows.length === 0 && <p className="er-none er-none-pad">{t('No nodes match.')}</p>}
            </section>
          )}
        </div>
      </div>
      </>}
      {tab==='Nodes'&&!nodeId&&<NodesCard initial={report?.list} rows={rows} summary={summary} query={shownQuery} onReport={openNodeReport}/>}

      {(tab === 'Users' || tab === 'Sessions') && <UsageTabStats tab={tab} summary={summary} />}
      {tab==='Users'&&<>
      <UsersCard summary={summary} filter={filter} onFilter={(f) => setView({ filter: f })} />
      <UsersTable places={places} onExport={selection=>void exportCsv('users',selection)} query={shownQuery} end={summary.end} version={loads} people={summary.people} />
      </>}
      {tab==='Sessions'&&<Sessions places={places} onExport={selection=>void exportCsv('sessions',selection)} key={JSON.stringify(shownQuery)} query={shownQuery} end={summary.end} nodeId={nodeId} version={loads}/>}
      {tab === 'History' && <>
        {!nodeId && (
          <section className="card us-history-summary" aria-labelledby="us-period-heading">
            <header className="card-header">
              <h2 className="card-title" id="us-period-heading">{t('Usage summary')}</h2>
              <span>{t(RANGE_LABEL[summary.range])}</span>
            </header>
            <UsageChartFacts summary={summary} unfilteredLeases={unfilteredLeases} />
          </section>
        )}
        <ReportHistory view={historyView} onChange={updateHistory} report="usage" nodeId={nodeId} filter={view.filter} range={range} refresh={loads}
          context={
            <div className="us-history-coverage" role="group" aria-label={t('Record coverage')}>
              <div className="us-history-start">
                <MIcon name="history" size={16} />
                {summary.firstAt !== undefined ? (
                  <dl><dt>{t('On record since')}</dt><dd><time dateTime={new Date(summary.firstAt).toISOString()}>{day.format(summary.firstAt)}</time></dd></dl>
                ) : <span>{t('No usage yet')}</span>}
              </div>
              {summary.incompleteNodes > 0 && (
                <p className="us-history-warning"><MIcon name="info" size={15} /><span>{summary.incompleteNodes === 1
                  ? t('1 node reported partial session history. Usage totals may be low.')
                  : t('{count} nodes reported partial session history. Usage totals may be low.', { count: count.format(summary.incompleteNodes) })}</span></p>
              )}
            </div>
          }
        />
      </>}

    </div>
  );
}
