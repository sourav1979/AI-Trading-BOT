// 12 — Coordination Manager: checks that the other agents run on time, really do their checks (proof of work),
// catch planted canaries, and don't contradict each other. Asks the user to Reward / Punish / Ignore on Telegram,
// and applies the decisions to each agent's trust score (below 60 = DEGRADED).
import type { Env } from '../env';
import { randomId } from '../lib/crypto';
import { nowIso } from '../lib/db';
import { recordAgentNotice as sendTelegram } from './notices';
import { isTradingDay } from '../lib/market';
import { AGENT_LABEL, AgentRun, canaryScope, isMarketHours, istMinutes, istNow, requestApproval, type AgentName } from './core';
import { agentVersion, enforceTrustFloor, logLifecycle, penaliseTraderNeo } from './lifecycle';

const SCHEDULE_MIN: Partial<Record<AgentName, number>> = {
  system_health: 5, communication_flow: 5, data_pipeline: 5, news_feed: 5, functional_checker: 5, security: 5,
  execution_guardian: 5, unauthorized_trade: 5, funds_margin: 5, trader_neo: 5, coordination_manager: 5,
};

// Synthetic faults, one per agent. They live only in canary_sandbox; agents read that table alongside real data.
export const CANARIES: { agent: AgentName; kind: string; payload: () => unknown }[] = [
  { agent: 'system_health', kind: 'stopped_process', payload: () => ({ name: 'atb-canary-test', status: 'stopped' }) },
  { agent: 'communication_flow', kind: 'failed_ingest', payload: () => ({ table: 'hist_candles_1m' }) },
  { agent: 'communication_flow', kind: 'ai_model_failure', payload: () => ({ name: 'Canary Model', model: 'mock/canary-v1', detail: 'Synthetic gateway timeout 504' }) },
  { agent: 'data_pipeline', kind: 'stale_candle', payload: () => ({ symbol: 'NIFTY', ts: new Date(Date.now() - 3600_000).toISOString() }) },
  { agent: 'news_feed', kind: 'news_duplicate', payload: () => ({ title: 'Canary: RBI keeps repo rate unchanged' }) },
  { agent: 'security', kind: 'secret_in_log', payload: () => ({ text: `error calling provider with key sk-ant-api03-${'X'.repeat(40)}` }) },
  { agent: 'security', kind: 'attack_probe', payload: () => ({ type: 'PATH_TRAVERSAL', path: '/api/../../etc/passwd' }) },
  { agent: 'execution_guardian', kind: 'orphan_position', payload: () => ({ symbol: 'NIFTY-CANARY-CE', expected: 65, have: 0 }) },
  { agent: 'unauthorized_trade', kind: 'unknown_order', payload: () => ({ symbol: 'NIFTY-CANARY-PE' }) },
  { agent: 'funds_margin', kind: 'stale_funds', payload: () => ({ at: new Date(Date.now() - 3600_000).toISOString() }) },
];

const TRUST_DEGRADED = 60;

export async function adjustTrust(env: Env, agent: string, delta: number, field: 'rewards' | 'punishments' | null) {
  // Trader Neo's drops take its own kill and regeneration rule (below 30 it is regenerated at 100).
  if (agent === 'trader_neo' && delta < 0) return penaliseTraderNeo(env, `${field ?? 'trust'} ${delta}`, -delta);
  const current = await env.DB.prepare('SELECT trust_score, generation FROM agent_scorecards WHERE agent = ?').bind(agent).first<{ trust_score: number; generation: number }>();
  const oldScore = current?.trust_score ?? 100;
  const oldGen = current?.generation ?? 1;
  const newScore = Math.max(0, oldScore + delta);
  const newVersion = agentVersion(newScore);
  const upgraded = newVersion > oldGen;
  const generation = Math.max(oldGen, newVersion);

  await env.DB.prepare(
    `UPDATE agent_scorecards SET trust_score = ?1,
       rewards = rewards + ?2, punishments = punishments + ?3,
       state = CASE WHEN ?1 < ${TRUST_DEGRADED} THEN 'DEGRADED' ELSE 'TRUSTED' END,
       generation = ?4, updated_at = ?5
     WHERE agent = ?6`,
  ).bind(newScore, field === 'rewards' ? 1 : 0, field === 'punishments' ? 1 : 0, generation, nowIso(), agent).run();

  if (upgraded) {
    const detail = `trust points reached ${newScore} (> ${(newVersion - 1) * 100}); upgraded from v${oldGen} to v${newVersion}`;
    await logLifecycle(env, agent, generation, 'UPGRADED', oldScore, newScore, detail);
    await sendTelegram(env, `🚀 Agent upgraded — ${AGENT_LABEL[agent as AgentName] ?? agent} v${newVersion}\nTrust points reached ${newScore} (> ${(newVersion - 1) * 100}). Upgraded to version v${newVersion} with upgraded capabilities.`).catch(() => {});
  }
}

