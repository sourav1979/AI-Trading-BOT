// NIFTY candlestick chart for Live Analysis: candles from the broker feed (Angel One) via /api/analysis/chart, with
// EMA 20/50, Bollinger Bands, SuperTrend, session VWAP and volume on the price pane and RSI / MACD panes below.
// Times on the axis are IST (the Worker encodes the IST wall clock as UTC seconds).
import { Component, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import {
  CandlestickSeries, ColorType, CrosshairMode, HistogramSeries, LineSeries, LineStyle, createChart,
  type IChartApi, type ISeriesApi, type MouseEventParams, type UTCTimestamp,
} from 'lightweight-charts';
import { api } from '../api';

type Num = number | null;
const TFS = ['5m', '15m', '30m', '1h', '1D', '1W', '1M', '3M', '6M', '1Y', '5Y'] as const;
type Tf = typeof TFS[number];
const INTRADAY: Tf[] = ['5m', '15m', '30m', '1h'];

interface Summary { trend?: string; rsi14?: Num; macdHist?: Num; bollingerPctB?: Num; changePct?: Num; windowHigh?: Num; windowLow?: Num; superTrend?: { direction: string; value: Num } | null; unavailable?: string }
interface Tick { ltp: number; receivedAt: string; ageSec: number; minute: { t: number; ts: string; open: number; high: number; low: number; close: number } | null; day: { open: Num; high: Num; low: Num; prevClose: Num } | null }
type Candle = ChartResp['bars'][number];
interface ChartResp {
  tf: Tf; label: string; interval: string; intraday: boolean; lastCandle: string | null; source: string; live: { ltp: number; receivedAt: string; ageSec: number } | null;
  bars: { t: number; o: number; h: number; l: number; c: number; v: Num }[];
  ind: { ema20: Num[]; ema50: Num[]; bbUpper: Num[]; bbMid: Num[]; bbLower: Num[]; superTrend: ({ v: number; d: 1 | -1 } | null)[]; vwap: Num[] | null; rsi: Num[]; macd: Num[]; macdSignal: Num[]; macdHist: Num[] };
  summary: Summary;
}

const LAYERS = { ema: 'EMA 20/50', bb: 'Bollinger', st: 'SuperTrend', vwap: 'VWAP', vol: 'Volume', rsi: 'RSI', macd: 'MACD' } as const;
type Layer = keyof typeof LAYERS;
const DEFAULT_LAYERS: Record<Layer, boolean> = { ema: true, bb: false, st: true, vwap: true, vol: true, rsi: true, macd: true };

const store = {
  get<T>(k: string, d: T): T { try { const v = localStorage.getItem(k); return v ? { ...d, ...JSON.parse(v) } : d; } catch { return d; } },
  getStr(k: string, d: string) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k: string, v: unknown) { try { localStorage.setItem(k, typeof v === 'string' ? v : JSON.stringify(v)); } catch { /* storage unavailable */ } },
};

function palette() {
  const css = getComputedStyle(document.documentElement);
  const v = (n: string, d: string) => css.getPropertyValue(n).trim() || d;
  return { text: v('--muted', '#5d6877'), border: v('--border', '#dde1e7'), surface: v('--surface', '#fff'), up: v('--pass', '#15803d'), down: v('--fail', '#b91c1c'), accent: v('--accent', '#0f766e') };
}
const EMA20 = '#2563eb', EMA50 = '#d97706', BB = '#8b5cf6', VWAP = '#db2777';

const fmt = (v: Num | undefined, dp = 2) => (v === null || v === undefined ? '—' : v.toLocaleString('en-IN', { maximumFractionDigits: dp }));
const line = (ts: number[], vals: Num[]) => ts.flatMap((t, i) => (vals[i] === null ? [] : [{ time: t as UTCTimestamp, value: vals[i]! }]));

// Bars strictly ascending by time (the library rejects duplicates or out-of-order points), indicators kept aligned.
function clean(d: ChartResp): ChartResp {
  const keep = d.bars.map((b, i) => i === 0 || b.t > d.bars[i - 1].t);
  if (keep.every(Boolean)) return d;
  const f = <T,>(a: T[]) => a.filter((_, i) => keep[i]);
  const ind = Object.fromEntries(Object.entries(d.ind).map(([k, v]) => [k, v ? f(v as unknown[]) : v])) as unknown as ChartResp['ind'];
  return { ...d, bars: f(d.bars), ind };
}

