// Fetch, sync and store all data: news, global markets, MCP reads, then RAG memory and the agents' daily records. Runs by
// hand from the Data & DB Logs page and every day at 17:00 IST. Each step stands alone: a failing source is recorded and
// the rest still run. Progress is saved after each step, so the page can show a run while it is still going.
import type { Env } from '../env';
import { logOp, nowIso } from '../lib/db';
import { ingestNews, embedNewsBacklog } from './news';
import { ingestGlobalQuotes } from './global-quotes';
import { runMcpSnapshots } from './mcp-snapshots';
import { backfillRagDocuments } from '../ai/rag-documents';
import { indexAgentDays } from '../ai/agent-memory';
import { latestQuoteKeysSql } from '../lib/market-reads';

export interface SyncStep { step: string; ok: boolean; detail: string; state?: 'UPDATED' | 'UNCHANGED' | 'FALLBACK' | 'PARTIAL' | 'NO_DATA' | 'FAILED' | 'DISABLED' }
export interface SyncRun { trigger: 'MANUAL' | 'DAILY_5PM'; startedAt: string; updatedAt: string; finishedAt: string | null; status: 'RUNNING' | 'DONE'; steps: SyncStep[] }

const LAST_KEY = 'sync.last';
const IST_OFFSET_MS = 19_800_000;
const istDate = (ms: number) => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
const istHourMinute = (ms: number) => { const d = new Date(ms + IST_OFFSET_MS); return { hour: d.getUTCHours(), minute: d.getUTCMinutes() }; };

// A step that takes longer than this is recorded as failed, so one stuck source cannot hold the whole run.
export const STEP_TIMEOUT_MS = 120_000;
// A run with no progress for this long is stalled: a new run may start.
export const STALE_AFTER_MS = 5 * 60_000;

export async function recoverStalledSync(env: Env) {
  const { hour, minute } = istHourMinute(Date.now());
  const inSyncWindow = hour === 17 || (hour === 18 && minute <= 30);
  if (!inSyncWindow && minute % 15 !== 0) return;
  const run = await getSyncStatus(env);
  if (env.SYNC && run?.status === 'RUNNING' && Date.now() - Date.parse(run.updatedAt ?? run.startedAt) > STALE_AFTER_MS) {
    await env.SYNC.get(env.SYNC.idFromName('data-sync')).start(run.trigger);
  }
}

async function runStep(name: string, fn: () => Promise<string | Omit<SyncStep, 'step'>>): Promise<SyncStep> {
  const timers: ReturnType<typeof setTimeout>[] = [];
  const timeout = new Promise<never>((_, reject) => {
    timers.push(setTimeout(() => reject(new Error(`timed out after ${STEP_TIMEOUT_MS / 1000} s`)), STEP_TIMEOUT_MS));
  });
  try {
    const result = await Promise.race([fn(), timeout]);
    return typeof result === 'string' ? { step: name, ok: true, detail: result } : { step: name, ...result };
  } catch (e) {
    return { step: name, ok: false, detail: (e as Error).message.slice(0, 200) };
  } finally {
    timers.forEach(t => clearTimeout(t));
  }
}

export async function saveRun(env: Env, run: SyncRun) {
  run.updatedAt = nowIso();
  await env.DB.prepare('INSERT INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at')
    .bind(LAST_KEY, JSON.stringify(run), run.updatedAt).run();
}

export async function getSyncStatus(env: Env): Promise<SyncRun | null> {
  const row = await env.DB.prepare('SELECT value_json FROM agent_state WHERE key = ?').bind(LAST_KEY).first<{ value_json: string }>();
  return row ? (JSON.parse(row.value_json) as SyncRun) : null;
}

