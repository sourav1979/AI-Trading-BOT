// Live Analysis, AI Suggestion, Learning Graph and AI Chat endpoints.
import { Hono } from 'hono';
import type { AppContext } from '../env';
import { istDate } from '../lib/market';
import { randomId } from '../lib/crypto';
import { agentTrends, type EventRow, type HistoryRow } from '../lib/agent-trends';
import { computeSnapshot } from '../engine/signals';
import { chartData, isTimeframe, multiTimeframe, toTime } from '../engine/chart';
import { freshTick, tickAgeSec } from '../lib/live-tick';
import { executionMode, revalidateForExecute, runAnalysis } from '../ai/pipeline';
import { ragStatus, recentHeadlines, retrieve } from '../ai/rag';
import { route } from '../ai/router';
import { dailyLearningReport } from '../ai/daily-learning';
import { indexKnowledge } from '../ai/knowledge';
import { nowIso, readJson, write } from '../lib/db';
import { COMPONENTS, NO_IMPROVEMENT } from '../ai/improvement';
import { istDateStr } from '../engine/signals';
import { advisoryForecast } from '../lib/forecast';
import { closeTrade, executeTicket } from '../trading/execute';
import { preTradeChecks, tradingMode } from '../trading/trades';

const analysis = new Hono<AppContext>();
const parse = <T>(s: string | null) => (s ? (JSON.parse(s) as T) : null);

// Computed on demand from the latest data (nothing is written).
analysis.get('/snapshot', async c => c.json({ snapshot: await computeSnapshot(c.env) }));

// Latest NIFTY tick for the chart's live candle (polled every ~3 s while the market is open; no D1 read).
analysis.get('/tick', async c => {
  const t = await freshTick(c.env, 'NIFTY');
  if (!t) return c.json({ tick: null });
  return c.json({ tick: { ltp: t.ltp, receivedAt: t.receivedAt, ageSec: Math.round(tickAgeSec(t)), minute: t.minute ? { ...t.minute, t: toTime(t.minute.ts) } : null, day: t.day } });
});

// NIFTY candlestick chart with indicators for one timeframe (5m … 5Y), from the broker feed's candles in D1.
analysis.get('/chart', async c => {
  const tf = c.req.query('tf') ?? '15m';
  if (!isTimeframe(tf)) return c.json({ error: 'tf must be one of 5m, 15m, 30m, 1h, 1D, 1W, 1M, 3M, 6M, 1Y, 5Y' }, 400);
  return c.json(await chartData(c.env, tf));
});

// "Run analysis now": a full prediction cycle on request. Needs a tested model; works even while the scheduler is stopped.
analysis.post('/run', async c => {
  const tested = await c.env.DB.prepare("SELECT 1 FROM ai_providers WHERE enabled = 1 AND last_test_status = 'PASS' LIMIT 1").first();
  if (!tested) return c.json({ error: 'Add an AI model and pass its Test first (Settings → AI).' }, 409);
  return c.json(await runAnalysis(c.env, 'MANUAL'));
});

analysis.get('/runs', async c => {
  const rows = await c.env.DB.prepare(`SELECT r.*, p.name AS predictor_name, f.name AS refiner_name FROM ai_analysis_runs r
    LEFT JOIN ai_providers p ON p.id = r.predictor_id LEFT JOIN ai_providers f ON f.id = r.refiner_id ORDER BY r.at DESC LIMIT 30`).all();
  return c.json({ runs: rows.results, nextRunAt: null, orchestration: 'OPPORTUNITY' });
});

analysis.get('/tickets', async c => {
  const rows = await c.env.DB.prepare(`SELECT t.*, p.name AS predictor_name, f.name AS refiner_name FROM trade_tickets t
    LEFT JOIN ai_providers p ON p.id = t.predictor_id LEFT JOIN ai_providers f ON f.id = t.refiner_id ORDER BY t.created_at DESC LIMIT 30`).all<Record<string, any>>();
  return c.json({
    tickets: rows.results.map(t => ({ ...t, original: parse(t.original_json), refined: parse(t.refined_json), final: parse(t.final_json), validation: parse(t.validation_json), consensus: parse(t.consensus_json),
      original_json: undefined, refined_json: undefined, final_json: undefined, validation_json: undefined, consensus_json: undefined })),
    executionMode: await executionMode(c.env),
  });
});

