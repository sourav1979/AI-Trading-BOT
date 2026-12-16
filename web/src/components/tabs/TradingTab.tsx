// Trading dashboard: Paper ⇄ Live switch, broker funds/margin (live) and virtual capital (paper), margin for the
// latest AI ticket, open and closed trades tagged PAPER / LIVE, AI trade reviews and the broker order log.
import { useEffect, useState } from 'react';
import { api, fmtTime } from '../../api';
import { ConfirmButton, Empty, ErrorNotice, PageHead, useAction, useApi } from '../common';
import { MarginPreview } from '../ExecutePanel';
import { premiumDisplay, strategyName, TradeDetail } from '../TradeDetail';
import { LotSizing, type LotSizingData } from '../LotSizing';

type Num = number | null;
interface Leg { side: string; option_type: string; strike: number; expiry: string; entry: number; exit?: number; symbol?: string }
interface Trade {
  sizing?: LotSizingData | null;
  id: string; trade_no: string | null; venue: 'PAPER' | 'LIVE'; mode: string; trade_type: 'INTRADAY' | 'POSITIONAL'; expiry: string | null; action: string; status: string; opened_at: string; closed_at: string | null; legs: Leg[]; lots: number; lot_size: number; qty: number;
  entry_net: Num; stop_loss: number; initial_stop: Num; target: number; trail_activate: Num; trail_by: Num; peak_net: Num; last_mark: Num; last_mark_at: string | null;
  unrealised: Num; pnl: Num; result: string | null; exit_reason: string | null; charges: Num; margin_used: Num; ai_note: string | null; ai_reviewed_at: string | null; error: string | null;
}
// Expiry shown next to each leg, e.g. 19 Oct (the date is a YYYY-MM-DD contract expiry, IST).
interface Funds { at: string; net: Num; available_cash: Num; available_margin: Num; collateral: Num; utilised_margin: Num; m2m_unrealised: Num; m2m_realised: Num }
interface Totals { trades: number; pnl: number; wins: number; losses: number; charges: number }
export interface State {
  lotPolicy?: { cap: number; reasons: string[]; learning: { enabled: boolean; active: boolean; expiresAt: string | null } };
  settings: { trading_mode: 'PAPER' | 'LIVE'; live_approval_id: string | null; execution_mode: string; auto_trade_enabled: number; kill_switch: number; ai_active: number; engine_running: number };
  ready: { ok: boolean; problems: string[] }; squareOff: string;
  live: { funds: Funds | null; fundsAgeSec: Num; positions: { symbol: string; netqty: number; pnl: number; ltp: number }[]; positionsAt: string | null; marginUsedBySystem: number; today: Totals };
  paper: { capital: Num; marginUsed: number; available: Num; today: Totals };
  open: Trade[]; closed: Trade[];
  orders: { id: string; at: string; trade_id: string; purpose: string; side: string; symbol: string; qty: number; order_type: string; price: Num; status: string; filled_qty: number; avg_price: Num; broker_order_id: string | null; message: string | null }[];
  reviews: { id: number; at: string; trade_id: string; decision: string; reason: string; applied_json: string; model: string | null }[];
  latestTicket: { id: string; createdAt: string; tradeType: string | null; source: string | null; ticket: { action: string; direction: string; expiry: string; legs: { side: string; strike: number; option_type: string }[]; entry: number; stop_loss: number; target: number; lots: number; trailing?: { activate_at: number; trail_by: number } | null }; lotCap: number } | null;
}

const inr = (v: Num | undefined, dp = 0) => (v === null || v === undefined ? '—' : `₹${v.toLocaleString('en-IN', { maximumFractionDigits: dp, minimumFractionDigits: dp })}`);
const VenueTag = ({ v }: { v: string }) => <span className={`badge ${v === 'LIVE' ? 'fail' : 'warn'}`} style={{ fontWeight: 700 }}>{v}</span>;
const pnlColor = (v: Num) => (v === null ? undefined : v > 0 ? 'var(--pass)' : v < 0 ? 'var(--fail)' : undefined);
const Stat = ({ label, value, sub, color }: { label: string; value: string; sub?: string; color?: string }) => (
  <div className="card stat terminal-stat"><span className="label">{label}</span><span className="value" style={{ color }}>{value}</span>{sub && <span className="muted small">{sub}</span>}</div>
);

function parseAiDecision(note: string | null) {
  if (!note) return { decision: 'ACTIVE', reason: 'VPS execution guardian active. AI reviews open positions periodically and on market volatility.' };
  const m = note.match(/^([A-Z_]+):\s*(.*)$/s);
  if (m) {
    return { decision: m[1], reason: m[2].trim() };
  }
  return { decision: 'MONITOR', reason: note };
}

