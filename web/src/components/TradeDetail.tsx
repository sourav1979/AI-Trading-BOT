import { useEffect, useState } from 'react';
import { api, fmtTime } from '../api';
import { formatRatio, riskReward } from '../riskReward';

export interface DisplayLeg { side: string; strike: number; option_type: string; expiry?: string; entry?: number; exit?: number }
export function strategyName(legs: DisplayLeg[]) {
  const short = legs.find(leg => leg.side === 'SELL');
  const long = legs.find(leg => leg.side === 'BUY');
  if (legs.length === 2 && short && long && short.option_type === long.option_type && short.expiry === long.expiry) {
    if (short.option_type === 'CE') return short.strike < long.strike ? 'Bear call spread' : 'Bull call spread';
    return short.strike > long.strike ? 'Bull put spread' : 'Bear put spread';
  }
  return legs.length === 1 ? `${legs[0].side === 'BUY' ? 'Long' : 'Short'} ${legs[0].option_type === 'CE' ? 'call' : 'put'}` : 'Multi-leg options';
}
interface Quote { expiry: string; strike: number; option_type: string; ltp: number | null; at: string | null; source?: string }
const keyOf = (leg: DisplayLeg) => `${leg.expiry}:${leg.strike}:${leg.option_type}`;
const subscriptions = new Map<symbol, { legs: DisplayLeg[]; notify: () => void }>();
let quotes = new Map<string, Quote>();
let feedError = '';
let niftySpot: { ltp: number; at: string; source?: string } | null = null;
let refreshedAt: string | null = null;
interface RiskUpdate { id: string; contracts: DisplayLeg[]; stop: number; target: number; trailingActive: boolean }
let riskUpdates = new Map<string, RiskUpdate>();
let timer: ReturnType<typeof setInterval> | undefined;
let pending = false;
const money = (value: number | undefined | null) => value == null ? '—' : `₹${value.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
// Display the quoted premium as cash flow: credit positive, debit negative.
// Stored marks and all risk/P&L calculations retain BUY minus SELL.
export const premiumDisplay = (net: number | undefined | null) => net == null ? '—' : `${net < 0 ? '+' : net > 0 ? '−' : ''}${money(Math.abs(net))}`;

async function poll() {
  if (pending || document.hidden || !subscriptions.size) return;
  const contracts = [...new Map([...subscriptions.values()].flatMap(item => item.legs).filter(leg => leg.expiry).map(leg => [keyOf(leg), { expiry: leg.expiry, strike: leg.strike, option_type: leg.option_type }])).values()];
  pending = true;
  try {
    const results: Quote[] = [];
    for (let offset = 0; offset < Math.max(contracts.length, 1); offset += 48) {
      const result = await api.get<{ quotes: Quote[]; spot?: { ltp: number; at: string; source?: string } | null; polledAt?: string; risks?: RiskUpdate[] }>(`/trading/quotes?contracts=${encodeURIComponent(JSON.stringify(contracts.slice(offset, offset + 48)))}`, AbortSignal.timeout(8000));
      results.push(...result.quotes);
      niftySpot = result.spot ?? null;
      riskUpdates = new Map((result.risks ?? []).map(risk => [risk.id, risk]));
      refreshedAt = result.polledAt ?? new Date().toISOString();
    }
    quotes = new Map(results.map(quote => [keyOf({ ...quote, side: '' }), quote]));
    feedError = '';
  } catch (error) { feedError = (error as Error).message; }
  finally { pending = false; subscriptions.forEach(item => item.notify()); }
}

export function TradeDetail({ legs, expiry, entry, quantity, stop, target, trailing, tradeId, tradeNo, initialStop, peak, closed = false }: {
  legs: DisplayLeg[]; expiry?: string | null; entry: number | null; quantity?: number; stop?: number; target?: number;
  trailing?: { activate_at: number; trail_by: number } | null; closed?: boolean; tradeId?: string; tradeNo?: string | null; initialStop?: number | null; peak?: number | null;
}) {
  const [, update] = useState(0);
  const contracts = legs.map(leg => ({ ...leg, expiry: leg.expiry ?? expiry ?? undefined }));
  const contractKey = JSON.stringify(contracts.map(leg => ({ expiry: leg.expiry, strike: leg.strike, option_type: leg.option_type })));
  useEffect(() => {
    const token = Symbol();
    // Closed trades retain recorded option fills, but their payoff still shows today's spot reference.
    subscriptions.set(token, { legs: closed ? [] : JSON.parse(contractKey), notify: () => update(value => value + 1) });
    if (!timer) timer = setInterval(() => { subscriptions.forEach(item => item.notify()); void poll(); }, 15_000);
    void poll();
    return () => { subscriptions.delete(token); if (!subscriptions.size) { clearInterval(timer); timer = undefined; } };
  }, [contractKey, closed]);
  if (!legs.length) return null;
  const candidate = tradeId && !closed ? riskUpdates.get(tradeId) : null;
  const liveRisk = candidate && candidate.contracts.length === contracts.length && candidate.contracts.every(leg => contracts.some(contract => keyOf(contract) === keyOf(leg) && contract.side === leg.side)) ? candidate : null;
  stop = liveRisk && Number.isFinite(liveRisk.stop) ? liveRisk.stop : stop;
  target = liveRisk && Number.isFinite(liveRisk.target) ? liveRisk.target : target;
  const trailingActive = liveRisk?.trailingActive ?? (trailing != null && peak != null && peak >= trailing.activate_at);
  const current = contracts.map(leg => quotes.get(keyOf(leg)));
  const complete = current.every(quote => quote?.ltp != null);
  const net = complete ? contracts.reduce((sum, leg, index) => sum + (leg.side === 'BUY' ? 1 : -1) * current[index]!.ltp!, 0) : null;
  const fresh = !feedError && current.every(quote => quote?.at && Date.now() - Date.parse(quote.at) >= -5000 && Date.now() - Date.parse(quote.at) <= 30_000);
  const sameExpiry = new Set(contracts.map(leg => leg.expiry)).size === 1;
  const stats = entry == null || !sameExpiry ? null : payoffStats(contracts, entry, quantity ?? 1);
  const gross = net != null && entry != null ? (net - entry) * (quantity ?? 1) : null;
  // `stop` already includes the trailing stop (the server's live risk, or the stored stop_loss), so no trail is applied again here.
  const rr = stop != null && target != null ? riskReward({ mark: closed ? null : net, stop, target, entry, initialStop }) : null;
  return <section className={`trade-detail terminal${!closed && entry != null && quantity != null ? ' terminal-with-risk' : ''}`} aria-label="Strategy legs and payoff">
    <div className="terminal-toolbar">
      <div className="terminal-brand">
        <strong>NIFTY <span className="terminal-subtitle">Options strategy</span></strong>
        <span className="terminal-expiry">{expiry ?? contracts[0]?.expiry ?? 'Expiry unknown'}</span>
        {tradeNo && <span className="badge terminal-badge" title="Unique trade number">{tradeNo}</span>}
      </div>
      <div className="terminal-toolbar-right">
        <span className={`terminal-feed ${closed ? '' : fresh ? 'recent' : 'delayed'}`}>
          <i />
          {closed ? 'Recorded fills' : fresh ? 'Recent quotes' : 'Delayed / unavailable'}
          {!closed && <small> | refresh 15s{refreshedAt ? ` | checked ${fmtTime(refreshedAt)}` : ''}</small>}
        </span>
      </div>
    </div>

    <div className="terminal-summary">
      <div className="summary-card pnl-hero">
        <span className="summary-label">{closed ? 'Current legs' : 'Gross P&L'}{quantity == null ? ' / unit' : ''}</span>
        <strong className={`summary-value ${gross == null ? '' : gross >= 0 ? 'positive' : 'negative'}`}>{closed ? 'Closed' : money(gross)}</strong>
      </div>
      <div className="summary-card">
        <span className="summary-label">Max profit</span>
        <strong className="summary-value positive">{stats ? stats.maxProfit == null ? 'Unlimited' : money(stats.maxProfit) : '?'}</strong>
      </div>
      <div className="summary-card">
        <span className="summary-label">Max loss</span>
        <strong className="summary-value negative">{stats ? stats.maxLoss == null ? 'Unlimited' : money(stats.maxLoss) : '?'}</strong>
      </div>
      <div className="summary-card">
        <span className="summary-label">Breakeven at expiry</span>
        <strong className="summary-value be-value">{stats?.breakevens.length ? stats.breakevens.map(value => value.toLocaleString('en-IN', { maximumFractionDigits: 2 })).join(' / ') : '?'}</strong>
      </div>
    </div>

    {feedError && !closed && <p role="status" className="notice warn small">Quote refresh failed: {feedError}</p>}
    <div className="table-wrap terminal-positions">
      <table aria-label="Option leg positions">
        <thead>
          <tr>
            <th>Side / instrument</th>
            <th>Qty</th>
            <th>{legs.some(leg => leg.entry != null) ? 'Avg. entry fill' : 'Proposed entry'}</th>
            <th>{closed ? 'Exit fill' : 'Latest LTP'}</th>
            <th>{closed ? 'Leg gross P&L' : 'Unrealised P&L'}</th>
            <th>Quote age</th>
          </tr>
        </thead>
        <tbody>{contracts.map((leg, index) => {
          const price = closed ? leg.exit : current[index]?.ltp;
          const pnl = price != null && leg.entry != null ? (price - leg.entry) * (leg.side === 'BUY' ? 1 : -1) * (quantity ?? 1) : null;
          const age = current[index]?.at ? Math.max(0, Math.floor((Date.now() - Date.parse(current[index]!.at!)) / 1000)) : null;
          return <tr key={`${keyOf(leg)}:${index}`}>
            <td>
              <span className={`side-chip ${leg.side.toLowerCase()}`} title={leg.side === 'BUY' ? 'BUY - long / hedge legs' : 'SELL - short legs'}>{leg.side === 'BUY' ? 'B' : 'S'}</span>
              <span className="terminal-instrument"><strong>{leg.strike.toLocaleString('en-IN')} {leg.option_type}</strong><small>{leg.expiry ?? 'Unknown expiry'}</small></span>
            </td>
            <td className={leg.side === 'BUY' ? 'buy-quantity' : 'sell-quantity'}>{quantity == null ? '-' : `${leg.side === 'SELL' ? '-' : '+'}${quantity}`}</td>
            <td className="mono">{money(leg.entry)}</td>
            <td className="ltp-cell mono">{money(price)}</td>
            <td className={`mono ${pnl == null ? '' : pnl >= 0 ? 'positive' : 'negative'}`}>{money(pnl)}</td>
            <td className="quote-age" title={current[index]?.at ? fmtTime(current[index]!.at) : 'No source quote'}>{closed ? 'Recorded' : age == null ? 'Unavailable' : `${age}s ago | ${current[index]?.source ?? 'snapshot'}`}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>

    <div className="terminal-risk">
      <span className="risk-chip">Net entry <b>{premiumDisplay(entry)}</b> <small>{entry == null ? '' : entry < 0 ? 'Credit received' : 'Debit paid'}</small></span>
      {!closed && <span className="risk-chip">Spread premium <b>{premiumDisplay(net)}</b></span>}
      {stop != null && <span className="risk-chip">Stop at premium &gt;= <b>{premiumDisplay(stop)}</b></span>}
      {target != null && <span className="risk-chip">Target at premium &lt;= <b>{premiumDisplay(target)}</b></span>}
      {trailing && <span className="risk-chip">Trail {trailingActive ? '(active)' : '(waiting)'} <b>{money(trailing.trail_by)}</b><small> activates at premium &lt;= {premiumDisplay(trailing.activate_at)}</small></span>}
      {rr && <span className="risk-chip" title="Reward is target minus the mark; risk is the mark minus the active stop, including the trailing stop.">Risk : reward <b>{formatRatio(rr.ratio)}</b> <small>{rr.state === 'OPEN' ? `risk ${money(rr.risk)} · reward ${money(rr.reward)}` : rr.state === 'STOP_HIT' ? 'stop reached' : rr.state === 'TARGET_HIT' ? 'target reached' : closed ? '' : 'no mark yet'}{rr.atEntry != null ? ` · at entry ${formatRatio(rr.atEntry)}` : ''}</small></span>}
    </div>

    {!closed && entry != null && quantity != null && <WholeTradeRisk entry={entry} quantity={quantity} mark={net} stop={stop} initialStop={initialStop} target={target} trailing={trailing} trailingActive={trailingActive} />}
    {entry != null && sameExpiry && <Payoff legs={contracts} entry={entry} quantity={quantity} spot={niftySpot} stop={stop} target={target} trailing={trailing} net={closed ? null : net} trailingActive={trailingActive} />}
    <details className="terminal-method"><summary>Pricing &amp; calculation notes</summary><p>{quantity != null ? `${quantity.toLocaleString('en-IN')} units per leg.` : 'Suggestion prices are not executed fills. INR / unit.'} Spread premium = SELL minus BUY: credit positive, debit negative. Gross P&amp;L = (entry premium − current premium) × quantity; excludes costs and earlier realised adjustments. Display refreshes every second using the newest broker-monitor mark or option-chain snapshot. Source timestamps show actual quote age; broker updates may arrive less often. LTP is not an executable bid/ask. {fresh ? '' : 'Displayed prices may be stale; not a live execution price.'}</p></details>
  </section>;
}

export function tradeLevel(entry: number, quantity: number, level: number | null | undefined) {
  if (level == null || !Number.isFinite(level)) return null;
  const change = level - entry;
  return { ltp: level, amount: change * quantity, percent: entry === 0 ? null : change / Math.abs(entry) * 100 };
}

export function WholeTradeRisk({ entry, quantity, mark, stop, initialStop, target, trailing, trailingActive }: {
  entry: number; quantity: number; mark: number | null; stop?: number; initialStop?: number | null; target?: number;
  trailing?: { activate_at: number; trail_by: number } | null; trailingActive: boolean;
}) {
  const pct = (value: number | null) => value == null ? '—' : `${value > 0 ? '+' : ''}${value.toFixed(2)}%`;
  const rows = [
    { name: 'Current LTP', level: mark },
    { name: 'Initial stop-loss', level: initialStop },
    { name: 'Current stop-loss', level: stop },
    { name: `Trailing stop-loss (${trailing ? trailingActive ? 'active' : 'waiting' : 'not configured'})`, level: trailing && trailingActive ? stop : null },
    ...(trailing ? [{ name: 'Trailing activation', level: trailing.activate_at }] : []),
    { name: 'Target', level: target },
  ];
  return <div className="whole-trade-risk">
    <div className="risk-title-row">
      <h3>Whole-trade risk &amp; target</h3>
      <span className="risk-tag">{quantity.toLocaleString('en-IN')} units per leg · Net entry {premiumDisplay(entry)} · Entry premium {money(Math.abs(entry) * quantity)}. Percentages use the absolute net entry premium. Spread premium: credit positive, debit negative (SELL − BUY). Profit positive; loss negative.</span>
    </div>
    <div className="table-wrap"><table aria-label="Whole-trade stop-loss trailing and target"><thead><tr><th>Level</th><th>Spread premium / trigger (credit +, debit −)</th><th>Whole-trade P&amp;L amount</th><th>P&amp;L % of entry premium</th></tr></thead>
      <tbody>{rows.map(row => {
        const value = tradeLevel(entry, quantity, row.level);
        const isCurrent = row.name === 'Current LTP';
        const isStop = row.name.toLowerCase().includes('stop-loss');
        const isTarget = row.name === 'Target';
        const rowClass = isCurrent ? 'row-current-ltp' : isStop ? 'row-stop-loss' : isTarget ? 'row-target' : '';
        return <tr key={row.name} className={rowClass}><th scope="row">{row.name}{isCurrent && <span className="badge pass inline-badge">LTP</span>}</th><td className="mono">{premiumDisplay(value?.ltp)}</td><td className={`mono ${value ? value.amount >= 0 ? 'positive' : 'negative' : ''}`}>{money(value?.amount)}</td><td className="mono">{value ? pct(value.percent) : '—'}</td></tr>;
      })}</tbody></table></div>
    {trailing && <p className="small trailing-note">Trailing distance: <strong>{money(trailing.trail_by * quantity)}</strong> for the whole trade · {entry === 0 ? '—' : `${(trailing.trail_by / Math.abs(entry) * 100).toFixed(2)}%`} of entry premium · {money(trailing.trail_by)} spread points behind the peak. {trailingActive ? 'The current stop includes the active trail.' : 'The trailing stop has not activated; the current stop-loss remains in force.'}</p>}
    <p className="small muted">Amounts are gross P&amp;L at each level, excluding charges and earlier realised adjustments. A trailing trigger is shown only after activation.</p>
  </div>;
}

export function payoffStats(legs: DisplayLeg[], entry: number, quantity = 1) {
  const payoff = (spot: number) => (legs.reduce((sum, leg) => sum + (leg.side === 'BUY' ? 1 : -1) * Math.max(0, leg.option_type === 'CE' ? spot - leg.strike : leg.strike - spot), 0) - entry) * quantity;
  const knots = [...new Set([0, ...legs.map(leg => leg.strike)])].sort((left, right) => left - right);
  const tail = legs.filter(leg => leg.option_type === 'CE').reduce((sum, leg) => sum + (leg.side === 'BUY' ? 1 : -1), 0) * quantity;
  const values = knots.map(payoff);
  const breakevens: number[] = [];
  knots.forEach((spot, index) => {
    const value = values[index];
    if (Math.abs(value) < 0.000001) breakevens.push(spot);
    if (index > 0 && value * values[index - 1] < 0) breakevens.push(knots[index - 1] - values[index - 1] * (spot - knots[index - 1]) / (value - values[index - 1]));
  });
  if (tail !== 0) {
    const root = knots[knots.length - 1] - values[values.length - 1] / tail;
    if (root > knots[knots.length - 1]) breakevens.push(root);
  }
  return { payoff, breakevens, maxProfit: tail > 0 ? null : Math.max(0, ...values), maxLoss: tail < 0 ? null : Math.max(0, ...values.map(value => -value)) };
}

export function riskLevels(entry: number, quantity = 1, stop?: number, target?: number, trailing?: { activate_at: number; trail_by: number } | null) {
  return [
    ...(stop == null ? [] : [{ name: 'Current stop', net: stop, pnl: (stop - entry) * quantity, color: 'var(--fail)' }]),
    ...(target == null ? [] : [{ name: 'Target', net: target, pnl: (target - entry) * quantity, color: 'var(--pass)' }]),
    ...(trailing == null ? [] : [{ name: 'Trail activation', net: trailing.activate_at, pnl: (trailing.activate_at - entry) * quantity, color: 'var(--accent)' }]),
  ].filter(level => Number.isFinite(level.pnl));
}

export function Payoff({ legs, entry, quantity, spot, stop, target, trailing, net, trailingActive }: { legs: DisplayLeg[]; entry: number; quantity?: number;
  spot: { ltp: number; at: string; source?: string } | null; stop?: number; target?: number; trailing?: { activate_at: number; trail_by: number } | null; net: number | null; trailingActive: boolean }) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  const [hover, setHover] = useState<number | null>(null);
  const strikes = legs.map(leg => leg.strike);
  const padding = Math.max(200, Math.max(...strikes) - Math.min(...strikes));
  const spotValue = spot && Number.isFinite(spot.ltp) && spot.ltp > 0 ? spot.ltp : null;
  const spotFresh = spot && Date.now() - Date.parse(spot.at) <= 20_000 && Date.now() - Date.parse(spot.at) >= -5000;
  const low = Math.max(0, Math.min(...strikes, spotValue ?? Infinity) - padding);
  const high = Math.max(...strikes, spotValue ?? 0) + padding;
  const { payoff, breakevens, maxProfit, maxLoss } = payoffStats(legs, entry, quantity ?? 1);
  const spots = [...new Set([low, high, ...strikes, ...breakevens.filter(value => value >= low && value <= high), ...Array.from({ length: 81 }, (_, index) => low + (high - low) * index / 80)])].sort((left, right) => left - right);
  const values = spots.map(payoff);
  const levels = riskLevels(entry, quantity ?? 1, stop, target, trailing).map(level => trailingActive && level.name === 'Current stop' ? { ...level, name: 'Trailing stop' } : level);
  const maximum = Math.max(1, ...values.map(value => Math.abs(value)), ...levels.map(level => Math.abs(level.pnl))) * 1.18;
  const x = (spot: number) => 80 + (spot - low) / (high - low) * 640;
  const y = (value: number) => 132 - value / maximum * 98;
  const selected = hover ?? spotValue ?? (low + high) / 2;
  const tick = (value: number) => Math.round(value).toLocaleString('en-IN');
  return <div className="terminal-payoff">
    <div className="payoff-tabs" role="tablist" aria-label="Payoff display">
      <div className="payoff-tabs-group">
        <button role="tab" aria-selected={view === 'chart'} className={view === 'chart' ? 'active' : ''} onClick={() => setView('chart')}>Payoff chart</button>
        <button role="tab" aria-selected={view === 'table'} className={view === 'table' ? 'active' : ''} onClick={() => setView('table')}>Payoff table</button>
      </div>
      <span className="payoff-unit-note">At expiry | {quantity == null ? 'INR / unit' : `INR for ${quantity} units`}</span>
    </div>
    <div className="payoff-risk-summary" aria-label="Payoff risk levels">
      <span className="payoff-chip"><b>NIFTY spot</b> {spotValue == null ? 'Unavailable' : `${spotValue.toLocaleString('en-IN', { maximumFractionDigits: 2 })} (${spotFresh ? 'recent' : 'stale'})`}{spot && <small>{spot.source ? `${spot.source} · ` : ''}{fmtTime(spot.at)}</small>}</span>
      <span className="payoff-chip chip-profit"><b>Maximum profit</b> {maxProfit == null ? 'Unlimited' : money(maxProfit)}</span>
      <span className="payoff-chip chip-loss"><b>Maximum loss</b> {maxLoss == null ? 'Unlimited' : money(maxLoss)}</span>
      {levels.map(level => <span key={level.name} className="payoff-chip" style={{ borderLeftColor: level.color, borderLeftWidth: 3 }}><b>{level.name}</b> {money(level.pnl)} P&amp;L <small>premium {premiumDisplay(level.net)}</small></span>)}
      {trailing && <span className="payoff-chip"><b>Trailing distance</b> {money(trailing.trail_by)} net premium per unit; current server stop shown above</span>}
      {net != null && <span className="payoff-chip"><b>Current mark P&amp;L</b> {money((net - entry) * (quantity ?? 1))}</span>}
    </div>
    {view === 'chart' ? <div role="tabpanel" aria-label="Expiry payoff chart" className="payoff-chart-panel">
      <div className="payoff-legend">
        <span><i className="profit-key" />Profit at expiry</span>
        <span><i className="loss-key" />Loss at expiry</span>
        <small>Hover to inspect settlement P&amp;L</small>
      </div>
      <svg viewBox="0 0 850 290" role="img" aria-label="Expiry payoff by NIFTY settlement price" onPointerMove={event => { const rect = event.currentTarget.getBoundingClientRect(); const position = (event.clientX - rect.left) / rect.width * 850; setHover(Math.max(low, Math.min(high, low + (position - 80) / 640 * (high - low)))); }} onPointerLeave={() => setHover(null)}>
        <defs>
          <linearGradient id="payoffProfitGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--pass)" stopOpacity="0.25" />
            <stop offset="100%" stopColor="var(--pass)" stopOpacity="0.04" />
          </linearGradient>
          <linearGradient id="payoffLossGrad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="var(--fail)" stopOpacity="0.04" />
            <stop offset="100%" stopColor="var(--fail)" stopOpacity="0.25" />
          </linearGradient>
        </defs>
        {[-1, -0.5, 0, 0.5, 1].map(ratio => <g key={ratio}><line x1="80" x2="720" y1={y(maximum * ratio)} y2={y(maximum * ratio)} stroke="var(--border)" strokeDasharray={ratio === 0 ? '4 4' : undefined} /><text x="65" y={y(maximum * ratio) + 4} textAnchor="end">{tick(maximum * ratio)}</text></g>)}
        <path d={`M ${x(low)},132 ${spots.map((spot, index) => `L ${x(spot)},${Math.min(132, y(values[index]))}`).join(' ')} L ${x(high)},132 Z`} fill="url(#payoffProfitGrad)" />
        <path d={`M ${x(low)},132 ${spots.map((spot, index) => `L ${x(spot)},${Math.max(132, y(values[index]))}`).join(' ')} L ${x(high)},132 Z`} fill="url(#payoffLossGrad)" />
        {spots.slice(1).map((spot, index) => <line key={spot} x1={x(spots[index])} y1={y(values[index])} x2={x(spot)} y2={y(values[index + 1])} stroke={(values[index] + values[index + 1]) / 2 >= 0 ? 'var(--pass)' : 'var(--fail)'} strokeWidth="2.5" />)}
        {levels.map(level => <g key={level.name}><line x1="80" x2="720" y1={y(level.pnl)} y2={y(level.pnl)} stroke={level.color} strokeDasharray="5 5" opacity="0.8" /><text x="725" y={y(level.pnl) + 3} fill={level.color} fontWeight="600">{level.name}</text></g>)}
        {maxProfit != null && <text x="86" y={y(maxProfit) - 7} fill="var(--pass)" fontWeight="600">Max profit {money(maxProfit)}</text>}
        {maxLoss != null && <text x="86" y={y(-maxLoss) + 14} fill="var(--fail)" fontWeight="600">Max loss {money(maxLoss)}</text>}
        {spotValue != null && <g aria-label="Current NIFTY spot"><line x1={x(spotValue)} x2={x(spotValue)} y1="30" y2="230" stroke="var(--accent)" strokeWidth="1.75" strokeDasharray="4 3" /><text x={x(spotValue)} y="14" textAnchor="middle" fill="var(--accent)" fontWeight="700">Spot {tick(spotValue)}{spotFresh ? '' : ' (stale)'}</text><circle cx={x(spotValue)} cy={y(payoff(spotValue))} r="5" fill="var(--accent)" /><circle cx={x(spotValue)} cy={y(payoff(spotValue))} r="9" fill="var(--accent)" opacity="0.25" /></g>}
        {[0, 1, 2, 3, 4].map(index => <text key={index} x={80 + index * 160} y="257" textAnchor="middle">{tick(low + (high - low) * index / 4)}</text>)}
        {breakevens.filter(spot => spot >= low && spot <= high).map(spot => <g key={spot}><circle cx={x(spot)} cy="132" r="4.5" fill="var(--surface)" stroke="var(--accent)" strokeWidth="2" /><text x={x(spot)} y="22" textAnchor="middle" fill="var(--accent)" fontWeight="600">BE {tick(spot)}</text></g>)}
        <text x="400" y="282" textAnchor="middle">NIFTY settlement price</text><text transform="translate(18 132) rotate(-90)" textAnchor="middle">Profit / loss (INR)</text>
        {hover != null && <g><line x1={x(selected)} x2={x(selected)} y1="30" y2="230" stroke="var(--muted)" strokeDasharray="3 3" /><circle cx={x(selected)} cy={y(payoff(selected))} r="5" fill="var(--accent)" /></g>}
      </svg>
      <div className={`payoff-readout ${payoff(selected) >= 0 ? 'positive' : 'negative'}`}>
        <span className="payoff-spot-label">NIFTY {tick(selected)}</span>
        <span>Expiry P&amp;L</span>
        <strong>{money(payoff(selected))}</strong>
      </div>
    </div> : <div className="table-wrap" role="tabpanel" aria-label="Expiry payoff table"><table><thead><tr><th>NIFTY at expiry</th><th>Gross payoff</th></tr></thead><tbody>{[low, ...strikes, ...breakevens, high, ...(spotValue != null ? [spotValue] : [])].filter((spot, index, items) => items.indexOf(spot) === index).sort((left, right) => left - right).map(spot => <tr key={spot} className={spot === spotValue ? 'current-spot' : undefined}><td>{tick(spot)}{spot === spotValue ? ` (current spot${spotFresh ? '' : ', stale'})` : ''}</td><td className={payoff(spot) >= 0 ? 'positive' : 'negative'}>{money(payoff(spot))}</td></tr>)}</tbody></table></div>}
    <p className="payoff-disclaimer">Expiry payoff, not an intraday forecast. Dashed stop, target and trail lines are strategy P&L thresholds, not predicted NIFTY trigger prices. The current stop includes any server-recorded trailing adjustment. Excludes costs and earlier realised adjustments. Losses outside this range may be larger; stops do not guarantee execution.</p>
  </div>;
}
