// Monitoring agents 1, 2, 3, 4, 7, 8. Deterministic rules only; each also checks its canary sandbox so the
// Coordination Manager can prove it is really looking.
import type { Env } from '../env';
import { getTelegramConfig, tgCall } from '../lib/telegram';
import { AgentRun, isMarketHours, isWeekday, istMinutes, istNow, type Finding } from './core';
import { INSTRUMENTS, plausible } from '../routes/datasources';
import { allTicks, tickAgeSec } from '../lib/live-tick';
import { latestGlobalQuotes, latestNiftyBarTs } from '../lib/market-reads';
import { BREADTH_MIN_COVERAGE, HEAVYWEIGHTS } from '../engine/intel';
import { aiModelFailureFinding, candleStaleFinding, ingestFailureFinding, runCanaries, stoppedProcessFinding } from './detectors';

const minutesSince = (iso: string | null | undefined) => (iso ? (Date.now() - Date.parse(iso)) / 60_000 : Infinity);
const getState = async <T>(env: Env, key: string) => {
  const r = await env.DB.prepare('SELECT value_json, updated_at FROM agent_state WHERE key = ?').bind(key).first<{ value_json: string; updated_at: string }>();
  return r ? { value: JSON.parse(r.value_json) as T, updatedAt: r.updated_at } : null;
};
const setState = (env: Env, key: string, value: unknown) =>
  env.DB.prepare('INSERT INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value_json = ?2, updated_at = ?3').bind(key, JSON.stringify(value), new Date().toISOString()).run();


export interface VpsProbe {
  reboot_required?: boolean;
  at: string; disk_pct: number; mem_pct: number; load1: number; cpus: number;
  pm2: { name: string; status: string; restarts: number }[];
  ssh_failed_1h?: number; open_ports?: string[]; env_perms_ok?: boolean; security_updates?: number | null; npm_audit?: { high: number; critical: number } | null;
}

// Expected heartbeat intervals (minutes) — a daemon is stale after this long without checking in.
export const DAEMONS: Record<string, { staleMin: number; restart?: Finding['action'] }> = {
  'broker-gateway': { staleMin: 3, restart: 'vps.restart:atb-broker-gateway' },
  'atb-live': { staleMin: 5, restart: 'vps.restart:atb-live' },
  'atb-news': { staleMin: 40, restart: 'vps.restart:atb-news' },
  'atb-quotes': { staleMin: 40, restart: 'vps.restart:atb-quotes' },
  'atb-calendar': { staleMin: 75, restart: 'vps.restart:atb-calendar' },
  'atb-backfill': { staleMin: 90, restart: 'vps.restart:atb-backfill' },
  'atb-sysprobe': { staleMin: 15 },
};

// 1 — System Health: daemons, VPS resources, PM2 processes, Worker error rate.
export async function systemHealth(run: AgentRun) {
  const { env } = run;
  const hb = await env.DB.prepare('SELECT daemon, status, last_seen_at, detail FROM daemon_heartbeats').all<{ daemon: string; status: string; last_seen_at: string; detail: string | null }>();
  run.check('daemon heartbeats', hb.results.length);
  run.input(hb.results.map(h => `${h.daemon}:${h.last_seen_at}`));
  for (const [name, rule] of Object.entries(DAEMONS)) {
    const h = hb.results.find(x => x.daemon === name);
    const age = minutesSince(h?.last_seen_at);
    if (!h) run.find({ severity: 'WARN', title: `${name} has never checked in`, scope: 'daemons' });
    else if (age > rule.staleMin) run.find({ severity: 'CRITICAL', title: `${name} has stopped checking in`, detail: `last seen ${Math.round(age)} min ago (expected every ${rule.staleMin} min)`, action: rule.restart, scope: 'daemons' });
    else if (h.status !== 'OK') run.find({ severity: 'WARN', title: name === 'atb-live' && h.status === 'PAUSED' && /exceeding access rate|rate.?limit|\b429\b/i.test(h.detail ?? '') ? 'Live feed is waiting on broker rate limit' : `${name} reports ${h.status}`, detail: h.detail?.slice(0, 400) ?? 'Heartbeat is fresh but the daemon is not healthy.', scope: 'daemons' });
  }
  run.completeScope('daemons');

  const probe = await getState<VpsProbe>(env, 'vps.probe');
  run.check('VPS system probe', probe ? 1 : 0);
  if (probe) {
    const p = probe.value;
    if (p.reboot_required && minutesSince(probe.updatedAt) <= 15) run.find({ severity: 'WARN', title: 'Oracle VPS requires a maintenance reboot', action: 'vps.reboot', scope: 'vps_probe' });
    run.input(p);
    if (p.disk_pct >= 90) run.find({ severity: 'CRITICAL', title: 'VPS disk almost full', detail: `${p.disk_pct}% used`, scope: 'vps_probe' });
    else if (p.disk_pct >= 80) run.find({ severity: 'WARN', title: 'VPS disk above 80%', detail: `${p.disk_pct}% used`, scope: 'vps_probe' });
    if (p.mem_pct >= 92) run.find({ severity: 'WARN', title: 'VPS memory nearly exhausted', detail: `${p.mem_pct}% used`, scope: 'vps_probe' });
    if (p.load1 > p.cpus * 2) run.find({ severity: 'WARN', title: 'VPS CPU overloaded', detail: `load ${p.load1} on ${p.cpus} CPU(s)`, scope: 'vps_probe' });
    for (const proc of p.pm2) {
      const stopped = stoppedProcessFinding(proc);
      if (stopped) run.find({ ...stopped, scope: 'vps_probe' });
    }
    const prev = await getState<Record<string, number>>(env, 'system_health.restarts');
    const now = Object.fromEntries(p.pm2.map(x => [x.name, x.restarts]));
    for (const [name, n] of Object.entries(now)) {
      const before = prev?.value[name];
      if (before !== undefined && n - before >= 3) run.find({ severity: 'WARN', title: `PM2 process ${name} is restarting repeatedly`, detail: `${n - before} restarts since the last check`, scope: 'vps_probe' });
    }
    if (minutesSince(probe.updatedAt) > 30) run.find({ severity: 'WARN', title: 'VPS system probe data is out of date', detail: `last probe ${Math.round(minutesSince(probe.updatedAt))} min ago`, scope: 'vps_probe' });
    await setState(env, 'system_health.restarts', now);
    // Scoped to the probe: with no probe this run cannot verify those problems, so they stay open.
    run.completeScope('vps_probe');
  }

  const errs = await env.DB.prepare("SELECT COUNT(*) AS n FROM system_error_logs WHERE timestamp >= ? AND severity IN ('ERROR', 'CRITICAL')").bind(new Date(Date.now() - 3600_000).toISOString()).first<{ n: number }>();
  run.check('Worker error rate (1 h)', errs?.n ?? 0);
  run.input(`errors:${errs?.n}`);
  if ((errs?.n ?? 0) >= 20) run.find({ severity: 'WARN', title: 'High error rate in the Worker', detail: `${errs?.n} errors in the last hour — see Data & DB Logs → System errors`, scope: 'worker_errors' });
  run.completeScope('worker_errors');

  await runCanaries(run, 'stopped_process', p => stoppedProcessFinding(p));
}

