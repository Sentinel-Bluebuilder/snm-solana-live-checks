import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Nodes } from '../../src/renderer/src/screens/Nodes';
import { NodeDetails } from '../../src/renderer/src/screens/NodeDetails';
import { useApp, type Route } from '../../src/renderer/src/store/app';
import type { DeployedNode, NodeLiveStatus, WalletState } from '../../src/shared/types';
import { sampleNodeState } from '../../tools/report-simulation/node-state';

// Rows F1, F2, G1 and G2 of memory/TEST-MATRIX.md: the withdraw and price dialogs, and start / stop / restart.

const ME = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const OTHER = '4Nd1mBQtrMJVYVfKf2PJy9NZUZdTAsp7D4xWLs4gDB4T';
const calls: Record<string, ReturnType<typeof vi.fn>> = {};

/** Every window.api call answers; the ones a test names are recorded. */
function api(simulation = { active: false, setNodeState: vi.fn<typeof window.api.simulation.setNodeState>() }) {
  const group = (name: string) =>
    new Proxy({}, {
      get: (_t, method: string) => {
        if (/^on[A-Z]/.test(method)) return () => () => undefined;
        const key = `${name}.${method}`;
        if (key === 'network.node') return (calls[key] ??= vi.fn().mockResolvedValue({
          code: 'unknown', facts: { online: true, checkedAt: '', dns: [], route: [], ownRoute: [], missing: [] },
        }));
        if (name === 'earnings' && method === 'subscriptions') return (calls[key] ??= vi.fn().mockResolvedValue({ providers: [] }));
        if (name === 'usage' || name === 'earnings') return (calls[key] ??= vi.fn().mockRejectedValue(new Error('not read')));
        return (calls[key] ??= vi.fn().mockResolvedValue(method === 'history' || /list|savedLogins/i.test(method) ? [] : { ok: true, txHash: 'sigsigsigsigsigsig' }));
      },
    });
  return new Proxy({}, { get: (_t, name: string) => name === 'simulation' ? simulation : group(name) });
}

function Workspace() {
  const route = useApp((state) => state.route);
  if (route.name === 'nodes') return <Nodes />;
  return route.name === 'node-details' ? <NodeDetails {...route} /> : null;
}

function openSettings() {
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Node pages' })).getByRole('button', { name: 'Settings' }));
}

function mount(over: Partial<DeployedNode> = {}, status: Partial<NodeLiveStatus> = {}) {
  const node = {
    id: 'n1', name: 'alpha', moniker: 'alpha', target: 'remote', host: '203.0.113.9', status: 'online', createdAt: new Date().toISOString(), operatorAddress: OTHER, nodePda: OTHER,
    balanceDVPN: 0, balanceSOL: 0.05, registeredOnChain: true, serviceType: 'wireguard', port: 41000, gigabytePriceDVPN: 0.002, hourlyPriceDVPN: 0.001, ...over,
  } as unknown as DeployedNode;
  useApp.setState({
    route: { name: 'node-details', id: 'n1' } as never, nodes: [node], wallet: { address: ME, balanceDVPN: 1, balanceSOL: 1 } as WalletState,
    history: [],
    liveStatuses: { n1: { nodeId: 'n1', reachable: true, answers: true, sessions: 0, bytesIn: 0, bytesOut: 0, uptimeMs: 1, logTail: [], activeSubscriptions: [], linkedPlans: [], revenueDVPN: 0, ...status } as unknown as NodeLiveStatus },
    refreshStatus: vi.fn().mockResolvedValue({}), refreshNodes: vi.fn().mockResolvedValue(undefined), toasts: [], confirmPrompt: null,
  });
  render(<><div id="node-workspace-toolbar" /><Workspace /></>);
}
async function openWithdraw() {
  fireEvent.click(screen.getAllByRole('button', { name: /^(payments ?)?Withdraw/ })[0]);
  const title = await screen.findByText('Withdraw from node');
  const dialog = title.closest('.fixed') as HTMLElement;
  const [amount, to] = [within(dialog).getByRole('spinbutton') as HTMLInputElement, within(dialog).getByRole('textbox') as HTMLInputElement];
  const go = () => within(dialog).getAllByRole('button').at(-1) as HTMLButtonElement;
  return { dialog, amount, to, go };
}

beforeEach(() => {
  for (const k of Object.keys(calls)) delete calls[k];
  window.localStorage.clear();
  (globalThis as unknown as { window: { api: unknown } }).window.api = api();
});
afterEach(cleanup);

it.each([
  { name: 'earnings', nodeId: 'n1', tab: 'subscriptions', range: '30d', subscriptionTable: 'node' },
  { name: 'usage', nodeId: 'n1', tab: 'Users', view: { range: '7d', measure: 'time', split: 'payment', filter: { nodeId: ['n1'] } } },
] satisfies Route[])('returns from workspace sections to the originating $name report', report => {
  mount();
  act(() => {
    useApp.setState({ history: [report] });
    for (let visit = 0; visit < 35; visit++) {
      useApp.getState().navigate({ name: 'node-details', id: 'n1', section: visit % 2 ? 'Overview' : 'Settings' });
    }
  });
  expect(useApp.getState().history).toEqual([report]);
  fireEvent.click(within(screen.getByRole('navigation', { name: 'Node pages' })).getByRole('button', { name: 'Overview' }));
  openSettings();
  fireEvent.click(screen.getByRole('button', { name: 'Back', exact: true }));
  expect(useApp.getState().route).toEqual(report);
  expect(useApp.getState().history).toEqual([]);
});

