import type { Env } from '../env';
import type { LiveTick } from './live-tick';

export interface TradingSpot { ltp: number; at: string; source: string }

// The live Durable Object is memory-only and may be empty after eviction or deployment.
// Preserve the actual market timestamp when falling back to recorded spot candles.
export async function tradingSpot(env: Env, tick?: LiveTick, now = Date.now()): Promise<TradingSpot | null> {
  const valid = (value: TradingSpot | null): value is TradingSpot => Boolean(value && Number.isFinite(value.ltp) && value.ltp > 0 && Number.isFinite(Date.parse(value.at)) && Date.parse(value.at) <= now + 5000);
  const live = tick ? { ltp: tick.ltp, at: tick.receivedAt, source: 'Broker spot tick' } : null;
  if (valid(live) && now - Date.parse(live.at) <= 20_000) return live;
  const candle = await env.DB.prepare("SELECT close, ts FROM hist_candles_1m WHERE symbol = 'NIFTY' AND close > 0 ORDER BY ts DESC LIMIT 1").first<{ close: number; ts: string }>();
  const recorded = candle ? { ltp: candle.close, at: candle.ts, source: 'Latest 1-minute spot candle' } : null;
  const candidates = [live, recorded].filter(valid).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  if (candidates.length) return candidates[0];
  const daily = await env.DB.prepare("SELECT close, date FROM hist_candles_daily WHERE symbol = 'NIFTY' AND close > 0 ORDER BY date DESC LIMIT 1").first<{ close: number; date: string }>();
  const close = daily ? { ltp: daily.close, at: `${daily.date}T15:30:00+05:30`, source: 'Recorded daily spot close' } : null;
  return valid(close) ? close : null;
}
