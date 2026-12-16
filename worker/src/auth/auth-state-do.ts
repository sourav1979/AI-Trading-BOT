// Authentication state that must remain writable when the D1 daily write quota is exhausted.
import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';

interface Challenge { otpHash: string; expiresAt: string; createdAt: string; attempts: number; consumed: boolean }
interface Session { expiresAt: string }
interface Lockout { failures: number; lockedUntil: string | null }
interface AdminAuthCache { username: string; password_hash: string | null; failed_attempts: number; locked_until: string | null; recovery_codes_issued_at: string | null; fallbackUntil?: string }
type TelegramSecretKey = 'telegram_bot_token' | 'telegram_chat_id';

const LOCKOUT_MS = 15 * 60_000;
const MAX_FAILURES = 5;

export class AuthState extends DurableObject<Env> {
  async getAdminAuth(now = new Date().toISOString()): Promise<AdminAuthCache | undefined> {
    const row = await this.ctx.storage.get<AdminAuthCache>('admin-auth-cache');
    if (row?.fallbackUntil && Date.parse(row.fallbackUntil) <= Date.parse(now)) {
      await this.ctx.storage.delete('admin-auth-cache');
      return undefined;
    }
    return row;
  }

  async cacheAdminAuth(row: AdminAuthCache, fallbackUntil?: string): Promise<void> {
    const cached = { ...row };
    if (fallbackUntil) cached.fallbackUntil = fallbackUntil;
    else delete cached.fallbackUntil;
    await this.ctx.storage.put('admin-auth-cache', cached);
  }

