import { runNeoOpportunity } from '../agents/trader-neo';
import type { Env } from '../env';
import { logSystemError, nowIso, write } from '../lib/db';
import { sendTelegram } from '../lib/telegram';
import { istDateStr, istNowDate } from '../engine/signals';
import { indexReflection } from '../ai/rag';
import { indexDailyContext } from '../ai/rag-documents';
import { indexAgentDays } from '../ai/agent-memory';
import { saveLearningSnapshotSafe, sendDailyLearningSummary } from '../ai/daily-learning';
import { evaluateImprovementsSafe } from '../ai/improvement';
import { queueDailyDiscussion } from '../collaboration/engine';
import { monitorFallback } from '../trading/trades';
import { reviewOpenTrades } from '../trading/review';
import { applyLiveModeDecision, cronFundsSync } from '../trading/mode';
import { applyNoTradeDayPenalty, applyRecoveryDecisions, updateModelPoints } from '../trading/rewards';
import { localRetrainTrigger } from './local-retrain';
import { shadowEndOfDay } from '../ai/local-shadow';
import { evaluateDailyRoi, punishNoTradeWithDirection } from '../trading/daily-roi';
import { penaliseTraderNeo } from '../agents/lifecycle';
import { AUTO_ANALYSIS, FO_SESSION, autoRunGate, isTradingDay, scheduleStep } from '../lib/market';

const istMins = () => { const d = istNowDate(); return d.getUTCHours() * 60 + d.getUTCMinutes(); };

// Daily schedule (Settings → Engine "Run automatically"): starts the engine at 09:15 IST and stops it at 14:00 IST on each
// trading day, pausing inside the window while a trade limit is reached. The rules live in scheduleStep (lib/market.ts).
async function applyDailySchedule(env: Env, trading: boolean, m: number) {
  const s = await env.DB.prepare('SELECT auto_schedule, engine_running, ai_active, schedule_started_on, schedule_held FROM ai_system_settings WHERE id = 1')
    .first<{ auto_schedule: number; engine_running: number; ai_active: number; schedule_started_on: string | null; schedule_held: number }>();
  if (!s?.auto_schedule) return;
  const inWindow = trading && m >= AUTO_ANALYSIS.startMin && m <= AUTO_ANALYSIS.endMin;
  const tested = await env.DB.prepare("SELECT 1 FROM ai_providers WHERE enabled = 1 AND last_test_status = 'PASS' LIMIT 1").first();
  const today = istDateStr();
  const patch = scheduleStep({
    trading, min: m, autoSchedule: true, engineRunning: !!s.engine_running, scheduleHeld: !!s.schedule_held,
    // Force start (user decision): the day's 09:15 start runs even when AI analysis was switched off; it needs only a model
    // that passes its test. The start below also turns AI analysis back on.
    startedToday: s.schedule_started_on === today, allowed: !!tested,
    limitHeld: inWindow ? (await autoRunGate(env)).held : false,
  });
  if (patch?.started_today && !s.ai_active) {
    await sendTelegram(env, `⚠️ AI analysis was switched off; today's 09:15 start turned it back on (schedule: force start). Switch it off in Settings → AI if you want it off.`).catch(() => {});
  }
  // No model can pass its test, so no start can help: say so once per day, so the missing analysis never goes unnoticed.
  if (trading && m > AUTO_ANALYSIS.startMin + 5 && m <= AUTO_ANALYSIS.endMin && !s.engine_running && s.schedule_started_on !== today && !tested) {
    const sent = await env.DB.prepare("SELECT value_json FROM agent_state WHERE key = 'schedule.alert'").first<{ value_json: string }>();
    if (sent?.value_json !== JSON.stringify(today)) {
      await env.DB.prepare("INSERT INTO agent_state (key, value_json, updated_at) VALUES ('schedule.alert', ?1, ?2) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at")
        .bind(JSON.stringify(today), nowIso()).run();
      await sendTelegram(env, `⚠️ Today's analysis did not start at 09:15 IST: no AI model has a passing connection test. Fix a model in Settings → AI.`).catch(() => {});
    }
  }
  if (!patch) return;
  const turnAiOn = !!patch.started_today && !s.ai_active;
  await write(env, { table: 'ai_system_settings', op: 'UPDATE', source: 'cron.schedule' },
    env.DB.prepare('UPDATE ai_system_settings SET engine_running = COALESCE(?, engine_running), schedule_held = COALESCE(?, schedule_held), schedule_started_on = COALESCE(?, schedule_started_on), ai_active = CASE WHEN ? THEN 1 ELSE ai_active END, updated_at = ? WHERE id = 1')
      .bind(patch.engine_running ?? null, patch.schedule_held ?? null, patch.started_today ? today : null, turnAiOn ? 1 : 0, nowIso()));
}