// One review prompt per agent per day at most, so Telegram never floods.
async function review(env: Env, run: AgentRun, agent: AgentName, kind: 'misbehaving' | 'praise', text: string) {
  const today = istNow().toISOString().slice(0, 10);
  const recent = await env.DB.prepare("SELECT 1 FROM telegram_approvals WHERE kind = 'AGENT_REVIEW' AND json_extract(payload_json, '$.agent') = ? AND json_extract(payload_json, '$.type') = ? AND created_at >= ?").bind(agent, kind, `${today}T00:00:00`).first();
  if (recent) return;
  const icon = kind === 'praise' ? '🏆' : '🕵️';
  await requestApproval(env, { kind: 'AGENT_REVIEW', buttons: 'review', text: `${icon} Coordination Manager — ${AGENT_LABEL[agent]}\n${text}`, payload: { agent, type: kind } });
  run.check(`review prompt sent for ${agent}`);
}

// One penalty per incident. The incident key is claimed in the ledger (agent_state, whose key is the primary key) before
// trust moves, so repeated or overlapping manager runs cannot apply the same incident twice.
export async function penalizeOnce(env: Env, incident: string, agent: AgentName, delta: number, field: 'rewards' | 'punishments' | null) {
  const mark = await env.DB.prepare("INSERT OR IGNORE INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3)")
    .bind(`penalty.${incident}`, JSON.stringify({ agent, delta }), nowIso()).run();
  if (!mark.meta.changes) return false;
  await adjustTrust(env, agent, delta, field);
  return true;
}

// The outcome is recorded against the exact canary that was planted (canary_id), never by agent and type: two overlapping
// canaries of the same kind must not be credited to each other. Only the first outcome is kept.
export async function recordCanaryOutcome(env: Env, canaryId: string, outcome: 'CAUGHT' | 'MISSED', detectedAt: string | null) {
  await env.DB.prepare('UPDATE canary_tests SET outcome = ?, detected_at = ? WHERE canary_id = ? AND outcome IS NULL')
    .bind(outcome, detectedAt, canaryId).run();
}

// Closes only the findings raised by this canary (scope = canary:<id>); other canaries' findings stay as they are.
export async function resolveCanaryFindings(env: Env, canaryId: string) {
  await env.DB.prepare('UPDATE agent_findings SET resolved_at = ? WHERE is_canary = 1 AND scope = ? AND resolved_at IS NULL')
    .bind(nowIso(), canaryScope(canaryId)).run();
}

// Canary planting slots (IST): 08:30 pre-market, then :00 in two pseudo-random session hours. Planting once per slot,
// not on every manager run, keeps the canary count fixed now that the manager runs every minute.
export const plantSlot = (ist: Date, seed: number) => {
  const h = ist.getUTCHours(), mins = istMinutes(ist);
  if (mins === 8 * 60 + 30) return true;
  if (mins % 60 !== 0 || !isMarketHours(ist)) return false;
  return [10 + (seed % 2), 12 + ((seed >> 1) % 2), 14].includes(h);
};

// ---- Daily automatic review (user decision 2026-10-13) ----
export const DAILY_REWARD = 5, IDLE_PUNISH = 5, LOW_SCORE = 85, LOW_DAYS = 5, LOW_PUNISH = 15;

// An agent that did not run in the last 24 h is punished, except the analysis-only agents (validator, refiner,
// data readiness) on weekends/holidays or when no analysis ran — they have nothing to do then.
export const idlePunishable = (ran: boolean, scheduled: boolean, tradingDay: boolean, analysisRan: boolean) => !ran && (scheduled || (tradingDay && analysisRan));