function draw(c: IChartApi, data: ChartResp, layers: Record<Layer, boolean>, p: ReturnType<typeof palette>): ISeriesApi<'Candlestick'> {
  const ts = data.bars.map(b => b.t);
  const lineOpts = { lineWidth: 1 as const, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false };

  const candles = c.addSeries(CandlestickSeries, { upColor: p.up, downColor: p.down, wickUpColor: p.up, wickDownColor: p.down, borderVisible: false });
  candles.setData(data.bars.map(b => ({ time: b.t as UTCTimestamp, open: b.o, high: b.h, low: b.l, close: b.c })));
  if (layers.vol && data.bars.some(b => b.v)) {
    const vol = c.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, priceLineVisible: false, lastValueVisible: false });
    vol.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    vol.setData(data.bars.flatMap(b => (b.v ? [{ time: b.t as UTCTimestamp, value: b.v, color: (b.c >= b.o ? p.up : p.down) + '55' }] : [])));
  }
  if (layers.ema) {
    c.addSeries(LineSeries, { ...lineOpts, color: EMA20, title: 'EMA20' }).setData(line(ts, data.ind.ema20));
    c.addSeries(LineSeries, { ...lineOpts, color: EMA50, title: 'EMA50' }).setData(line(ts, data.ind.ema50));
  }
  if (layers.bb) {
    for (const [vals, style] of [[data.ind.bbUpper, LineStyle.Solid], [data.ind.bbMid, LineStyle.Dotted], [data.ind.bbLower, LineStyle.Solid]] as const)
      c.addSeries(LineSeries, { ...lineOpts, color: BB, lineStyle: style }).setData(line(ts, vals));
  }
  if (layers.st) {
    c.addSeries(LineSeries, { ...lineOpts, lineWidth: 2, title: 'ST' })
      .setData(ts.flatMap((t, i) => { const s = data.ind.superTrend[i]; return s ? [{ time: t as UTCTimestamp, value: s.v, color: s.d === 1 ? p.up : p.down }] : []; }));
  }
  if (layers.vwap && data.ind.vwap) c.addSeries(LineSeries, { ...lineOpts, color: VWAP, lineStyle: LineStyle.Dashed, title: 'VWAP' }).setData(line(ts, data.ind.vwap));

  let pane = 1;
  if (layers.rsi) {
    const r = c.addSeries(LineSeries, { ...lineOpts, color: p.accent, title: 'RSI 14', lastValueVisible: true }, pane);
    r.setData(line(ts, data.ind.rsi));
    r.createPriceLine({ price: 70, color: p.down, lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: false });
    r.createPriceLine({ price: 30, color: p.up, lineStyle: LineStyle.Dashed, lineWidth: 1, axisLabelVisible: false });
    pane++;
  }
  if (layers.macd) {
    c.addSeries(HistogramSeries, { priceLineVisible: false, lastValueVisible: false }, pane)
      .setData(ts.flatMap((t, i) => { const h = data.ind.macdHist[i]; return h === null ? [] : [{ time: t as UTCTimestamp, value: h, color: (h >= 0 ? p.up : p.down) + '99' }]; }));
    c.addSeries(LineSeries, { ...lineOpts, color: EMA20, title: 'MACD' }, pane).setData(line(ts, data.ind.macd));
    c.addSeries(LineSeries, { ...lineOpts, color: EMA50, title: 'Signal' }, pane).setData(line(ts, data.ind.macdSignal));
  }
  c.panes().slice(1).forEach(pn => pn.setHeight(80));
  c.timeScale().fitContent();
  return candles;
}

const MINUTES: Partial<Record<Tf, number>> = { '5m': 5, '15m': 15, '30m': 30, '1h': 60 };
// Whether chart time `t` (IST wall clock as UTC seconds) falls in the candle that starts at `barT` on this timeframe.
function sameCandle(tf: Tf, barT: number, t: number) {
  const m = MINUTES[tf];
  if (m) return Math.floor(barT / (m * 60)) === Math.floor(t / (m * 60));
  if (tf === '1W' || tf === '5Y') return t >= barT && t - barT < 7 * 86400;
  if (tf === '1M') { const a = new Date(barT * 1000), b = new Date(t * 1000); return a.getUTCFullYear() === b.getUTCFullYear() && a.getUTCMonth() === b.getUTCMonth(); }
  return Math.floor(barT / 86400) === Math.floor(t / 86400);
}

