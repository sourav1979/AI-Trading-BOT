// Live venue: real orders on the active broker through the VPS gateway (static IP). Before every entry the broker's
// funds are synced and its margin calculator must confirm the trade fits the available margin; funds are synced
// again after every entry and exit. A partly filled entry is unwound at once.
import type { Env } from '../env';
import { randomId } from '../lib/crypto';
import { logSystemError, nowIso, write } from '../lib/db';
import { sendTelegram } from '../lib/telegram';
import { runGatewayJob } from '../routes/gateway';
import { loadLimits } from '../engine/signals';
import { istDate } from '../lib/market';
import { nextTradeNo } from './trade-number';
import { anchor, type OpenRequest } from './paper';
import { earliestExpiry, finalizeClose, productType, r2, type TradeLeg, type TradeRow, type TradeType } from './trades';

export interface Funds { net: number | null; available_cash: number | null; available_margin: number | null; collateral: number | null; utilised_margin: number | null; m2m_unrealised: number | null; m2m_realised: number | null }
interface PlaceResult { complete: boolean; error: string | null; legs: { side: string; option_type: string; strike: number; expiry: string; token: string; symbol: string; filledQty: number; avgPrice: number | null }[]; records: Record<string, any>[] }

// The live venue needs an enabled Angel One broker that passed its Test, set active, and an online VPS gateway.
export async function liveReadiness(env: Env) {
  const b = await env.DB.prepare(`SELECT b.id, b.broker, b.name, b.enabled, b.last_test_status FROM broker_connections b JOIN ai_system_settings s ON s.active_broker_id = b.id WHERE s.id = 1`)
    .first<{ id: string; broker: string; name: string; enabled: number; last_test_status: string | null }>();
  const hb = await env.DB.prepare("SELECT last_seen_at FROM daemon_heartbeats WHERE daemon = 'broker-gateway'").first<{ last_seen_at: string }>();
  const problems: string[] = [];
  if (!b) problems.push('No active broker (Settings → Brokers → Set as active)');
  else {
    if (b.broker !== 'angelone') problems.push(`Live orders are implemented for Angel One; the active broker is ${b.broker}`);
    if (!b.enabled) problems.push(`${b.name} is disabled`);
    if (b.last_test_status !== 'PASS') problems.push(`${b.name} has not passed its Test`);
  }
  if (!hb || Date.now() - Date.parse(hb.last_seen_at) > 60_000) problems.push('VPS broker gateway is offline');
  return { ok: !problems.length, problems, brokerId: b?.id ?? null };
}

export async function storeFunds(env: Env, brokerId: string, f: { rms: Funds & { raw?: unknown }; positions: unknown[]; orders: unknown[] }) {
  const at = nowIso();
  const open = (f.positions as { netqty: number }[]).filter(p => p.netqty).length;
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO broker_funds (at, broker_id, net, available_cash, available_margin, collateral, utilised_margin, m2m_unrealised, m2m_realised, open_positions, raw_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(at, brokerId, f.rms.net, f.rms.available_cash, f.rms.available_margin, f.rms.collateral, f.rms.utilised_margin, f.rms.m2m_unrealised, f.rms.m2m_realised, open, JSON.stringify(f.rms.raw ?? null).slice(0, 4000)),
    env.DB.prepare('INSERT INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value_json = ?2, updated_at = ?3').bind('broker.positions', JSON.stringify(f.positions), at),
    env.DB.prepare('INSERT INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value_json = ?2, updated_at = ?3').bind('broker.orders', JSON.stringify(f.orders), at),
    env.DB.prepare('DELETE FROM broker_funds WHERE at < ?').bind(new Date(Date.now() - 3 * 86400_000).toISOString()),
  ]);
}

export async function latestFunds(env: Env) {
  return env.DB.prepare('SELECT * FROM broker_funds ORDER BY at DESC LIMIT 1').first<Funds & { at: string; broker_id: string; open_positions: number }>();
}

export async function syncFunds(env: Env, brokerId: string) {
  const r = await runGatewayJob(env, 'broker.funds', {}, 30_000);
  if (!r.ok) throw new Error(`Broker funds sync failed: ${r.error ?? 'unknown error'}`);
  await storeFunds(env, brokerId, r.data as any);
  return (await latestFunds(env))!;
}