it('returns to the report if the workspace node disappears while it is open', () => {
  mount();
  const report = { name: 'earnings', nodeId: 'n1', tab: 'fees', range: '30d' } satisfies Route;
  act(() => useApp.setState({ nodes: [], history: [report] }));
  expect(screen.getByText('Node not found')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Back', exact: true }));
  expect(useApp.getState().route).toEqual(report);
});
it('keeps the sample state selector out of the live node header', () => {
  mount();
  expect(screen.queryByRole('group', { name: 'Sample data' })).toBeNull();
});

it('switches sample states from the node header and returns to the default', async () => {
  const setNodeState = vi.fn<typeof window.api.simulation.setNodeState>();
  (globalThis as unknown as { window: { api: unknown } }).window.api = api({ active: true, setNodeState });
  mount();
  const { nodes: [base], liveStatuses } = useApp.getState();
  setNodeState.mockImplementation(async (_id, state) => sampleNodeState(base, liveStatuses.n1, state, Date.now()));

  const header = screen.getByRole('heading', { name: 'alpha' }).closest('header')!;
  const picker = within(within(header).getByRole('group', { name: 'Sample data' }));
  expect(picker.getByRole('button', { name: 'Sample data' }).getAttribute('aria-pressed')).toBe('true');
  for (const [group, label, state] of [
    ['Node status', 'Stopped', 'stopped'], ['Removing node', 'Closing the node', 'close'],
    ['Recovery', 'Retry now', 'retry'], ['Recovery', 'Sample data', 'default'],
  ] as const) {
    fireEvent.click(picker.getByRole('button', { name: group }));
    const button = picker.getByRole('button', { name: label });
    fireEvent.click(button);
    await waitFor(() => {
      expect(button.getAttribute('aria-pressed')).toBe('true');
      expect(useApp.getState().nodes[0].simulationState).toBe(state === 'default' ? undefined : state);
    });
  }
  expect(setNodeState.mock.calls).toEqual([['n1', 'stopped'], ['n1', 'close'], ['n1', 'retry'], ['n1', 'default']]);
});

it('keeps report history accessible from the empty Hardware report card', () => {
  mount();
  openSettings();
  const report = within(screen.getByRole('region', { name: 'Hardware report' }));
  expect(report.getByText('No hardware report yet.')).toBeTruthy();
  fireEvent.click(report.getByRole('button', { name: 'View report history' }));
  expect(useApp.getState().route).toMatchObject({ name: 'node-details', id: 'n1', section: 'Activity', kinds: ['specs-reported', 'specs-publish-failed'] });
});

it('shows hardware figures without an empty notice when there is no transaction link', () => {
  mount({ specs: { cpu: 'Intel Core i7', c: 8, cr: 4, r: 16384, rr: 8192 } });
  openSettings();
  const report = within(screen.getByRole('region', { name: 'Hardware report' }));
  expect(report.getByRole('table')).toBeTruthy();
  expect(report.queryByText('No hardware report yet.')).toBeNull();
});

it('switches all ten header layouts and remembers the choice when a node is reopened', () => {
  mount();
  openSettings();
  const settings = () => within(screen.getByRole('navigation', { name: 'Node settings' }));
  expect(settings().queryByRole('button', { name: 'Pricing' })).toBeNull();
  fireEvent.click(settings().getByRole('button', { name: 'Protocols' }));
  const picker = screen.getByRole('group', { name: /Header layout/ });
  expect((within(picker).getByRole('radio', { checked: true }) as HTMLInputElement).value).toBe('centered');
  const header = screen.getByRole('heading', { name: 'alpha' }).closest('header')!;
  expect(picker.closest('#node-workspace-toolbar')).toBeTruthy();
  expect(within(header).queryByRole('button', { name: 'Back to nodes' })).toBeNull();
  expect(within(header).queryByRole('group', { name: /Appearance/ })).toBeNull();
  expect(header.querySelectorAll('.workspace-health')).toHaveLength(1);
  expect(header.querySelector('.workspace-meta')?.nextElementSibling?.className).toBe('workspace-health');
  expect(within(header).getByRole('button', { name: 'View report history' })).toBeTruthy();
  expect(within(header).getByRole('button', { name: 'Recovery phrase' })).toBeTruthy();
  expect(within(header).getByRole('group', { name: 'Node actions' })).toBeTruthy();
  const layouts = within(picker).getAllByRole('radio') as HTMLInputElement[];
  expect(layouts).toHaveLength(10);
  for (const radio of layouts) {
    const value = radio.value;
    fireEvent.click(radio);
    expect(header.dataset.layout).toBe(value);
    expect(settings().getByRole('button', { name: 'Protocols' }).getAttribute('aria-current')).toBe('page');
  }
  cleanup();
  mount();
  expect((within(screen.getByRole('group', { name: /Header layout/ })).getByRole('radio', { checked: true }) as HTMLInputElement).value).toBe('classic');
});

describe('Overview metric layout', () => {
  it.each([
    ['online', { chainStatus: 'listed' }],
    ['offline', { answers: false, reachable: false }],
    ['closed', { chainStatus: 'not-found', revenueDVPN: undefined }],
    ['restarting', { configChange: 'A restart' }],
    ['unread', { sessionsUnread: true, revenueDVPN: undefined }],
  ] as const)('shows one label and value per metric when %s', (_state, status) => {
    mount({}, status);
    const readings = Array.from(document.querySelectorAll('.node-reading'));
    expect(readings.map(reading => reading.querySelector('.stat-label')?.textContent))
      .toEqual(['Ready to withdraw', 'Listing', 'Active sessions', 'Uptime']);
    expect(readings.map(reading => reading.children.length)).toEqual([2, 2, 2, 2]);
    expect(readings.every(reading => reading.querySelector('.stat-value')?.textContent)).toBe(true);
    const withdraw = within(readings[0] as HTMLElement).getByRole('button', { name: 'Withdraw' });
    expect(readings[0].querySelector('.stat-value')?.nextElementSibling).toBe(withdraw);
  });

  it('keeps node notices below the withdrawal summary and after the header on other tabs', () => {
    mount({ changePending: true, lastError: { what: 'Read node', message: 'Timed out', at: Date.now() } }, { openLeases: 1 });
    const header = screen.getByRole('heading', { name: 'alpha' }).closest('header')!;
    const summary = screen.getByText('Ready to withdraw').closest('.node-readings')!;
    const notices = within(summary).getByRole('note').parentElement!;

    expect(header.nextElementSibling).toBe(summary);
    expect(summary.lastElementChild).toBe(notices);
    expect(within(notices).getByRole('alert').textContent).toContain('Timed out');
    expect(within(notices).getByRole('status').textContent).toContain('The last change to this node was interrupted');
    expect(within(notices).getByRole('note').textContent).toContain('provider leases pay this node');

    openSettings();
    expect(header.nextElementSibling).toBe(screen.getByRole('note').parentElement);
  });
});

describe('F1: the withdraw dialog', () => {
  // Key balance + revenue on chain. Added as decimals, some of these end in ...9999.
  it.each([[0.7, 0.1], [0.1, 0.2], [0.294, 0], [0, 0.588], [1.1, 2.2], [0.000001, 0], [0.57, 0.12], [8.1, 0.3]])('the suggested amount can be sent: %d + %d', async (key, revenue) => {
    mount({ balanceDVPN: key }, { revenueDVPN: revenue });
    const d = await openWithdraw();
    const all = Number((key + revenue).toFixed(6));
    expect(Number(d.amount.value)).toBe(all);
    expect(d.go().disabled).toBe(false);
    fireEvent.click(within(d.dialog).getByRole('button', { name: 'Max' }));
    expect(d.go().disabled).toBe(false);
    fireEvent.click(d.go());
    await waitFor(() => expect(calls['nodes.withdraw'].mock.calls).toEqual([[{ nodeId: 'n1', to: ME, amountDVPN: all }]]));
  });

  it.each([['0', ME], ['-1', ME], ['', ME], ['0.500001', ME], ['0.1', ''], ['0.1', `0${ME.slice(1)}`]])('refuses amount "%s" to "%s"', async (amount, to) => {
    mount({ balanceDVPN: 0.5 });
    const d = await openWithdraw();
    fireEvent.change(d.amount, { target: { value: amount } });
    fireEvent.change(d.to, { target: { value: to } });
    expect(d.go().disabled).toBe(true);
  });

  it('a part, to another address, then closes', async () => {
    mount({ balanceDVPN: 0.5 });
    const d = await openWithdraw();
    fireEvent.change(d.amount, { target: { value: '0.2' } });
    fireEvent.change(d.to, { target: { value: ` ${OTHER} ` } });
    fireEvent.click(d.go());
    await waitFor(() => expect(calls['nodes.withdraw'].mock.calls).toEqual([[{ nodeId: 'n1', to: OTHER, amountDVPN: 0.2 }]]));
    await waitFor(() => expect(screen.queryByText('Withdraw from node')).toBeNull());
  });

  it.each([
    ['an answer of "failed"', () => Promise.resolve({ ok: false, error: 'No SOL on the node key.' })],
    ['a call that breaks', () => Promise.reject(new Error('No SOL on the node key.'))],
  ])('%s is shown, and the dialog stays with the amount', async (_how, answer) => {
    mount({ balanceDVPN: 0.5 });
    void (window as unknown as { api: { nodes: { withdraw: unknown } } }).api.nodes.withdraw;
    calls['nodes.withdraw'].mockImplementation(answer);
    const d = await openWithdraw();
    fireEvent.click(d.go());
    await waitFor(() => expect(useApp.getState().toasts.map((x) => [x.tone, x.body])).toEqual([['error', 'No SOL on the node key.']]));
    expect(screen.getByText('Withdraw from node')).toBeTruthy();
    expect(d.go().disabled).toBe(false);
  });

  it('displays the six-decimal balance and the amount that will be submitted', async () => {
    mount({ balanceDVPN: 3.36 }, { revenueDVPN: 0.002859 });
    expect(screen.getByText('3.36')).toBeTruthy();
    const d = await openWithdraw();
    expect(d.go().textContent).toContain('3.36 tDVPN');
    expect(Number(d.amount.value)).toBe(3.362859);
    expect(within(d.dialog).getByText('Network fee').nextElementSibling?.textContent).toBe('< 0.01 SOL');
  });

  it('Cancel sends nothing', async () => {
    mount({ balanceDVPN: 0.5 });
    const d = await openWithdraw();
    fireEvent.click(within(d.dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Withdraw from node')).toBeNull();
    expect(calls['nodes.withdraw']).toBeUndefined();
  });
});

describe('G1: start, stop, restart and remove', () => {
  const actions = [
    ['online', 'Stop', 'nodes.stop'], ['online', 'Restart', 'nodes.restart'], ['offline', 'Start', 'nodes.start'], ['online', 'Remove', 'nodes.remove'],
  ] as const;
  const press = async (status: string, name: string, clicks = 2) => {
    mount({ status } as Partial<DeployedNode>, { answers: status === 'online' });
    const toolbar = within(screen.getByRole('group', { name: 'Node actions' }));
    const b = toolbar.getByRole('button', { name: name === 'Remove' ? 'Remove node' : name });
    for (let i = 0; i < clicks; i++) fireEvent.click(b);
  };
  const answer = async (yes: boolean) => {
    await Promise.resolve();
    if (useApp.getState().confirmPrompt) useApp.getState().resolveConfirm(yes);
  };

  it.each(actions)('%s: %s is done once for two quick clicks', async (status, name, call) => {
    await press(status, name);
    await answer(true);
    await waitFor(() => expect(calls[call]).toHaveBeenCalled());
    expect(calls[call]).toHaveBeenCalledTimes(1);
  });

  it.each(actions.filter(([, name]) => name !== 'Start'))('%s: %s does nothing when declined', async (status, name, call) => {
    await press(status, name);
    expect(useApp.getState().confirmPrompt).not.toBeNull();
    await answer(false);
    await new Promise((r) => setTimeout(r, 0));
    expect(calls[call]).toBeUndefined();
  });

  it.each(actions)('%s: %s that fails says why', async (status, name, call) => {
    calls[call] = vi.fn().mockRejectedValue(new Error('The server did not answer.'));
    // A failure nobody handles would end the test run; here it must become a message instead.
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      await press(status, name, 1);
      await answer(true);
      await waitFor(() => expect(calls[call]).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 20));
      expect(useApp.getState().toasts.map((x) => [x.tone, x.body])).toEqual([['error', 'The server did not answer.']]);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});

const tone = () => useApp.getState().toasts.map((x) => `${x.tone} ${x.title} ${x.body ?? ''}`);
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
/** Runs `fn` and fails when an error was lost in the background. */
async function nothingLost(fn: () => Promise<void>) {
  const lost = vi.fn();
  process.on('unhandledRejection', lost);
  try {
    await fn();
    await tick();
    expect(lost).not.toHaveBeenCalled();
  } finally {
    process.off('unhandledRejection', lost);
  }
}

describe('F2: the price dialog', () => {
  async function openPrices(currency: 'tDVPN' | 'USD' = 'tDVPN') {
    mount();
    openSettings();
    const pricing = screen.getByRole('region', { name: 'Pricing' });
    expect(pricing.previousElementSibling?.classList.contains('workspace-listing')).toBe(true);
    fireEvent.click(within(pricing).getByRole('button', { name: currency }));
    fireEvent.click(within(pricing).getByRole('button', { name: /Edit pricing/ }));
    const dialog = (await screen.findByText('Update node pricing')).closest('.fixed') as HTMLElement;
    return { boxes: within(dialog).getAllByRole('spinbutton') as HTMLInputElement[], go: within(dialog).getByRole('button', { name: /Update prices/ }) as HTMLButtonElement };
  }
  it('starts from the prices in use and sends all three', async () => {
    const d = await openPrices();
    expect(d.boxes.map((b) => Number(b.value))).toEqual([0.002, 0.001, 0.001]);
    d.boxes.forEach((b, i) => fireEvent.change(b, { target: { value: ['0.5', '0.25', '0.000001'][i] } }));
    fireEvent.click(d.go);
    await waitFor(() => expect(calls['nodes.updatePricing'].mock.calls).toEqual([[{ nodeId: 'n1', gigabytePriceDVPN: 0.5, hourlyPriceDVPN: 0.25, leaseHourlyPriceDVPN: 0.000001 }]]));
  });
  it('uses the fixed USD quote for the rate display and sends exact token prices when edited', async () => {
    const d = await openPrices('USD');
    const pricing = within(screen.getByRole('region', { name: 'Pricing' }));
    expect(pricing.getByText('1 tDVPN = $0.001 (fixed)')).toBeTruthy();
    expect(pricing.getByText('Data transfer').nextElementSibling?.textContent).toBe('0.000002USD / GB');
    expect(d.boxes.map(b => b.value)).toEqual(['0.000002', '0.000001', '0.000001']);
    fireEvent.change(d.boxes[0]!, { target: { value: '0.0000000001' } });
    expect(d.go.disabled).toBe(true);
    d.boxes.forEach((b, i) => fireEvent.change(b, { target: { value: ['0.000000001', '999999.999999999', '0.00025'][i] } }));
    fireEvent.click(d.go);
    await waitFor(() => expect(calls['nodes.updatePricing'].mock.calls).toEqual([[{
      nodeId: 'n1', gigabytePriceDVPN: 0.000001, hourlyPriceDVPN: 999999999.999999, leaseHourlyPriceDVPN: 0.25,
    }]]));
  });
  it.each([0, 1, 2].flatMap((box) => ['', '0', '-1', '0.0000001'].map((v) => [box, v] as const)))('box %i refuses "%s"', async (box, value) => {
    const d = await openPrices();
    fireEvent.change(d.boxes[box]!, { target: { value } });
    expect(d.go.disabled).toBe(true);
  });
  it('an update that breaks off is told', () => nothingLost(async () => {
    const d = await openPrices();
    calls['nodes.updatePricing'] = vi.fn().mockRejectedValue(new Error('boom'));
    fireEvent.click(d.go);
    await tick();
    expect(tone().some((x) => /^error .*boom/.test(x))).toBe(true);
  }));
});

describe('G2: container logs', () => {
  const exportAs = async (format: string, lines: string[]) => {
    mount({}, { logTail: lines });
    openSettings();
    fireEvent.click(screen.getByRole('button', { name: /Export/ }));
    const formats = within(screen.getByRole('group', { name: 'Export container logs' }));
    fireEvent.click(formats.getByRole('button', { name: new RegExp(`\\(\\.${format}\\)`) }));
    await tick();
  };
  it.each(['txt', 'log', 'json'])('%s: saved, cancelled, refused', async (format) => {
    for (const [answer, says] of [[{ ok: true, path: 'C:/l' }, /^success .*C:\/l/], [{ ok: false, cancelled: true }, null], [{ ok: false, error: 'disk full' }, /^error .*disk full/]] as const) {
      calls['nodes.exportLogs'] = vi.fn().mockResolvedValue(answer);
      await exportAs(format, ['one', 'two']);
      expect(calls['nodes.exportLogs'].mock.calls).toEqual([[{ nodeId: 'n1', format, lines: ['one', 'two'] }]]);
      if (says) expect(tone().at(-1)).toMatch(says);
      else expect(tone()).toEqual([]);
      cleanup();
    }
  });
  it('no lines: the button is off', () => {
    mount({}, { logTail: [] });
    openSettings();
    const toggle = screen.getByRole('button', { name: /Container logs/, expanded: true });
    expect(screen.getByText('No log output yet.')).toBeTruthy();
    fireEvent.click(toggle);
    expect(screen.queryByRole('region', { name: 'Container logs' })).toBeNull();
    fireEvent.click(toggle);
    expect((screen.getByRole('button', { name: /Export/ }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('pages through the newest entries first and still exports the full rolling tail', async () => {
    const lines = Array.from({ length: 28 }, (_, index) => `[INFO] Log entry ${String(index + 1).padStart(2, '0')}`);
    calls['nodes.exportLogs'] = vi.fn().mockResolvedValue({ ok: true, path: 'C:/logs.txt' });
    mount({}, { logTail: lines });
    openSettings();
    const output = screen.getByRole('region', { name: 'Container logs' });
    const card = within(output.closest('.workspace-logs')! as HTMLElement);
    const visibleEntries = () => within(output).getAllByText(/^Log entry \d+$/).map(entry => entry.textContent);
    expect(visibleEntries()).toEqual(lines.slice(-10).reverse().map(line => line.slice(7)));
    expect(card.getByText('Showing 1 to 10 of 28')).toBeTruthy();

    fireEvent.click(card.getByRole('button', { name: 'Next page' }));
    expect(visibleEntries()).toEqual(lines.slice(8, 18).reverse().map(line => line.slice(7)));
    expect(card.getByText('Showing 11 to 20 of 28')).toBeTruthy();
    fireEvent.click(card.getByRole('button', { name: /Export/ }));
    fireEvent.click(card.getByRole('button', { name: 'Plain text (.txt)' }));
    await tick();
    expect(calls['nodes.exportLogs']).toHaveBeenCalledWith({ nodeId: 'n1', format: 'txt', lines });

    fireEvent.click(card.getByRole('button', { name: 'Next page' }));
    expect(card.getByText('Page 3 of 3')).toBeTruthy();
    act(() => useApp.setState(({ liveStatuses }) => ({
      liveStatuses: { ...liveStatuses, n1: { ...liveStatuses.n1, logTail: lines.slice(-12) } },
    })));
    expect(card.getByText('Page 2 of 2')).toBeTruthy();
    expect(visibleEntries()).toHaveLength(2);

    fireEvent.click(within(card.getByRole('group', { name: 'Rows per page' })).getByRole('button', { name: '25' }));
    expect(visibleEntries()).toHaveLength(12);
    expect(window.localStorage.getItem('nodeDetails.logs.pageSize')).toBe('25');
  });
});

describe('G4: recovery phrase of a node', () => {
  const WORDS = 'electric monitor gentle copper nerve ordinary solution echo twenty brick cement bench';
  const open = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Recovery phrase' }));
  };
  const press = async (name: RegExp) => { fireEvent.click(screen.getByRole('button', { name })); await tick(); };
  it('lies on the document, not in the scrolled page, takes the focus, and Escape closes it (W39)', () => {
    mount();
    open();
    const layer = screen.getByRole('dialog');
    expect(layer.parentElement).toBe(document.body);
    expect(layer.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('reveal, copy, done, and hidden again when opened next', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, writable: true, configurable: true });
    mount();
    calls['nodes.revealMnemonic'] = vi.fn().mockResolvedValue({ ok: true, mnemonic: WORDS });
    open();
    expect(calls['nodes.revealMnemonic']).not.toHaveBeenCalled();
    await press(/Reveal$/);
    expect(screen.getByText('electric')).toBeTruthy();
    await press(/Copy$/);
    expect(writeText).toHaveBeenCalledWith(WORDS);
    await press(/^Done$/);
    open();
    expect(screen.queryByText('electric')).toBeNull();
  });
  it('closed while it is being read: not shown on the next opening', async () => {
    let give = (_x: unknown) => undefined as void;
    mount();
    calls['nodes.revealMnemonic'] = vi.fn().mockReturnValue(new Promise((r) => { give = r; }));
    open();
    await press(/Reveal$/);
    await press(/^Cancel$/);
    open();
    await act(async () => give({ ok: true, mnemonic: WORDS }));
    expect(screen.queryByText('electric')).toBeNull();
  });
  it('a node without a phrase says why', async () => {
    mount();
    calls['nodes.revealMnemonic'] = vi.fn().mockResolvedValue({ ok: false, error: 'made from a key file' });
    open();
    await press(/Reveal$/);
    expect(tone().at(-1)).toMatch(/^error .*made from a key file/);
  });
  it('a read that breaks off is told', () => nothingLost(async () => {
    mount();
    calls['nodes.revealMnemonic'] = vi.fn().mockRejectedValue(new Error('boom'));
    open();
    await press(/Reveal$/);
    expect(tone().some((x) => /^error .*boom/.test(x))).toBe(true);
  }));
});

describe('G5: copy buttons and links', () => {
  it('every copy gives the full value', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, writable: true, configurable: true });
    mount({ tlsSha256: 'ab'.repeat(32) } as never, { chainAddress: ME } as never);
    openSettings();
    for (const b of screen.getAllByTitle(/^Copy/)) fireEvent.click(b);
    await tick();
    expect([...new Set(writeText.mock.calls.map((c) => c[0]))].sort()).toEqual([OTHER, ME, 'ab'.repeat(32), 'https://203.0.113.9:41000'].sort());
  });
  it('every Explorer link is for devnet', () => {
    mount({ openTx: 'sig1234567890123' } as never);
    openSettings();
    const links = screen.getAllByRole('link').map((a) => a.getAttribute('href') ?? '').filter((h) => h.includes('explorer'));
    expect(links.length).toBeGreaterThan(1);
    for (const h of links) expect(h).toMatch(/^https:\/\/explorer\.solana\.com\/(tx|address)\/[^?]+\?cluster=devnet$/);
  });
});


describe('Node report coverage', () => {
  it('opens full reports inside the node and shares the period without changing fleet preferences', async () => {
    mount();
    const nodeTabs = within(screen.getByRole('navigation', { name: 'Node pages' }));
    fireEvent.click(nodeTabs.getByRole('button', { name: 'Earnings' }));
    fireEvent.click(within(screen.getByRole('group', { name: 'Time range' })).getByText('90 days'));
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Earnings' })).getByText('Direct payments'));
    fireEvent.click(nodeTabs.getByRole('button', { name: 'Usage' }));
    const usageRange = within(screen.getByRole('group', { name: 'Time range' }));
    expect(usageRange.getByRole('button', { name: '90 days', pressed: true })).toBeTruthy();
    await waitFor(() => expect(calls['usage.summary']).toHaveBeenCalledWith(expect.objectContaining({
      range: '90d', filter: { nodeId: ['n1'] },
    })));
    fireEvent.click(usageRange.getByRole('button', { name: '7 days' }));
    fireEvent.click(nodeTabs.getByRole('button', { name: 'Earnings' }));
    expect(within(screen.getByRole('navigation', { name: 'Earnings' })).getByText('Direct payments').getAttribute('aria-current')).toBe('page');
    expect(within(screen.getByRole('group', { name: 'Time range' })).getByText('7 days').getAttribute('aria-pressed')).toBe('true');
    expect(useApp.getState().route).toMatchObject({ name: 'node-details', id: 'n1', section: 'Earnings' });
    expect(localStorage.getItem('earnings.range')).toBeNull();
  });

  it('retains a provider plan that lists the node even when only another node has a paying lease', async () => {
    calls['earnings.summary'] = vi.fn().mockResolvedValue({ keys: [], bars: [], bucket: 'day', earned: 0 });
    calls['earnings.subscriptions'] = vi.fn().mockResolvedValue({
      providers: [{ address: OTHER, plans: [{ address: ME, nodeIds: ['n1'] }], leases: [{ nodeId: 'other', state: 'paying', next30Days: 90 }] }],
    });
    mount();
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Node pages' })).getByRole('button', { name: 'Earnings' }));
    await screen.findByText('In these plans');
    expect(screen.getByTitle(ME)).toBeTruthy();
    expect(screen.getByText('Expected in 30 days').nextElementSibling?.textContent).toMatch(/^0(?:\.0+)? tDVPN$/);
  });

  it('can retry an unread earnings period from the node', async () => {
    calls['earnings.summary'] = vi.fn().mockRejectedValueOnce(Error('unavailable'))
      .mockResolvedValue({ keys: [], bars: [], bucket: 'day', earned: 0 });
    mount();
    const notice = (await screen.findByText('The earnings could not be read')).closest('[role=status]') as HTMLElement;
    expect(within(notice).getByText('unavailable')).toBeTruthy();
    fireEvent.click(within(notice).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText('The earnings could not be read')).toBeNull());
    expect(calls['earnings.summary']).toHaveBeenCalledTimes(2);
  });
});


describe('Integrated node data and recovery', () => {
  function tab(name: string) {
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Node pages' })).getByRole('button', { name }));
  }
  const timestamp = '2026-12-14T00:00:00Z';
  const event = (id: string, kind: string, relatedNodeId = 'n1') => ({ id, kind, relatedNodeId, title: id, subtitle: '', timestamp });

  it('opens the selected inventory node and keeps its ID through every section', async () => {
    calls['nodes.discovered'] = vi.fn().mockResolvedValue([]);
    calls['nodes.recoveryServers'] = vi.fn().mockResolvedValue([]);
    mount();
    const first = useApp.getState().nodes[0];
    const second = { ...first, id: 'n2', name: 'beta', moniker: 'beta', balanceDVPN: 9.654321 };
    act(() => useApp.setState({ nodes: [first, second], route: { name: 'nodes' } }));
    fireEvent.click(await screen.findByTitle('beta'));
    for (const name of ['Overview', 'Earnings', 'Usage', 'Network', 'Activity', 'Wallet', 'Settings']) {
      tab(name);
      expect(useApp.getState().route).toMatchObject({ name: 'node-details', id: 'n2' });
      expect(screen.getByRole('heading', { name: 'beta' })).toBeTruthy();
      if (name === 'Overview') expect(screen.getByText('9.65+')).toBeTruthy();
    }
    await tick();
  });

  it('opens failed and successful hardware attempts without requiring a previous transaction', async () => {
    calls['events.list'] = vi.fn().mockResolvedValue([
      event('Publication failed', 'specs-publish-failed'), event('Published earlier', 'specs-reported'),
      event('Unrelated restart', 'node-restarted'), event('Other node report', 'specs-reported', 'other'),
    ]);
    mount();
    openSettings();
    fireEvent.click(screen.getByRole('button', { name: /View report history/ }));
    await screen.findByText('Publication failed');
    expect(screen.getByText('Published earlier')).toBeTruthy();
    expect(screen.queryByText('Unrelated restart')).toBeNull();
    expect(screen.queryByText('Other node report')).toBeNull();
  });

  it('preserves node wallet precision and displays the recorded transfer magnitude', async () => {
    calls['events.list'] = vi.fn().mockResolvedValue([
      { ...event('Node payout', 'withdraw-sent'), amountDVPN: 1.234567 },
      { ...event('Different node payout', 'withdraw-sent', 'other'), amountDVPN: 15 },
    ]);
    mount({ balanceDVPN: 2 }, { revenueDVPN: 0.012345 });
    tab('Wallet');
    await screen.findByText('Node payout');
    expect(screen.getByText('1.23')).toBeTruthy();
    expect(screen.getByText('0.01')).toBeTruthy();
    expect(screen.getByText('2.01')).toBeTruthy();
    expect(screen.queryByText('Different node payout')).toBeNull();
  });

  it('keeps live and provider readings available when earnings history fails', async () => {
    calls['earnings.subscriptions'] = vi.fn().mockResolvedValue({
      providers: [{ address: OTHER, leases: [], plans: [{ address: ME, nodeIds: ['n1'] }] }],
    });
    mount({}, { payers: ['one', 'one', 'two'], uncollectedDVPN: 1.234567, uncollectedLeaseDVPN: 1 });
    tab('Earnings');
    await screen.findByText('The earnings could not be read');
    expect(await screen.findByTitle(ME)).toBeTruthy();
    expect(screen.getByText('Users with an open payment channel').nextElementSibling?.textContent).toBe('2');
    expect(screen.getByText('Earned').nextElementSibling?.textContent).toBe('—');
    expect(screen.getByText('1.23 tDVPN')).toBeTruthy();
    expect(screen.getByText('P2P 0.23 tDVPN, Subscriptions 1.00 tDVPN')).toBeTruthy();
  });

  it('distinguishes unknown SOL from zero, and keeps the full node ID and bond', () => {
    const chainNodeId = 'abcdef12'.repeat(8);
    mount({ chainNodeId, balanceSOL: undefined }, { bondDVPN: 0 });
    openSettings();
    expect(screen.getByText(chainNodeId)).toBeTruthy();
    expect(screen.getByText('Node key SOL').nextElementSibling?.textContent).toBe('—');
    expect(screen.getByText('Bond').nextElementSibling?.textContent).toMatch(/^0(?:\.0+)? tDVPN$/);
  });

  it('can close a session beyond the old table limit and pages leases independently', async () => {
    const activeSubscriptions = Array.from({ length: 61 }, (_, index) => ({
      id: 'session-' + index, subscriber: 'subscriber', subscriberShort: 'sub', bytesIn: 0, bytesOut: 0, durationSeconds: 1,
    }));
    const linkedPlans = Array.from({ length: 54 }, (_, index) => ({
      id: 'lease-' + index, denom: 'tDVPN', price: 0, durationDays: 1,
    }));
    mount({}, { activeSubscriptions, sessions: 61, linkedPlans, uncollectedDVPN: 0 });
    tab('Usage');
    const next = () => fireEvent.click(screen.getByRole('button', { name: 'Next page' }));
    for (let page = 1; page < 7; page++) next();
    const last = within(screen.getByRole('table', { name: 'Open sessions' })).getAllByRole('row')[1];
    fireEvent.click(within(last).getByTitle('Close this session'));
    await waitFor(() => expect(calls['nodes.closeSession']).toHaveBeenCalledWith('n1', 'session-60'));
    fireEvent.click(screen.getByRole('button', { name: /^Leases/ }));
    expect(screen.getByTitle('lease-0')).toBeTruthy();
    for (let page = 1; page < 6; page++) next();
    expect(screen.getByTitle('lease-53')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Open sessions 61' }));
    expect(within(screen.getByRole('table', { name: 'Open sessions' })).getAllByRole('row')).toHaveLength(2);
  });

  it('distinguishes an unchecked TLS pin from a match and displays an inspection failure', async () => {
    calls['nodes.inspect'] = vi.fn()
      .mockResolvedValueOnce({ reachable: true, discoverable: true })
      .mockResolvedValueOnce({ reachable: true, discoverable: true, tlsPinMatches: true })
      .mockResolvedValueOnce({ reachable: false, discoverable: true, error: 'Node endpoint timed out' });
    mount();
    openSettings();
    const inspect = screen.getByRole('button', { name: /Inspect$/ });
    fireEvent.click(inspect);
    await screen.findByText('Not checked');
    expect(screen.queryByText('verified')).toBeNull();
    fireEvent.click(inspect);
    await screen.findByText('verified');
    fireEvent.click(inspect);
    await screen.findByText('Node endpoint timed out');
  });

  it('displays the confirmed test result and preserves a measured zero', async () => {
    calls['nodes.test'] = vi.fn().mockResolvedValue({
      ok: true, nodeId: 'n1', serviceType: 'wireguard', durationMs: 1250, channel: 'channel-result',
      sessionId: 'session-result', downloadedBytes: 1000000, clientBytes: 0, steps: ['Sample transfer finished'],
    });
    mount();
    openSettings();
    fireEvent.click(screen.getByRole('button', { name: /Test node$/ }));
    expect(calls['nodes.test']).not.toHaveBeenCalled();
    await waitFor(() => expect(useApp.getState().confirmPrompt).toBeTruthy());
    act(() => useApp.getState().resolveConfirm(true));
    await screen.findByText('channel-result');
    expect(screen.getByText('session-result')).toBeTruthy();
    expect(screen.getByText('Metered').nextElementSibling?.textContent).toBe('0 B');
    expect(screen.getByText('Sample transfer finished')).toBeTruthy();
    expect(calls['nodes.test']).toHaveBeenCalledWith('n1');
  });

  it('keeps an earlier specs transaction visible while a later publication is pending', () => {
    mount({ specsTxHash: 'earlier-specs-transaction', specsPublishPending: true });
    openSettings();
    expect(screen.getByText('Awaiting broadcast')).toBeTruthy();
    expect(screen.getByRole('link', { name: /View/ }).getAttribute('href')).toContain('earlier-specs-transaction');
  });

  it('retries unread session history from the open-sessions chart', async () => {
    calls['nodes.history'] = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue([]);
    mount();
    tab('Usage');
    fireEvent.click(screen.getByRole('button', { name: /^Open sessions over time$/ }));
    const failure = await screen.findByText('Samples unavailable. Check connection.');
    fireEvent.click(within(failure.closest('[role=status]') as HTMLElement).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText('Samples unavailable. Check connection.')).toBeNull());
    expect(calls['nodes.history']).toHaveBeenCalledTimes(2);
  });
});