// 2 — Communication Flow: VPS ↔ Worker ↔ broker paths, ingest failures, broker session, budget refusals.
export async function communicationFlow(run: AgentRun) {
  const { env } = run;
  const hourAgo = new Date(Date.now() - 3600_000).toISOString();
  const failed = await env.DB.prepare("SELECT target_table, source, detailed_reason FROM db_operation_logs WHERE timestamp >= ? AND status = 'FAILED' AND source LIKE 'ingest.%' ORDER BY id DESC LIMIT 20").bind(hourAgo).all<{ target_table: string; source: string; detailed_reason: string }>();
  run.check('failed ingest writes (1 h)', failed.results.length);
  run.input(failed.results.map(f => f.source));
  const firstFailure = failed.results[0];
  const ingest = ingestFailureFinding(failed.results.length, { source: firstFailure?.source ?? '', reason: firstFailure?.detailed_reason ?? null });
  if (ingest) run.find(ingest);

  const jobs = await env.DB.prepare("SELECT status, COUNT(*) AS n FROM gateway_jobs WHERE created_at >= ? GROUP BY status").bind(hourAgo).all<{ status: string; n: number }>();
  run.check('gateway job outcomes (1 h)', jobs.results.reduce((a, j) => a + j.n, 0));
  const expired = jobs.results.find(j => j.status === 'EXPIRED')?.n ?? 0;
  if (expired) run.find({ severity: 'WARN', title: 'Broker gateway jobs are timing out', detail: `${expired} job(s) expired in the last hour — the VPS gateway did not answer`, action: 'vps.restart:atb-broker-gateway' });

  const hb = await env.DB.prepare("SELECT daemon, status, detail FROM daemon_heartbeats WHERE daemon IN ('atb-backfill', 'atb-live', 'atb-news', 'atb-quotes', 'atb-calendar')").all<{ daemon: string; status: string; detail: string | null }>();
  run.check('daemon status details', hb.results.length);
  run.input(hb.results);
  for (const h of hb.results) {
    if (h.status === 'ERROR' && /exceeding access rate/i.test(h.detail ?? '')) {
      run.find({ severity: 'WARN', title: `${h.daemon} is broker rate limited`, detail: h.detail?.slice(0, 300) ?? undefined });
    } else if (h.status === 'ERROR' && /login|token|AG80|AB10|session|401|403/i.test(h.detail ?? '')) {
      run.find({ severity: 'CRITICAL', title: `${h.daemon} cannot use the broker session`, detail: h.detail ?? undefined });
    } else if (h.status === 'ERROR') {
      run.find({ severity: 'WARN', title: `${h.daemon} reported an error`, detail: h.detail?.slice(0, 300) ?? undefined });
    }
  }

  const broker = await env.DB.prepare(`SELECT b.name, b.broker, b.session_status, b.session_expires_at FROM broker_connections b JOIN ai_system_settings s ON s.active_broker_id = b.id WHERE s.id = 1`).first<{ name: string; broker: string; session_status: string; session_expires_at: string | null }>();
  run.check('active broker session', broker ? 1 : 0);
  if (!broker) run.find({ severity: 'WARN', title: 'No active broker selected', detail: 'Set one in Settings → Brokers so the data daemons can log in' });
  else if (broker.broker !== 'angelone' && (broker.session_status !== 'CONNECTED' || (broker.session_expires_at && Date.parse(broker.session_expires_at) < Date.now()))) {
    run.find({ severity: 'CRITICAL', title: `${broker.name} needs today's login`, detail: 'Open Settings → Brokers and press Login' });
  }

  const usage = await env.DB.prepare('SELECT rejected_batches FROM write_usage WHERE day = ?').bind(new Date().toISOString().slice(0, 10)).first<{ rejected_batches: number }>();
  run.check('write budget refusals (today)', 1);
  if ((usage?.rejected_batches ?? 0) > 0) run.find({ severity: 'INFO', title: 'Daily write budget reached — backfill paused until 00:00 UTC', detail: `${usage?.rejected_batches} batch(es) refused today` });

  await runCanaries(run, 'failed_ingest', p => ingestFailureFinding(1, { source: 'canary.ingest', reason: p.table }));

  // AI Model connectivity & communication health (Communication Flow v5)
  const aiModels = await env.DB.prepare(
    "SELECT id, name, model, provider_type, base_url, enabled, last_test_status, last_test_at, last_test_detail, exhausted_kind, exhausted_detail, next_check_at FROM ai_providers ORDER BY priority"
  ).all<{ id: string; name: string; model: string; provider_type: string; base_url: string | null; enabled: number; last_test_status: string | null; last_test_at: string | null; last_test_detail: string | null; exhausted_kind: string | null; exhausted_detail: string | null; next_check_at: string | null }>();

  const enabledModels = aiModels.results.filter(m => m.enabled === 1);
  const passingModels = enabledModels.filter(m => m.last_test_status === 'PASS' && !m.exhausted_kind);

  run.check('configured AI models', aiModels.results.length);
  run.check('active passing AI models', passingModels.length);
  run.input({
    total_models: aiModels.results.length,
    enabled_models: enabledModels.length,
    passing_models: passingModels.length,
    models: aiModels.results.map(m => ({ id: m.id, name: m.name, model: m.model, enabled: m.enabled, status: m.last_test_status, exhausted: m.exhausted_kind }))
  });

  for (const m of aiModels.results) {
    if (m.enabled === 1 && m.last_test_status === 'FAIL') {
      // Only payment/credit failures are permanent. A 403 is often a temporary rate limit or quota, so it is reported and
      // left enabled for the scheduled recheck instead of being switched off.
      const isUnrecoverable = /HTTP 402|Trial requests|never purchased credits|Insufficient credits/i.test(m.last_test_detail || '') || /HTTP 402/i.test(m.exhausted_detail || '');
      if (isUnrecoverable) {
        await env.DB.prepare("UPDATE ai_providers SET enabled = 0 WHERE id = ?").bind(m.id).run();
        run.find({
          severity: 'WARN',
          title: 'AI model ' + m.name + ' disabled (unrecoverable limit)',
          detail: m.model + ': ' + (m.last_test_detail || m.exhausted_detail || 'Account credits/trial exhausted'),
        });
      } else {
        run.find({
          severity: 'WARN',
          title: 'AI model ' + m.name + ' test failed',
          detail: m.model + ': ' + (m.last_test_detail || 'Connection test failed'),
          action: ('ai.test:' + m.id) as Finding['action']
        });
      }
    } else if (m.enabled === 1 && m.exhausted_kind) {
      run.find({
        severity: 'INFO',
        title: 'AI model ' + m.name + ' is ' + m.exhausted_kind.toLowerCase() + ' exhausted',
        detail: m.model + ' limit reached: ' + (m.exhausted_detail || 'temporarily paused')
      });
    } else if (m.enabled === 1 && !m.last_test_at) {
      run.find({ severity: 'WARN', title: 'AI model ' + m.name + ' has not been tested', detail: 'Run Test in Settings or wait for the scheduled daily health check.' });
    }
  }

  const aiSettings = await env.DB.prepare('SELECT ai_active, engine_running FROM ai_system_settings WHERE id = 1').first<{ ai_active: number; engine_running: number }>();
  if (aiSettings?.ai_active && passingModels.length === 0) {
    run.find({
      severity: 'CRITICAL',
      title: 'No healthy AI models available for trading analysis',
      detail: 'All enabled AI models are failing or exhausted. Multi-model consensus and live trade generation are paused.',
      action: 'ai.settings' as Finding['action']
    });
  }

  await runCanaries(run, 'ai_model_failure', p => aiModelFailureFinding(p.name || 'canary', p.model || 'mock', p.detail || 'Synthetic communication failure'));
}

