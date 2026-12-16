import { beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { AuthState } from '../src/auth/auth-state-do';

const NOW = '2026-11-21T00:00:00.000Z';
let data: Map<string, unknown>;
let auth: AuthState;

beforeEach(() => {
  data = new Map();
  const storage = {
    get: async <T>(key: string) => data.get(key) as T | undefined,
    put: async (key: string, value: unknown) => { data.set(key, value); },
    delete: async (key: string | string[]) => Array.isArray(key) ? key.filter(k => data.delete(k)).length : data.delete(key),
    list: async <T>({ prefix = '' } = {}) => new Map([...data.entries()].filter(([key]) => key.startsWith(prefix))) as Map<string, T>,
  };
  const ctx = { storage, blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn() };
  auth = new AuthState(ctx as never, {} as Env);
});

describe('D1-independent authentication state', () => {
  it('consumes an OTP once and creates a 12-hour session', async () => {
    await auth.createChallenge('challenge-123456789012', 'otp-hash', '2026-11-21T00:05:00.000Z');
    expect(await auth.completeOtp('challenge-123456789012', 'otp-hash', 'session-hash', '2026-11-21T12:00:00.000Z', NOW)).toBe('OK');
    expect(await auth.sessionStatus('session-hash', NOW)).toEqual({ status: 'ACTIVE', expiresAt: '2026-11-21T12:00:00.000Z' });
    expect(await auth.completeOtp('challenge-123456789012', 'otp-hash', 'another-session', '2026-11-21T12:00:00.000Z', NOW)).toBe('INVALID');
  });

  it('limits challenge attempts and expires challenges', async () => {
    await auth.createChallenge('challenge-123456789012', 'right-hash', '2026-11-21T00:05:00.000Z');
    for (let i = 0; i < 5; i++) expect(await auth.completeOtp('challenge-123456789012', 'wrong-hash', `session-${i}`, '2026-11-21T12:00:00.000Z', NOW)).toBe('INCORRECT');
    expect(await auth.completeOtp('challenge-123456789012', 'right-hash', 'session-final', '2026-11-21T12:00:00.000Z', NOW)).toBe('INVALID');
    await auth.createChallenge('expired-challenge-1234', 'right-hash', '2026-11-20T23:59:00.000Z');
    expect(await auth.completeOtp('expired-challenge-1234', 'right-hash', 'session-expired', '2026-11-21T12:00:00.000Z', NOW)).toBe('INVALID');
  });

  it('keeps lockout enforcement and session revocation outside D1', async () => {
    for (let i = 1; i <= 4; i++) expect((await auth.recordFailure(0, NOW)).lockedUntil).toBeNull();
    const lock = await auth.recordFailure(0, NOW);
    expect(lock.lockedUntil).toBe('2026-11-21T00:15:00.000Z');
    expect(await auth.checkLockout(NOW)).toBe(900);
    await auth.createSession('session-hash', '2026-11-21T12:00:00.000Z');
    await auth.revokeSession('session-hash');
    expect(await auth.sessionStatus('session-hash', NOW)).toEqual({ status: 'REVOKED' });
    expect(await auth.sessionStatus('session-hash', '2026-11-21T12:01:00.000Z')).toEqual({ status: 'UNKNOWN' });
  });

  it('consumes recovery codes once even when D1 cannot mark them used', async () => {
    expect(await auth.consumeRecoveryCode('recovery-hash')).toBe(true);
    expect(await auth.consumeRecoveryCode('recovery-hash')).toBe(false);
  });

  it('caches auth profiles and encrypted Telegram settings for D1 read-limit fallback', async () => {
    const profile = { username: 'Admin', password_hash: 'encoded-hash', failed_attempts: 0, locked_until: null, recovery_codes_issued_at: '2026-11-20T00:00:00.000Z' };
    await auth.cacheAdminAuth(profile);
    await auth.cacheTelegramSecret('telegram_bot_token', 'encrypted-token');
    await auth.cacheTelegramSecret('telegram_chat_id', 'encrypted-chat');
    expect(await auth.getAdminAuth()).toEqual(profile);
    expect(await auth.getTelegramSecrets()).toEqual({ telegram_bot_token: 'encrypted-token', telegram_chat_id: 'encrypted-chat' });
  });

  it('expires the bootstrap auth fallback when D1 quota resets', async () => {
    await auth.cacheAdminAuth({ username: 'Admin', password_hash: 'bootstrap-hash', failed_attempts: 0, locked_until: null, recovery_codes_issued_at: 'fallback' }, '2026-11-21T00:01:00.000Z');
    expect(await auth.getAdminAuth(NOW)).toMatchObject({ password_hash: 'bootstrap-hash' });
    expect(await auth.getAdminAuth('2026-11-21T00:01:00.000Z')).toBeUndefined();
  });
});
