// Trust floor (user decision 2026-10-26). An agent below 40 trust gets a Telegram warning, once per fall. Below 35 it is
// killed automatically and regenerated: a new generation of the same agent (same checks, same inputs) starts at 70 with
// a clean reward/punishment record. Every warning, kill and regeneration is written to agent_lifecycle.
import type { Env } from '../env';
import { randomId } from '../lib/crypto';
import { nowIso } from '../lib/db';
import { recordAgentNotice as sendTelegram } from './notices';
import { AGENT_LABEL, type AgentRun, type AgentName } from './core';

export const TRUST_WARN = 40;
export const TRUST_KILL = 35;
export const REGENERATED_TRUST = 70;

interface Card { agent: AgentName; trust_score: number; generation: number }

// Version upgrades: points <= 100 -> v1; > 100 -> v2; > 200 -> v3; > 300 -> v4; etc. (user decision 2026-10-27)
export const agentVersion = (score: number): number => (score <= 100 ? 1 : Math.floor((score - 1) / 100) + 1);

// Pure: strictly below 35 is a kill; strictly below 40 is a warning; 35 and 40 themselves are not.
export const trustAction = (score: number): 'KILL' | 'WARN' | 'OK' => score < TRUST_KILL ? 'KILL' : score < TRUST_WARN ? 'WARN' : 'OK';

export async function enforceTrustFloor(run: AgentRun) {
  const { env } = run;
  // Every agent is subject to the kill rule, including the Coordination Manager (user decision 2026-10-27).
  // Trader Neo has its own rule (penaliseTraderNeo: kill below 30, regenerate at 100), so it is skipped here.
  const cards = (await env.DB.prepare("SELECT agent, trust_score, generation FROM agent_scorecards WHERE agent != 'trader_neo'").all<Card>()).results;
  run.check('trust floor', cards.length);
  for (const c of cards) {
    const action = trustAction(c.trust_score);
    if (action === 'KILL') await killAndRegenerate(env, c);
    else if (action === 'WARN') await warnOnce(env, c);
    else await env.DB.prepare('DELETE FROM agent_state WHERE key = ?').bind(warnKey(c.agent)).run();
  }
}

// Trader Neo (user decision 2026-10-27): each majority AI suggestion that is not executed costs 5 trust. Below 30 the
// agent is killed and regenerated with the same name and functions at 100 trust.
export const NEO_PENALTY = 5;
export const NEO_KILL = 30;
export const NEO_REGENERATED_TRUST = 100;

// Every drop in Trader Neo's trust goes through here (the coordinator and the daily checks included), so the kill and
// regeneration rule always applies.
export async function penaliseTraderNeo(env: Env, reason: string, amount = NEO_PENALTY) {
  const card = await env.DB.prepare("SELECT agent, trust_score, generation FROM agent_scorecards WHERE agent = 'trader_neo'").first<Card>();
  if (!card) return;
  const at = nowIso();
  const after = Math.max(0, card.trust_score - amount);
  const history = await env.DB.prepare("SELECT value_json FROM agent_state WHERE key = 'trader_neo.penalties'").first<{ value_json: string }>();
  const penalties = [...(history ? JSON.parse(history.value_json) as { at: string; reason: string; trust_after: number }[] : []), { at, reason, trust_after: after }].slice(-50);
  await env.DB.prepare("UPDATE agent_scorecards SET trust_score = ?1, updated_at = ?2 WHERE agent = 'trader_neo'").bind(after, at).run();
  await env.DB.prepare("INSERT INTO agent_state (key, value_json, updated_at) VALUES ('trader_neo.penalties', ?1, ?2) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at")
    .bind(JSON.stringify(penalties), at).run();
  if (after >= NEO_KILL) return;
  const generation = card.generation + 1;
  const detail = `trust ${after} fell below ${NEO_KILL}; generation ${card.generation} killed, generation ${generation} regenerated with the same name and functions`;
  await env.DB.batch([
    env.DB.prepare("UPDATE agent_scorecards SET trust_score = ?1, rewards = 0, punishments = 0, state = 'TRUSTED', generation = ?2, updated_at = ?3 WHERE agent = 'trader_neo'")
      .bind(NEO_REGENERATED_TRUST, generation, at),
  ]);
  await logLifecycle(env, 'trader_neo', card.generation, 'KILLED', card.trust_score, after, detail);
  await logLifecycle(env, 'trader_neo', generation, 'REGENERATED', after, NEO_REGENERATED_TRUST, detail);
  await sendTelegram(env, `☠️ Trader Neo killed and regenerated\nTrust fell to ${after} (below ${NEO_KILL}). Generation ${generation} starts at trust ${NEO_REGENERATED_TRUST} with the same name and functions.`)
    .catch(() => { /* Telegram outages are reported by the Communication Flow agent */ });
}