// A clean day: the agent ran in the last 24 h, its latest run did not error, it never reported results without doing
// checks, missed no planted test fault and drew no "misbehaving" review.
export interface DayRecord { ran: boolean; lastError: boolean; zeroCheckRuns: number; missedCanaries: number; flagged: number }
export const cleanDay = (d: DayRecord) => d.ran && !d.lastError && d.zeroCheckRuns === 0 && d.missedCanaries === 0 && d.flagged === 0;

// Below LOW_SCORE: remember since when; once that is more than LOW_DAYS days ago, punish and restart the clock.
export function lowScoreStep(score: number, lowSince: string | null, now: Date): { punish: boolean; lowSince: string | null } {
  if (score >= LOW_SCORE) return { punish: false, lowSince: null };
  if (!lowSince) return { punish: false, lowSince: now.toISOString() };
  if (now.getTime() - Date.parse(lowSince) > LOW_DAYS * 86400_000) return { punish: true, lowSince: now.toISOString() };
  return { punish: false, lowSince };
}

async function dailyReview(env: Env, run: AgentRun) {
  const today = istNow().toISOString().slice(0, 10);
  const done = await env.DB.prepare("SELECT value_json FROM agent_state WHERE key = 'coordinator.daily_review'").first<{ value_json: string }>();
  if (done && JSON.parse(done.value_json) === today) return;
  const dayAgo = new Date(Date.now() - 86400_000).toISOString();
  const lowSince: Record<string, string> = JSON.parse((await env.DB.prepare("SELECT value_json FROM agent_state WHERE key = 'coordinator.low_since'").first<{ value_json: string }>())?.value_json ?? '{}');
  const cards = (await env.DB.prepare(`SELECT s.agent, s.trust_score, h.last_run_at, h.last_status,
      (SELECT COUNT(*) FROM agent_evidence e WHERE e.agent = s.agent AND e.run_at >= ?1 AND e.checks_performed = 0) AS zero_runs,
      (SELECT COUNT(*) FROM canary_tests c WHERE c.target_agent = s.agent AND c.planted_at >= ?1 AND c.outcome = 'MISSED') AS missed,
      (SELECT COUNT(*) FROM telegram_approvals a WHERE a.kind = 'AGENT_REVIEW' AND a.created_at >= ?1 AND json_extract(a.payload_json, '$.agent') = s.agent AND json_extract(a.payload_json, '$.type') = 'misbehaving') AS flagged
    FROM agent_scorecards s LEFT JOIN agent_heartbeats h ON h.agent = s.agent`).bind(dayAgo)
    .all<{ agent: AgentName; trust_score: number; last_run_at: string | null; last_status: string | null; zero_runs: number; missed: number; flagged: number }>()).results;
  run.check('daily agent review', cards.length);
  const tradingDay = await isTradingDay(env);
  const analysisRan = !!(await env.DB.prepare("SELECT 1 FROM ai_analysis_runs WHERE at >= ? AND status IN ('TICKET', 'NO_TRADE', 'ERROR', 'AI_UNAVAILABLE') LIMIT 1").bind(dayAgo).first());
  const rewarded: string[] = [], punished: string[] = [], lines: string[] = [];
  for (const c of cards) {
    let score = c.trust_score;
    const day: DayRecord = { ran: !!c.last_run_at && c.last_run_at >= dayAgo, lastError: c.last_status === 'ERROR', zeroCheckRuns: c.zero_runs, missedCanaries: c.missed, flagged: c.flagged };
    if (cleanDay(day)) {
      await adjustTrust(env, c.agent, +DAILY_REWARD, 'rewards');
      score = score + DAILY_REWARD;
      const v = agentVersion(score);
      rewarded.push(`${AGENT_LABEL[c.agent]} v${v} → ${score}`);
    }
    const idle = idlePunishable(day.ran, c.agent in SCHEDULE_MIN, tradingDay, analysisRan);
    if (idle) {
      await adjustTrust(env, c.agent, -IDLE_PUNISH, 'punishments'); score = Math.max(0, score - IDLE_PUNISH);
      punished.push(`${AGENT_LABEL[c.agent]} −${IDLE_PUNISH} idle → ${score}`);
      run.find({ severity: 'WARN', title: `${AGENT_LABEL[c.agent]} agent punished: idle for 24 hours`, detail: `trust now ${score}` });
    }
    const step = lowScoreStep(score, lowSince[c.agent] ?? null, new Date());
    if (step.punish) {
      await adjustTrust(env, c.agent, -LOW_PUNISH, 'punishments'); score = Math.max(0, score - LOW_PUNISH);
      punished.push(`${AGENT_LABEL[c.agent]} −${LOW_PUNISH} low ${LOW_DAYS}+ days → ${score}`);
      run.find({ severity: 'WARN', title: `${AGENT_LABEL[c.agent]} agent punished: trust below ${LOW_SCORE} for more than ${LOW_DAYS} days`, detail: `trust now ${score}` });
    }
    if (step.lowSince) lowSince[c.agent] = step.lowSince; else delete lowSince[c.agent];
    if (!cleanDay(day) && (day.ran || idle)) lines.push(`${AGENT_LABEL[c.agent]} (${score}): ${[!day.ran && 'did not run', day.lastError && 'last run failed', day.zeroCheckRuns && `${day.zeroCheckRuns} run(s) with no checks`, day.missedCanaries && `missed ${day.missedCanaries} test fault(s)`, day.flagged && `${day.flagged} misbehaviour flag(s)`].filter(Boolean).join(', ')}`);
  }
  await env.DB.batch([
    env.DB.prepare("INSERT INTO agent_state (key, value_json, updated_at) VALUES ('coordinator.low_since', ?1, ?2) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at").bind(JSON.stringify(lowSince), nowIso()),
    env.DB.prepare("INSERT INTO agent_state (key, value_json, updated_at) VALUES ('coordinator.daily_review', ?1, ?2) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at").bind(JSON.stringify(today), nowIso()),
  ]);
  if (rewarded.length || punished.length || lines.length) {
    const text = [`📋 Coordination Manager — daily agent review ${today}`,
      rewarded.length ? `🏆 Rewarded +${DAILY_REWARD} (clean day): ${rewarded.join(', ')}` : '',
      punished.length ? `⚠️ Punished: ${punished.join(', ')}` : '',
      lines.length ? `Not rewarded today:\n${lines.map(l => `• ${l}`).join('\n')}` : ''].filter(Boolean).join('\n');
    await sendTelegram(env, text).catch(() => { /* the Communication Flow agent reports Telegram outages */ });
  }
}

