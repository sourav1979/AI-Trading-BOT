// HMAC request signing for VPS → Worker and laptop → Worker calls: X-ATB-Timestamp + X-ATB-Signature = hex(HMAC-SHA256(secret, `${ts}.${body}`)).
import type { MiddlewareHandler } from 'hono';
import type { AppContext } from '../env';
import { timingSafeEqual } from './crypto';

const enc = new TextEncoder();
const MAX_SKEW_MS = 5 * 60_000;

export async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(message)));
  return [...sig].map(b => b.toString(16).padStart(2, '0')).join('');
}

// One middleware per secret: a request signed with one secret is rejected by routes guarded by another.
function requireSignature(name: 'INGEST_HMAC_SECRET' | 'PREDICTOR_HMAC_SECRET'): MiddlewareHandler<AppContext> {
  return async (c, next) => {
    const secret = c.env[name];
    if (!secret) return c.json({ error: `${name} not configured` }, 503);
    const ts = c.req.header('X-ATB-Timestamp') ?? '';
    const sig = c.req.header('X-ATB-Signature') ?? '';
    if (!ts || Math.abs(Date.now() - Number(ts)) > MAX_SKEW_MS) return c.json({ error: 'stale or missing timestamp' }, 401);
    const body = c.req.method === 'GET' ? '' : await c.req.raw.clone().text();
    const expected = await hmacHex(secret, `${ts}.${c.req.path}.${body}`);
    if (!timingSafeEqual(enc.encode(expected), enc.encode(sig))) return c.json({ error: 'bad signature' }, 401);
    await next();
  };
}

// VPS daemons: gateway jobs and ingestion.
export const requireVpsSignature = requireSignature('INGEST_HMAC_SECRET');
// Laptop prediction engine: market-data reads and prediction writes only (routes/predictor.ts).
export const requirePredictorSignature = requireSignature('PREDICTOR_HMAC_SECRET');
