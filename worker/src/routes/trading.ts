import { allTicks, getOptionQuotes } from '../lib/live-tick';
import { tradingSpot } from '../lib/trading-spot';
// Trading dashboard: Paper/Live switch, live (broker) and paper funds/margin, open and closed trades tagged by venue,
// broker orders, AI trade reviews, margin required for the latest ticket.
import { Hono } from 'hono';
import type { AppContext } from '../env';
import { readJson } from '../lib/db';
import type { Ticket } from '../ai/pipeline';
import { closeTrade, sizeTicket } from '../trading/execute';
import { brokerMargin, latestFunds, liveReadiness, syncFunds } from '../trading/live';
import { applyLiveModeDecision, requestLiveMode, setPaperMode } from '../trading/mode';
import { lotCap } from '../trading/rewards';
import { chainQuotes, marginEstimate, netOf, r2, todayStartUtc } from '../trading/trades';
import { dailySeries, historyReturnPct, historyStats, istDayEnd, istDayStart, type HistoryTrade } from '../trading/history';
import { loadLimits } from '../engine/signals';

const trading = new Hono<AppContext>();

trading.get('/quotes', async c => {
  let contracts: { expiry: string; strike: number; option_type: string }[];
  try {
    contracts = JSON.parse(c.req.query('contracts') ?? '[]');
    if (!Array.isArray(contracts) || contracts.length > 48 || contracts.some(leg => !leg || typeof leg.expiry !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(leg.expiry) || !Number.isFinite(leg.strike) || leg.strike <= 0 || !['CE', 'PE'].includes(leg.option_type))) throw new Error('invalid contracts');
  } catch { return c.json({ error: 'Provide up to 48 valid option contracts' }, 400); }
  c.header('Cache-Control', 'no-store');
  const [marks, ticks, liveQuotes] = await Promise.all([
    c.env.DB.prepare(`SELECT t.id, t.stop_loss, t.target, t.peak_net, t.trail_activate, t.legs_json, s.updated_at AS last_mark_at, s.value_json FROM paper_trades t
      JOIN agent_state s ON s.key = 'mark.' || t.id
      WHERE t.status = 'OPEN' AND t.last_mark_at IS NOT NULL
      AND (t.restructured_at IS NULL OR s.updated_at > t.restructured_at)
      ORDER BY s.updated_at DESC LIMIT 100`).all<{ legs_json: string; last_mark_at: string; value_json: string; id: string; stop_loss: number; target: number; peak_net: number | null; trail_activate: number | null }>(),
    allTicks(c.env),
    c.env.LIVE && typeof (c.env.LIVE as any).get === 'function' ? getOptionQuotes(c.env, contracts).catch(() => ({} as Record<string, import('../live/ticks-do').OptionQuoteTick>)) : Promise.resolve({} as Record<string, import('../live/ticks-do').OptionQuoteTick>),
  ]);
  const monitored = new Map<string, { ltp: number; ts: string }>();
  for (const mark of marks.results) {
    try {
      const legs = JSON.parse(mark.legs_json) as typeof contracts;
      const prices = JSON.parse(mark.value_json) as number[];
      if (!Array.isArray(legs) || !Array.isArray(prices) || prices.length !== legs.length || !Number.isFinite(Date.parse(mark.last_mark_at))) continue;
      legs.forEach((leg, index) => {
        const key = `${leg.expiry}:${leg.strike}:${leg.option_type}`;
        if (!monitored.has(key) && Number.isFinite(prices[index]) && prices[index] >= 0) monitored.set(key, { ltp: prices[index], ts: mark.last_mark_at });
      });
    } catch { continue; }
  }
  const quotes = await Promise.all(contracts.map(async leg => {
    const key = `${leg.expiry}:${leg.strike}:${leg.option_type}`;
    const live = liveQuotes[key];
    const valid = (quote: { ltp?: number | null; ts?: string | null } | null | undefined): quote is { ltp: number; ts: string } =>
      Boolean(quote && Number.isFinite(quote.ltp) && quote.ltp! >= 0 && Number.isFinite(Date.parse(quote.ts!)) && Date.parse(quote.ts!) <= Date.now() + 5000);
    const brokerCandidate = (live && valid({ ltp: live.ltp, ts: live.at })) ? { ltp: live.ltp, ts: live.at } : (monitored.get(key) ?? null);
    const brokerRecent = valid(brokerCandidate) && (Date.now() - Date.parse(brokerCandidate.ts) <= 60_000);

    let chain: { ltp: number; ts: string } | null = null;
    if (!brokerRecent) {
      chain = await c.env.DB.prepare("SELECT ltp, ts FROM chain_snapshots_intraday WHERE underlying = 'NIFTY' AND expiry = ? AND strike = ? AND option_type = ? AND ltp IS NOT NULL AND ts >= datetime('now', '-7 day') ORDER BY ts DESC LIMIT 1")
        .bind(leg.expiry, leg.strike, leg.option_type).first<{ ltp: number; ts: string }>();
    }

    const useBroker = brokerRecent || (valid(brokerCandidate) && (!valid(chain) || Date.parse(brokerCandidate.ts) > Date.parse(chain!.ts)));
    const quote = useBroker ? brokerCandidate : valid(chain) ? chain : null;
    return { ...leg, ltp: quote?.ltp ?? null, at: quote?.ts ?? null, source: useBroker ? 'broker monitor' : 'option-chain snapshot' };
  }));
  const risks = marks.results.flatMap(mark => {
    try {
      const legs = JSON.parse(mark.legs_json) as typeof contracts;
      if (!Array.isArray(legs) || !mark.id) return [];
      return [{ id: mark.id, contracts: legs, stop: mark.stop_loss, target: mark.target,
        trailingActive: mark.trail_activate != null && mark.peak_net != null && mark.peak_net >= mark.trail_activate }];
    } catch { return []; }
  });
  const spot = await tradingSpot(c.env, ticks.NIFTY);
  return c.json({ quotes, risks, spot, polledAt: new Date().toISOString() });
});

