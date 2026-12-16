import { runNeoOpportunity } from './agents/trader-neo';
import { coordinatorDailyReport } from './agents/daily-report';
// ai-trading-bot Worker: REST API under /api/*, React dashboard via static assets, cron entry point.
import { Hono } from 'hono';
import type { AppContext, Env } from './env';
import { logSystemError, nowIso } from './lib/db';
import { d1LimitInfo, isD1Transient } from './lib/ingest';
import { requireSession } from './lib/session';
import ai from './routes/ai';
import analysis from './routes/analysis';
import aiUsage from './routes/ai-usage';
import { recheckExhausted } from './ai/exhaustion';
import auth, { authAccount } from './routes/auth';
import brokers from './routes/brokers';
import data from './routes/data';
import datasources from './routes/datasources';
import forecast from './routes/forecast';
import architecture from './routes/architecture';
import workflow from './routes/workflow';
import roundtable from './routes/roundtable';
import collaboration from './routes/collaboration';
import { advanceHub, discoverDiscussions, queueActivityDiscussion } from './collaboration/engine';
import { reviewWindow } from './ai/roundtable';
import { retainHubHistory } from './collaboration/retention';
import { istDate, istNow } from './lib/market';
import gateway from './routes/gateway';
import gatewayTrading from './routes/gateway-trading';
import ingest from './routes/ingest';
import ingestionAdmin from './routes/ingestion-admin';
import { ingestGlobalQuotes } from './jobs/global-quotes';
import { embedNewsBacklog, ingestNews } from './jobs/news';
import { runMcpSnapshots } from './jobs/mcp-snapshots';
import { runDailyHealth } from './jobs/daily-health';
import { refreshKnowledgeDaily } from './ai/knowledge';
import { runAgents, runCoordinationManager } from './agents';
import { runAnalysisCron, runTradeReviewCron } from './jobs/analysis';
import { recoverStalledSync, runDailySyncIfDue } from './jobs/data-sync';
import logs from './routes/logs';
import mcp, { mcpOAuthCallback } from './routes/mcp';
import predictor from './routes/predictor';
import settings from './routes/settings';
import learning from './routes/learning';
import trading from './routes/trading';
import telegram from './routes/telegram';
import { detectThreat, logSecurityThreat, SECURITY_HEADERS } from './lib/security';
import { finalizeOnlineCycles, openOnlineCycle } from './engine/online-cycle';

const app = new Hono<AppContext>();

// Global Security Shield: block hacking attempts, directory traversal, SQLi, XSS, and scanners; apply strict security headers
app.use('*', async (c, next) => {
  const url = new URL(c.req.url);
  const threat = detectThreat(url, c.req.method, c.req.raw.headers);
  if (threat) {
    c.executionCtx.waitUntil(logSecurityThreat(c.env, threat, c.req.raw));
    // Generic body: the rule that fired and its remediation are kept in the admin log, not sent to the requester.
    return c.json({ error: 'Forbidden' }, 403);
  }

  await next();

  for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
    c.header(k, v);
  }
  c.header('Content-Security-Policy', SECURITY_HEADERS['Content-Security-Policy'].replace("connect-src 'self' https:;", "connect-src 'self' https: " + new URL(c.req.url).origin.replace(/^http/, 'ws') + ';'));
  if (c.req.path.startsWith('/api/')) {
    c.header('Cache-Control', 'no-store');
  }
});

// Public: health, login flow, Telegram webhook (secret-token checked), VPS gateway (HMAC checked),
// laptop prediction engine (HMAC checked with its own secret).
app.get('/api/health', c => c.json({ ok: true, service: 'ai-trading-bot', time: nowIso() }));
app.route('/api/auth', auth);
app.route('/api/telegram', telegram);
app.route('/api/gateway', gateway);
app.route('/api/gateway', gatewayTrading); // VPS exit monitor + funds push (VPS HMAC only)
app.route('/api/mcp-oauth', mcpOAuthCallback);
app.route('/api/ingest', ingest);
app.route('/api/predictor', predictor);