  async cacheTelegramSecret(key: TelegramSecretKey, encryptedValue: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const current = await this.ctx.storage.get<Partial<Record<TelegramSecretKey, string>>>('telegram-secrets-cache') ?? {};
      current[key] = encryptedValue;
      await this.ctx.storage.put('telegram-secrets-cache', current);
    });
  }

  async getTelegramSecrets(): Promise<Partial<Record<TelegramSecretKey, string>>> {
    return await this.ctx.storage.get<Partial<Record<TelegramSecretKey, string>>>('telegram-secrets-cache') ?? {};
  }

  async createChallenge(id: string, otpHash: string, expiresAt: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const existing = await this.ctx.storage.list<Challenge>({ prefix: 'challenge:' });
      const active = [...existing.entries()].filter(([, challenge]) => !challenge.consumed && Date.parse(challenge.expiresAt) > now).sort((a, b) => Date.parse(a[1].createdAt) - Date.parse(b[1].createdAt));
      const activeKeys = new Set(active.map(([key]) => key));
      for (const [key] of existing) if (!activeKeys.has(key)) await this.ctx.storage.delete(key);
      while (active.length >= 8) {
        const [oldest] = active.shift()!;
        await this.ctx.storage.delete(oldest);
      }
      await this.ctx.storage.put(`challenge:${id}`, { otpHash, expiresAt, createdAt: new Date(now).toISOString(), attempts: 0, consumed: false } satisfies Challenge);
    });
  }

  async checkLockout(now: string): Promise<number> {
    const state = await this.ctx.storage.get<Lockout>('lockout');
    if (!state?.lockedUntil) return 0;
    return Math.max(0, Math.ceil((Date.parse(state.lockedUntil) - Date.parse(now)) / 1000));
  }

  async recordFailure(initialFailures: number, now: string): Promise<{ failures: number; lockedUntil: string | null }> {
    return this.ctx.blockConcurrencyWhile(async () => {
      let state = await this.ctx.storage.get<Lockout>('lockout');
      if (!state) state = { failures: initialFailures, lockedUntil: null };
      else if (state.lockedUntil && Date.parse(state.lockedUntil) <= Date.parse(now)) state = { failures: 0, lockedUntil: null };
      if (state.lockedUntil && Date.parse(state.lockedUntil) > Date.parse(now)) return { failures: 0, lockedUntil: state.lockedUntil };
      const failures = state.failures + 1;
      const lockedUntil = failures >= MAX_FAILURES ? new Date(Date.parse(now) + LOCKOUT_MS).toISOString() : null;
      await this.ctx.storage.put('lockout', { failures: lockedUntil ? 0 : failures, lockedUntil } satisfies Lockout);
      return { failures: lockedUntil ? 0 : failures, lockedUntil };
    });
  }

  async completeOtp(id: string, candidateHash: string, sessionHash: string, expiresAt: string, now: string): Promise<'OK' | 'INCORRECT' | 'INVALID'> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const challenge = await this.ctx.storage.get<Challenge>(`challenge:${id}`);
      if (!challenge || challenge.consumed || challenge.attempts >= MAX_FAILURES || Date.parse(challenge.expiresAt) < Date.parse(now)) return 'INVALID';
      if (candidateHash !== challenge.otpHash) {
        challenge.attempts++;
        if (challenge.attempts >= MAX_FAILURES) await this.ctx.storage.delete(`challenge:${id}`);
        else await this.ctx.storage.put(`challenge:${id}`, challenge);
        return 'INCORRECT';
      }
      await this.ctx.storage.delete(`challenge:${id}`);
      await this.ctx.storage.put(`session:${sessionHash}`, { expiresAt } satisfies Session);
      await this.ctx.storage.delete('lockout');
      return 'OK';
    });
  }

  async createSession(sessionHash: string, expiresAt: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      await this.ctx.storage.put(`session:${sessionHash}`, { expiresAt } satisfies Session);
      await this.ctx.storage.delete('lockout');
    });
  }

  async hasSession(sessionHash: string, now: string): Promise<boolean> {
    const session = await this.ctx.storage.get<Session>(`session:${sessionHash}`);
    if (!session) return false;
    if (Date.parse(session.expiresAt) <= Date.parse(now)) {
      await this.ctx.storage.delete(`session:${sessionHash}`);
      return false;
    }
    return true;
  }

  async sessionStatus(sessionHash: string, now: string): Promise<{ status: 'ACTIVE' | 'REVOKED' | 'UNKNOWN'; expiresAt?: string }> {
    const revoked = await this.ctx.storage.get<Session>(`revoked:${sessionHash}`);
    if (revoked && Date.parse(revoked.expiresAt) > Date.parse(now)) return { status: 'REVOKED' };
    if (revoked) await this.ctx.storage.delete(`revoked:${sessionHash}`);
    const session = await this.ctx.storage.get<Session>(`session:${sessionHash}`);
    if (!session) return { status: 'UNKNOWN' };
    if (Date.parse(session.expiresAt) <= Date.parse(now)) {
      await this.ctx.storage.delete(`session:${sessionHash}`);
      return { status: 'UNKNOWN' };
    }
    return { status: 'ACTIVE', expiresAt: session.expiresAt };
  }

  async revokeSession(sessionHash: string): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const key = `session:${sessionHash}`;
      const session = await this.ctx.storage.get<Session>(key);
      await this.ctx.storage.delete(key);
      await this.ctx.storage.put(`revoked:${sessionHash}`, { expiresAt: session?.expiresAt ?? new Date(Date.now() + 12 * 3600_000).toISOString() } satisfies Session);
    });
  }

  async consumeRecoveryCode(codeHash: string): Promise<boolean> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const key = `recovery-used:${codeHash}`;
      if (await this.ctx.storage.get(key)) return false;
      await this.ctx.storage.put(key, true);
      return true;
    });
  }

  async resetUsedRecoveryCodes(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(async () => {
      const keys = await this.ctx.storage.list({ prefix: 'recovery-used:' });
      if (keys.size) await this.ctx.storage.delete([...keys.keys()]);
    });
  }
}

export const authState = (env: Env) => env.AUTH.get(env.AUTH.idFromName('admin-auth'));