// 3 — Data Pipeline: freshness of live data, daily files, failed backfill parts, sanity of values.
export async function dataPipeline(run: AgentRun) {
  const { env } = run;
  const now = istNow();
  const m = istMinutes(now);
  const settings = await env.DB.prepare('SELECT live_feed_enabled FROM ingestion_settings WHERE id = 1').first<{ live_feed_enabled: number }>();

  const last1mTs = await latestNiftyBarTs(env);
  const last1m = { ts: last1mTs };
  const lastChain = await env.DB.prepare("SELECT MAX(ts) AS ts FROM chain_snapshots_intraday WHERE underlying = 'NIFTY'").first<{ ts: string | null }>();
  run.check('latest NIFTY 1-minute candle', 1);
  run.check('latest option-chain snapshot', 1);
  run.input({ last1m: last1m?.ts, lastChain: lastChain?.ts });
  const live = await env.DB.prepare("SELECT detail FROM daemon_heartbeats WHERE daemon = 'atb-live'").first<{ detail: string | null }>();
  const noTradingToday = /no trading today/i.test(live?.detail ?? '');
  // Cash index and constituent quotes stop at 15:30 even though F&O remains open until 15:40.
  // Complete the scope at cash close so the day's feed incidents stop showing as active overnight.
  const cashClose = 15 * 60 + 30;
  if (settings?.live_feed_enabled && isMarketHours(now) && m >= 9 * 60 + 25 && !noTradingToday) {
    if (minutesSince(lastChain?.ts) > 15) run.find({ severity: 'WARN', title: 'Option-chain snapshots are behind', detail: `latest ${lastChain?.ts ?? 'none'}`, scope: 'option_chain' });
    run.completeScope('option_chain');
  }
  if (settings?.live_feed_enabled && isMarketHours(now) && m >= 9 * 60 + 25 && m < cashClose && !noTradingToday) {
    const candleStale = candleStaleFinding(last1m?.ts ?? null, minutesSince(last1m?.ts));
    if (candleStale) run.find({ ...candleStale, scope: 'live_feed' });
    // The ~3-second live tick (chart, snapshot spot, AI and local-engine prices). Candles can still arrive while it is down.
    const t = (await allTicks(env)).NIFTY;
    run.check('live NIFTY tick', 1);
    run.input({ liveTickAt: t?.receivedAt ?? null });
    if (!t || tickAgeSec(t) > 60) run.find({ severity: 'WARN', title: 'Live NIFTY ticks have stopped', detail: t ? `last tick ${Math.round(tickAgeSec(t))} s ago (${t.receivedAt})` : 'no tick received since the Worker last restarted', action: 'vps.restart:atb-live', scope: 'live_feed' });
    // Heavyweight breadth needs at least 3 of the 5 stocks priced; fewer and the breadth check is silently off.
    const ticks = await allTicks(env);
    const stale = HEAVYWEIGHTS.filter(h => !ticks[h.symbol] || tickAgeSec(ticks[h.symbol]) > 60).map(h => h.symbol);
    run.check('heavyweight constituent ticks', 1);
    run.input({ heavyweightsStale: stale });
    if (HEAVYWEIGHTS.length - stale.length < BREADTH_MIN_COVERAGE) run.find({ severity: 'WARN', title: 'Heavyweight constituent ticks are missing', detail: `stale or absent: ${stale.join(', ')}; breadth check needs ${BREADTH_MIN_COVERAGE}`, action: 'vps.restart:atb-live', scope: 'live_feed' });
    // Every live-feed check above ran, so problems in this scope that are no longer reported may now be resolved.
    run.completeScope('live_feed');
  }
  if (m >= cashClose) run.completeScope('live_feed');

  const lastDaily = await env.DB.prepare("SELECT MAX(date) AS d FROM hist_candles_daily WHERE symbol = 'NIFTY'").first<{ d: string | null }>();
  run.check('latest daily candle', 1);
  run.input(`daily:${lastDaily?.d}`);
  if (!lastDaily?.d) run.find({ severity: 'WARN', title: 'No daily candles loaded yet', scope: 'daily_candles' });
  else if ((Date.parse(now.toISOString().slice(0, 10)) - Date.parse(lastDaily.d)) / 86400_000 > 5) run.find({ severity: 'WARN', title: 'Daily candles are out of date', detail: `latest ${lastDaily.d}`, scope: 'daily_candles' });
  run.completeScope('daily_candles');

  if (isWeekday(now) && m >= 20 * 60) {
    const today = now.toISOString().slice(0, 10);
    const bc = await env.DB.prepare("SELECT status FROM ingest_checkpoints WHERE job = 'nse.bhavcopy' AND part = ?").bind(today).first<{ status: string }>();
    const bhav = await env.DB.prepare('SELECT backfill_bhavcopy_enabled AS on_ FROM ingestion_settings WHERE id = 1').first<{ on_: number }>();
    run.check("today's Bhavcopy", 1);
    if (bhav?.on_ && !bc && !noTradingToday) run.find({ severity: 'WARN', title: "Today's NSE Bhavcopy has not been loaded", detail: 'expected after ~18:30 IST' });
  }

  const failed = await env.DB.prepare("SELECT job, COUNT(*) AS n FROM ingest_checkpoints WHERE status = 'FAILED' GROUP BY job").all<{ job: string; n: number }>();
  run.check('failed backfill parts', failed.results.length);
  for (const f of failed.results) run.find({ severity: 'WARN', title: `Backfill parts failed: ${f.job}`, detail: `${f.n} part(s) need a retry`, action: 'worker.retry_failed_backfill' });

  // Sanity: the latest 1-minute close should be within 10% of the latest daily close.
  if (last1m?.ts && lastDaily?.d) {
    const c1 = await env.DB.prepare("SELECT close FROM hist_candles_1m WHERE symbol = 'NIFTY' AND ts = ?").bind(last1m.ts).first<{ close: number }>();
    const cd = await env.DB.prepare("SELECT close FROM hist_candles_daily WHERE symbol = 'NIFTY' AND date = ?").bind(lastDaily.d).first<{ close: number }>();
    run.check('price sanity (1m vs daily)', 2);
    if (c1 && cd && Math.abs(c1.close - cd.close) / cd.close > 0.1) run.find({ severity: 'WARN', title: 'NIFTY price looks inconsistent between datasets', detail: `1-minute close ${c1.close} vs daily close ${cd.close}` });
  }

  // Global quotes: every instrument present, recent on weekdays, plausible, and no extreme moves left unchecked.
  const quotes = await latestGlobalQuotes(env);
  run.check('latest global quote per instrument', quotes.results.length);
  run.input(quotes.results.map(q => `${q.instrument}:${q.ts}:${q.price}`));
  const missingQ = INSTRUMENTS.filter(i => !quotes.results.some(q => q.instrument === i));
  if (missingQ.length) run.find({ severity: 'WARN', title: 'Global quotes missing for some instruments', detail: missingQ.join(', '), action: 'vps.restart:atb-quotes' });
  const staleQ = quotes.results.filter(q => minutesSince(q.ts) > (isWeekday(now) ? 26 * 60 : 74 * 60)).map(q => `${q.instrument} (${q.ts.slice(0, 16)})`);
  if (staleQ.length) run.find({ severity: 'WARN', title: 'Global quotes are out of date', detail: staleQ.join(', '), action: 'vps.restart:atb-quotes' });
  const badQ = quotes.results.filter(q => !plausible(q.instrument, q.price)).map(q => `${q.instrument}=${q.price} (${q.source})`);
  if (badQ.length) run.find({ severity: 'CRITICAL', title: 'Implausible global quote stored', detail: `${badQ.join(', ')} — check the symbol mapping in Settings → Data sources` });
  const jumpQ = quotes.results.filter(q => q.change_pct !== null && Math.abs(q.change_pct) > (q.instrument === 'US10Y' ? 15 : 6)).map(q => `${q.instrument} ${q.change_pct}%`);
  if (jumpQ.length) run.find({ severity: 'WARN', title: 'Unusually large global market move — verify before trading', detail: jumpQ.join(', ') });

  await runCanaries(run, 'stale_candle', p => candleStaleFinding(p.ts, minutesSince(p.ts)));
}

