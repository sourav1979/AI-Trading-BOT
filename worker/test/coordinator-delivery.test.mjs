import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
const { DatabaseSync } = globalThis.process.getBuiltinModule('node:sqlite');
import { readFileSync } from 'node:fs';
import { coordinatorDailyReport, recalledContextLines } from '../src/agents/daily-report';
import { requestApproval } from '../src/agents/core';
import { sendTelegram } from '../src/lib/telegram';
import { retrieve } from '../src/ai/rag';

vi.mock('../src/lib/telegram', () => ({ sendTelegram: vi.fn(async () => 42) }));
vi.mock('../src/ai/rag', () => ({ retrieve: vi.fn(async () => []) }));
let sqlite, env;
beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-31T11:15:00Z'));
  vi.mocked(sendTelegram).mockClear();
  vi.mocked(retrieve).mockReset();
  vi.mocked(retrieve).mockResolvedValue([]);
  sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE agent_scorecards (agent TEXT, trust_score REAL, rewards INTEGER, punishments INTEGER, generation INTEGER);
    INSERT INTO agent_scorecards VALUES ('security', 105, 1, 0, 2);
    CREATE TABLE agent_findings (agent TEXT, severity TEXT, title TEXT, resolved_at TEXT, is_canary INTEGER, last_seen_at TEXT);
    CREATE TABLE daemon_heartbeats (daemon TEXT, status TEXT, last_seen_at TEXT);
    CREATE TABLE ai_analysis_runs (status TEXT, at TEXT);
    CREATE TABLE trade_tickets (direction_correct INTEGER);
    CREATE TABLE improvement_log (day TEXT, component TEXT, detail TEXT);
    CREATE TABLE paper_trades (venue TEXT, status TEXT, opened_at TEXT, closed_at TEXT, pnl REAL);
    CREATE TABLE telegram_approvals (id TEXT PRIMARY KEY, created_at TEXT DEFAULT CURRENT_TIMESTAMP, expires_at TEXT, kind TEXT, payload_json TEXT, status TEXT, decided_at TEXT, user_note TEXT, result TEXT);
    CREATE TABLE db_operation_logs (target_table TEXT, operation_type TEXT, record_count INTEGER, status TEXT, source TEXT, detailed_reason TEXT);
  `);
  sqlite.exec(readFileSync(new URL('../../migrations/0049_coordinator_autonomy.sql', import.meta.url), 'utf8'));
  const prepare = (sql, args = []) => ({
    bind: (...values) => prepare(sql, values),
    first: async () => sqlite.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
    run: async () => { const r = sqlite.prepare(sql).run(...args); return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } }; },
  });
  env = { DB: { prepare, batch: async statements => Promise.all(statements.map(s => s.run())) } };
});
afterEach(() => { sqlite.close(); vi.useRealTimers(); });

describe('Coordinator delivery and delegation', () => {
  it('recalls past trade lessons without treating a market headline as a lesson', async () => {
    vi.mocked(retrieve).mockResolvedValue([
      { kind: 'NEWS', date: '2026-10-21T17:16:48Z', text: '[MARKET UPDATE] Risk-on trade', score: 0.9 },
      { kind: 'REFLECTION', date: '2026-10-30', text: 'Review loss sizing', score: 0.8 },
      { kind: 'REFLECTION', date: '2026-10-31', text: 'Today is not a past day', score: 0.7 },
    ]);
    const lines = await recalledContextLines(env, '2026-10-31');
    expect(lines.join(' ')).toContain('Review loss sizing');
    expect(lines.join(' ')).not.toContain('Risk-on trade');
    expect(lines.join(' ')).not.toContain('Today is not a past day');
  });
  it('sends one consolidated report for a day and persists measured agent scores', async () => {
    await coordinatorDailyReport(env);
    await coordinatorDailyReport(env);
    expect(sendTelegram).toHaveBeenCalledTimes(1);
    for (const text of ['System health', 'Security health', 'Trade predictions', 'Learning progress', 'Trade execution health', 'security: 105']) expect(sendTelegram.mock.calls[0][1]).toContain(text);
    expect(sqlite.prepare("SELECT status FROM coordinator_daily_reports WHERE date = '2026-10-31'").get().status).toBe('SENT');
    expect(sqlite.prepare("SELECT trust_score FROM agent_score_history WHERE date = '2026-10-31' AND agent = 'security'").get().trust_score).toBe(105);
  });
  it('separates live and paper results and names missing or paused daemons', async () => {
    sqlite.exec(`
      INSERT INTO paper_trades VALUES ('PAPER', 'CLOSED', '2026-10-31T06:00:00Z', '2026-10-31T07:00:00Z', 100);
      INSERT INTO paper_trades VALUES ('LIVE', 'CLOSED', '2026-10-31T06:00:00Z', '2026-10-31T07:00:00Z', -50);
      INSERT INTO daemon_heartbeats VALUES ('atb-live', 'PAUSED', '2026-10-31T11:14:00Z');
      INSERT INTO daemon_heartbeats VALUES ('legacy-daemon', 'OK', '2026-10-31T11:14:00Z');
    `);
    await coordinatorDailyReport(env);
    const text = sendTelegram.mock.calls[0][1];
    expect(text).toContain('PAPER CLOSED: 1');
    expect(text).toContain('LIVE CLOSED: 1');
    expect(text).toContain('0/7 monitored daemons healthy');
    expect(text).toContain('broker-gateway');
    expect(text).toContain('atb-live');
    expect(text).toContain('Additional daemon heartbeats: legacy-daemon=OK');
    expect(text).toContain('Lifetime judged direction accuracy');
  });
  it('records automatic scoring and recovery without sending approval messages', async () => {
    await requestApproval(env, { kind: 'AGENT_REVIEW', text: 'Caught a real problem', payload: { agent: 'security', type: 'praise' } });
    await requestApproval(env, { kind: 'TIER_RECOVERY', text: 'Qualified recovery', payload: { party: 'SYSTEM', tier: 1 } });
    expect(sendTelegram).not.toHaveBeenCalled();
    expect(sqlite.prepare('SELECT status FROM telegram_approvals ORDER BY kind').all().map(r => r.status)).toEqual(['REWARD', 'PROCEED']);
  });
});
