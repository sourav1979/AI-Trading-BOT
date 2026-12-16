// VPS exit monitor ↔ Worker (HMAC-signed with the VPS secret only). The VPS reads open trades and their rules,
// reports marks and trailing stops, claims an exit once, and books it; it also pushes broker funds/positions/orders.
import { Hono } from 'hono';
import type { AppContext } from '../env';
import { nowIso } from '../lib/db';
import { requireVpsSignature } from '../lib/hmac';
import { logSystemError } from '../lib/db';
import { sendTelegram } from '../lib/telegram';
import { loadLimits } from '../engine/signals';
import { marketStatus } from '../lib/market';
import { bookLiveExit, storeFunds } from '../trading/live';
import { claimExit, finalizeClose, type TradeRow } from '../trading/trades';
import { FENCE_MS } from '../trading/adjust';

import { putOptionQuotes, type OptionQuoteTick } from '../lib/live-tick';

const fence = () => new Date(Date.now() - FENCE_MS).toISOString();

interface MonitorConfigCache {
  s: { kill_switch: number } | null;
  limits: any;
  cfg: { freeze_qty: number | null } | null;
  broker: { broker: string } | null;
  market: any;
  cachedAt: number;
}
let monitorConfigCache: MonitorConfigCache | null = null;
let lastExitMonitorHeartbeatMs = 0;

const gt = new Hono<AppContext>();
gt.use('*', requireVpsSignature);

gt.post('/monitor', async c => {
  const DB = c.env.DB;
  const now = Date.now();
  if (now - lastExitMonitorHeartbeatMs > 60_000) {
    lastExitMonitorHeartbeatMs = now;
    await DB.prepare(`INSERT INTO daemon_heartbeats (daemon, host, last_seen_at, status) VALUES ('atb-exit-monitor', ?1, ?2, 'OK')
      ON CONFLICT(daemon) DO UPDATE SET host = excluded.host, last_seen_at = excluded.last_seen_at, status = 'OK' WHERE daemon_heartbeats.last_seen_at < ?3`)
      .bind(c.req.header('X-ATB-Host') ?? 'vps', nowIso(), new Date(now - 60_000).toISOString()).run().catch(() => {});
  }

  const rowsPromise = DB.prepare("SELECT id, venue, opened_at, trade_type, expiry, legs_json, lots, lot_size, entry_net, stop_loss, target, trail_activate, trail_by, peak_net FROM paper_trades WHERE status = 'OPEN'").all<Record<string, any>>();

  let config = monitorConfigCache;
  if (!config || now - config.cachedAt > 60_000) {
    const [s, limits, cfg, broker, market] = await Promise.all([
      DB.prepare('SELECT kill_switch FROM ai_system_settings WHERE id = 1').first<{ kill_switch: number }>(),
      loadLimits(c.env),
      DB.prepare("SELECT freeze_qty FROM market_config WHERE underlying = 'NIFTY'").first<{ freeze_qty: number | null }>(),
      DB.prepare("SELECT b.broker FROM broker_connections b JOIN ai_system_settings s ON s.active_broker_id = b.id WHERE s.id = 1 AND b.enabled = 1").first<{ broker: string }>(),
      marketStatus(c.env),
    ]);
    config = { s, limits, cfg, broker, market, cachedAt: now };
    monitorConfigCache = config;
  }

  const rows = await rowsPromise;
  const { s, limits, cfg, broker, market } = config;
  return c.json({
    trades: rows.results.map(r => ({ ...r, legs: JSON.parse(r.legs_json), legs_json: undefined })),
    squareOff: limits.square_off_time_ist, marketFallbackSec: limits.square_off_market_fallback_sec,
    killSwitch: !!s?.kill_switch, freezeQty: cfg?.freeze_qty ?? null, liveBroker: broker?.broker === 'angelone',
    market: { tradingDay: market.state !== 'WEEKEND' && market.state !== 'HOLIDAY', openMin: market.session.openMin, closeMin: market.session.closeMin },
  });
});

