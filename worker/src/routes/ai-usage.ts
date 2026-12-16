// AI Usage page: tokens per API-connected AI model (Anthropic, Gemini, OpenAI-compatible, custom HTTP) per analysis
// run and per trade, totals, estimated cost from the user's prices, and exhausted / revive status. The laptop's local
// ML models and the deterministic engine/agents make no token-billed calls, so they never appear here. Decision models
// (Jev) report their exact cost (usage.cost, USD), which is used instead of the price-based estimate.
import { Hono } from 'hono';
import type { AppContext } from '../env';
import { isDecisionModel } from '../providers/ai';

const usage = new Hono<AppContext>();

interface Price { price_in_per_m: number | null; price_out_per_m: number | null; price_currency: string }
const r2 = (v: number) => Math.round(v * 100) / 100;
const cost = (p: Price | undefined, inTok: number, outTok: number) =>
  p && (p.price_in_per_m !== null || p.price_out_per_m !== null) ? r2(((p.price_in_per_m ?? 0) * inTok + (p.price_out_per_m ?? 0) * outTok) / 1e6) : null;
const istDayStartIso = (daysAgo = 0) => {
  const ist = new Date(Date.now() + 5.5 * 3600_000);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate() - daysAgo) - 5.5 * 3600_000).toISOString();
};

