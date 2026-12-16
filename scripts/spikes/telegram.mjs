// Spike: Telegram bot can send to the authorized chat and receive an inline-button callback
// (the Proceed/Hold approval mechanism). Waits up to WAIT_SECONDS for the user to tap a button.
import { loadEnv, Spike, env, fetchWithTimeout } from './lib.mjs';

loadEnv();
const s = new Spike('telegram');
const WAIT_SECONDS = Number(process.argv[2] ?? 120);
const chatId = env('TELEGRAM_CHAT_ID');
const tg = async (method, body) => {
  const r = await fetchWithTimeout(`https://api.telegram.org/bot${env('TELEGRAM_BOT_TOKEN')}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}),
  }, 40000);
  const j = await r.json();
  if (!j.ok) throw new Error(`${method}: ${j.error_code} ${j.description}`);
  return j.result;
};

await s.step('getMe (token valid)', async () => `bot @${(await tg('getMe')).username}`);

let webhookSet = false;
await s.step('getWebhookInfo', async () => {
  const w = await tg('getWebhookInfo');
  webhookSet = Boolean(w.url);
  return webhookSet ? 'a webhook is already set (left untouched; callback test skipped)' : 'no webhook (polling available)';
});

const nonce = Math.random().toString(36).slice(2, 8);
let msg;
await s.step('sendMessage with Proceed/Hold buttons', async () => {
  msg = await tg('sendMessage', {
    chat_id: chatId,
    text: `🧪 ai-trading-bot Phase 0 test\nThis checks the approval buttons. Tap either one within ${WAIT_SECONDS}s — no action will be taken.`,
    reply_markup: { inline_keyboard: [[{ text: '✅ Proceed', callback_data: `spike:${nonce}:proceed` }, { text: '⏸ Hold', callback_data: `spike:${nonce}:hold` }]] },
  });
  return `message ${msg.message_id} delivered to chat`;
});

if (msg && !webhookSet) {
  await s.step('receive button callback', async () => {
    const deadline = Date.now() + WAIT_SECONDS * 1000;
    let offset;
    while (Date.now() < deadline) {
      const updates = await tg('getUpdates', { offset, timeout: 25, allowed_updates: ['callback_query'] });
      for (const u of updates) {
        offset = u.update_id + 1;
        const cq = u.callback_query;
        if (!cq?.data?.startsWith(`spike:${nonce}:`)) continue;
        if (String(cq.message?.chat?.id) !== String(chatId)) throw new Error('callback from an unauthorized chat');
        const choice = cq.data.split(':')[2];
        await tg('answerCallbackQuery', { callback_query_id: cq.id, text: `Received: ${choice}` });
        await tg('editMessageText', { chat_id: chatId, message_id: msg.message_id, text: `🧪 Phase 0 test complete — you tapped ${choice.toUpperCase()}. Approval buttons work.` });
        await tg('getUpdates', { offset, timeout: 0 }); // acknowledge consumed updates
        return `user tapped "${choice}"; authorized chat verified`;
      }
    }
    throw new Error(`no tap within ${WAIT_SECONDS}s`);
  });
}

process.exitCode = s.save() ? 1 : 0;
