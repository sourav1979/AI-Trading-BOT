// Scheduled MCP snapshots (Worker cron). Calls read-only tools on a schedule and stores real, changed data only:
//  • error / empty responses (weekends, before NSE publishes) are recorded as NO_DATA and not stored
//  • a payload identical to the job's previous stored payload is UNCHANGED and costs 0 writes
//  • one row per (job, time bucket) — a second run in the same bucket can only update it if the data changed
import type { Env } from '../env';
import { sha256Hex } from '../lib/crypto';
import { logOp, logSystemError, nowIso } from '../lib/db';
import { utcDay } from '../lib/ingest';
import { mcpClientFor } from '../routes/mcp';
import { FO_SESSION } from '../lib/market';
import { brokerChainMetric } from './chain-metrics';

// Default jobs, attached to whichever enabled MCP server exposes these tools (e.g. Indian Market MCP).
const DEFAULT_JOBS: { id: string; tool: string; args: Record<string, string>; schedule: 'market_15m' | 'daily_evening' }[] = [
  { id: 'pcr:NIFTY', tool: 'get_pcr', args: { symbol: 'NIFTY' }, schedule: 'market_15m' },
  { id: 'pcr:BANKNIFTY', tool: 'get_pcr', args: { symbol: 'BANKNIFTY' }, schedule: 'market_15m' },
  { id: 'max_pain:NIFTY', tool: 'get_max_pain', args: { symbol: 'NIFTY' }, schedule: 'market_15m' },
  { id: 'max_pain:BANKNIFTY', tool: 'get_max_pain', args: { symbol: 'BANKNIFTY' }, schedule: 'market_15m' },
  { id: 'fii_dii', tool: 'get_fii_dii_data', args: {}, schedule: 'daily_evening' },
];

const ist = (d = new Date()) => new Date(d.getTime() + 5.5 * 3600_000);
const istMinutes = (d: Date) => d.getUTCHours() * 60 + d.getUTCMinutes();
const isWeekday = (d: Date) => d.getUTCDay() >= 1 && d.getUTCDay() <= 5;

function bucketFor(schedule: string, now: Date): string {
  const t = ist(now);
  if (schedule === 'daily_evening') return t.toISOString().slice(0, 10);
  t.setUTCSeconds(0, 0);
  t.setUTCMinutes(t.getUTCMinutes() - (t.getUTCMinutes() % 15));
  return `${t.toISOString().slice(0, 16)}:00+05:30`;
}

// Market jobs run 09:15–15:40 IST (NSE F&O session); FII/DII after NSE publishes (from 18:00 IST, retried hourly until 22:00).
function isDue(schedule: string, now: Date): boolean {
  const t = ist(now);
  if (!isWeekday(t)) return false;
  const m = istMinutes(t);
  if (schedule === 'market_15m') return m >= FO_SESSION.openMin && m <= FO_SESSION.closeMin && m % 15 < 5;
  return m >= 18 * 60 && m <= 22 * 60 && t.getUTCMinutes() < 5;
}

// Rejects responses that carry no real data.
function usablePayload(tool: string, data: unknown): string | null {
  if (!data || typeof data !== 'object') return 'empty response';
  const d = data as Record<string, unknown>;
  if (typeof d.error === 'string') return d.error.slice(0, 200);
  if (tool === 'get_pcr' && !(Number(d.total_ce_oi) > 0 && Number(d.total_pe_oi) > 0)) return 'PCR has zero open interest (market closed / no chain)';
  return null;
}

function parseToolResult(r: any): unknown {
  if (r?.structuredContent) return r.structuredContent;
  const text = (r?.content ?? []).filter((x: any) => x.type === 'text').map((x: any) => x.text).join('\n').trim();
  try { return JSON.parse(text); } catch { return text ? { text } : null; }
}

async function ensureDefaultJobs(env: Env) {
  const tools = await env.DB.prepare(
    `SELECT t.server_id, t.tool_name FROM mcp_tools t JOIN mcp_servers s ON s.id = t.server_id
     WHERE s.enabled = 1 AND s.last_test_status = 'PASS' AND (t.classification = 'ALLOWED' OR t.user_allowed = 1)`,
  ).all<{ server_id: string; tool_name: string }>();
  const stmts: D1PreparedStatement[] = [];
  for (const j of DEFAULT_JOBS) {
    const host = tools.results.find(t => t.tool_name === j.tool);
    if (!host) continue;
    stmts.push(env.DB.prepare('INSERT OR IGNORE INTO mcp_snapshot_jobs (id, server_id, tool, args_json, schedule) VALUES (?, ?, ?, ?, ?)')
      .bind(j.id, host.server_id, j.tool, JSON.stringify(j.args), j.schedule));
  }
  if (stmts.length) await env.DB.batch(stmts);
}

