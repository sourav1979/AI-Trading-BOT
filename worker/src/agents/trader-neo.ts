import type { Env } from '../env';
import { runAnalysis, type RunResult } from '../ai/pipeline';
import { localVote } from '../ai/consensus';
import { memoryLines, recallForAgent } from '../ai/agent-memory';
import { advisoryForecast } from '../lib/forecast';
import { nowIso, logOp, logSystemError } from '../lib/db';
import { sendTelegram } from '../lib/telegram';
import { autoRunGate, isTradingDay, AUTO_ANALYSIS } from '../lib/market';
import { computeSnapshot, type Snapshot, type Direction } from '../engine/signals';
import { isMarketHours, istNow, runAgent, AgentRun } from './core';

export const NEO_COOLDOWN_MIN = 5;
export const LOCAL_RETRAIN_GAP_H = 12;

export function formatNeoDirection(direction: Direction | string | null | undefined): { label: string; icon: string; text: string } {
  const d = String(direction ?? '').toUpperCase();
  if (d === 'BULLISH') return { label: 'BULLISH', icon: '🐂', text: 'Bullish (Upward Trend)' };
  if (d === 'BEARISH') return { label: 'BEARISH', icon: '🐻', text: 'Bearish (Downward Trend)' };
  return { label: 'SIDEWAYS', icon: '↔️', text: 'Sideways / Range-bound' };
}

export function buildPredictionDrivers(snap: Snapshot, forecast: any): string[] {
  const drivers: string[] = [];
  const dir = snap.direction;
  const spot = snap.spot;

  // 1. Price Action & Key Levels
  if (dir === 'BULLISH') {
    if (snap.dayHigh && spot && Math.abs(spot - snap.dayHigh) < (spot * 0.004)) {
      drivers.push(`Breakout near day high (₹${snap.dayHigh.toFixed(0)})`);
    } else if (snap.indicators?.vwap && spot && spot > snap.indicators.vwap) {
      drivers.push(`Trading above VWAP (₹${snap.indicators.vwap.toFixed(0)}) & day open`);
    } else {
      drivers.push('Holding firmly above intraday support levels');
    }
  } else if (dir === 'BEARISH') {
    if (snap.dayLow && spot && Math.abs(spot - snap.dayLow) < (spot * 0.004)) {
      drivers.push(`Breakdown near day low (₹${snap.dayLow.toFixed(0)})`);
    } else if (snap.indicators?.vwap && spot && spot < snap.indicators.vwap) {
      drivers.push(`Trading below VWAP (₹${snap.indicators.vwap.toFixed(0)}) & day open`);
    } else {
      drivers.push('Heavy overhead rejection from intraday resistance');
    }
  } else {
    const lo = snap.dayLow ? `₹${snap.dayLow.toFixed(0)}` : 'support';
    const hi = snap.dayHigh ? `₹${snap.dayHigh.toFixed(0)}` : 'resistance';
    drivers.push(`Consolidating inside range (${lo} – ${hi})`);
  }

  // 2. Trend & Momentum Indicators
  if (snap.indicators?.superTrend) {
    const stDir = snap.indicators.superTrend.direction === 'UP' ? 'UP (Bullish 🟢)' : 'DOWN (Bearish 🔴)';
    drivers.push(`SuperTrend ${stDir} at ₹${snap.indicators.superTrend.value.toFixed(0)}`);
  }
  if (snap.indicators?.macd) {
    const isBull = snap.indicators.macd.line >= snap.indicators.macd.signal;
    drivers.push(`MACD ${isBull ? 'bullish expansion' : 'bearish pressure'} (hist ${snap.indicators.macd.hist > 0 ? '+' : ''}${snap.indicators.macd.hist})`);
  }

  // 3. Option Chain & PCR
  if (snap.options?.pcr?.oi !== null && snap.options?.pcr?.oi !== undefined) {
    const pcrVal = snap.options.pcr.oi.toFixed(2);
    if (snap.options.pcr.oi > 1.15) {
      drivers.push(`Put writing dominant (PCR ${pcrVal}) — downside cushion active`);
    } else if (snap.options.pcr.oi < 0.85) {
      drivers.push(`Call writing dominant (PCR ${pcrVal}) — overhead supply capping rally`);
    } else {
      drivers.push(`Balanced Put/Call writing (PCR ${pcrVal}) — range pinning`);
    }
  }

  // 4. Sector Breadth
  if (snap.intel?.breadth?.reason) {
    drivers.push(`Heavyweights breadth: ${snap.intel.breadth.reason}`);
  }

  // 5. Local Statistical ML Model
  const localDir = localVote(forecast)?.direction;
  if (localDir) {
    const probs = forecast?.today?.probabilities;
    const probStr = probs && probs[localDir.toLowerCase()] ? ` (${Math.round(probs[localDir.toLowerCase()] * 100)}% prob)` : '';
    drivers.push(`Local ML forecast confirms ${formatNeoDirection(localDir).label}${probStr}`);
  }

  return drivers;
}

