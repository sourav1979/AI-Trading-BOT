// Trade history: closed LIVE and PAPER trades. One venue is shown at a time, with a compact KPI strip, a daily P&L chart
// (cumulative line plus a bar per trading day) and a trade table. Clicking a trade row opens its full entry and exit reasons.
// Dates are IST trading days; the Worker filters /api/trading/history by them.
import { Fragment, useState } from 'react';
import { api } from '../../api';
import { Empty, ErrorNotice, useApi } from '../common';
import './TradeHistoryTab.css';
import { LotSizing } from '../LotSizing';

type Num = number | null;
type Venue = 'LIVE' | 'PAPER';
interface DayPoint { day: string; trades: number; wins: number; losses: number; pnl: number; cumulative: number }
interface HistTrade {
  id: string; trade_no: string | null; venue: string; trade_type: string; opened_at: string; closed_at: string; pnl: number; charges: number | null; result: string | null; exit_reason: string | null;
  action: string | null; lots: number | null; entry_net: Num; exit_net: Num; direction: string | null; entry_reason: string | null; exit_note: string | null;
  margin_used?: Num; pnl_pct?: Num;
  sizing_json?: string | null;
}
interface HistStats {
  trades: number; wins: number; losses: number; scratches: number; winRate: Num; grossPnl: number; charges: number; netPnl: number; netPnlPct?: Num;
  avgProfit: Num; avgLoss: Num; maxProfit: Num; maxLoss: Num; profitFactor: Num; expectancy: Num; maxDrawdown: number;
  longestWinStreak: number; longestLossStreak: number; bestDay: { day: string; pnl: number } | null; worstDay: { day: string; pnl: number } | null;
  tradingDays: number; avgTradesPerDay: Num; avgHoldMinutes: Num;
}
interface Section { stats: HistStats; days: DayPoint[]; trades: HistTrade[] }
interface History { from: string | null; to: string | null; live: Section; paper: Section }

const inr = (v: Num | undefined, dp = 0) => (v === null || v === undefined ? '—' : `₹${v.toLocaleString('en-IN', { maximumFractionDigits: dp, minimumFractionDigits: dp })}`);
const num = (v: Num | undefined, suffix = '') => (v === null || v === undefined ? '—' : `${v.toLocaleString('en-IN', { maximumFractionDigits: 2 })}${suffix}`);
const pnlColor = (v: Num | undefined) => (v === null || v === undefined ? undefined : v > 0 ? 'var(--pass)' : v < 0 ? 'var(--fail)' : undefined);
const returnText = (v: Num | undefined) => v == null || !Number.isFinite(v) ? 'Unavailable' : `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
const hold = (m: Num) => (m === null ? '—' : m < 60 ? `${Math.round(m)}m` : `${Math.floor(m / 60)}h ${Math.round(m % 60)}m`);
const shortDay = (d: string) => new Date(`${d}T00:00:00+05:30`).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
const EXIT_LABEL: Record<string, string> = { TARGET: 'Target hit', STOP_LOSS: 'Stop loss', TRAILING_STOP: 'Trailing stop', SQUARE_OFF: 'Square-off 15:15', AI_EXIT: 'AI exit', MANUAL: 'Manual close' };

// IST calendar date (YYYY-MM-DD) for a Date, offset by the fixed IST +05:30.
const istDate = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const daysAgo = (n: number) => istDate(new Date(Date.now() - n * 86_400_000));

const PRESETS = [
  { id: 'today', label: 'Today', range: () => ({ from: istDate(new Date()), to: istDate(new Date()) }) },
  { id: '7d', label: '7 days', range: () => ({ from: daysAgo(6), to: istDate(new Date()) }) },
  { id: '30d', label: '30 days', range: () => ({ from: daysAgo(29), to: istDate(new Date()) }) },
  { id: 'all', label: 'All', range: () => ({ from: '', to: '' }) },
] as const;

// Stored timestamps are UTC; these show them in IST.
const parseStored = (iso: string) => new Date(iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`);
const istDateText = (iso: string) => parseStored(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short' });
const istTimeText = (iso: string) => parseStored(iso).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });

