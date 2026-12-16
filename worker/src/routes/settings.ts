// System settings (engine, Activate AI, interval, temperature, execution mode), Limits Panel, Telegram settings.
import { Hono } from 'hono';
import type { AppContext } from '../env';
import { encryptString } from '../lib/crypto';
import { nowIso, readJson, write } from '../lib/db';
import { getTelegramConfig, tgCall } from '../lib/telegram';
import { TestRun } from '../lib/tests';
import { checkSuggestion } from '../ai/limits-review';
import { isD1DailyLimit } from '../lib/ingest';

const settings = new Hono<AppContext>();

settings.get('/', async c => {
  try {
    const [s, l, tg] = await Promise.all([
      c.env.DB.prepare('SELECT * FROM ai_system_settings WHERE id = 1').first(),
      c.env.DB.prepare('SELECT * FROM limits WHERE id = 1').first(),
      getTelegramConfig(c.env).catch(() => null),
    ]);
    const testedModels = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM ai_providers WHERE enabled = 1 AND last_test_status = 'PASS'").first<{ n: number }>();
    return c.json({
      settings: s,
      limits: l,
      telegram: tg ? { configured: true, source: tg.source, chatIdHint: `…${tg.chatId.slice(-3)}` } : { configured: false },
      testedModelCount: testedModels?.n ?? 0,
    });
  } catch (err) {
    if (isD1DailyLimit(err)) {
      return c.json({
        settings: { engine_running: 0, ai_active: 0 },
        limits: {},
        telegram: { configured: false },
        testedModelCount: 0,
        d1Limited: true,
      });
    }
    throw err;
  }
});

settings.put('/', async c => {
  const b = await c.req.json<Record<string, any>>();
  const sets: string[] = [];
  const vals: unknown[] = [];
  const set = (col: string, v: unknown) => { sets.push(`${col} = ?`); vals.push(v); };

  const tested = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM ai_providers WHERE enabled = 1 AND last_test_status = 'PASS'").first<{ n: number }>();
  if ((b.ai_active === true || b.engine_running === true) && !tested?.n) {
    return c.json({ error: 'Add an AI model and pass its Test before activating AI or starting the engine.' }, 409);
  }
  if (b.engine_running === true) {
    const s = await c.env.DB.prepare('SELECT ai_active FROM ai_system_settings WHERE id = 1').first<{ ai_active: number }>();
    if (!s?.ai_active && b.ai_active !== true) return c.json({ error: 'Turn on "Activate AI" before starting the analysis engine.' }, 409);
  }
  if (b.ai_active !== undefined) { set('ai_active', b.ai_active ? 1 : 0); if (!b.ai_active) set('engine_running', 0); }
  // A manual Start/Stop clears a trade-limit pause, so the schedule does not fight the user's choice.
  if (b.engine_running !== undefined && !(b.ai_active === false)) { set('engine_running', b.engine_running ? 1 : 0); set('schedule_held', 0); }
  if (b.auto_schedule !== undefined) { set('auto_schedule', b.auto_schedule ? 1 : 0); set('schedule_held', 0); }
  if (b.analysis_interval_min !== undefined) {
    if (![15, 30, 60, 120].includes(b.analysis_interval_min)) return c.json({ error: 'interval must be 15, 30, 60 or 120 minutes' }, 400);
    set('analysis_interval_min', b.analysis_interval_min);
  }
  if (b.temperature !== undefined) {
    const t = Number(b.temperature);
    if (!(t >= 0 && t <= 1)) return c.json({ error: 'temperature must be between 0.0 and 1.0' }, 400);
    set('temperature', Math.round(t * 100) / 100);
  }
  // Execution mode is the user's choice (this session-authenticated route is the only writer): MANUAL = validated
  // tickets wait for Execute on the AI Suggestion page; AUTO = the AI executes them. auto_trade_enabled follows it.
  if (b.execution_mode !== undefined) {
    if (b.execution_mode !== 'MANUAL' && b.execution_mode !== 'AUTO') return c.json({ error: 'execution_mode must be MANUAL or AUTO' }, 400);
    set('execution_mode', b.execution_mode);
    set('auto_trade_enabled', b.execution_mode === 'AUTO' ? 1 : 0);
  }
  if (b.kill_switch !== undefined) set('kill_switch', b.kill_switch ? 1 : 0);
  for (const k of ['active_analysis_provider_id', 'active_chat_provider_id'] as const) {
    if (b[k] === undefined) continue;
    if (b[k] !== null) {
      const ok = await c.env.DB.prepare("SELECT 1 FROM ai_providers WHERE id = ? AND enabled = 1 AND last_test_status = 'PASS'").bind(b[k]).first();
      if (!ok) return c.json({ error: 'Only an enabled model that passed its Test can be set active.' }, 409);
    }
    set(k, b[k]);
  }
  if (!sets.length) return c.json({ error: 'nothing to update' }, 400);
  set('updated_at', nowIso());
  await write(c.env, { table: 'ai_system_settings', op: 'UPDATE', source: 'api.settings' }, c.env.DB.prepare(`UPDATE ai_system_settings SET ${sets.join(', ')} WHERE id = 1`).bind(...vals));
  return c.json({ ok: true });
});