// Everything else needs an admin session.
app.use('/api/*', requireSession);
app.route('/api/learning', learning);
app.route('/api/account', authAccount);
app.route('/api/settings', settings);
app.route('/api/ai-providers', ai);
app.route('/api/ai-usage', aiUsage);
app.route('/api/brokers', brokers);
app.route('/api/mcp', mcp);
app.route('/api/data-sources', datasources);
app.route('/api/logs', logs);
app.route('/api/data', data);
app.route('/api/ingestion', ingestionAdmin);
app.route('/api/analysis', analysis);
app.route('/api/trading', trading);
app.route('/api/forecast', forecast);
app.route('/api/roundtable', roundtable);
app.route('/api/collaboration', collaboration);
app.route('/api/architecture', architecture);   // read-only; behind requireSession (app.use('/api/*') above)
app.route('/api/workflow', workflow);           // read-only LangGraph run monitor; behind requireSession

app.notFound(c => (c.req.path.startsWith('/api/') ? c.json({ error: 'not found' }, 404) : c.env.ASSETS.fetch(c.req.raw)));

app.onError(async (err, c) => {
  const limit = d1LimitInfo(err);
  if (limit.isLimit) {
    return c.json({ error: limit.message }, 503);
  }
  if (isD1Transient(err)) {
    await logSystemError(c.env, `api ${c.req.method} ${c.req.path}`, 'WARN', err);
    return c.json({ error: 'Database temporarily unavailable (transient D1 error), retry shortly', retryable: true }, 503);
  }
  await logSystemError(c.env, `api ${c.req.method} ${c.req.path}`, 'ERROR', err);
  return c.json({ error: 'Internal error — see Data & DB Logs → System Errors' }, 500);
});

