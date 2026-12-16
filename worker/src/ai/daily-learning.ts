// Daily learning report (page "Daily Learning"): per IST trading day, what the AI agents, the AI models and the local ML
// models learned, with that day's suggestions, trades and improvements against the history. Advisory and read-only:
// nothing here changes execution. Raw history comes from the existing tables; the point-in-time state (agent trust,
// reward multipliers, local-model metrics) is saved once per trading day by the EOD job (saveLearningSnapshot).
import type { Env } from '../env';
import { logSystemError, nowIso, write } from '../lib/db';
import { recordAgentNotice as sendTelegram } from '../agents/notices';
import { NO_IMPROVEMENT } from './improvement';

const istOf = (iso: string) => new Date(Date.parse(iso) + 5.5 * 3600_000);
const dayOf = (iso: string) => istOf(iso).toISOString().slice(0, 10);
const timeOf = (iso: string) => istOf(iso).toISOString().slice(11, 16);
const r1 = (v: number) => Math.round(v * 10) / 10;
const r2 = (v: number) => Math.round(v * 100) / 100;
const pct = (a: number, b: number) => (b ? r1((a / b) * 100) : null);
const ACCURACY_FLOOR = 45; // below this 7-day direction accuracy (with enough judged votes) a model is flagged
const TRUST_WATCH = 85; // same threshold the Coordination Manager uses for a low-trust agent

export interface LearningSnapshot {
  agents: { agent: string; trust_score: number; state: string; rewards: number; punishments: number }[];
  multipliers: { party: string; name: string | null; multiplier: number; tier: number; status: string }[];
  localModels: { model: string; horizon: number; n: number; accuracy: number | null; brier: number | null; beats_baseline: boolean | null }[];
}

// Called once per trading day from the 16:45 EOD job, after the day's rewards and judgements are stored.
export async function saveLearningSnapshot(env: Env, date: string) {
  const [agents, multipliers, localModels] = await Promise.all([
    env.DB.prepare('SELECT agent, trust_score, state, rewards, punishments FROM agent_scorecards ORDER BY agent').all<LearningSnapshot['agents'][number]>(),
    env.DB.prepare('SELECT r.party, p.name, r.multiplier, r.tier, r.status FROM regime_state r LEFT JOIN ai_providers p ON p.id = r.party ORDER BY r.party').all<LearningSnapshot['multipliers'][number]>(),
    env.DB.prepare("SELECT model, horizon, n, accuracy, brier, beats_baseline FROM model_metrics WHERE period = 'live30d' ORDER BY model, horizon").all<{ model: string; horizon: number; n: number; accuracy: number | null; brier: number | null; beats_baseline: number | null }>(),
  ]);
  const snapshot: LearningSnapshot = {
    agents: agents.results,
    multipliers: multipliers.results,
    localModels: localModels.results.map(m => ({ ...m, beats_baseline: m.beats_baseline === null ? null : !!m.beats_baseline })),
  };
  await write(env, { table: 'daily_learning', op: 'UPSERT', source: 'daily-learning.snapshot' },
    env.DB.prepare('INSERT INTO daily_learning (date, at, snapshot_json) VALUES (?1, ?2, ?3) ON CONFLICT(date) DO UPDATE SET at = ?2, snapshot_json = ?3')
      .bind(date, nowIso(), JSON.stringify(snapshot)));
}

interface Ticket { created_at: string; direction: string; status: string; validation_status: string; final_json: string; direction_correct: number | null; predictor: string | null }
interface Vote { at: string; name: string | null; provider_id: string; status: string; direction: string | null; direction_correct: number | null; direction_correct_band: number | null }
interface Trade { opened_at: string; mode: string; action: string; status: string; closed_at: string | null; result: string | null; pnl: number | null; exit_reason: string | null }
interface Reward { at: string; party: string; name: string | null; role: string; result: string; pnl: number; multiplier_before: number; multiplier_after: number }
interface Limit { at: string; field: string; current_value: number; suggested_value: number; reason: string; status: string }
interface Prediction { created_at: string; outlook: string; status: string }
interface Snap { date: string; at: string; snapshot_json: string }

