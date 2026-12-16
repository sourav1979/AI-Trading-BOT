// Session + CSRF guard for /api/* routes that need a logged-in admin.
import type { MiddlewareHandler } from 'hono';
import { getCookie } from 'hono/cookie';
import type { AppContext } from '../env';
import { sha256Hex } from './crypto';
import { nowIso } from './db';
import { SESSION_COOKIE } from '../routes/auth';
import { authState } from '../auth/auth-state-do';

export async function validSession(env: AppContext['Bindings'], idHash: string, now = nowIso()): Promise<boolean> {
  try {
    if (env.AUTH) {
      const state = await authState(env).sessionStatus(idHash, now);
      if (state.status === 'ACTIVE') return true;
      if (state.status === 'REVOKED') return false;
    }
  } catch (e) {
    console.error('Durable Object session lookup failed', e);
  }
  // Read existing sessions issued before auth state moved out of D1.
  try {
    return !!(await env.DB.prepare('SELECT id_hash FROM sessions WHERE id_hash = ? AND expires_at > ?').bind(idHash, now).first());
  } catch (e) {
    console.warn('D1 legacy session lookup unavailable', (e as Error).message);
    return false;
  }
}

export const requireSession: MiddlewareHandler<AppContext> = async (c, next) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return c.json({ error: 'Not logged in' }, 401);
  const idHash = await sha256Hex(token);
  if (!(await validSession(c.env, idHash))) return c.json({ error: 'Session expired' }, 401);
  // CSRF: state-changing requests must carry the custom header the SPA always sends.
  if (c.req.method !== 'GET' && c.req.header('X-ATB-Request') !== '1') return c.json({ error: 'Missing request header' }, 403);
  c.set('sessionId', idHash);
  await next();
};
