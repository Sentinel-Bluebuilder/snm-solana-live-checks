import { t } from '../i18n';
import { MIcon } from './MIcon';

interface Props {
  toolbarOnly?: boolean;
  title: string;
  titleAction?: { label: string; onClick: () => void };
  /** Not shown: page titles stand alone (owner 2026-12-10). Kept so callers need no change. */
  subtitle?: string;
  right?: React.ReactNode;
  /** Where this page sits (e.g. the deploy job). Shown under the heading, never above it. */
  breadcrumb?: React.ReactNode;
}

/**
 * Page heading per the Sentinel Design Standard: plain white capitals, nothing above it
 * (rule 4). Sizes stay the app's own compact ones (owner 2026-12-10). The row has one fixed
 * height and centres its content, so the title sits in the same place on every page whether
 * or not there are buttons beside it.
 */
export function PageHeader({ title, titleAction, right, breadcrumb, toolbarOnly }: Props) {
  if (toolbarOnly) return <div className="workspace-report-tools" role="group" aria-label={t(title)}>{right}</div>;
  return (
    <header className="page-header page-heading-divider">
      <div className={titleAction ? 'page-heading-with-action' : undefined}>
        <h1 className="page-title">{t(title)}</h1>
        {titleAction && (
          <button type="button" className="btn page-heading-action" onClick={titleAction.onClick}>
            <MIcon name="dns" size={15} aria-hidden />{titleAction.label}
          </button>
        )}
        {breadcrumb && (
          <div className="text-[12px]" style={{ color: 'var(--text-dim)', marginTop: 3 }}>
            {breadcrumb}
          </div>
        )}
      </div>
      {right && <div className="ms-auto flex min-w-0 max-w-full items-center gap-2 flex-wrap justify-end">{right}</div>}
    </header>
  );
}
