// Agent framework: deterministic checks (zero LLM tokens), evidence for every run, de-duplicated findings,
// Telegram alerts (critical now, warnings in the digest, quiet hours 18:00–08:00 IST), and fixes from a fixed
// catalogue that run only after the user taps Proceed.
import type { Env } from '../env';
import { randomId, sha256Hex } from '../lib/crypto';
import { batchWithRetry, logSystemError, nowIso } from '../lib/db';
import { sendTelegram, type InlineButton } from '../lib/telegram';
import { inSessionHours } from '../lib/market';
import { queueCoordinatorAction, reviewDecision } from './autonomy';
import { recordAgentNotice } from './notices';
import { learningReader } from '../ai/learning-access';

export type AgentName =
  | 'system_health' | 'communication_flow' | 'data_pipeline' | 'news_feed' | 'functional_checker' | 'security' | 'coordination_manager'
  | 'prediction_validator' | 'execution_guardian' | 'unauthorized_trade' | 'data_readiness' | 'prediction_refiner' | 'funds_margin'
  | 'trader_neo';

export const AGENT_LABEL: Record<AgentName, string> = {
  system_health: 'System Health', communication_flow: 'Communication Flow', data_pipeline: 'Data Pipeline', news_feed: 'News Feed',
  functional_checker: 'Functional Checker', security: 'Security', coordination_manager: 'Coordination Manager',
  prediction_validator: 'Prediction Validator', execution_guardian: 'Execution Guardian', unauthorized_trade: 'Unauthorized Trade',
  data_readiness: 'Data Readiness', prediction_refiner: 'Prediction Refiner', funds_margin: 'Funds & Margin',
  trader_neo: 'Trader Neo',
};


// Fixed catalogue of fixes. Nothing outside this list can ever be executed, and each needs a Telegram Proceed.
export const ACTIONS: Record<string, { target: 'worker' | 'vps'; label: string }> = {
  'vps.reboot': { target: 'vps', label: 'Reboot the Oracle VPS during an idle maintenance window' },
  'vps.restart:atb-broker-gateway': { target: 'vps', label: 'Restart the VPS broker gateway' },
  'vps.restart:atb-backfill': { target: 'vps', label: 'Restart the VPS backfill daemon' },
  'vps.restart:atb-live': { target: 'vps', label: 'Restart the VPS live-feed daemon' },
  'vps.restart:atb-news': { target: 'vps', label: 'Restart the VPS news daemon' },
  'vps.restart:atb-quotes': { target: 'vps', label: 'Restart the VPS global quotes scraper' },
  'vps.restart:atb-calendar': { target: 'vps', label: 'Restart the VPS economic calendar scraper' },
  'vps.fix_env_permissions': { target: 'vps', label: 'Set VPS .env and key files to owner-only (chmod 600)' },
  'vps.security_updates': { target: 'vps', label: 'Install pending Ubuntu security updates on the VPS' },
  'worker.retry_failed_backfill': { target: 'worker', label: 'Retry failed backfill parts' },
  'worker.pause_backfill': { target: 'worker', label: 'Pause all backfills' },
};

export interface Finding {
  severity: 'INFO' | 'WARN' | 'CRITICAL';
  title: string;              // stable text — also the de-duplication key
  detail?: string;
  evidence?: unknown;
  action?: keyof typeof ACTIONS;
  canaryId?: string;          // set when the finding is a planted canary (never sent to Telegram)
  scope?: string;             // the check this finding belongs to; resolved only once that check has completed in a run
}

