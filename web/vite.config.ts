import { existsSync, readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The URL of your deployed Worker: ATB_LIVE_API, or else WORKER_URL from config/.env (gitignored, see config/env.example).
function liveApi(): string | undefined {
  if (process.env.ATB_LIVE_API) return process.env.ATB_LIVE_API;
  const file = new URL('../config/.env', import.meta.url);
  if (!existsSync(file)) return undefined;
  return readFileSync(file, 'utf8').match(/^WORKER_URL\s*=\s*["']?(https:\/\/[^"'\s]+)/m)?.[1];
}

// The local dashboard talks to your LIVE Worker when its URL is set, so localhost and the live site share one database
// and the VPS broker gateway (which only connects to the live Worker). Set ATB_API=local, or leave the URL unset,
// to use `wrangler dev` on 127.0.0.1:8787 instead.
const LIVE_API = liveApi();
const target = process.env.ATB_API === 'local' || !LIVE_API ? 'http://127.0.0.1:8787' : LIVE_API;

export default defineConfig({
  plugins: [react()],
  // Port 5180 (5173 is often used by other local projects).
  server: { port: 5180, strictPort: true, proxy: { '/api': { target, changeOrigin: true, secure: true, ws: true, rewriteWsOrigin: true } } },
  build: { outDir: 'dist', sourcemap: false },
});
