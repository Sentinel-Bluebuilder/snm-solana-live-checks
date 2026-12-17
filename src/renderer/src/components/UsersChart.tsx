import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import type { EarningsBar, EarningsBucket } from '../../../shared/types';
import type { UsagePeople } from '../../../shared/usage';
import { barLabel } from './EarningsChart';
import { fmtChartTick, count as countFormat } from '../lib/format';
import { dateFormat, t } from '../i18n';

// ─── Users over time ───
// People per hour, day or week, returning and new ones stacked: the only split of users that adds up,
// because one person can use two payment types, protocols or nodes. One user is one wallet.

const clock = dateFormat({ hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const dayShort = dateFormat({ day: 'numeric', month: 'short' });
const whole = countFormat;

const RETURNING = 'var(--series-1)';
const FRESH = 'var(--series-2)';

export function UsersChart({ people, bucket, height = 180, showLegend = false, showCaption = true }: {
  people: UsagePeople;
  bucket: EarningsBucket;
  height?: number;
  showLegend?: boolean;
  showCaption?: boolean;
}) {
  const { bars } = people;
  if (people.users === 0) {
    return <div className="er-chart-empty" style={{ height: height + (showCaption ? 24 : 0) }}>{people.unnamed > 0 ? t('The nodes did not report who the users are.') : t('Nobody was connected in this range.')}</div>;
  }
  const axisTime = bucket === 'hour' ? clock : dayShort;
  const data = bars.map((b) => ({ ...b, returning: b.values[0], fresh: b.values[1] }));
  return (
    <div className="er-chart">
      {showLegend && <ul className="report-series-key">
        <li><i aria-hidden="true" style={{ background: FRESH }} />{t('New')}</li>
        <li><i aria-hidden="true" style={{ background: RETURNING }} />{t('Returning')}</li>
      </ul>}
      <div style={{ width: '100%', height }} role="img" aria-label={t('Users over time')}>
        <ResponsiveContainer>
          <BarChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }} barCategoryGap="18%">
            <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="3 5" />
            <XAxis dataKey="start" tickFormatter={(v: number) => axisTime.format(v)} minTickGap={28} tickMargin={6}
              tick={{ fontSize: 11, fill: 'var(--text-dim)' }} tickLine={false} axisLine={{ stroke: 'var(--border)' }} />
            {/* People are counted in whole numbers. */}
            <YAxis width={52} allowDecimals={false} tickFormatter={fmtChartTick}
              tick={{ fontSize: 11, fill: 'var(--text-dim)' }} tickLine={false} axisLine={false} />
            <Tooltip cursor={{ fill: 'var(--bg-card-hover)' }} isAnimationActive={false} content={({ active, payload }) => {
              const bar = payload?.[0]?.payload as EarningsBar | undefined;
              if (!active || !bar) return null;
              const [returning, fresh] = bar.values;
              return (
                <div className="node-history-tooltip">
                  <strong>{returning + fresh === 1 ? t('{count} user', { count: 1 }) : t('{count} users', { count: whole.format(returning + fresh) })}</strong>
                  <span>{barLabel(bar, bucket)}</span>
                  {fresh > 0 && <span>{t('New')}: {whole.format(fresh)}</span>}
                  {returning > 0 && <span>{t('Returning')}: {whole.format(returning)}</span>}
                </div>
              );
            }} />
            <Bar stackId="users" dataKey="returning" fill={RETURNING} isAnimationActive={false} maxBarSize={36} />
            <Bar stackId="users" dataKey="fresh" fill={FRESH} isAnimationActive={false} maxBarSize={36} radius={[3, 3, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
      </div>
      {showCaption && <p className="er-chart-caption">{bucket === 'hour' ? t('Users per hour') : bucket === 'day' ? t('Users per day') : t('Users per week')}</p>}
    </div>
  );
}