export function ModeSwitch({ s, ready, funds, reload }: { s: State['settings']; ready: State['ready']; funds: Funds | null; reload: () => void }) {
  const [confirm, setConfirm] = useState('');
  const [asking, setAsking] = useState(false);
  const act = useAction();
  const [msg, setMsg] = useState<string | null>(null);
  const live = s.trading_mode === 'LIVE';
  const available = funds ? funds.available_margin ?? funds.net : null;
  const noMargin = available !== null && available <= 0;
  const set = (mode: 'PAPER' | 'LIVE') => act.run(async () => {
    const r = await api.post<{ mode: string; message?: string }>('/trading/mode', { mode, confirm });
    setMsg(r.message ?? null); setAsking(false); setConfirm(''); reload();
  });
  return (
    <div className="card terminal-mode-switch">
      <div className="card-head">
        <div className="mode-switch-title">
          <div className="row mode-headline">
            <h2>Trade execution: <VenueTag v={s.trading_mode} /></h2>
            <span className={`badge ${s.execution_mode === 'AUTO' && s.auto_trade_enabled ? 'pass' : ''}`}>
              {s.execution_mode === 'AUTO' && s.auto_trade_enabled ? 'AUTO EXECUTION ON' : 'MANUAL CONFIRMATION'}
            </span>
          </div>
          <p className="muted small">
            {live ? 'AI tickets place REAL orders on your broker.' : 'AI tickets are paper-traded on this dashboard — no broker orders.'} {s.execution_mode === 'AUTO' && s.auto_trade_enabled ? 'Validated tickets execute automatically.' : 'Press Execute on a validated ticket.'}
          </p>
        </div>
        <div className="row mode-switch-actions" role="group" aria-label="Paper or Live trading">
          <button className={`btn ${!live ? 'primary' : ''}`} disabled={act.busy || !live} onClick={() => set('PAPER')}>Paper</button>
          <button className={`btn ${live ? 'danger' : ''}`} disabled={act.busy || live || !!s.live_approval_id} onClick={() => setAsking(true)}>Live</button>
        </div>
      </div>
      {s.live_approval_id && <div className="notice warn">Live switch requested — tap <strong>Proceed</strong> on Telegram within 15 minutes. Until then trading stays on Paper.</div>}
      {!ready.ok && !live && <p className="muted small">Live needs: {ready.problems.join('; ')}.</p>}
      {noMargin && <div className="notice fail" style={{ marginTop: 8 }}><strong>No margin available at the broker</strong> ({inr(available)} as of {fmtTime(funds!.at)}). {live ? 'Live AI trades will be refused until the account is funded.' : 'You can switch to Live, but every live trade will be refused until you add funds.'}</div>}
      {asking && (
        <div className="notice fail stack" style={{ marginTop: 10 }}>
          <strong>Switch to LIVE trading with real money?</strong>
          <span className="small">The AI chooses strategy, strikes, lots (up to the caps), stop-loss, target and trailing stop and will place, adjust and close orders on your broker automatically. Broker funds and margin are checked before every order. You'll be asked to approve on Telegram.</span>
          <div className="row"><input aria-label="Type LIVE to confirm" placeholder="Type LIVE" value={confirm} onChange={e => setConfirm(e.target.value)} style={{ width: 120 }} />
            <button className="btn danger" disabled={confirm !== 'LIVE' || act.busy} onClick={() => set('LIVE')}>{act.busy ? 'Requesting…' : 'Request Live'}</button>
            <button className="btn" onClick={() => { setAsking(false); setConfirm(''); }}>Cancel</button></div>
        </div>
      )}
      {msg && <p className="small" style={{ marginTop: 8 }}>{msg}</p>}
      {s.kill_switch ? <div className="notice fail" style={{ marginTop: 8 }}>Kill switch is ON — no orders of any kind are sent (including exits).</div> : null}
      <ErrorNotice error={act.error} />
    </div>
  );
}