export async function runMcpSnapshots(env: Env, opts: { force?: boolean } = {}): Promise<{ ran: number; stored: number; results: Record<string, string> }> {
  await ensureDefaultJobs(env);
  const now = new Date();
  const jobs = await env.DB.prepare(
    `SELECT j.*, s.id AS sid FROM mcp_snapshot_jobs j JOIN mcp_servers s ON s.id = j.server_id WHERE j.enabled = 1 AND s.enabled = 1`,
  ).all<{ id: string; server_id: string; tool: string; args_json: string; schedule: string; last_hash: string | null }>();
  const due = jobs.results.filter(j => opts.force || isDue(j.schedule, now));
  if (!due.length) return { ran: 0, stored: 0, results: {} };

  const results: Record<string, string> = {};
  let stored = 0;
  const byServer = new Map<string, typeof due>();
  for (const j of due) byServer.set(j.server_id, [...(byServer.get(j.server_id) ?? []), j]);

  for (const [serverId, list] of byServer) {
    const row = await env.DB.prepare('SELECT * FROM mcp_servers WHERE id = ?').bind(serverId).first<any>();
    // Read-only policy: a tool is called only if it is classified ALLOWED (or manually allowed).
    const allowed = new Set((await env.DB.prepare("SELECT tool_name FROM mcp_tools WHERE server_id = ? AND (classification = 'ALLOWED' OR user_allowed = 1)").bind(serverId).all<{ tool_name: string }>()).results.map(t => t.tool_name));
    let client;
    try {
      client = await mcpClientFor(env, row);
      await client.initialize();
    } catch (e) {
      for (const j of list) results[j.id] = `ERROR: ${(e as Error).message}`;
      await logSystemError(env, `mcp_snapshots.${row?.name ?? serverId}`, 'WARN', e);
      continue;
    }
    for (const j of list) {
      let status: string;
      let detail: string | null = null;
      let hash: string | null = j.last_hash;
      try {
        if (!allowed.has(j.tool)) throw new Error(`tool ${j.tool} is not allowed by the read-only policy`);
        const args = JSON.parse(j.args_json);
        const response = await client.callTool(j.tool, args);
        let data = parseToolResult(response);
        let problem = response?.isError ? 'MCP tool returned an error' : usablePayload(j.tool, data);
        if (problem) {
          const fallback = await brokerChainMetric(env, j.tool, args.symbol, now);
          if (fallback) { data = fallback; detail = `broker option-chain fallback as of ${fallback.as_of}; MCP: ${problem}`; problem = null; }
        }
        if (problem) { status = 'NO_DATA'; detail = problem; }
        else {
          const payload = JSON.stringify(data);
          const h = await sha256Hex(payload);
          if (h === j.last_hash) { status = 'UNCHANGED'; }
          else {
            const r = await env.DB.prepare(
              `INSERT INTO mcp_snapshots (job_id, bucket, payload_json, payload_hash) VALUES (?1, ?2, ?3, ?4)
               ON CONFLICT(job_id, bucket) DO UPDATE SET payload_json = ?3, payload_hash = ?4, fetched_at = ?5 WHERE mcp_snapshots.payload_hash IS NOT ?4`,
            ).bind(j.id, bucketFor(j.schedule, now), payload.slice(0, 200_000), h, nowIso()).run();
            status = r.meta.changes ? 'STORED' : 'UNCHANGED';
            if (r.meta.changes) { stored++; hash = h; }
          }
        }
      } catch (e) {
        status = 'ERROR';
        detail = (e as Error).message.slice(0, 300);
      }
      results[j.id] = detail ? `${status}: ${detail}` : status;
      await env.DB.prepare('UPDATE mcp_snapshot_jobs SET last_run_at = ?, last_status = ?, last_detail = ?, last_hash = ? WHERE id = ?').bind(nowIso(), status, detail, hash, j.id).run();
    }
    client.close();
  }
  if (stored) {
    await env.DB.prepare('INSERT INTO write_usage (day, rows_written) VALUES (?1, ?2) ON CONFLICT(day) DO UPDATE SET rows_written = rows_written + ?2').bind(utcDay(), stored).run();
  }
  await logOp(env, { table: 'mcp_snapshots', op: 'UPSERT', count: stored, status: 'SUCCESS', source: 'cron.mcp_snapshots', reason: Object.entries(results).map(([k, v]) => `${k}: ${v}`).join(' | ').slice(0, 2000) });
  return { ran: due.length, stored, results };
}
