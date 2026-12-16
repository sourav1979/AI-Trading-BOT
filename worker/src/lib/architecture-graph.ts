// Read-only architecture graph for the Learning Graph page (3D digital twin). Pure functions: the route loads the facts
// from D1 and this module turns them into nodes and edges. Nothing here places, changes or triggers anything.
//
// Status vocabulary: RUNNING (heartbeat fresh), DEGRADED, ERROR (last run failed), OFFLINE (heartbeat stale),
// CONFIGURED (the code exists and is configured, but nothing has verified it at runtime), UNKNOWN (no evidence).
// A control is never shown as VERIFIED: nothing in this graph proves a control works.

import { PREDICTOR_ONLINE_MIN } from './forecast';

// IDLE: expected to be quiet right now (event-driven agents between analysis runs, or paper mode). Not a failure.
export type Status = 'RUNNING' | 'DEGRADED' | 'ERROR' | 'OFFLINE' | 'CONFIGURED' | 'UNKNOWN' | 'IDLE';
export type Where = 'laptop' | 'worker' | 'vps' | 'external' | 'code';
export type EdgeType = 'DATA' | 'PREDICTION' | 'APPROVED_TRADE' | 'RISK' | 'ERROR' | 'LEARNING' | 'SECURITY';

export interface Facts {
  now: string;
  daemons: { daemon: string; host: string; last_seen_at: string; status: string }[];
  agents: { agent: string; trust_score: number; state: string; generation: number; last_run_at: string | null; last_status: string | null }[];
  providers: { id: string; name: string; provider_type: string; model: string; use_analysis: number; use_refiner: number; priority: number }[];
  predictor: { updated_at: string; host: string; overall: string; lastPrediction: string | null; lastTraining: string | null;
    models: Record<string, { status: string; version: string | null; lastInference: string | null; trainedAt: string | null }> | null } | null;
  forecast: { created_at: string; valid_until: string | null } | null;
  settings: { trading_mode: string; ai_active: number } | null;
  openTrades: { venue: string; n: number }[];
  lastRun: { at: string; status: string } | null;
}

export interface GraphNode {
  id: string;
  label: string;
  layer: number;                         // 1 external … 7 infrastructure & security (AI_TRADING_AGENTS-style layering)
  group: string;                         // view filter: data, prediction, agents, trading, learning, security, infrastructure
  where: Where;
  status: Status;
  summary: string;                       // one-line function
  details: Record<string, string | number | null>;   // allowlisted fields only
  evidence: string;                      // code path that implements it
  doing: string;                         // what the data shows it doing right now, in plain words
  activity: Activity;                    // ACTIVE only when a recent timestamp in the data shows work
}

export type Activity = 'ACTIVE' | 'IDLE' | 'FAILED' | 'UNKNOWN';

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  type: EdgeType;
  readOnly: boolean;                     // false = the link can initiate an action
  evidence: string;
  health: Status;
  carries: string;                       // what actually travels along this link
  active: boolean;                       // true only when the source is ACTIVE and the link is healthy
}

const MIN = 60_000;
const age = (iso: string | null | undefined, now: number) => (iso ? now - Date.parse(iso) : Infinity);

// Pure: the status a heartbeat implies. Stale heartbeats are OFFLINE, never RUNNING.
export function daemonStatus(d: { status: string; last_seen_at: string }, nowMs: number, staleMin = 5): Status {
  if (d.status === 'ERROR') return 'ERROR';
  return age(d.last_seen_at, nowMs) <= staleMin * MIN ? 'RUNNING' : 'OFFLINE';
}

// Pure: an agent is RUNNING when its last run is within twice its schedule (plus a grace), ERROR when that run failed.
// Event-driven agents run only inside an analysis run, so a quiet period between runs is IDLE, not OFFLINE.
export const EVENT_DRIVEN_AGENTS = new Set(['data_readiness', 'prediction_refiner', 'prediction_validator']);
export function agentStatus(a: { agent?: string; last_run_at: string | null; last_status: string | null }, everyMin: number, nowMs: number): Status {
  if (!a.last_run_at) return 'UNKNOWN';
  if (a.last_status === 'ERROR') return 'ERROR';
  if (age(a.last_run_at, nowMs) <= (2 * everyMin + 5) * MIN) return 'RUNNING';
  return a.agent && EVENT_DRIVEN_AGENTS.has(a.agent) ? 'IDLE' : 'OFFLINE';
}