analysis.get('/trades', async c => {
  const rows = await c.env.DB.prepare("SELECT * FROM paper_trades WHERE status = 'OPEN' ORDER BY opened_at DESC").all<Record<string, any>>();
  const pre = await preTradeChecks(c.env, 'AUTO');
  return c.json({ trades: rows.results.map(t => ({ ...t, legs: JSON.parse(t.legs_json), legs_json: undefined })), autoTradeBlockers: pre.failures, tradingMode: await tradingMode(c.env), executionMode: await executionMode(c.env) });
});

// Manual mode: the user executes the current validated suggestion. It is re-checked against live prices first and
// then opened like an AI trade (Paper/Live switch, lot caps, SL/target/trailing, managed by the review agent).
analysis.post('/tickets/:id/execute', async c => {
  if ((await executionMode(c.env)) !== 'MANUAL') return c.json({ error: 'Execution is fully automatic (AI only) — switch to Manual in Settings → AI to execute tickets yourself.' }, 409);
  const t = await c.env.DB.prepare('SELECT * FROM trade_tickets WHERE id = ?').bind(c.req.param('id')).first<Record<string, any>>();
  if (!t) return c.json({ error: 'Ticket not found' }, 404);
  if (t.status !== 'OPEN' || t.validation_status !== 'VALIDATED') return c.json({ error: `This ticket is ${t.status === 'EXPIRED' ? 'expired — a newer analysis replaced it' : t.status.toLowerCase()}; only the current validated suggestion can be executed.` }, 409);
  const re = await revalidateForExecute(c.env, t as any);
  if (!re.ok) return c.json({ error: `The ticket no longer passes the checks at current prices: ${re.checks.filter(x => !x.ok).map(x => `${x.check}: ${x.detail}`).join(' | ')}`, checks: re.checks }, 409);
  try {
    const r = await executeTicket(c.env, t.id, 'MANUAL');
    return c.json({ ...r, recheck: re.checks });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 409);
  }
});

// Emergency close (the only manual trade action left): trades are opened and adjusted by the AI only.
analysis.post('/trades/:id/close', async c => {
  try { return c.json(await closeTrade(c.env, c.req.param('id'), 'MANUAL')); } catch (e) { return c.json({ error: (e as Error).message }, 409); }
});

// Loads our study notes into the RAG store (idempotent). Session-protected like every /api route.
analysis.post('/knowledge/index', async c => c.json(await indexKnowledge(c.env)));

analysis.get('/learning', async c => {
  const DB = c.env.DB;
  const since90 = new Date(Date.now() - 90 * 86_400_000).toISOString();
  const [regime, ledger, reflections, accuracy, byModel, agentHistory, trustEvents] = await Promise.all([
    DB.prepare('SELECT r.*, p.name FROM regime_state r LEFT JOIN ai_providers p ON p.id = r.party ORDER BY r.party').all(),
    DB.prepare('SELECT l.*, p.name FROM reward_ledger l LEFT JOIN ai_providers p ON p.id = l.party ORDER BY l.id DESC LIMIT 100').all(),
    DB.prepare('SELECT date, summary, stats_json FROM eod_reflections ORDER BY date DESC LIMIT 30').all(),
    DB.prepare('SELECT COUNT(*) AS judged, COALESCE(SUM(direction_correct), 0) AS correct FROM trade_tickets WHERE direction_correct IS NOT NULL').first(),
    DB.prepare(`SELECT p.name, COUNT(*) AS judged, COALESCE(SUM(t.direction_correct), 0) AS correct FROM trade_tickets t JOIN ai_providers p ON p.id = t.predictor_id
      WHERE t.direction_correct IS NOT NULL GROUP BY p.name`).all(),
    DB.prepare("SELECT date, agent, trust_score, rewards, punishments, generation FROM agent_score_history WHERE date >= date('now', '-90 days') ORDER BY date, agent").all<HistoryRow>(),
    // Every real trust change recorded by the lifecycle job (warnings, upgrades, kills): the past values between daily snapshots.
    DB.prepare('SELECT agent, event, trust_before, trust_after, at FROM agent_lifecycle WHERE at >= ? ORDER BY at').bind(since90).all<EventRow>(),
  ]);
  return c.json({ regime: regime.results, ledger: ledger.results, reflections: reflections.results, accuracy, accuracyByModel: byModel.results, agentHistory: agentHistory.results,
    trustEvents: trustEvents.results, agentTrends: agentTrends(agentHistory.results, trustEvents.results, Date.now()) });
});