trading.get('/state', async c => {
  const DB = c.env.DB;
  await applyLiveModeDecision(c.env).catch(() => null);
  const start = todayStartUtc();
  const [s, limits, ready, funds, positions, open, closed, totals, orders, reviews, ticket] = await Promise.all([
    DB.prepare('SELECT trading_mode, live_approval_id, execution_mode, auto_trade_enabled, kill_switch, ai_active, engine_running FROM ai_system_settings WHERE id = 1').first<Record<string, any>>(),
    loadLimits(c.env),
    liveReadiness(c.env),
    latestFunds(c.env),
    DB.prepare("SELECT value_json, updated_at FROM agent_state WHERE key = 'broker.positions'").first<{ value_json: string; updated_at: string }>(),
    DB.prepare("SELECT * FROM paper_trades WHERE status IN ('PENDING', 'OPEN', 'CLOSING') ORDER BY opened_at DESC").all<Record<string, any>>(),
    DB.prepare("SELECT * FROM paper_trades WHERE status IN ('CLOSED', 'FAILED') ORDER BY COALESCE(closed_at, opened_at) DESC LIMIT 60").all<Record<string, any>>(),
    DB.prepare("SELECT venue, COUNT(*) AS trades, COALESCE(SUM(pnl), 0) AS pnl, SUM(result = 'WIN') AS wins, SUM(result = 'LOSS') AS losses, COALESCE(SUM(charges), 0) AS charges FROM paper_trades WHERE status = 'CLOSED' AND closed_at >= ? GROUP BY venue").bind(start).all<Record<string, any>>(),
    DB.prepare('SELECT * FROM broker_orders WHERE at >= ? ORDER BY at DESC LIMIT 60').bind(start).all(),
    DB.prepare('SELECT r.*, p.name AS model FROM trade_reviews r LEFT JOIN ai_providers p ON p.id = r.provider_id ORDER BY r.id DESC LIMIT 15').all(),
    DB.prepare("SELECT id, created_at, final_json, predictor_id, refiner_id, trade_type, source FROM trade_tickets WHERE status = 'OPEN' AND validation_status = 'VALIDATED' ORDER BY created_at DESC LIMIT 1").first<Record<string, any>>(),
  ]);
  const withLegs = (t: Record<string, any>): Record<string, any> => {
    const qty = t.lots * t.lot_size;
    return { ...t, sizing: t.pretrade_json ? JSON.parse(t.pretrade_json).sizing ?? null : null, legs: JSON.parse(t.legs_json), legs_json: undefined, pretrade_json: undefined, qty, unrealised: t.status !== 'CLOSED' && t.last_mark !== null && t.entry_net !== null ? r2((t.last_mark - t.entry_net) * qty) : null };
  };
  const openTrades = open.results.map(withLegs);
  const used = (v: string) => r2(openTrades.filter(t => t.venue === v).reduce((a, t) => a + (t.margin_used ?? 0), 0));
  const tot = (v: string) => totals.results.find(x => x.venue === v) ?? { trades: 0, pnl: 0, wins: 0, losses: 0, charges: 0 };
  const capital = limits.capital_inr;
  return c.json({
    settings: s, ready, squareOff: limits.square_off_time_ist, lotPolicy: await lotCap(c.env, limits, []),
    live: {
      funds, fundsAgeSec: funds ? Math.round((Date.now() - Date.parse(funds.at)) / 1000) : null,
      positions: positions ? JSON.parse(positions.value_json) : [], positionsAt: positions?.updated_at ?? null,
      marginUsedBySystem: used('LIVE'), today: tot('LIVE'),
    },
    paper: { capital, marginUsed: used('PAPER'), available: capital !== null ? r2(capital + Number(tot('PAPER').pnl) - used('PAPER')) : null, today: tot('PAPER') },
    open: openTrades, closed: closed.results.map(withLegs), orders: orders.results, reviews: reviews.results,
    latestTicket: ticket ? { id: ticket.id, createdAt: ticket.created_at, tradeType: ticket.trade_type, source: ticket.source, ticket: JSON.parse(ticket.final_json), lotCap: (await lotCap(c.env, limits, [ticket.predictor_id, ticket.refiner_id])).cap } : null,
  });
});