export const RECURRING_PUNISH = 2;
export const LIE_PUNISH = 15;

// Pure: a heartbeat claim is unrecorded when it is more than two minutes newer than the agent's latest evidence row
// (both are written in one batch, so an honest run is within milliseconds).
export const unrecordedClaim = (claimed: string, recorded: string | null) =>
  Date.parse(claimed) - (recorded ? Date.parse(recorded) : 0) > 2 * 60_000;

// An agent whose real issue has stayed open for over a day and is still reported is punished once per IST day.
async function punishRecurringIssues(run: AgentRun) {
  const { env } = run;
  const day = istNow().toISOString().slice(0, 10);
  const dayAgo = new Date(Date.now() - 86400_000).toISOString();
  const rows = (await env.DB.prepare(`SELECT agent, COUNT(*) AS n FROM agent_findings
      WHERE resolved_at IS NULL AND is_canary = 0 AND severity IN ('WARN', 'CRITICAL') AND agent != 'coordination_manager'
        AND at < ?1 AND last_seen_at >= ?1 GROUP BY agent`).bind(dayAgo).all<{ agent: AgentName; n: number }>()).results;
  run.check('recurring unfixed issues', rows.length);
  const lines: string[] = [];
  for (const r of rows) {
    const mark = await env.DB.prepare("INSERT OR IGNORE INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3)")
      .bind(`recurring.${r.agent}.${day}`, JSON.stringify({ open: r.n }), nowIso()).run();
    if (!mark.meta.changes) continue;
    await adjustTrust(env, r.agent, -RECURRING_PUNISH, 'punishments');
    run.find({ severity: 'WARN', title: `${AGENT_LABEL[r.agent]} agent punished: unfixed issue reported again`, detail: `${r.n} issue(s) open over a day; trust −${RECURRING_PUNISH}` });
    lines.push(`• ${AGENT_LABEL[r.agent]}: ${r.n} issue(s) open over a day and still reported, −${RECURRING_PUNISH} trust`);
  }
  if (lines.length) {
    await sendTelegram(env, `⚠️ Recurring unfixed issues — punished\n${lines.join('\n')}\nFix the issue to stop the punishment.`).catch(() => { /* Communication Flow reports outages */ });
  }
}

