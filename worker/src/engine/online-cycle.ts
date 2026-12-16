// The online prediction cycle (docs/ONLINE_PREDICTION_MIGRATION.md, steps 3–5). Every 15 minutes in the NSE session the Worker
// reads its own data, builds the models' inputs (cycle-inputs.ts), and opens a cycle with one job per local model (routes/infer.ts).
// The laptop answers the jobs. Once a cycle is answered in full, the combiner (combine.ts) turns the answers into one forecast
// and stores it in online_predictions. Shadow only: nothing here publishes to the live model_predictions table.
import type { Env } from '../env';
import { nowIso } from '../lib/db';
import { expireOverdue, INFER_MODELS, openCycle } from '../routes/infer';
import { buildCycleInputs, type CycleDailyRows } from './cycle-inputs';
import { chainRows } from './chain';
import { chainDaily } from './chain-daily';
import { combine, type ModelOutput } from './combine';
import type { Bar } from './intraday';
import type { RawHeadline } from './news';

export const OPEN_FIRST_MIN = 9 * 60 + 30;   // decision grid: 09:30 … 15:15, every 15 minutes
export const OPEN_LAST_MIN = 15 * 60 + 15;
export const RETAIN_DAYS = 3;                 // cycles and jobs older than this are removed
const NEWS_WINDOW_DAYS = 10;
const DAY = 86_400_000;

export interface IstParts { weekday: number; minute: number; day: string }

// The IST weekday (0 = Sunday), minute of day and date of an instant.
export function istParts(now: Date): IstParts {
  const ist = new Date(now.getTime() + 19_800_000);
  return { weekday: ist.getUTCDay(), minute: ist.getUTCHours() * 60 + ist.getUTCMinutes(), day: ist.toISOString().slice(0, 10) };
}

// Pure: open a cycle on a grid minute of a weekday in the session, at most once per slot (never within 10 minutes of the last).
export function shouldOpenCycle(now: Date, lastOpenedAt: string | null): boolean {
  const { weekday, minute } = istParts(now);
  if (weekday === 0 || weekday === 6) return false;
  if (minute < OPEN_FIRST_MIN || minute > OPEN_LAST_MIN || (minute - OPEN_FIRST_MIN) % 15 !== 0) return false;
  return !lastOpenedAt || now.getTime() - Date.parse(lastOpenedAt) > 10 * 60_000;
}

const hhmmOf = (ts: string) => Number(ts.slice(11, 13)) * 60 + Number(ts.slice(14, 16));

