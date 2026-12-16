// Daily improvement check (EOD, 16:45 IST). A component improves on a day when it has a logged change (improvement_log) or a
// measured gain: applied limit changes for trade execution, and AI direction accuracy above the prior 7 days for AI models.
// A component with neither is punished: agents −5 trust, and — only when a trade component (trade_suggestions or
// trade_execution) has no improvement — the lot cap drops to the 5-lot minimum for the next session (user decision 2026-11-14). Advisory evidence only; the punishment changes risk settings, never a trade rule.
import type { Env } from '../env';
import { logSystemError, nowIso, write } from '../lib/db';
import { recordAgentNotice as sendTelegram } from '../agents/notices';
import { penaliseTraderNeo } from '../agents/lifecycle';

export const COMPONENTS = ['trade_suggestions', 'trade_execution', 'security', 'pipeline', 'db', 'data_fetching', 'news_fetching',
  'live_analysis', 'local_models', 'ai_models', 'ai_agents'] as const;
export const NO_IMPROVEMENT = 'NO_IMPROVEMENT';
const AGENT_TRUST_PUNISH = 5;     // trust points
const TRUST_DEGRADED = 60;        // same threshold as the Coordination Manager

// −5 trust for every agent except Coordination Manager. Trader Neo is not moved by this UPDATE: it keeps its own rule
// (penaliseTraderNeo: kill below 30, regenerate at 100), so its trust is never ground down to 0 without a regeneration.
export async function punishAgents(env: Env, at: string) {
  await env.DB.prepare(`UPDATE agent_scorecards SET trust_score = MAX(0, trust_score - ?1), punishments = punishments + 1,
    state = CASE WHEN MAX(0, trust_score - ?1) < ${TRUST_DEGRADED} THEN 'DEGRADED' ELSE 'TRUSTED' END, updated_at = ?2
    WHERE agent NOT IN ('coordination_manager', 'trader_neo')`).bind(AGENT_TRUST_PUNISH, at).run();
  await penaliseTraderNeo(env, 'daily improvement check: no measured gain in AI agents');
}

// Pure: the components that neither had a logged change nor a measured gain.
export function unimprovedComponents(logged: Set<string>, measured: Set<string>): string[] {
  return COMPONENTS.filter(c => !logged.has(c) && !measured.has(c));
}

// Pure: a hit rate today beats the prior 7 days, with enough samples on both sides.
export function rateImproved(today: { n: number; ok: number }, prior: { n: number; ok: number }, minToday: number, minPrior: number) {
  if (today.n < minToday || prior.n < minPrior) return false;
  return today.ok / today.n > prior.ok / prior.n;
}
export const accuracyImproved = (today: { judged: number; correct: number }, prior: { judged: number; correct: number }) =>
  rateImproved({ n: today.judged, ok: today.correct }, { n: prior.judged, ok: prior.correct }, 3, 5);

// Trade components are checked first and reported first (priority).
export const PRIORITY = ['trade_suggestions', 'trade_execution'] as const;

// Pure: the next session's lot cap applies only when a trade (priority) component was not improved. Non-trade components
// (security, db, news, …) have no automatic measure, so including them pinned every trade at the minimum (2026-11-14).
export const lotCapApplies = (missing: readonly string[]) => missing.some(c => (PRIORITY as readonly string[]).includes(c));

const dayStart = (date: string, offsetDays = 0) => new Date(Date.parse(`${date}T00:00:00+05:30`) + offsetDays * 86400_000).toISOString();