function TicketMargin({ t, mode, squareOff, reload }: { t: NonNullable<State['latestTicket']>; mode: string; squareOff: string; reload: () => void }) {
  const k = t.ticket;
  return (
    <div className="card">
      <div className="card-head">
        <div><h2>Latest AI ticket{t.source === 'PREDICTION' ? ' (from laptop forecast)' : ''}</h2><p>{fmtTime(t.createdAt)} · {k.direction} · {k.action.replace(/_/g, ' ')} {k.legs.map(l => `${l.side} ${l.strike}${l.option_type}`).join(' / ')} · expiry {k.expiry} · AI suggests {t.tradeType === 'POSITIONAL' ? 'Positional' : 'Intraday'}</p></div>
      </div>
      <p className="mono small">entry {k.entry} · SL {k.stop_loss} · target {k.target}{k.trailing ? ` · trailing ${k.trailing.trail_by} after ${k.trailing.activate_at}` : ''} · {Math.min(k.lots, t.lotCap)} lot(s) (cap {t.lotCap})</p>
      <MarginPreview ticketId={t.id} tradeType={t.tradeType === 'POSITIONAL' ? 'POSITIONAL' : 'INTRADAY'} />
      <TradeDetail legs={k.legs} expiry={k.expiry} entry={k.entry} stop={k.stop_loss} target={k.target} trailing={k.trailing} />
      <p className="muted small">{mode === 'LIVE' ? 'Live' : 'Paper'} · executed automatically by the AI when the pre-trade checks pass ({t.tradeType === 'POSITIONAL' ? `positional, squared off ${squareOff} IST on ${k.expiry}` : `intraday, squared off ${squareOff} IST`}) — no manual execution.</p>
    </div>
  );
}

