// 12-22 lanes 50974014604 (C3 lane 17, Windows, local_docker=true): lane.sh runs under `set -eu` and its Windows
// block checked the WSL2 server over SSH with "$SNM_LIVE_SSH_KEY". A local-Docker lane never runs ssh-self-windows.sh
// (the two would share one dockerd), so that variable is unset: "SNM_LIVE_SSH_KEY: unbound variable", the lane died
// before the app started and spent nothing. A local-Docker lane checks the stand-in engine on 127.0.0.1:2375 instead,
// and no SSH variable is read bare in that mode.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('lanes.yml lane.sh with local_docker on Windows', () => {
  const yml = fs.readFileSync(path.resolve(__dirname, '../../.github/workflows/lanes.yml'), 'utf8');
  const at = yml.indexOf(`cat > "$RUNNER_TEMP/lane.sh" <<'EOF'`);
  const lane = yml.slice(at, yml.indexOf('\n          EOF', at));

  it('lane.sh runs under set -u', () => {
    expect(at).toBeGreaterThan(0);
    expect(lane).toContain('set -eu');
  });

  it('the Windows hold checks the local engine, not SSH, when local_docker is on', () => {
    const win = lane.slice(lane.indexOf('if [ "$LANE_OS" = windows ]; then'), lane.indexOf('CHAOS_PROXY=""'));
    const local = win.indexOf('inputs.local_docker }}" = true');
    expect(local, 'local_docker branch in the Windows hold').toBeGreaterThan(0);
    expect(win).toContain('127.0.0.1:2375/_ping');
    expect(win.indexOf('127.0.0.1:2375/_ping')).toBeLessThan(win.indexOf('-i "$SNM_LIVE_SSH_KEY"'));
    expect(win).toMatch(/else\s+for i in \$\(seq 1 30\); do ssh /);
  });

  it('the chaos driver gets the SSH options with a default, so set -u does not stop a local-Docker lane', () => {
    const chaos = lane.slice(lane.indexOf('node tests/e2e/campaign/chaos-lane.mjs'));
    const call = chaos.slice(0, chaos.indexOf('$LOCAL_DOCKER_ARG'));
    expect(call).toContain('--ssh-user "${SNM_LIVE_SSH_USER:-}"');
    expect(call).toContain('--ssh-key "${SNM_LIVE_SSH_KEY:-}"');
  });
});