export async function evaluateImprovements(env: Env, date: string) {
  const logRows = (await env.DB.prepare('SELECT component, detail FROM improvement_log WHERE day = ?').bind(date).all<{ component: string; detail: string }>()).results;
  const logged = new Set(logRows.filter(r => r.detail !== NO_IMPROVEMENT).map(r => r.component));
  const measured = new Map<string, string>();

  // Trade execution: a limit change applied today is a measured change.
  const applied = await env.DB.prepare("SELECT field FROM limit_suggestions WHERE status = 'APPLIED' AND decided_at >= ? AND decided_at < ?")
    .bind(dayStart(date), dayStart(date, 1)).all<{ field: string }>();
  if (applied.results.length) measured.set('trade_execution', `AUTO: applied ${applied.results.map(r => r.field).join(', ')}`);

  // Trade suggestions (priority): direction accuracy of today's judged tickets against the prior 7 days.
  const tickets = (await env.DB.prepare('SELECT created_at, direction_correct FROM trade_tickets WHERE created_at >= ? AND created_at < ? AND direction_correct IS NOT NULL')
    .bind(dayStart(date, -7), dayStart(date, 1)).all<{ created_at: string; direction_correct: number }>()).results;
  const ticketSum = (rows: typeof tickets) => ({ n: rows.length, ok: rows.reduce((a, r) => a + r.direction_correct, 0) });
  const tToday = ticketSum(tickets.filter(t => t.created_at >= dayStart(date)));
  const tPrior = ticketSum(tickets.filter(t => t.created_at < dayStart(date)));
  if (rateImproved(tToday, tPrior, 2, 5)) measured.set('trade_suggestions', `AUTO: suggestion direction ${tToday.ok}/${tToday.n} vs ${tPrior.ok}/${tPrior.n} in the prior 7 days`);

  // Trade execution (priority): average P&L per closed trade today against the prior 7 days (a positive average is a gain).
  const closed = (await env.DB.prepare("SELECT closed_at, pnl FROM paper_trades WHERE status = 'CLOSED' AND closed_at >= ? AND closed_at < ? AND pnl IS NOT NULL")
    .bind(dayStart(date, -7), dayStart(date, 1)).all<{ closed_at: string; pnl: number }>()).results;
  const eToday = closed.filter(c => c.closed_at >= dayStart(date));
  const ePrior = closed.filter(c => c.closed_at < dayStart(date));
  const avg = (rows: typeof closed) => (rows.length ? rows.reduce((a, r) => a + r.pnl, 0) / rows.length : 0);
  if (!measured.has('trade_execution') && eToday.length >= 1 && ePrior.length >= 3 && avg(eToday) > avg(ePrior))
    measured.set('trade_execution', `AUTO: average P&L per trade ₹${Math.round(avg(eToday))} vs ₹${Math.round(avg(ePrior))} in the prior 7 days`);

  // AI models: direction accuracy today against the prior 7 days.
  const votes = (await env.DB.prepare('SELECT at, direction_correct FROM ai_model_votes WHERE at >= ? AND at < ? AND direction_correct IS NOT NULL')
    .bind(dayStart(date, -7), dayStart(date, 1)).all<{ at: string; direction_correct: number }>()).results;
  const sum = (rows: typeof votes) => ({ judged: rows.length, correct: rows.reduce((a, r) => a + r.direction_correct, 0) });
  const today = sum(votes.filter(v => v.at >= dayStart(date)));
  const prior = sum(votes.filter(v => v.at < dayStart(date)));
  if (accuracyImproved(today, prior)) measured.set('ai_models', `AUTO: direction ${today.correct}/${today.judged} vs ${prior.correct}/${prior.judged} in the prior 7 days`);

  const missing = unimprovedComponents(logged, new Set(measured.keys()));   // COMPONENTS order puts the priority trade components first
  const at = nowIso();
  const rows = [...measured].map(([component, detail]) => env.DB.prepare('INSERT OR IGNORE INTO improvement_log (day, component, detail, at) VALUES (?1, ?2, ?3, ?4)').bind(date, component, detail, at));
  rows.push(...missing.map(c => env.DB.prepare('INSERT OR IGNORE INTO improvement_log (day, component, detail, at) VALUES (?1, ?2, ?3, ?4)').bind(date, c, NO_IMPROVEMENT, at)));
  if (rows.length) await write(env, { table: 'improvement_log', op: 'INSERT', source: 'improvement.evaluate' }, rows);

  // Punishment, applied to the next trading day.
  const punished: string[] = [];
  if (missing.includes('ai_agents')) {
    await punishAgents(env, at);
    punished.push(`agents −${AGENT_TRUST_PUNISH} trust`);
  }
  // AI models are not punished through the multiplier (user decision 2026-11-02): their multiplier stays 1.00 and a
  // wrong direction call lowers their points score instead (jobs/analysis.ts).
  // Lot cap: while the latest evaluated day has an unimproved trade component, the cap is the 5-lot minimum.
  const capOn = lotCapApplies(missing);
  await env.DB.prepare("INSERT INTO agent_state (key, value_json, updated_at) VALUES ('learning.lot_cap', ?1, ?2) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at")
    .bind(JSON.stringify(capOn), at).run();
  const policy = await env.DB.prepare('SELECT learning_lot_cap_enabled FROM limits WHERE id = 1').first<{ learning_lot_cap_enabled: number }>();
  if (capOn && policy?.learning_lot_cap_enabled === 1) punished.push('lot cap at the 5-lot minimum (expires 36 hours after evaluation)');

  const priorityMissing = missing.filter(c => (PRIORITY as readonly string[]).includes(c));
  const text = [`📈 Improvement check ${date}`,
    priorityMissing.length ? `🔴 Priority (trade) not improved: ${priorityMissing.join(', ')}.` : `✅ Trade suggestions and execution: ${PRIORITY.every(c => !missing.includes(c)) ? 'improved or logged' : 'see above'}.`,
    missing.length ? `No measured improvement: ${missing.join(', ')}.` : 'Every component improved or logged a change.',
    ...(punished.length ? [`Punishment: ${punished.join(', ')}.`] : []),
    ...(measured.size ? [`Measured: ${[...measured.keys()].join(', ')}.`] : [])].join('\n');
  await sendTelegram(env, text).catch(e => logSystemError(env, 'eod.improvement_telegram', 'WARN', e));
  return { logged: [...logged], measured: [...measured.keys()], missing };
}

// Called from the EOD job; a failure here never blocks the reflection.
export const evaluateImprovementsSafe = (env: Env, date: string) =>
  evaluateImprovements(env, date).catch(e => logSystemError(env, 'eod.improvement', 'WARN', e));
