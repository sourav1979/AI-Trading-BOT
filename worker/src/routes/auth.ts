// Login: username + password → 6-digit OTP via Telegram → 12 h session.
// 5 consecutive failures lock the account for 15 min. 10 single-use recovery codes bypass Telegram.
import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import type { AppContext, Env } from '../env';
import { hashPassword, randomDigits, randomToken, sha256Hex, verifyPassword } from '../lib/crypto';
import { nowIso, plusMinutes, readJson, write } from '../lib/db';
import { sendTelegram } from '../lib/telegram';
import { authState } from '../auth/auth-state-do';
import { validSession } from '../lib/session';

export const SESSION_COOKIE = 'atb_session';
const SESSION_HOURS = 12;
const OTP_MINUTES = 5;
const MAX_FAILURES = 5;
const LOCK_MINUTES = 15;
const RECOVERY_CODE_COUNT = 10;
const USERNAME = 'Admin';

type AuthRow = { username: string; password_hash: string | null; failed_attempts: number; locked_until: string | null; recovery_codes_issued_at: string | null };

const auth = new Hono<AppContext>();

const clientIp = (c: { req: { header: (n: string) => string | undefined } }) => c.req.header('CF-Connecting-IP') ?? 'unknown';

async function audit(env: Env, event: string, ip: string, detail?: string) {
  try { await env.DB.prepare('INSERT INTO login_audit (event, ip, detail) VALUES (?, ?, ?)').bind(event, ip, detail ?? null).run(); }
  catch (e) { console.warn('Login audit write unavailable', (e as Error).message); }
}

let cachedAuthRow: { row: AuthRow; at: number } | null = null;

export function invalidateAuthCache() {
  cachedAuthRow = null;
}

async function loadAuth(env: Env): Promise<AuthRow> {
  if (cachedAuthRow && Date.now() - cachedAuthRow.at < 60_000) {
    return cachedAuthRow.row;
  }
  try {
    const row = await env.DB.prepare('SELECT username, password_hash, failed_attempts, locked_until, recovery_codes_issued_at FROM admin_auth WHERE id = 1').first<AuthRow>();
    if (row) {
      cachedAuthRow = { row, at: Date.now() };
      return row;
    }
  } catch (e) {
    console.warn('D1 admin_auth lookup unavailable, falling back to env/Durable Object', (e as Error).message);
    if (env.ADMIN_PASSWORD_HASH) {
      const fallbackRow: AuthRow = {
        username: USERNAME,
        password_hash: env.ADMIN_PASSWORD_HASH,
        failed_attempts: 0,
        locked_until: null,
        recovery_codes_issued_at: 'fallback',
      };
      cachedAuthRow = { row: fallbackRow, at: Date.now() };
      return fallbackRow;
    }
  }
  throw new Error('admin_auth table is not initialized');
}

function lockedFor(row: AuthRow): number {
  if (!row.locked_until) return 0;
  return Math.max(0, Math.ceil((Date.parse(row.locked_until) - Date.now()) / 1000));
}

async function registerFailure(env: Env, row: AuthRow, ip: string, reason: string) {
  const now = nowIso();
  const state = await authState(env).recordFailure(row.failed_attempts, now);
  if (state.lockedUntil) {
    try {
      await write(env, { table: 'admin_auth', op: 'UPDATE', source: 'auth.lockout' },
        env.DB.prepare('UPDATE admin_auth SET failed_attempts = 0, locked_until = ?, updated_at = ? WHERE id = 1').bind(state.lockedUntil, now));
    } catch (e) { console.warn('D1 login lockout update unavailable', (e as Error).message); }
    await audit(env, 'LOCKED', ip, reason);
    await sendTelegram(env, `🔒 ai-trading-bot: ${MAX_FAILURES} failed login attempts. Login locked for ${LOCK_MINUTES} minutes. Last IP: ${ip}`).catch(() => { });
  } else {
    try { await env.DB.prepare('UPDATE admin_auth SET failed_attempts = ?, updated_at = ? WHERE id = 1').bind(state.failures, now).run(); }
    catch (e) { console.warn('D1 login failure counter unavailable', (e as Error).message); }
  }
}

async function lockoutSeconds(env: Env, row: AuthRow) {
  return Math.max(lockedFor(row), await authState(env).checkLockout(nowIso()));
}

async function checkPassword(env: Env, username: string, password: string): Promise<{ ok: true; row: AuthRow } | { ok: false; status: 401 | 423 | 500; error: string; row: AuthRow }> {
  const row = await loadAuth(env);
  const wait = await lockoutSeconds(env, row);
  if (wait > 0) return { ok: false, status: 423, error: `Too many failed attempts. Try again in ${Math.ceil(wait / 60)} min.`, row };
  const stored = row.password_hash ?? env.ADMIN_PASSWORD_HASH;
  if (!stored) return { ok: false, status: 500, error: 'Admin password is not bootstrapped (ADMIN_PASSWORD_HASH secret missing).', row };
  const valid = username === USERNAME && (await verifyPassword(password, stored));
  return valid ? { ok: true, row } : { ok: false, status: 401, error: 'Invalid username or password.', row };
}

