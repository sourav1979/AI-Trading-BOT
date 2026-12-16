import type { Env } from '../env';
import { nowIso, write } from '../lib/db';
import { sendTelegram } from '../lib/telegram';
import { DAEMONS } from './checks';
import { retrieve } from '../ai/rag';

// Step 3 of the AI orchestration plan: a read-only recall of similar past days and lessons for the report. A retrieval
// failure only drops this section; the report is still sent.
export async function recalledContextLines(env: Env, date: string): Promise<string[]> {
  try {
    const memories = (await retrieve(env, `daily review ${date}: trades, lessons and what to change`, 12))
      .filter(m => ['REFLECTION', 'CLOSED_TRADE', 'AGENT_MEMORY'].includes(m.kind) && (!m.date || m.date.slice(0, 10) < date))
      .slice(0, 3);
    if (!memories.length) return [];
    return ['Recalled from memory (similar past days and lessons):',
      ...memories.map(m => `• ${m.date ?? m.kind}: ${m.text.replace(/\s+/g, ' ').slice(0, 140)}`)];
  } catch {
    return [];
  }
}

export const reportDue = (time: number) => {
  const ist = new Date(time + 19_800_000);
  return ist.getUTCHours() * 60 + ist.getUTCMinutes() >= 16 * 60 + 45;
};

