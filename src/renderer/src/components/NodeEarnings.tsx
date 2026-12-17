import { useCallback } from 'react';
import type { EarningsRange, EarningsSummary } from '../../../shared/types';
import { EarningsChart } from './EarningsChart';
import { fmtBytes, relativeTime, figure } from '../lib/format';
import { t } from '../i18n';
import { Address, StaleLine, useRead } from '../screens/earnings-tabs/parts';
import { useApp } from '../store/app';
import '../screens/earnings.css';

const amount = figure;
const tokens = (value?: number) => value === undefined ? '—' : `${amount.format(value)} tDVPN`;

// ─── One node's earnings over time (the node page) ───

export function NodeEarnings({ nodeId, range }: { nodeId: string; range: EarningsRange }) {
  const { data: summary, failed, reload, error } = useRead(useCallback(
    () => window.api.earnings.summary({ range, split: 'payment', nodeId }), [nodeId, range]
  ));
  const warning = failed && <StaleLine onRetry={reload} error={error} text={summary
    ? t('The earnings could not be read again. These figures may be old.')
    : t('The earnings could not be read')} />;
  return (
    <>
      {warning}
      {summary ? <EarningsChart summary={summary} height={132} /> : !failed && <div className="node-usage-empty">{t('Loading…')}</div>}
    </>
  );
}

/** Live balances and plans are still available when the earnings ledger cannot be read. */
export function NodeEarningsFacts({ nodeId, summary }: { nodeId: string; summary?: EarningsSummary }) {
  const status = useApp(state => state.liveStatuses[nodeId]);
  const uncollected = status?.uncollectedDVPN;
  const leasePayments = status?.uncollectedLeaseDVPN;
  return (
    <>
        <dl className="er-nodeplans">
          <div><dt>{t('Earned')}</dt><dd>{tokens(summary?.earned)}</dd></div>
          <div><dt>{t('Withdrawn')}</dt><dd>{tokens(summary?.paid)}</dd></div>
          <div><dt>{t('Data sold')}</dt><dd>{summary?.bytes === undefined ? '—' : fmtBytes(summary.bytes)}</dd></div>
          <div><dt>{t('Earned in total')}</dt><dd>{tokens(summary?.lifetime ?? status?.earnedDVPN)}</dd></div>
          <div>
            <dt>{t('Not collected yet')} ({t('Before fees')})</dt>
            <dd>{tokens(uncollected)}</dd>
            {uncollected !== undefined && leasePayments !== undefined && (
              <dd className="tbl-sub">P2P {tokens(Math.max(0, uncollected - leasePayments))}, {t('Subscriptions')} {tokens(leasePayments)}</dd>
            )}
          </div>
          <div><dt>{t('Users with an open payment channel')}</dt><dd>{status?.payers === undefined ? '—' : new Set(status.payers).size}</dd></div>
        </dl>
      <NodePlans nodeId={nodeId} />
    </>
  );
}

/** Plan membership and current leases are independent of the selected earnings period. */
export function NodePlans({ nodeId, refresh=0 }: { nodeId: string; refresh?:number }) {
  const { data, failed, reload } = useRead(useCallback(() => window.api.earnings.subscriptions(false), [refresh]));
  const all = data?.providers ?? [];
  const providers = all.filter((p) => p.leases.some((l) => l.nodeId === nodeId && l.state !== 'ended'));
  const plans = all.flatMap((p) => p.plans.filter((plan) => plan.nodeIds.includes(nodeId)));
  const warning = (failed || data?.stale) && <StaleLine onRetry={reload} text={data?.readAt
    ? t('Solana could not be read now. Plans and leases are from {when}.', { when: relativeTime(new Date(data.readAt).toISOString()) })
    : t('Solana could not be read, so plans and leases are missing.')} />;
  if (!plans.length && !providers.length) return warning || null;
  const next = providers.flatMap((p) => p.leases).filter((l) => l.nodeId === nodeId).reduce((sum, l) => sum + l.next30Days, 0);
  return (
    <>
      {warning}
      <dl className="er-nodeplans">
        <div>
          <dt>{t('In these plans')}</dt>
          <dd>{plans.length ? <ul className="er-tags">{plans.map((p) => <li key={p.address}><Address address={p.address} copy={false} /></li>)}</ul> : '—'}</dd>
        </div>
        <div>
          <dt>{t('Paid by provider')}</dt>
          <dd>{!providers.length && '—'}<ul className="er-tags">{providers.map((p) => <li key={p.address}><Address address={p.address} copy={false} /></li>)}</ul></dd>
        </div>
        <div>
          <dt>{t('Expected in 30 days')}</dt>
          <dd>{tokens(next)}</dd>
        </div>
      </dl>
    </>
  );
}
