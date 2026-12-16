// OAuth 2.1 sign-in for MCP servers (MCP authorization spec): protected-resource discovery (RFC 9728),
// authorization-server metadata (RFC 8414), dynamic client registration (RFC 7591), PKCE S256, resource
// indicators (RFC 8707) and refresh tokens. Tokens are stored AES-GCM encrypted in mcp_servers.oauth_enc.
import type { Env } from '../env';
import { decryptJson, decryptString, encryptJson, encryptString, randomToken } from './crypto';
import { nowIso, write } from './db';

export interface OAuthState {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  scopes?: string[];
  resource: string;
  client_id?: string;
  client_secret?: string;
  redirect_uri?: string;
  access_token?: string;
  refresh_token?: string;
  expires_at?: string;
}

// Workers send no User-Agent by default and some providers (e.g. www.tradingview.com) reject such requests with 403.
export const USER_AGENT = 'ai-trading-bot/1.0 (+MCP client)';

async function getJson(url: string): Promise<any> {
  const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`HTTP ${r.status} from ${url}`);
  return r.json();
}

// RFC 9728/8414 well-known URLs insert the well-known segment between host and path.
const wellKnown = (base: string, name: string) => {
  const u = new URL(base);
  const path = u.pathname.replace(/\/+$/, '');
  return `${u.origin}/.well-known/${name}${path && path !== '/' ? path : ''}`;
};

export async function discover(mcpUrl: string): Promise<OAuthState> {
  // 1) Protected-resource metadata: from the 401 WWW-Authenticate header, else the path-based well-known URL.
  let metaUrl = wellKnown(mcpUrl, 'oauth-protected-resource');
  const probe = await fetch(mcpUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', 'User-Agent': USER_AGENT },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ai-trading-bot', version: '1.0.0' } } }),
    signal: AbortSignal.timeout(15000),
  }).catch(() => null);
  const hdr = probe?.headers.get('WWW-Authenticate') ?? '';
  const m = hdr.match(/resource_metadata="([^"]+)"/);
  if (m) metaUrl = m[1];
  const prm = await getJson(metaUrl);
  const issuer: string | undefined = prm.authorization_servers?.[0];
  if (!issuer) throw new Error('server does not advertise an OAuth authorization server');

  // 2) Authorization-server metadata (fall back to OpenID discovery).
  let as: any;
  try {
    as = await getJson(wellKnown(issuer, 'oauth-authorization-server'));
  } catch (e1) {
    try { as = await getJson(wellKnown(issuer, 'openid-configuration')); } catch (e2) { throw new Error(`${(e1 as Error).message}; ${(e2 as Error).message}`); }
  }
  if (!as.authorization_endpoint || !as.token_endpoint) throw new Error('authorization server metadata is incomplete');
  if (as.code_challenge_methods_supported && !as.code_challenge_methods_supported.includes('S256')) throw new Error('authorization server does not support PKCE S256');

  return {
    issuer,
    authorization_endpoint: as.authorization_endpoint,
    token_endpoint: as.token_endpoint,
    registration_endpoint: as.registration_endpoint,
    scopes: prm.scopes_supported ?? as.scopes_supported,
    resource: prm.resource ?? mcpUrl,
  };
}

async function register(st: OAuthState, redirectUri: string): Promise<void> {
  if (st.client_id && st.redirect_uri === redirectUri) return;
  if (!st.registration_endpoint) throw new Error('server has no dynamic client registration — a client id must be configured manually');
  const r = await fetch(st.registration_endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': USER_AGENT },
    body: JSON.stringify({
      client_name: 'ai-trading-bot',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...(st.scopes?.length ? { scope: st.scopes.join(' ') } : {}),
    }),
    signal: AbortSignal.timeout(15000),
  });
  const j = await r.json<any>().catch(() => ({}));
  if (!r.ok || !j.client_id) throw new Error(`client registration failed: HTTP ${r.status} ${j.error_description ?? j.error ?? ''}`.trim());
  st.client_id = j.client_id;
  st.client_secret = j.client_secret;
  st.redirect_uri = redirectUri;
}

const b64url = (bytes: ArrayBuffer | Uint8Array) => {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (const b of u8) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};

export async function loadOAuth(env: Env, serverId: string): Promise<OAuthState | null> {
  const row = await env.DB.prepare('SELECT oauth_enc FROM mcp_servers WHERE id = ?').bind(serverId).first<{ oauth_enc: string | null }>();
  return row?.oauth_enc ? decryptJson<OAuthState>(env, row.oauth_enc) : null;
}

async function saveOAuth(env: Env, serverId: string, st: OAuthState, source: string) {
  const status = st.access_token ? 'SIGNED_IN' : 'SIGN_IN_REQUIRED';
  await write(env, { table: 'mcp_servers', op: 'UPDATE', source },
    env.DB.prepare('UPDATE mcp_servers SET oauth_enc = ?, oauth_status = ?, oauth_expires_at = ?, updated_at = ? WHERE id = ?')
      .bind(await encryptJson(env, st), status, st.expires_at ?? null, nowIso(), serverId));
}

