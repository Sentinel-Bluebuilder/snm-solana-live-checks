// ─── Electron stand-in for the RPC load tool ───
// The main-process services run in plain Node. Nothing here shows a window or encrypts anything.
import { EventEmitter } from 'node:events';

const userData = process.env.RPC_LOAD_HOME ?? '';
if (!userData) throw new Error('RPC_LOAD_HOME is not set');

export const app = Object.assign(new EventEmitter(), {
  getPath: () => userData,
  getAppPath: () => process.cwd(),
  getVersion: () => '0.0.0-rpc-load',
  getLocale: () => 'en',
  isPackaged: false,
  quit: () => undefined,
});
export const BrowserWindow = Object.assign(class {}, { getAllWindows: () => [] as unknown[], getFocusedWindow: () => null });
export const safeStorage = {
  isEncryptionAvailable: () => false,
  encryptString: (s: string) => Buffer.from(s),
  decryptString: (b: Buffer) => b.toString(),
};
export const ipcMain = { handle: () => undefined, on: () => undefined };
export const shell = { openExternal: async () => undefined };
export const dialog = {};
export const nativeImage = {};
export const powerMonitor = new EventEmitter();
export const net = { isOnline: () => true };
export default { app, BrowserWindow, safeStorage, ipcMain, shell, dialog, nativeImage, powerMonitor, net };