function setSessionCookie(c: Parameters<typeof setCookie>[0], token: string) {
  // Lax (not Strict) so the cookie survives top-level redirects back from broker OAuth logins.
  setCookie(c, SESSION_COOKIE, token, { httpOnly: true, secure: true, sameSite: 'Lax', path: '/', maxAge: SESSION_HOURS * 3600 });
}

async function createSession(env: Env, c: Parameters<typeof setCookie>[0]) {
  const token = randomToken(32);
  const expires = new Date(Date.now() + SESSION_HOURS * 3600_000).toISOString();
  await authState(env).createSession(await sha256Hex(token), expires);
  try { await env.DB.prepare('UPDATE admin_auth SET failed_attempts = 0, locked_until = NULL WHERE id = 1').run(); }
  catch (e) { console.warn('D1 login counter reset unavailable', (e as Error).message); }
  setSessionCookie(c, token);
}

// Issues recovery codes once (first successful login) or on explicit regeneration.
async function issueRecoveryCodes(env: Env): Promise<string[]> {
  const codes = Array.from({ length: RECOVERY_CODE_COUNT }, () => `${randomDigits(4)}-${randomDigits(4)}-${randomDigits(4)}`);
  const stmts = [env.DB.prepare('DELETE FROM recovery_codes')];
  for (const code of codes) stmts.push(env.DB.prepare('INSERT INTO recovery_codes (code_hash) VALUES (?)').bind(await sha256Hex(code)));
  stmts.push(env.DB.prepare('UPDATE admin_auth SET recovery_codes_issued_at = ? WHERE id = 1').bind(nowIso()));
  await write(env, { table: 'recovery_codes', op: 'BATCH', source: 'auth.recovery_codes' }, stmts);
  return codes;
}

auth.post('/login', async c => {
  const { username = '', password = '' } = await readJson<{ username?: string; password?: string }>(c.req);
  const ip = clientIp(c);
  const res = await checkPassword(c.env, username, password);
  if (!res.ok) {
    if (res.status === 401) { await registerFailure(c.env, res.row, ip, 'password'); await audit(c.env, 'PASSWORD_FAIL', ip); }
    return c.json({ error: res.error }, res.status);
  }
  await audit(c.env, 'PASSWORD_OK', ip);

  const challengeId = randomToken(18);
  const otp = randomDigits(6);
  await authState(c.env).createChallenge(challengeId, await sha256Hex(`${challengeId}:${otp}`), plusMinutes(OTP_MINUTES));
  try {
    await sendTelegram(c.env, `🔐 ai-trading-bot login code: ${otp}\nValid for ${OTP_MINUTES} minutes. If this wasn't you, change your password now.`);
  } catch (e) {
    return c.json({ error: `Could not send the Telegram code (${(e as Error).message}). Use a recovery code instead.`, recoveryAvailable: true }, 502);
  }
  await audit(c.env, 'OTP_SENT', ip);
  return c.json({ challengeId, expiresInSec: OTP_MINUTES * 60 });
});

auth.post('/verify', async c => {
  const { challengeId = '', otp = '' } = await readJson<{ challengeId?: string; otp?: string }>(c.req);
  const ip = clientIp(c);
  if (!/^[A-Za-z0-9_-]{20,40}$/.test(challengeId)) return c.json({ error: 'Code expired or invalid. Please log in again.' }, 401);
  const row = await loadAuth(c.env);
  if (await lockoutSeconds(c.env, row)) return c.json({ error: 'Login is locked. Try again later.' }, 423);
  const token = randomToken(32);
  const expires = new Date(Date.now() + SESSION_HOURS * 3600_000).toISOString();
  const result = await authState(c.env).completeOtp(challengeId, await sha256Hex(`${challengeId}:${otp.trim()}`), await sha256Hex(token), expires, nowIso());
  if (result === 'INVALID') return c.json({ error: 'Code expired or invalid. Please log in again.' }, 401);
  if (result === 'INCORRECT') {
    await registerFailure(c.env, row, ip, 'otp');
    await audit(c.env, 'OTP_FAIL', ip);
    return c.json({ error: 'Incorrect code.' }, 401);
  }
  try { await c.env.DB.prepare('UPDATE admin_auth SET failed_attempts = 0, locked_until = NULL WHERE id = 1').run(); }
  catch (e) { console.warn('D1 login counter reset unavailable', (e as Error).message); }
  setSessionCookie(c, token);
  await audit(c.env, 'OTP_OK', ip);
  let recoveryCodes: string[] | undefined;
  let recoveryCodesUnavailable = false;
  if (!row.recovery_codes_issued_at) {
    try { recoveryCodes = await issueRecoveryCodes(c.env); }
    catch (e) { recoveryCodesUnavailable = true; console.warn('Recovery codes could not be issued during login', (e as Error).message); }
  }
  return c.json({ ok: true, recoveryCodes, recoveryCodesUnavailable });
});

