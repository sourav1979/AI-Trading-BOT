// Telegram webhook: inline-button decisions for approval requests (Proceed / Hold / Reward / Punish / Ignore).
// Only the authorized chat may decide; each request is single-use and expires.
import { Hono } from 'hono';
import type { AppContext } from '../env';
import { timingSafeEqual } from '../lib/crypto';
import { nowIso, write } from '../lib/db';
import { getTelegramConfig, tgCall } from '../lib/telegram';

const DECISIONS = ['PROCEED', 'HOLD', 'REWARD', 'PUNISH', 'IGNORE'] as const;
type Decision = (typeof DECISIONS)[number];

const telegram = new Hono<AppContext>();
const enc = new TextEncoder();

telegram.post('/webhook', async c => {
  const secret = c.req.header('X-Telegram-Bot-Api-Secret-Token') ?? '';
  if (!c.env.TELEGRAM_WEBHOOK_SECRET || !timingSafeEqual(enc.encode(secret), enc.encode(c.env.TELEGRAM_WEBHOOK_SECRET))) return c.text('forbidden', 403);
  const cfg = await getTelegramConfig(c.env);
  if (!cfg) return c.text('ok');
  const update = await c.req.json<any>();

  const cq = update.callback_query;
  if (cq) {
    const answer = (text: string) => tgCall(cfg, 'answerCallbackQuery', { callback_query_id: cq.id, text }).catch(() => {});
    if (String(cq.message?.chat?.id) !== cfg.chatId) { await answer('Not authorized.'); return c.text('ok'); }
    const [prefix, id, raw] = String(cq.data ?? '').split(':');
    const decision = raw?.toUpperCase() as Decision;
    if (prefix !== 'apr' || !id || !DECISIONS.includes(decision)) { await answer('Unknown action.'); return c.text('ok'); }
    const apr = await c.env.DB.prepare('SELECT status, expires_at, kind FROM telegram_approvals WHERE id = ?').bind(id).first<{ status: string; expires_at: string; kind: string }>();
    if (!apr) { await answer('Request not found.'); return c.text('ok'); }
    if (apr.status !== 'PENDING') { await answer(`Already decided: ${apr.status}`); return c.text('ok'); }
    if (Date.parse(apr.expires_at) < Date.now()) {
      await c.env.DB.prepare("UPDATE telegram_approvals SET status = 'EXPIRED' WHERE id = ?").bind(id).run();
      await answer('Expired — default Hold applied.');
      return c.text('ok');
    }
    await write(c.env, { table: 'telegram_approvals', op: 'UPDATE', source: 'telegram.webhook' },
      c.env.DB.prepare("UPDATE telegram_approvals SET status = ?, decided_at = ? WHERE id = ? AND status = 'PENDING'").bind(decision, nowIso(), id));
    await answer(`Recorded: ${decision}`);
    await tgCall(cfg, 'editMessageReplyMarkup', { chat_id: cfg.chatId, message_id: cq.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    await tgCall(cfg, 'sendMessage', { chat_id: cfg.chatId, reply_to_message_id: cq.message.message_id, text: `✅ Decision recorded: ${decision}. To add your explanation, reply to the original request message above.` }).catch(() => {});
    return c.text('ok');
  }

  // A text reply to an approval request message is stored as the user's explanation.
  const msg = update.message;
  if (msg && String(msg.chat?.id) === cfg.chatId && msg.reply_to_message && typeof msg.text === 'string') {
    await write(c.env, { table: 'telegram_approvals', op: 'UPDATE', source: 'telegram.note' },
      c.env.DB.prepare('UPDATE telegram_approvals SET user_note = ? WHERE message_id = ?').bind(msg.text.slice(0, 2000), msg.reply_to_message.message_id));
  }
  return c.text('ok');
});

export default telegram;