const SCHEDULE: Record<string, number> = { coordination_manager: 1, trader_neo: 5, funds_margin: 5 };
const agentEvery = (name: string) => SCHEDULE[name] ?? 5;

// Keys that must never reach the browser, even if a row is widened later.
const SECRET_KEY = /key|secret|token|password|totp|cookie|auth/i;
// Pure: keeps only safe, scalar detail values.
export function redact(details: Record<string, unknown>): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  for (const [k, v] of Object.entries(details)) {
    if (SECRET_KEY.test(k)) continue;
    if (v === null || typeof v === 'number' || typeof v === 'string') out[k] = typeof v === 'string' ? v.slice(0, 200) : v;
  }
  return out;
}

const daemon = (f: Facts, name: string) => f.daemons.find(d => d.daemon === name);

// Pure: what a component is doing right now, judged only from recorded timestamps and counts. A component is ACTIVE
// only when a recent record shows it working; no record means UNKNOWN, never a made-up activity.
const hhmm = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' }) : '');
export function activityOf(n: GraphNode, f: Facts, now: number): { doing: string; activity: Activity } {
  const recent = (iso: string | null | undefined, min: number) => age(iso, now) <= min * MIN;
  const act = (on: boolean, yes: string, no: string): { doing: string; activity: Activity } => (on ? { doing: yes, activity: 'ACTIVE' } : { doing: no, activity: 'IDLE' });
  if (n.status === 'ERROR') return { doing: 'failed — see details', activity: 'FAILED' };
  if (n.status === 'OFFLINE') return { doing: 'offline - no current running engine or heartbeat', activity: 'IDLE' };
  if (n.id.startsWith('agent_')) {
    const a = f.agents.find(x => `agent_${x.agent}` === n.id);
    if (!a?.last_run_at) return { doing: 'no run recorded yet', activity: 'UNKNOWN' };
    return act(recent(a.last_run_at, 2 * agentEvery(a.agent) + 5), `checking · last run ${hhmm(a.last_run_at)}`, 'waiting for next run');
  }
  const daemonUp = (name: string) => { const d = daemon(f, name); return !!d && daemonStatus(d, now) === 'RUNNING'; };
  const pipelineRecent = recent(f.lastRun?.at, 20);
  switch (n.id) {
    case 'vps_daemons': { const up = f.daemons.filter(d => daemonStatus(d, now) === 'RUNNING').length; return act(up > 0, `${up}/${f.daemons.length} daemons streaming`, 'no daemon is reporting'); }
    case 'nse_data': return act(daemonUp('atb-live'), 'live option chain via VPS feed', 'live feed silent');
    case 'news_sources': return act(daemonUp('atb-news'), 'streaming headlines', 'news daemon silent');
    case 'global_quotes': return act(daemonUp('atb-quotes'), 'scraping global quotes', 'quotes scraper silent');
    case 'broker_api': case 'gateway': {
      const live = f.openTrades.find(t => t.venue === 'LIVE')?.n ?? 0;
      return live ? { doing: `handling ${live} live position(s)`, activity: 'ACTIVE' } : act((daemonUp('broker-gateway') || daemonUp('atb-broker-gateway')), 'validating orders & funds', 'waiting for orders');
    }
    case 'worker': return { doing: 'serving API and the minute cron', activity: 'ACTIVE' };
    case 'd1': return { doing: 'storing and reading records', activity: 'ACTIVE' };
    case 'vectors': return act(pipelineRecent, 'retrieving memory for prompts', 'waiting for a prompt');
    case 'laptop_engine': {
      const p = f.predictor;
      if (recent(p?.lastTraining, 60)) return { doing: `retraining models · ${hhmm(p?.lastTraining)}`, activity: 'ACTIVE' };
      return act(recent(p?.lastPrediction, 20), `publishing forecast · ${hhmm(p?.lastPrediction)}`, 'waiting for next scheduled slot');
    }
    case 'pipeline': return act(pipelineRecent, `running consensus · last ${f.lastRun?.status ?? ''}`, 'idle until next run');
    case 'refiner': return act(pipelineRecent, 'refining the draft ticket', 'idle until a ticket exists');
    case 'validator': return act(pipelineRecent, 'checking ticket against the rules', 'idle until a ticket exists');
    case 'trader_neo': { const a = f.agents.find(x => x.agent === 'trader_neo'); return act(recent(a?.last_run_at, 10), 'scanning AI votes for an indication', 'waiting for next scan'); }
    case 'paper_engine': { const k = f.openTrades.find(t => t.venue === 'PAPER')?.n ?? 0; return act(k > 0, `${k} open paper trade(s)`, 'no open paper trades'); }
    case 'live_engine': { const k = f.openTrades.find(t => t.venue === 'LIVE')?.n ?? 0; return act(k > 0, `${k} open live trade(s)`, f.settings?.trading_mode === 'LIVE' ? 'live mode, no open trade' : 'paper mode — live off'); }
    case 'iron_condor': return { doing: 'no scanner found in code', activity: 'UNKNOWN' };
    case 'learning': return { doing: 'waiting for the 16:45 IST evaluation', activity: 'IDLE' };
    case 'security_monitor': return act(recent(f.agents.find(x => x.agent === 'security')?.last_run_at, 10), 'scanning logs and requests', 'waiting for next scan');
    case 'security_auth': case 'security_hmac': case 'security_secrets': return { doing: 'checking every request', activity: 'IDLE' };
    default: break;
  }
  if (n.id.startsWith('local_')) {
    const m = f.predictor?.models?.[n.id.slice('local_'.length)];
    if (!m) return { doing: 'no health report yet', activity: 'UNKNOWN' };
    if (recent(m.lastInference, 5)) return { doing: `predicting now · ${hhmm(m.lastInference)}`, activity: 'ACTIVE' };
    if (recent(m.trainedAt, 60)) return { doing: `trained ${hhmm(m.trainedAt)}`, activity: 'ACTIVE' };
    return { doing: 'loaded, waiting for a slot', activity: 'IDLE' };
  }
  if (n.id.startsWith('ai_')) return { doing: 'available for analysis', activity: 'IDLE' };
  return { doing: '', activity: 'UNKNOWN' };
}