// Mathematical Catmull-Rom cubic Bezier path interpolation for smooth natural equity curves
function getCubicBezierPath(pts: { x: number; y: number }[]): string {
  if (!pts.length) return '';
  if (pts.length === 1) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  if (pts.length === 2) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)} L ${pts[1].x.toFixed(1)} ${pts[1].y.toFixed(1)}`;

  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)];
    const p1 = pts[i];
    const p2 = pts[i + 1];
    const p3 = pts[Math.min(pts.length - 1, i + 2)];

    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = p1.y + (p2.y - p0.y) / 6;
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = p2.y - (p3.y - p1.y) / 6;

    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

function getAreaPath(pts: { x: number; y: number }[], baselineY: number): string {
  if (!pts.length) return '';
  const curve = getCubicBezierPath(pts);
  const first = pts[0];
  const last = pts[pts.length - 1];
  return `${curve} L ${last.x.toFixed(1)} ${baselineY.toFixed(1)} L ${first.x.toFixed(1)} ${baselineY.toFixed(1)} Z`;
}

function formatYTick(v: number): string {
  if (Math.abs(v) < 1e-4) return '₹0';
  const sign = v < 0 ? '−' : '+';
  return `${sign}₹${Math.abs(v).toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
}

// Daily P&L and cumulative equity with the high-water mark. Hover a point to read that trading day.
function PnlChart({ days }: { days: DayPoint[] }) {
  const [mode, setMode] = useState<'combined' | 'cumulative' | 'daily'>('combined');
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);

  if (!days.length) return <Empty title="No closed trades in this range" />;

  const svgWidth = 850;
  const svgHeight = 230;
  const leftPad = 65;
  const rightPad = 75;
  const topPad = 16;
  const bottomPad = 30;
  const plotWidth = svgWidth - leftPad - rightPad;
  const plotHeight = svgHeight - topPad - bottomPad;

  const allPnl = days.map(d => d.pnl);
  const allCum = days.map(d => d.cumulative);
  const minVal = Math.min(0, ...allPnl, ...allCum);
  const maxVal = Math.max(0, ...allPnl, ...allCum);
  const rawRange = maxVal - minVal || 2000;
  const padding = rawRange * 0.16;
  const yMin = minVal - padding;
  const yMax = maxVal + padding;
  const range = yMax - yMin;

  const scaleY = (v: number) => topPad + plotHeight - ((v - yMin) / range) * plotHeight;
  const scaleX = (i: number) => (days.length === 1 ? leftPad + plotWidth / 2 : leftPad + (i / (days.length - 1)) * plotWidth);
  const zeroY = scaleY(0);

  const points = days.map((d, i) => ({ x: scaleX(i), y: scaleY(d.cumulative), day: d }));
  const barWidth = Math.min(32, Math.max(8, (plotWidth / Math.max(1, days.length)) * 0.44));

  // High-water mark (running peak)
  let peakVal = days[0].cumulative;
  const peakPoints = days.map((d, i) => {
    peakVal = Math.max(peakVal, d.cumulative);
    return { x: scaleX(i), y: scaleY(peakVal), peak: peakVal };
  });

  const curvePath = getCubicBezierPath(points);
  const areaPath = getAreaPath(points, zeroY);
  const peakLinePath = peakPoints.map((p, i) => (i === 0 ? `M ${p.x.toFixed(1)} ${p.y.toFixed(1)}` : `H ${p.x.toFixed(1)} V ${p.y.toFixed(1)}`)).join(' ');

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map(r => {
    const val = yMin + range * r;
    return { val, y: scaleY(val) };
  });

  const activeIdx = hoverIndex ?? days.length - 1;
  const activeDay = days[activeIdx];
  const activePoint = points[activeIdx];
  const activePeak = peakPoints[activeIdx]?.peak ?? activeDay.cumulative;
  const activeDrawdown = activeDay.cumulative - activePeak;

  const totalCumPnl = days[days.length - 1].cumulative;
  const winDays = days.filter(d => d.pnl > 0).length;
  const lossDays = days.filter(d => d.pnl < 0).length;
  const bestDayPnl = Math.max(...days.map(d => d.pnl));
  const maxDrawdownPeriod = Math.min(0, ...days.map((d, i) => d.cumulative - peakPoints[i].peak));

  const handlePointer = (event: React.PointerEvent<SVGSVGElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    const relX = ((event.clientX - rect.left) / rect.width) * svgWidth;
    let closestIdx = 0;
    let closestDist = Infinity;
    points.forEach((p, idx) => {
      const dist = Math.abs(p.x - relX);
      if (dist < closestDist) {
        closestDist = dist;
        closestIdx = idx;
      }
    });
    setHoverIndex(closestIdx);
  };

  return (
    <div className="performance-chart-card">
      <div className="perf-header">
        <div className="perf-title-cluster">
          <div className="perf-primary-title"><h3>Daily P&amp;L</h3></div>
        </div>
        <div className="perf-controls">
          <div className="segmented-pill-group" role="tablist" aria-label="Chart view mode">
            <button role="tab" aria-selected={mode === 'combined'} className={mode === 'combined' ? 'active' : ''} onClick={() => setMode('combined')}>Combined</button>
            <button role="tab" aria-selected={mode === 'cumulative'} className={mode === 'cumulative' ? 'active' : ''} onClick={() => setMode('cumulative')}>Equity</button>
            <button role="tab" aria-selected={mode === 'daily'} className={mode === 'daily' ? 'active' : ''} onClick={() => setMode('daily')}>Daily</button>
          </div>
        </div>
      </div>

      <div className="perf-hud-banner">
        <div className="hud-cell">
          <span className="hud-kicker">{hoverIndex !== null ? 'Day' : 'Period'}</span>
          <strong className="hud-main">{hoverIndex !== null ? shortDay(activeDay.day) : `${days.length} trading days`}</strong>
        </div>
        <div className={`hud-cell ${activeDay.pnl >= 0 ? 'positive' : 'negative'}`}>
          <span className="hud-kicker">{hoverIndex !== null ? 'Day P&L' : 'Win / loss days'}</span>
          <strong className="hud-main">{hoverIndex !== null ? inr(activeDay.pnl) : `${winDays}W · ${lossDays}L`}</strong>
          <span className="hud-sub">{hoverIndex !== null ? `${activeDay.trades} trade(s) · ${activeDay.wins}W / ${activeDay.losses}L` : `Best day ${inr(bestDayPnl)}`}</span>
        </div>
        <div className={`hud-cell ${(hoverIndex !== null ? activeDay.cumulative : totalCumPnl) >= 0 ? 'positive' : 'negative'}`}>
          <span className="hud-kicker">{hoverIndex !== null ? 'Cumulative' : 'Net cumulative'}</span>
          <strong className="hud-main">{inr(hoverIndex !== null ? activeDay.cumulative : totalCumPnl)}</strong>
          <span className="hud-sub">{hoverIndex !== null ? (activeDrawdown === 0 ? 'At all-time high' : `DD ${inr(activeDrawdown)}`) : `Max DD ${inr(maxDrawdownPeriod)}`}</span>
        </div>
        <div className="hud-cell">
          <span className="hud-kicker">High-water mark</span>
          <strong className="hud-main mono">{inr(activePeak)}</strong>
          <span className="hud-sub">{activeDrawdown === 0 ? 'Peak level' : `${((activeDrawdown / Math.abs(activePeak || 1)) * 100).toFixed(1)}% to recover`}</span>
        </div>
      </div>

      <div className="perf-svg-wrapper">
        <svg
          viewBox={`0 0 ${svgWidth} ${svgHeight}`}
          role="img"
          aria-label="Cumulative P&L curve with daily P&L bars"
          className="perf-svg"
          onPointerMove={handlePointer}
          onPointerLeave={() => setHoverIndex(null)}
        >
          <defs>
            <filter id="neonGlow" x="-20%" y="-20%" width="140%" height="140%">
              <feDropShadow dx="0" dy="2" stdDeviation="3" floodColor="var(--accent)" floodOpacity="0.35" />
            </filter>
            <linearGradient id="equityProfitGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--pass)" stopOpacity="0.32" />
              <stop offset="100%" stopColor="var(--pass)" stopOpacity="0.02" />
            </linearGradient>
            <linearGradient id="equityLossGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--fail)" stopOpacity="0.02" />
              <stop offset="100%" stopColor="var(--fail)" stopOpacity="0.32" />
            </linearGradient>
            <linearGradient id="barWinGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#10b981" stopOpacity="0.95" />
              <stop offset="100%" stopColor="#059669" stopOpacity="0.75" />
            </linearGradient>
            <linearGradient id="barLossGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#f43f5e" stopOpacity="0.75" />
              <stop offset="100%" stopColor="#e11d48" stopOpacity="0.95" />
            </linearGradient>
            <clipPath id="clipAboveZero">
              <rect x="0" y="0" width={svgWidth} height={Math.max(0, zeroY)} />
            </clipPath>
            <clipPath id="clipBelowZero">
              <rect x="0" y={Math.max(0, zeroY)} width={svgWidth} height={Math.max(0, svgHeight - zeroY)} />
            </clipPath>
          </defs>

          {yTicks.map((t, idx) => (
            <g key={idx}>
              <line
                x1={leftPad}
                x2={svgWidth - rightPad}
                y1={t.y}
                y2={t.y}
                stroke="var(--border)"
                strokeDasharray={Math.abs(t.val) < 1e-4 ? undefined : '3 3'}
                strokeOpacity={Math.abs(t.val) < 1e-4 ? 0.9 : 0.4}
                strokeWidth={Math.abs(t.val) < 1e-4 ? 1.5 : 1}
              />
              <text
                x={svgWidth - rightPad + 8}
                y={t.y + 3.5}
                fill={Math.abs(t.val) < 1e-4 ? 'var(--text)' : 'var(--muted)'}
                fontSize="10"
                fontFamily="var(--font-data)"
                fontWeight={Math.abs(t.val) < 1e-4 ? '700' : '400'}
              >
                {formatYTick(t.val)}
              </text>
            </g>
          ))}

          <line x1={leftPad} x2={svgWidth - rightPad} y1={zeroY} y2={zeroY} stroke="var(--muted)" strokeWidth="1.25" strokeDasharray="4 2" opacity="0.6" />

          {mode !== 'cumulative' && (
            <g className="daily-bars-group">
              {days.map((d, i) => {
                const xPos = points[i].x;
                const pnl = d.pnl;
                const barY = Math.min(zeroY, scaleY(pnl));
                const bHeight = Math.max(3, Math.abs(zeroY - scaleY(pnl)));
                const isHover = hoverIndex === i;

                return (
                  <g key={d.day}>
                    <rect
                      x={xPos - barWidth / 2}
                      y={barY}
                      width={barWidth}
                      height={bHeight}
                      rx={Math.min(4, barWidth / 3)}
                      ry={Math.min(4, barWidth / 3)}
                      fill={pnl >= 0 ? 'url(#barWinGrad)' : 'url(#barLossGrad)'}
                      stroke={pnl >= 0 ? 'var(--pass)' : 'var(--fail)'}
                      strokeWidth={isHover ? 1.5 : 0.75}
                      fillOpacity={isHover ? 1 : 0.82}
                      style={{ transition: 'all 0.15s ease' }}
                    />
                    <circle cx={xPos} cy={scaleY(pnl)} r={isHover ? 3 : 2} fill={pnl >= 0 ? '#10b981' : '#f43f5e'} />
                  </g>
                );
              })}
            </g>
          )}

          {mode !== 'daily' && (
            <g className="cumulative-area-group">
              <path d={areaPath} fill="url(#equityProfitGrad)" clipPath="url(#clipAboveZero)" />
              <path d={areaPath} fill="url(#equityLossGrad)" clipPath="url(#clipBelowZero)" />
              <path d={peakLinePath} fill="none" stroke="#f59e0b" strokeWidth="1.5" strokeDasharray="4 4" opacity="0.65" />
              <path d={curvePath} fill="none" stroke="var(--accent)" strokeWidth="2.75" strokeLinecap="round" strokeLinejoin="round" filter="url(#neonGlow)" />
              {points.map((p, idx) => (
                <circle
                  key={idx}
                  cx={p.x}
                  cy={p.y}
                  r={hoverIndex === idx ? 5.5 : 3}
                  fill="var(--surface)"
                  stroke="var(--accent)"
                  strokeWidth={hoverIndex === idx ? 2.5 : 1.75}
                  style={{ transition: 'all 0.15s ease' }}
                />
              ))}
            </g>
          )}

          {points.map((p, idx) => {
            const skipLabel = days.length > 12 && idx % Math.ceil(days.length / 10) !== 0 && idx !== days.length - 1;
            const isSelected = hoverIndex === idx;

            return (
              <g key={idx}>
                <line
                  x1={p.x}
                  x2={p.x}
                  y1={svgHeight - bottomPad}
                  y2={svgHeight - bottomPad + 4}
                  stroke={isSelected ? 'var(--accent)' : 'var(--border)'}
                  strokeWidth={isSelected ? 1.5 : 1}
                />
                {!skipLabel && (
                  <text
                    x={p.x}
                    y={svgHeight - bottomPad + 15}
                    textAnchor="middle"
                    fill={isSelected ? 'var(--text)' : 'var(--muted)'}
                    fontSize={isSelected ? '11' : '10'}
                    fontWeight={isSelected ? '700' : '500'}
                    fontFamily="var(--font-ui)"
                  >
                    {shortDay(days[idx].day)}
                  </text>
                )}
              </g>
            );
          })}

          {hoverIndex !== null && (
            <g className="crosshair-anchor">
              <line x1={activePoint.x} x2={activePoint.x} y1={topPad} y2={svgHeight - bottomPad} stroke="var(--muted)" strokeWidth="1.25" strokeDasharray="3 3" opacity="0.8" />
              <circle cx={activePoint.x} cy={activePoint.y} r="9" fill="var(--accent)" opacity="0.2" />
              <circle cx={activePoint.x} cy={activePoint.y} r="5" fill="var(--accent)" stroke="var(--surface)" strokeWidth="1.5" />
            </g>
          )}
        </svg>
      </div>
    </div>
  );
}