// Broker margin for exactly these legs. Positional (CARRYFORWARD/NRML) needs more margin than intraday (MIS).
export async function brokerMargin(env: Env, legs: { side: string; option_type: string; strike: number; expiry: string; qty: number; price?: number | null }[], tradeType: TradeType = 'INTRADAY') {
  const r = await runGatewayJob(env, 'broker.margin', { legs, productType: productType(tradeType) }, 30_000);
  const m = (r.data as { totalMarginRequired?: number } | undefined)?.totalMarginRequired;
  if (!r.ok || !Number.isFinite(m)) throw new Error(`Broker margin check failed: ${r.error ?? 'no margin figure returned'}`);
  return m as number;
}

async function recordOrders(env: Env, tradeId: string, purpose: 'ENTRY' | 'EXIT' | 'UNWIND', records: Record<string, any>[]) {
  if (!records?.length) return;
  await env.DB.batch(records.map(o => env.DB.prepare(`INSERT INTO broker_orders (id, trade_id, purpose, seq, side, symbol, token, qty, order_type, price, broker_order_id, status, filled_qty, avg_price, message)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(randomId('ord'), tradeId, purpose, o.seq ?? 0, o.side, o.symbol, o.token ?? null, o.qty, o.order_type, o.price ?? null,
    o.broker_order_id ?? null, o.status, o.filled_qty ?? 0, o.avg_price ?? null, String(o.message ?? '').slice(0, 300))));
}

const place = async (env: Env, payload: Record<string, unknown>) => {
  const limits = await loadLimits(env);
  const cfg = await env.DB.prepare("SELECT freeze_qty FROM market_config WHERE underlying = 'NIFTY'").first<{ freeze_qty: number | null }>();
  // Each leg can take ~10 s limit + fallback; the gateway runs the whole job and reports every order.
  const r = await runGatewayJob(env, 'broker.place', { ...payload, freezeQty: cfg?.freeze_qty ?? null, fallbackSec: limits.square_off_market_fallback_sec }, 150_000);
  return { r, data: r.data as PlaceResult | undefined };
};

export async function openLiveTrade(env: Env, t: OpenRequest) {
  const ready = await liveReadiness(env);
  if (!ready.ok) throw new Error(`Live trading not ready: ${ready.problems.join('; ')}`);
  const legs = t.ticket.legs.map(l => ({ ...l, expiry: t.ticket.expiry }));
  const qty = t.lots * t.lotSize;

  // Pre-trade: fresh funds and the broker's own margin figure for exactly these legs.
  const funds = await syncFunds(env, ready.brokerId!);
  const required = await brokerMargin(env, legs.map(l => ({ ...l, qty, price: null })), t.tradeType);
  const available = funds.available_margin ?? funds.net ?? 0;
  const pretrade = { ...(t.pretrade as object), funds: { at: funds.at, available_margin: available, available_cash: funds.available_cash, collateral: funds.collateral }, marginRequired: required };
  if (!(required > 0)) throw new Error('Broker returned no margin requirement for the legs');
  if (required * 1.05 > available) throw new Error(`Insufficient margin: ₹${r2(required)} required (+5% buffer), ₹${r2(available)} available`);

  const id = randomId('lt');
  const expiry = earliestExpiry(legs) ?? istDate();
  const tradeNo = await nextTradeNo(env, expiry, t.ticket.action);
  await write(env, { table: 'paper_trades', op: 'INSERT', source: `trade.open.live.${t.mode.toLowerCase()}` }, [
    env.DB.prepare(`INSERT INTO paper_trades (id, ticket_id, venue, opened_at, mode, action, legs_json, lots, lot_size, entry_net, stop_loss, initial_stop, target, status, margin_used, pretrade_json, broker_id, trade_type, expiry, trade_no, run_id)
      VALUES (?, ?, 'LIVE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, (SELECT run_id FROM trade_tickets WHERE id = ?))`)
      .bind(id, t.ticketId, nowIso(), t.mode, t.ticket.action, JSON.stringify(legs.map(l => ({ ...l, entry: 0 }))), t.lots, t.lotSize, t.ticket.entry, t.ticket.stop_loss, t.ticket.stop_loss, t.ticket.target, r2(required), JSON.stringify(pretrade), ready.brokerId, t.tradeType, expiry, tradeNo, t.ticketId),
    env.DB.prepare("UPDATE trade_tickets SET status = 'TRADED' WHERE id = ?").bind(t.ticketId),
  ]);

  const product = productType(t.tradeType);
  const { r, data } = await place(env, { legs, lots: t.lots, lotSize: t.lotSize, purpose: 'ENTRY', tradeId: id, productType: product });
  await recordOrders(env, id, 'ENTRY', data?.records ?? []);
  if (!data) {
    // No answer from the gateway: orders may or may not exist at the broker. Leave PENDING for reconciliation.
    await env.DB.prepare('UPDATE paper_trades SET error = ? WHERE id = ?').bind(`gateway: ${r.error}`, id).run();
    await sendTelegram(env, `🚨 LIVE entry status unknown for ${t.ticket.action} (${id}): ${r.error}\nCheck the broker terminal — the Execution Guardian will reconcile.`).catch(() => {});
    throw new Error(`Live entry status unknown: ${r.error}`);
  }
  if (!data.complete) {
    const filled = data.legs.filter(l => l.filledQty > 0);
    for (const l of filled) {
      const u = await place(env, { legs: [l], lots: l.filledQty / t.lotSize, lotSize: t.lotSize, purpose: 'UNWIND', tradeId: id, productType: product });
      await recordOrders(env, id, 'UNWIND', u.data?.records ?? []);
    }
    await env.DB.prepare("UPDATE paper_trades SET status = 'FAILED', error = ?, closed_at = ? WHERE id = ?").bind(`entry incomplete: ${data.error}${filled.length ? ' — filled legs unwound' : ''}`, nowIso(), id).run();
    await env.DB.prepare("UPDATE trade_tickets SET status = 'OPEN' WHERE id = ?").bind(t.ticketId).run();
    await sendTelegram(env, `🚨 LIVE entry failed for ${t.ticket.action}: ${data.error}${filled.length ? `\n${filled.length} filled leg(s) were unwound — verify on the broker terminal.` : ''}`).catch(() => {});
    await syncFunds(env, ready.brokerId!).catch(() => {});
    throw new Error(`Live entry failed: ${data.error}`);
  }

  const fills = data.legs.map(l => l.avgPrice ?? 0);
  const entry = r2(legs.reduce((a, l, i) => a + (l.side === 'BUY' ? fills[i] : -fills[i]), 0));
  let a: ReturnType<typeof anchor>;
  try { a = anchor(t.ticket, entry); } catch { a = { stop: r2(entry - Math.abs(t.ticket.entry - t.ticket.stop_loss)), target: r2(entry + Math.abs(t.ticket.target - t.ticket.entry)), trail: null }; }
  const tradeLegs: TradeLeg[] = data.legs.map((l, i) => ({ side: legs[i].side, option_type: legs[i].option_type, strike: legs[i].strike, expiry: legs[i].expiry, entry: fills[i], token: l.token, symbol: l.symbol }));
  await env.DB.prepare(`UPDATE paper_trades SET status = 'OPEN', entry_net = ?, stop_loss = ?, initial_stop = ?, target = ?, trail_activate = ?, trail_by = ?, peak_net = ?, last_mark = ?, last_mark_at = ?, legs_json = ? WHERE id = ?`)
    .bind(entry, a.stop, a.stop, a.target, a.trail?.activate ?? null, a.trail?.by ?? null, entry, entry, nowIso(), JSON.stringify(tradeLegs), id).run();
  await syncFunds(env, ready.brokerId!).catch(e => logSystemError(env, 'live.funds_after_entry', 'WARN', e));
  await sendTelegram(env, `🟢 LIVE ${t.tradeType} trade opened (${t.mode}, ${product}) on the broker: ${t.ticket.action} ${t.lots} lot(s) × ${t.lotSize}\n${tradeLegs.map(l => `${l.side} ${l.symbol} @ ${l.entry}`).join(', ')}\nNet ${entry} · SL ${a.stop} · Target ${a.target}${a.trail ? ` · trail ${a.trail.by} after ${a.trail.activate}` : ''} · margin ₹${r2(required)}${t.tradeType === 'POSITIONAL' ? `\nPositional: carried overnight; squared off ${earliestExpiry(legs)} (expiry day) if SL/target not hit` : ''}`).catch(() => {});
  return { id, venue: 'LIVE' as const, entry, stop: a.stop, target: a.target, margin: r2(required) };
}

// AI restructure orders (trading/adjust.ts) for a trade held in CLOSING: hedges are bought first, then legs are
// closed, then new (rolled) shorts are sold — so a failure part-way can only leave a smaller position. Only fully
// filled legs count as changed; a partly filled add is unwound, a partly filled close is reported for a manual check.
export async function adjustLiveLegs(env: Env, tr: TradeRow, closeLegs: TradeLeg[], addLegs: { side: 'BUY' | 'SELL'; option_type: 'CE' | 'PE'; strike: number; expiry: string }[]) {
  const product = productType(tr.trade_type);
  const full = tr.lots * tr.lot_size;
  const out = { closed: [] as { pos: number; price: number }[], added: [] as { leg: TradeLeg; price: number }[], problems: [] as string[] };
  const phases: { purpose: 'ENTRY' | 'EXIT'; legs: (TradeLeg | (typeof addLegs)[number])[]; pos: number[] }[] = [
    { purpose: 'ENTRY', legs: addLegs.filter(l => l.side === 'BUY'), pos: [] },
    { purpose: 'EXIT', legs: closeLegs, pos: closeLegs.map((_, i) => i) },
    { purpose: 'ENTRY', legs: addLegs.filter(l => l.side === 'SELL'), pos: [] },
  ];
  for (const ph of phases) {
    if (!ph.legs.length) continue;
    const { r, data } = await place(env, { legs: ph.legs, lots: tr.lots, lotSize: tr.lot_size, purpose: ph.purpose, tradeId: tr.id, productType: product });
    await recordOrders(env, tr.id, ph.purpose, data?.records ?? []);
    if (!data) { out.problems.push(`gateway did not answer (${r.error}) — order state unknown`); break; }
    data.legs.forEach((l, i) => {
      if (l.filledQty !== full) return;
      if (ph.purpose === 'EXIT') out.closed.push({ pos: ph.pos[i], price: l.avgPrice ?? 0 });
      else { const a = ph.legs[i]; out.added.push({ leg: { side: a.side, option_type: a.option_type, strike: a.strike, expiry: a.expiry, entry: l.avgPrice ?? 0, token: l.token, symbol: l.symbol }, price: l.avgPrice ?? 0 }); }
    });
    if (!data.complete) {
      for (const l of data.legs.filter(x => x.filledQty > 0 && x.filledQty < full)) {
        if (ph.purpose === 'ENTRY') {
          const u = await place(env, { legs: [l], lots: l.filledQty / tr.lot_size, lotSize: tr.lot_size, purpose: 'UNWIND', tradeId: tr.id, productType: product });
          await recordOrders(env, tr.id, 'UNWIND', u.data?.records ?? []);
        } else out.problems.push(`${l.symbol} only partly closed (${l.filledQty}/${full})`);
      }
      out.problems.push(`${ph.purpose === 'EXIT' ? 'closing legs' : 'adding legs'} incomplete: ${data.error}`);
      break;
    }
  }
  if (tr.broker_id) await syncFunds(env, tr.broker_id).catch(e => logSystemError(env, 'live.funds_after_adjust', 'WARN', e));
  return out;
}

// Sends the exit orders for a trade already moved to CLOSING, then books it from the actual fills.
export async function exitLiveTrade(env: Env, tr: TradeRow, reason: string) {
  const legs = JSON.parse(tr.legs_json) as TradeLeg[];
  const { r, data } = await place(env, { legs, lots: tr.lots, lotSize: tr.lot_size, purpose: 'EXIT', tradeId: tr.id, productType: productType(tr.trade_type) });
  return bookLiveExit(env, tr, reason, data, r.error);
}

export async function bookLiveExit(env: Env, tr: TradeRow, reason: string, data: PlaceResult | undefined, error?: string) {
  await recordOrders(env, tr.id, 'EXIT', data?.records ?? []);
  if (!data?.complete) {
    await env.DB.prepare('UPDATE paper_trades SET error = ? WHERE id = ?').bind(`exit incomplete: ${data?.error ?? error}`, tr.id).run();
    await sendTelegram(env, `🚨 LIVE exit (${reason}) did not complete for ${tr.action} ${tr.id}: ${data?.error ?? error}\nThe position may still be open — check the broker terminal now.`).catch(() => {});
    return null;
  }
  const res = await finalizeClose(env, tr, data.legs.map(l => l.avgPrice ?? 0), reason);
  if (tr.broker_id) await syncFunds(env, tr.broker_id).catch(e => logSystemError(env, 'live.funds_after_exit', 'WARN', e));
  return res;
}