// Marks every ~30 s per trade. The stop only ever moves up (tighter) and the peak only ever rises.
gt.post('/marks', async c => {
  const { marks } = await c.req.json<{ marks: { id: string; net: number; peak: number; stop: number; ltps: number[]; legs?: { expiry: string; strike: number; option_type: string; ltp: number }[] }[] }>();
  const at = nowIso();
  // A trade the AI just restructured: these marks were priced on its old legs, so they are dropped.
  const fenced = new Set((await c.env.DB.prepare('SELECT id FROM paper_trades WHERE restructured_at >= ?').bind(fence()).all<{ id: string }>()).results.map(r => r.id));
  const validMarks = (marks ?? []).slice(0, 20).filter(m => !fenced.has(m.id));

  const optionTicks: OptionQuoteTick[] = [];
  const chainInserts: any[] = [];
  const needLegs = validMarks.filter(m => !m.legs?.length);
  const tradeLegsMap = new Map<string, any[]>();
  if (needLegs.length) {
    const rows = (await c.env.DB.prepare(`SELECT id, legs_json FROM paper_trades WHERE id IN (${needLegs.map(() => '?').join(',')})`)
      .bind(...needLegs.map(m => m.id)).all<{ id: string; legs_json: string }>().catch(() => ({ results: [] }))).results;
    for (const r of rows) {
      try { tradeLegsMap.set(r.id, JSON.parse(r.legs_json)); } catch {}
    }
  }

  for (const m of validMarks) {
    const legs = m.legs ?? tradeLegsMap.get(m.id);
    if (legs && Array.isArray(legs)) {
      for (let i = 0; i < legs.length; i++) {
        const l = legs[i];
        const ltp = m.ltps?.[i] ?? l.ltp;
        if (l && l.expiry && l.strike && l.option_type && typeof ltp === 'number' && ltp >= 0) {
          optionTicks.push({ expiry: l.expiry, strike: l.strike, option_type: l.option_type, ltp, at });
          chainInserts.push(
            c.env.DB.prepare(`INSERT INTO chain_snapshots_intraday (underlying, ts, expiry, strike, option_type, ltp)
              VALUES ('NIFTY', ?1, ?2, ?3, ?4, ?5)
              ON CONFLICT(underlying, ts, expiry, strike, option_type) DO UPDATE SET ltp = excluded.ltp`)
              .bind(at, l.expiry, l.strike, l.option_type, ltp)
          );
        }
      }
    }
  }

  if (optionTicks.length && c.env.LIVE) {
    await putOptionQuotes(c.env, optionTicks).catch(() => 0);
  }

  const stmts = validMarks.flatMap(m => [
    c.env.DB.prepare("UPDATE paper_trades SET last_mark = ?, last_mark_at = ?, peak_net = MAX(COALESCE(peak_net, ?), ?), stop_loss = MAX(stop_loss, ?) WHERE id = ? AND status = 'OPEN'").bind(m.net, at, m.peak, m.peak, m.stop, m.id),
    c.env.DB.prepare('INSERT INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value_json = ?2, updated_at = ?3').bind(`mark.${m.id}`, JSON.stringify(m.ltps), at),
  ]);
  if (chainInserts.length) stmts.push(...chainInserts);
  if (stmts.length) await c.env.DB.batch(stmts);
  return c.json({ ok: true });
});

gt.post('/trades/:id/claim-exit', async c => c.json({ ok: await claimExit(c.env, c.req.param('id'), fence()) }));

gt.post('/trades/:id/exited', async c => {
  const id = c.req.param('id');
  const b = await c.req.json<{ reason: string; paperLtps?: number[]; result?: any; blocked?: string }>();
  const tr = await c.env.DB.prepare("SELECT * FROM paper_trades WHERE id = ? AND status = 'CLOSING'").bind(id).first<TradeRow>();
  if (!tr) return c.json({ error: 'trade is not closing' }, 409);
  try {
    if (b.blocked) {
      await c.env.DB.prepare("UPDATE paper_trades SET status = 'OPEN', error = ? WHERE id = ?").bind(b.blocked, id).run();
      await sendTelegram(c.env, `🚨 LIVE ${b.reason.replace(/_/g, ' ')} for ${tr.action} ${id} NOT executed: ${b.blocked}. The position is still open.`).catch(() => {});
      return c.json({ ok: false });
    }
    if (tr.venue === 'PAPER') return c.json({ ok: !!(await finalizeClose(c.env, tr, b.paperLtps ?? [], b.reason)) });
    return c.json({ ok: !!(await bookLiveExit(c.env, tr, b.reason, b.result)) });
  } catch (e) {
    await logSystemError(c.env, 'gateway.exited', 'ERROR', e, { trade: id });
    throw e;
  }
});

gt.post('/funds', async c => {
  const b = await c.env.DB.prepare('SELECT active_broker_id AS id FROM ai_system_settings WHERE id = 1').first<{ id: string | null }>();
  if (!b?.id) return c.json({ error: 'no active broker' }, 409);
  await storeFunds(c.env, b.id, await c.req.json());
  return c.json({ ok: true });
});

export default gt;
