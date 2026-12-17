import type { CSSProperties } from 'react';
import './report-chart-legend.css';

interface LegendEntry {
  id: string;
  label: string;
  shortLabel?: string;
  value: string;
  color?: string;
  unit?: string;
  detail?: string;
}

export function ReportChartLegend({ entries, average, peak, fullLabels = false }: {
  entries: LegendEntry[];
  average?: LegendEntry;
  peak?: LegendEntry;
  fullLabels?: boolean;
}) {
  function item({ id, label, shortLabel, value, color, unit, detail }: LegendEntry) {
    return (
      <div key={id} data-swatch={color ? true : undefined}
        style={color ? { '--legend-color': color } as CSSProperties : undefined}>
        <dt title={label} aria-label={shortLabel ? label : undefined}>
          {color && <i aria-hidden="true" />}
          <span className="row-text" dir="auto">{shortLabel ?? label}</span>
        </dt>
        <dd>
          <span className="report-legend-value">
            <bdi dir="ltr">{value}</bdi>
            {unit && <> <small>{unit}</small></>}
          </span>
          {detail && <> <small className="report-legend-detail row-text" title={detail}>{detail}</small></>}
        </dd>
      </div>
    );
  }
  return (
    <div className="report-chart-legend">
      <dl className="er-chart-summary report-legend-series" data-full-labels={fullLabels || undefined}>
        {entries.map(entry => item(entry))}
      </dl>
      {average ? (
        <dl className="er-chart-summary report-legend-statistics">
          {item(average)}
          {peak && item(peak)}
        </dl>
      ) : peak && <dl className="er-chart-summary report-legend-peak">{item(peak)}</dl>}
    </div>
  );
}