// Static, code-backed topology. Each node and edge names the file that implements it.
export function buildArchitecture(f: Facts): { generatedAt: string; nodes: GraphNode[]; edges: GraphEdge[] } {
  const now = Date.parse(f.now);
  const nodes: GraphNode[] = [];
  const add = (n: Omit<GraphNode, 'doing' | 'activity'>) => { nodes.push({ ...n, doing: '', activity: 'UNKNOWN' }); };
  const daemon = (name: string) => f.daemons.find(d => d.daemon === name);
  // The broker gateway reports itself as "broker-gateway" (vps/gateway/index.mjs); PM2 names it atb-broker-gateway. Accept both.
  const gatewayDaemon = () => daemon('broker-gateway') ?? daemon('atb-broker-gateway');
  // The global quotes scraper runs every 15 minutes (vps/quotes/scraper.js), so its heartbeat can be up to 15 minutes old.
  const QUOTES_STALE_MIN = 20;
  // The news daemon polls the feeds every 15 minutes (vps/ingest/news.mjs), so the same allowance applies.
  const NEWS_STALE_MIN = 20;

  // Layer 1 — external sources
  add({ id: 'nse_data', label: 'NSE market data (MCP / Bhavcopy)', layer: 1, group: 'data', where: 'external', status: 'UNKNOWN',
    summary: 'Option chain, NIFTY spot and flow data via MCP tools and official archives (read-only).', details: {}, evidence: 'AI_TRADING_AGENTS.md §4, worker/src/routes/mcp.ts' });
  add({ id: 'broker_api', label: 'Angel One broker API', layer: 1, group: 'trading', where: 'external', status: gatewayDaemon() ? daemonStatus(gatewayDaemon()!, now) : 'UNKNOWN',
    summary: 'Orders, funds and positions. Reached only through the VPS gateway.', details: { reachedVia: 'VPS gateway' }, evidence: 'vps/gateway, worker/src/trading/live.ts' });
  add({ id: 'news_sources', label: 'News feeds', layer: 1, group: 'data', where: 'vps', status: daemon('atb-news') ? daemonStatus(daemon('atb-news')!, now, NEWS_STALE_MIN) : 'UNKNOWN',
    summary: 'Headlines collected by the VPS news daemon.', details: {}, evidence: 'vps/agents, worker/src/jobs/news.ts' });
  add({ id: 'global_quotes', label: 'Global quotes & calendar', layer: 1, group: 'data', where: 'vps', status: daemon('atb-quotes') ? daemonStatus(daemon('atb-quotes')!, now, QUOTES_STALE_MIN) : 'UNKNOWN',
    summary: 'Low-frequency global index and commodity quotes (Playwright scraper) and economic calendar.', details: {}, evidence: 'vps/quotes' });

  // Layer 2 — processing and storage
  add({ id: 'vps_daemons', label: 'VPS data daemons', layer: 2, group: 'data', where: 'vps', status: f.daemons.length ? (f.daemons.some(d => daemonStatus(d, now) === 'RUNNING') ? 'RUNNING' : 'OFFLINE') : 'UNKNOWN',
    summary: 'Live feed, backfill, news, quotes, calendar and system probe under PM2.', details: { daemons: f.daemons.length }, evidence: 'scripts/deploy-vps.mjs, vps/ecosystem.config.cjs' });
  add({ id: 'worker', label: 'Cloudflare Worker', layer: 2, group: 'infrastructure', where: 'worker', status: 'RUNNING',
    summary: 'API, cron (every minute), analysis pipeline, agents and trade records.', details: { name: 'ai-trading-bot' }, evidence: 'worker/src/index.ts' });
  add({ id: 'd1', label: 'Cloudflare D1', layer: 2, group: 'infrastructure', where: 'worker', status: 'RUNNING',
    summary: 'Market history, predictions, votes, trades, agent records and audit tables.', details: { name: 'ai-trading-db' }, evidence: 'migrations/*.sql' });
  add({ id: 'vectors', label: 'Vectorize (RAG memory)', layer: 2, group: 'data', where: 'worker', status: 'CONFIGURED',
    summary: 'News, end-of-day reflections, closed trades with outcomes, and daily global-markets and MCP summaries embedded with bge-base-en-v1.5 (768 dims) for retrieval.', details: { dims: 768 }, evidence: 'worker/src/ai/rag.ts, worker/src/ai/rag-documents.ts' });

  // Layer 3 — local quantitative and ML models
  const pm = f.predictor?.models ?? {};
  // The engine reports HEALTHY, DEGRADED or a failure state (UNHEALTHY, INVALID_OUTPUT, …). Anything but HEALTHY/DEGRADED is an error.
  const localStatus = (name: string): Status => {
    if (!f.predictor) return 'UNKNOWN';
    if (age(f.predictor.updated_at, now) > PREDICTOR_ONLINE_MIN * MIN || ['STOPPED', 'OFFLINE'].includes(f.predictor.overall)) return 'OFFLINE';
    const s = pm[name]?.status;
    if (!s) return 'UNKNOWN';
    // VALIDATING: a freshly trained artifact waiting for its first live check. It is not a failure, so it is shown as unknown.
    return s === 'HEALTHY' ? 'RUNNING' : s === 'DEGRADED' ? 'DEGRADED' : s === 'VALIDATING' ? 'UNKNOWN' : 'ERROR';
  };
  const local: [string, string, string][] = [
    ['xgboost', 'XGBoost (daily)', 'Directional probabilities from historical daily features.'],
    ['lightgbm', 'LightGBM (daily)', 'Directional probabilities from the same daily features.'],
    ['xgboost_intraday', 'XGBoost (intraday)', 'Intraday directional probabilities from 1-minute features.'],
    ['lightgbm_intraday', 'LightGBM (intraday)', 'Intraday directional probabilities from 1-minute features.'],
    ['garch', 'GARCH', 'Volatility forecast from historical returns; feeds the expected-range estimate.'],
    ['egarch', 'EGARCH', 'Asymmetric volatility forecast; feeds the expected-range estimate.'],
    ['hmm', 'HMM regimes', 'Market regime classification.'],
    ['monte_carlo', 'Monte Carlo', 'Simulated price paths giving probability bands and coverage.'],
  ];
  for (const [id, label, summary] of local) {
    add({ id: `local_${id}`, label, layer: 3, group: 'prediction', where: 'laptop', status: localStatus(id), summary,
      details: { model: id, version: pm[id]?.version ?? null, lastInference: pm[id]?.lastInference ?? null, trainedAt: pm[id]?.trainedAt ?? null }, evidence: 'models/, ai_agent/prediction_combiner.py' });
  }
  // The engine reports DEGRADED while a retrained model waits for its first live check. When every model that is not
  // HEALTHY is only VALIDATING, the engine is running normally.
  const notHealthy = Object.values(pm).filter(m => m.status !== 'HEALTHY');
  const onlyValidating = notHealthy.length > 0 && notHealthy.every(m => m.status === 'VALIDATING');
  add({ id: 'laptop_engine', label: 'Laptop prediction engine', layer: 3, group: 'prediction', where: 'laptop',
    status: !f.predictor ? 'UNKNOWN' : age(f.predictor.updated_at, now) > PREDICTOR_ONLINE_MIN * MIN || ['STOPPED', 'OFFLINE'].includes(f.predictor.overall) ? 'OFFLINE' : f.predictor.overall === 'RUNNING' || (f.predictor.overall === 'DEGRADED' && onlyValidating) ? 'RUNNING' : ['DEGRADED', 'STARTING', 'TRAINING'].includes(f.predictor.overall) ? 'DEGRADED' : 'ERROR',
    summary: 'Runs the local models, publishes forecasts, retrains on request (promotion only when a model beats production).',
    details: { host: f.predictor?.host ?? null, lastStatusAt: f.predictor?.updated_at ?? null, lastForecast: f.forecast?.created_at ?? null, forecastValidUntil: f.forecast?.valid_until ?? null },
    evidence: 'ai_agent/prediction_agent.py, worker/src/routes/predictor.ts' });

  // Layer 4 — cloud AI models
  for (const p of f.providers) {
    add({ id: `ai_${p.id}`, label: p.name, layer: 4, group: 'prediction', where: 'external', status: 'CONFIGURED',
      summary: `${p.provider_type} model ${p.model}. Configured; not runtime-verified by this view.`,
      details: { provider: p.provider_type, model: p.model, priority: p.priority, usedForAnalysis: p.use_analysis, usedForRefiner: p.use_refiner },
      evidence: 'worker/src/providers/ai.ts, worker/src/ai/router.ts' });
  }
  if (!f.providers.length) add({ id: 'ai_none', label: 'No AI provider configured', layer: 4, group: 'prediction', where: 'external', status: 'UNKNOWN', summary: 'Add a provider in Settings → AI models.', details: {}, evidence: 'worker/src/routes/ai.ts' });

  // Layer 5 — agents and coordinator
  add({ id: 'pipeline', label: 'Prediction coordinator (consensus)', layer: 5, group: 'prediction', where: 'worker', status: f.lastRun ? (f.lastRun.status === 'ERROR' ? 'ERROR' : 'RUNNING') : 'UNKNOWN',
    summary: 'Collects model votes, applies weights, runs the refiner, validates and stores the ticket.',
    details: { lastRunAt: f.lastRun?.at ?? null, lastRunStatus: f.lastRun?.status ?? null }, evidence: 'worker/src/ai/pipeline.ts, worker/src/ai/consensus.ts' });
  for (const a of f.agents) {
    add({ id: `agent_${a.agent}`, label: `${a.agent.replace(/_/g, ' ')} (v${a.generation})`, layer: 5, group: 'agents', where: 'worker',
      status: agentStatus(a, agentEvery(a.agent), now),
      summary: `Trust ${a.trust_score} (${a.state}) · v${a.generation}. Deterministic checks unless it is an AI-using agent.`,
      details: { trust: a.trust_score, state: a.state, version: `v${a.generation}`, generation: a.generation, lastRunAt: a.last_run_at, lastStatus: a.last_status },
      evidence: 'worker/src/agents' });
  }
  add({ id: 'refiner', label: 'Prediction refiner', layer: 5, group: 'prediction', where: 'worker', status: 'CONFIGURED',
    summary: 'Second model that tightens the ticket. It can never loosen risk.', details: {}, evidence: 'worker/src/ai/pipeline.ts (refiner call)' });

  // Layer 6 — trading and risk engine
  add({ id: 'validator', label: 'Ticket validator & risk rules', layer: 6, group: 'trading', where: 'worker', status: 'CONFIGURED',
    summary: 'Checks lots, stop-loss, exhaustion, premium breakeven, gap window and cutoffs before any ticket can trade.',
    details: { minLots: 5, maxLots: 50 }, evidence: 'worker/src/ai/pipeline.ts (validateTicket), worker/src/trading/rewards.ts (MIN_LOTS, HARD_MAX_LOTS)' });
  add({ id: 'iron_condor', label: 'Neutral strategy scanner', layer: 6, group: 'trading', where: 'worker', status: 'CONFIGURED',
    summary: 'Evaluates quoted iron condor, iron fly, short strangle and short straddle candidates for AI review; every ticket still passes full risk validation.', details: {}, evidence: 'worker/src/engine/neutral.ts, worker/src/engine/signals.ts' });
  add({ id: 'trader_neo', label: 'Trader Neo', layer: 6, group: 'agents', where: 'worker', status: f.agents.some(a => a.agent === 'trader_neo') ? 'CONFIGURED' : 'UNKNOWN',
    summary: 'Runs the pipeline in the direction the AI votes indicate. Paper only until the broker balance is confirmed.',
    details: { paperOnly: 1 }, evidence: 'worker/src/agents/trader-neo.ts' });
  add({ id: 'paper_engine', label: 'Paper trading', layer: 6, group: 'trading', where: 'worker', status: 'CONFIGURED',
    summary: 'Simulated fills and exits with the same rules as live.', details: { openPaper: f.openTrades.find(t => t.venue === 'PAPER')?.n ?? 0 }, evidence: 'worker/src/trading/paper.ts' });
  add({ id: 'live_engine', label: 'Live trading', layer: 6, group: 'trading', where: 'worker', status: f.settings?.trading_mode === 'LIVE' ? 'CONFIGURED' : f.settings ? 'IDLE' : 'UNKNOWN',
    summary: 'Real orders through the VPS gateway. Only when the mode is LIVE.', details: { tradingMode: f.settings?.trading_mode ?? null, openLive: f.openTrades.find(t => t.venue === 'LIVE')?.n ?? 0 },
    evidence: 'worker/src/trading/live.ts' });
  add({ id: 'gateway', label: 'VPS broker gateway', layer: 6, group: 'trading', where: 'vps', status: gatewayDaemon() ? daemonStatus(gatewayDaemon()!, now) : 'UNKNOWN',
    summary: 'The only path to the broker. Validates each order before it is sent.', details: {}, evidence: 'vps/gateway' });

  // Layer 7 — learning, security, infrastructure
  add({ id: 'learning', label: 'Learning & rewards', layer: 7, group: 'learning', where: 'worker', status: 'CONFIGURED',
    summary: 'Reward/punishment ledger, daily ROI rule and daily learning report. Evaluation and weight adjustment only; no automatic retraining of cloud models.',
    details: {}, evidence: 'worker/src/trading/rewards.ts, worker/src/trading/daily-roi.ts, worker/src/ai/daily-learning.ts' });
  add({ id: 'security_auth', label: 'Session login & Telegram OTP', layer: 7, group: 'security', where: 'worker', status: 'CONFIGURED',
    summary: 'Every /api route except the signed device and gateway routes requires a session.', details: {}, evidence: 'worker/src/routes/auth.ts, worker/src/index.ts' });
  add({ id: 'security_hmac', label: 'Signed device requests', layer: 7, group: 'security', where: 'worker', status: 'CONFIGURED',
    summary: 'The laptop engine and the VPS sign their requests with separate HMAC secrets.', details: {}, evidence: 'worker/src/lib/hmac.ts, ai_agent/worker_client.py' });
  add({ id: 'security_secrets', label: 'Encrypted secrets (AES-GCM)', layer: 7, group: 'security', where: 'worker', status: 'CONFIGURED',
    summary: 'AI, broker and MCP credentials are entered in Settings and stored encrypted in D1.', details: {}, evidence: 'AI_TRADING_AGENTS.md §2' });
  add({ id: 'security_monitor', label: 'Security & coordination agents', layer: 7, group: 'security', where: 'worker', status: 'CONFIGURED',
    summary: 'Security scans, secret-in-log checks and the coordinator’s canaries and trust scores.', details: {}, evidence: 'worker/src/agents/checks.ts, worker/src/agents/coordinator.ts' });

  // Edges (designed topology; health follows the endpoints). `carries` says what actually travels along the link.
  const edges: Omit<GraphEdge, 'active'>[] = [];
  const link = (from: string, to: string, type: EdgeType, readOnly: boolean, evidence: string, carries: string) => {
    const a = nodes.find(n => n.id === from), b = nodes.find(n => n.id === to);
    if (!a || !b || edges.some(e => e.id === `${from}->${to}`)) return;
    const bad = (s: Status) => s === 'ERROR' || s === 'OFFLINE';
    const health: Status = bad(a.status) || bad(b.status) ? (a.status === 'ERROR' || b.status === 'ERROR' ? 'ERROR' : 'OFFLINE')
      : a.status === 'UNKNOWN' || b.status === 'UNKNOWN' ? 'UNKNOWN' : 'RUNNING';
    edges.push({ id: `${from}->${to}`, from, to, type, readOnly, evidence, health, carries });
  };
  link('nse_data', 'vps_daemons', 'DATA', true, 'vps/quotes, vps/agents', 'option chain & spot ticks');
  link('broker_api', 'gateway', 'DATA', true, 'vps/gateway', 'order status, funds, positions');
  link('news_sources', 'vps_daemons', 'DATA', true, 'vps/agents', 'headlines');
  link('global_quotes', 'vps_daemons', 'DATA', true, 'vps/quotes', 'global index & commodity quotes');
  link('vps_daemons', 'd1', 'DATA', true, 'worker/src/routes/ingest.ts', 'ticks, candles, news & calendar rows');
  link('d1', 'worker', 'DATA', true, 'worker/src/lib/db.ts', 'stored market & trade records');
  link('worker', 'vectors', 'DATA', true, 'worker/src/ai/rag.ts', 'news & reflection embeddings');
  link('d1', 'laptop_engine', 'DATA', true, 'ai_agent/worker_client.py (read paths)', 'market history for features');
  link('laptop_engine', 'worker', 'PREDICTION', false, 'worker/src/routes/predictor.ts (signed)', 'forecasts, model health, metrics');
  for (const [id] of local) {
    link('laptop_engine', 'local_' + id, 'DATA', true, 'ai_agent/features.py, ai_agent/prediction_agent.py', 'synced market features for inference');
    link('local_' + id, 'laptop_engine', 'PREDICTION', true, 'ai_agent/prediction_combiner.py', id === 'hmm' ? 'market regime' : id === 'monte_carlo' ? 'simulated price distributions' : ['garch', 'egarch'].includes(id) ? 'volatility and expected range' : 'directional probabilities');
  }
  link('worker', 'pipeline', 'PREDICTION', true, 'worker/src/ai/pipeline.ts (buildContext), worker/src/lib/forecast.ts (advisoryForecast)', 'fresh local-model forecast as advisory analysis context');
  for (const p of f.providers) link(`ai_${p.id}`, 'pipeline', 'PREDICTION', true, 'worker/src/ai/pipeline.ts', 'vote: direction, lots, stop-loss, target');
  link('pipeline', 'refiner', 'PREDICTION', true, 'worker/src/ai/pipeline.ts', 'draft ticket');
  link('refiner', 'validator', 'RISK', true, 'worker/src/ai/pipeline.ts', 'refined ticket');
  link('pipeline', 'validator', 'RISK', true, 'worker/src/ai/pipeline.ts', 'consensus ticket');
  link('validator', 'paper_engine', 'APPROVED_TRADE', true, 'worker/src/trading/execute.ts', 'approved ticket (paper)');
  link('validator', 'live_engine', 'APPROVED_TRADE', true, 'worker/src/trading/execute.ts', 'approved ticket (live)');
  link('live_engine', 'gateway', 'APPROVED_TRADE', false, 'worker/src/trading/live.ts (places orders)', 'order requests');
  link('gateway', 'broker_api', 'APPROVED_TRADE', false, 'vps/gateway', 'order & funds calls');
  link('trader_neo', 'pipeline', 'PREDICTION', false, 'worker/src/agents/trader-neo.ts (starts a run)', 'run request with the indicated direction');
  link('paper_engine', 'learning', 'LEARNING', true, 'worker/src/trading/rewards.ts', 'closed paper trade results');
  link('live_engine', 'learning', 'LEARNING', true, 'worker/src/trading/rewards.ts', 'closed live trade results');
  link('learning', 'pipeline', 'LEARNING', true, 'worker/src/ai/daily-learning.ts', 'daily lessons & accuracy');
  link('security_monitor', 'worker', 'SECURITY', true, 'worker/src/agents/checks.ts', 'security findings');
  link('security_hmac', 'laptop_engine', 'SECURITY', true, 'ai_agent/worker_client.py', 'signed requests');

  // Every agent: what it reads or writes, and its reports to and trust from the Coordination Manager.
  const hub = 'agent_coordination_manager';
  for (const a of f.agents) {
    const id = `agent_${a.agent}`;
    link(id, 'd1', 'DATA', true, 'worker/src/agents/core.ts', 'heartbeat, evidence rows, findings');
    if (a.agent !== 'coordination_manager') {
      link(id, hub, 'DATA', true, 'worker/src/agents/coordinator.ts', 'heartbeat & evidence for the coordinator');
      link(hub, id, 'LEARNING', true, 'worker/src/agents/coordinator.ts', 'trust score & review decisions');
    }
  }
  const agentLink: [string, string, EdgeType, string, string][] = [
    ['system_health', 'vps_daemons', 'DATA', 'worker/src/agents/checks.ts', 'daemon heartbeats'],
    ['communication_flow', 'worker', 'DATA', 'worker/src/agents/checks.ts', 'Telegram & ingest status'],
    ['news_feed', 'news_sources', 'DATA', 'worker/src/agents/checks.ts', 'headline freshness & duplicates'],
    ['functional_checker', 'worker', 'DATA', 'worker/src/agents/checks.ts', 'endpoint health probes'],
    ['security', 'worker', 'SECURITY', 'worker/src/agents/checks.ts', 'request logs & attack probes'],
    ['execution_guardian', 'live_engine', 'RISK', 'worker/src/agents/trading-checks.ts', 'open live positions & order status'],
    ['unauthorized_trade', 'broker_api', 'RISK', 'worker/src/agents/trading-checks.ts', 'broker order book, to match unknown orders'],
    ['funds_margin', 'gateway', 'RISK', 'worker/src/agents/trading-checks.ts', 'funds & margin snapshot'],
    ['data_readiness', 'pipeline', 'RISK', 'worker/src/ai/pipeline.ts (readiness)', 'input readiness before a run'],
    ['prediction_validator', 'validator', 'RISK', 'worker/src/ai/pipeline.ts (validateTicket)', 'ticket checks & verdict'],
    ['prediction_refiner', 'refiner', 'PREDICTION', 'worker/src/ai/pipeline.ts (refiner)', 'refined ticket'],
  ];
  for (const [agent, to, type, evidence, carries] of agentLink) link(`agent_${agent}`, to, type, true, evidence, carries);

  const annotated = nodes.map(n => ({ ...n, ...activityOf(n, f, now), details: redact(n.details) }));
  const activeOf = new Map(annotated.map(n => [n.id, n.activity === 'ACTIVE']));
  return {
    generatedAt: f.now,
    nodes: annotated,
    edges: edges.map(e => {
      const advisory = e.from === 'worker' && e.to === 'pipeline';
      const consumed = !!f.forecast && age(f.lastRun?.at, now) <= 3 * MIN && Date.parse(f.forecast.created_at) <= Date.parse(f.lastRun?.at ?? '') && Date.parse(f.forecast.valid_until ?? '') > now;
      const input = e.from === 'laptop_engine' && e.to.startsWith('local_');
      return { ...e, active: !!activeOf.get(e.from) && e.health === 'RUNNING' && (!advisory || consumed) && (!input || !!activeOf.get(e.to)) };
    }),
  };
}