export async function runAnalysisCron(env: Env, scheduledTime: number) {
  const m = istMins();
  const trading = await isTradingDay(env);
  await applyRecoveryDecisions(env).catch(e => logSystemError(env, 'cron.recovery', 'WARN', e));
  await applyLiveModeDecision(env).catch(e => logSystemError(env, 'cron.live_mode', 'WARN', e));
  if (trading && m >= FO_SESSION.openMin && m <= FO_SESSION.closeMin + 5) await monitorFallback(env).catch(e => logSystemError(env, 'cron.trades', 'ERROR', e));
  await cronFundsSync(env, trading && m >= 9 * 60 && m <= FO_SESSION.closeMin).catch(e => logSystemError(env, 'cron.funds', 'WARN', e));
  const utc = new Date(scheduledTime);
  if (trading && utc.getUTCHours() === 11 && utc.getUTCMinutes() === 15) await eodReflection(env).catch(e => logSystemError(env, 'cron.eod', 'ERROR', e));
  await applyDailySchedule(env, trading, m).catch(e => logSystemError(env, 'cron.schedule', 'ERROR', e));

  const s = await env.DB.prepare('SELECT engine_running, ai_active, analysis_interval_min FROM ai_system_settings WHERE id = 1').first<{ engine_running: number; ai_active: number; analysis_interval_min: number }>();
  if (s?.ai_active && trading && m >= FO_SESSION.openMin && m <= FO_SESSION.closeMin) {
    await reviewOpenTrades(env).catch(e => logSystemError(env, 'cron.trade_review', 'ERROR', e));
  }
  if (!s?.engine_running || !s.ai_active || !trading || m < AUTO_ANALYSIS.startMin || m > AUTO_ANALYSIS.endMin) return;

  // Held while an intraday or positional trade limit is reached; runs again straight after a trade closes, otherwise
  // the interval is counted from the last run's finish time.
  const gate = await autoRunGate(env);
  if (gate.held) return;

  await runNeoOpportunity(env);

}

// Between five-minute housekeeping ticks, only inspect open positions for due/event reviews.
export async function runTradeReviewCron(env: Env, scheduledTime: number) {
  const m = istMins();
  if (m < FO_SESSION.openMin || m > FO_SESSION.closeMin || !(await isTradingDay(env))) return;
  const s = await env.DB.prepare('SELECT ai_active FROM ai_system_settings WHERE id = 1').first<{ ai_active: number }>();
  if (s?.ai_active) await reviewOpenTrades(env);
}

// Trader Neo (user decision 2026-10-28): an indication that no trade executed costs Trader Neo trust only when the AI
// direction turned out wrong. Judged after the close; each ticket is penalised at most once (ledger key in agent_state).
async function penaliseUnexecutedNeoWrongCalls(env: Env, start: string) {
  const rows = await env.DB.prepare("SELECT id FROM trade_tickets WHERE source = 'TRADER_NEO' AND created_at >= ? AND status != 'TRADED' AND direction_correct = 0")
    .bind(start).all<{ id: string }>();
  for (const r of rows.results) {
    const mark = await env.DB.prepare("INSERT OR IGNORE INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3)")
      .bind(`neo.unexecuted.${r.id}`, JSON.stringify({ ticket: r.id }), nowIso()).run();
    if (mark.meta.changes) await penaliseTraderNeo(env, `AI direction wrong and no trade executed (ticket ${r.id})`);
  }
}

