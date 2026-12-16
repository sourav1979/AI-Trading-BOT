// Latest live ticks from atb-live (Angel One quotes every ~3 s), kept in the LiveTicks Durable Object — never in D1.
import type { Env } from '../env';
import { HEAVYWEIGHTS } from '../engine/intel';

export interface LiveTick {
  symbol: string;                     // NIFTY, BANKNIFTY, INDIAVIX, NIFTY_FUT1
  ltp: number;
  receivedAt: string;                 // UTC ISO, when the VPS read the quote
  minute: { ts: string; open: number; high: number; low: number; close: number } | null;  // forming 1-minute candle (IST ts, candle format)
  day: { open: number | null; high: number | null; low: number | null; prevClose: number | null } | null;
  volume: number | null;              // cumulative day volume
}

const SYMBOLS = ['NIFTY', 'BANKNIFTY', 'INDIAVIX', 'NIFTY_FUT1', ...HEAVYWEIGHTS.map(h => h.symbol)];
const MAX_TICKS_PER_PUSH = 20;   // 4 index/futures symbols + the heavyweights, with room for BANKNIFTY futures
export const TICK_MAX_AGE_SEC = 20;
const stub = (env: Env) => env.LIVE.get(env.LIVE.idFromName('live'));
const pos = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

// Validates what the VPS sent; malformed ticks are dropped.
export function cleanTicks(raw: unknown): LiveTick[] {
  if (!Array.isArray(raw)) return [];
  const out: LiveTick[] = [];
  for (const r of raw.slice(0, MAX_TICKS_PER_PUSH) as Record<string, any>[]) {
    if (!r || !SYMBOLS.includes(r.symbol) || !pos(r.ltp) || typeof r.receivedAt !== 'string' || !Number.isFinite(Date.parse(r.receivedAt))) continue;
    const m = r.minute;
    const minute = m && typeof m.ts === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\+05:30$/.test(m.ts) && [m.open, m.high, m.low, m.close].every(pos)
      ? { ts: m.ts, open: m.open, high: m.high, low: m.low, close: m.close } : null;
    const d = r.day ?? {};
    out.push({ symbol: r.symbol, ltp: r.ltp, receivedAt: new Date(r.receivedAt).toISOString(), minute, day: { open: pos(d.open), high: pos(d.high), low: pos(d.low), prevClose: pos(d.prevClose) }, volume: pos(r.volume) });
  }
  return out;
}

export const putTicks = (env: Env, ticks: LiveTick[]) => stub(env).put(ticks);

export async function allTicks(env: Env): Promise<Record<string, LiveTick>> {
  try { return await stub(env).all(); } catch { return {}; }
}

export const tickAgeSec = (t: LiveTick) => (Date.now() - Date.parse(t.receivedAt)) / 1000;

// The symbol's tick when it is recent enough to count as live (null otherwise — never pass an old tick as live).
export async function freshTick(env: Env, symbol = 'NIFTY', maxAgeSec = TICK_MAX_AGE_SEC): Promise<LiveTick | null> {
  const t = (await allTicks(env))[symbol];
  return t && tickAgeSec(t) <= maxAgeSec ? t : null;
}

export type { OptionQuoteTick } from '../live/ticks-do';

export async function putOptionQuotes(env: Env, quotes: import('../live/ticks-do').OptionQuoteTick[]): Promise<number> {
  try { return await stub(env).putOptionQuotes(quotes); } catch { return 0; }
}

export async function getOptionQuotes(env: Env, contracts: { expiry: string; strike: number; option_type: string }[]): Promise<Record<string, import('../live/ticks-do').OptionQuoteTick>> {
  try { return await stub(env).getOptionQuotes(contracts); } catch { return {}; }
}

