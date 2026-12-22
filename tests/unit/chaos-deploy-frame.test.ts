// A11 engineDeploy on Mac (lane 18, run 50977479856): restarting colima blocks the driver for 2.5-3.5 min. The deploy
// ended meanwhile (Docker gone at "Checking Docker") and the app drops a finished job's last frame after 60 s, so every
// later deploy.status answered null and the round failed with 'deploy still at "undefined" after 20 min'. A null answer
// after frames were seen means the job ended and its frame expired: the round goes on to judge the chain and the money.
import { describe, expect, it } from 'vitest';
// @ts-expect-error plain .mjs script, no types
import { nextDeployFrame, DEPLOY_ENDED } from '../e2e/campaign/chaos-menu.mjs';

describe('engineDeploy deploy.status reads', () => {
  const running = { phase: 'docker-check', percent: 4, message: 'Checking Docker' };
  it('keeps the frame a read returned', () => {
    expect(nextDeployFrame(running, { phase: 'error', message: 'Docker is not running' })).toEqual({ phase: 'error', message: 'Docker is not running' });
  });
  it('a null answer after a running frame = the job ended and its frame expired', () => {
    const st = nextDeployFrame(running, null);
    expect(DEPLOY_ENDED).toContain(st.phase);
    expect(st.expired).toBe(true);
  });
  it('a null answer before any frame is not an end', () => {
    expect(nextDeployFrame(undefined, null)).toBeUndefined();
  });
  it('a failed read keeps the last frame', () => {
    expect(nextDeployFrame(running, undefined)).toBe(running);
  });
});