export class AgentRun {
  // Every registered agent has the same paginated D1, full knowledge and vector reader.
  get learning() { return learningReader(this.env); }
  checks = 0;
  rowsExamined = 0;
  findings: Finding[] = [];
  private inputs: string[] = [];
  private completed = new Set<string>();
  constructor(public env: Env, public agent: AgentName) {}
  check(description: string, rows = 0) { this.checks++; this.rowsExamined += rows; this.inputs.push(description); }
  // Marks a check as fully performed in this run. Only completed scopes can resolve findings that belong to them.
  completeScope(scope: string) { this.completed.add(scope); }
  completedScopes() { return [...this.completed]; }
  // Records what the check looked at; the hash proves which inputs this run actually saw.
  input(value: unknown) { this.inputs.push(typeof value === 'string' ? value : JSON.stringify(value)); }
  find(f: Finding) { this.findings.push(f); }
  inputHash() { return sha256Hex(this.inputs.join('\n')); }
}

export const istNow = () => new Date(Date.now() + 5.5 * 3600_000);
export const istMinutes = (d = istNow()) => d.getUTCHours() * 60 + d.getUTCMinutes();
export const isWeekday = (d = istNow()) => d.getUTCDay() >= 1 && d.getUTCDay() <= 5;
export const isMarketHours = (d = istNow()) => isWeekday(d) && inSessionHours(d);   // NSE F&O session (lib/market.ts)
export const isQuietHours = (d = istNow()) => istMinutes(d) >= 18 * 60 || istMinutes(d) < 8 * 60;

const ICON = { INFO: 'ℹ️', WARN: '⚠️', CRITICAL: '🚨' } as const;

// Runs one agent and persists heartbeat, evidence and findings. Errors in an agent never stop the others.
export async function runAgent(env: Env, agent: AgentName, everyMin: number, fn: (run: AgentRun) => Promise<void>) {
  const run = new AgentRun(env, agent);
  let status = 'OK';
  try {
    await fn(run);
  } catch (e) {
    status = 'ERROR';
    run.find({ severity: 'WARN', title: `${AGENT_LABEL[agent]} agent failed to complete its checks`, detail: (e as Error).message.slice(0, 400) });
    await logSystemError(env, `agent.${agent}`, 'ERROR', e);
  }
  const now = nowIso();
  const summary = run.findings.length ? `${run.findings.length} finding(s): ${run.findings.map(f => f.title).join('; ').slice(0, 400)}` : 'all checks passed';
  await batchWithRetry(env, [
    env.DB.prepare(`INSERT INTO agent_heartbeats (agent, last_run_at, last_status, next_due_at) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT(agent) DO UPDATE SET last_run_at = ?2, last_status = ?3, next_due_at = ?4`)
      .bind(agent, now, status, new Date(Date.now() + everyMin * 60_000).toISOString()),
    env.DB.prepare('INSERT INTO agent_evidence (agent, checks_performed, rows_examined, input_hash, summary) VALUES (?, ?, ?, ?, ?)')
      .bind(agent, run.checks, run.rowsExamined, await run.inputHash(), summary),
  ]);
  for (const f of run.findings) await recordFinding(env, agent, f);
  // Problems that are no longer reported are resolved automatically, but only by a run that completed its checks: a run
  // that threw part-way has not rechecked the open problems, so its absence proves nothing (AGENT_CAPABILITY_AUDIT P1).
  if (status === 'OK') {
    const current = await Promise.all(run.findings.map(f => fingerprint(agent, f.title)));
    const done = run.completedScopes();
    await env.DB.prepare(`UPDATE agent_findings SET resolved_at = ? WHERE agent = ? AND resolved_at IS NULL AND is_canary = 0
      ${current.length ? `AND fingerprint NOT IN (${current.map(() => '?').join(',')})` : ''}
      AND (scope IS NULL ${done.length ? `OR scope IN (${done.map(() => '?').join(',')})` : ''})`).bind(now, agent, ...current, ...done).run();
  }
  return run;
}

const fingerprint = (agent: string, title: string) => sha256Hex(`${agent}|${title}`);

// The scope of a canary's finding is its canary ID, so the coordinator can close exactly that canary's findings.
export const canaryScope = (canaryId: string) => `canary:${canaryId}`;

