import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { nodeHealth } from '../../src/shared/node-health';
import { ReportNodeStatus, StatusChip } from '../../src/renderer/src/screens/Nodes';
import { reportStatusExamples } from '../../src/renderer/src/lib/report-status-examples';

// Each case renders its own chip; without this they pile up in one DOM and
// getByText finds several.
afterEach(cleanup);

const HEALTH = nodeHealth({ status: 'loading', registeredOnChain: true, target: 'remote' }, undefined);

/**
 * A node parked mid-removal must never read as hung. Two states look identical to a
 * naive chip and mean completely different things:
 *   - 'unbonding'  — the program holds the bond for an hour; nothing is wrong.
 *   - pendingHostCleanup — chain and funds are DONE, only server-side cleanup is
 *     left, and it needs the user to reconnect over SSH.
 * Both were rendering as a bare "Removing · <stage>", which is what the owner
 * reported as "stuck".
 */

describe('StatusChip during removal', () => {
  it('says when the bond unlocks instead of a bare stage name', () => {
    const unbondsAt = new Date(Date.now() + 25 * 60_000).toISOString();
    render(<StatusChip health={HEALTH} removalStage="unbonding" unbondsAt={unbondsAt} />);
    expect(screen.getByText(/Bond unlocks in \d+m/)).toBeTruthy();
  });

  it('says the bond is unlocked and finishing once the time has passed', () => {
    const unbondsAt = new Date(Date.now() - 60_000).toISOString();
    render(<StatusChip health={HEALTH} removalStage="unbonding" unbondsAt={unbondsAt} />);
    expect(screen.getByText(/Bond unlocked/)).toBeTruthy();
  });

  it.each([undefined, 'bad timestamp'])('shows a waiting bond when the unlock time is unavailable (%s)', (unbondsAt) => {
    render(<StatusChip health={HEALTH} removalStage="unbonding" unbondsAt={unbondsAt} report />);
    const badge = screen.getByText('Bond unlocking').closest('.report-status');
    expect(badge?.getAttribute('data-tone')).toBe('progress');
    expect(badge?.getAttribute('title')).toContain('the end of the waiting period');
  });

  it('asks for a reconnect when only host cleanup is left, and says funds are already home', () => {
    render(
      <StatusChip
        health={HEALTH}
        removalStage="sweep"
        pendingHostCleanup={{ reason: 'no SSH credentials for this host' }}
      />,
    );
    const chip = screen.getByText('Reconnect to finish');
    expect(chip).toBeTruthy();
    // The tooltip must make clear nothing is at risk, or this still reads as a hang.
    const title = chip.closest('[title]')?.getAttribute('title') ?? '';
    expect(title).toMatch(/back in your wallet/);
    expect(title).toMatch(/Reconnect/);
    // It must also surface why it could not finish by itself.
    expect(title).toMatch(/no SSH credentials/);
  });

  it('asks for no reconnect when the server is gone', () => {
    render(<StatusChip health={HEALTH} removalStage="sweep" pendingHostCleanup={{ reason: 'Server down', at: 1, serverDown: true }} />);
    expect(screen.queryByText('Reconnect to finish')).toBeNull();
    const title = screen.getByText('Server down').closest('[title]')?.getAttribute('title') ?? '';
    expect(title).toMatch(/back in your wallet/);
    expect(title).not.toMatch(/Reconnect/);
  });

  it('prefers the cleanup message over the stage name for any stage', () => {
    // pendingHostCleanup is only ever set at 'sweep' today, but the chip must not
    // depend on that to avoid reading as hung if the stage machine changes.
    render(
      <StatusChip
        health={HEALTH}
        removalStage="withdraw-bond"
        pendingHostCleanup={{ reason: 'connection refused' }}
      />,
    );
    expect(screen.getByText('Reconnect to finish')).toBeTruthy();
  });
});

describe('report status badges', () => {
  it('shows each compact report status once in the Simulation preview', () => {
    const { container } = render(<>{reportStatusExamples().map((example, index) => (
      <StatusChip key={index} {...example} report compact />
    ))}</>);
    expect([...container.querySelectorAll('.report-status > span:last-child')].map(badge => badge.textContent)).toEqual([
      'Online', 'Stopped', 'Starting', 'Checking', 'Unknown', 'Listed', 'Unlisted', 'Node down', 'Server down',
      'Docker off', 'Unreachable', 'Relay down', 'Deploy failed', 'Closed', 'Redeeming', 'Stopping', 'Delisting',
      'Closing', 'Unbonding', 'Unlocks in 25m', 'Bond unlocked', 'Withdrawing bond', 'Returning funds',
      'Reconnect SSH', 'Removed',
    ]);
  });

  const running = { status: 'online' as const, registeredOnChain: true, target: 'remote' as const };
  it.each([
    [nodeHealth(running, { answers: true, chainStatus: 'listed' }), 'Online', 'positive'],
    [nodeHealth({ ...running, status: 'offline' }, { answers: false, chainStatus: 'listed' }), 'Stopped', 'neutral'],
    // Before the chain answers, a stopped node on chain may have been closed elsewhere: it reads as checking.
    [nodeHealth({ ...running, status: 'offline' }, undefined), 'Checking', 'progress'],
    [nodeHealth(running, undefined), 'Checking', 'progress'],
    [nodeHealth(running, { answers: true, chainStatus: 'delisted' }), 'Not listed', 'warning'],
    [nodeHealth(running, { answers: false, serverDown: true }), 'Server down', 'danger'],
  ])('renders a shared health label with its report tone', (health, label, tone) => {
    render(<StatusChip health={health} report />);
    const badge = screen.getByText(label).closest('.report-status');
    expect(badge?.getAttribute('data-tone')).toBe(tone);
    expect(badge?.getAttribute('title')).toBe(health.detail);
  });

  it('uses a warning for server cleanup after funds are returned', () => {
    render(<StatusChip health={HEALTH} removalStage="sweep" pendingHostCleanup={{ reason: 'Server down', serverDown: true }} report />);
    const badge = screen.getByText('Server down').closest('.report-status');
    expect(badge?.getAttribute('data-tone')).toBe('warning');
    expect(badge?.getAttribute('title')).toMatch(/back in your wallet/);
  });

  it('styles completed and historical removals as neutral', () => {
    render(<><StatusChip health={HEALTH} removalStage="done" report /><ReportNodeStatus removedAt={Date.UTC(2026, 11, 15)} /></>);
    const badges = screen.getAllByText('Removed').map(label => label.closest('.report-status'));
    expect(badges.map(badge => badge?.getAttribute('data-tone'))).toEqual(['neutral', 'neutral']);
    expect(badges[1]?.getAttribute('title')).toMatch(/^Removed /);
  });
});

// ─── A node that does not answer: "Starting" only right after a start, then "Not answering" ───
describe('StatusChip outside a removal', () => {
  it('shows the shared health words, never "Error"', () => {
    render(<StatusChip health={nodeHealth({ status: 'error', registeredOnChain: true, target: 'remote', host: '10.0.0.9' }, { answers: false, serverDown: true })} />);
    expect(screen.getByText('Server down')).toBeTruthy();
    expect(screen.queryByText('Error')).toBeNull();
  });
});