interface NeoPredictionNoticeState {
  date: string;
  direction: string;
  spot: number | null;
  last_sent_at: string;
}

export async function notifyMarketPredictionIfNeeded(env: Env, snap: Snapshot, forecast: any): Promise<boolean> {
  if (!snap.spot) return false;

  const currentFmt = formatNeoDirection(snap.direction);
  const now = nowIso();

  const row = await env.DB.prepare("SELECT value_json, updated_at FROM agent_state WHERE key = 'neo.prediction_notice'").first<{ value_json: string; updated_at: string }>();
  let lastNotice: NeoPredictionNoticeState | null = null;
  if (row?.value_json) {
    try { lastNotice = JSON.parse(row.value_json); } catch {}
  }

  const isNewDay = !lastNotice || lastNotice.date !== snap.sessionDate;
  const isDirectionShift = lastNotice && lastNotice.direction !== currentFmt.label;
  const isHourlyHeartbeat = lastNotice && (Date.now() - Date.parse(lastNotice.last_sent_at) >= 60 * 60_000);

  if (!isNewDay && !isDirectionShift && !isHourlyHeartbeat) {
    return false;
  }

  const header = isDirectionShift
    ? `🔄 Trader Neo — Market Direction Shifted: Now ${currentFmt.label} ${currentFmt.icon}`
    : isNewDay
    ? `🤖 Trader Neo — Today's Market Prediction: ${currentFmt.label} ${currentFmt.icon}`
    : `📊 Trader Neo — Market Status Update: Still ${currentFmt.label} ${currentFmt.icon}`;

  const spotText = snap.spot ? `₹${snap.spot.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : '—';
  const strategyNote = snap.direction === 'NEUTRAL'
    ? 'Sideways Market (Range-bound): Neutral strategies / stand aside to protect capital'
    : (snap.recommendation?.action ? `Active setup: ${snap.recommendation.action.replace(/_/g, ' ')}` : 'Directional Opportunity');

  const sessionDate = snap.sessionDate ?? now.slice(0, 10);
  const drivers = buildPredictionDrivers(snap, forecast);
  const driversBlock = drivers.length ? `\n🔍 Why This Prediction? (Key Drivers)\n` + drivers.map(d => `• ${d}`).join('\n') + `\n` : '';

  const message = `${header}\n\n` +
    `🎯 Predicted Stance: ${currentFmt.text} ${currentFmt.icon}\n` +
    `📅 Trading Session: ${sessionDate}\n` +
    `💰 NIFTY Spot: ${spotText}\n` +
    driversBlock +
    `\n💡 Strategy Focus:\n${strategyNote}`;

  await sendTelegram(env, message).catch(e => logSystemError(env, 'neo.telegram_stance', 'WARN', e));

  const statePayload: NeoPredictionNoticeState = {
    date: sessionDate,
    direction: currentFmt.label,
    spot: snap.spot,
    last_sent_at: now,
  };
  await env.DB.prepare(`INSERT INTO agent_state (key, value_json, updated_at) VALUES ('neo.prediction_notice', ?1, ?2)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
    .bind(JSON.stringify(statePayload), now).run();

  return true;
}

