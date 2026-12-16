// Telegram bot access. Values saved in Settings (app_secrets) override the bootstrap Worker secrets.
import type { Env } from '../env';
import { decryptString } from './crypto';
import { authState } from '../auth/auth-state-do';

export interface TelegramConfig { botToken: string; chatId: string; source: 'settings' | 'secret' }
type CachedTelegramSecrets = Partial<Record<'telegram_bot_token' | 'telegram_chat_id', string>>;

export async function getTelegramConfig(env: Env): Promise<TelegramConfig | null> {
  const cached: CachedTelegramSecrets = env.AUTH ? await authState(env).getTelegramSecrets().catch(() => ({})) : {};
  if (cached.telegram_bot_token && cached.telegram_chat_id) {
    try {
      const [botToken, chatId] = await Promise.all([decryptString(env, cached.telegram_bot_token), decryptString(env, cached.telegram_chat_id)]);
      return { botToken, chatId, source: 'settings' };
    } catch (e) { console.warn('Cached Telegram settings could not be decrypted', (e as Error).message); }
  }
  let settingsReadError: unknown;
  try {
    const rows = await env.DB.prepare("SELECT key, value_enc FROM app_secrets WHERE key IN ('telegram_bot_token', 'telegram_chat_id')").all<{ key: string; value_enc: string }>();
    const stored: Record<string, string> = {};
    for (const r of rows.results) {
      stored[r.key] = await decryptString(env, r.value_enc);
      if (env.AUTH) await authState(env).cacheTelegramSecret(r.key as 'telegram_bot_token' | 'telegram_chat_id', r.value_enc).catch(() => {});
    }
    if (stored.telegram_bot_token && stored.telegram_chat_id) {
      return { botToken: stored.telegram_bot_token, chatId: stored.telegram_chat_id, source: 'settings' };
    }
  } catch (e) {
    settingsReadError = e;
    console.warn('D1 Telegram settings lookup unavailable; trying Worker secrets/cache', (e as Error).message);
    const fallback: CachedTelegramSecrets = env.AUTH ? await authState(env).getTelegramSecrets().catch(() => ({})) : {};
    if (fallback.telegram_bot_token && fallback.telegram_chat_id) {
      try {
        const [botToken, chatId] = await Promise.all([decryptString(env, fallback.telegram_bot_token), decryptString(env, fallback.telegram_chat_id)]);
        return { botToken, chatId, source: 'settings' };
      } catch (inner) { console.warn('Cached Telegram settings could not be decrypted', (inner as Error).message); }
    }
  }
  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    return { botToken: env.TELEGRAM_BOT_TOKEN, chatId: env.TELEGRAM_CHAT_ID, source: 'secret' };
  }
  return null;
}

export const TELEGRAM_NOTIFICATIONS_DISABLED = true;

export async function tgCall<T = unknown>(cfg: TelegramConfig, method: string, body: unknown): Promise<T> {
  if (TELEGRAM_NOTIFICATIONS_DISABLED && method === 'sendMessage') {
    return { message_id: 0 } as T;
  }
  const r = await fetch(`https://api.telegram.org/bot${cfg.botToken}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = (await r.json()) as { ok: boolean; result: T; description?: string; error_code?: number };
  if (!j.ok) throw new Error(`Telegram ${method} failed: ${j.error_code} ${j.description}`);
  return j.result;
}

export type InlineButton = { text: string; callback_data: string };

export async function sendTelegram(env: Env, text: string, buttons?: InlineButton[][]): Promise<number> {
  // Outgoing Telegram notifications paused per user request; return 0 so callers don't error.
  if (TELEGRAM_NOTIFICATIONS_DISABLED) return 0;
  const cfg = await getTelegramConfig(env);
  if (!cfg) throw new Error('Telegram is not configured (no bot token / chat id)');
  const msg = await tgCall<{ message_id: number }>(cfg, 'sendMessage', {
    chat_id: cfg.chatId,
    text,
    disable_web_page_preview: true,
    ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}),
  });
  return msg.message_id;
}
