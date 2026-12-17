import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '.', getVersion: () => '0', isPackaged: false, on: () => undefined },
  safeStorage: { isEncryptionAvailable: () => false },
  BrowserWindow: { getAllWindows: () => [] },
}));

import { CLIENT_SCRIPT, CLIENT_SYSCTLS } from '../../src/main/services/node-test';

describe('paid-test client', () => {
  it('gives the tunnel no automatic IPv6 address, so AmneziaWG runs on Docker Desktop', () => {
    expect(CLIENT_SYSCTLS['net.ipv6.conf.default.addr_gen_mode']).toBe('1');
  });
  it('blames the kernel only after a client really failed on it', () => {
    const start = CLIENT_SCRIPT.indexOf('STEP session-start');
    expect(CLIENT_SCRIPT.indexOf('UNSUPPORTED')).toBeGreaterThan(start);
  });
});
