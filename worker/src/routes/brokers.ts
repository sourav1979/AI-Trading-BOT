// Broker Connections panel. Credentials are AES-GCM encrypted; live calls go through the VPS gateway (static IP).
// Kite (Zerodha) stays inactive unless the user adds it — nothing here contacts a broker that has no saved connection.
import { Hono } from 'hono';
import type { AppContext, Env } from '../env';
import { decryptJson, encryptJson, randomId, sha256Hex } from '../lib/crypto';
import { nowIso, write } from '../lib/db';
import { TestRun } from '../lib/tests';
import { runGatewayJob } from './gateway';

type Broker = 'angelone' | 'kite' | 'upstox';

// Required credential fields per broker. Secrets never leave the Worker except to the VPS gateway job queue.
const FIELDS: Record<Broker, { key: string; secret: boolean }[]> = {
  angelone: [{ key: 'api_key', secret: true }, { key: 'client_code', secret: false }, { key: 'pin', secret: true }, { key: 'totp_secret', secret: true }],
  kite: [{ key: 'api_key', secret: false }, { key: 'api_secret', secret: true }],
  upstox: [{ key: 'api_key', secret: false }, { key: 'api_secret', secret: true }, { key: 'redirect_uri', secret: false }],
};

type Row = {
  id: string; broker: Broker; name: string; credentials_enc: string; credentials_hint: string | null; session_enc: string | null;
  session_expires_at: string | null; session_status: string; enabled: number;
};

const PUBLIC_COLS = 'id, broker, name, credentials_hint, session_expires_at, session_status, enabled, last_test_at, last_test_status, last_test_detail, created_at, updated_at';

const hintFor = (broker: Broker, creds: Record<string, string>) =>
  broker === 'angelone' ? `client …${(creds.client_code ?? '').slice(-4)}` : `api key …${(creds.api_key ?? '').slice(-4)}`;

// Next 06:00 IST (Kite) / 03:30 IST (Upstox) — when daily broker tokens lapse.
function nextIstTime(hour: number, minute: number): string {
  const now = new Date();
  const ist = new Date(now.getTime() + 5.5 * 3600_000);
  const target = new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), hour, minute) - 5.5 * 3600_000);
  if (target <= now) target.setUTCDate(target.getUTCDate() + 1);
  return target.toISOString();
}

const brokers = new Hono<AppContext>();

brokers.get('/', async c => {
  const rows = await c.env.DB.prepare(`SELECT ${PUBLIC_COLS} FROM broker_connections ORDER BY created_at`).all<Record<string, any>>();
  const s = await c.env.DB.prepare('SELECT active_broker_id FROM ai_system_settings WHERE id = 1').first<{ active_broker_id: string | null }>();
  const hb = await c.env.DB.prepare("SELECT last_seen_at FROM daemon_heartbeats WHERE daemon = 'broker-gateway'").first<{ last_seen_at: string }>();
  const now = Date.now();
  return c.json({
    brokers: rows.results.map(r => ({
      ...r,
      session_status: r.session_expires_at && Date.parse(r.session_expires_at) < now && r.session_status === 'CONNECTED' ? 'EXPIRED' : r.session_status,
      active: r.id === s?.active_broker_id,
    })),
    fields: FIELDS,
    gateway: { lastSeenAt: hb?.last_seen_at ?? null, online: !!hb && now - Date.parse(hb.last_seen_at) < 60_000 },
  });
});

brokers.post('/', async c => {
  const b = await c.req.json<{ broker: Broker; name: string; credentials: Record<string, string> }>();
  if (!FIELDS[b.broker]) return c.json({ error: 'broker must be angelone, kite or upstox' }, 400);
  const creds = Object.fromEntries(FIELDS[b.broker].map(f => [f.key, (b.credentials?.[f.key] ?? '').trim()]));
  const missing = FIELDS[b.broker].filter(f => !creds[f.key]).map(f => f.key);
  if (missing.length) return c.json({ error: `missing: ${missing.join(', ')}` }, 400);
  const id = randomId('brk');
  await write(c.env, { table: 'broker_connections', op: 'INSERT', source: 'api.brokers.create' }, c.env.DB.prepare(
    'INSERT INTO broker_connections (id, broker, name, credentials_enc, credentials_hint, session_status) VALUES (?, ?, ?, ?, ?, ?)',
  ).bind(id, b.broker, (b.name || b.broker).trim(), await encryptJson(c.env, creds), hintFor(b.broker, creds), b.broker === 'angelone' ? 'DISCONNECTED' : 'LOGIN_REQUIRED'));
  return c.json({ id }, 201);
});

