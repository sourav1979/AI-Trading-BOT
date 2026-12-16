// NSE equity-derivatives (F&O) session calendar — the single source of truth for "is the market open".
// Hours: 09:15–15:40 IST, Monday–Friday, except NSE trading holidays (market_holidays, synced daily from NSE by the
// VPS live daemon). The close moved from 15:30 to 15:40 on 3 Aug 2026 (NSE closing-auction change); the derivatives
// closing price is now the VWAP of 15:10–15:40. Pre-open is a cash-market session and has no F&O trading.
import type { Env } from '../env';

export const analysisIntervalMinutes = (status: string | null | undefined, configured: number) => status === 'AI_UNAVAILABLE' || status === 'ERROR' ? Math.min(configured, 5) : configured;

export const FO_SESSION = {
  open: '09:15', close: '15:40', openMin: 9 * 60 + 15, closeMin: 15 * 60 + 40,
  closingPriceWindow: '15:10–15:40', tz: 'IST', days: 'Monday–Friday',
} as const;
// Auto AI analysis window on trading days: 09:15–14:00 IST; it resumes by itself at the next trading day's open
// while Run analysis stays on. Open trades are still managed after 14:00 (square-off at 15:15 as before).
export const AUTO_ANALYSIS = { start: '09:15', end: '14:00', startMin: 9 * 60 + 15, endMin: 14 * 60 } as const;
// New INTRADAY entries stop at INTRADAY_ENTRY_CUTOFF (or 30 min before the square-off, whichever is earlier); after
// that only POSITIONAL (hedged, carried to a later day) trades may be opened.
export const INTRADAY_ENTRY_CUTOFF = { time: '14:30', min: 14 * 60 + 30 } as const;

export const FO_SESSION_TEXT = `NSE F&O trades ${FO_SESSION.open}–${FO_SESSION.close} IST, Monday–Friday, except NSE trading holidays`;

export const istNow = (d = new Date()) => new Date(d.getTime() + 5.5 * 3600_000);   // IST wall clock in UTC fields
export const istDate = (ist = istNow()) => ist.toISOString().slice(0, 10);
export const istMinutes = (ist = istNow()) => ist.getUTCHours() * 60 + ist.getUTCMinutes();
export const isWeekday = (ist = istNow()) => ist.getUTCDay() >= 1 && ist.getUTCDay() <= 5;
export const inSessionHours = (ist = istNow()) => istMinutes(ist) >= FO_SESSION.openMin && istMinutes(ist) <= FO_SESSION.closeMin;
// Expiry / settlement instant for an F&O contract expiring on `date` (YYYY-MM-DD).
export const sessionCloseIso = (date: string) => `${date}T${FO_SESSION.close}:00+05:30`;

export async function holidayOn(env: Env, date: string): Promise<string | null> {
  const r = await env.DB.prepare("SELECT description FROM market_holidays WHERE date = ? AND segment = 'FO'").bind(date).first<{ description: string | null }>();
  return r ? r.description ?? 'NSE holiday' : null;
}

export async function isTradingDay(env: Env, ist = istNow()) {
  return isWeekday(ist) && !(await holidayOn(env, istDate(ist)));
}

// True only on a trading day between 09:15 and 15:40 IST.
export async function isMarketOpen(env: Env, ist = istNow()) {
  return inSessionHours(ist) && (await isTradingDay(env, ist));
}

export type MarketState = 'OPEN' | 'PRE_OPEN' | 'CLOSED' | 'HOLIDAY' | 'WEEKEND';

