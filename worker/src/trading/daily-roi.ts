// Daily ROI rule (user decision 2026-10-16). At the 16:45 IST EOD job, a trading day's ROI is the net P&L of its closed
// trades over the margin they used. Below 0.5% is a bad day: the trade agents (validator, refiner, guardian) lose trust.
// AI models, local models and the system get no penalty (user decision 2026-11-02). Each punished agent then
// asks an AI model for a short lesson, which the refiner reads on its next run. Advisory lessons never loosen risk.
import type { Env } from '../env';
import { adjustTrust } from '../agents/coordinator';
import { memoryLines, recallForAgent, rememberLesson } from '../ai/agent-memory';
import { AGENT_LABEL, type AgentName } from '../agents/core';
import { logSystemError, nowIso } from '../lib/db';
import { recordAgentNotice as sendTelegram } from '../agents/notices';
import { extractJson, route } from '../ai/router';

export const DAILY_MIN_ROI = 0.005;            // 0.5% of the margin used by the day's closed trades
export const BAD_DAY_AGENT_TRUST_PUNISH = 5;   // trust points
export const ROI_AGENTS: AgentName[] = ['prediction_validator', 'prediction_refiner', 'execution_guardian'];
const r2 = (v: number) => Math.round(v * 100) / 100;

export interface RoiTrade { pnl: number | null; margin: number | null }
export interface DayRoi { roi: number; trades: number; pnl: number; margin: number }

// Pure: the day's ROI over the trades that have both a P&L and a margin. null when none qualify.
export function dailyRoi(trades: RoiTrade[]): DayRoi | null {
  const used = trades.filter((t): t is { pnl: number; margin: number } => t.pnl !== null && !!t.margin && t.margin > 0);
  if (!used.length) return null;
  const pnl = used.reduce((a, t) => a + t.pnl, 0);
  const margin = used.reduce((a, t) => a + t.margin, 0);
  return { roi: pnl / margin, trades: used.length, pnl, margin };
}

// Pure: strictly below 0.5% is bad; exactly 0.5% is not.
export const isBadDay = (roi: number) => roi < DAILY_MIN_ROI;

export const NO_TRADE_DIRECTION_PUNISH = 2;   // trust points, per trade agent, on a day with a direction but no trade

// Once per IST day, from the 16:45 IST job: if any AI model voted a specific direction (BULLISH or BEARISH) but no trade
// was executed, each trade agent loses 2 trust. NEUTRAL and SIDEWAYS votes do not count (user decision 2026-10-26).
export async function punishNoTradeWithDirection(env: Env, date: string) {
  const key = `nodirection.${date}`;
  const dayStartMs = Date.parse(`${date}T00:00:00+05:30`);
  const dayStart = new Date(dayStartMs).toISOString();
  const executed = await env.DB.prepare("SELECT COUNT(*) AS n FROM paper_trades WHERE opened_at >= ? AND status != 'FAILED'").bind(dayStart).first<{ n: number }>();
  if (executed?.n) return null;
  const directional = await env.DB.prepare("SELECT COUNT(*) AS n FROM ai_model_votes WHERE at >= ? AND at < ? AND status = 'OK' AND direction IN ('BULLISH', 'BEARISH')")
    .bind(dayStart, new Date(dayStartMs + 86400_000).toISOString()).first<{ n: number }>();
  if (!directional?.n) return null;
  // The marker keeps a retry of the EOD job from punishing twice.
  const marked = await env.DB.prepare('INSERT OR IGNORE INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3)').bind(key, JSON.stringify({ votes: directional.n }), nowIso()).run();
  if (!marked.meta.changes) return null;
  for (const agent of ROI_AGENTS) await adjustTrust(env, agent, -NO_TRADE_DIRECTION_PUNISH, 'punishments');
  const names = ROI_AGENTS.map(a => AGENT_LABEL[a]).join(', ');
  await sendTelegram(env, `⚠️ No trade on ${date} although AI gave a direction (${directional.n} directional vote(s)). ${names} punished −${NO_TRADE_DIRECTION_PUNISH} trust each.`).catch(() => {});
  return { votes: directional.n, punished: ROI_AGENTS };
}

// Pure: a lesson from the model's reply (a JSON object, possibly inside a Markdown fence). Null if nothing usable.
export function parseLesson(text: string): { lesson: string; change: string } | null {
  try {
    const o = extractJson<{ lesson?: unknown; change?: unknown }>(text);
    const lesson = typeof o.lesson === 'string' ? o.lesson.trim().slice(0, 400) : '';
    const change = typeof o.change === 'string' ? o.change.trim().slice(0, 400) : '';
    return lesson ? { lesson, change } : null;
  } catch {
    return null;
  }
}

// The lesson an agent wrote on its last bad-ROI day, as a sentence for its prompt ('' when there is none).
export async function agentLessonNote(env: Env, agent: AgentName): Promise<string> {
  const row = await env.DB.prepare('SELECT value_json FROM agent_state WHERE key = ?').bind(`agent.lesson.${agent}`).first<{ value_json: string }>();
  if (row) {
    const l = JSON.parse(row.value_json) as { day: string; lesson: string; change: string };
    return `\nYour lesson from your last bad-ROI trading day (${l.day}): ${l.lesson}${l.change ? ` Change you committed to: ${l.change}.` : ''} Apply it where the data supports it; it can never loosen risk.`;
  }
  // A regenerated agent starts with its predecessor's failures (see agents/lifecycle.ts).
  const inherited = await env.DB.prepare('SELECT value_json FROM agent_state WHERE key = ?').bind(`agent.inheritance.${agent}`).first<{ value_json: string }>();
  if (!inherited) return '';
  const p = JSON.parse(inherited.value_json) as { predecessor_generation: number; killed_trust: number; failures: string[] };
  return `\nYou are a new generation: your predecessor (generation ${p.predecessor_generation}) was killed at trust ${p.killed_trust}. Its recent failures: ${p.failures.length ? p.failures.join('; ') : 'none recorded'}. Be especially careful about these patterns. It can never loosen risk.`;
}