export async function coordinationManager(run: AgentRun, opts: { plantCanaries: boolean }) {
  const { env } = run;
  // Supersede old, unanswered review prompts under the user's standing delegation.
  await env.DB.prepare(`UPDATE telegram_approvals SET status = 'IGNORE', applied_at = ?, user_note = 'Superseded by autonomous Coordinator'
    WHERE kind IN ('AGENT_REVIEW', 'AGENT_FIX') AND status = 'PENDING'`).bind(nowIso()).run();

  // 1) Apply the user's Reward / Punish / Ignore decisions.
  const decided = await env.DB.prepare("SELECT id, status, payload_json FROM telegram_approvals WHERE kind = 'AGENT_REVIEW' AND status IN ('REWARD', 'PUNISH', 'IGNORE', 'EXPIRED') AND applied_at IS NULL").all<{ id: string; status: string; payload_json: string }>();
  run.check('pending review decisions', decided.results.length);
  for (const d of decided.results) {
    const { agent } = JSON.parse(d.payload_json ?? '{}');
    if (agent && d.status === 'REWARD') await adjustTrust(env, agent, +5, 'rewards');
    if (agent && d.status === 'PUNISH') await adjustTrust(env, agent, -15, 'punishments');
    await env.DB.prepare('UPDATE telegram_approvals SET applied_at = ? WHERE id = ?').bind(nowIso(), d.id).run();
  }

  // 1b) Trust floor: warn below 40, kill and regenerate below 35 (user decision 2026-10-26).
  await enforceTrustFloor(run);

  // 2) On time? Each agent must have run within twice its schedule.
  const hb = await env.DB.prepare('SELECT agent, last_run_at, last_status FROM agent_heartbeats').all<{ agent: AgentName; last_run_at: string; last_status: string }>();
  run.check('agent heartbeats', hb.results.length);
  run.input(hb.results);
  // An agent that has never run is timed from when monitoring started (first coordinator run), not flagged at once —
  // otherwise every fresh deploy reports the 30- and 60-minute agents as "never ran" before their first slot.
  await env.DB.prepare("INSERT OR IGNORE INTO agent_state (key, value_json, updated_at) VALUES ('coordinator.started_at', ?1, ?1)").bind(JSON.stringify(nowIso())).run();
  const started = JSON.parse((await env.DB.prepare("SELECT value_json FROM agent_state WHERE key = 'coordinator.started_at'").first<{ value_json: string }>())!.value_json) as string;
  for (const [agent, every] of Object.entries(SCHEDULE_MIN) as [AgentName, number][]) {
    const h = hb.results.find(x => x.agent === agent);
    const late = Date.now() - Date.parse(h?.last_run_at ?? started) > 2 * every * 60_000 + 5 * 60_000;
    if (late) {
      run.find({ severity: 'WARN', title: `${AGENT_LABEL[agent]} agent missed its schedule`, detail: h ? `last ran ${h.last_run_at}` : 'never ran' });
      await review(env, run, agent, 'misbehaving', `Missed its schedule (expected every ${every} min; last run ${h?.last_run_at ?? 'never'}). Punish, reward or ignore?`);
    }
    if (h?.last_status === 'ERROR') run.find({ severity: 'WARN', title: `${AGENT_LABEL[agent]} agent is failing to complete its checks` });
  }

  // 3) Proof of work & anti-faking enforcement: agents that fake work or skip checks to earn rewards are punished immediately.
  for (const agent of Object.keys(SCHEDULE_MIN) as AgentName[]) {
    if (agent === 'coordination_manager') continue;
    // run_at is the insert time, so (run_at, id) is newest-first like id alone, and the (agent, run_at) index serves it
    // without reading every row of the agent (ORDER BY id read about 5k rows per call).
    const ev = await env.DB.prepare('SELECT id, run_at, checks_performed, input_hash FROM agent_evidence WHERE agent = ? ORDER BY run_at DESC, id DESC LIMIT 6').bind(agent).all<{ id: number; run_at: string; checks_performed: number; input_hash: string }>();
    run.check(`evidence for ${agent}`, ev.results.length);
    const zeroRun = ev.results.find(e => e.checks_performed === 0);
    if (zeroRun) {
      // The finding stays open while the zero-check row is in the window; the −15 is applied once per evidence row.
      await penalizeOnce(env, `zero.${agent}.${zeroRun.id}`, agent, -15, 'punishments');
      run.find({
        severity: 'CRITICAL',
        title: `${AGENT_LABEL[agent]} agent caught faking work: zero checks executed`,
        detail: `Reason: Agent reported "OK" while executing 0 checks to artificially inflate clean days and collect rewards.\nHow to fix: Trust score penalized by 15. The agent's run cycle has been flagged and clean-day rewards withheld.`,
      });
      await review(env, run, agent, 'misbehaving', 'Caught faking execution with zero checks performed to collect rewards. Punished −15 trust.');
    }
    // 3b) Lying about work: the heartbeat claims a run that has no evidence record. Punished once per claimed run.
    const claim = hb.results.find(x => x.agent === agent)?.last_run_at;
    if (claim) {
      const rec = ev.results[0];
      if (unrecordedClaim(claim, rec?.run_at ?? null)) {
        const mark = await env.DB.prepare("INSERT OR IGNORE INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3)")
          .bind(`lie.${agent}.${claim}`, JSON.stringify({ claim, record: rec?.run_at ?? null }), nowIso()).run();
        if (mark.meta.changes) {
          await adjustTrust(env, agent, -LIE_PUNISH, 'punishments');
          run.find({ severity: 'CRITICAL', title: `${AGENT_LABEL[agent]} agent lied about its work: claimed a run with no record`,
            detail: `Reason: heartbeat says it ran at ${claim}, but no evidence record exists for that run.\nHow to fix: Trust penalized by ${LIE_PUNISH}. The agent must record every check it performs.` });
        }
      }
    }
    if (agent === 'data_pipeline' && isMarketHours() && istMinutes() > 10 * 60 && ev.results.length === 6 && new Set(ev.results.map(e => e.input_hash)).size === 1) {
      // One penalty per static input hash: the same stuck feed is one incident however many runs see it.
      await penalizeOnce(env, `static.data_pipeline.${ev.results[0].input_hash}`, 'data_pipeline', -10, 'punishments');
      run.find({
        severity: 'CRITICAL',
        title: 'Data Pipeline agent punished: replaying stale inputs to earn rewards',
        detail: 'Reason: Last 6 runs saw identical input hash during live market hours — reading cached or faked data.\nHow to fix: Trust score penalized by 10. Data daemons must stream real-time ticks.',
      });
      await review(env, run, 'data_pipeline', 'misbehaving', 'Replayed identical input data during live market hours to claim activity. Punished −10 trust.');
    }
  }

  // 4) Canaries: judge the ones planted ≥ 10 min ago (since agents run every 5 min), then plant new ones on schedule.
  const due = await env.DB.prepare('SELECT id, target_agent, kind, caught_at FROM canary_sandbox WHERE planted_at <= ?').bind(new Date(Date.now() - 10 * 60_000).toISOString()).all<{ id: string; target_agent: AgentName; kind: string; caught_at: string | null }>();
  run.check('canaries to judge', due.results.length);
  for (const c of due.results) {
    const outcome = c.caught_at ? 'CAUGHT' : 'MISSED';
    await recordCanaryOutcome(env, c.id, outcome, c.caught_at);
    if (outcome === 'MISSED') {
      await penalizeOnce(env, `canary.${c.id}`, c.target_agent, -10, null);
      run.find({ severity: 'WARN', title: `${AGENT_LABEL[c.target_agent]} agent missed a planted test fault`, detail: c.kind });
      await review(env, run, c.target_agent, 'misbehaving', `Missed a planted test fault (${c.kind.replace(/_/g, ' ')}) — trust −10. Punish further, reward or ignore?`);
    }
    await env.DB.prepare('DELETE FROM canary_sandbox WHERE id = ?').bind(c.id).run();
    // Canary findings are housekeeping, not real problems.
    await resolveCanaryFindings(env, c.id);
  }
  if (opts.plantCanaries) {
    for (const c of CANARIES) {
      const canaryId = randomId('cn');
      await env.DB.batch([
        env.DB.prepare('INSERT INTO canary_sandbox (id, target_agent, kind, payload) VALUES (?, ?, ?, ?)').bind(canaryId, c.agent, c.kind, JSON.stringify(c.payload())),
        env.DB.prepare('INSERT INTO canary_tests (target_agent, canary_type, canary_id) VALUES (?, ?, ?)').bind(c.agent, c.kind, canaryId),
      ]);
    }
    run.check(`planted ${CANARIES.length} canaries`);
  }

  // 5) Praise real catches (critical findings first seen since the last coordinator run).
  const since = (await env.DB.prepare("SELECT last_run_at FROM agent_heartbeats WHERE agent = 'coordination_manager'").first<{ last_run_at: string }>())?.last_run_at ?? new Date(Date.now() - 3600_000).toISOString();
  const catches = await env.DB.prepare("SELECT agent, title FROM agent_findings WHERE is_canary = 0 AND severity = 'CRITICAL' AND at >= ? AND agent != 'coordination_manager'").bind(since).all<{ agent: AgentName; title: string }>();
  run.check('new real critical catches', catches.results.length);
  for (const c of catches.results) await review(env, run, c.agent, 'praise', `Caught a real problem: "${c.title}". Reward it?`);

  // 6) Cross-agent consistency: Data Pipeline says live data is fine while the live daemon is silent.
  if (isMarketHours() && istMinutes() > 9 * 60 + 30) {
    const liveHb = await env.DB.prepare("SELECT last_seen_at FROM daemon_heartbeats WHERE daemon = 'atb-live'").first<{ last_seen_at: string }>();
    const dpOpen = await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_findings WHERE agent = 'data_pipeline' AND resolved_at IS NULL AND is_canary = 0").first<{ n: number }>();
    run.check('cross-check live daemon vs data pipeline', 2);
    if (liveHb && Date.now() - Date.parse(liveHb.last_seen_at) > 10 * 60_000 && (dpOpen?.n ?? 0) === 0) {
      run.find({ severity: 'WARN', title: 'Agents disagree: live daemon is silent but Data Pipeline reports no problem' });
      await review(env, run, 'data_pipeline', 'misbehaving', 'The live-feed daemon has been silent for 10+ minutes but this agent reports no data problem. Punish, reward or ignore?');
    }
  }

  // 7) Behaviour checks for the prediction agents: a validator that approves everything is rubber-stamping.
  const v = await env.DB.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN validation_status = 'VALIDATED' THEN 1 ELSE 0 END) AS ok FROM (SELECT validation_status FROM trade_tickets WHERE json_extract(final_json, '$.action') != 'NO_TRADE' ORDER BY created_at DESC LIMIT 20)").first<{ n: number; ok: number | null }>();
  run.check('validator approval rate (last 20 tradeable tickets)', v?.n ?? 0);
  if ((v?.n ?? 0) >= 10 && v?.ok === v?.n) {
    run.find({ severity: 'WARN', title: 'Prediction Validator approved every recent ticket', detail: `${v?.ok}/${v?.n} approved — possible rubber-stamping` });
    await review(env, run, 'prediction_validator', 'misbehaving', `Approved ${v?.ok}/${v?.n} of the last tradeable tickets (100%) — possible rubber-stamping. Punish, reward or ignore?`);
  }

  // 8) Daily automatic review (once per IST day, after 16:00): a clean day earns +5, and an agent below 85 for more
  //    than 5 days is punished −15 (then the 5-day clock restarts); an idle agent is punished −5.
  if (istMinutes() >= 16 * 60) await dailyReview(env, run);

  // 9) Recurring unfixed issues (user decision 2026-10-26): an agent whose WARN/CRITICAL finding has been open for more
  //    than a day and is still being reported loses 2 trust, once per agent per day, until the issue is fixed.
  await punishRecurringIssues(run);

  // Housekeeping: keep 7 days of evidence and resolved findings. Once an hour is enough for a 7-day window.
  if (new Date().getUTCMinutes() >= 5) return;
  const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM agent_evidence WHERE run_at < ?').bind(weekAgo),
    env.DB.prepare('DELETE FROM agent_findings WHERE resolved_at IS NOT NULL AND resolved_at < ?').bind(weekAgo),
  ]);
}