brokers.put('/:id', async c => {
  const id = c.req.param('id');
  const row = await c.env.DB.prepare('SELECT * FROM broker_connections WHERE id = ?').bind(id).first<Row>();
  if (!row) return c.json({ error: 'not found' }, 404);
  const b = await c.req.json<{ name?: string; credentials?: Record<string, string>; enabled?: boolean }>();
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (b.name?.trim()) { sets.push('name = ?'); vals.push(b.name.trim()); }
  if (b.enabled !== undefined) { sets.push('enabled = ?'); vals.push(b.enabled ? 1 : 0); }
  if (b.credentials) {
    // Blank fields keep their stored value, so the UI never needs to read secrets back.
    const current = await decryptJson<Record<string, string>>(c.env, row.credentials_enc);
    const merged = { ...current };
    for (const f of FIELDS[row.broker]) if (b.credentials[f.key]?.trim()) merged[f.key] = b.credentials[f.key].trim();
    sets.push('credentials_enc = ?', 'credentials_hint = ?', 'session_enc = NULL', 'session_status = ?', 'last_test_status = NULL');
    vals.push(await encryptJson(c.env, merged), hintFor(row.broker, merged), row.broker === 'angelone' ? 'DISCONNECTED' : 'LOGIN_REQUIRED');
  }
  if (!sets.length) return c.json({ error: 'nothing to update' }, 400);
  sets.push('updated_at = ?'); vals.push(nowIso());
  await write(c.env, { table: 'broker_connections', op: 'UPDATE', source: 'api.brokers.update' }, c.env.DB.prepare(`UPDATE broker_connections SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, id));
  return c.json({ ok: true });
});

brokers.delete('/:id', async c => {
  const id = c.req.param('id');
  const [r] = await write(c.env, { table: 'broker_connections', op: 'DELETE', source: 'api.brokers.delete' }, [
    c.env.DB.prepare('DELETE FROM broker_connections WHERE id = ?').bind(id),
    c.env.DB.prepare('UPDATE ai_system_settings SET active_broker_id = NULL WHERE id = 1 AND active_broker_id = ?').bind(id),
  ]);
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
});

brokers.post('/:id/activate', async c => {
  const id = c.req.param('id');
  const row = await c.env.DB.prepare("SELECT 1 FROM broker_connections WHERE id = ? AND enabled = 1 AND last_test_status = 'PASS'").bind(id).first();
  if (!row) return c.json({ error: 'Only an enabled broker that passed its Test can be set active.' }, 409);
  await write(c.env, { table: 'ai_system_settings', op: 'UPDATE', source: 'api.brokers.activate' },
    c.env.DB.prepare('UPDATE ai_system_settings SET active_broker_id = ?, updated_at = ? WHERE id = 1').bind(id, nowIso()));
  return c.json({ ok: true });
});

export async function testBroker(env: Env, id: string) {
  const row = await env.DB.prepare('SELECT * FROM broker_connections WHERE id = ?').bind(id).first<Row>();
  if (!row) return null;
  const run = new TestRun(env);
  const creds = await run.step('Decrypt stored credentials', () => decryptJson<Record<string, string>>(env, row.credentials_enc), () => row.credentials_hint ?? 'ok');
  if (creds) {
    const session = row.session_enc ? await decryptJson<Record<string, string>>(env, row.session_enc) : null;
    if (row.broker !== 'angelone' && !session) {
      run.skip('Broker login', `Daily login required — use "Login with ${row.broker === 'kite' ? 'Kite' : 'Upstox'}" first`);
    } else {
      const res = await runGatewayJob(env, 'broker.test', { broker: row.broker, credentials: creds, session }, 25_000, undefined);
      if (res.steps?.length) run.steps.push(...res.steps);
      else run.steps.push({ step: 'VPS gateway', status: 'FAIL', detail: res.error ?? 'no result', ms: 0 });
      if (res.ok && row.broker === 'angelone') {
        await env.DB.prepare("UPDATE broker_connections SET session_status = 'CONNECTED', updated_at = ? WHERE id = ?").bind(nowIso(), id).run();
      }
    }
  }
  const result = await run.finish('broker', id, 'broker_connections');
  if (result.status === 'FAIL') await env.DB.prepare('UPDATE ai_system_settings SET active_broker_id = NULL WHERE id = 1 AND active_broker_id = ?').bind(id).run();
  return (result);
}

brokers.post('/:id/test', async c => {
  const result = await testBroker(c.env, c.req.param('id'));
  return result ? c.json(result) : c.json({ error: 'not found' }, 404);
});

// --- Daily OAuth logins (Kite / Upstox). The state value binds the callback to the connection row. ---

async function saveSession(env: Env, id: string, session: Record<string, string>, expiresAt: string) {
  await write(env, { table: 'broker_connections', op: 'UPDATE', source: 'api.brokers.oauth' },
    env.DB.prepare("UPDATE broker_connections SET session_enc = ?, session_expires_at = ?, session_status = 'CONNECTED', updated_at = ? WHERE id = ?")
      .bind(await encryptJson(env, session), expiresAt, nowIso(), id));
}

brokers.get('/:id/login-url', async c => {
  const row = await c.env.DB.prepare('SELECT * FROM broker_connections WHERE id = ?').bind(c.req.param('id')).first<Row>();
  if (!row) return c.json({ error: 'not found' }, 404);
  const creds = await decryptJson<Record<string, string>>(c.env, row.credentials_enc);
  if (row.broker === 'kite') {
    return c.json({ url: `https://kite.zerodha.com/connect/login?v=3&api_key=${encodeURIComponent(creds.api_key)}&redirect_params=${encodeURIComponent(`state=${row.id}`)}`, callback: new URL('/api/brokers/kite/callback', c.req.url).toString() });
  }
  if (row.broker === 'upstox') {
    const q = new URLSearchParams({ response_type: 'code', client_id: creds.api_key, redirect_uri: creds.redirect_uri, state: row.id });
    return c.json({ url: `https://api.upstox.com/v2/login/authorization/dialog?${q}`, callback: creds.redirect_uri });
  }
  return c.json({ error: 'Angel One logs in automatically with TOTP' }, 400);
});

brokers.get('/kite/callback', async c => {
  const id = c.req.query('state') ?? '';
  const requestToken = c.req.query('request_token') ?? '';
  const row = await c.env.DB.prepare("SELECT * FROM broker_connections WHERE id = ? AND broker = 'kite'").bind(id).first<Row>();
  if (!row || !requestToken) return c.redirect('/settings?broker_login=failed');
  const creds = await decryptJson<Record<string, string>>(c.env, row.credentials_enc);
  const r = await fetch('https://api.kite.trade/session/token', {
    method: 'POST',
    headers: { 'X-Kite-Version': '3', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ api_key: creds.api_key, request_token: requestToken, checksum: await sha256Hex(creds.api_key + requestToken + creds.api_secret) }),
  });
  const j = await r.json<any>().catch(() => ({}));
  if (!r.ok || !j?.data?.access_token) return c.redirect('/settings?broker_login=failed');
  await saveSession(c.env, id, { access_token: j.data.access_token }, nextIstTime(6, 0));
  return c.redirect('/settings?broker_login=ok');
});

brokers.get('/upstox/callback', async c => {
  const id = c.req.query('state') ?? '';
  const code = c.req.query('code') ?? '';
  const row = await c.env.DB.prepare("SELECT * FROM broker_connections WHERE id = ? AND broker = 'upstox'").bind(id).first<Row>();
  if (!row || !code) return c.redirect('/settings?broker_login=failed');
  const creds = await decryptJson<Record<string, string>>(c.env, row.credentials_enc);
  const r = await fetch('https://api.upstox.com/v2/login/authorization/token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ code, client_id: creds.api_key, client_secret: creds.api_secret, redirect_uri: creds.redirect_uri, grant_type: 'authorization_code' }),
  });
  const j = await r.json<any>().catch(() => ({}));
  if (!r.ok || !j?.access_token) return c.redirect('/settings?broker_login=failed');
  await saveSession(c.env, id, { access_token: j.access_token }, nextIstTime(3, 30));
  return c.redirect('/settings?broker_login=ok');
});

export default brokers;