// Asks an AI model how this agent should do its job differently. Failures are logged, never block the EOD job.
async function selfReview(env: Env, agent: AgentName, day: string, facts: unknown): Promise<{ lesson: string; change: string; model: string } | null> {
  try {
    const r = await route(env, 'analysis', 'REVIEW', {
      system: `You are reviewing the ${AGENT_LABEL[agent]} agent of an intraday NIFTY options system after a bad trading day (ROI under 0.5%). ` +
        'Name the single most likely reason the agent\'s job did not produce profitable, correct trades, and one concrete thing it will do differently next session. ' +
        'Reply with only a JSON object: {"lesson": "...", "change": "..."}, each at most two sentences. Never suggest loosening risk limits.',
      messages: [{ role: 'user', content: JSON.stringify(facts) }],
      maxTokens: 400,
      json: true,
    }, {});
    const parsed = parseLesson(r.text);
    if (!parsed) return null;
    return { ...parsed, model: r.providerName };
  } catch (e) {
    await logSystemError(env, `roi.self_review.${agent}`, 'WARN', e);
    return null;
  }
}

// Once per IST day (the marker in agent_state keeps a retry from punishing twice). Returns the result, or null when there
// was nothing to judge (no closed trade with a margin) or the day was already judged.
export async function evaluateDailyRoi(env: Env, date: string) {
  const key = `roi.daily.${date}`;
  if (await env.DB.prepare('SELECT 1 FROM agent_state WHERE key = ?').bind(key).first()) return null;
  const dayStartMs = Date.parse(`${date}T00:00:00+05:30`);
  const rows = (await env.DB.prepare(`SELECT t.pnl AS pnl, t.margin_used AS margin, k.predictor_id, k.refiner_id
    FROM paper_trades t LEFT JOIN trade_tickets k ON k.id = t.ticket_id
    WHERE t.status = 'CLOSED' AND t.closed_at >= ? AND t.closed_at < ?`)
    .bind(new Date(dayStartMs).toISOString(), new Date(dayStartMs + 86400_000).toISOString())
    .all<{ pnl: number | null; margin: number | null; predictor_id: string | null; refiner_id: string | null }>()).results;
  const day = dailyRoi(rows);
  if (!day) return null;

  const bad = isBadDay(day.roi);
  const at = nowIso();
  const roiText = `${(day.roi * 100).toFixed(2)}%`;
  if (!bad) {
    await env.DB.prepare('INSERT INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3)').bind(key, JSON.stringify({ roi: day.roi, bad }), at).run();
    await sendTelegram(env, `📈 Daily ROI ${date}: ${roiText} on ₹${Math.round(day.margin)} margin across ${day.trades} trade(s) — at or above 0.5%, no punishment.`).catch(() => {});
    return { roi: day.roi, bad, punished: [] as string[], lessons: [] as string[] };
  }

  // Only the trade agents are punished (user decision 2026-11-02). AI models, local models and the system take no
  // multiplier penalty on a bad day: their regime state is left untouched.
  // Trade agents: trust punishment, then a lesson from an AI model.
  const punished: string[] = [];
  const lessons: string[] = [];
  const facts = { date, dayRoiPct: Number((day.roi * 100).toFixed(3)), tradesCounted: day.trades, dayPnl: r2(day.pnl), marginUsed: r2(day.margin),
    trades: rows.map(r => ({ pnl: r.pnl, margin: r.margin, roiPct: r.margin ? Number(((r.pnl ?? 0) / r.margin * 100).toFixed(3)) : null })).slice(0, 20) };
  for (const agent of ROI_AGENTS) {
    await adjustTrust(env, agent, -BAD_DAY_AGENT_TRUST_PUNISH, 'punishments');
    punished.push(`${AGENT_LABEL[agent]} −${BAD_DAY_AGENT_TRUST_PUNISH} trust`);
    // Recall the agent's own past lessons and the market memory for a bad day, so the review builds on earlier ones.
    const pastLessons = memoryLines(await recallForAgent(env, agent, `bad trading day ROI ${facts.dayRoiPct}% on ${date}`, 4));
    const lesson = await selfReview(env, agent, date, { ...facts, pastLessons });
    if (lesson) {
      await env.DB.prepare('INSERT INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at')
        .bind(`agent.lesson.${agent}`, JSON.stringify({ day: date, ...lesson }), at).run();
      // Written back to the agent's memory, so the next recall can use it.
      await rememberLesson(env, agent, date, 'roi', `${lesson.lesson} Next: ${lesson.change}`);
      lessons.push(`${AGENT_LABEL[agent]} (${lesson.model}): ${lesson.lesson}`);
    }
  }

  await env.DB.prepare('INSERT INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3)').bind(key, JSON.stringify({ roi: day.roi, bad }), at).run();
  await sendTelegram(env, [`📉 Daily ROI ${date}: ${roiText} on ₹${Math.round(day.margin)} margin across ${day.trades} trade(s) — BAD DAY (below 0.5%).`,
    `Punished: ${punished.join(', ')}.`,
    lessons.length ? `Lessons:\n${lessons.map(l => `• ${l}`).join('\n')}` : 'No lesson could be produced today (no AI model answered).'].join('\n')).catch(() => {});
  return { roi: day.roi, bad, punished, lessons };
}