export async function syncAllData(env: Env, trigger: SyncRun['trigger'], resume?: SyncRun): Promise<SyncRun> {
  const run: SyncRun = resume ?? { trigger, startedAt: nowIso(), updatedAt: nowIso(), finishedAt: null, status: 'RUNNING', steps: [] };
  await saveRun(env, run);
  const today = istDate(Date.now());

  const steps: (() => Promise<SyncStep>)[] = [
    () => runStep('News feeds', async () => {
      const r = await ingestNews(env);
      const backlog = await embedNewsBacklog(env);
      const embedded = r.embedded + backlog;
      const detail = `${r.fetched} fetched, ${r.inserted} new, ${Math.max(0, r.fetched - r.inserted)} already stored; ${embedded} embedded (new + backlog)${r.errors.length ? `; ${r.errors.join('; ')}` : ''}`;
      return { ok: r.fetched > 0 || embedded > 0, state: r.errors.length ? 'PARTIAL' : r.inserted || embedded ? 'UPDATED' : r.fetched ? 'UNCHANGED' : 'NO_DATA', detail };
    }),
    () => runStep('Global markets', async () => {
      const r = await ingestGlobalQuotes(env);
      const why = [...new Set(Object.values(r.reasons))].slice(0, 2).join('; ');
      const coverage = (await env.DB.prepare(`${latestQuoteKeysSql()} SELECT instrument, ts AS latest FROM l WHERE ts IS NOT NULL`).all<{ instrument: string; latest: string }>()).results;
        const absent = ['DJI','SPX','IXIC','DAX','N225','SSEC','HSI','WTI','BRENT','GOLD','DXY','US10Y'].filter(i => !coverage.some(c => c.instrument === i));
        const weekend = [0, 6].includes(new Date(Date.now() + IST_OFFSET_MS).getUTCDay());
        const maxAge = (weekend ? 96 : 48) * 3600_000;
        const stale = coverage.filter(c => !(Date.now() - Date.parse(c.latest) <= maxAge)).map(c => c.instrument);
        const fallbackComplete = !absent.length && !stale.length;
        return { ok: r.written > 0 || fallbackComplete, state: r.missing.length ? fallbackComplete ? 'FALLBACK' : 'PARTIAL' : r.written ? 'UPDATED' : 'UNCHANGED',
          detail: `${r.written} API quote(s) written; ${coverage.length}/12 instruments in database (including VPS scraper)${fallbackComplete && r.missing.length ? '; VPS fallback supplies complete recent coverage' : ''}${absent.length ? `; no stored data: ${absent.join(', ')}` : ''}${stale.length ? `; stale quotes: ${stale.join(', ')}` : ''}${why ? `; API coverage: ${why}` : ''}` };
    }),
    () => runStep('MCP reads', async () => {
      const r = await runMcpSnapshots(env, { force: true });
      const entries = Object.entries(r.results);
        const unchanged = entries.filter(([, s]) => s.startsWith('UNCHANGED')).length;
      const noData = entries.filter(([, s]) => s.startsWith('NO_DATA')).length;
      const errors = entries.filter(([, s]) => s.startsWith('ERROR')).length;
        return { ok: r.stored > 0 || unchanged > 0, state: errors || noData ? (r.stored > 0 || unchanged > 0 ? 'PARTIAL' : errors ? 'FAILED' : 'NO_DATA') : unchanged && !r.stored ? 'UNCHANGED' : r.stored ? 'UPDATED' : 'NO_DATA',
        detail: `${r.stored} stored, ${unchanged} unchanged, ${noData} no-data, ${errors} errors of ${r.ran} tools; ${entries.map(([job, status]) => `${job}: ${status}`).join('; ') || 'No enabled MCP jobs'}` };
    }),
    () => runStep('RAG memory', async () => {
      const r = await backfillRagDocuments(env, 7);
      return `${r.closedTrades} closed trade(s) indexed${r.failedTrades ? `, ${r.failedTrades} failed` : ''}; last ${r.days} day(s) of context`;
    }),
    () => runStep('Agent memory', async () => {
      await indexAgentDays(env, today);
      return `daily records for ${today}`;
    }),
  ];

  for (const next of steps.slice(run.steps.length)) {
    run.steps.push(await next());
    await saveRun(env, run);
  }
  run.status = 'DONE';
  run.finishedAt = nowIso();
  await saveRun(env, run);
  const failed = run.steps.filter(s => !s.ok).length;
  await logOp(env, { table: 'agent_state', op: 'UPSERT', count: run.steps.length - failed, status: failed ? 'FAILED' : 'SUCCESS', source: `sync.all.${trigger.toLowerCase()}`,
    reason: run.steps.map(s => `${s.step}: ${s.ok ? 'ok' : 'FAILED'}`).join('; ') });
  return run;
}

// At 17:00 IST (the first minutes of that hour, since the cron ticks every minute) run the full sync once per IST day.
// The marker row makes the other ticks, and any retry, do nothing.
export async function runDailySyncIfDue(env: Env, scheduledTime: number): Promise<SyncRun | null> {
  const { hour, minute } = istHourMinute(scheduledTime);
  if (hour !== 17 || minute >= 5) return null;
  const marker = await env.DB.prepare('INSERT OR IGNORE INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3)')
    .bind(`sync.daily.${istDate(scheduledTime)}`, JSON.stringify({ at: nowIso() }), nowIso()).run();
  if (!marker.meta.changes) return null;
  if (env.SYNC) {
    await env.SYNC.get(env.SYNC.idFromName('data-sync')).start('DAILY_5PM');
    return getSyncStatus(env);
  }
  return syncAllData(env, 'DAILY_5PM');
}
