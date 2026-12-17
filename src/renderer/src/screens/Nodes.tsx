import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { keepAnswer, keptAnswer, useKeptState } from '../lib/kept-answers';
import { PageHeader } from '../components/PageHeader';
import { ClaimButton } from '../components/ClaimButton';
import { MIcon } from '../components/MIcon';
import { CountryFlag } from '../components/CountryFlag';
import { InfoTip } from '../components/InfoTip';
import { useApp } from '../store/app';
import { canWithdraw, claimFrom, claimableNodes, unreadRevenueText, withdrawable as withdrawableOf, withdrawableText } from '../lib/claim';
import { removalLabel, removalStep } from '../lib/removal';
import { fmtDVPN, fmtDVPNExact, relativeTime, fmtFigure } from '../lib/format';
import { inUnit, unitFor } from '../lib/usage-view';
import { usersText } from '../lib/users';
import { usageBytes, type UsageSummary } from '../../../shared/usage';
import { Figure, Segmented } from './earnings-tabs/parts';
import { ReconnectServersModal } from '../components/ReconnectServersModal';
import { RecoverNodesHelp } from '../components/RecoverNodesHelp';
import { reconnectNodesByEndpoint, walletRecoveryTargets, type ReconnectNode, type WalletRecoveryTarget } from '../lib/wallet-recovery';
import { nodeHealth, serverAttention, type NodeHealth, type NodeHealthTone } from '../../../shared/node-health';
import type { DeployedNode, DiscoveredNodeView, NodeLiveStatus, RecoveryServerView, RemovalStage, VpnServiceType, NodeDeployTarget } from '../../../shared/types';
import { EARNINGS_RANGES, type EarningsRange } from '../../../shared/types';

import './nodes.css';
import './earnings.css';
import { dateFormat, intlLocale, msg, t, type Msg } from '../i18n';
import { countryName } from '../lib/country-name';

type TargetFilter = 'all' | NodeDeployTarget;
type ProtocolFilter = 'all' | VpnServiceType;

/** Official logo and full name per protocol (same files the deploy form uses). */
const PROTOCOLS: Record<VpnServiceType, { name: string; logo: string }> = {
  wireguard: { name: 'WireGuard', logo: './brand/protocols/wireguard.svg' },
  amneziawg: { name: 'AmneziaWG', logo: './brand/protocols/amneziawg.svg' },
  v2ray: { name: 'V2Ray', logo: './brand/protocols/v2ray.png' },
  xray: { name: 'Xray', logo: './brand/protocols/xray.svg' },
  openvpn: { name: 'OpenVPN', logo: './brand/protocols/openvpn.svg' },
  hysteria2: { name: 'Hysteria2', logo: './brand/protocols/hysteria2.svg' },
};

function inventoryProtocols(node: DeployedNode) {
  return [...new Set(node.serviceTypes?.length ? node.serviceTypes : [node.serviceType])];
}

function ProtocolCell({ node }: { node: DeployedNode }) {
  const protocols = inventoryProtocols(node);
  const single = protocols.length === 1;
  return (
    <ul className="nd-protocol-summary" aria-label={t('Served protocols')}>
      {protocols.map(type => {
        const protocol = PROTOCOLS[type];
        const name = protocol?.name ?? type;
        return (
          <li key={type}>
            {protocol && (
              <InfoTip text={name} placement="above">
                <span className="nd-protocol-logo"><img src={protocol.logo} alt="" /></span>
              </InfoTip>
            )}
            {(single || !protocol) && <span>{name}</span>}
          </li>
        );
      })}
    </ul>
  );
}

const BULK_CONCURRENCY = 8;

// ─── Pagination ───
const PAGE_SIZES = [10, 25, 50, 100] as const;
const PAGE_SIZE_KEY = 'nodes.pageSize';
function savedPageSize(): number {
  try {
    const v = Number(window.localStorage.getItem(PAGE_SIZE_KEY));
    return (PAGE_SIZES as readonly number[]).includes(v) ? v : PAGE_SIZES[0];
  } catch (err) {
    console.warn('nodes: saved page size unavailable', err);
    return PAGE_SIZES[0];
  }
}

async function runWithLimit<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<PromiseSettledResult<void>[]> {
  const results: PromiseSettledResult<void>[] = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      try {
        await worker(items[idx]!);
        results[idx] = { status: 'fulfilled', value: undefined };
      } catch (err) {
        results[idx] = { status: 'rejected', reason: err };
      }
    }
  });
  await Promise.all(runners);
  return results;
}

const fleetRangeLabels = { '24h': msg('24 hours'), '7d': msg('7 days'), '30d': msg('30 days'), '90d': msg('90 days'), all: msg('All time') };
const fleetRangeKey = 'nodes.summaryRange';
function savedFleetRange(): EarningsRange {
  try {
    const saved = localStorage.getItem(fleetRangeKey);
    return EARNINGS_RANGES.find(range => range === saved) ?? 'all';
  } catch (error) {
    console.warn('nodes: saved summary range unavailable', error);
    return 'all';
  }
}

function FleetSummary({ range, refresh }: { range: EarningsRange; refresh: number }) {
  const { nodes, liveStatuses } = useApp();
  // The last figures of this range show at once after a reload; they said "—" for ~3 s (screen audit 2026-12-16).
  const [usage, setUsage] = useKeptState<UsageSummary | undefined>(`nodes:usage:${range}`, undefined);
  const [earned, setEarned] = useKeptState<number | undefined>(`nodes:earned:${range}`, undefined);
  useEffect(() => {
    let active = true;
    let timer: number;
    async function read() {
      const [traffic, earnings] = await Promise.allSettled([
        window.api.usage?.summary?.({ range, measure: 'data', split: 'none', filter: {} }),
        window.api.earnings?.summary?.({ range, split: 'none' }),
      ]);
      if (!active) return;
      setUsage(traffic.status === 'fulfilled' ? traffic.value : undefined);
      setEarned(earnings.status === 'fulfilled' ? earnings.value?.earned : undefined);
      timer = window.setTimeout(read, 60_000);
    }
    void read();
    return () => { active = false; window.clearTimeout(timer); };
  }, [range, refresh]);

  const bytes = usage ? usageBytes(usage) + usage.mixed : undefined;
  const unit = unitFor('data', bytes ?? 0);
  const eligible = nodes.filter(canWithdraw);
  const remembered = eligible.some(node => liveStatuses[node.id]?.revenueReadAt);
  return (
    <section className="er-strip report-summary nd-fleet-summary" aria-label={t('My Nodes')}>
      <Figure label={t('Users')} unit={null} value={usage ? usersText(usage.people.users, usage.people.unnamed) : '—'} hint={t(fleetRangeLabels[range])} />
      <Figure label={t('Data served')} unit={unit.name} value={bytes === undefined ? '—' : inUnit(bytes, unit)} hint={t(fleetRangeLabels[range])} />
      <Figure label={t('Earned')} value={earned === undefined ? '—' : fmtDVPNExact(earned)} hint={t(fleetRangeLabels[range])} />
      <Figure label={t('Ready to withdraw')} value={withdrawableText(eligible, liveStatuses) + (remembered ? ' *' : '')}
        hint={remembered ? t('Solana could not be read, last known value') : unreadRevenueText(eligible, liveStatuses) ?? t('Current balance')} />
    </section>
  );
}