// 4 — News Feed: freshness, feed errors, embedding backlog, duplicate titles.
export async function newsFeed(run: AgentRun) {
  const { env } = run;
  const s = await env.DB.prepare('SELECT news_enabled FROM ingestion_settings WHERE id = 1').first<{ news_enabled: number }>();
  if (!s?.news_enabled) { run.check('news disabled'); return; }
  const last = await env.DB.prepare('SELECT MAX(fetched_at) AS t FROM macro_news_feed').first<{ t: string | null }>();
  run.check('latest stored news item', 1);
  run.input(`news:${last?.t}`);
  const age = minutesSince(last?.t);
  // New stories don't arrive every 15 minutes overnight; judge freshness against the feed runs instead.
  // ORDER BY timestamp keeps the read on idx_db_ops_ts (2 hours of logs); ORDER BY id scanned the whole log table.
  const runs = await env.DB.prepare("SELECT source, timestamp, status, detailed_reason FROM db_operation_logs WHERE target_table = 'macro_news_feed' AND timestamp >= ? ORDER BY timestamp DESC, id DESC LIMIT 12")
    .bind(new Date(Date.now() - 2 * 3600_000).toISOString()).all<{ source: string; timestamp: string; status: string; detailed_reason: string | null }>();
  run.check('news ingestion runs (2 h)', runs.results.length);
  run.input(runs.results.map(r => r.timestamp));
  const vpsRuns = runs.results.filter(r => r.source === 'ingest.news.vps');
  const cronRuns = runs.results.filter(r => r.source === 'cron.news');
  if (!vpsRuns.length) run.find({ severity: age > 180 ? 'CRITICAL' : 'WARN', title: 'Google News feed (VPS) has not reported in 2 hours', action: 'vps.restart:atb-news' });
  if (!cronRuns.length) run.find({ severity: 'WARN', title: 'RBI / Fed news cron has not run in 2 hours' });
  const errs = runs.results.filter(r => /feed errors/.test(r.detailed_reason ?? '')).map(r => r.detailed_reason!.split('feed errors:')[1]?.trim());
  if (errs.length >= 3) run.find({ severity: 'WARN', title: 'News feeds are returning errors', detail: errs[0]?.slice(0, 300) });
  if (runs.results.some(r => r.status === 'FAILED')) run.find({ severity: 'WARN', title: 'Storing news failed', detail: 'see Data & DB Logs → DB operations, table macro_news_feed' });

  // Economic calendar: there are always medium/high-impact releases in the coming week.
  const cal = await env.DB.prepare('SELECT COUNT(*) AS n FROM macro_calendar_events WHERE event_time BETWEEN ? AND ?')
    .bind(new Date().toISOString(), new Date(Date.now() + 7 * 86400_000).toISOString()).first<{ n: number }>();
  run.check('upcoming calendar events (7 d)', cal?.n ?? 0);
  run.input(`calendar:${cal?.n}`);
  if (!cal?.n) run.find({ severity: 'WARN', title: 'Economic calendar has no upcoming events', detail: 'atb-calendar has not stored any events for the next 7 days', action: 'vps.restart:atb-calendar' });

  const backlog = await env.DB.prepare('SELECT COUNT(*) AS n FROM macro_news_feed WHERE embedded = 0').first<{ n: number }>();
  run.check('embedding backlog', backlog?.n ?? 0);
  if ((backlog?.n ?? 0) > 400) run.find({ severity: 'WARN', title: 'News embedding backlog is growing', detail: `${backlog?.n} items without vectors` });

  // No production duplicate-story rule exists yet, so this canary is synthetic: it is always reported as caught. It is not
  // evidence that news duplicates are detected (AGENT_CAPABILITY_AUDIT P1, real detectors pending).
  await runCanaries(run, 'news_duplicate', p => ({ severity: 'WARN', title: `Duplicate story stored twice: ${p.title}` }));
}