// Compact stats for one venue: a KPI strip, then a single line of secondary figures.
function VenueStats({ s }: { s: HistStats }) {
  const kpis: { label: string; value: string; sub?: string; color?: string }[] = [
    { label: 'Trades', value: String(s.trades), sub: `${s.wins}W · ${s.losses}L${s.scratches ? ` · ${s.scratches} flat` : ''}` },
    { label: 'Win rate', value: num(s.winRate, '%') },
    { label: 'Net P&L', value: inr(s.netPnl), color: pnlColor(s.netPnl), sub: `gross ${inr(s.grossPnl)}` },
    { label: 'Net P&L %', value: returnText(s.netPnlPct), color: pnlColor(s.netPnlPct), sub: 'on total trade margins' },
    { label: 'Charges', value: inr(s.charges) },
    { label: 'Profit factor', value: num(s.profitFactor), sub: 'won ÷ lost' },
    { label: 'Expectancy', value: inr(s.expectancy), sub: 'per trade', color: pnlColor(s.expectancy) },
    { label: 'Avg win', value: inr(s.avgProfit), color: 'var(--pass)', sub: `max ${inr(s.maxProfit)}` },
    { label: 'Avg loss', value: inr(s.avgLoss), color: 'var(--fail)', sub: `max ${inr(s.maxLoss)}` },
    { label: 'Max drawdown', value: inr(s.maxDrawdown), color: s.maxDrawdown > 0 ? 'var(--fail)' : undefined },
  ];
  return (
    <>
      <div className="th-kpis">
        {kpis.map(k => (
          <div className="th-kpi" key={k.label}>
            <span className="th-kpi-label">{k.label}</span>
            <span className="th-kpi-value" style={{ color: k.color }}>{k.value}</span>
            {k.sub && <span className="th-kpi-sub">{k.sub}</span>}
          </div>
        ))}
      </div>
      <div className="th-foot">
        <span>Trading days <b>{s.tradingDays}</b></span>
        <span>Trades/day <b>{num(s.avgTradesPerDay)}</b></span>
        <span>Avg hold <b>{hold(s.avgHoldMinutes)}</b></span>
        <span>Win streak <b>{s.longestWinStreak}</b></span>
        <span>Loss streak <b>{s.longestLossStreak}</b></span>
        <span>Best day <b style={{ color: 'var(--pass)' }}>{s.bestDay ? `${inr(s.bestDay.pnl)} · ${shortDay(s.bestDay.day)}` : '—'}</b></span>
        <span>Worst day <b style={{ color: 'var(--fail)' }}>{s.worstDay ? `${inr(s.worstDay.pnl)} · ${shortDay(s.worstDay.day)}` : '—'}</b></span>
      </div>
    </>
  );
}