// Daily Learning page: per IST day, what the agents, AI models and local models learned, the suggestions and trades,
// and the improvements against the history (the last `days` days, newest first).
analysis.get('/daily-learning', async c => {
  const days = Math.min(90, Math.max(1, Number(c.req.query('days')) || 30));
  return c.json(await dailyLearningReport(c.env, days));
});

// Log a change made today for a component (counts as that component's improvement for the day's check).
analysis.post('/improvements', async c => {
  const b = await readJson<{ component: string; detail: string }>(c.req);
  const component = String(b.component ?? '');
  const detail = String(b.detail ?? '').trim().slice(0, 300);
  if (!(COMPONENTS as readonly string[]).includes(component)) return c.json({ error: 'unknown component' }, 400);
  if (!detail || detail === NO_IMPROVEMENT) return c.json({ error: 'detail is required' }, 400);
  const day = istDateStr();
  await write(c.env, { table: 'improvement_log', op: 'INSERT', source: 'api.improvements' },
    c.env.DB.prepare('INSERT OR IGNORE INTO improvement_log (day, component, detail, at) VALUES (?1, ?2, ?3, ?4)').bind(day, component, detail, nowIso()));
  return c.json({ ok: true, day });
});

// AI Chat: read-only assistant with the live snapshot, recent tickets/trades and RAG memory as context.
analysis.post('/chat', async c => {
  const b = await readJson<{ session_id: string; message: string }>(c.req);
  const message = String(b.message ?? '').trim().slice(0, 4000);
  if (!message) return c.json({ error: 'message is required' }, 400);
  const sessionId = /^[\w-]{6,64}$/.test(b.session_id ?? '') ? b.session_id! : randomId('chat');
  const history = (await c.env.DB.prepare('SELECT role, content FROM chat_messages WHERE session_id = ? ORDER BY id DESC LIMIT 12').bind(sessionId).all<{ role: 'user' | 'assistant'; content: string }>()).results.reverse();
  const [snap, memory, headlines, tickets, trades, localForecast, chart, rag] = await Promise.all([
    computeSnapshot(c.env).catch(() => null),
    retrieve(c.env, message, 6),
    recentHeadlines(c.env, 8),
    c.env.DB.prepare('SELECT created_at, status, validation_status, final_json FROM trade_tickets ORDER BY created_at DESC LIMIT 3').all(),
    c.env.DB.prepare('SELECT opened_at, venue, action, status, entry_net, last_mark, pnl, result FROM paper_trades ORDER BY opened_at DESC LIMIT 5').all(),
    advisoryForecast(c.env),
    multiTimeframe(c.env).catch(() => null),
    ragStatus(c.env).catch(() => null),
  ]);
  const context = { snapshot: snap, multiTimeframeChart: chart, headlines: headlines.map(h => `${h.title} (${h.source})`), memory: memory.map(m => `[${m.kind} ${m.date?.slice(0, 10) ?? ''}] ${m.text}`), recentTickets: tickets.results, paperTrades: trades.results, localModelForecast: localForecast, dataStores: rag };
  try {
    const res = await route(c.env, 'chat', 'CHAT', {
      system: `You are the AI chat assistant of an intraday NIFTY options trading system. Answer from the live data below; say plainly when something isn't in the data. The dataStores section describes the RAG memory: the embedding model, what is indexed (news, reflections, closed trades with outcomes, daily global-markets and MCP summaries), where retrieved memory is used, and the vector index; use it for questions about RAG, vector memory, data sources and how the AI learns from past results. You are read-only: you cannot place, modify or cancel orders — trades only happen through validated tickets. Keep answers concise. Live data (JSON):\n${JSON.stringify(context)}`,
      messages: [...history, { role: 'user', content: message }],
      maxTokens: 1500,
    });
    await c.env.DB.batch([
      c.env.DB.prepare("INSERT INTO chat_messages (session_id, role, content) VALUES (?, 'user', ?)").bind(sessionId, message),
      c.env.DB.prepare("INSERT INTO chat_messages (session_id, role, content, provider_id) VALUES (?, 'assistant', ?, ?)").bind(sessionId, res.text, res.providerId),
    ]);
    return c.json({ session_id: sessionId, reply: res.text, model: res.providerName });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 502);
  }
});

export default analysis;
