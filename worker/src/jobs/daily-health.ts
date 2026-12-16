// Daily health run at 00:00 IST ("functional checker v3"): Test every enabled AI model, MCP server, data source and
// broker connection, mark each one by the same PASS/FAIL the Test buttons write, then, for each failure, ask an AI model
// to diagnose it and pick ONE action from a fixed list and retest (at most two retests). The AI never changes keys,
// URLs, models or trading limits. Kite (Zerodha) is on the never-touch list and is skipped.
import type { Env } from '../env';
import { logSystemError, nowIso } from '../lib/db';
import { sendTelegram } from '../lib/telegram';
import { route } from '../ai/router';
import { testAiProvider } from '../routes/ai';
import { testMcpServer } from '../routes/mcp';
import { testDataSource } from '../routes/datasources';
import { testBroker } from '../routes/brokers';

// The only fixes the run may apply. Anything else an AI model suggests is ignored and treated as a plain retry.
const ACTIONS = ['RETRY', 'CLEAR_COOLDOWN', 'WAIT_AND_RETRY'] as const;
type Action = (typeof ACTIONS)[number];
const MAX_RETESTS = 2;
const WAIT_MS = 30_000;

interface TestOutcome { status: string; steps: { step: string; status: string; detail: string }[] }
interface Item { kind: 'ai' | 'mcp' | 'data' | 'broker'; id: string; name: string; status: string; fixes: Action[]; detail: string }

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const failingDetail = (o: TestOutcome | null) => (o?.steps.filter(s => s.status === 'FAIL').map(s => `${s.step}: ${s.detail}`).join('; ') || 'no result').slice(0, 300);

// Asks an AI model which fixed action fits this failure. Falls back to a plain retry when no model answers.
async function diagnose(env: Env, kind: string, name: string, detail: string): Promise<{ action: Action; diagnosis: string }> {
  try {
    const r = await route(env, 'analysis', 'REVIEW', {
      system: 'You are checking one connection of an NIFTY trading system that failed its daily test. Reply with only a JSON object: ' +
        '{"diagnosis": "one short sentence", "action": "RETRY" | "CLEAR_COOLDOWN" | "WAIT_AND_RETRY"}. ' +
        'RETRY: the error looks temporary. CLEAR_COOLDOWN: the model is cooling down after an earlier failure (AI models only). ' +
        'WAIT_AND_RETRY: the server is probably asleep or warming up. Never suggest changing a key, URL, model or risk limit.',
      messages: [{ role: 'user', content: JSON.stringify({ kind, name, error: detail }) }],
      maxTokens: 200,
      json: true,
    }, {});
    const parsed = JSON.parse(r.text.slice(r.text.indexOf('{'), r.text.lastIndexOf('}') + 1)) as { diagnosis?: string; action?: string };
    const action = ACTIONS.find(a => a === parsed.action) ?? 'RETRY';
    return { action, diagnosis: String(parsed.diagnosis ?? '').slice(0, 200) };
  } catch {
    return { action: 'RETRY', diagnosis: 'no AI model answered; retrying' };
  }
}

// Tests one item, and on failure applies the diagnosed fixed action and retests, up to MAX_RETESTS times.
async function checkItem(env: Env, kind: Item['kind'], id: string, name: string, test: () => Promise<TestOutcome | null>): Promise<Item> {
  let outcome = await test().catch(e => { void logSystemError(env, `daily_health.${kind}`, 'WARN', e); return null; });
  const fixes: Action[] = [];
  while (outcome?.status !== 'PASS' && fixes.length < MAX_RETESTS) {
    const { action } = await diagnose(env, kind, name, failingDetail(outcome));
    fixes.push(action);
    if (action === 'CLEAR_COOLDOWN' && kind === 'ai') await env.DB.prepare('DELETE FROM agent_state WHERE key = ?').bind(`ai.cooldown.${id}`).run();
    if (action === 'WAIT_AND_RETRY') await sleep(WAIT_MS);
    outcome = await test().catch(e => { void logSystemError(env, `daily_health.${kind}`, 'WARN', e); return null; });
  }
  return { kind, id, name, status: outcome?.status ?? 'FAIL', fixes, detail: outcome?.status === 'PASS' ? '' : failingDetail(outcome) };
}

