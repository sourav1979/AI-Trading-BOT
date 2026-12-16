// Trade history statistics for the Trade history page: closed live or paper trades, grouped by IST trading day, with the
// win, loss and profit figures. pnl on a trade is already net of charges, so gross P&L is pnl plus charges.
// Pure functions, so the numbers can be tested without the database.
import { r2 } from './trades';

export interface HistoryTrade {
  id: string; trade_no: string | null; venue: string; trade_type: string; opened_at: string; closed_at: string;
  pnl: number; charges: number | null; result: string | null; exit_reason: string | null;
  // Detail for the trade list: optional so the pure statistics take a minimal row.
  action?: string | null; lots?: number | null; entry_net?: number | null; exit_net?: number | null;
  direction?: string | null; entry_reason?: string | null; exit_note?: string | null;
  margin_used?: number | null;
}

export interface DayPoint { day: string; trades: number; wins: number; losses: number; pnl: number; cumulative: number }

export interface HistoryStats {
  trades: number; wins: number; losses: number; scratches: number; winRate: number | null;
  grossPnl: number; charges: number; netPnl: number; netPnlPct: number | null;
  avgProfit: number | null; avgLoss: number | null; maxProfit: number | null; maxLoss: number | null;
  profitFactor: number | null; expectancy: number | null; maxDrawdown: number;
  longestWinStreak: number; longestLossStreak: number;
  bestDay: { day: string; pnl: number } | null; worstDay: { day: string; pnl: number } | null;
  tradingDays: number; avgTradesPerDay: number | null; avgHoldMinutes: number | null;
}

const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;
const DAY_MS = 86_400_000;

// The IST calendar day (YYYY-MM-DD) of an ISO timestamp.
export const istDay = (iso: string) => new Date(Date.parse(iso) + IST_OFFSET_MS).toISOString().slice(0, 10);
// The instant an IST calendar day starts, as an ISO string comparable with the stored closed_at values.
export const istDayStart = (day: string) => new Date(Date.parse(`${day}T00:00:00+05:30`)).toISOString();
export const istDayEnd = (day: string) => new Date(Date.parse(`${day}T00:00:00+05:30`) + DAY_MS).toISOString();

const avg = (xs: number[]) => (xs.length ? r2(xs.reduce((a, b) => a + b, 0) / xs.length) : null);

// Net return on recorded margin, consistent with the Trading page.
export function historyReturnPct(pnl: number, margin: number | null | undefined): number | null {
  if (!Number.isFinite(pnl) || margin == null || !Number.isFinite(margin) || margin <= 0) return null;
  const percent = (pnl / margin) * 100;
  return Number.isFinite(percent) ? r2(percent) : null;
}

// One row per IST trading day, oldest first, with the running total of P&L.
export function dailySeries(trades: HistoryTrade[]): DayPoint[] {
  const byDay = new Map<string, DayPoint>();
  for (const t of [...trades].sort((a, b) => a.closed_at.localeCompare(b.closed_at))) {
    const day = istDay(t.closed_at);
    const d = byDay.get(day) ?? { day, trades: 0, wins: 0, losses: 0, pnl: 0, cumulative: 0 };
    d.trades++;
    if (t.result === 'WIN') d.wins++;
    if (t.result === 'LOSS') d.losses++;
    d.pnl = r2(d.pnl + t.pnl);
    byDay.set(day, d);
  }
  let running = 0;
  return [...byDay.values()].map(d => {
    running = r2(running + d.pnl);
    return { ...d, cumulative: running };
  });
}

export function historyStats(trades: HistoryTrade[]): HistoryStats {
  const ordered = [...trades].sort((a, b) => a.closed_at.localeCompare(b.closed_at));
  const pnls = ordered.map(t => t.pnl);
  const wins = ordered.filter(t => t.result === 'WIN');
  const losses = ordered.filter(t => t.result === 'LOSS');
  const profits = wins.map(t => t.pnl);
  const lossAmounts = losses.map(t => t.pnl);
  const grossProfit = profits.reduce((a, b) => a + b, 0);
  const grossLoss = Math.abs(lossAmounts.reduce((a, b) => a + b, 0));
  const netPnl = r2(pnls.reduce((a, b) => a + b, 0));
  const charges = r2(ordered.reduce((a, t) => a + (t.charges ?? 0), 0));

  let running = 0, peak = 0, maxDrawdown = 0;
  for (const p of pnls) {
    running = r2(running + p);
    peak = Math.max(peak, running);
    maxDrawdown = Math.max(maxDrawdown, r2(peak - running));
  }

  let winStreak = 0, lossStreak = 0, longestWin = 0, longestLoss = 0;
  for (const t of ordered) {
    if (t.result === 'WIN') { winStreak++; lossStreak = 0; } else if (t.result === 'LOSS') { lossStreak++; winStreak = 0; } else { winStreak = 0; lossStreak = 0; }
    longestWin = Math.max(longestWin, winStreak);
    longestLoss = Math.max(longestLoss, lossStreak);
  }

  const days = dailySeries(ordered);
  const byPnl = [...days].sort((a, b) => b.pnl - a.pnl);
  const holds = ordered.map(t => (Date.parse(t.closed_at) - Date.parse(t.opened_at)) / 60_000).filter(m => Number.isFinite(m) && m >= 0);

  return {
    trades: ordered.length,
    wins: wins.length,
    losses: losses.length,
    scratches: ordered.length - wins.length - losses.length,
    winRate: wins.length + losses.length ? r2((wins.length / (wins.length + losses.length)) * 100) : null,
    grossPnl: r2(netPnl + charges),
    charges,
    netPnl,
    // Weight by margin across all trades; never mix total P&L with an incomplete margin total.
    netPnlPct: ordered.length && ordered.every(t => historyReturnPct(t.pnl, t.margin_used) !== null)
      ? historyReturnPct(netPnl, ordered.reduce((sum, t) => sum + t.margin_used!, 0)) : null,
    avgProfit: avg(profits),
    avgLoss: avg(lossAmounts),
    maxProfit: profits.length ? Math.max(...profits) : null,
    maxLoss: lossAmounts.length ? Math.min(...lossAmounts) : null,
    profitFactor: grossLoss ? r2(grossProfit / grossLoss) : null,
    expectancy: ordered.length ? r2(netPnl / ordered.length) : null,
    maxDrawdown: r2(maxDrawdown),
    longestWinStreak: longestWin,
    longestLossStreak: longestLoss,
    bestDay: byPnl.length ? { day: byPnl[0].day, pnl: byPnl[0].pnl } : null,
    worstDay: byPnl.length ? { day: byPnl[byPnl.length - 1].day, pnl: byPnl[byPnl.length - 1].pnl } : null,
    tradingDays: days.length,
    avgTradesPerDay: days.length ? r2(ordered.length / days.length) : null,
    avgHoldMinutes: avg(holds),
  };
}