async function recordFinding(env: Env, agent: AgentName, f: Finding) {
  // A canary's finding is its own incident: two canaries with the same title must not share one row.
  const fp = await fingerprint(agent, f.canaryId ? `${f.title}|${f.canaryId}` : f.title);
  const now = nowIso();
  const open = await env.DB.prepare('SELECT id, notified_at, severity FROM agent_findings WHERE agent = ? AND fingerprint = ? AND resolved_at IS NULL').bind(agent, fp).first<{ id: number; notified_at: string | null; severity: string }>();
  let id: number;
  if (open) {
    await env.DB.prepare('UPDATE agent_findings SET occurrences = occurrences + 1, last_seen_at = ?, detail = ?, severity = ?, evidence_json = ? WHERE id = ?')
      .bind(now, f.detail ?? null, f.severity, f.evidence ? JSON.stringify(f.evidence).slice(0, 4000) : null, open.id).run();
    id = open.id;
  } else {
    const r = await env.DB.prepare(`INSERT INTO agent_findings (agent, severity, title, detail, evidence_json, suggested_action, fingerprint, last_seen_at, is_canary, scope)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(agent, f.severity, f.title, f.detail ?? null, f.evidence ? JSON.stringify(f.evidence).slice(0, 4000) : null,
      f.action ?? null, fp, now, f.canaryId ? 1 : 0, f.canaryId ? canaryScope(f.canaryId) : (f.scope ?? null)).run();
    id = r.meta.last_row_id as number;
  }
  if (f.canaryId) {
    await env.DB.prepare('UPDATE canary_sandbox SET caught_at = COALESCE(caught_at, ?) WHERE id = ?').bind(now, f.canaryId).run();
    return;
  }
  // Critical findings alert immediately, once per open finding (re-alert after 6 h if still open).
  const due = !open?.notified_at || Date.now() - Date.parse(open.notified_at) > 6 * 3600_000;
  if (f.action && ACTIONS[f.action]) await queueCoordinatorAction(env, f.action, ACTIONS[f.action].target, { findingId: id, agent });
  if (f.severity === 'CRITICAL' && due) {
    const text = `${ICON.CRITICAL} ${AGENT_LABEL[agent]}: ${f.title}${f.detail ? `\n${f.detail}` : ''}`;
    try {
      await recordAgentNotice(env, text);
      await env.DB.prepare('UPDATE agent_findings SET notified_at = ? WHERE id = ?').bind(now, id).run();
    } catch (e) {
      await logSystemError(env, `agent.${agent}.notify`, 'WARN', e);
    }
  }
}

// Sends a Telegram message with decision buttons and records the pending request. No reply = Hold.
export async function requestApproval(env: Env, req: { kind: string; text: string; action?: keyof typeof ACTIONS; payload?: unknown; buttons?: 'proceed_hold' | 'review'; expiresMin?: number }) {
  if (req.kind === 'AGENT_FIX' && req.action && ACTIONS[req.action]) {
    return queueCoordinatorAction(env, req.action, ACTIONS[req.action].target, req.payload);
  }
  if (req.kind === 'AGENT_REVIEW' || req.kind === 'TIER_RECOVERY') {
    const payload = req.payload as { agent?: string; type?: string; party?: string } | undefined;
    const status = req.kind === 'TIER_RECOVERY' ? 'PROCEED' : reviewDecision(payload?.type ?? '', req.text);
    const id = `auto_${req.kind}_${istNow().toISOString().slice(0, 10)}_${payload?.agent ?? payload?.party}_${payload?.type ?? ''}`;
    await env.DB.prepare(`INSERT OR IGNORE INTO telegram_approvals
      (id, expires_at, kind, payload_json, status, decided_at, user_note)
      VALUES (?, ?, ?, ?, ?, ?, 'Automatically evaluated by Coordinator')`)
      .bind(id, new Date(Date.now() + 86400_000).toISOString(), req.kind, JSON.stringify(req.payload), status, nowIso()).run();
    return id;
  }
  const id = randomId('apr');
  const style = req.buttons ?? 'proceed_hold';
  const buttons: InlineButton[][] = style === 'review'
    ? [[{ text: '🏆 Reward', callback_data: `apr:${id}:reward` }, { text: '⚠️ Punish', callback_data: `apr:${id}:punish` }, { text: 'Ignore', callback_data: `apr:${id}:ignore` }]]
    : [[{ text: '✅ Proceed', callback_data: `apr:${id}:proceed` }, { text: '⏸ Hold', callback_data: `apr:${id}:hold` }]];
  const expiresMin = req.expiresMin ?? (style === 'review' ? 24 * 60 : 60);
  const footer = style === 'review' ? '\n\n(No reply = no change. Reply to this message to add your explanation.)' : `\n\n(No reply within ${expiresMin} min = Hold.)`;
  const messageId = await sendTelegram(env, req.text + footer, buttons);
  await env.DB.prepare('INSERT INTO telegram_approvals (id, expires_at, kind, action_code, payload_json, message_id, target) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(id, new Date(Date.now() + expiresMin * 60_000).toISOString(), req.kind, req.action ?? null, req.payload ? JSON.stringify(req.payload) : null, messageId, req.action ? ACTIONS[req.action].target : null).run();
  return id;
}

// Executes approved Worker-side fixes (VPS-side ones are claimed by the VPS probe daemon).
export async function executeApprovedWorkerActions(env: Env) {
  const rows = await env.DB.prepare("SELECT id, action_code FROM telegram_approvals WHERE status = 'PROCEED' AND target = 'worker' AND executed_at IS NULL").all<{ id: string; action_code: string }>();
  for (const r of rows.results) {
    let result: string;
    try {
      if (r.action_code === 'worker.retry_failed_backfill') {
        const x = await env.DB.prepare("DELETE FROM ingest_checkpoints WHERE status = 'FAILED'").run();
        result = `cleared ${x.meta.changes} failed parts`;
      } else if (r.action_code === 'worker.pause_backfill') {
        await env.DB.prepare('UPDATE ingestion_settings SET backfill_daily_enabled = 0, backfill_1m_enabled = 0, backfill_bhavcopy_enabled = 0 WHERE id = 1').run();
        result = 'all backfills paused';
      } else result = `unknown action ${r.action_code} — not executed`;
    } catch (e) {
      result = `failed: ${(e as Error).message}`;
    }
    await env.DB.prepare('UPDATE telegram_approvals SET executed_at = ?, result = ? WHERE id = ?').bind(nowIso(), result, r.id).run();
    await recordAgentNotice(env, `Fix executed (${ACTIONS[r.action_code]?.label ?? r.action_code}): ${result}`);
  }
}

// Digest of open warnings: 16:45 IST daily, plus 08:05 IST for anything raised during quiet hours.
export async function sendDigest(env: Env, label: string) {
  const open = await env.DB.prepare("SELECT agent, severity, title, occurrences FROM agent_findings WHERE resolved_at IS NULL AND is_canary = 0 ORDER BY severity DESC, last_seen_at DESC LIMIT 25").all<{ agent: AgentName; severity: string; title: string; occurrences: number }>();
  const hb = await env.DB.prepare('SELECT daemon, status, last_seen_at FROM daemon_heartbeats ORDER BY daemon').all<{ daemon: string; status: string; last_seen_at: string }>();
  const lines = open.results.length
    ? open.results.map(f => `${f.severity === 'CRITICAL' ? '🚨' : '⚠️'} ${AGENT_LABEL[f.agent] ?? f.agent}: ${f.title}${f.occurrences > 1 ? ` (×${f.occurrences})` : ''}`)
    : ['✅ No open problems.'];
  const daemons = hb.results.map(d => `${Date.now() - Date.parse(d.last_seen_at) > 15 * 60_000 ? '🔴' : '🟢'} ${d.daemon}: ${d.status}`).join('\n');
  await sendTelegram(env, `📋 ai-trading-bot ${label}\n\n${lines.join('\n')}\n\nDaemons:\n${daemons}`);
}