// Runs once, at the 00:00 IST minute. The cron fires every minute, so an agent_state marker stops a second run that day.
export async function runDailyHealth(env: Env, scheduledMs: number): Promise<string | null> {
  const ist = new Date(scheduledMs + 5.5 * 3600_000);
  if (ist.getUTCHours() !== 0 || ist.getUTCMinutes() !== 0) return null;
  const day = ist.toISOString().slice(0, 10);
  const key = `health.daily.${day}`;
  const claimed = await env.DB.prepare('INSERT OR IGNORE INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3)').bind(key, JSON.stringify({ started: true }), nowIso()).run();
  if (!claimed.meta.changes) return null;

  const items: Item[] = [];
  // AI models first, so the later diagnoses can use a model that just passed.
  for (const p of (await env.DB.prepare('SELECT id, name FROM ai_providers WHERE enabled = 1').all<{ id: string; name: string }>()).results)
    items.push(await checkItem(env, 'ai', p.id, p.name, () => testAiProvider(env, p.id)));
  for (const s of (await env.DB.prepare('SELECT id, name FROM mcp_servers WHERE enabled = 1').all<{ id: string; name: string }>()).results)
    items.push(await checkItem(env, 'mcp', s.id, s.name, () => testMcpServer(env, s.id)));
  for (const d of (await env.DB.prepare('SELECT id, name FROM data_sources WHERE enabled = 1').all<{ id: string; name: string }>()).results)
    items.push(await checkItem(env, 'data', d.id, d.name, () => testDataSource(env, d.id)));
  for (const b of (await env.DB.prepare("SELECT id, name, broker FROM broker_connections WHERE enabled = 1").all<{ id: string; name: string; broker: string }>()).results) {
    // Zerodha (Kite) is never touched by this system (AI_TRADING_AGENTS.md §1).
    if (b.broker === 'kite') { items.push({ kind: 'broker', id: b.id, name: b.name, status: 'SKIP', fixes: [], detail: 'Zerodha is on the never-touch list; not tested' }); continue; }
    items.push(await checkItem(env, 'broker', b.id, b.name, () => testBroker(env, b.id)));
  }

  const failed = items.filter(i => i.status !== 'PASS' && i.status !== 'SKIP');
  const fixed = items.filter(i => i.fixes.length && i.status === 'PASS');
  const line = (i: Item) => `${i.name}: ${i.status}${i.fixes.length ? ` (after ${i.fixes.join(', ')})` : ''}${i.detail ? ` — ${i.detail}` : ''}`;
  const group = (kind: Item['kind'], label: string) => {
    const rows = items.filter(i => i.kind === kind);
    return rows.length ? `${label}: ${rows.filter(i => i.status === 'PASS').length}/${rows.length} PASS\n${rows.map(i => `  • ${line(i)}`).join('\n')}` : `${label}: none configured`;
  };
  const text = [
    `🩺 Daily health 00:00 IST · ${day}`,
    group('ai', 'AI models'), group('mcp', 'MCP servers'), group('data', 'Data sources'), group('broker', 'Brokers'),
    fixed.length ? `Fixed by retest: ${fixed.map(i => i.name).join(', ')}.` : '',
    failed.length ? `Still failed: ${failed.map(i => i.name).join(', ')}. Fix them on the Settings page or wait for tomorrow's run.` : 'Everything passed.',
  ].filter(Boolean).join('\n');
  await env.DB.prepare('UPDATE agent_state SET value_json = ?, updated_at = ? WHERE key = ?')
    .bind(JSON.stringify({ started: true, failed: failed.length, total: items.length }), nowIso(), key).run();
  await sendTelegram(env, text).catch(() => {});
  return text;
}
