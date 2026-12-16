// Signed HTTPS client for VPS → Worker calls. Signature = hex(HMAC-SHA256(secret, `${ts}.${path}.${body}`)).
import { createHmac } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { hostname } from 'node:os';

export function loadConfig(envPath = new URL('../.env', import.meta.url)) {
  if (existsSync(envPath)) {
    for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].trim();
    }
  }
  const cfg = { workerUrl: process.env.WORKER_URL?.replace(/\/+$/, ''), secret: process.env.INGEST_HMAC_SECRET, host: process.env.ATB_HOST_LABEL || hostname() };
  if (!cfg.workerUrl || !cfg.secret) throw new Error('WORKER_URL and INGEST_HMAC_SECRET must be set in vps/.env');
  return cfg;
}

export async function signedPost(cfg, path, payload, timeoutMs = 20000, attempts = 3) {
  const body = JSON.stringify(payload ?? {});
  for (let attempt = 1; ; attempt++) {
    const ts = String(Date.now());
    const sig = createHmac('sha256', cfg.secret).update(`${ts}.${path}.${body}`).digest('hex');
    try {
      const r = await fetch(cfg.workerUrl + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-ATB-Timestamp': ts, 'X-ATB-Signature': sig, 'X-ATB-Host': cfg.host },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await r.text();
      if (!r.ok) {
        if (attempt < attempts && (r.status === 502 || r.status === 503 || r.status === 504 || r.status === 500)) {
          await new Promise(r => setTimeout(r, 1000 * attempt));
          continue;
        }
        throw new Error(`${path} → HTTP ${r.status}: ${text.slice(0, 200)}`);
      }
      return text ? JSON.parse(text) : null;
    } catch (e) {
      if (attempt < attempts && !e.message?.startsWith(`${path} → HTTP 4`)) {
        await new Promise(r => setTimeout(r, 1000 * attempt));
        continue;
      }
      throw e;
    }
  }
}