// Limits Panel. Ranges mirror the CHECK constraints; the 50-lot cap is also enforced in execution code.
export const LIMIT_RULES: Record<string, [number, number]> = {
  learning_lot_cap_enabled: [0, 1], consensus_min_models: [1, 10],
  max_lots: [1, 50], max_auto_trades_per_day: [0, 20], max_open_positions: [1, 10], max_open_positional: [1, 10], capital_inr: [0, 1e12], daily_loss_limit_pct: [0.1, 10],
  square_off_market_fallback_sec: [1, 60], exhaustion_cutoff_pct: [10, 100], breakeven_safety_factor: [1, 3], gap_deadband_pct: [0, 2],
  gap_backing_pass_score: [0, 100], gap_weight_global: [0, 100], gap_weight_dxy: [0, 100], gap_weight_pcr: [0, 100], gap_weight_oi_wall: [0, 100],
  oi_wall_proximity_pts: [1, 500], oi_fresh_writing_pct: [1, 500], min_vol_confidence_pct: [0, 100], tier2_min_vol_confidence_pct: [0, 100], tier2_exhaustion_cutoff_pct: [10, 100],
};

settings.put('/limits', async c => {
  const b = await c.req.json<Record<string, any>>();
  const sets: string[] = [];
  const vals: unknown[] = [];
  for (const [k, [min, max]] of Object.entries(LIMIT_RULES)) {
    if (b[k] === undefined) continue;
    const v = Number(b[k]);
    if (['learning_lot_cap_enabled', 'consensus_min_models'].includes(k) && !Number.isInteger(v)) return c.json({ error: `${k} must be an integer` }, 400);
    if (!Number.isFinite(v) || v < min || v > max) return c.json({ error: `${k} must be between ${min} and ${max}` }, 400);
    sets.push(`${k} = ?`); vals.push(v);
  }
  if (b.use_broker_margin_as_capital !== undefined) { sets.push('use_broker_margin_as_capital = ?'); vals.push(b.use_broker_margin_as_capital ? 1 : 0); }
  if (b.square_off_time_ist !== undefined) {
    if (!/^15:(0\d|1\d|20)$/.test(b.square_off_time_ist)) return c.json({ error: 'square-off time must be between 15:00 and 15:20 IST' }, 400);
    sets.push('square_off_time_ist = ?'); vals.push(b.square_off_time_ist);
  }
  const weights = ['gap_weight_global', 'gap_weight_dxy', 'gap_weight_pcr', 'gap_weight_oi_wall'];
  if (weights.some(w => b[w] !== undefined)) {
    const cur = await c.env.DB.prepare(`SELECT ${weights.join(', ')} FROM limits WHERE id = 1`).first<Record<string, number>>();
    const total = weights.reduce((s, w) => s + Number(b[w] ?? cur?.[w] ?? 0), 0);
    if (total !== 100) return c.json({ error: `gap-backing weights must add up to 100 (currently ${total})` }, 400);
  }
  if (!sets.length) return c.json({ error: 'nothing to update' }, 400);
  sets.push('updated_at = ?'); vals.push(nowIso());
  await write(c.env, { table: 'limits', op: 'UPDATE', source: 'api.limits' }, c.env.DB.prepare(`UPDATE limits SET ${sets.join(', ')} WHERE id = 1`).bind(...vals));
  return c.json({ ok: true });
});

// AI suggestions for the Limits Panel: pending list, and apply / dismiss. Applying re-checks the range and the current
// value the suggestion was made from, so a stale suggestion cannot overwrite a value the user has since changed.
settings.get('/limit-suggestions', async c => {
  const rows = await c.env.DB.prepare("SELECT id, at, trigger, field, current_value, suggested_value, reason FROM limit_suggestions WHERE status = 'PENDING' ORDER BY at DESC LIMIT 20").all();
  return c.json({ suggestions: rows.results });
});