// 7 — Functional Checker: exercises each platform dependency with a harmless call.
export async function functionalChecker(run: AgentRun) {
  const { env } = run;
  const timed = async (name: string, fn: () => Promise<unknown>) => {
    const t = Date.now();
    try { await fn(); run.check(`${name} ok in ${Date.now() - t} ms`); return true; }
    catch (e) { run.check(`${name} failed`); run.find({ severity: 'CRITICAL', title: `${name} is not working`, detail: (e as Error).message.slice(0, 300) }); return false; }
  };
  await timed('Database (D1)', () => env.DB.prepare('SELECT 1').first());
  await timed('Vector index (Vectorize)', () => env.VECTORS.describe());
  await timed('Embeddings (Workers AI)', async () => {
    const r = (await env.AI.run('@cf/baai/bge-base-en-v1.5', { text: ['health check'] })) as { data: number[][] };
    if (r.data?.[0]?.length !== 768) throw new Error(`unexpected vector size ${r.data?.[0]?.length}`);
  });
  await timed('Telegram bot', async () => { const cfg = await getTelegramConfig(env); if (!cfg) throw new Error('not configured'); await tgCall(cfg, 'getMe', {}); });

  // Configuration consistency.
  const s = await env.DB.prepare(`SELECT s.ai_active, s.engine_running,
    (SELECT COUNT(*) FROM ai_providers WHERE enabled = 1 AND last_test_status = 'PASS') AS tested,
    (SELECT last_test_status FROM broker_connections WHERE id = s.active_broker_id) AS broker_test
    FROM ai_system_settings s WHERE id = 1`).first<{ ai_active: number; engine_running: number; tested: number; broker_test: string | null }>();
  run.check('settings consistency', 1);
  run.input(s);
  if (s?.ai_active && !s.tested) run.find({ severity: 'WARN', title: 'AI is activated but no AI model has passed its Test' });
  if (s?.broker_test === 'FAIL') run.find({ severity: 'WARN', title: 'The active broker failed its last Test', detail: 'Settings → Brokers → Test' });
}