function held(from: string, to: string | null) {
  const m = Math.round(((to ? Date.parse(to) : Date.now()) - Date.parse(from)) / 60_000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

// Return on the margin the trade locked up: P&L ÷ margin used (null when either is unknown).
const roiPct = (t: Trade, open: boolean) => {
  const pnl = open ? t.unrealised : t.pnl;
  return pnl !== null && pnl !== undefined && t.margin_used ? (pnl / t.margin_used) * 100 : null;
};

function TradeTable({ rows, open, onClose, busy }: { rows: Trade[]; open: boolean; onClose?: (id: string) => void; busy?: boolean }) {
  return <div className="trade-stack">{rows.map(trade => {
    const ai = parseAiDecision(trade.ai_note);
    const decisionKey = ai.decision.toLowerCase();
    const isLive = trade.venue === 'LIVE';

    return <article className="position-card terminal-card" key={trade.id}>
      <header className="position-heading terminal-position-heading">
        <div className="position-title-box">
          <div className="row position-primary-row">
            <strong className="position-strategy-name">{strategyName(trade.legs)}</strong>
            <span className={`badge ${open ? 'pass' : 'muted'}`}>{trade.status}</span>
            <VenueTag v={trade.venue} />
            <span className="badge">{trade.mode}</span>
            <span className="mono trade-number-tag" title="Trade identifier">{trade.trade_no ?? trade.id}</span>
          </div>
          <p className="position-meta-line">
            <strong>{trade.lots} lots</strong> × {trade.lot_size} = <strong>{trade.qty} units/leg</strong>
            <span className="meta-sep">·</span>
            <span className={`badge ${trade.trade_type === 'POSITIONAL' ? 'warn' : 'pass'}`} style={{ fontWeight: 700 }}>{trade.trade_type}</span>
            <span>Expiry {trade.expiry ?? 'unknown'}</span>
            <span className="meta-sep">·</span>
            <span className="muted">Opened {fmtTime(trade.opened_at)} · held {held(trade.opened_at, trade.closed_at)}</span>
            {!open && <span className="closed-reason-tag">Closed {fmtTime(trade.closed_at)} · {trade.exit_reason?.replace(/_/g, ' ')}</span>}
          </p>
        </div>

        {open && (
          <div className="terminal-ai-decision-strip" title="Decisions and telemetry are automatically saved to RAG & Vector DB for AI models and local learning">
            <div className="decision-header-line">
              <span className={`decision-badge badge-${decisionKey}`}>
                <span className="decision-dot" />
                {ai.decision}
              </span>
              <strong className="decision-heading">Last AI Decision</strong>
              <span className="decision-timestamp muted small">{trade.ai_reviewed_at ? fmtTime(trade.ai_reviewed_at) : 'Active'}</span>
              <span className="rag-badge" title="Memory vector embedded in Vectorize for agent & model retrieval">
                <i className="rag-icon" /> RAG &amp; Vector DB Synced
              </span>
            </div>
            <p className="decision-body-text">{ai.reason}</p>
          </div>
        )}
      </header>

      <div className="position-body">
        <TradeDetail
          tradeId={trade.id}
          tradeNo={trade.trade_no}
          initialStop={trade.initial_stop}
          peak={trade.peak_net}
          legs={trade.legs}
          expiry={trade.expiry}
          entry={trade.entry_net}
          quantity={trade.qty}
          stop={trade.stop_loss}
          target={trade.target}
          trailing={trade.trail_by != null && trade.trail_activate != null ? { trail_by: trade.trail_by, activate_at: trade.trail_activate } : null}
          closed={!open}
        />

        <aside className="position-summary terminal-position-summary">
          <div className="pnl-hero-cluster">
            <span className="label">{open ? 'Recorded unrealised P&L' : 'Realised P&L'}</span>
            <strong className="position-pnl terminal-hero-pnl" style={{ color: pnlColor(open ? trade.unrealised : trade.pnl) }}>
              {inr(open ? trade.unrealised : trade.pnl)}
            </strong>
          </div>

          <div className="terminal-stat-item">
            <span className="label">ROI on margin</span>
            <b className="val">{roiPct(trade, open)?.toFixed(2) ?? '—'}%</b>
          </div>

          <div className="terminal-stat-item">
            <span className="label">Margin used</span>
            <b className="val">{inr(trade.margin_used)}</b>
          </div>

          <div className="terminal-stat-item">
            <span className="label">Recorded spread premium</span>
            <b className="val">{premiumDisplay(trade.last_mark)}</b>
            <small className="muted">{fmtTime(trade.last_mark_at)}</small>
          </div>

          {!open && trade.charges != null && (
            <div className="terminal-stat-item">
              <span className="label">Charges</span>
              <b className="val">{inr(trade.charges)}</b>
            </div>
          )}

          <LotSizing data={trade.sizing} />
          {trade.error && <p role="alert" className="notice fail terminal-trade-error">{trade.error}</p>}

          {open && trade.status === 'OPEN' && (
            <div className="terminal-trade-actions">
              <ConfirmButton
                disabled={busy}
                label={isLive ? 'Square off' : 'Close paper trade'}
                confirmLabel="Confirm Close"
                question={isLive ? 'Square off this LIVE position on the broker?' : 'Close this paper trade?'}
                onConfirm={() => onClose?.(trade.id)}
              />
            </div>
          )}
        </aside>
      </div>
    </article>;
  })}</div>;
}

export function TradingTab() {
  const { data, error, reload } = useApi(() => api.get<State>('/trading/state'));
  const [filter, setFilter] = useState<'ALL' | 'PAPER' | 'LIVE'>('ALL');
  const act = useAction();
  useEffect(() => { const id = setInterval(() => { if (!document.hidden) reload(); }, 30_000); return () => clearInterval(id); }, [reload]);
  if (!data) return <><PageHead title="Trading" /><ErrorNotice error={error} /></>;
  const f = data.live.funds;
  const stale = data.live.fundsAgeSec !== null && data.live.fundsAgeSec > 180;
  const by = (rows: Trade[]) => (filter === 'ALL' ? rows : rows.filter(r => r.venue === filter));
  const close = (id: string) => act.run(async () => { await api.post(`/trading/trades/${id}/close`); reload(); });

  const paperCount = data.open.filter(t => t.venue === 'PAPER').length;
  const liveCount = data.open.filter(t => t.venue === 'LIVE').length;

  return (
    <>
      <PageHead title="Open positions">
        <button className="btn" onClick={reload}>Refresh</button>
      </PageHead>
      <ErrorNotice error={error ?? act.error} />
      {data.lotPolicy && <p className="notice small">Current lot ceiling: <strong>{data.lotPolicy.cap}</strong> · {data.lotPolicy.reasons.join('; ')}. {data.lotPolicy.learning.enabled ? data.lotPolicy.learning.active ? `Learning cap expires ${fmtTime(data.lotPolicy.learning.expiresAt)}` : 'Learning cap inactive.' : 'Learning cap disabled.'} Each trade is sized within its stop-loss risk and available margin.</p>}

      <div className="account-panels terminal-accounts-grid" aria-label="Account balances">
        <div className="card terminal-account-card">
          <div className="card-head">
            <div>
              <h2>Live account <VenueTag v="LIVE" /></h2>
              <p>{f ? <>Synced with broker {fmtTime(f.at)}{stale ? <strong style={{ color: 'var(--fail)' }}> — out of date</strong> : ''}</> : 'Not synced yet — needs an active, tested Angel One broker.'}</p>
            </div>
            <button className="btn small" disabled={act.busy} onClick={() => act.run(async () => { await api.post('/trading/funds/sync'); reload(); })}>Sync now</button>
          </div>
          <div className="account-metrics">
            <Stat label="Available margin" value={inr(f?.available_margin)} />
            <Stat label="Available cash" value={inr(f?.available_cash)} />
            <Stat label="Collateral" value={inr(f?.collateral)} />
            <Stat label="Margin used (broker)" value={inr(f?.utilised_margin)} sub={`AI trades: ${inr(data.live.marginUsedBySystem)}`} />
            <Stat label="M2M unrealised" value={inr(f?.m2m_unrealised)} color={pnlColor(f?.m2m_unrealised ?? null)} />
            <Stat label="Today (live, booked)" value={inr(data.live.today.pnl)} color={pnlColor(data.live.today.pnl)} sub={`${data.live.today.trades} trades · ${data.live.today.wins}W / ${data.live.today.losses}L`} />
          </div>
          {data.live.positions.filter(p => p.netqty).length > 0 && <p className="small muted" style={{ marginTop: 8 }}>Broker positions: {data.live.positions.filter(p => p.netqty).map(p => `${p.symbol} ${p.netqty}`).join(' · ')}</p>}
        </div>

        <div className="card terminal-account-card">
          <div className="card-head">
            <div>
              <h2>Paper account <VenueTag v="PAPER" /></h2>
              <p>Virtual capital from Limits Panel — zero broker capital required.</p>
            </div>
          </div>
          <div className="account-metrics">
            <Stat label="Capital" value={inr(data.paper.capital)} sub={data.paper.capital === null ? 'set in Settings → Limits' : undefined} />
            <Stat label="Available" value={inr(data.paper.available)} />
            <Stat label="Margin in use" value={inr(data.paper.marginUsed)} />
            <Stat label="Today (paper, booked)" value={inr(data.paper.today.pnl)} color={pnlColor(data.paper.today.pnl)} sub={`${data.paper.today.trades} trades · ${data.paper.today.wins}W / ${data.paper.today.losses}L`} />
          </div>
        </div>
      </div>

      {data.latestTicket && <TicketMargin t={data.latestTicket} mode={data.settings.trading_mode} squareOff={data.squareOff} reload={reload} />}

      <div className="card terminal-positions-section">
        <div className="card-head">
          <div>
            <h2>Open positions</h2>
            <p className="muted small">Watched every second by the VPS exit monitor (stop-loss, trailing stop, target, square-off) and reviewed by the AI every 10 minutes.</p>
          </div>
          <div className="subtabs terminal-filter-tabs" role="tablist">
            {(['ALL', 'PAPER', 'LIVE'] as const).map(v => (
              <button
                key={v}
                role="tab"
                aria-selected={filter === v}
                className={filter === v ? 'active' : ''}
                onClick={() => setFilter(v)}
              >
                {v} {v === 'ALL' ? `(${data.open.length})` : v === 'PAPER' ? `(${paperCount})` : `(${liveCount})`}
              </button>
            ))}
          </div>
        </div>
        {by(data.open).length ? <TradeTable rows={by(data.open)} open onClose={close} busy={act.busy} /> : <Empty title="No open positions">Validated AI tickets open here — automatically in auto mode, or with Execute.</Empty>}
      </div>

      <div className="card terminal-orders-card">
        <div className="card-head">
          <div>
            <h2>Broker orders today <VenueTag v="LIVE" /></h2>
            <p className="muted small">Audit trail of all entry, hedge, target and exit slices sent to the broker.</p>
          </div>
        </div>
        {data.orders.length ? (
          <div className="table-wrap">
            <table className="terminal-orders-table">
              <thead><tr><th>Time</th><th>Purpose</th><th>Order</th><th>Type</th><th>Status</th><th>Fill</th></tr></thead>
              <tbody>{data.orders.map(o => <tr key={o.id}><td className="small mono">{fmtTime(o.at).slice(-12)}</td><td><span className="badge">{o.purpose}</span></td><td className="small mono"><strong>{o.side}</strong> {o.qty} {o.symbol}</td><td>{o.order_type}{o.price ? ` @ ${o.price}` : ''}</td>
                <td><span className={`badge ${o.status === 'COMPLETE' ? 'pass' : ['REJECTED', 'FAILED', 'CANCELLED'].includes(o.status) ? 'fail' : 'warn'}`}>{o.status}</span>{o.message ? <div className="muted small">{o.message}</div> : null}</td><td className="mono small">{o.filled_qty ? `${o.filled_qty} @ ${o.avg_price}` : '—'}</td></tr>)}</tbody>
            </table>
          </div>
        ) : <Empty title="No broker orders today">No orders routed through the gateway today.</Empty>}
      </div>
    </>
  );
}