settings.post('/limit-suggestions/:id/apply', async c => {
  const id = c.req.param('id');
  const s = await c.env.DB.prepare('SELECT field, current_value, suggested_value, status FROM limit_suggestions WHERE id = ?')
    .bind(id).first<{ field: string; current_value: number; suggested_value: number; status: string }>();
  if (!s) return c.json({ error: 'Suggestion not found' }, 404);
  if (s.status !== 'PENDING') return c.json({ error: `Suggestion is already ${s.status.toLowerCase()}` }, 409);
  const limits = await c.env.DB.prepare('SELECT * FROM limits WHERE id = 1').first<Record<string, number>>();
  if (!limits || !(s.field in limits)) return c.json({ error: 'Field no longer exists' }, 400);
  if (limits[s.field] !== s.current_value) {
    await c.env.DB.prepare("UPDATE limit_suggestions SET status = 'SUPERSEDED', decided_at = ? WHERE id = ?").bind(nowIso(), id).run();
    return c.json({ error: 'The limit changed since this suggestion was made; it was superseded. The next review will suggest again.' }, 409);
  }
  const refused = checkSuggestion(s.field, s.suggested_value, s.current_value);
  if (refused) return c.json({ error: `Not applied: ${refused}` }, 400);
  await write(c.env, { table: 'limits', op: 'UPDATE', source: 'api.limit_suggestion.apply' }, [
    c.env.DB.prepare(`UPDATE limits SET ${s.field} = ?, updated_at = ? WHERE id = 1`).bind(s.suggested_value, nowIso()),
    c.env.DB.prepare("UPDATE limit_suggestions SET status = 'APPLIED', decided_at = ? WHERE id = ?").bind(nowIso(), id),
  ]);
  return c.json({ ok: true });
});

settings.post('/limit-suggestions/:id/dismiss', async c => {
  const id = c.req.param('id');
  await c.env.DB.prepare("UPDATE limit_suggestions SET status = 'DISMISSED', decided_at = ? WHERE id = ? AND status = 'PENDING'").bind(nowIso(), id).run();
  return c.json({ ok: true });
});

// Telegram bot token / chat id saved here override the bootstrap secrets immediately.
settings.put('/telegram', async c => {
  const { botToken, chatId } = await c.req.json<{ botToken?: string; chatId?: string }>();
  const stmts: D1PreparedStatement[] = [];
  const upsert = async (key: string, value: string) => stmts.push(c.env.DB.prepare(
    'INSERT INTO app_secrets (key, value_enc, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_enc = excluded.value_enc, updated_at = excluded.updated_at',
  ).bind(key, await encryptString(c.env, value), nowIso()));
  if (botToken?.trim()) await upsert('telegram_bot_token', botToken.trim());
  if (chatId?.trim()) {
    if (!/^-?\d+$/.test(chatId.trim())) return c.json({ error: 'chat id must be numeric' }, 400);
    await upsert('telegram_chat_id', chatId.trim());
  }
  if (!stmts.length) return c.json({ error: 'nothing to update' }, 400);
  await write(c.env, { table: 'app_secrets', op: 'UPSERT', source: 'api.settings.telegram' }, stmts);
  return c.json({ ok: true });
});

settings.post('/telegram/test', async c => {
  const run = new TestRun(c.env);
  const cfg = await run.step('Load configuration', async () => {
    const cfg = await getTelegramConfig(c.env);
    if (!cfg) throw new Error('No bot token / chat id configured');
    return cfg;
  }, v => `from ${v.source === 'settings' ? 'Settings' : 'Worker secret'}`);
  if (cfg) {
    await run.step('Bot token valid (getMe)', () => tgCall<{ username: string }>(cfg, 'getMe', {}), v => `@${v.username}`);
    await run.step('Send test message', () => tgCall<{ message_id: number }>(cfg, 'sendMessage', { chat_id: cfg.chatId, text: '🧪 ai-trading-bot: Telegram connection test OK.' }), v => `message ${v.message_id}`);
  }
  return c.json(await run.finish('telegram', 'telegram'));
});

// Registers this Worker as the bot's webhook so Proceed/Hold buttons work. Only call for a bot dedicated to
// ai-trading-bot: a webhook replaces any polling another system does on the same bot.
settings.post('/telegram/register-webhook', async c => {
  const cfg = await getTelegramConfig(c.env);
  if (!cfg) return c.json({ error: 'Telegram is not configured' }, 400);
  if (!c.env.TELEGRAM_WEBHOOK_SECRET) return c.json({ error: 'TELEGRAM_WEBHOOK_SECRET secret is not set' }, 500);
  const { confirmDedicatedBot } = await readJson<{ confirmDedicatedBot?: boolean }>(c.req);
  if (!confirmDedicatedBot) return c.json({ error: 'Confirm this bot is used only by ai-trading-bot.' }, 400);
  const url = new URL('/api/telegram/webhook', c.req.url).toString();
  await tgCall(cfg, 'setWebhook', { url, secret_token: c.env.TELEGRAM_WEBHOOK_SECRET, allowed_updates: ['callback_query', 'message'] });
  return c.json({ ok: true, url });
});

export default settings;
