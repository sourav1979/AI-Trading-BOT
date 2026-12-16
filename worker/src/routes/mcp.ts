// MCP Servers panel: add / test / enable / remove servers; tool discovery with the read-only policy.
import { Hono } from 'hono';
import type { AppContext, Env } from '../env';
import { decryptJson, encryptJson, randomId } from '../lib/crypto';
import { nowIso, write } from '../lib/db';
import { classifyTool, McpClient, type Transport } from '../lib/mcp';
import { accessToken, finishSignIn, signOut, startSignIn } from '../lib/mcp-oauth';
import { TestRun } from '../lib/tests';

const TRANSPORTS: Transport[] = ['http', 'sse', 'json_http'];
const AUTH_TYPES = ['none', 'bearer', 'api_key_header', 'custom_headers', 'oauth'] as const;

type Row = { id: string; name: string; transport: Transport; url: string; auth_type: (typeof AUTH_TYPES)[number]; auth_enc: string | null; timeout_ms: number; enabled: number };

async function authHeaders(env: Env, row: Row): Promise<Record<string, string>> {
  if (row.auth_type === 'oauth') return { Authorization: `Bearer ${await accessToken(env, row.id)}` };
  if (row.auth_type === 'none' || !row.auth_enc) return {};
  const a = await decryptJson<{ token?: string; header?: string; headers?: Record<string, string> }>(env, row.auth_enc);
  if (row.auth_type === 'bearer') return { Authorization: `Bearer ${a.token}` };
  if (row.auth_type === 'api_key_header') return { [a.header || 'X-API-Key']: a.token ?? '' };
  return a.headers ?? {};
}

export async function mcpClientFor(env: Env, row: Row) {
  return new McpClient(row.url, row.transport, await authHeaders(env, row), row.timeout_ms);
}

function validUrl(u: string) {
  try { return ['https:', 'http:'].includes(new URL(u).protocol); } catch { return false; }
}

const mcp = new Hono<AppContext>();

mcp.get('/', async c => {
  const servers = await c.env.DB.prepare('SELECT id, name, transport, url, auth_type, oauth_status, oauth_expires_at, timeout_ms, enabled, last_test_at, last_test_status, last_test_detail, created_at FROM mcp_servers ORDER BY created_at').all();
  const tools = await c.env.DB.prepare('SELECT server_id, tool_name, description, classification, user_allowed FROM mcp_tools ORDER BY tool_name').all<{ server_id: string }>();
  return c.json({ servers: servers.results.map(s => ({ ...s, tools: tools.results.filter(t => t.server_id === s.id) })) });
});

