import { useCallback, useEffect } from 'react';
import type { EarningsRange } from '../../../shared/types';
import { StaleLine, useRead } from '../screens/earnings-tabs/parts';
import { UsageChart } from './UsageChart';
import { t } from '../i18n';
import { UsersChart } from './UsersChart';
import { onNodeRead } from '../lib/node-read';
import { connectedOf, nowText, unnamedText, usersText } from '../lib/users';

// ─── One node's users, or its data by how it was paid, over time (the node page) ───
// From the same ledger as the Usage page, so both show the same figures.

export function NodeUsage({ nodeId, range, show }: { nodeId: string; range: EarningsRange; show: 'users' | 'data' }) {
  const { data: summary, failed, reload, error } = useRead(useCallback(
    () => window.api.usage.summary({ range, split: 'payment', measure: 'data', filter: { nodeId: [nodeId] } }), [nodeId, range]
  ));
  useEffect(() => onNodeRead(reload, nodeId), [reload, nodeId]);
  const warning = failed && <StaleLine onRetry={reload} error={error} text={summary
    ? t('The usage could not be read again.') : t('The usage could not be read')} />;
  if (!summary) return <div className="node-usage-empty">{warning || t('Loading…')}</div>;
  if (show === 'users') {
    const { people } = summary;
    return (
      <>
        {warning}
        <p className="node-users-line" title={people.unnamed > 0 ? unnamedText(people.unnamed) : undefined}>
          <strong>{usersText(people.users, people.unnamed)}</strong> {t('Users')}
          <span>{nowText(connectedOf(people))}</span>
        </p>
        <UsersChart people={people} bucket={summary.bucket} height={110} />
      </>
    );
  }
  return <>{warning}<UsageChart summary={summary} nodeName={(id) => id} height={132} /></>;
}