export async function notifyOpportunityPrediction(env: Env, snap: Snapshot, result: RunResult): Promise<void> {
  if (!result.runId) return;

  if (result.status === 'NO_TRADE') {
    const text = `⚡ Trader Neo — AI Consensus Prediction\n\n` +
      `🎯 Predicted Direction: SIDEWAYS / NO TRADE ↔️\n` +
      `📝 Multi-model AI consensus determined no clear directional edge or risk/reward is unfavorable in the current range.\n` +
      `Detail: ${(result.detail || 'Standing aside to preserve capital').slice(0, 300)}`;
    await sendTelegram(env, text).catch(e => logSystemError(env, 'neo.telegram_notrade', 'WARN', e));
    return;
  }

  const ticketRow = await env.DB.prepare(
    "SELECT direction, final_json, consensus_json, validation_status, status FROM trade_tickets WHERE run_id = ? ORDER BY created_at DESC LIMIT 1"
  ).bind(result.runId).first<{ direction: string; final_json: string; consensus_json: string | null; validation_status: string; status: string }>();

  if (!ticketRow) return;

  try {
    const ticket = JSON.parse(ticketRow.final_json);
    const consensus = ticketRow.consensus_json ? JSON.parse(ticketRow.consensus_json) : null;
    const fmt = formatNeoDirection(ticket.direction);
    const legsText = Array.isArray(ticket.legs) && ticket.legs.length > 0
      ? ticket.legs.map((l: any) => `${l.side} ${l.strike}${l.option_type}`).join(' / ')
      : 'None';

    const text = `⚡ Trader Neo — AI Opportunity Prediction\n\n` +
      `🎯 Predicted Market Direction: ${fmt.text} ${fmt.icon}\n` +
      `🗳️ AI Consensus: ${consensus?.sharePct ?? 100}% majority vote\n` +
      `💡 Strategy: ${ticket.action?.replace(/_/g, ' ') || 'None'}\n` +
      `🦵 Proposed Legs: ${legsText}\n` +
      (ticket.entry !== undefined ? `💵 Net Entry: ${ticket.entry} | SL: ${ticket.stop_loss} | Target: ${ticket.target}\n` : '') +
      (ticket.lots ? `📦 Lots: ${ticket.lots} (${ticket.trade_type ?? 'INTRADAY'})\n` : '') +
      `📝 Rationale: ${(ticket.rationale || 'None').slice(0, 300)}\n` +
      `⚡ Status: ${ticketRow.validation_status} (${ticketRow.status})`;

    await sendTelegram(env, text).catch(e => logSystemError(env, 'neo.telegram_opp', 'WARN', e));
  } catch (e) {
    await logSystemError(env, 'neo.telegram_opp_format', 'WARN', e);
  }
}

export function neoOpportunity(snap: Snapshot, localDirection: string | null) {
  const chainAge = snap.options.chainAt ? (Date.now() - Date.parse(snap.options.chainAt)) / 60_000 : Infinity;
  if (!snap.live || !snap.spot || !Number.isFinite(chainAge) || chainAge < -1 || chainAge > 3) return null;
  if (snap.blocks.length || snap.recommendation.action === 'NO_TRADE') return null;
  if (snap.direction === 'NEUTRAL' && snap.intradayEntryOpen === false) return null;
  if (localDirection && localDirection !== 'NEUTRAL' && localDirection !== snap.direction) return null;
  return JSON.stringify([snap.sessionDate, snap.direction, snap.recommendation.action,
    Math.round(snap.spot / 25), localDirection, snap.gap.state,
    snap.options.ivPercentile === null ? null : Math.floor(snap.options.ivPercentile / 10),
    snap.options.expiry, snap.recommendation.legs?.map(leg => [leg.side, leg.option_type, leg.strike])]);
}

export async function runNeoOpportunity(env: Env) {
  await runAgent(env, 'trader_neo', 1, traderNeo);
}