// Trade history: closed live and paper trades between two IST dates (inclusive; both optional = all time), with the
// win/loss statistics and the daily cumulative P&L for the Trade history page.
trading.get('/history', async c => {
  const from = c.req.query('from') ?? null;
  const to = c.req.query('to') ?? null;
  if ((from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) || (to && !/^\d{4}-\d{2}-\d{2}$/.test(to))) return c.json({ error: 'from and to must be YYYY-MM-DD' }, 400);
  if (from && to && from > to) return c.json({ error: 'from must be on or before to' }, 400);
  const lower = from ? istDayStart(from) : '';
  const upper = to ? istDayEnd(to) : '￿';
  // Entry reason = the linked ticket's rationale and direction; exit note = the AI's exit reason (only for AI_EXIT, since
  // ai_note holds other review notes on trades closed by the rules).
  const rows = await c.env.DB.prepare(`SELECT p.id, p.trade_no, p.venue, p.trade_type, p.action, p.lots, p.opened_at, p.closed_at, p.entry_net, p.exit_net,
      p.pnl, p.charges, p.margin_used, p.result, p.exit_reason, json_extract(p.pretrade_json, '$.sizing') AS sizing_json,
      json_extract(k.final_json, '$.direction') AS direction, json_extract(k.final_json, '$.rationale') AS entry_reason,
      CASE WHEN p.exit_reason = 'AI_EXIT' THEN p.ai_note END AS exit_note
    FROM paper_trades p LEFT JOIN trade_tickets k ON k.id = p.ticket_id
    WHERE p.status = 'CLOSED' AND p.pnl IS NOT NULL AND p.closed_at >= ? AND p.closed_at < ? ORDER BY p.closed_at ASC`)
    .bind(lower, upper).all<HistoryTrade>();
  const section = (venue: 'LIVE' | 'PAPER') => {
    const trades = rows.results.filter(t => t.venue === venue);
    return { stats: historyStats(trades), days: dailySeries(trades), trades: [...trades].reverse().map(t => ({ ...t, pnl_pct: historyReturnPct(t.pnl, t.margin_used) })) };
  };
  c.header('Cache-Control', 'no-store');
  return c.json({ from, to, live: section('LIVE'), paper: section('PAPER') });
});