// Every 5 minutes: housekeeping, due MCP snapshots, agents, paper-trade marking and the analysis scheduler;
// every 15 minutes: news + global quotes.
async function scheduled(event: ScheduledController, env: Env) {
  await recoverStalledSync(env).catch(e => logSystemError(env, 'cron.sync_recovery', 'ERROR', e));
  // Online prediction cycle (shadow): open the 15-minute cycle when it is due, and combine the answered ones.
  await openOnlineCycle(env, new Date(event.scheduledTime)).catch(e => logSystemError(env, 'cron.online_cycle_open', 'ERROR', e));
  await finalizeOnlineCycles(env, new Date(event.scheduledTime)).catch(e => logSystemError(env, 'cron.online_cycle_finalize', 'ERROR', e));
  // Returns at once except at 00:00 IST, when it tests every AI model, MCP server, data source and broker.
  await runDailyHealth(env, event.scheduledTime).catch(e => logSystemError(env, 'cron.daily_health', 'ERROR', e));
  // Once a day at 00:05 IST: reload the knowledge notes into the RAG store that agents and models read from.
  await refreshKnowledgeDaily(env, event.scheduledTime).catch(e => logSystemError(env, 'cron.knowledge', 'ERROR', e));
  if (new Date(event.scheduledTime).getUTCMinutes() % 5 !== 0) {
    await runTradeReviewCron(env, event.scheduledTime).catch(e => logSystemError(env, 'cron.trade_review', 'ERROR', e));
    return;
  }
  await runMcpSnapshots(env).catch(e => logSystemError(env, 'cron.mcp_snapshots', 'ERROR', e));
  await runAgents(env, event.scheduledTime).catch(e => logSystemError(env, 'cron.agents', 'ERROR', e));
  await runCoordinationManager(env).catch(e => logSystemError(env, 'cron.coordinator', 'ERROR', e));
  await runNeoOpportunity(env).catch(e => logSystemError(env, 'cron.neo', 'ERROR', e));
  await recheckExhausted(env).catch(e => logSystemError(env, 'cron.ai_recheck', 'WARN', e));
  if (new Date(event.scheduledTime).getUTCMinutes() % 15 === 0) {
    await ingestNews(env).catch(e => logSystemError(env, 'cron.news', 'ERROR', e));
    await ingestGlobalQuotes(env).catch(e => logSystemError(env, 'cron.global_quotes', 'ERROR', e));
    await embedNewsBacklog(env).catch(e => logSystemError(env, 'cron.news.backlog', 'WARN', e));
  }
  await runAnalysisCron(env, event.scheduledTime).catch(e => logSystemError(env, 'cron.analysis', 'ERROR', e));
  await coordinatorDailyReport(env, event.scheduledTime).catch(e => logSystemError(env, 'cron.coordinator_daily', 'ERROR', e));
  await runDailySyncIfDue(env, event.scheduledTime).catch(e => logSystemError(env, 'cron.data_sync', 'ERROR', e));
  try {
    const now = nowIso();
    const isHourly = new Date(event.scheduledTime).getUTCMinutes() === 0;
    const stmts = [
      env.DB.prepare("UPDATE telegram_approvals SET status = 'EXPIRED' WHERE status = 'PENDING' AND expires_at < ?").bind(now),
      env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now),
      env.DB.prepare("UPDATE gateway_jobs SET status = 'EXPIRED', payload_enc = '' WHERE status IN ('PENDING', 'RUNNING') AND expires_at < ?").bind(now),
      env.DB.prepare('DELETE FROM mcp_oauth_pending WHERE expires_at < ?').bind(now),
      env.DB.prepare(
        "INSERT INTO daemon_heartbeats (daemon, host, last_seen_at, status) VALUES ('worker-cron', 'cloudflare', ?, 'OK') ON CONFLICT(daemon) DO UPDATE SET last_seen_at = excluded.last_seen_at, status = 'OK'",
      ).bind(now),
    ];
    if (isHourly) {
      stmts.push(
        env.DB.prepare("DELETE FROM login_challenges WHERE expires_at < datetime('now', '-1 day')"),
        env.DB.prepare("DELETE FROM gateway_jobs WHERE created_at < datetime('now', '-7 day')"),
        env.DB.prepare("DELETE FROM model_predictions WHERE id < strftime('%Y-%m-%d', 'now', '-180 day')"),
        env.DB.prepare("DELETE FROM db_operation_logs WHERE timestamp < datetime('now', '-7 day')"),
      );
    }
    await env.DB.batch(stmts);
  } catch (e) {
    await logSystemError(env, 'cron.housekeeping', 'ERROR', e);
  }
}

export { LiveTicks } from './live/ticks-do';
export { DataSync } from './jobs/data-sync-do';
export { CollaborationEvents } from './collaboration/events';
export { AuthState } from './auth/auth-state-do';

export default {
  fetch: app.fetch,
  scheduled: (event: ScheduledController, env: Env, ctx: ExecutionContext) => {
    const started = Date.now();
    ctx.waitUntil(scheduled(event, env).then(async () => {
      if (Date.now() - started > 15000 && !reviewWindow()) return;
      if (new Date(event.scheduledTime).getUTCHours() === 18 && new Date(event.scheduledTime).getUTCMinutes() === 45) {
        await retainHubHistory(env).catch(error => logSystemError(env, 'cron.collaboration_retention', 'WARN', error));
      }
      if (new Date(event.scheduledTime).getUTCMinutes() % 5 === 0) {
        await queueActivityDiscussion(env, istDate(istNow())).catch(error => logSystemError(env, 'cron.collaboration_activity', 'WARN', error));
        await discoverDiscussions(env, istDate(istNow())).catch(error => logSystemError(env, 'cron.collaboration_events', 'WARN', error));
        await advanceHub(env).catch(error => logSystemError(env, 'cron.collaboration', 'WARN', error));
      }
    }));
  },
} satisfies ExportedHandler<Env>;