// Report for the last `days` IST days that have any activity or a saved snapshot, newest first.
export async function dailyLearningReport(env: Env, days = 30) {
  const DB = env.DB;
  const since = new Date(Date.now() - (days + 8) * 86400_000).toISOString(); // +8: the 7-day trailing window of the oldest day
  const [tickets, votes, trades, rewards, reflections, limits, predictions, snaps] = await Promise.all([
    DB.prepare(`SELECT t.created_at, t.direction, t.status, t.validation_status, t.final_json, t.direction_correct, p.name AS predictor
      FROM trade_tickets t LEFT JOIN ai_providers p ON p.id = t.predictor_id WHERE t.created_at >= ?1 ORDER BY t.created_at`).bind(since).all<Ticket>(),
    DB.prepare(`SELECT v.at, v.provider_id, p.name, v.status, v.direction, v.direction_correct, v.direction_correct_band
      FROM ai_model_votes v LEFT JOIN ai_providers p ON p.id = v.provider_id WHERE v.at >= ?1 ORDER BY v.at`).bind(since).all<Vote>(),
    DB.prepare(`SELECT opened_at, mode, action, status, closed_at, result, pnl, exit_reason FROM paper_trades WHERE opened_at >= ?1 AND status != 'FAILED' ORDER BY opened_at`).bind(since).all<Trade>(),
    DB.prepare(`SELECT l.at, l.party, p.name, l.role, l.result, l.pnl, l.multiplier_before, l.multiplier_after
      FROM reward_ledger l LEFT JOIN ai_providers p ON p.id = l.party WHERE l.at >= ?1 ORDER BY l.at`).bind(since).all<Reward>(),
    DB.prepare('SELECT date, summary FROM eod_reflections WHERE date >= ?1').bind(since.slice(0, 10)).all<{ date: string; summary: string }>(),
    DB.prepare('SELECT at, field, current_value, suggested_value, reason, status FROM limit_suggestions WHERE at >= ?1 ORDER BY at').bind(since).all<Limit>(),
    DB.prepare('SELECT created_at, outlook, status FROM model_predictions WHERE created_at >= ?1').bind(since).all<Prediction>(),
    DB.prepare('SELECT date, at, snapshot_json FROM daily_learning WHERE date >= ?1 ORDER BY date').bind(since.slice(0, 10)).all<Snap>(),
  ]);

  const logRows = (await DB.prepare('SELECT day, component, detail FROM improvement_log WHERE day >= ?1').bind(since.slice(0, 10)).all<{ day: string; component: string; detail: string }>()).results;
  const snapByDay = new Map(snaps.results.map(s => [s.date, { at: s.at, state: JSON.parse(s.snapshot_json) as LearningSnapshot }]));
  const summaryByDay = new Map(reflections.results.map(r => [r.date, r.summary]));
  const allDays = new Set<string>([
    ...tickets.results.map(t => dayOf(t.created_at)), ...votes.results.map(v => dayOf(v.at)), ...trades.results.map(t => dayOf(t.opened_at)),
    ...rewards.results.map(r => dayOf(r.at)), ...limits.results.map(l => dayOf(l.at)), ...predictions.results.map(p => dayOf(p.created_at)),
    ...snapByDay.keys(), ...summaryByDay.keys(),
  ]);
  const cutoff = istOf(new Date(Date.now() - days * 86400_000).toISOString()).toISOString().slice(0, 10);
  const dates = [...allDays].filter(d => d >= cutoff).sort();
  const previousSnap = (date: string) => [...snapByDay.keys()].filter(d => d < date).sort().pop();

  // Accuracy of each model's direction calls over a window of days ending at `date` (inclusive).
  const accuracyWindow = (date: string, back: number) => {
    const from = new Date(Date.parse(`${date}T00:00:00Z`) - (back - 1) * 86400_000).toISOString().slice(0, 10);
    const per = new Map<string, { name: string; judged: number; correct: number }>();
    for (const v of votes.results) {
      const d = dayOf(v.at);
      if (d < from || d > date || v.direction_correct === null) continue;
      const row = per.get(v.provider_id) ?? { name: v.name ?? v.provider_id, judged: 0, correct: 0 };
      row.judged++; row.correct += v.direction_correct; per.set(v.provider_id, row);
    }
    return per;
  };

  const report = dates.reverse().map(date => {
    const dayVotes = votes.results.filter(v => dayOf(v.at) === date);
    const dayTickets = tickets.results.filter(t => dayOf(t.created_at) === date);
    const dayTrades = trades.results.filter(t => dayOf(t.opened_at) === date);
    const dayRewards = rewards.results.filter(r => dayOf(r.at) === date);
    const dayLimits = limits.results.filter(l => dayOf(l.at) === date);
    const dayPredictions = predictions.results.filter(p => dayOf(p.created_at) === date);
    const snap = snapByDay.get(date)?.state ?? null;
    const prevDate = previousSnap(date);
    const prev = prevDate ? snapByDay.get(prevDate)?.state ?? null : null;
    const week = accuracyWindow(date, 7);

    // AI models: today's direction calls, and the 7-day accuracy for comparison.
    const modelRows = new Map<string, { name: string; votes: number; judged: number; correct: number; bandJudged: number; bandCorrect: number }>();
    for (const v of dayVotes) {
      const row = modelRows.get(v.provider_id) ?? { name: v.name ?? v.provider_id, votes: 0, judged: 0, correct: 0, bandJudged: 0, bandCorrect: 0 };
      if (v.status === 'OK') row.votes++;
      if (v.direction_correct !== null) { row.judged++; row.correct += v.direction_correct; }
      if (v.direction_correct_band !== null) { row.bandJudged++; row.bandCorrect += v.direction_correct_band; }
      modelRows.set(v.provider_id, row);
    }
    const aiModels = [...modelRows.entries()].map(([id, m]) => ({
      id, name: m.name, votes: m.votes, judged: m.judged, correct: m.correct, accuracy: pct(m.correct, m.judged),
      bandAccuracy: pct(m.bandCorrect, m.bandJudged), sevenDayAccuracy: pct(week.get(id)?.correct ?? 0, week.get(id)?.judged ?? 0), sevenDayJudged: week.get(id)?.judged ?? 0,
    }));

    const suggestions = dayTickets.map(t => {
      let f: Record<string, any> = {};
      try { f = JSON.parse(t.final_json ?? '{}'); } catch { /* keep empty: shown as a plain row */ }
      return {
        time: timeOf(t.created_at), direction: t.direction, action: f.action ?? null, lots: f.lots ?? null, entry: f.entry ?? null,
        stopLoss: f.stop_loss ?? null, target: f.target ?? null, confidence: f.confidence ?? null, validation: t.validation_status, status: t.status,
        predictor: t.predictor ?? null, directionCorrect: t.direction_correct === null ? null : !!t.direction_correct,
        rationale: typeof f.rationale === 'string' ? f.rationale.slice(0, 240) : null,
      };
    });

    const closed = dayTrades.filter(t => t.status === 'CLOSED');
    const pnl = r2(dayTrades.reduce((a, t) => a + (t.pnl ?? 0), 0));
    const trade = dayTrades.map(t => ({
      time: timeOf(t.opened_at), mode: t.mode, action: t.action, status: t.status, result: t.result, pnl: t.pnl === null ? null : r2(t.pnl), exitReason: t.exit_reason,
    }));

    const judged = dayVotes.filter(v => v.direction_correct !== null).length;
    const judgedTickets = dayTickets.filter(t => t.direction_correct !== null);
    const totals = {
      tickets: dayTickets.length, validated: dayTickets.filter(t => t.validation_status === 'VALIDATED').length,
      trades: dayTrades.length, closed: closed.length, wins: closed.filter(t => t.result === 'WIN').length, losses: closed.filter(t => t.result === 'LOSS').length,
      pnl, judgedVotes: judged, correctVotes: dayVotes.filter(v => v.direction_correct === 1).length,
      ticketAccuracy: pct(judgedTickets.filter(t => t.direction_correct === 1).length, judgedTickets.length),
    };
    const rewardRows = dayRewards.map(r => ({ party: r.party === 'SYSTEM' ? 'System' : r.name ?? r.party, role: r.role, result: r.result, pnl: r2(r.pnl), from: r2(r.multiplier_before), to: r2(r.multiplier_after) }));

    // Improvements: what changed compared with the previous saved day, and with the 7-day history.
    const improvements: string[] = [];
    if (totals.judgedVotes) {
      const sevenDay = [...week.values()].reduce((a, r) => ({ j: a.j + r.judged, c: a.c + r.correct }), { j: 0, c: 0 });
      const today = pct(totals.correctVotes, totals.judgedVotes);
      const seven = pct(sevenDay.c, sevenDay.j);
      if (today !== null && seven !== null) improvements.push(`Direction accuracy today ${today}% (${totals.correctVotes}/${totals.judgedVotes} votes) against ${seven}% over the last 7 days.`);
    }
    if (snap && prev) {
      for (const a of snap.agents) {
        const before = prev.agents.find(x => x.agent === a.agent);
        if (before && before.trust_score !== a.trust_score) improvements.push(`${a.agent.replace(/_/g, ' ')} trust ${before.trust_score} → ${a.trust_score} (${a.trust_score > before.trust_score ? '+' : ''}${a.trust_score - before.trust_score}).`);
      }
      for (const m of snap.multipliers) {
        const before = prev.multipliers.find(x => x.party === m.party);
        if (before && before.multiplier !== m.multiplier) improvements.push(`${m.party === 'SYSTEM' ? 'System' : m.name ?? m.party} confidence multiplier ${r2(before.multiplier)} → ${r2(m.multiplier)}.`);
      }
      for (const m of snap.localModels) {
        const before = prev.localModels.find(x => x.model === m.model && x.horizon === m.horizon);
        if (before && before.accuracy !== null && m.accuracy !== null && Math.abs(before.accuracy - m.accuracy) >= 0.005)
          improvements.push(`Local model ${m.model} (${m.horizon}-day horizon) live accuracy ${r1(before.accuracy * 100)}% → ${r1(m.accuracy * 100)}%.`);
      }
    }
    for (const l of dayLimits.filter(x => x.status === 'APPLIED')) improvements.push(`Applied limit change: ${l.field} ${r2(l.current_value)} → ${r2(l.suggested_value)} (${l.reason}).`);

    // Logged changes and measured gains of the day (the improvement check runs at the EOD job).
    const dayLog = logRows.filter(r => r.day === date);
    for (const r of dayLog) if (r.detail !== NO_IMPROVEMENT) improvements.push(`${r.component.replace(/_/g, ' ')}: ${r.detail}`);
    const noImprovement = dayLog.filter(r => r.detail === NO_IMPROVEMENT).map(r => r.component);

    // Suggestions for the next session, from the same facts.
    const advice: string[] = [];
    for (const m of aiModels) if (m.sevenDayJudged >= 5 && m.sevenDayAccuracy !== null && m.sevenDayAccuracy < ACCURACY_FLOOR)
      advice.push(`${m.name} is at ${m.sevenDayAccuracy}% over 7 days: it keeps its low weight until its calls improve.`);
    if (!dayTickets.length) advice.push('No suggestion reached a ticket today. Review the rule blocks before changing any limit.');
    else if (!dayTrades.length) advice.push('Tickets were made but none was executed. In Manual mode check whether they were left for the user.');
    if (pnl < 0) advice.push(`Losing day (₹${pnl}). Check the exit reasons before changing limits.`);
    if (snap) {
      for (const a of snap.agents) if (a.trust_score < TRUST_WATCH) advice.push(`${a.agent.replace(/_/g, ' ')} trust is ${a.trust_score}: fix its failing checks to earn the daily reward back.`);
      for (const m of snap.localModels) if (m.beats_baseline === false && m.horizon === 1) advice.push(`Local model ${m.model} does not beat the baseline at 1 day: it stays advisory.`);
    }
    for (const l of dayLimits.filter(x => x.status === 'PENDING')) advice.push(`Limit suggestion for ${l.field} (${r2(l.current_value)} → ${r2(l.suggested_value)}) waits in Settings → Limits.`);

    const local = {
      predictions: dayPredictions.length,
      outlooks: Object.fromEntries(['BULLISH', 'BEARISH', 'SIDEWAYS', 'NO_RELIABLE_PREDICTION'].map(o => [o, dayPredictions.filter(p => p.outlook === o).length])),
      degraded: dayPredictions.filter(p => p.status !== 'OK').length,
      models: snap?.localModels ?? null,
    };

    return {
      date, summary: summaryByDay.get(date) ?? null, totals, aiModels, suggestions, trades: trade, rewards: rewardRows,
      local, agents: snap?.agents ?? null, multipliers: snap?.multipliers ?? null, improvements, noImprovement, advice,
      hasSnapshot: !!snap,
    };
  });

  return { days: report, generatedAt: nowIso() };
}