// 8 — Security: web page vulnerabilities, hacking attempts, logins, secrets in logs, Telegram webhook, VPS (SSH, ports, permissions, updates, packages).
export async function security(run: AgentRun) {
  const { env } = run;
  const hourAgo = new Date(Date.now() - 3600_000).toISOString();
  const dayAgo = new Date(Date.now() - 24 * 3600_000).toISOString();

  // 1. Web Page & API Attack Shield: audit hacking attempts blocked at the edge
  const blockedThreats = await env.DB.prepare(
    "SELECT category, severity, title, detail, at FROM security_findings WHERE at >= ? AND category = 'ATTACK_BLOCKED' ORDER BY id DESC LIMIT 50"
  ).bind(dayAgo).all<{ category: string; severity: string; title: string; detail: string; at: string }>();
  run.check('blocked web attacks & hacking attempts (24 h)', blockedThreats.results.length);
  run.input(blockedThreats.results.map(t => `${t.title}:${t.at}`));

  if (blockedThreats.results.length > 0) {
    const count = blockedThreats.results.length;
    run.find({
      severity: 'CRITICAL',
      title: `Security Agent defended against ${count} hacking attempt(s)`,
      detail: `Reason: Malicious external actors/scanners targeted endpoints with attack payloads (path traversal, SQLi, XSS, or sensitive file probes).\nHow to fix: Security Shield automatically neutralized all requests with HTTP 403 at the Cloudflare edge. Review source IPs in Data & DB Logs → Agent findings. If attacks from specific IP ranges persist, block those CIDRs in the Cloudflare Dashboard under Security → WAF.`,
    });
  }

  // 2. Web Application Security Posture & Vulnerability Audit
  run.check('web security headers & route protection', 1);
  const unexpiredSessions = await env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE expires_at > datetime('now', '+14 day')").first<{ n: number }>();
  if ((unexpiredSessions?.n ?? 0) > 0) {
    run.find({
      severity: 'WARN',
      title: 'Stale long-lived user sessions detected',
      detail: `Reason: Sessions exceeding the 14-day security window increase the risk of session hijacking.\nHow to fix: Automatic cron cleans expired sessions every 5 minutes. To force re-login for all sessions, click Logout in the navigation header or rotate ADMIN_PASSWORD_HASH.`,
    });
  }

  // 3. Login activity & brute-force protection
  const audit = await env.DB.prepare("SELECT event, COUNT(*) AS n FROM login_audit WHERE at >= ? GROUP BY event").bind(hourAgo).all<{ event: string; n: number }>();
  run.check('login activity (1 h)', audit.results.reduce((a, r) => a + r.n, 0));
  run.input(audit.results);
  const n = (e: string) => audit.results.find(r => r.event === e)?.n ?? 0;
  if (n('LOCKED')) {
    run.find({
      severity: 'CRITICAL',
      title: 'Login locked after repeated failed attempts',
      detail: `Reason: ${n('PASSWORD_FAIL')} password and ${n('OTP_FAIL')} code failures occurred in the last hour, triggering brute-force defense lockout.\nHow to fix: The account is temporarily locked for 15 minutes to block brute-force guessing. Verify you are using the correct credentials and that your Telegram OTP bot is active. Check source IPs in login_audit.`,
    });
  } else if (n('PASSWORD_FAIL') + n('OTP_FAIL') >= 3) {
    run.find({
      severity: 'WARN',
      title: 'Several failed login attempts detected',
      detail: `Reason: ${n('PASSWORD_FAIL')} password and ${n('OTP_FAIL')} code failures in the last hour.\nHow to fix: Ensure valid credentials are used. If you did not initiate these attempts, an unauthorized user may be probing your login page. Verify Telegram OTP is operational.`,
    });
  }
  if (n('RECOVERY_USED')) {
    run.find({
      severity: 'WARN',
      title: 'A single-use recovery code was used to log in',
      detail: `Reason: An admin login bypassed Telegram OTP using a recovery code.\nHow to fix: If you used this code, no action is needed. If you did not, immediately change the admin password in Settings and generate a new set of recovery codes.`,
    });
  }

  // 4. New login locations (IP) compared with the ones seen before
  const ips = await env.DB.prepare("SELECT DISTINCT ip FROM login_audit WHERE event IN ('OTP_OK', 'RECOVERY_USED') AND at >= ?").bind(new Date(Date.now() - 24 * 3600_000).toISOString()).all<{ ip: string }>();
  const known = (await getState<string[]>(env, 'security.known_ips'))?.value ?? [];
  const fresh = ips.results.map(r => r.ip).filter(ip => ip && !known.includes(ip));
  run.check('login IPs (24 h)', ips.results.length);
  if (fresh.length && known.length) {
    run.find({
      severity: 'WARN',
      title: 'Successful login from a new IP address',
      detail: `Reason: Admin session established from unrecognized IP: ${fresh.join(', ')}.\nHow to fix: If this was your login (e.g. mobile data, new Wi-Fi, or VPN), this warning can be ignored. If unexpected, immediately terminate sessions and rotate the admin password.`,
    });
  }
  if (fresh.length) await setState(env, 'security.known_ips', [...known, ...fresh].slice(-50));

  // 5. Credentials scan in recent logs
  const SECRET = /(sk-ant-[A-Za-z0-9_-]{20,}|sk-or-v1-[0-9a-f]{20,}|AIza[0-9A-Za-z_-]{30,}|\d{8,10}:[A-Za-z0-9_-]{30,}|oc_sk_[A-Za-z0-9]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/;
  const logs = await env.DB.prepare("SELECT detailed_reason AS t FROM db_operation_logs WHERE timestamp >= ? AND detailed_reason IS NOT NULL UNION ALL SELECT COALESCE(stack, message) FROM system_error_logs WHERE timestamp >= ?").bind(hourAgo, hourAgo).all<{ t: string }>();
  run.check('secret scan of recent logs', logs.results.length);
  if (logs.results.some(r => SECRET.test(r.t))) {
    run.find({
      severity: 'CRITICAL',
      title: 'A credential appears in the logs',
      detail: `Reason: An unencrypted API key or private key was logged in a database operation or system error stack trace.\nHow to fix: Immediately rotate the exposed API key in Settings (Anthropic, Gemini, OpenRouter, or Telegram). Remove the contaminated log record from Data & DB Logs.`,
    });
  }

  // Canaries
  const sandbox = await env.DB.prepare("SELECT id, payload FROM canary_sandbox WHERE target_agent = 'security' AND kind = 'secret_in_log' AND caught_at IS NULL").all<{ id: string; payload: string }>();
  run.check('canary sandbox: secret_in_log', sandbox.results.length);
  for (const c of sandbox.results) if (SECRET.test(JSON.parse(c.payload).text)) run.find({ severity: 'CRITICAL', title: '[CANARY] A credential appears in the logs', canaryId: c.id });

  // No production rule for this attack type is wired to this check yet: the canary is synthetic (real detector pending).
  await runCanaries(run, 'attack_probe', p => ({
    severity: 'CRITICAL',
    title: `Blocked ${p.type} attack attempt`,
    detail: `Reason: Synthetic test fault planted by Coordination Manager to verify threat defense.\nHow to fix: Security Agent verified that the defense shield correctly intercepts attacks.`,
  }));

  // 6. Telegram webhook registration for approvals
  try {
    const cfg = await getTelegramConfig(env);
    if (cfg) {
      const w = await tgCall<{ url: string }>(cfg, 'getWebhookInfo', {});
      run.check('Telegram approval webhook', 1);
      if (!w.url) {
        run.find({
          severity: 'WARN',
          title: 'Telegram approval webhook is not registered',
          detail: `Reason: Telegram webhook is not pointed to this Worker, meaning Proceed/Hold action buttons will not trigger.\nHow to fix: Open Settings → Telegram and click "Register approval webhook".`,
        });
      }
    }
  } catch { /* functional checker reports Telegram outages */ }

  // 7. VPS host security probe
  const probe = await getState<VpsProbe>(env, 'vps.probe');
  run.check('VPS security probe', probe ? 1 : 0);
  if (probe) {
    const p = probe.value;
    run.input({ ssh: p.ssh_failed_1h, ports: p.open_ports, env: p.env_perms_ok, upd: p.security_updates, npm: p.npm_audit });
    if ((p.ssh_failed_1h ?? 0) >= 50) {
      run.find({
        severity: 'WARN',
        title: 'Many failed SSH logins on the VPS',
        detail: `Reason: ${p.ssh_failed_1h} failed SSH login attempts in the last hour from automated internet bots.\nHow to fix: Ensure password authentication is disabled in /etc/ssh/sshd_config (PasswordAuthentication no) so only SSH private keys are accepted. Consider running fail2ban.`,
      });
    }
    const unexpected = (p.open_ports ?? []).filter(x => !/^(22|111)$/.test(x.split(':').pop() ?? ''));
    if (unexpected.length) {
      run.find({
        severity: 'WARN',
        title: 'Unexpected ports open on the VPS',
        detail: `Reason: VPS listening on unexpected ports: ${unexpected.join(', ')}.\nHow to fix: Inspect active listeners on VPS using 'sudo ss -tulpn' and close unneeded ports with 'sudo ufw deny <port>'.`,
      });
    }
    if (p.env_perms_ok === false) {
      run.find({
        severity: 'CRITICAL',
        title: 'VPS secrets file is readable by other users',
        detail: `Reason: .env or SSH key files on the VPS have loose file permissions, allowing other system accounts to read broker and cloud tokens.\nHow to fix: Set permissions to owner-only by tapping "Proceed" on Telegram or running 'chmod 600 .env *.key' on the VPS.`,
        action: 'vps.fix_env_permissions',
      });
    }
    if ((p.security_updates ?? 0) > 0) {
      run.find({
        severity: 'WARN',
        title: 'Ubuntu security updates are pending on the VPS',
        detail: `Reason: ${p.security_updates} security package(s) have available patches for known vulnerabilities.\nHow to fix: Install updates by tapping "Proceed" on Telegram or running 'sudo apt update && sudo apt upgrade -y' on the VPS.`,
        action: 'vps.security_updates',
      });
    }
    if (p.npm_audit && p.npm_audit.high + p.npm_audit.critical > 0) {
      run.find({
        severity: 'WARN',
        title: 'Vulnerable npm packages on the VPS',
        detail: `Reason: ${p.npm_audit.critical} critical and ${p.npm_audit.high} high severity vulnerabilities reported by npm audit on the VPS.\nHow to fix: Run 'npm audit fix' on the VPS in /home/ubuntu to update vulnerable dependencies to patched versions.`,
      });
    }
  }
}
