// VPS broker gateway job queue. The Worker enqueues; the VPS (outbound-only) claims and reports results.
import { Hono } from 'hono';
import type { AppContext, Env } from '../env';
import { decryptJson, encryptJson, randomId } from '../lib/crypto';
import { nowIso, plusMinutes, write } from '../lib/db';
import { requireVpsSignature } from '../lib/hmac';

export interface GatewayResult { ok: boolean; steps?: { step: string; status: 'PASS' | 'FAIL' | 'SKIP'; detail: string; ms: number }[]; data?: unknown; error?: string }

let lastHeartbeatUpdateMs = 0;
let lastCheckedNoGatewayJobsMs = 0;
let hasPendingGatewayJobs = false;

export function notifyPendingGatewayJobs() {
  hasPendingGatewayJobs = true;
  lastCheckedNoGatewayJobsMs = 0;
}

// Enqueues a job and waits (polling D1) for the VPS to finish it.
export async function runGatewayJob(env: Env, kind: string, payload: unknown, timeoutMs = 25_000, requestUrl?: string): Promise<GatewayResult> {
  // Fail fast when the gateway hasn't polled recently instead of queueing a job nobody will claim.
  const hb = await env.DB.prepare("SELECT last_seen_at FROM daemon_heartbeats WHERE daemon = 'broker-gateway'").first<{ last_seen_at: string }>();
  const isLocal = requestUrl ? /^(localhost|127\.0\.0\.1)$/.test(new URL(requestUrl).hostname) : false;
  if (!hb && isLocal) return { ok: false, error: 'This is the LOCAL development Worker. The VPS broker gateway connects only to the live site — run broker tests there.' };
  if (!hb) return { ok: false, error: 'VPS broker gateway is not running yet (never connected)' };
  if (Date.now() - Date.parse(hb.last_seen_at) > 120_000) return { ok: false, error: `VPS broker gateway is offline (last seen ${hb.last_seen_at})` };

  const id = randomId('job');
  await write(env, { table: 'gateway_jobs', op: 'INSERT', source: `gateway.${kind}` },
    env.DB.prepare('INSERT INTO gateway_jobs (id, kind, payload_enc, expires_at) VALUES (?, ?, ?, ?)').bind(id, kind, await encryptJson(env, payload), plusMinutes(2)));
  notifyPendingGatewayJobs();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 700));
    const row = await env.DB.prepare('SELECT status, result_json FROM gateway_jobs WHERE id = ?').bind(id).first<{ status: string; result_json: string | null }>();
    if (row && (row.status === 'DONE' || row.status === 'FAILED')) {
      // Credentials in the payload are no longer needed once the job is done.
      await env.DB.prepare("UPDATE gateway_jobs SET payload_enc = '' WHERE id = ?").bind(id).run();
      return row.result_json ? (JSON.parse(row.result_json) as GatewayResult) : { ok: false, error: 'empty result' };
    }
  }
  await env.DB.prepare("UPDATE gateway_jobs SET status = 'EXPIRED', payload_enc = '' WHERE id = ? AND status IN ('PENDING', 'RUNNING')").bind(id).run();
  return { ok: false, error: `VPS gateway did not finish the job within ${timeoutMs / 1000}s` };
}

const gateway = new Hono<AppContext>();
gateway.use('*', requireVpsSignature);

// The VPS calls this in a loop. Claims the oldest pending job atomically.
gateway.post('/claim', async c => {
  const now = Date.now();
  if (now - lastHeartbeatUpdateMs > 60_000) {
    lastHeartbeatUpdateMs = now;
    await c.env.DB.prepare(
      `INSERT INTO daemon_heartbeats (daemon, host, last_seen_at, status) VALUES ('broker-gateway', ?1, ?2, 'OK')
       ON CONFLICT(daemon) DO UPDATE SET host = excluded.host, last_seen_at = excluded.last_seen_at, status = 'OK'
       WHERE daemon_heartbeats.last_seen_at < ?3`,
    ).bind(c.req.header('X-ATB-Host') ?? 'vps', nowIso(), new Date(now - 60_000).toISOString()).run().catch(() => {});
  }
  if (!hasPendingGatewayJobs && now - lastCheckedNoGatewayJobsMs < 10_000) {
    return c.json({ job: null });
  }
  const job = await c.env.DB.prepare(
    "UPDATE gateway_jobs SET status = 'RUNNING', claimed_at = ? WHERE id = (SELECT id FROM gateway_jobs WHERE status = 'PENDING' ORDER BY created_at LIMIT 1) RETURNING id, kind, payload_enc",
  ).bind(nowIso()).first<{ id: string; kind: string; payload_enc: string }>();
  if (!job) {
    hasPendingGatewayJobs = false;
    lastCheckedNoGatewayJobsMs = Date.now();
    return c.json({ job: null });
  }
  hasPendingGatewayJobs = true;
  return c.json({ job: { id: job.id, kind: job.kind, payload: await decryptJson(c.env, job.payload_enc) } });
});

gateway.post('/jobs/:id/result', async c => {
  const result = await c.req.json<GatewayResult>();
  await write(c.env, { table: 'gateway_jobs', op: 'UPDATE', source: 'gateway.result' },
    c.env.DB.prepare("UPDATE gateway_jobs SET status = ?, result_json = ?, finished_at = ? WHERE id = ? AND status = 'RUNNING'")
      .bind(result.ok ? 'DONE' : 'FAILED', JSON.stringify(result).slice(0, 20000), nowIso(), c.req.param('id')));
  return c.json({ ok: true });
});

export default gateway;
