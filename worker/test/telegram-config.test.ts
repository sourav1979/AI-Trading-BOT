import { describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { getTelegramConfig } from '../src/lib/telegram';
import { encryptString, toB64 } from '../src/lib/crypto';

describe('Telegram configuration during D1 read exhaustion', () => {
  it('falls back to Worker secrets when the settings lookup is rejected by D1', async () => {
    const env = {
      DB: { prepare: () => { throw new Error("D1_ERROR: exceeded D1's free tier daily row read limit"); } },
      TELEGRAM_BOT_TOKEN: 'bot-token-from-secret',
      TELEGRAM_CHAT_ID: '123456',
    } as unknown as Env;

    await expect(getTelegramConfig(env)).resolves.toEqual({
      botToken: 'bot-token-from-secret', chatId: '123456', source: 'secret',
    });
  });

  it('uses the encrypted AuthState cache before reading D1', async () => {
    const base = { MASTER_ENC_KEY: toB64(new Uint8Array(32).fill(7)) } as Env;
    const cached = {
      telegram_bot_token: await encryptString(base, 'cached-bot-token'),
      telegram_chat_id: await encryptString(base, '654321'),
    };
    const env = {
      ...base,
      AUTH: { idFromName: () => 'admin-auth', get: () => ({ getTelegramSecrets: async () => cached }) },
      DB: { prepare: () => { throw new Error('D1 read should not be attempted'); } },
    } as unknown as Env;

    await expect(getTelegramConfig(env)).resolves.toEqual({
      botToken: 'cached-bot-token', chatId: '654321', source: 'settings',
    });
  });
});
