// Data & DB Logs tab: DB operation audit, system errors, agent findings, connection test history.
import { Hono } from 'hono';
import type { AppContext } from '../env';
import { DAEMONS } from '../agents/checks';
import { ragStatus } from '../ai/rag';
import { backfillRagDocuments } from '../ai/rag-documents';
import { indexAgentDays } from '../ai/agent-memory';
import { getSyncStatus, STALE_AFTER_MS } from '../jobs/data-sync';
import { startDataSync } from '../jobs/data-sync-do';

const logs = new Hono<AppContext>();

const limitOf = (v: string | undefined) => Math.min(Math.max(Number(v) || 100, 1), 500);

logs.get('/db', async c => {
  const { status, table, q, before } = c.req.query();
  const where: string[] = [];
  const vals: unknown[] = [];
  if (status === 'SUCCESS' || status === 'FAILED') { where.push('status = ?'); vals.push(status); }
  if (table) { where.push('target_table = ?'); vals.push(table); }
  if (q) { where.push('(target_table LIKE ? OR source LIKE ? OR detailed_reason LIKE ?)'); vals.push(`%${q}%`, `%${q}%`, `%${q}%`); }
  if (before) { where.push('id < ?'); vals.push(Number(before)); }
  const rows = await c.env.DB.prepare(`SELECT * FROM db_operation_logs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
    .bind(...vals, limitOf(c.req.query('limit'))).all();
  // GROUP BY +status keeps the read on the timestamp index (one day of logs) instead of scanning the status index.
  const counts = await c.env.DB.prepare("SELECT status, COUNT(*) AS n FROM db_operation_logs WHERE timestamp >= datetime('now', '-1 day') GROUP BY +status").all<{ status: string; n: number }>();
  return c.json({ logs: rows.results, last24h: Object.fromEntries(counts.results.map(r => [r.status, r.n])) });
});

let cachedTables: { list: string[]; at: number } | null = null;

logs.get('/db/tables', async c => {
  if (cachedTables && Date.now() - cachedTables.at < 300_000) {
    return c.json({ tables: cachedTables.list });
  }
  const rows = await c.env.DB.prepare('SELECT DISTINCT target_table FROM db_operation_logs ORDER BY target_table').all<{ target_table: string }>();
  const list = rows.results.map(r => r.target_table);
  cachedTables = { list, at: Date.now() };
  return c.json({ tables: list });
});

logs.get('/system', async c => {
  const { severity, before } = c.req.query();
  const where: string[] = [];
  const vals: unknown[] = [];
  if (severity) { where.push('severity = ?'); vals.push(severity); }
  if (before) { where.push('id < ?'); vals.push(Number(before)); }
  const rows = await c.env.DB.prepare(`SELECT * FROM system_error_logs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`).bind(...vals, limitOf(c.req.query('limit'))).all();
  return c.json({ logs: rows.results });
});

logs.get('/agents', async c => {
  const [findings, scorecards, heartbeats] = await Promise.all([
    c.env.DB.prepare('SELECT * FROM agent_findings ORDER BY id DESC LIMIT ?').bind(limitOf(c.req.query('limit'))).all(),
    c.env.DB.prepare('SELECT * FROM agent_scorecards ORDER BY agent').all(),
    c.env.DB.prepare('SELECT * FROM agent_heartbeats ORDER BY agent').all(),
  ]);
  return c.json({ findings: findings.results, scorecards: scorecards.results, heartbeats: heartbeats.results });
});

logs.get('/tests', async c => {
  const rows = await c.env.DB.prepare('SELECT * FROM connection_tests ORDER BY id DESC LIMIT ?').bind(limitOf(c.req.query('limit'))).all();
  return c.json({ tests: rows.results });
});

// Which stores are RAG (the Vectorize index and the text it reads back) and which are ordinary D1. Row counts are plain
// COUNT(*) subqueries over these fixed tables; the large log tables are left out because counting them reads every row.
const RAG_STORES = [
  { table: 'rag_documents', role: 'RAG text: closed trades, daily global markets, MCP summaries, agent memory and knowledge notes on technical analysis, trading and derivatives (embedded in Vectorize)' },
  { table: 'macro_news_feed', role: 'RAG source: news items (embedded in Vectorize)' },
  { table: 'eod_reflections', role: 'RAG source: end-of-day reflections (embedded in Vectorize)' },
];
const D1_STORES = [
  { table: 'paper_trades', role: 'Normal D1: live and paper trades' },
  { table: 'trade_tickets', role: 'Normal D1: AI trade tickets' },
  { table: 'agent_scorecards', role: 'Normal D1: agent trust and generation' },
  { table: 'global_macro_quotes', role: 'Normal D1: global market quotes (summarised into RAG daily)' },
  { table: 'mcp_snapshots', role: 'Normal D1: MCP reads (summarised into RAG daily)' },
];

logs.get('/rag', async c => {
  const all = [...RAG_STORES, ...D1_STORES];
  const counts = await c.env.DB.prepare(`SELECT ${all.map((s, i) => `(SELECT COUNT(*) FROM ${s.table}) AS c${i}`).join(', ')}`)
    .first<Record<string, number>>().catch(() => null);
  const list = (stores: typeof all, offset: number) => stores.map((s, i) => ({ table: s.table, role: s.role, rows: counts?.[`c${i + offset}`] ?? null }));
  const status = await ragStatus(c.env).catch(() => null);
  return c.json({ rag: { ...status, stores: list(RAG_STORES, 0) }, d1: { stores: list(D1_STORES, RAG_STORES.length) } });
});

// Fetch, sync and store all data (news, global markets, MCP, RAG and agent memory). Runs in the background; the page polls
// /sync-status for progress. A run still making progress blocks a second start; one with no progress for 5 minutes is stalled.
logs.get('/sync-status', async c => c.json({ run: await getSyncStatus(c.env) }));

logs.post('/sync-all', async c => {
  const last = await getSyncStatus(c.env);
  if (last?.status === 'RUNNING' && Date.now() - Date.parse(last.updatedAt ?? last.startedAt) < STALE_AFTER_MS) return c.json({ error: 'A sync is already running' }, 409);
  const result = await startDataSync(c.env, 'MANUAL');
  return result.started ? c.json(result, 202) : c.json({ error: 'A sync is already running' }, 409);
});

// Fills RAG memory with what closed or ended before it existed (closed trades, recent daily context, today's agent records).
logs.post('/rag/backfill', async c => {
  const backfill = await backfillRagDocuments(c.env);
  await indexAgentDays(c.env, new Date(Date.now() + 19_800_000).toISOString().slice(0, 10));
  return c.json(backfill);
});

logs.get('/daemons', async c => {
  const rows = await c.env.DB.prepare('SELECT * FROM daemon_heartbeats ORDER BY daemon').all<{ daemon: string }>();
  // Each daemon checks in at its own pace (backfill sleeps 30 min between cycles); use the System Health thresholds.
  return c.json({ daemons: rows.results.map(r => ({ ...r, stale_after_min: DAEMONS[r.daemon]?.staleMin ?? 10 })) });
});

export default logs;