usage.get('/', async c => {
  const DB = c.env.DB;
  const since30 = istDayStartIso(29);
  type Agg = { provider_id: string; calls: number; errors: number; in_tok: number; out_tok: number; reported: number | null };
  const agg = (where: string, ...binds: unknown[]) => DB.prepare(`SELECT provider_id, COUNT(*) AS calls, SUM(status = 'ERROR') AS errors,
    COALESCE(SUM(input_tokens), 0) AS in_tok, COALESCE(SUM(output_tokens), 0) AS out_tok, SUM(cost_usd) AS reported FROM ai_usage_log WHERE ${where} GROUP BY provider_id`).bind(...binds).all<Agg>();

  const [providers, today, d7, d30, byPurpose, daily, runRows, runUsage, tradeUsage] = await Promise.all([
    DB.prepare(`SELECT id, name, provider_type, model, enabled, last_test_status, daily_call_budget, daily_token_budget, price_in_per_m, price_out_per_m, price_currency,
      exhausted_kind, exhausted_at, exhausted_detail, revive_at, revive_basis, next_check_at FROM ai_providers ORDER BY priority, created_at`).all<Record<string, any> & Price & { id: string }>(),
    agg('at >= ?', istDayStartIso(0)),
    agg('at >= ?', istDayStartIso(6)),
    agg('at >= ?', since30),
    DB.prepare(`SELECT provider_id, purpose, COUNT(*) AS calls, COALESCE(SUM(input_tokens), 0) AS in_tok, COALESCE(SUM(output_tokens), 0) AS out_tok, SUM(cost_usd) AS reported
      FROM ai_usage_log WHERE at >= ? GROUP BY provider_id, purpose`).bind(since30).all<{ provider_id: string; purpose: string; calls: number; in_tok: number; out_tok: number; reported: number | null }>(),
    // IST calendar days.
    DB.prepare(`SELECT substr(datetime(at, '+330 minutes'), 1, 10) AS day, provider_id, COALESCE(SUM(input_tokens), 0) AS in_tok, COALESCE(SUM(output_tokens), 0) AS out_tok, SUM(cost_usd) AS reported
      FROM ai_usage_log WHERE at >= ? GROUP BY day, provider_id ORDER BY day`).bind(since30).all<{ day: string; provider_id: string; in_tok: number; out_tok: number; reported: number | null }>(),
    DB.prepare('SELECT id, at, trigger, status, detail, tokens FROM ai_analysis_runs ORDER BY at DESC LIMIT 40').all<{ id: string; at: string; trigger: string; status: string; detail: string | null; tokens: number }>(),
    DB.prepare(`SELECT run_id, provider_id, purpose, COUNT(*) AS calls, SUM(status = 'ERROR') AS errors, COALESCE(SUM(input_tokens), 0) AS in_tok, COALESCE(SUM(output_tokens), 0) AS out_tok, SUM(cost_usd) AS reported
      FROM ai_usage_log WHERE run_id IS NOT NULL AND at >= ? GROUP BY run_id, provider_id, purpose`).bind(since30).all<{ run_id: string; provider_id: string; purpose: string; calls: number; errors: number; in_tok: number; out_tok: number; reported: number | null }>(),
    DB.prepare(`SELECT trade_id, provider_id, COUNT(*) AS calls, SUM(status = 'ERROR') AS errors, COALESCE(SUM(input_tokens), 0) AS in_tok, COALESCE(SUM(output_tokens), 0) AS out_tok, SUM(cost_usd) AS reported
      FROM ai_usage_log WHERE trade_id IS NOT NULL AND at >= ? GROUP BY trade_id, provider_id`).bind(since30).all<{ trade_id: string; provider_id: string; calls: number; errors: number; in_tok: number; out_tok: number; reported: number | null }>(),
  ]);

  const price = new Map(providers.results.map(p => [p.id, p]));
  const name = (id: string) => price.get(id)?.name ?? `${id} (deleted)`;
  const money = (id: string, i: number, o: number) => cost(price.get(id), i, o);
  const total = (rows: Agg[], id: string) => {
    const r = rows.find(x => x.provider_id === id);
    return r ? { calls: r.calls, errors: r.errors, inTok: r.in_tok, outTok: r.out_tok, cost: r.reported ?? money(id, r.in_tok, r.out_tok) } : { calls: 0, errors: 0, inTok: 0, outTok: 0, cost: money(id, 0, 0) };
  };

  // Trades: the analysis run that created the ticket (prediction + refiner) plus the review agent's decisions.
  const tradeIds = [...new Set(tradeUsage.results.map(t => t.trade_id))].slice(0, 90);   // D1 bind-parameter limit
  const trades = (await DB.prepare(`SELECT p.id, p.opened_at, p.closed_at, p.venue, p.mode, p.action, p.status, p.pnl, t.run_id FROM paper_trades p LEFT JOIN trade_tickets t ON t.id = p.ticket_id
    WHERE p.opened_at >= ? ${tradeIds.length ? `OR p.id IN (${tradeIds.map(() => '?').join(',')})` : ''} ORDER BY p.opened_at DESC LIMIT 40`).bind(since30, ...tradeIds)
    .all<{ id: string; opened_at: string; closed_at: string | null; venue: string; mode: string; action: string; status: string; pnl: number | null; run_id: string | null }>()).results;

  const line = (r: { provider_id: string; calls: number; errors?: number; in_tok: number; out_tok: number; purpose?: string; reported: number | null }) =>
    ({ providerId: r.provider_id, name: name(r.provider_id), purpose: r.purpose, calls: r.calls, errors: r.errors ?? 0, inTok: r.in_tok, outTok: r.out_tok, cost: r.reported ?? money(r.provider_id, r.in_tok, r.out_tok) });

  // Agents: which model each agent used in discussions (token counts from the hub's own requests), and what it has learned
  // (lessons kept, improvement proposals it made and their outcome) with its current trust and generation.
  const [scorecards, hubUse, memories, lessons, proposals] = await Promise.all([
    DB.prepare('SELECT agent, trust_score, generation, state FROM agent_scorecards ORDER BY agent').all<{ agent: string; trust_score: number; generation: number; state: string }>(),
    DB.prepare(`SELECT agent, provider_id, provider, COUNT(*) AS calls, SUM(status = 'FAILED') AS failed, COALESCE(SUM(input_tokens), 0) AS in_tok, COALESCE(SUM(output_tokens), 0) AS out_tok
      FROM agent_model_requests WHERE at >= ? GROUP BY agent, provider_id`).bind(since30).all<{ agent: string; provider_id: string; provider: string; calls: number; failed: number; in_tok: number; out_tok: number }>(),
    DB.prepare('SELECT agent, COUNT(*) AS n FROM agent_learning_memory GROUP BY agent').all<{ agent: string; n: number }>(),
    DB.prepare('SELECT m.agent, m.lesson FROM agent_learning_memory m WHERE m.at = (SELECT MAX(x.at) FROM agent_learning_memory x WHERE x.agent = m.agent)').all<{ agent: string; lesson: string }>(),
    DB.prepare("SELECT proposing_agent AS agent, COUNT(*) AS total, SUM(status IN ('APPROVED_FOR_IMPLEMENTATION', 'MONITORING')) AS accepted FROM agent_improvement_proposals GROUP BY proposing_agent").all<{ agent: string; total: number; accepted: number }>(),
  ]);
  const agents = scorecards.results.map(a => ({
    agent: a.agent, trust: a.trust_score, generation: a.generation, state: a.state,
    discussion: hubUse.results.filter(h => h.agent === a.agent).map(h => ({ providerId: h.provider_id, name: name(h.provider_id) === `${h.provider_id} (deleted)` ? h.provider : name(h.provider_id), calls: h.calls, failed: h.failed ?? 0, inTok: h.in_tok, outTok: h.out_tok })),
    knowledge: {
      lessons: memories.results.find(m => m.agent === a.agent)?.n ?? 0,
      latestLesson: lessons.results.find(l => l.agent === a.agent)?.lesson ?? null,
      proposals: proposals.results.find(p => p.agent === a.agent)?.total ?? 0,
      accepted: proposals.results.find(p => p.agent === a.agent)?.accepted ?? 0,
    },
  }));

  return c.json({
    generatedAt: new Date().toISOString(),
    agents,
    models: providers.results.map(p => ({
      id: p.id, name: p.name, providerType: p.provider_type, model: p.model, enabled: !!p.enabled, tested: p.last_test_status === 'PASS', decisionModel: isDecisionModel(p.model),
      budgets: { calls: p.daily_call_budget, tokens: p.daily_token_budget }, price: { in: p.price_in_per_m, out: p.price_out_per_m, currency: p.price_currency },
      exhausted: p.exhausted_kind ? { kind: p.exhausted_kind, since: p.exhausted_at, detail: p.exhausted_detail, reviveAt: p.revive_at, basis: p.revive_basis, nextCheckAt: p.next_check_at } : null,
      today: total(today.results, p.id), last7d: total(d7.results, p.id), last30d: total(d30.results, p.id),
      byPurpose30d: byPurpose.results.filter(b => b.provider_id === p.id).map(b => ({ purpose: b.purpose, calls: b.calls, inTok: b.in_tok, outTok: b.out_tok, cost: b.reported ?? money(p.id, b.in_tok, b.out_tok) })),
    })),
    daily: daily.results.map(d => ({ day: d.day, providerId: d.provider_id, tokens: d.in_tok + d.out_tok, cost: d.reported ?? money(d.provider_id, d.in_tok, d.out_tok) })),
    runs: runRows.results.map(r => ({ ...r, models: runUsage.results.filter(u => u.run_id === r.id).map(line) })),
    trades: trades.map(t => ({
      ...t,
      analysis: t.run_id ? runUsage.results.filter(u => u.run_id === t.run_id).map(line) : [],
      review: tradeUsage.results.filter(u => u.trade_id === t.id).map(line),
    })),
  });
});

export default usage;