export function NiftyChart({ live }: { live: boolean }) {
  const [tf, setTf] = useState<Tf>(() => (TFS as readonly string[]).includes(store.getStr('atb.chart.tf', '15m')) ? store.getStr('atb.chart.tf', '15m') as Tf : '15m');
  const [layers, setLayers] = useState(() => store.get('atb.chart.layers', DEFAULT_LAYERS));
  const [data, setData] = useState<ChartResp | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hover, setHover] = useState<number | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const [theme, setTheme] = useState(0);
  const [drawError, setDrawError] = useState<string | null>(null);
  const [tick, setTick] = useState<Tick | null>(null);
  const [liveBar, setLiveBar] = useState<Candle | null>(null);
  const candleRef = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const lastRef = useRef<Candle | null>(null);

  const load = useCallback(async () => {
    try {
      const d = clean(await api.get<ChartResp>(`/analysis/chart?tf=${tf}`));
      lastRef.current = d.bars.at(-1) ?? null;
      setLiveBar(null);
      setData(d); setError(null);
    } catch (e) { setError((e as Error).message); }
  }, [tf]);
  useEffect(() => { setData(null); load(); }, [load]);
  // While the market is open: the indicators are recomputed every minute (intraday views) or 5 minutes (longer views)…
  useEffect(() => {
    if (!live) return;
    const id = setInterval(() => { if (!document.hidden) load(); }, INTRADAY.includes(tf) ? 60_000 : 300_000);
    return () => clearInterval(id);
  }, [live, tf, load]);
  // …and the last candle follows the live tick every 3 s; a tick in a new candle period reloads the chart.
  useEffect(() => {
    if (!live || !data) return;
    let busy = false;
    const id = setInterval(async () => {
      if (document.hidden || busy) return;
      busy = true;
      try {
        const { tick: t } = await api.get<{ tick: Tick | null }>('/analysis/tick');
        setTick(t);
        const last = lastRef.current;
        if (!t?.minute || !last || !candleRef.current) return;
        if (!sameCandle(tf, last.t, t.minute.t)) { if (t.minute.t > last.t) load(); return; }
        const hi = MINUTES[tf] ? t.minute.high : Math.max(t.day?.high ?? t.ltp, t.ltp);
        const lo = MINUTES[tf] ? t.minute.low : Math.min(t.day?.low ?? t.ltp, t.ltp);
        const nb: Candle = { ...last, h: Math.max(last.h, hi, t.ltp), l: Math.min(last.l, lo, t.ltp), c: t.ltp };
        lastRef.current = nb;
        candleRef.current.update({ time: nb.t as UTCTimestamp, open: nb.o, high: nb.h, low: nb.l, close: nb.c });
        setLiveBar(nb);
      } catch { /* next poll retries */ } finally { busy = false; }
    }, 3000);
    return () => clearInterval(id);
  }, [live, data, tf, load]);

  // Redraw when the theme changes (dark mode media query or the app's data-theme switch).
  useEffect(() => {
    const bump = () => setTheme(t => t + 1);
    const mo = new MutationObserver(bump);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    mq.addEventListener('change', bump);
    return () => { mo.disconnect(); mq.removeEventListener('change', bump); };
  }, []);

  // The chart is rebuilt on every data / layer / theme change: updating it in place breaks the pane layout
  // (lightweight-charts drops a pane as soon as its last series is removed, renumbering the others).
  useEffect(() => {
    if (!host.current || !data) return;
    const p = palette();
    const c = createChart(host.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: p.surface }, textColor: p.text, fontSize: 11, panes: { separatorColor: p.border, enableResize: false } },
      grid: { vertLines: { color: p.border + '66' }, horzLines: { color: p.border + '66' } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: p.border },
      timeScale: { borderColor: p.border, timeVisible: true, secondsVisible: false, rightOffset: 4 },
      localization: { locale: 'en-IN' },
    });
    const move = (e: MouseEventParams) => setHover(typeof e.time === 'number' ? e.time : null);
    c.subscribeCrosshairMove(move);
    try {
      candleRef.current = draw(c, data, layers, p);
      if (lastRef.current && lastRef.current.t === data.bars.at(-1)?.t) {
        const b = lastRef.current;
        candleRef.current.update({ time: b.t as UTCTimestamp, open: b.o, high: b.h, low: b.l, close: b.c });
      }
      setDrawError(null);
    } catch (e) {
      setDrawError((e as Error).message);
    }
    return () => { c.unsubscribeCrosshairMove(move); c.remove(); candleRef.current = null; };
  }, [data, layers, theme]);

  const toggle = (k: Layer) => setLayers(l => { const n = { ...l, [k]: !l[k] }; store.set('atb.chart.layers', n); return n; });
  const pick = (t: Tf) => { setTf(t); store.set('atb.chart.tf', t); };

  const idx = data ? (hover === null ? data.bars.length - 1 : data.bars.findIndex(b => b.t === hover)) : -1;
  const bar = data && idx >= 0 ? (idx === data.bars.length - 1 && liveBar ? liveBar : data.bars[idx]) : null;
  const liveTick = tick ?? (data?.live ? { ltp: data.live.ltp, ageSec: data.live.ageSec } : null);
  const s = data?.summary;
  const trendCls = s?.trend === 'UP' ? 'pass' : s?.trend === 'DOWN' ? 'fail' : '';
  return (
    <div className="card chart-card">
      <div className="row" style={{ marginBottom: 8 }}>
        <h2>NIFTY chart</h2>
        <span className="muted small">{data ? `${data.interval} · ${data.source}` : 'Loading…'}</span>
        <span className="spacer" />
        {live && (liveTick
          ? <span className="badge pass" title="Latest Angel One quote (polled every 3 s on the VPS)"><span className="dot" />LIVE {fmt(liveTick.ltp)} · {liveTick.ageSec}s ago</span>
          : <span className="badge warn" title="No tick in the last 20 s — showing closed 1-minute candles">Live tick delayed</span>)}
        <button className="btn small" onClick={load}>Refresh</button>
      </div>
      <div className="tf-bar" role="tablist" aria-label="Timeframe">
        {TFS.map(t => <button key={t} role="tab" aria-selected={t === tf} className={`btn small${t === tf ? ' primary' : ''}`} onClick={() => pick(t)}>{t}</button>)}
      </div>
      <div className="row small" style={{ margin: '8px 0 6px', gap: 12 }}>
        {(Object.keys(LAYERS) as Layer[]).map(k => (
          <label key={k} className="row" style={{ gap: 4 }}><input type="checkbox" checked={layers[k]} onChange={() => toggle(k)} />{LAYERS[k]}</label>
        ))}
      </div>
      <div className="mono small chart-legend">
        {bar ? <>O {fmt(bar.o)} H {fmt(bar.h)} L {fmt(bar.l)} C <span style={{ color: bar.c >= bar.o ? 'var(--pass)' : 'var(--fail)' }}>{fmt(bar.c)}</span>
          {layers.ema && <> · <span style={{ color: EMA20 }}>EMA20 {fmt(data!.ind.ema20[idx])}</span> <span style={{ color: EMA50 }}>EMA50 {fmt(data!.ind.ema50[idx])}</span></>}
          {layers.vwap && data!.ind.vwap && <> · <span style={{ color: VWAP }}>VWAP {fmt(data!.ind.vwap[idx])}</span></>}
          {layers.rsi && <> · RSI {fmt(data!.ind.rsi[idx], 1)}</>}
          {layers.macd && <> · MACD hist {fmt(data!.ind.macdHist[idx])}</>}</> : error ? null : '—'}
      </div>
      {(error || drawError) && <div className="notice fail small">{error ?? `Chart could not be drawn: ${drawError}`}</div>}
      <div ref={host} className="chart-host" style={{ height: 300 + (layers.rsi ? 80 : 0) + (layers.macd ? 80 : 0) }} />
      {s && (s.unavailable ? <p className="muted small" style={{ marginTop: 8 }}>{s.unavailable}</p> : (
        <div className="row small" style={{ marginTop: 8 }}>
          <span className={`badge ${trendCls}`}>Trend {s.trend}</span>
          <span className="muted">Change {fmt(s.changePct)}% · range {fmt(s.windowLow)} – {fmt(s.windowHigh)} · SuperTrend {s.superTrend ? `${s.superTrend.direction} @ ${fmt(s.superTrend.value)}` : '—'} · RSI {fmt(s.rsi14, 1)} · Bollinger %B {fmt(s.bollingerPctB)}</span>
        </div>
      ))}
      <p className="muted small" style={{ marginTop: 6 }}>This chart's data on every timeframe goes to the AI prediction, refiner and chat models and to the local prediction engine.</p>
    </div>
  );
}

// Keeps a chart failure inside its card instead of blanking the whole page.
export class ChartBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  state = { error: null as string | null };
  static getDerivedStateFromError(e: Error) { return { error: e.message }; }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="card chart-card">
        <h2>NIFTY chart</h2>
        <div className="notice fail small" style={{ marginTop: 8 }}>The chart failed: {this.state.error}</div>
        <button className="btn small" style={{ marginTop: 8 }} onClick={() => this.setState({ error: null })}>Try again</button>
      </div>
    );
  }
}