export async function marketStatus(env: Env, now = new Date()) {
  const ist = istNow(now);
  const today = istDate(ist);
  const [upcoming, last] = await Promise.all([
    env.DB.prepare("SELECT date, description FROM market_holidays WHERE segment = 'FO' AND date >= ? ORDER BY date LIMIT 40").bind(today).all<{ date: string; description: string | null }>(),
    env.DB.prepare("SELECT MAX(date) AS d FROM market_holidays WHERE segment = 'FO'").first<{ d: string | null }>(),
  ]);
  const holidays = new Map(upcoming.results.map(h => [h.date, h.description ?? 'NSE holiday']));
  const tradingOn = (d: Date) => isWeekday(d) && !holidays.has(istDate(d));
  const m = istMinutes(ist);
  const holiday = holidays.get(today) ?? null;
  const state: MarketState = !isWeekday(ist) ? 'WEEKEND' : holiday ? 'HOLIDAY' : m < FO_SESSION.openMin ? 'PRE_OPEN' : m <= FO_SESSION.closeMin ? 'OPEN' : 'CLOSED';

  // Next session start: today if before the open on a trading day, else the next weekday that isn't a holiday.
  let next: string | null = null;
  const d = new Date(ist);
  for (let i = 0; i < 15 && !next; i++) {
    if (tradingOn(d) && (i > 0 || state === 'PRE_OPEN')) next = `${istDate(d)}T${FO_SESSION.open}:00+05:30`;
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return {
    state, today, istTime: ist.toISOString().slice(11, 16), holiday,
    session: FO_SESSION, text: FO_SESSION_TEXT,
    closesAt: state === 'OPEN' ? sessionCloseIso(today) : null,
    nextOpen: state === 'OPEN' ? null : next,
    upcomingHolidays: upcoming.results.filter(h => isWeekdayDate(h.date)).slice(0, 12).map(h => ({ date: h.date, description: h.description })),
    calendarThrough: last?.d ?? null,   // NSE publishes next year's list in December; the VPS sync picks it up
  };
}

// Scheduled AI runs are held while a trade limit is reached: the open INTRADAY trades have reached max_open_positions
// or the open POSITIONAL trades have reached max_open_positional (either venue). `lastTradeClosedAt` lets the next run
// start straight away after any trade closes, instead of waiting out the interval.
export interface AutoRunGate { held: boolean; lastTradeClosedAt: string | null }
export async function autoRunGate(env: Env): Promise<AutoRunGate> {
  const dayStart = new Date(Date.parse(`${istDate()}T00:00:00+05:30`)).toISOString();
  const [open, closed, auto] = await Promise.all([
    env.DB.prepare(`SELECT SUM(CASE WHEN trade_type = 'INTRADAY' THEN 1 ELSE 0 END) AS intraday, SUM(CASE WHEN trade_type = 'POSITIONAL' THEN 1 ELSE 0 END) AS positional,
        (SELECT max_open_positions FROM limits WHERE id = 1) AS maxIntraday, (SELECT max_open_positional FROM limits WHERE id = 1) AS maxPositional
      FROM paper_trades WHERE status IN ('PENDING', 'OPEN', 'CLOSING')`).first<{ intraday: number | null; positional: number | null; maxIntraday: number; maxPositional: number }>(),
    env.DB.prepare("SELECT MAX(closed_at) AS c FROM paper_trades WHERE status = 'CLOSED'").first<{ c: string | null }>(),
    env.DB.prepare(`SELECT (SELECT COUNT(*) FROM paper_trades WHERE mode = 'AUTO' AND opened_at >= ? AND status != 'FAILED') AS today,
        (SELECT max_auto_trades_per_day FROM limits WHERE id = 1) AS max`).bind(dayStart).first<{ today: number; max: number }>(),
  ]);
  // The daily auto-trade cap holds runs for the rest of the day; the open-trade caps hold them until a trade closes.
  const openHeld = !!open && ((open.intraday ?? 0) >= open.maxIntraday || (open.positional ?? 0) >= open.maxPositional);
  const dailyHeld = !!auto && auto.today >= auto.max;
  return { held: openHeld || dailyHeld, lastTradeClosedAt: closed?.c ?? null };
}

// Daily schedule decision, run by the cron every minute (see jobs/analysis.ts). Returns the change to make, or null.
//  - Outside the 09:15–14:00 window on a trading day (or on any non-trading day) a running engine is stopped.
//  - The first window tick of each trading day starts the engine (once a tested model is active), unless a limit is reached.
//  - Inside the window the engine stops while a trade limit is reached (schedule_held) and restarts when it clears.
export interface ScheduleInput {
  trading: boolean; min: number; autoSchedule: boolean; engineRunning: boolean; scheduleHeld: boolean;
  startedToday: boolean; allowed: boolean; limitHeld: boolean;
}
export interface SchedulePatch { engine_running?: 0 | 1; schedule_held?: 0 | 1; started_today?: true }
export function scheduleStep(i: ScheduleInput): SchedulePatch | null {
  if (!i.autoSchedule) return null;
  if (!i.trading || i.min > AUTO_ANALYSIS.endMin) return i.engineRunning || i.scheduleHeld ? { engine_running: 0, schedule_held: 0 } : null;
  if (i.min < AUTO_ANALYSIS.startMin) return null;
  if (!i.startedToday && i.allowed) return { started_today: true, engine_running: i.limitHeld ? 0 : 1, schedule_held: i.limitHeld ? 1 : 0 };
  if (i.engineRunning && i.limitHeld) return { engine_running: 0, schedule_held: 1 };
  if (!i.engineRunning && i.scheduleHeld && !i.limitHeld && i.allowed) return { engine_running: 1, schedule_held: 0 };
  return null;
}

// When the analysis cron (5-minute ticks, see jobs/analysis.ts) will next start an AI analysis: the first tick in
// today's 09:15–14:00 IST window. Normally that is once the interval since today's last run FINISHED has passed (30 s
// slack); if a trade closed after that run, it is the first tick at once. Else 09:15 IST on the next trading day.
// `lastDoneAt` is today's last TICKET/NO_TRADE/ERROR/AI_UNAVAILABLE run (its finished_at, else its start).
// While a limit is reached (`gate.held`) there is no scheduled run: null.
export function nextAnalysisTime(now: Date, lastDoneAt: string | null, intervalMin: number, tradingOn: (date: string) => boolean, gate: AutoRunGate = { held: false, lastTradeClosedAt: null }): Date | null {
  if (gate.held) return null;
  const TICK = 5 * 60_000;
  const ist = istNow(now);
  for (let i = 0; i < 15; i++) {
    const day = istDate(new Date(ist.getTime() + i * 86400_000));
    if (!isWeekdayDate(day) || !tradingOn(day)) continue;
    const start = Date.parse(`${day}T${AUTO_ANALYSIS.start}:00+05:30`), end = Date.parse(`${day}T${AUTO_ANALYSIS.end}:00+05:30`);
    let t = Math.max(now.getTime(), start);
    const closedAfterRun = !!lastDoneAt && !!gate.lastTradeClosedAt && Date.parse(gate.lastTradeClosedAt) > Date.parse(lastDoneAt);
    if (i === 0 && lastDoneAt && !closedAfterRun && Date.parse(lastDoneAt) >= Date.parse(`${day}T00:00:00+05:30`)) t = Math.max(t, Date.parse(lastDoneAt) + (intervalMin * 60 - 30) * 1000);
    t = Math.ceil(t / TICK) * TICK;
    if (t <= end) return new Date(t);
  }
  return null;
}

const isWeekdayDate =(date: string) => { const w = new Date(`${date}T00:00:00Z`).getUTCDay(); return w >= 1 && w <= 5; };
