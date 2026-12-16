// Unique trade name, read as WEEKLY_BULL_CALL_SPREAD_09NOV26-0010: expiry period (WEEKLY or MONTHLY), the strategy, the
// expiry date (day, month, year) and a running number that restarts for each expiry date. The name is printed on every
// executed trade (paper or live) so a trade can be found from its name. Trades opened before this format keep their old
// NIFTY-09NOV26-0010 numbers.
import type { Env } from '../env';

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

// The expiry date as it appears in the name: 09NOV26.
export const expiryLabel = (expiry: string) => {
  const [y, m, d] = expiry.split('-');
  return `${d}${MONTHS[Number(m) - 1]}${y.slice(2)}`;
};

// MONTHLY for the last expiry of its month (the next weekly expiry falls in the next month), WEEKLY otherwise.
export const expiryPeriod = (expiry: string) => {
  const next = new Date(`${expiry}T00:00:00Z`);
  next.setUTCDate(next.getUTCDate() + 7);
  return next.getUTCMonth() === Number(expiry.split('-')[1]) - 1 ? 'WEEKLY' : 'MONTHLY';
};

export const tradeName = (expiry: string, action: string, seq: number) =>
  `${expiryPeriod(expiry)}_${action.toUpperCase()}_${expiryLabel(expiry)}-${String(seq).padStart(4, '0')}`;

// The next free number for an expiry date: one above the highest running number already issued for that date (the unique
// index guards races). Only names in this format are counted, so the old NIFTY numbers do not affect the sequence.
export async function nextTradeNo(env: Env, expiry: string, action: string): Promise<string> {
  const marker = `_${expiryLabel(expiry)}-`;
  const row = await env.DB.prepare('SELECT MAX(CAST(substr(trade_no, -4) AS INTEGER)) AS last FROM paper_trades WHERE instr(trade_no, ?) > 0').bind(marker).first<{ last: number | null }>();
  const seq = row?.last ? Number(row.last) + 1 : 1;
  return tradeName(expiry, action, seq);
}
