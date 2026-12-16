import type { Env } from '../env';

export interface OiRow { strike: number; option_type: string; oi: number }

// Compute both metrics from the same expiry and timestamp, never mixed snapshots.
export function chainMetrics(rows: OiRow[]) {
  const valid = rows.filter(r => Number.isFinite(r.strike) && Number.isFinite(r.oi) && r.oi >= 0 && ['CE', 'PE'].includes(r.option_type));
  const total_ce_oi = valid.filter(r => r.option_type === 'CE').reduce((n, r) => n + r.oi, 0);
  const total_pe_oi = valid.filter(r => r.option_type === 'PE').reduce((n, r) => n + r.oi, 0);
  if (!total_ce_oi || !total_pe_oi) return null;
  const strikes = [...new Set(valid.map(r => r.strike))].sort((a, b) => a - b);
  let maxPain = strikes[0], minLoss = Infinity;
  for (const settlement of strikes) {
    const loss = valid.reduce((n, r) => n + r.oi * Math.max(0, r.option_type === 'CE' ? settlement - r.strike : r.strike - settlement), 0);
    if (loss < minLoss) { minLoss = loss; maxPain = settlement; }
  }
  return { total_ce_oi, total_pe_oi, pcr: total_pe_oi / total_ce_oi, max_pain: maxPain };
}

export async function brokerChainMetric(env: Env, tool: string, symbol: unknown, now = new Date()) {
  if (!['get_pcr', 'get_max_pain'].includes(tool) || !['NIFTY', 'BANKNIFTY'].includes(String(symbol))) return null;
  const head = await env.DB.prepare(`SELECT ts, MIN(expiry) AS expiry FROM chain_snapshots_intraday
    WHERE underlying = ? AND ts = (SELECT MAX(ts) FROM chain_snapshots_intraday WHERE underlying = ?)
    AND expiry >= substr(ts, 1, 10) GROUP BY ts`).bind(symbol, symbol).first<{ ts: string; expiry: string }>();
  if (!head) return null;
  const age = now.getTime() - Date.parse(head.ts);
  // A closed-session snapshot remains useful over a weekend, but is clearly historical.
  // During market hours an old chain must never stand in for current OI.
  const { isMarketOpen } = await import('../lib/market');
  const maxAge = await isMarketOpen(env) ? 30 * 60_000 : 96 * 3600_000;
  if (!Number.isFinite(age) || age < -60_000 || age > maxAge) return null;
  const rows = await env.DB.prepare(`SELECT strike, option_type, oi FROM chain_snapshots_intraday
    WHERE underlying = ? AND ts = ? AND expiry = ?`).bind(symbol, head.ts, head.expiry).all<OiRow>();
  const metrics = chainMetrics(rows.results);
  if (!metrics) return null;
  const common = { symbol, source: 'broker_option_chain', as_of: head.ts, expiry: head.expiry, historical: age > 30 * 60_000 };
  return tool === 'get_pcr' ? { ...common, pcr: metrics.pcr, total_ce_oi: metrics.total_ce_oi, total_pe_oi: metrics.total_pe_oi }
    : { ...common, max_pain: metrics.max_pain };
}