// Compact digest of the last 7 IST days for the AI analysis prompts (context only; never citable).
export async function learningDigest(env: Env) {
  const { days } = await dailyLearningReport(env, 7);
  return days.slice(0, 7).map(d => ({
    date: d.date,
    trades: d.totals.trades, wins: d.totals.wins, losses: d.totals.losses, pnl: d.totals.pnl,
    suggestions: d.totals.tickets, directionCorrect: d.totals.correctVotes, directionJudged: d.totals.judgedVotes,
    models: d.aiModels.map(m => ({ name: m.name, accuracy: m.accuracy, sevenDayAccuracy: m.sevenDayAccuracy, sevenDayJudged: m.sevenDayJudged })),
    improvements: d.improvements.slice(0, 5),
    advice: d.advice.slice(0, 5),
  }));
}

// Telegram: one short message per trading day, sent by the 16:45 EOD job after the snapshot is saved.
export async function sendDailyLearningSummary(env: Env, date: string) {
  const { days } = await dailyLearningReport(env, 1);
  const d = days.find(x => x.date === date);
  if (!d) return;
  const t = d.totals;
  const money = (v: number) => `${v < 0 ? '−' : ''}₹${Math.abs(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
  const lines = [
    `🧠 Daily learning ${date}`,
    `Trades ${t.trades} (${t.wins}W/${t.losses}L) · net ${money(t.pnl)}`,
    `Suggestions ${t.tickets} · direction ${t.judgedVotes ? `${Math.round((t.correctVotes / t.judgedVotes) * 100)}%` : '—'} (${t.correctVotes}/${t.judgedVotes})`,
    ...(d.improvements.length ? ['', 'What improved:', ...d.improvements.slice(0, 5).map(x => `• ${x}`)] : []),
    ...(d.advice.length ? ['', 'For the next session:', ...d.advice.slice(0, 5).map(x => `• ${x}`)] : []),
  ];
  await sendTelegram(env, lines.join('\n').slice(0, 3900));
}

// Helper for the EOD job: a failed report never blocks the reflection.
export const saveLearningSnapshotSafe = (env: Env, date: string) =>
  saveLearningSnapshot(env, date).catch(e => logSystemError(env, 'eod.learning_snapshot', 'WARN', e));