// Paper is instant. Live needs the typed confirmation here, a ready live venue and the Telegram Proceed.
trading.post('/mode', async c => {
  const b = await readJson<{ mode: 'PAPER' | 'LIVE'; confirm: string }>(c.req);
  if (b.mode === 'PAPER') { await setPaperMode(c.env, 'api.trading.mode.paper'); return c.json({ mode: 'PAPER' }); }
  if (b.mode !== 'LIVE') return c.json({ error: 'mode must be PAPER or LIVE' }, 400);
  if (b.confirm !== 'LIVE') return c.json({ error: 'Type LIVE to confirm real-money trading' }, 400);
  try {
    await requestLiveMode(c.env);
    return c.json({ mode: 'PENDING', message: 'Approve the switch on Telegram (Proceed) within 15 minutes.' });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 409);
  }
});

// Margin for a ticket at the AI's lots (capped): estimate for paper, the broker's own figure for live.
trading.post('/margin', async c => {
  const { ticketId, tradeType: asked } = await readJson<{ ticketId: string; tradeType?: string }>(c.req);
  const t = await c.env.DB.prepare('SELECT final_json, predictor_id, refiner_id, trade_type FROM trade_tickets WHERE id = ?').bind(ticketId ?? '').first<Record<string, any>>();
  if (!t) return c.json({ error: 'ticket not found' }, 404);
  const ticket = JSON.parse(t.final_json) as Ticket;
  if (ticket.action === 'NO_TRADE') return c.json({ error: 'no-trade ticket' }, 400);
  const tradeType = (asked ?? t.trade_type) === 'POSITIONAL' ? 'POSITIONAL' as const : 'INTRADAY' as const;
  const limits = await loadLimits(c.env);
  const cap = await lotCap(c.env, limits, [t.predictor_id, t.refiner_id]);
  const cfg = await c.env.DB.prepare("SELECT lot_size FROM market_config WHERE underlying = 'NIFTY'").first<{ lot_size: number }>();
  const legs = ticket.legs.map(l => ({ ...l, expiry: ticket.expiry }));
  // Same sizing as execution (paper venue view; the live broker figure is shown below).
  const sizing = await sizeTicket(c.env, ticket, legs, 'PAPER', cfg?.lot_size ?? 65, cap, limits);
  if (!sizing.ok) return c.json({ error: `Lot sizing refused: ${sizing.refusal}`, sizing }, 400);
  const lots = sizing.lots;
  const qty = lots * (cfg?.lot_size ?? 65);
  const q = await chainQuotes(c.env, legs);
  const paper = q ? marginEstimate(legs, netOf(legs, q.ltps), qty) : marginEstimate(legs, ticket.entry, qty);
  let live: { required: number | null; available: number | null; ok: boolean | null; error?: string } = { required: null, available: null, ok: null };
  const ready = await liveReadiness(c.env);
  if (ready.ok) {
    try {
      const required = await brokerMargin(c.env, legs.map(l => ({ ...l, qty, price: null })), tradeType);
      const f = await latestFunds(c.env);
      const available = f?.available_margin ?? f?.net ?? null;
      live = { required: r2(required), available, ok: available !== null ? required * 1.05 <= available : null };
    } catch (e) { live.error = (e as Error).message; }
  } else live.error = ready.problems.join('; ');
  return c.json({ lots, qty, paper, live, tradeType });
});

trading.post('/funds/sync', async c => {
  const ready = await liveReadiness(c.env);
  if (!ready.ok) return c.json({ error: ready.problems.join('; ') }, 409);
  try { return c.json({ funds: await syncFunds(c.env, ready.brokerId!) }); } catch (e) { return c.json({ error: (e as Error).message }, 502); }
});

trading.post('/trades/:id/close', async c => {
  try { return c.json(await closeTrade(c.env, c.req.param('id'), 'MANUAL')); } catch (e) { return c.json({ error: (e as Error).message }, 409); }
});

export default trading;