export async function traderNeo(run: AgentRun) {
  const { env } = run;
  const settings = await env.DB.prepare('SELECT engine_running, ai_active FROM ai_system_settings WHERE id = 1').first<{ engine_running: number; ai_active: number }>();
  const time = istNow();
  const minute = time.getUTCHours() * 60 + time.getUTCMinutes();
  // The gate check is a real check, recorded on every run: an idle minute is not zero work (the Coordination Manager
  // punishes a zero-check evidence row as faking work).
  run.check('trading gates: engine, AI, market session and trading day');
  if (!settings?.engine_running || !settings.ai_active || !isMarketHours() || minute < AUTO_ANALYSIS.startMin || minute > AUTO_ANALYSIS.endMin || !(await isTradingDay(env))) return;
  if ((await autoRunGate(env)).held) return;
  await requestLocalRetrainIfNeeded(run);
  const [snap, forecast, blockers] = await Promise.all([
    computeSnapshot(env), advisoryForecast(env),
    env.DB.prepare("SELECT agent, title FROM agent_findings WHERE resolved_at IS NULL AND severity = 'CRITICAL' AND is_canary = 0 LIMIT 20").all<{ agent: string; title: string }>(),
  ]);

  // Market prediction notice: notify Telegram on session start, on direction change (Bullish, Bearish, or Sideways), or on hourly heartbeat
  const notified = await notifyMarketPredictionIfNeeded(env, snap, forecast).catch(() => false);
  run.check('market stance prediction evaluation', notified ? 1 : 0);

  const fingerprint = neoOpportunity(snap, localVote(forecast)?.direction ?? null);
  run.input({ fingerprint, blockers: blockers.results });
  run.check('fresh market opportunity and peer-agent safety findings');
  if (!fingerprint || blockers.results.length) return;
  const now = nowIso();
  const activeSince = new Date(Date.now() - 15 * 60_000).toISOString();
  if (await env.DB.prepare("SELECT 1 FROM ai_analysis_runs WHERE status = 'RUNNING' AND at >= ? LIMIT 1").bind(activeSince).first()) return;
  const cooldown = new Date(Date.now() - NEO_COOLDOWN_MIN * 60_000).toISOString();
  const lease = await env.DB.prepare(`INSERT INTO agent_state (key, value_json, updated_at) VALUES ('neo.opportunity', ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
    WHERE agent_state.updated_at < ? AND (agent_state.value_json != excluded.value_json OR agent_state.updated_at < ?)
    RETURNING key`).bind(JSON.stringify(fingerprint), now, cooldown, new Date(Date.now() - 30 * 60_000).toISOString()).first();
  await logOp(env, { table: 'agent_state', op: 'UPSERT', count: lease ? 1 : 0, status: 'SUCCESS', source: 'neo.opportunity', reason: 'Atomic opportunity claim; unchanged evidence waits 30 minutes, changed evidence at least five minutes' });
  if (!lease) return;
  // Recall: the closed trades, market context and this agent's own lessons most like this opportunity. Shown to the
  // analysis, and recorded in the run so the evidence shows what was recalled.
  const recalled = await recallForAgent(env, 'trader_neo', `NIFTY ${snap.direction} ${snap.macro?.label ?? 'unknown'}, indicated ${localVote(forecast)?.direction ?? 'none'}`, 4);
  run.check('memory recall', recalled.length);
  run.input({ recalled: recalled.map(m => (m.outcome ? `${m.kind}:${m.outcome}` : m.kind)) });
  const result = await runAnalysis(env, 'TRADER_NEO', { source: 'TRADER_NEO', memory: memoryLines(recalled) });
  run.check(`Opportunity consensus: ${result.status}`);
  run.input({ runId: result.runId, status: result.status, tradeId: result.tradeId ?? null });

  // Send AI opportunity prediction consensus to Telegram
  await notifyOpportunityPrediction(env, snap, result).catch(() => {});

  if (result.status === 'AI_UNAVAILABLE' || result.status === 'ERROR') {
    await env.DB.prepare("UPDATE agent_state SET value_json = ? WHERE key = 'neo.opportunity' AND updated_at = ?").bind(JSON.stringify('retry failed opportunity'), now).run();
    await logOp(env, { table: 'agent_state', op: 'UPDATE', count: 1, status: 'SUCCESS', source: 'neo.retry', reason: 'Failed provider cycle may retry after cooldown' });
  }
}

// ---- Local models: ask the laptop engine to retrain when no horizon is reliable ----
async function requestLocalRetrainIfNeeded(run: AgentRun) {
  const { env } = run;
  const forecast = await advisoryForecast(env);
  run.check('local models: forecast reliability');
  if (localVote(forecast)) return;                       // a reliable horizon exists; nothing to do
  const pending = await env.DB.prepare("SELECT 1 FROM agent_state WHERE key = 'local.retrain_request'").first();
  const last = await env.DB.prepare("SELECT value_json FROM agent_state WHERE key = 'local.retrain_last'").first<{ value_json: string }>();
  const gapOk = !last || Date.now() - Date.parse(JSON.parse(last.value_json)) > LOCAL_RETRAIN_GAP_H * 3600_000;
  if (pending || !gapOk) return;
  const at = nowIso();
  await env.DB.batch([
    env.DB.prepare("INSERT INTO agent_state (key, value_json, updated_at) VALUES ('local.retrain_request', ?1, ?2) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at")
      .bind(JSON.stringify({ requestedAt: at, reason: 'no reliable local horizon', by: 'trader_neo' }), at),
    env.DB.prepare("INSERT INTO agent_state (key, value_json, updated_at) VALUES ('local.retrain_last', ?1, ?2) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at")
      .bind(JSON.stringify(at), at),
  ]);
  await logOp(env, { table: 'agent_state', op: 'BATCH', count: 2, status: 'SUCCESS', source: 'neo.local_retrain', reason: 'Request baseline-tested retraining; no automatic code changes' });
  run.check('local models: retraining requested from the laptop engine');
}