auth.post('/recovery', async c => {
  const { username = '', password = '', code = '' } = await readJson<{ username?: string; password?: string; code?: string }>(c.req);
  const ip = clientIp(c);
  const res = await checkPassword(c.env, username, password);
  if (!res.ok) {
    if (res.status === 401) { await registerFailure(c.env, res.row, ip, 'recovery-password'); await audit(c.env, 'PASSWORD_FAIL', ip, 'recovery'); }
    return c.json({ error: res.error }, res.status);
  }
  const hash = await sha256Hex(code.trim());
  const rc = await c.env.DB.prepare('SELECT id FROM recovery_codes WHERE code_hash = ? AND used_at IS NULL').bind(hash).first<{ id: number }>();
  if (!rc) {
    await registerFailure(c.env, res.row, ip, 'recovery-code');
    await audit(c.env, 'RECOVERY_FAIL', ip);
    return c.json({ error: 'Invalid or already used recovery code.' }, 401);
  }
  if (!(await authState(c.env).consumeRecoveryCode(hash))) return c.json({ error: 'Invalid or already used recovery code.' }, 401);
  try {
    await write(c.env, { table: 'recovery_codes', op: 'UPDATE', source: 'auth.recovery' },
      c.env.DB.prepare('UPDATE recovery_codes SET used_at = ? WHERE id = ?').bind(nowIso(), rc.id));
  } catch (e) { console.warn('D1 recovery-code update unavailable; Durable Object has recorded use', (e as Error).message); }
  await createSession(c.env, c);
  await audit(c.env, 'RECOVERY_USED', ip);
  await sendTelegram(c.env, '⚠️ ai-trading-bot: a recovery code was used to log in.').catch(() => { });
  return c.json({ ok: true });
});

auth.post('/logout', async c => {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) {
    const idHash = await sha256Hex(token);
    await authState(c.env).revokeSession(idHash);
    try { await c.env.DB.prepare('DELETE FROM sessions WHERE id_hash = ?').bind(idHash).run(); }
    catch (e) { console.warn('D1 legacy-session deletion unavailable', (e as Error).message); }
  }
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
  await audit(c.env, 'LOGOUT', clientIp(c));
  return c.json({ ok: true });
});

auth.get('/me', async c => {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return c.json({ authenticated: false });
  const idHash = await sha256Hex(token);
  if (!(await validSession(c.env, idHash))) return c.json({ authenticated: false });
  let session: { expires_at: string } | null = null;
  let remaining: { n: number } | null = null;
  try {
    session = await c.env.DB.prepare('SELECT expires_at FROM sessions WHERE id_hash = ? AND expires_at > ?').bind(idHash, nowIso()).first<{ expires_at: string }>();
    remaining = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM recovery_codes WHERE used_at IS NULL').first<{ n: number }>();
  } catch (e) {
    console.warn('D1 session metadata lookup unavailable', (e as Error).message);
  }
  const doSession = await authState(c.env).sessionStatus(idHash, nowIso());
  return c.json({ authenticated: true, username: USERNAME, sessionExpiresAt: doSession.expiresAt ?? session?.expires_at, recoveryCodesRemaining: remaining?.n ?? 0 });
});

// --- Routes below require a session (mounted behind requireSession in index.ts) ---
export const authAccount = new Hono<AppContext>();

authAccount.post('/password', async c => {
  const { current = '', next = '' } = await readJson<{ current?: string; next?: string }>(c.req);
  if (next.length < 8) return c.json({ error: 'New password must be at least 8 characters.' }, 400);
  const res = await checkPassword(c.env, USERNAME, current);
  if (!res.ok) return c.json({ error: res.status === 401 ? 'Current password is incorrect.' : res.error }, res.status);
  await write(c.env, { table: 'admin_auth', op: 'UPDATE', source: 'auth.password_change' },
    c.env.DB.prepare('UPDATE admin_auth SET password_hash = ?, updated_at = ? WHERE id = 1').bind(await hashPassword(next), nowIso()));
  invalidateAuthCache();
  await sendTelegram(c.env, '🔑 ai-trading-bot: admin password was changed.').catch(() => { });
  return c.json({ ok: true });
});

authAccount.post('/recovery-codes', async c => {
  const { password = '' } = await readJson<{ password?: string }>(c.req);
  const res = await checkPassword(c.env, USERNAME, password);
  if (!res.ok) return c.json({ error: res.status === 401 ? 'Password is incorrect.' : res.error }, res.status);
  return c.json({ recoveryCodes: await issueRecoveryCodes(c.env) });
});

export default auth;