// Opens the cycle for this grid minute, if one is due. Returns the cycle id, or null when none is due.
export async function openOnlineCycle(env: Env, now = new Date()): Promise<string | null> {
  const { day, minute, weekday } = istParts(now);
  if (weekday === 0 || weekday === 6 || minute < OPEN_FIRST_MIN || minute > OPEN_LAST_MIN || (minute - OPEN_FIRST_MIN) % 15 !== 0) {
    return null;
  }
  const last = await env.DB.prepare("SELECT created_at FROM prediction_cycles WHERE kind = 'SCHEDULED' ORDER BY created_at DESC LIMIT 1").first<{ created_at: string }>();
  if (!shouldOpenCycle(now, last?.created_at ?? null)) return null;
  const since = new Date(now.getTime() - NEWS_WINDOW_DAYS * DAY).toISOString().slice(0, 10);
  const dailySince = new Date(now.getTime() - 450 * DAY).toISOString().slice(0, 10);

  const [dailyRes, vixRes, newsRes, newsStart, barRes, chain] = await Promise.all([
    env.DB.prepare("SELECT date, open, high, low, close FROM hist_candles_daily WHERE symbol = 'NIFTY' AND date >= ? ORDER BY date").bind(dailySince).all<{ date: string; open: number; high: number; low: number; close: number }>(),
    env.DB.prepare("SELECT date, close FROM hist_candles_daily WHERE symbol = 'INDIAVIX' AND date >= ? ORDER BY date").bind(dailySince).all<{ date: string; close: number }>(),
    env.DB.prepare('SELECT published_at, fetched_at, source, title FROM macro_news_feed WHERE published_at > ? ORDER BY published_at').bind(since).all<RawHeadline>(),
    env.DB.prepare('SELECT MIN(fetched_at) AS first FROM macro_news_feed').first<{ first: string | null }>(),
    env.DB.prepare("SELECT ts, open, high, low, close FROM hist_candles_1m WHERE symbol = 'NIFTY' AND ts >= ? ORDER BY ts").bind(`${day}T00:00`).all<{ ts: string; open: number; high: number; low: number; close: number }>(),
    chainDaily(env, since), // same per-day aggregates the chain route serves the laptop (cached per day)
  ]);

  const dates = dailyRes.results.map(r => r.date);
  const vixByDate = new Map(vixRes.results.map(r => [r.date, r.close] as const));
  const daily: CycleDailyRows = {
    dates,
    nifty: { open: dailyRes.results.map(r => r.open), high: dailyRes.results.map(r => r.high), low: dailyRes.results.map(r => r.low), close: dailyRes.results.map(r => r.close) },
    vix: dates.map(d => vixByDate.get(d) ?? null),
  };
  const chainRowsOut = chainRows(chain.near, chain.all, chain.atm, Object.fromEntries(dailyRes.results.map(r => [r.date, r.close])));
  if (chainRowsOut.length) {
    daily.chain = {
      dates: chainRowsOut.map(r => r.trade_date),
      ce_oi: chainRowsOut.map(r => r.ce_oi), pe_oi: chainRowsOut.map(r => r.pe_oi), ce_chg_oi: chainRowsOut.map(r => r.ce_chg_oi), pe_chg_oi: chainRowsOut.map(r => r.pe_chg_oi),
      ce_vol: chainRowsOut.map(r => r.ce_vol), pe_vol: chainRowsOut.map(r => r.pe_vol), ce_oi_all: chainRowsOut.map(r => r.ce_oi_all), pe_oi_all: chainRowsOut.map(r => r.pe_oi_all),
      atm_iv: chainRowsOut.map(r => r.atm_iv),
    };
  }
  const bars: Bar[] = barRes.results.map(b => ({ m: hhmmOf(b.ts), open: b.open, high: b.high, low: b.low, close: b.close }));
  const built = buildCycleInputs({
    daily, news: newsRes.results, newsHistoryStart: newsStart?.first ? Date.parse(newsStart.first) : null,
    day, decisionMinute: minute, bars,
  });
  const slot = `${day}T${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
  return openCycle(env, built.inputs, now, { kind: 'SCHEDULED', slot, spot: built.spot, freshness: built.freshness });
}

// Combines every fully answered cycle into one forecast, and removes cycles older than RETAIN_DAYS.
export async function finalizeOnlineCycles(env: Env, now = new Date()): Promise<{ combined: number; retired: number }> {
  const { weekday, minute } = istParts(now);
  const inMarketWindow = weekday >= 1 && weekday <= 5 && minute >= 9 * 60 + 15 && minute <= 15 * 60 + 45;
  if (!inMarketWindow && now.getUTCMinutes() % 15 !== 0) {
    return { combined: 0, retired: 0 };
  }
  await expireOverdue(env, now);
  const due = (await env.DB.prepare("SELECT id, slot, spot, freshness_json, created_at FROM prediction_cycles WHERE status = 'DONE' AND combined_at IS NULL ORDER BY created_at LIMIT 20")
    .all<{ id: string; slot: string | null; spot: number | null; freshness_json: string | null; created_at: string }>()).results;
  let combined = 0;
  for (const cyc of due) {
    const jobs = (await env.DB.prepare('SELECT model, status, result_json, error FROM prediction_jobs WHERE cycle_id = ?')
      .bind(cyc.id).all<{ model: string; status: string; result_json: string | null; error: string | null }>()).results;
    const byModel = new Map(jobs.map(j => [j.model, j] as const));
    const outputs: Record<string, ModelOutput> = {};
    for (const name of INFER_MODELS) {
      const j = byModel.get(name);
      outputs[name] = j?.status === 'DONE' && j.result_json
        ? { ...(JSON.parse(j.result_json) as ModelOutput), ok: true }
        : { ok: false, health: 'UNHEALTHY', error: j?.error ?? 'no answer from the laptop' };
    }
    const freshness = cyc.freshness_json ? JSON.parse(cyc.freshness_json) : { missing: [], market_open: false };
    const c = combine(outputs, freshness, cyc.spot);
    const at = nowIso();
    const payload = { cycleId: cyc.id, slot: cyc.slot, created_at: cyc.created_at, spot: cyc.spot, freshness, ...c };
    await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO online_predictions (cycle_id, created_at, slot, spot, outlook, status, primary_horizon, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(cyc.id, cyc.created_at, cyc.slot, cyc.spot, c.outlook, c.status, c.primary_horizon, JSON.stringify(payload)),
      env.DB.prepare('UPDATE prediction_cycles SET combined_at = ? WHERE id = ?').bind(at, cyc.id),
    ]);
    combined++;
  }
  let retired = 0;
  if (now.getUTCMinutes() % 15 === 0 || combined > 0) {
    const cutoff = new Date(now.getTime() - RETAIN_DAYS * DAY).toISOString();
    const r = await env.DB.batch([
      env.DB.prepare('DELETE FROM prediction_jobs WHERE cycle_id IN (SELECT id FROM prediction_cycles WHERE created_at < ?)').bind(cutoff),
      env.DB.prepare('DELETE FROM prediction_cycles WHERE created_at < ?').bind(cutoff),
    ]);
    retired = Number(r[1]?.meta?.changes ?? 0);
  }
  return { combined, retired };
}