const warnKey = (agent: string) => `trust.warned.${agent}`;
export const inheritanceKey = (agent: string) => `agent.inheritance.${agent}`;

async function warnOnce(env: Env, c: Card) {
  // INSERT OR IGNORE makes the warning fire once per fall below 40; it re-arms when the score recovers to 40.
  const fresh = await env.DB.prepare("INSERT OR IGNORE INTO agent_state (key, value_json, updated_at) VALUES (?1, 'true', ?2)")
    .bind(warnKey(c.agent), nowIso()).run();
  if (!fresh.meta.changes) return;
  await logLifecycle(env, c.agent, c.generation, 'WARNED', c.trust_score, c.trust_score, `below ${TRUST_WARN}; killed automatically below ${TRUST_KILL}`);
  await sendTelegram(env, `⚠️ Trust warning — ${AGENT_LABEL[c.agent]}\nTrust ${c.trust_score} is below ${TRUST_WARN}. It is killed and regenerated automatically if it falls below ${TRUST_KILL}.`)
    .catch(() => { /* Telegram outages are reported by the Communication Flow agent */ });
}

async function killAndRegenerate(env: Env, c: Card) {
  const at = nowIso();
  const generation = c.generation + 1;
  const detail = `trust ${c.trust_score} fell below ${TRUST_KILL}; generation ${c.generation} killed, generation ${generation} regenerated with the same checks and inputs`;
  // The predecessor's recent real warnings and criticals (canary tests excluded) are handed to the new generation.
  const failures = (await env.DB.prepare("SELECT severity, title FROM agent_findings WHERE agent = ? AND severity IN ('WARN', 'CRITICAL') AND COALESCE(is_canary, 0) = 0 ORDER BY at DESC LIMIT 5")
    .bind(c.agent).all<{ severity: string; title: string }>()).results;
  const inheritance = { predecessor_generation: c.generation, killed_trust: c.trust_score, killed_at: at, failures: failures.map(f => `${f.severity}: ${f.title}`) };
  await env.DB.batch([
    env.DB.prepare("UPDATE agent_scorecards SET trust_score = ?1, rewards = 0, punishments = 0, state = 'TRUSTED', generation = ?2, updated_at = ?3 WHERE agent = ?4")
      .bind(REGENERATED_TRUST, generation, at, c.agent),
    env.DB.prepare('DELETE FROM agent_state WHERE key = ?').bind(warnKey(c.agent)),
    env.DB.prepare('INSERT INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at')
      .bind(inheritanceKey(c.agent), JSON.stringify(inheritance), at),
  ]);
  // A regenerated agent must not inherit the old low-score clock (it would be punished at once for 5 days below 85).
  const low = await env.DB.prepare("SELECT value_json FROM agent_state WHERE key = 'coordinator.low_since'").first<{ value_json: string }>();
  if (low) {
    const since: Record<string, string> = JSON.parse(low.value_json);
    delete since[c.agent];
    await env.DB.prepare("UPDATE agent_state SET value_json = ?1, updated_at = ?2 WHERE key = 'coordinator.low_since'").bind(JSON.stringify(since), at).run();
  }
  await logLifecycle(env, c.agent, c.generation, 'KILLED', c.trust_score, c.trust_score, detail);
  await logLifecycle(env, c.agent, generation, 'REGENERATED', c.trust_score, REGENERATED_TRUST, detail);
  await sendTelegram(env, `☠️ Agent killed and regenerated — ${AGENT_LABEL[c.agent]}\nTrust fell to ${c.trust_score} (below ${TRUST_KILL}). Generation ${c.generation} is retired; generation ${generation} starts at trust ${REGENERATED_TRUST} with the same checks and inputs.`)
    .catch(() => { /* Telegram outages are reported by the Communication Flow agent */ });
}

export async function logLifecycle(env: Env, agent: string, generation: number, event: 'WARNED' | 'KILLED' | 'REGENERATED' | 'UPGRADED', before: number, after: number, detail: string) {
  await env.DB.prepare('INSERT INTO agent_lifecycle (id, agent, generation, event, trust_before, trust_after, detail, at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)')
    .bind(randomId('lc'), agent, generation, event, before, after, detail, nowIso()).run();
}