export function Nodes() {
  const {
    nodes,
    navigate,
    refreshStatus,
    liveStatuses,
    refreshNodes,
    reapStuckNodes,
    confirm,
    pushToast,
    dismissToast,
    wallet,
    walletEpoch,
  } = useApp();
  const [summaryRefresh, setSummaryRefresh] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [summaryRange, setSummaryRange] = useState(savedFleetRange);
  function chooseSummaryRange(range: EarningsRange) {
    setSummaryRange(range);
    try {
      localStorage.setItem(fleetRangeKey, range);
    } catch (error) {
      console.warn('nodes: could not save summary range', error);
    }
  }
  const [targetFilter, setTargetFilter] = useState<TargetFilter>('all');
  const [protocolFilter, setProtocolFilter] = useState<ProtocolFilter>('all');
  const [bulkRunning, setBulkRunning] = useState<'start' | 'stop' | 'claim' | null>(null);

  // ─── NM032: nodes found from the wallet + servers waiting for a login ───
  // The last scan shows at once after a reload: the "Restore access" banner appeared ~3 s late and pushed the
  // page down (screen audit 2026-12-16). The scan runs again underneath as before.
  const [recovery, setRecovery] = useState<{ epoch: number; discovered: DiscoveredNodeView[]; servers: RecoveryServerView[] }>(() => ({
    epoch: walletEpoch, discovered: [], servers: [],
    ...keptAnswer<{ discovered: DiscoveredNodeView[]; servers: RecoveryServerView[] }>('nodes:recovery'),
  }));
  useEffect(() => {
    if (recovery.epoch === walletEpoch) keepAnswer('nodes:recovery', { discovered: recovery.discovered, servers: recovery.servers });
  }, [recovery, walletEpoch]);
  const discovered = recovery.epoch === walletEpoch ? recovery.discovered : [];
  const servers = recovery.epoch === walletEpoch ? recovery.servers : [];
  const [reconnectOpen, setReconnectOpen] = useState(false);
  const [reconnectHost, setReconnectHost] = useState<string | undefined>(undefined);
  const [scanning, setScanning] = useState(false);
  const loadRecovery = async () => {
    const epoch = useApp.getState().walletEpoch;
    try {
      const [discovered, servers] = await Promise.all([window.api.nodes.discovered(), window.api.nodes.recoveryServers()]);
      if (useApp.getState().walletEpoch !== epoch) return;
      setRecovery({ epoch, discovered, servers });
    } catch (err) {
      console.warn('recovery state unavailable', err);
    }
  };
  useEffect(() => {
    void loadRecovery();
  }, [nodes, walletEpoch]);
  // Only nodes already checked count: a server that does not answer must not be offered a login.
  const attention = useMemo(() => serverAttention(nodes, liveStatuses), [nodes, liveStatuses]);
  const downEndpoints = useMemo(
    () => [...new Set(nodes.filter((n) => n.host && liveStatuses[n.id]?.serverDown).map(n => n.host!.toLowerCase() + ':' + (n.sshPort ?? 22)))],
    [nodes, liveStatuses],
  );
  const waitingServers = servers.filter(s => s.discovered + s.listedWaiting > 0 && !downEndpoints.includes(s.host.toLowerCase() + ':' + s.port));
  const hasSampleServers = window.api.simulation?.active === true && servers.some(server => server.simulationExample && !server.connected);
  const [reconnectPort, setReconnectPort] = useState(22);
  const [reconnectSession, setReconnectSession] = useState<{
    epoch: number;
    recoveryTargets?: WalletRecoveryTarget[];
    nodesByEndpoint?: ReadonlyMap<string, ReconnectNode[]>;
  }>();
  const openReconnect = (host?: string, port = 22, targets?: WalletRecoveryTarget[]) => {
    setReconnectPort(port);
    setReconnectHost(host);
    setReconnectSession({
      epoch: walletEpoch,
      recoveryTargets: targets,
      nodesByEndpoint: targets || host !== undefined ? undefined : reconnectNodesByEndpoint(nodes, walletRecoveryTargets(discovered, servers)),
    });
    setReconnectOpen(true);
  };
  const findMyNodes = async () => {
    setScanning(true);
    try {
      const r = await window.api.nodes.discover();
      await loadRecovery();
      if (r.incomplete) {
        pushToast({ tone: 'warn', title: t('The search did not finish'), body: t('Solana could not be read completely, so nodes may be missing. Try again in a moment.') });
      }
      const back = r.recovered?.length ?? 0;
      const finishing = r.finishing?.length ?? 0;
      if (back) pushToast({ tone: 'success', title: back === 1 ? t('1 node is back, with its key') : t('{back} nodes are back, with their keys', { back }), body: r.recovered!.join(', ').slice(0, 160) });
      if (finishing) pushToast({ tone: 'success', title: finishing === 1 ? t('1 removal continues') : t('{finishing} removals continue', { finishing }), body: t('The money on it returns to your wallet.') });
      if (!r.found.length && (r.incomplete || back || finishing)) return;
      pushToast({
        tone: r.found.length ? 'success' : 'info',
        title: r.found.length ? (r.found.length === 1 ? t('Found {found} node from your wallet', { found: r.found.length }) : t('Found {found} nodes from your wallet', { found: r.found.length })) : t('No missing nodes found'),
        body: (r.alreadyManaged ? t('Checked {scannedTxs} wallet transactions, {alreadyManaged} already listed{value}.', { scannedTxs: r.scannedTxs, alreadyManaged: r.alreadyManaged, value: r.fundedOnly ? (r.fundedOnly === 1 ? t(', {fundedOnly} cancelled deploy skipped', { fundedOnly: r.fundedOnly }) : t(', {fundedOnly} cancelled deploys skipped', { fundedOnly: r.fundedOnly })) : '' }) : t('Checked {scannedTxs} wallet transactions{value}.', { scannedTxs: r.scannedTxs, value: r.fundedOnly ? (r.fundedOnly === 1 ? t(', {fundedOnly} cancelled deploy skipped', { fundedOnly: r.fundedOnly }) : t(', {fundedOnly} cancelled deploys skipped', { fundedOnly: r.fundedOnly })) : '' })),
      });
    } catch (err) {
      pushToast({ tone: 'error', title: t('Could not search for your nodes'), body: (err as Error).message });
    } finally {
      setScanning(false);
    }
  };

  // Withdrawable = tDVPN already on the node key + revenue still held on chain
  // (withdraw moves the revenue to the key first). Revenue comes from the live status.
  const withdrawable = (n: (typeof nodes)[number]) => withdrawableOf(n, liveStatuses);
  const claimable = useMemo(() => claimableNodes(nodes, liveStatuses), [nodes, liveStatuses]);
  const totalClaimable = useMemo(() => withdrawableText(claimable, liveStatuses), [claimable, liveStatuses]);

  // Tick while any node is unbonding so its countdown chip stays honest between polls.
  const [, setNowTick] = useState(0);
  const anyUnbonding = nodes.some((n) => n.removalStage === 'unbonding');
  useEffect(() => {
    if (!anyUnbonding) return;
    const iv = setInterval(() => setNowTick((t) => t + 1), 30_000);
    return () => clearInterval(iv);
  }, [anyUnbonding]);

  const nodeIdsKey = useMemo(() => nodes.map((n) => n.id).sort().join(','), [nodes]);
  useEffect(() => {
    for (const id of nodeIdsKey.split(',').filter(Boolean)) void refreshStatus(id).catch((err: unknown) => console.warn('node status not read', err));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nodeIdsKey]);

  const stoppable = useMemo(
    () =>
      nodes.filter(
        (n) =>
          !n.removalStage &&
          (n.status === 'offline' || n.status === 'error') &&
          // Start cannot help these: the server is gone, the deploy never finished, or it is closed on chain.
          !liveStatuses[n.id]?.serverDown &&
          !['deploy-failed', 'closed'].includes(nodeHealth(n, liveStatuses[n.id]).state),
      ),
    [nodes, liveStatuses],
  );
  const running = useMemo(
    () => nodes.filter((n) => !n.removalStage && (n.status === 'online' || n.status === 'loading')),
    [nodes],
  );
  // A node whose deploy is running is not stuck (the main process skips it too).
  const deployingId = useApp((s) => (s.progress && !['done', 'error', 'cancelled'].includes(s.progress.phase) ? s.progress.nodeId : undefined));
  const stuckCount = useMemo(
    () => nodes.filter((n) => n.target === 'local' && (n.status === 'loading' || n.status === 'error') && !n.removalStage && n.registeredOnChain === false && n.id !== deployingId).length,
    [nodes, deployingId],
  );

  const handleReapStuck = async () => {
    const ok = await confirm({
      title: stuckCount > 0 ? (stuckCount === 1 ? t('Clear {stuckCount} stuck node?', { stuckCount }) : t('Clear {stuckCount} stuck nodes?', { stuckCount })) : t('Clear stuck nodes?'),
      body:
        t('Removes nodes stuck on "Starting" that never ran, along with their files on this computer.'),
      tone: 'warning',
      confirmLabel: t('Clear stuck'),
    });
    if (!ok) return;
    await reapStuckNodes();
  };

  const bulkAction = async (mode: 'start' | 'stop') => {
    let targets = mode === 'start' ? stoppable : running;
    if (targets.length === 0) return;
    const ok = await confirm({
      title: mode === 'start' ? t('Start {targets} nodes?', { targets: targets.length }) : t('Stop {targets} nodes?', { targets: targets.length }),
      body:
        mode === 'start'
          ? t('Starts every stopped node, on this computer and on your servers.')
          : t('Stops every running node. Their data is kept, and Start all brings them back.'),
      tone: mode === 'stop' ? 'warning' : 'info',
      confirmLabel: mode === 'start' ? t('Start all') : t('Stop all'),
    });
    if (!ok) return;

    if (mode === 'start' && targets.some((n) => n.target === 'local')) {
      const report = await window.api.system.report().catch(() => null);
      if (!report?.dockerReachable) {
        pushToast({
          title: t('Docker is not running'),
          body:
            report?.dockerError?.slice(0, 140) ??
            t('Start Docker Desktop first. You can do that in Manage Docker.'),
          tone: 'error',
        });
        // Docker is only needed on this computer: the nodes on servers are still started.
        targets = targets.filter((n) => n.target !== 'local');
        if (targets.length === 0) return;
      }
    }

    setBulkRunning(mode);
    const progressId = pushToast({
      title: mode === 'start' ? t('Starting {targets} nodes…', { targets: targets.length }) : t('Stopping {targets} nodes…', { targets: targets.length }),
      tone: 'info',
      durationMs: 60_000,
    });

    const results = await runWithLimit(targets, BULK_CONCURRENCY, async (n) => {
      if (mode === 'start') await window.api.nodes.start(n.id);
      else await window.api.nodes.stop(n.id);
    });

    dismissToast(progressId);
    const fulfilled = results.filter((r) => r.status === 'fulfilled').length;
    const failed = results.length - fulfilled;
    if (failed === 0) {
      pushToast({
        title: mode === 'start' ? t('Started {nodes}', { nodes: nodeCount(fulfilled) }) : t('Stopped {nodes}', { nodes: nodeCount(fulfilled) }),
        tone: 'success',
      });
    } else {
      // Each failed node by name with its own reason (the first three; the rest are counted).
      const lines = results.flatMap((r, i) =>
        r.status === 'rejected' ? [`${targets[i].moniker || targets[i].name}: ${t(r.reason instanceof Error ? r.reason.message : String(r.reason))}`] : [],
      );
      pushToast({
        title: mode === 'start' ? t('Started {fulfilled}, {failed} failed', { fulfilled, failed }) : t('Stopped {fulfilled}, {failed} failed', { fulfilled, failed }),
        body: lines.slice(0, 3).join(', ').slice(0, 300) + (lines.length > 3 ? `, +${lines.length - 3}` : ''),
        tone: 'warn',
      });
    }

    await refreshNodes();
    for (const n of targets) void refreshStatus(n.id).catch((err: unknown) => console.warn('node status not read', err));
    setBulkRunning(null);
  };

  const removeDownNodes = async () => {
    const targets = attention.down.nodes;
    if (targets.length === 0) return;
    const many = targets.length > 1;
    const ok = await confirm({
      title: (many ? t('Remove {targets} nodes?', { targets: targets.length }) : t('Remove {targets} node?', { targets: targets.length })),
      body: (many ? t('{targets}. They are closed on chain and cannot be started again. The 1 tDVPN bond of each node and any earnings return to your wallet after about 1 hour.', { targets: targets.map((n) => n.moniker).join(', ') }) : t('{targets}. It is closed on chain and cannot be started again. The 1 tDVPN bond and any earnings return to your wallet after about 1 hour.', { targets: targets.map((n) => n.moniker).join(', ') })),
      tone: 'danger',
      confirmLabel: (many ? t('Remove {targets} nodes', { targets: targets.length }) : t('Remove {targets} node', { targets: targets.length })),
    });
    if (!ok) return;
    const results = await runWithLimit(targets, BULK_CONCURRENCY, (n) => window.api.nodes.remove(n.id));
    const failed = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    pushToast({
      title: failed.length ? t('Removing {targets}, {failed} failed', { targets: targets.length - failed.length, failed: failed.length }) : (many ? t('Removing {targets} nodes', { targets: targets.length }) : t('Removing {targets} node', { targets: targets.length })),
      body: failed.length ? String(failed[0].reason?.message ?? failed[0].reason) : t('Each row shows its progress.'),
      tone: failed.length ? 'warn' : 'info',
    });
    await refreshNodes();
  };

  const bulkClaim = async () => {
    setBulkRunning('claim');
    try {
      await claimFrom(claimable);
    } finally {
      setBulkRunning(null);
    }
  };

  const counts = useMemo(() => {
    let local = 0;
    let ssh = 0;
    for (const n of nodes) {
      if (n.target === 'local') local++;
      else ssh++;
    }
    return { local, ssh };
  }, [nodes]);

  const filtered = useMemo(() => {
    return nodes.filter((n) => {
      if (targetFilter !== 'all' && n.target !== targetFilter) return false;
      if (protocolFilter !== 'all' && !inventoryProtocols(n).includes(protocolFilter)) return false;
      return true;
    });
  }, [nodes, targetFilter, protocolFilter]);
  // Nodes found from the wallet are server nodes of unknown protocol: they follow the Target filter
  // and only show under "all" protocols (they used to show under every filter, e.g. Local).
  const shownDiscovered = targetFilter !== 'local' && protocolFilter === 'all' ? discovered : [];

  // Put wallet matches first so their management action is visible in a paginated fleet.
  const [pageSize, setPageSize] = useState<number>(savedPageSize);
  const [page, setPage] = useState(0);
  const totalRows = filtered.length + shownDiscovered.length;
  const pageCount = Math.max(1, Math.ceil(totalRows / pageSize));
  const safePage = Math.min(page, pageCount - 1);
  const tableScroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (tableScroll.current) tableScroll.current.scrollTop = 0;
  }, [safePage, pageSize, targetFilter, protocolFilter]);
  const rowStart = safePage * pageSize;
  const rowEnd = Math.min(totalRows, rowStart + pageSize);
  const pageDiscovered = shownDiscovered.slice(rowStart, rowEnd);
  const pageNodes = filtered.slice(
    Math.max(0, rowStart - shownDiscovered.length),
    Math.max(0, rowEnd - shownDiscovered.length),
  );
  useEffect(() => {
    setPage(0);
  }, [targetFilter, protocolFilter, pageSize]);
  const changePageSize = (size: number) => {
    setPageSize(size);
    try {
      window.localStorage.setItem(PAGE_SIZE_KEY, String(size));
    } catch (err) {
      console.warn('nodes: could not save page size', err);
    }
  };

  return (
    <div className={`flex flex-col gap-3${totalRows >= 10 ? ' nd-inventory-page' : ''}`}>
      <PageHeader
        title={t('Nodes')}
        subtitle={
          nodes.length === 0 && discovered.length === 0
            ? t('No nodes deployed yet')
            : (discovered.length ? t('{local} local, {ssh} SSH, {nodes} total, {discovered} view only', { local: counts.local, ssh: counts.ssh, nodes: nodes.length, discovered: discovered.length }) : t('{local} local, {ssh} SSH, {nodes} total', { local: counts.local, ssh: counts.ssh, nodes: nodes.length }))
        }
        right={
          <>
            {wallet && nodes.length > 0 && <div className="nd-summary-period">
              <Segmented label={t('Time range')} value={summaryRange} onChange={chooseSummaryRange}
                options={EARNINGS_RANGES.map(range => [range, t(fleetRangeLabels[range])] as const)} />
              <select className="field-input" aria-label={t('Time range')} value={summaryRange}
                onChange={event => chooseSummaryRange(event.target.value as EarningsRange)}>
                {EARNINGS_RANGES.map(range => <option key={range} value={range}>{t(fleetRangeLabels[range])}</option>)}
              </select>
            </div>}
            {(waitingServers.length > 1 || hasSampleServers) && attention.login.nodes === 0 && discovered.length === 0 && <button className="btn btn-secondary" onClick={() => openReconnect()}>{t('Connect multiple servers')}</button>}
            <span className="nd-recovery-actions">
              <button
                className="btn btn-secondary"
                onClick={() => void findMyNodes()}
                disabled={scanning || bulkRunning !== null}
                title={t('Find nodes your wallet funded that are missing from this list.')}
              >
                <MIcon name={scanning ? 'hourglass_top' : 'restore'} size={14} />
                {scanning ? t('Searching…') : t('Recover nodes')}
              </button>
              <RecoverNodesHelp align="right" />
            </span>
            <button
              className="btn btn-secondary"
              onClick={() => {
                // The button turns while the reads run: it gave no sign it had done anything (screen audit 2026-12-16).
                setRefreshing(true);
                setSummaryRefresh(value => value + 1);
                void Promise.allSettled([
                  refreshNodes(),
                  ...nodes.map((n) => refreshStatus(n.id, true).catch((err: unknown) => console.warn('node status not read', err))),
                ]).finally(() => setRefreshing(false));
              }}
              disabled={bulkRunning !== null || refreshing}
              aria-busy={refreshing || undefined}
            >
              <MIcon name="refresh" size={14} className={refreshing ? 'ring-spin' : ''} />
              {t('Refresh')}
            </button>
          </>
        }
      />
      {wallet && discovered.length > 0 && (
        <NodesBanner
          label={t('Nodes to reconnect')}
          tone="accent"
          icon="link"
          title={t('Restore access to {nodes}', { nodes: discovered.length === 1 ? discovered[0].moniker : nodeCount(discovered.length) })}
          body={t('Found in your wallet history.')}
          action={<BannerButton primary icon="arrow_forward" label={t('Review recovery')} onClick={() => {
            const targets = walletRecoveryTargets(discovered, servers);
            const single = targets.length === 1 && (targets[0].host || discovered.length === 1) ? targets[0] : undefined;
            openReconnect(single?.host, single?.port, targets);
          }} />}
        />
      )}
      {wallet && nodes.length > 0 && <FleetSummary key={`${walletEpoch}:${summaryRange}`} range={summaryRange} refresh={summaryRefresh} />}

      {attention.login.nodes > 0 ? (
        <NodesBanner
          label={t('Servers that need a login')}
          icon="link"
          tone="accent"
          title={(attention.login.hosts.length === 1 ? t('Log in to your server to manage {nodes}', { nodes: nodeCount(attention.login.nodes) }) : t('Log in to {hosts} servers to manage {nodes}', { hosts: attention.login.hosts.length, nodes: nodeCount(attention.login.nodes) }))}
          body={attention.login.hosts.join(', ')}
          action={<BannerButton primary icon="link" label={waitingServers.length > 1 ? t('Connect multiple servers') : t('Connect server')} onClick={() => {
            if (waitingServers.length === 1) openReconnect(waitingServers[0].host, waitingServers[0].port);
            else openReconnect();
          }} />}
        />
      ) : null}
      {attention.down.nodes.length > 0 ? (
        <NodesBanner
          label={t('Servers that are down')}
          icon="cloud_off"
          tone="red"
          title={(attention.down.nodes.length === 1 ? (attention.down.hosts.length === 1 ? t('{nodes} is down because a server does not answer', { nodes: nodeCount(attention.down.nodes.length) }) : t('{nodes} is down because {hosts} servers do not answer', { nodes: nodeCount(attention.down.nodes.length), hosts: attention.down.hosts.length })) : (attention.down.hosts.length === 1 ? t('{nodes} are down because a server does not answer', { nodes: nodeCount(attention.down.nodes.length) }) : t('{nodes} are down because {hosts} servers do not answer', { nodes: nodeCount(attention.down.nodes.length), hosts: attention.down.hosts.length })))}
          body={(attention.down.hosts.length === 1 ? (attention.down.nodes.length === 1 ? t('{hosts}. Turn the server back on, or remove the node to get its bond back.', { hosts: attention.down.hosts.join(', ') }) : t('{hosts}. Turn the server back on, or remove the nodes to get their bonds back.', { hosts: attention.down.hosts.join(', ') })) : (attention.down.nodes.length === 1 ? t('{hosts}. Turn the servers back on, or remove the node to get its bond back.', { hosts: attention.down.hosts.join(', ') }) : t('{hosts}. Turn the servers back on, or remove the nodes to get their bonds back.', { hosts: attention.down.hosts.join(', ') })))}
          action={<BannerButton icon="delete" label={t('Remove {nodes}', { nodes: nodeCount(attention.down.nodes.length) })} onClick={() => void removeDownNodes()} />}
        />
      ) : null}

      <ReconnectServersModal
        open={reconnectOpen && reconnectSession?.epoch === walletEpoch}
        servers={servers}
        downEndpoints={downEndpoints}
        initialHost={reconnectHost}
        initialPort={reconnectPort}
        recoveryTargets={reconnectSession?.epoch === walletEpoch ? reconnectSession.recoveryTargets : undefined}
        nodesByEndpoint={reconnectSession?.epoch === walletEpoch ? reconnectSession.nodesByEndpoint : undefined}
        discovered={discovered}
        onClose={() => setReconnectOpen(false)}
        onFinished={() => {
          void refreshNodes();
          void loadRecovery();
        }}
      />

      <div className="card overflow-hidden nd-inventory">
        {(nodes.length > 0 || discovered.length > 0) && (
          <div className="nd-filters nd-toolbar">
            <span className="sr-only" role="status">{t('{totalRows} of {nodes} nodes shown', { totalRows, nodes: nodes.length + discovered.length })}</span>
            <div className="nd-filter-controls">
              <div className="nd-hosting" role="group" aria-label={t('Filter by hosting')}>
                {([
                  ['all', t('All'), nodes.length + discovered.length],
                  ['local', t('Local'), counts.local],
                  ['remote', 'SSH', counts.ssh + discovered.length],
                ] as const).map(([target, label, count]) => (
                  <button type="button" key={target} aria-pressed={targetFilter === target}
                    onClick={() => setTargetFilter(target)}>
                    {label}<span>{count}</span>
                  </button>
                ))}
              </div>
              <label className="nd-protocol">
                <span>{t('Protocol')}</span>
                <select className="field-input" value={protocolFilter} onChange={(e) => setProtocolFilter(e.target.value as ProtocolFilter)}>
                  <option value="all">{t('All protocols')}</option>
                  {Object.entries(PROTOCOLS).map(([key, protocol]) => <option key={key} value={key}>{protocol.name}</option>)}
                </select>
              </label>
            </div>
            <div className="nd-fleet-actions" role="group" aria-label={t('Fleet actions')}>
              <button
                className="btn btn-tint nd-start"
                onClick={() => void bulkAction('start')}
                disabled={stoppable.length === 0 || bulkRunning !== null}
                title={stoppable.length === 0 ? t('No stopped nodes.') : (stoppable.length === 1 ? t('Start {stoppable} stopped node', { stoppable: stoppable.length }) : t('Start {stoppable} stopped nodes', { stoppable: stoppable.length }))}
              >
                <MIcon name={bulkRunning === 'start' ? 'hourglass_top' : 'play_arrow'} size={15} filled />
                {bulkRunning === 'start' ? t('Starting…') : t('Start all')}
                {bulkRunning !== 'start' && stoppable.length > 0 && <span className="nd-action-count">{stoppable.length}</span>}
              </button>
              <button
                className="btn btn-danger nd-stop"
                onClick={() => void bulkAction('stop')}
                disabled={running.length === 0 || bulkRunning !== null}
                title={running.length === 0 ? t('No running nodes.') : (running.length === 1 ? t('Stop {running} running node', { running: running.length }) : t('Stop {running} running nodes', { running: running.length }))}
              >
                <MIcon name={bulkRunning === 'stop' ? 'hourglass_top' : 'stop'} size={15} filled />
                {bulkRunning === 'stop' ? t('Stopping…') : t('Stop all')}
                {bulkRunning !== 'stop' && running.length > 0 && <span className="nd-action-count">{running.length}</span>}
              </button>
              <ClaimButton
                amount={claimable.length > 0 ? totalClaimable : undefined}
                busy={bulkRunning === 'claim'}
                onClick={() => void bulkClaim()}
                disabled={claimable.length === 0 || bulkRunning !== null}
                title={
                  claimable.length === 0
                    ? t('Nothing to withdraw yet.')
                    : (claimable.length === 1 ? t('Withdraw about {totalClaimable} tDVPN from {claimable} node.', { totalClaimable: totalClaimable, claimable: claimable.length }) : t('Withdraw about {totalClaimable} tDVPN from {claimable} nodes.', { totalClaimable: totalClaimable, claimable: claimable.length }))
                }
              />
              {stuckCount > 0 ? (
                <button
                  className="btn btn-secondary"
                  onClick={() => void handleReapStuck()}
                  disabled={bulkRunning !== null}
                  title={(stuckCount === 1 ? t('Clear {stuckCount} node stuck on "Starting".', { stuckCount }) : t('Clear {stuckCount} nodes stuck on "Starting".', { stuckCount }))}
                  style={{ color: 'var(--yellow)' }}
                >
                  <MIcon name="cleaning_services" size={14} />
                  {t('Clear stuck ({stuckCount})', { stuckCount })}
                </button>
              ) : null}
            </div>
          </div>
        )}
        <div className="overflow-auto nd-inventory-scroll" ref={tableScroll}>
        <table className="tbl nd-inventory-table">
          <thead>
            <tr>
              <th scope="col">{t('Moniker')}</th>
              <th scope="col" className="nd-location node-flag-head">{t('Location')}</th>
              <th scope="col" className="nd-compact-column">{t('Hosting')}</th>
              <th scope="col">{t('Address')}</th>
              <th scope="col">{t('Status')}</th>
              <th scope="col" className="nd-protocol-column">{t('Protocols')}</th>
              <th scope="col">{t('Withdrawable')}</th>
              <th scope="col" className="nd-compact-column">{t('Created')}</th>
            </tr>
          </thead>
          <tbody>
            {pageDiscovered.map((d) => (
              <tr key={`found-${d.operatorAddress}`}>
                <td style={{ color: 'var(--text)', fontWeight: 500 }}>
                  <div className="nd-cell-content">
                    <MIcon name="dns" size={16} />
                    <span className="node-name-label" dir="auto" title={d.moniker}>
                      {d.moniker}
                    </span>
                  </div>
                  <small className="nd-compact-meta mono-inline row-text" title={d.host}>{d.host ?? t('server not known yet')}</small>
                </td>
                <td className="nd-location text-[11px]" style={{ color: 'var(--text-dim)' }}><span className="nd-location-empty">—</span><small className="nd-compact-meta">SSH</small></td>
                <td>
                  <span className="chip chip-success">
                    <MIcon name="cloud" size={12} />
                    SSH
                  </span>
                </td>
                <td>
                  <span
                    className="mono-inline text-[11px] block row-text"
                    style={{ color: 'var(--text-dim)' }}
                    title={d.host ?? undefined}
                  >
                    {d.host ?? t('server not known yet')}
                  </span>
                </td>
                <td>
                  <div className="nd-discovery-status">
                  {d.unverified ? (
                    <span
                      className="chip chip-warn"
                      title={t('Could not read this node on chain. Use Recover nodes to check again. Node key {operatorAddress}', { operatorAddress: d.operatorAddress })}
                    >
                      {t('Not verified')}
                    </span>
                  ) : (
                    <span className={`chip ${d.chainStatus === 0 ? 'chip-muted' : 'chip-accent'}`} title={d.nodePda ? t('Node account {nodePda}', { nodePda: d.nodePda }) : t('Node key {operatorAddress}', { operatorAddress: d.operatorAddress })}>
                      {d.chainStatus === 1 ? t('Listed on chain') : d.chainStatus === 0 ? t('Delisted') : t('On chain')}
                    </span>
                  )}
                  <small title={t('Found from your wallet. Reconnect its server to manage it.')}>{t('View only')}</small>
                  </div>
                </td>
                <td className="uppercase text-[11px] tracking-wider" style={{ color: 'var(--text-muted)' }}>
                  —
                </td>
                <td>
                  —
                </td>
                <td style={{ color: 'var(--text-muted)' }}>{relativeTime(d.fundedAt)}</td>
              </tr>
            ))}
            {pageNodes.map((n) => {
              const s = liveStatuses[n.id];
              const address = n.target === 'local' ? `:${n.port}` : `${n.host}:${n.port}`;
              const location = n.country ? countryName(n.country.toUpperCase()) : (n.countryName ?? t('Unknown'));
              return (
                <tr
                  key={n.id}
                  onClick={() => navigate({ name: 'node-details', id: n.id })}
                  style={{ cursor: 'pointer' }}
                >
                  <td style={{ color: 'var(--text)', fontWeight: 500 }}>
                    <div className="nd-cell-content">
                      <MIcon name="dns" size={16} />
                      <span className="node-name-label" dir="auto" title={n.moniker}>
                        {n.moniker}
                      </span>
                    </div>
                    <small className="nd-compact-meta mono-inline row-text" title={address}>{address}</small>
                  </td>
                  <td className="nd-location">
                    {n.target === 'local' ? (
                      <span className="nd-cell-content text-[11px]" style={{ color: 'var(--text)' }}>
                        <MIcon name="desktop_windows" size={14} />
                        <span className="row-text">{t('This device')}</span>
                      </span>
                    ) : (
                      <span className="nd-cell-content text-[11px]" style={{ color: 'var(--text)' }}>
                        <CountryFlag code={n.country} />
                        <span className="row-text" title={location}>{location}</span>
                      </span>
                    )}
                    <small className="nd-compact-meta">{n.target === 'local' ? t('Local') : 'SSH'}</small>
                  </td>
                  <td>
                    <span className={`chip ${n.target === 'local' ? 'chip-accent' : 'chip-success'}`}>
                      <MIcon name={n.target === 'local' ? 'desktop_windows' : 'cloud'} size={12} />
                      {n.target === 'local' ? t('Local') : 'SSH'}
                    </span>
                  </td>
                  <td>
                    <span
                      className="mono-inline text-[11px] block row-text"
                      style={{ color: 'var(--text-dim)' }}
                      title={address}
                    >
                      {address}
                    </span>
                  </td>
                  <td>
                    <StatusChip
                      health={nodeHealth(n, s)}
                      removalStage={n.removalStage}
                      unbondsAt={n.unbondsAt}
                      pendingHostCleanup={n.pendingHostCleanup}
                    />
                  </td>
                  <td>
                    <ProtocolCell node={n} />
                  </td>
                  <td
                    className="mono-inline"
                    style={{ color: 'var(--text-muted)' }}
                    title={
                      n.pendingHostCleanup
                        ? t('The bond and node funds are back in your wallet. Only server cleanup is left.')
                        : n.removalStage
                          ? t('{balanceDVPN} on the node key, {value} revenue on chain, plus the 1 tDVPN bond', { balanceDVPN: fmtFigure(n.balanceDVPN), value: s?.revenueDVPN === undefined ? '—' : fmtFigure(s.revenueDVPN) })
                          : (s?.revenueReadAt ? t('{balanceDVPN} on the node key, {value} revenue on chain, read {revenueReadAt}', { balanceDVPN: fmtFigure(n.balanceDVPN), value: s?.revenueDVPN === undefined ? '—' : fmtFigure(s.revenueDVPN), revenueReadAt: relativeTime(s.revenueReadAt) }) : t('{balanceDVPN} on the node key, {value} revenue on chain', { balanceDVPN: fmtFigure(n.balanceDVPN), value: s?.revenueDVPN === undefined ? '—' : fmtFigure(s.revenueDVPN) }))
                    }
                  >
                    {withdrawableText([n], liveStatuses)} tDVPN
                    {n.removalStage && !n.pendingHostCleanup ? (
                      <span style={{ color: 'var(--text-dim)' }}>{t('+ 1 bond')}</span>
                    ) : null}
                  </td>
                  <td style={{ color: 'var(--text-muted)' }}>
                    {relativeTime(n.createdAt)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        </div>
        {nodes.length === 0 && discovered.length === 0 ? (
          <div className="card-body">
            <div
              className="flex flex-col items-center text-center"
              style={{ padding: '28px 24px', gap: 10 }}
            >
              <div
                className="rounded-2xl grid place-items-center"
                style={{
                  height: 64,
                  width: 64,
                  background:
                    'color-mix(in srgb, var(--accent) 14%, transparent)',
                  border:
                    '1px solid color-mix(in srgb, var(--accent) 35%, transparent)',
                  color: 'var(--accent)',
                }}
              >
                <MIcon name="dns" size={32} />
              </div>
              <div
                className="font-medium"
                style={{
                  color: 'var(--text)',
                  fontSize: 'clamp(18px, 2vw, 24px)',
                  lineHeight: 1.2,
                  letterSpacing: '-0.01em',
                }}
              >
                {t('No nodes deployed yet')}
              </div>
              <p
                className="max-w-lg"
                style={{
                  color: 'var(--text-muted)',
                  fontSize: 13,
                  lineHeight: 1.5,
                }}
              >
                {t('Deploy your first node to start earning tDVPN: on this computer, or on your own server.')}
              </p>
              <div className="flex items-center gap-2 flex-wrap justify-center mt-1">
                <button
                  className="btn btn-primary"
                  onClick={() => navigate({ name: 'deploy-local' })}
                  style={{ fontSize: 14, padding: '10px 18px', height: 'auto' }}
                >
                  <MIcon name="desktop_windows" size={16} />
                  {t('Deploy locally')}
                </button>
                <button
                  className="btn btn-secondary"
                  onClick={() => navigate({ name: 'deploy-ssh' })}
                  style={{ fontSize: 14, padding: '10px 18px', height: 'auto' }}
                >
                  <MIcon name="cloud" size={16} />
                  {t('Deploy via SSH')}
                </button>
                <button
                  className="btn btn-ghost"
                  onClick={() => navigate({ name: 'deploy-ssh-batch' })}
                  style={{ fontSize: 14, padding: '10px 18px', height: 'auto' }}
                >
                  <MIcon name="grid_view" size={16} />
                  {t('Batch deploy')}
                </button>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                  <button
                    className="btn btn-ghost"
                    onClick={() => void findMyNodes()}
                    disabled={scanning}
                    style={{ fontSize: 14, padding: '10px 18px', height: 'auto' }}
                    title={t('Had nodes before? Find them from your wallet.')}
                  >
                    <MIcon name={scanning ? 'hourglass_top' : 'restore'} size={16} />
                    {scanning ? t('Searching…') : t('Recover nodes')}
                  </button>
                  <RecoverNodesHelp align="center" />
                </span>
              </div>
            </div>
          </div>
        ) : totalRows === 0 ? (
          <div className="card-body">
            <div className="empty-state">
              <MIcon name="filter_alt" size={24} />
              <div className="text-sm" style={{ color: 'var(--text-muted)' }}>
                {t('No nodes match.')}
              </div>
            </div>
          </div>
        ) : (
          <div
            className="nd-inventory-pager flex items-center justify-between gap-4 flex-wrap"
          >
            <span className="text-[12px]" style={{ color: 'var(--text-dim)', fontVariantNumeric: 'tabular-nums' }}>
              {/* One page: the filter above already shows the count. */}
              {pageCount > 1 ? t('Showing {rowStart} to {rowEnd} of {totalRows}', { rowStart: rowStart + 1, rowEnd, totalRows }) : null}
            </span>
            <div className="flex items-center gap-4">
              <div className="flex items-center gap-2">
                <span className="text-xs" style={{ color: 'var(--text-dim)' }}>{t('Rows per page')}</span>
                <div className="nd-hosting" role="group" aria-label={t('Rows per page')}>
                  {PAGE_SIZES.map((size) => (
                    <button type="button" key={size} aria-pressed={size === pageSize} onClick={() => changePageSize(size)}>{size}</button>
                  ))}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setPage(safePage - 1)}
                  disabled={safePage === 0}
                  aria-label={t('Previous page')}
                  title={t('Previous page')}
                >
                  <MIcon name="chevron_left" size={14} />
                </button>
                <span
                  className="text-[12px]"
                  style={{ color: 'var(--text)', fontVariantNumeric: 'tabular-nums', minWidth: 76, textAlign: 'center' }}
                >
                  {t('Page {safePage} of {pageCount}', { safePage: safePage + 1, pageCount })}
                </span>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setPage(safePage + 1)}
                  disabled={safePage >= pageCount - 1}
                  aria-label={t('Next page')}
                  title={t('Next page')}
                >
                  <MIcon name="chevron_right" size={14} />
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function nodeCount(count: number): string {
  return count === 1 ? t('{count} node', { count }) : t('{count} nodes', { count });
}

function NodesBanner({ label, icon, tone, title, body, action }: { label: string; icon: string; tone: 'accent' | 'red'; title: string; body: string; action: ReactNode }) {
  return (
    <section
      aria-label={label}
      className="flex items-center gap-4 flex-wrap"
      style={{
        padding: '16px 18px',
        borderRadius: 'var(--radius)',
        border: `1px solid color-mix(in srgb, var(--${tone}) 45%, transparent)`,
        background: `color-mix(in srgb, var(--${tone}) 10%, transparent)`,
      }}
    >
      <MIcon name={icon} size={32} />
      <div className="flex flex-col gap-1" style={{ flex: '1 1 320px', minWidth: 0 }}>
        <h2 className="m-0 font-medium" style={{ color: 'var(--text)', fontSize: 15, overflowWrap: 'anywhere' }}>{title}</h2>
        <span className="text-[13px]" style={{ color: 'var(--text-dim)', lineHeight: 1.45, overflowWrap: 'anywhere' }}>{body}</span>
      </div>
      {action}
    </section>
  );
}

function BannerButton({ icon, label, primary, disabled, onClick }: { icon: string; label: string; primary?: boolean; disabled?: boolean; onClick: () => void }) {
  return (
    <button className={primary ? 'btn btn-primary' : 'btn btn-danger'} disabled={disabled} onClick={onClick} style={{ height: 40, padding: '0 18px' }}>
      <MIcon name={icon} size={16} />
      {label}
    </button>
  );
}

type ReportStatusLook = { tone: 'positive' | 'neutral' | 'progress' | 'warning' | 'danger'; icon: string };

const REPORT_STATUS: Record<NodeHealth['state'], ReportStatusLook> = {
  online: { tone: 'positive', icon: 'check_circle' },
  stopped: { tone: 'neutral', icon: 'pause_circle' },
  closed: { tone: 'neutral', icon: 'inventory_2' },
  checking: { tone: 'progress', icon: 'search' },
  starting: { tone: 'progress', icon: 'schedule' },
  removing: { tone: 'progress', icon: 'schedule' },
  'not-listed': { tone: 'warning', icon: 'visibility_off' },
  unknown: { tone: 'warning', icon: 'help' },
  'deploy-failed': { tone: 'danger', icon: 'error' },
  'node-down': { tone: 'danger', icon: 'error' },
  'server-down': { tone: 'danger', icon: 'cloud_off' },
};

function StatusBadge({ text, detail, chip, report }: {
  text: string;
  detail?: string;
  chip?: string;
  report?: ReportStatusLook;
}) {
  if (!report) return <span className={`chip ${chip}`} title={detail}>{text}</span>;
  return (
    <span className="report-status" data-tone={report.tone} title={detail}>
      <MIcon name={report.icon} size={14} />
      <span>{text}</span>
    </span>
  );
}

const reportRemovalDate = dateFormat({ day: 'numeric', month: 'short', year: 'numeric' });

const COMPACT_HEALTH_LABELS: Partial<Record<string, Msg>> = {
  "Can't check": msg('Unknown'),
  'Not listed': msg('Unlisted'),
  'Waiting for Docker': msg('Docker off'),
  'Users cannot connect': msg('Unreachable'),
  'Relay not connected': msg('Relay down'),
};

const COMPACT_REMOVAL_LABELS: Partial<Record<RemovalStage, Msg>> = {
  redeem: msg('Redeeming'),
  stop: msg('Stopping'),
  close: msg('Closing'),
  unbonding: msg('Unbonding'),
  'withdraw-bond': msg('Withdrawing bond'),
  sweep: msg('Returning funds'),
};

export function ReportNodeStatus({ node, status, removedAt }: {
  node?: DeployedNode;
  status?: NodeLiveStatus;
  removedAt?: number;
}) {
  if (!node) {
    return <StatusBadge text={t('Removed')} detail={removedAt ? t('Removed {when}', { when: reportRemovalDate.format(removedAt) }) : undefined}
      report={REPORT_STATUS.closed} />;
  }
  return <StatusChip health={nodeHealth(node, status)} removalStage={node.removalStage} unbondsAt={node.unbondsAt}
    pendingHostCleanup={node.pendingHostCleanup} report />;
}

export function StatusChip({
  health,
  removalStage,
  unbondsAt,
  pendingHostCleanup,
  report,
  compact = false,
}: {
  health: NodeHealth;
  removalStage?: RemovalStage;
  unbondsAt?: string;
  pendingHostCleanup?: DeployedNode['pendingHostCleanup'];
  report?: boolean;
  compact?: boolean;
}) {
  if (removalStage) {
    // Everything on chain is already settled here and the funds are back in the wallet;
    // only the remote box still holds our firewall rules and node directory, and that
    // needs SSH. Say so, or it reads as a hung removal.
    if (pendingHostCleanup) {
      return (
        <StatusBadge chip="chip-warn" report={report ? { tone: 'warning', icon: pendingHostCleanup.serverDown ? 'build' : 'link' } : undefined}
          detail={pendingHostCleanup.serverDown
            ? t('Server cleanup failed: {reason}. Your funds are already back in your wallet. If the server is gone, finish without it.', { reason: t('Server down') })
            : t('The node is closed and its funds are back in your wallet. Firewall rules and files remain on the server. Reconnect to remove them. Last attempt: {reason}', { reason: t(pendingHostCleanup.reason) })}
          text={pendingHostCleanup.serverDown ? t('Server down') : compact ? t('Reconnect SSH') : t('Reconnect to finish')} />
      );
    }
    // The unbonding stage is gated by the program (1 h), not by the app: say until when,
    // so a node waiting for its bond doesn't read as a hung removal.
    const due = removalStage === 'unbonding' && unbondsAt ? Date.parse(unbondsAt) : NaN;
    const left = due - Date.now();
    const stageLabel = compact && COMPACT_REMOVAL_LABELS[removalStage];
    const label =
      Number.isFinite(due)
        ? left > 0
          ? compact
            ? t('Unlocks in {minutes}m', { minutes: Math.max(1, Math.round(left / 60_000)) })
            : t('Bond unlocks in {Math}m', { Math: Math.max(1, Math.round(left / 60_000)) })
          : compact ? t('Bond unlocked') : t('Bond unlocked, finishing')
        : stageLabel ? t(stageLabel) : removalLabel(removalStage);
    return (
      <StatusBadge
        chip="chip-warn"
        report={report ? (removalStage === 'done' ? REPORT_STATUS.closed : REPORT_STATUS.removing) : undefined}
        detail={
          removalStage === 'unbonding'
            ? t('The node is closed. Its 1 tDVPN bond unlocks at {value} and returns to your wallet automatically.', { value: Number.isFinite(due) ? new Date(due).toLocaleTimeString(intlLocale()) : t('the end of the waiting period') })
            : removalStage === 'done' ? t('Node removed')
            : [removalStep(removalStage), t('Removing the node. This continues after an app restart.')].filter(Boolean).join(', ')
        }
        text={label} />
    );
  }
  const look = HEALTH_CHIP[health.tone];
  const reportLook = health.label === 'Listed' ? { tone: 'neutral', icon: 'fact_check' } as const : REPORT_STATUS[health.state];
  const label = (compact && COMPACT_HEALTH_LABELS[health.label]) || health.label;
  return <StatusBadge text={t(label)} detail={t(health.detail)} chip={look.chip} report={report ? reportLook : undefined} />;
}

/** Chip colours per health tone; the words come from nodeHealth, shared with every other screen. */
export const HEALTH_CHIP: Record<NodeHealthTone, { chip: string; dot: string }> = {
  good: { chip: 'chip-success', dot: 'var(--green)' },
  busy: { chip: 'chip-warn', dot: 'var(--yellow)' },
  bad: { chip: 'chip-danger', dot: 'var(--red)' },
  neutral: { chip: 'chip-muted uppercase tracking-[0.06em]', dot: 'var(--text-muted)' },
};