export async function coordinatorDailyReport(env: Env, time = Date.now()) {
  if (!reportDue(time)) return;
  const date = new Date(time + 19_800_000).toISOString().slice(0, 10);
  const now = nowIso();
  // A unique day claim prevents overlapping cron runs from sending duplicate reports.
  const [claim] = await write(env, { table: 'coordinator_daily_reports', op: 'INSERT', source: 'coordinator.daily' },
    env.DB.prepare("INSERT OR IGNORE INTO coordinator_daily_reports (date, status, claimed_at) VALUES (?, 'SENDING', ?)").bind(date, now));
  if (!claim.meta.changes) return;
  try {
    const since = new Date(Date.parse(`${date}T00:00:00+05:30`)).toISOString();
    const [findings, heartbeats, cards, predictions, accuracy, executions, fixes, notices, improvements] = await Promise.all([
      env.DB.prepare("SELECT agent, severity, title FROM agent_findings WHERE resolved_at IS NULL AND is_canary = 0 ORDER BY CASE severity WHEN 'CRITICAL' THEN 0 WHEN 'WARN' THEN 1 ELSE 2 END, last_seen_at DESC").all<{ agent: string; severity: string; title: string }>(),
      env.DB.prepare('SELECT daemon, status, last_seen_at FROM daemon_heartbeats').all<{ daemon: string; status: string; last_seen_at: string }>(),
      env.DB.prepare('SELECT agent, trust_score, rewards, punishments, generation FROM agent_scorecards ORDER BY agent').all<{ agent: string; trust_score: number; rewards: number; punishments: number; generation: number }>(),
      env.DB.prepare('SELECT status, COUNT(*) AS n FROM ai_analysis_runs WHERE at >= ? GROUP BY status').bind(since).all<{ status: string; n: number }>(),
      env.DB.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(direction_correct), 0) AS correct FROM trade_tickets WHERE direction_correct IS NOT NULL').first<{ n: number; correct: number }>(),
      env.DB.prepare("SELECT venue, status, COUNT(*) AS n, COALESCE(SUM(pnl),0) AS pnl FROM paper_trades WHERE opened_at >= ?1 OR closed_at >= ?1 OR status IN ('OPEN','PENDING','CLOSING') GROUP BY venue, status").bind(since).all<{ venue: string; status: string; n: number; pnl: number }>(),
      env.DB.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN result LIKE 'failed%' THEN 1 ELSE 0 END) AS failed FROM telegram_approvals WHERE kind = 'AGENT_FIX' AND created_at >= ?").bind(since).first<{ n: number; failed: number }>(),
      env.DB.prepare('SELECT COUNT(*) AS n FROM coordinator_events WHERE at >= ?').bind(since).first<{ n: number }>(),
      env.DB.prepare('SELECT component, detail FROM improvement_log WHERE day = ? ORDER BY component').bind(date).all<{ component: string; detail: string }>(),
    ]);
    await write(env, { table: 'agent_score_history', op: 'BATCH', source: 'coordinator.snapshot' }, cards.results.map(c =>
      env.DB.prepare('INSERT OR REPLACE INTO agent_score_history (date, agent, trust_score, rewards, punishments, generation) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(date, c.agent, c.trust_score, c.rewards, c.punishments, c.generation)));
    const security = findings.results.filter(f => f.agent === 'security' || f.agent === 'unauthorized_trade');
    const critical = findings.results.filter(f => f.severity === 'CRITICAL');
    const expected = Object.entries(DAEMONS);
    const additional = heartbeats.results.filter(h => !DAEMONS[h.daemon]);
    const unhealthy = expected.filter(([name, rule]) => {
      const h = heartbeats.results.find(h => h.daemon === name);
      const age = h ? time - Date.parse(h.last_seen_at) : NaN;
      return !h || h.status !== 'OK' || !Number.isFinite(age) || age > rule.staleMin * 60_000;
    }).map(([name]) => name);
    const mean = cards.results.length ? cards.results.reduce((sum, c) => sum + c.trust_score, 0) / cards.results.length : 0;
    const recalled = await recalledContextLines(env, date);
    const text = [
      `📋 Coordinator daily report · ${date} · 16:45 IST`,
      `System health: ${critical.length} critical / ${findings.results.length} open findings; ${expected.length - unhealthy.length}/${expected.length} monitored daemons healthy${unhealthy.length ? `; check: ${unhealthy.join(', ')}` : ''}.`,
      ...(additional.length ? [`Additional daemon heartbeats: ${additional.map(h => `${h.daemon}=${h.status} (last seen ${h.last_seen_at})`).join('; ')}.`] : []),
      `Security health: ${security.length ? `${security.length} open issue(s)` : 'No open security findings'}.`,
      `Trade predictions: ${predictions.results.length ? predictions.results.map(r => `${r.status}: ${r.n}`).join(', ') : 'No analysis runs today'}.`,
      `Learning progress: ${cards.results.length} agents; mean trust ${mean.toFixed(1)}. Lifetime judged direction accuracy: ${accuracy?.n ? `${(100 * accuracy.correct / accuracy.n).toFixed(1)}% (${accuracy.correct}/${accuracy.n})` : 'No judged predictions yet'}.`,
      `Recorded component improvements: ${improvements.results.filter(r => r.detail !== 'NO_IMPROVEMENT').map(r => r.component.replace(/_/g, ' ')).join(', ') || 'None recorded today'}.`,
      `Trade execution health: ${executions.results.map(r => `${r.venue} ${r.status}: ${r.n}${r.status === 'CLOSED' ? `, P&L ₹${r.pnl.toFixed(2)}` : ''}`).join('; ') || 'No trades'}.`,
      `Coordinator actions: ${fixes?.n ?? 0} queued fixes, ${fixes?.failed ?? 0} failures; ${notices?.n ?? 0} logged decisions/events.`,
      'Agent evaluations (trust / cumulative rewards / punishments):',
      ...cards.results.map(c => `${c.agent.replace(/_/g, ' ')}: ${c.trust_score} / +${c.rewards} / −${c.punishments} · v${c.generation}`),
      ...(findings.results.length ? ['Top unresolved issues:', ...findings.results.slice(0, 5).map(f => `${f.severity} · ${f.agent}: ${f.title.slice(0, 130)}`)] : []),
      ...recalled,
      'Routine scoring and allowlisted maintenance are automatic. Details and score history are on Learning Graph / Data & DB Logs.',
    ].join('\n').slice(0, 3900);
    await sendTelegram(env, text);
    await env.DB.prepare("UPDATE coordinator_daily_reports SET status = 'SENT', sent_at = ? WHERE date = ?").bind(nowIso(), date).run();
  } catch (error) {
    // Keep the day claimed after an uncertain send: avoid duplicate delivery on network retries.
    await env.DB.prepare("UPDATE coordinator_daily_reports SET status = 'FAILED', error = ? WHERE date = ?").bind(String((error as Error).message).slice(0, 400), date).run();
    throw error;
  }
}