mcp.post('/', async c => {
  const b = await c.req.json<{ name: string; transport: Transport; url: string; auth_type?: Row['auth_type']; auth?: Record<string, unknown>; timeout_ms?: number }>();
  if (!b.name?.trim()) return c.json({ error: 'name is required' }, 400);
  if (!TRANSPORTS.includes(b.transport)) return c.json({ error: 'transport must be http, sse or json_http' }, 400);
  if (!validUrl(b.url)) return c.json({ error: 'url must be an http(s) URL' }, 400);
  const authType = b.auth_type ?? 'none';
  if (!AUTH_TYPES.includes(authType)) return c.json({ error: 'invalid auth_type' }, 400);
  const id = randomId('mcp');
  await write(c.env, { table: 'mcp_servers', op: 'INSERT', source: 'api.mcp.create' }, c.env.DB.prepare(
    'INSERT INTO mcp_servers (id, name, transport, url, auth_type, auth_enc, timeout_ms) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(id, b.name.trim(), b.transport, b.url.trim(), authType, authType !== 'none' && authType !== 'oauth' && b.auth ? await encryptJson(c.env, b.auth) : null, Math.min(Math.max(b.timeout_ms ?? 15000, 2000), 60000)));
  if (authType === 'oauth') await c.env.DB.prepare("UPDATE mcp_servers SET oauth_status = 'SIGN_IN_REQUIRED' WHERE id = ?").bind(id).run();
  return c.json({ id }, 201);
});

mcp.put('/:id', async c => {
  const id = c.req.param('id');
  const b = await c.req.json<Record<string, any>>();
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (b.name?.trim()) { sets.push('name = ?'); vals.push(b.name.trim()); }
  if (b.url !== undefined) { if (!validUrl(b.url)) return c.json({ error: 'invalid url' }, 400); sets.push('url = ?', 'last_test_status = NULL'); vals.push(b.url.trim()); }
  if (b.transport !== undefined) { if (!TRANSPORTS.includes(b.transport)) return c.json({ error: 'invalid transport' }, 400); sets.push('transport = ?'); vals.push(b.transport); }
  if (b.enabled !== undefined) { sets.push('enabled = ?'); vals.push(b.enabled ? 1 : 0); }
  if (b.timeout_ms !== undefined) { sets.push('timeout_ms = ?'); vals.push(Math.min(Math.max(Number(b.timeout_ms), 2000), 60000)); }
  if (b.auth_type !== undefined) {
    if (!AUTH_TYPES.includes(b.auth_type)) return c.json({ error: 'invalid auth_type' }, 400);
    sets.push('auth_type = ?', 'auth_enc = ?'); vals.push(b.auth_type, b.auth_type !== 'none' && b.auth_type !== 'oauth' && b.auth ? await encryptJson(c.env, b.auth) : null);
    if (b.auth_type === 'oauth') sets.push("oauth_status = COALESCE(oauth_status, 'SIGN_IN_REQUIRED')");
  }
  if (!sets.length) return c.json({ error: 'nothing to update' }, 400);
  sets.push('updated_at = ?'); vals.push(nowIso());
  const [r] = await write(c.env, { table: 'mcp_servers', op: 'UPDATE', source: 'api.mcp.update' }, c.env.DB.prepare(`UPDATE mcp_servers SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, id));
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
});

mcp.delete('/:id', async c => {
  const id = c.req.param('id');
  const [, r] = await write(c.env, { table: 'mcp_servers', op: 'DELETE', source: 'api.mcp.delete' }, [
    c.env.DB.prepare('DELETE FROM mcp_tools WHERE server_id = ?').bind(id),
    c.env.DB.prepare('DELETE FROM mcp_servers WHERE id = ?').bind(id),
  ]);
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
});

// Manual allow is possible only for BLOCKED_UNKNOWN tools; order-capable tools can never be allowed.
mcp.put('/:id/tools/:tool', async c => {
  const { allowed } = await c.req.json<{ allowed: boolean }>();
  const t = await c.env.DB.prepare('SELECT classification FROM mcp_tools WHERE server_id = ? AND tool_name = ?').bind(c.req.param('id'), c.req.param('tool')).first<{ classification: string }>();
  if (!t) return c.json({ error: 'not found' }, 404);
  if (t.classification === 'BLOCKED_ORDER') return c.json({ error: 'Order-capable tools are always blocked.' }, 403);
  await write(c.env, { table: 'mcp_tools', op: 'UPDATE', source: 'api.mcp.tool_allow' },
    c.env.DB.prepare('UPDATE mcp_tools SET user_allowed = ? WHERE server_id = ? AND tool_name = ?').bind(allowed ? 1 : 0, c.req.param('id'), c.req.param('tool')));
  return c.json({ ok: true });
});

export async function testMcpServer(env: Env, id: string) {
  const row = await env.DB.prepare('SELECT * FROM mcp_servers WHERE id = ?').bind(id).first<Row>();
  if (!row) return null;
  const run = new TestRun(env);
  const client = await run.step('Authorization', () => mcpClientFor(env, row), () => (row.auth_type === 'oauth' ? 'signed in (OAuth token valid)' : row.auth_type === 'none' ? 'no auth' : row.auth_type));
  if (!client) return (await run.finish('mcp', id, 'mcp_servers'));
  try {
    const init = await run.step('Connect + initialize', () => client.initialize(), v => `${v.serverInfo?.name ?? 'server'} ${v.serverInfo?.version ?? ''} (protocol ${v.protocolVersion ?? '?'})`);
    if (!init && /HTTP 404/.test(run.steps.at(-1)?.detail ?? '')) {
      run.steps.push({ step: 'No MCP server at this URL', status: 'FAIL', detail: 'The host answered 404 Not Found, so there is no MCP endpoint at this address. The server may have moved or shut down — check the URL with its publisher and use Edit to change it.', ms: 0 });
    }
    if (!init && row.auth_type === 'none' && /HTTP 401/.test(run.steps.at(-1)?.detail ?? '')) {
      // The server wants OAuth: switch it over so the card shows a "Sign in" button.
      await write(env, { table: 'mcp_servers', op: 'UPDATE', source: 'api.mcp.oauth_autodetect' },
        env.DB.prepare("UPDATE mcp_servers SET auth_type = 'oauth', oauth_status = 'SIGN_IN_REQUIRED', updated_at = ? WHERE id = ?").bind(nowIso(), id));
      run.steps.push({ step: 'OAuth required', status: 'FAIL', detail: 'This server requires sign-in. Auth was switched to OAuth — press "Sign in" on this server, then Test again.', ms: 0 });
    }
    if (init && client.effectiveTransport !== row.transport) {
      // The server answered on the other HTTP transport — remember it so later calls use it directly.
      await write(env, { table: 'mcp_servers', op: 'UPDATE', source: 'api.mcp.transport_autodetect' },
        env.DB.prepare('UPDATE mcp_servers SET transport = ?, updated_at = ? WHERE id = ?').bind(client.effectiveTransport, nowIso(), id));
      const label = (t: Transport) => (t === 'http' ? 'Streamable HTTP' : t === 'sse' ? 'HTTP + SSE' : 'JSON over HTTP');
      run.steps.push({ step: 'Transport auto-detected', status: 'PASS', detail: `server uses ${label(client.effectiveTransport)}, not ${label(row.transport)} — setting updated`, ms: 0 });
    }
    if (init) {
      const tools = await run.step('List tools', () => client.listTools(), v => `${v.length} tools`);
      if (tools) {
        const prev = await env.DB.prepare('SELECT tool_name, user_allowed FROM mcp_tools WHERE server_id = ?').bind(id).all<{ tool_name: string; user_allowed: number }>();
        const keepAllowed = new Set(prev.results.filter(p => p.user_allowed).map(p => p.tool_name));
        const classified = tools.map(t => ({ ...t, cls: classifyTool(t) }));
        await write(env, { table: 'mcp_tools', op: 'BATCH', source: 'api.mcp.discover' }, [
          env.DB.prepare('DELETE FROM mcp_tools WHERE server_id = ?').bind(id),
          ...classified.map(t => env.DB.prepare('INSERT INTO mcp_tools (server_id, tool_name, description, classification, user_allowed) VALUES (?, ?, ?, ?, ?)')
            .bind(id, t.name, (t.description ?? '').slice(0, 1000), t.cls, t.cls === 'BLOCKED_UNKNOWN' && keepAllowed.has(t.name) ? 1 : 0)),
        ]);
        const n = (k: string) => classified.filter(t => t.cls === k).length;
        run.steps.push({ step: 'Read-only policy', status: 'PASS', detail: `${n('ALLOWED')} allowed · ${n('BLOCKED_ORDER')} order tools blocked · ${n('BLOCKED_UNKNOWN')} unknown blocked`, ms: 0 });
        // A harmless read-only call proves tools actually execute (only zero-argument allowed tools are tried).
        const probe = classified.find(t => t.cls === 'ALLOWED' && /^(ping|health|status|list)/i.test(t.name));
        if (probe) await run.step(`Read-only call: ${probe.name}`, () => client.callTool(probe.name, {}), () => 'returned');
        else run.skip('Read-only call', 'no zero-argument read-only tool to probe');
      }
    }
  } finally {
    client.close();
  }
  return (await run.finish('mcp', id, 'mcp_servers'));
}

mcp.post('/:id/test', async c => {
  const result = await testMcpServer(c.env, c.req.param('id'));
  return result ? c.json(result) : c.json({ error: 'not found' }, 404);
});

// --- OAuth sign-in (e.g. TradingView) ---
// The browser may be on the live site or on the local dev dashboard (which proxies /api to live).
const RETURN_ORIGINS = [/^https:\/\/ai-trading-bot\.[a-z0-9-]+\.workers\.dev$/, /^http:\/\/localhost:5180$/];

mcp.post('/:id/oauth/start', async c => {
  const id = c.req.param('id');
  const row = await c.env.DB.prepare('SELECT * FROM mcp_servers WHERE id = ?').bind(id).first<Row>();
  if (!row) return c.json({ error: 'not found' }, 404);
  if (row.auth_type !== 'oauth') return c.json({ error: 'This server is not set to OAuth sign-in' }, 400);
  const { returnOrigin } = await c.req.json<{ returnOrigin?: string }>().catch(() => ({ returnOrigin: undefined }));
  const origin = new URL(c.req.url).origin;
  const back = returnOrigin && RETURN_ORIGINS.some(r => r.test(returnOrigin)) ? returnOrigin : origin;
  try {
    const url = await startSignIn(c.env, id, row.url, `${origin}/api/mcp-oauth/callback`, `${back}/settings?mcp_login=`);
    return c.json({ url });
  } catch (e) {
    return c.json({ error: `Could not start sign-in: ${(e as Error).message}` }, 502);
  }
});

mcp.post('/:id/oauth/signout', async c => {
  await signOut(c.env, c.req.param('id'));
  return c.json({ ok: true });
});

// Public callback (no session needed): the single-use, 10-minute random state ties it to a sign-in that a
// logged-in admin started.
export const mcpOAuthCallback = new Hono<AppContext>();
mcpOAuthCallback.get('/callback', async c => {
  const state = c.req.query('state') ?? '';
  const code = c.req.query('code');
  const err = c.req.query('error');
  const pending = await c.env.DB.prepare('SELECT return_to FROM mcp_oauth_pending WHERE state = ?').bind(state).first<{ return_to: string }>();
  const fallback = `${new URL(c.req.url).origin}/settings?mcp_login=`;
  if (!pending) return c.redirect(`${fallback}failed`);
  if (err || !code) {
    await c.env.DB.prepare('DELETE FROM mcp_oauth_pending WHERE state = ?').bind(state).run();
    return c.redirect(`${pending.return_to}failed`);
  }
  try {
    await finishSignIn(c.env, state, code);
    return c.redirect(`${pending.return_to}ok`);
  } catch {
    return c.redirect(`${pending.return_to}failed`);
  }
});

export default mcp;