// Trade table. Each row is one line; clicking it opens the full entry rationale, exit note and figures.
function TradesTable({ trades, venue }: { trades: HistTrade[]; venue: Venue }) {
  const [openId, setOpenId] = useState<string | null>(null);
  if (!trades.length) return <div className="th-empty">No {venue.toLowerCase()} trades in this range</div>;

  const toggle = (id: string) => setOpenId(cur => (cur === id ? null : id));
  return (
    <div className="th-table-wrap">
      <table className="th-table">
        <thead>
          <tr>
            <th>Trade</th><th>Type</th><th>Entry</th><th>Entry reason</th><th>Exit</th><th>Exit reason</th>
            <th className="num">Held</th><th>Result</th><th className="num" title="Net P&L after charges; percentage = net P&L / margin used × 100">P&amp;L / %</th><th className="num">Charges</th>
          </tr>
        </thead>
        <tbody>
          {trades.map(t => {
            const open = openId === t.id;
            const dir = t.direction?.toUpperCase();
            const exitLabel = t.exit_reason ? (EXIT_LABEL[t.exit_reason] ?? t.exit_reason.replace(/_/g, ' ')) : '—';
            const exitNote = t.exit_reason === 'AI_EXIT' && t.exit_note ? t.exit_note.replace(/^EXIT:\s*/, '') : null;
            const result = t.result?.toUpperCase();
            return (
              <Fragment key={t.id}>
                <tr
                  className={`th-row${open ? ' open' : ''}`}
                  onClick={() => toggle(t.id)}
                  onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(t.id); } }}
                  tabIndex={0}
                  aria-expanded={open}
                >
                  <td>
                    <span className="th-chev">▶</span>
                    <span>{t.trade_no ?? t.id.slice(0, 8)}</span>
                    <span className="th-sub" style={{ display: 'inline', marginLeft: 6 }}>{t.action ? t.action.replace(/_/g, ' ') : ''}</span>
                  </td>
                  <td>{t.trade_type}</td>
                  <td>{istDateText(t.opened_at)}<span className="th-time">{istTimeText(t.opened_at)}</span></td>
                  <td>
                    <span className="th-clip" title={t.entry_reason ?? undefined} style={{ display: 'flex', alignItems: 'center' }}>
                      {dir && <span className={`th-dir${dir === 'BULLISH' ? ' bull' : dir === 'BEARISH' ? ' bear' : ''}`}>{dir}</span>}
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{t.entry_reason ?? '—'}</span>
                    </span>
                  </td>
                  <td>{istDateText(t.closed_at)}<span className="th-time">{istTimeText(t.closed_at)}</span></td>
                  <td>
                    <span className="th-clip exit" title={exitNote ?? undefined}>{exitLabel}</span>
                  </td>
                  <td className="num">{hold((Date.parse(t.closed_at) - Date.parse(t.opened_at)) / 60_000)}</td>
                  <td><span className={`th-result${result === 'WIN' ? ' win' : result === 'LOSS' ? ' loss' : ''}`}>{result ?? '—'}</span></td>
                  <td className="num" style={{ color: pnlColor(t.pnl), fontWeight: 650 }}>
                    {inr(t.pnl)}
                    <span className="th-pnl-pct" title="Net P&L divided by margin used × 100">{returnText(t.pnl_pct)}</span>
                  </td>
                  <td className="num">{inr(t.charges)}</td>
                </tr>
                {open && (
                  <tr className="th-detail">
                    <td colSpan={10}>
                      <div className="th-detail-grid">
                        <div className="wide">
                          <h4>Entry reason</h4>
                          <p>{t.entry_reason ?? 'No rationale recorded for this trade.'}</p>
                        </div>
                        <div className="wide">
                          <h4>Exit reason</h4>
                          <p>{exitLabel}{exitNote ? `: ${exitNote}` : ''}</p>
                        </div>
                        <div>
                          <h4>Position</h4>
                          <p>{t.action ? t.action.replace(/_/g, ' ') : '—'} · {t.lots ?? '—'} lot(s)</p>
                          <p className="th-sub">Premium {num(t.entry_net)} → {num(t.exit_net)}</p>
                        </div>
                        <div>
                          <h4>Result</h4>
                          <p>Net {inr(t.pnl)} · charges {inr(t.charges)}</p>
                          <p>Return {returnText(t.pnl_pct)} · margin used {inr(t.margin_used)}</p>
                          <LotSizing data={t.sizing_json} />
                          <p className="th-sub">{istDateText(t.opened_at)} {istTimeText(t.opened_at)} → {istDateText(t.closed_at)} {istTimeText(t.closed_at)}</p>
                        </div>
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function TradeHistoryTab() {
  const [preset, setPreset] = useState<(typeof PRESETS)[number]['id'] | 'custom'>('30d');
  const initial = PRESETS.find(p => p.id === '30d')!.range();
  const [from, setFrom] = useState(initial.from);
  const [to, setTo] = useState(initial.to);
  const [venue, setVenue] = useState<Venue>('PAPER');
  const query = from || to ? `?${new URLSearchParams({ ...(from ? { from } : {}), ...(to ? { to } : {}) })}` : '';
  const { data, error, loading } = useApi(() => api.get<History>(`/trading/history${query}`), [query]);

  const choose = (id: (typeof PRESETS)[number]['id']) => {
    const r = PRESETS.find(p => p.id === id)!.range();
    setPreset(id); setFrom(r.from); setTo(r.to);
  };
  const custom = (next: { from?: string; to?: string }) => {
    setPreset('custom');
    if (next.from !== undefined) setFrom(next.from);
    if (next.to !== undefined) setTo(next.to);
  };
  const badRange = !!from && !!to && from > to;
  const section = data ? (venue === 'PAPER' ? data.paper : data.live) : null;

  return (
    <div className="th-page">
      <div className="card th-toolbar">
        <div className="th-title">Trade history<span>IST trading days</span></div>
        <div className="th-range">
          <div className="segmented-pill-group" role="tablist" aria-label="Date range">
            {PRESETS.map(p => (
              <button key={p.id} role="tab" aria-selected={preset === p.id} className={preset === p.id ? 'active' : ''} onClick={() => choose(p.id)}>{p.label}</button>
            ))}
          </div>
          <label>From <input type="date" value={from} onChange={e => custom({ from: e.target.value })} aria-label="From date" /></label>
          <label>To <input type="date" value={to} onChange={e => custom({ to: e.target.value })} aria-label="To date" /></label>
        </div>
      </div>
      {badRange && <p className="notice fail" role="alert">The From date must be on or before the To date.</p>}
      <ErrorNotice error={error} />
      {loading && !data && <p className="muted small">Loading trade history…</p>}

      {data && !badRange && section && (
        <>
          <div className="th-venue-row">
            <div className="segmented-pill-group" role="tablist" aria-label="Venue">
              {(['PAPER', 'LIVE'] as Venue[]).map(v => {
                const count = v === 'PAPER' ? data.paper.stats.trades : data.live.stats.trades;
                return (
                  <button key={v} role="tab" aria-selected={venue === v} className={venue === v ? 'active' : ''} onClick={() => setVenue(v)}>
                    {v === 'PAPER' ? 'Paper' : 'Live'}<span className="th-count">{count}</span>
                  </button>
                );
              })}
            </div>
            <span className="th-venue-note">{venue === 'PAPER' ? 'Simulated trades' : 'Real-money trades'} · click a trade for its reasons</span>
          </div>

          <VenueStats s={section.stats} />

          <div className="card th-chart">
            <PnlChart days={section.days} />
          </div>

          <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
            <div className="th-table-head">
              <h2>{venue === 'PAPER' ? 'Paper' : 'Live'} trades</h2>
              <span>{section.trades.length} shown</span>
            </div>
            <TradesTable trades={section.trades} venue={venue} />
          </div>
        </>
      )}
    </div>
  );
}