// Starts a sign-in: discovery + registration, then returns the URL to send the browser to.
export async function startSignIn(env: Env, serverId: string, mcpUrl: string, redirectUri: string, returnTo: string): Promise<string> {
  const existing = await loadOAuth(env, serverId);
  const st: OAuthState = { ...(await discover(mcpUrl)), client_id: existing?.client_id, client_secret: existing?.client_secret, redirect_uri: existing?.redirect_uri };
  await register(st, redirectUri);
  await saveOAuth(env, serverId, { ...st, access_token: existing?.access_token, refresh_token: existing?.refresh_token, expires_at: existing?.expires_at }, 'mcp.oauth.start');

  const verifier = randomToken(48);
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = randomToken(32);
  await write(env, { table: 'mcp_oauth_pending', op: 'INSERT', source: 'mcp.oauth.start' }, [
    env.DB.prepare("DELETE FROM mcp_oauth_pending WHERE expires_at < ?").bind(nowIso()),
    env.DB.prepare('INSERT INTO mcp_oauth_pending (state, server_id, verifier_enc, redirect_uri, return_to, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(state, serverId, await encryptString(env, verifier), redirectUri, returnTo, new Date(Date.now() + 10 * 60_000).toISOString()),
  ]);

  const q = new URLSearchParams({
    response_type: 'code', client_id: st.client_id!, redirect_uri: redirectUri, state,
    code_challenge: challenge, code_challenge_method: 'S256', resource: st.resource,
    ...(st.scopes?.length ? { scope: st.scopes.join(' ') } : {}),
  });
  return `${st.authorization_endpoint}?${q}`;
}

async function tokenRequest(st: OAuthState, params: Record<string, string>) {
  const body = new URLSearchParams({ ...params, client_id: st.client_id!, resource: st.resource, ...(st.client_secret ? { client_secret: st.client_secret } : {}) });
  const r = await fetch(st.token_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'User-Agent': USER_AGENT }, body, signal: AbortSignal.timeout(15000) });
  const j = await r.json<any>().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new Error(`token request failed: HTTP ${r.status} ${j.error_description ?? j.error ?? ''}`.trim());
  st.access_token = j.access_token;
  if (j.refresh_token) st.refresh_token = j.refresh_token;
  st.expires_at = j.expires_in ? new Date(Date.now() + Number(j.expires_in) * 1000).toISOString() : undefined;
}

// Completes a sign-in from the OAuth callback. Returns where to send the browser afterwards.
export async function finishSignIn(env: Env, state: string, code: string): Promise<{ returnTo: string; serverId: string }> {
  const p = await env.DB.prepare('SELECT * FROM mcp_oauth_pending WHERE state = ?').bind(state)
    .first<{ server_id: string; verifier_enc: string; redirect_uri: string; return_to: string; expires_at: string }>();
  if (!p) throw new Error('unknown or already-used sign-in request');
  await env.DB.prepare('DELETE FROM mcp_oauth_pending WHERE state = ?').bind(state).run(); // single use
  if (Date.parse(p.expires_at) < Date.now()) throw new Error('sign-in request expired — start again');
  const st = await loadOAuth(env, p.server_id);
  if (!st?.client_id) throw new Error('server has no registered OAuth client');
  await tokenRequest(st, { grant_type: 'authorization_code', code, redirect_uri: p.redirect_uri, code_verifier: await decryptString(env, p.verifier_enc) });
  await saveOAuth(env, p.server_id, st, 'mcp.oauth.callback');
  return { returnTo: p.return_to, serverId: p.server_id };
}

// Returns a valid access token, refreshing it when it is about to expire.
export async function accessToken(env: Env, serverId: string): Promise<string> {
  const st = await loadOAuth(env, serverId);
  if (!st?.access_token) throw new Error('Sign-in required — press "Sign in" for this MCP server');
  const expiring = st.expires_at && Date.parse(st.expires_at) - Date.now() < 60_000;
  if (!expiring) return st.access_token;
  if (!st.refresh_token) {
    await env.DB.prepare("UPDATE mcp_servers SET oauth_status = 'EXPIRED' WHERE id = ?").bind(serverId).run();
    throw new Error('Sign-in expired — press "Sign in" again');
  }
  try {
    await tokenRequest(st, { grant_type: 'refresh_token', refresh_token: st.refresh_token });
  } catch (e) {
    await env.DB.prepare("UPDATE mcp_servers SET oauth_status = 'EXPIRED' WHERE id = ?").bind(serverId).run();
    throw new Error(`Sign-in expired and refresh failed (${(e as Error).message}) — press "Sign in" again`);
  }
  await saveOAuth(env, serverId, st, 'mcp.oauth.refresh');
  return st.access_token!;
}

export async function signOut(env: Env, serverId: string) {
  const st = await loadOAuth(env, serverId);
  if (!st) return;
  delete st.access_token; delete st.refresh_token; delete st.expires_at;
  await saveOAuth(env, serverId, st, 'mcp.oauth.signout');
}
