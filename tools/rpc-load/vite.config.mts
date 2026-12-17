import { defineConfig } from 'vite';
import path from 'node:path';

export default defineConfig({
  resolve: { alias: { electron: path.resolve(process.cwd(), 'tools/rpc-load/electron-stub.ts') } },
});