// 16:45 IST: judge today's predictions against the close, expire unused tickets, summarise, store as memory.
export async function eodReflection(env: Env) {
  const date = istDateStr();
  const start = new Date(Date.parse(`${date}T00:00:00+05:30`)).toISOString();
  const close = await env.DB.prepare("SELECT close FROM hist_candles_1m WHERE symbol = 'NIFTY' AND ts >= ? ORDER BY ts DESC LIMIT 1").bind(date).first<{ close: number }>();
  if (!close) return;
  // No executed trade today → severe penalty for the system and each model that answered (suggestions blocked by the
  // rules count as no trade). Runs once per day, from this 16:45 IST job only.
  const executed = await env.DB.prepare("SELECT COUNT(*) AS n FROM paper_trades WHERE opened_at >= ? AND status != 'FAILED'").bind(start).first<{ n: number }>();
  if (!executed?.n) {
    const answered = await env.DB.prepare("SELECT DISTINCT provider_id AS id FROM ai_model_votes WHERE at >= ? AND status = 'OK'").bind(start).all<{ id: string }>();
    await applyNoTradeDayPenalty(env, date, ['SYSTEM', ...answered.results.map(r => r.id)]).catch(e => logSystemError(env, 'eod.no_trade_penalty', 'ERROR', e));
  }
  // Daily ROI rule: closed trades returning under 0.5% of their margin make a bad day (punishes models, local models and agents).
  await evaluateDailyRoi(env, date).catch(e => logSystemError(env, 'eod.daily_roi', 'ERROR', e));
  // A directional AI call with no trade executed punishes the trade agents by −2 (user decision 2026-10-26).
  await punishNoTradeWithDirection(env, date).catch(e => logSystemError(env, 'eod.no_trade_direction', 'ERROR', e));
  const tickets = (await env.DB.prepare('SELECT id, direction, spot_at_creation, status, validation_status, final_json FROM trade_tickets WHERE created_at >= ?').bind(start)
    .all<{ id: string; direction: string; spot_at_creation: number | null; status: string; validation_status: string; final_json: string }>()).results;
  let judged = 0, correct = 0;
  for (const t of tickets) {
    const sign = t.direction === 'BULLISH' ? 1 : t.direction === 'BEARISH' ? -1 : 0;
    const ok = sign && t.spot_at_creation ? ((close.close - t.spot_at_creation) * sign > 0 ? 1 : 0) : null;
    if (ok !== null) { judged++; correct += ok; }
    await env.DB.prepare(`UPDATE trade_tickets SET outcome_spot = ?, direction_correct = ?, status = CASE WHEN status = 'OPEN' THEN 'EXPIRED' ELSE status END WHERE id = ?`).bind(close.close, ok, t.id).run();
  }
  await penaliseUnexecutedNeoWrongCalls(env, start).catch(e => logSystemError(env, 'eod.neo_penalty', 'ERROR', e));
  // Each model's own direction vote (multi-model consensus), judged the same way; feeds its 30-day accuracy weight.
  // direction_correct_band is the shadow score (unvalidated, never used for weights): a move within ±band_pts counts as
  // NEUTRAL, so NEUTRAL votes are judged too and a tiny move no longer counts as a correct BULLISH/BEARISH call.
  await env.DB.prepare(`UPDATE ai_model_votes SET direction_correct = CASE
      WHEN direction = 'BULLISH' AND spot IS NOT NULL THEN (CASE WHEN ?1 > spot THEN 1 ELSE 0 END)
      WHEN direction = 'BEARISH' AND spot IS NOT NULL THEN (CASE WHEN ?1 < spot THEN 1 ELSE 0 END)
      ELSE NULL END,
    direction_correct_band = CASE
      WHEN spot IS NULL OR band_pts IS NULL OR direction IS NULL THEN NULL
      WHEN ABS(?1 - spot) <= band_pts THEN (CASE WHEN direction = 'NEUTRAL' THEN 1 ELSE 0 END)
      WHEN ?1 > spot THEN (CASE WHEN direction = 'BULLISH' THEN 1 ELSE 0 END)
      ELSE (CASE WHEN direction = 'BEARISH' THEN 1 ELSE 0 END) END
    WHERE at >= ?2 AND status = 'OK'`).bind(close.close, start).run().catch(e => logSystemError(env, 'eod.judge_votes', 'WARN', e));
  await updateModelPoints(env, date, start).catch(e => logSystemError(env, 'eod.model_points', 'ERROR', e));
  await localRetrainTrigger(env).catch(e => logSystemError(env, 'eod.local_retrain', 'ERROR', e));
  await shadowEndOfDay(env, start, new Date(Date.parse(start) + 86_400_000).toISOString(), close.close).catch(e => logSystemError(env, 'eod.local_shadow', 'ERROR', e));
  const trades = (await env.DB.prepare("SELECT venue, action, mode, pnl, result, exit_reason FROM paper_trades WHERE opened_at >= ? AND status = 'CLOSED'").bind(start)
    .all<{ venue: string; action: string; mode: string; pnl: number; result: string; exit_reason: string }>()).results;
  const pnl = Math.round(trades.reduce((a, t) => a + t.pnl, 0) * 100) / 100;
  const sys = await env.DB.prepare("SELECT multiplier, tier, win_streak, loss_streak FROM regime_state WHERE party = 'SYSTEM'").first<{ multiplier: number; tier: number; win_streak: number; loss_streak: number }>();
  const snaps = await env.DB.prepare('SELECT direction, COUNT(*) AS n FROM signal_snapshots WHERE at >= ? GROUP BY direction').bind(start).all<{ direction: string; n: number }>();
  const stats = {
    close: close.close, tickets: tickets.length, validated: tickets.filter(t => t.validation_status === 'VALIDATED').length, judged, correct,
    trades: trades.length, wins: trades.filter(t => t.result === 'WIN').length, losses: trades.filter(t => t.result === 'LOSS').length, pnl,
    engineDirections: Object.fromEntries(snaps.results.map(r => [r.direction, r.n])), system: sys,
  };
  const lines = [
    `NIFTY ${date} closed at ${close.close}.`,
    `${tickets.length} ticket(s), ${stats.validated} validated; direction calls correct ${correct}/${judged}.`,
    `${trades.length} trade(s) (${trades.filter(t => t.venue === 'LIVE').length} live, ${trades.filter(t => t.venue === 'PAPER').length} paper): ${stats.wins} win, ${stats.losses} loss, net ₹${pnl}.`,
    ...trades.map(t => `- ${t.venue} ${t.mode} ${t.action}: ${t.result} ₹${t.pnl} (${t.exit_reason})`),
    `System multiplier ${sys?.multiplier ?? 1}, tier ${sys?.tier ?? 0}, streak ${sys?.win_streak ?? 0}W/${sys?.loss_streak ?? 0}L.`,
  ];
  const summary = lines.join('\n');
  await env.DB.prepare('INSERT INTO eod_reflections (date, at, summary, stats_json) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(date) DO UPDATE SET at = ?2, summary = ?3, stats_json = ?4')
    .bind(date, nowIso(), summary, JSON.stringify(stats)).run();
  await indexReflection(env, date, summary).catch(e => logSystemError(env, 'eod.embed', 'WARN', e));
  await indexDailyContext(env, date).catch(e => logSystemError(env, 'eod.rag_context', 'WARN', e));
  await indexAgentDays(env, date).catch(e => logSystemError(env, 'eod.agent_memory', 'WARN', e));
  await saveLearningSnapshotSafe(env, date); // Daily Learning page: agent trust, multipliers and local-model metrics for today
  await evaluateImprovementsSafe(env, date); // no measured improvement or logged change → punishment for the next session
  await sendDailyLearningSummary(env, date).catch(e => logSystemError(env, 'eod.learning_telegram', 'WARN', e));
  await queueDailyDiscussion(env, date).catch(error => logSystemError(env, 'eod.collaboration', 'WARN', error));
  // The Coordinator includes learning and prediction progress in its single daily report.
}
