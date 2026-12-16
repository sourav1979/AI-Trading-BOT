// Phase 3 engine: loads market data from D1 and produces one deterministic snapshot — indicators, the §2.4 gap
// dead-band, the global macro regime, a baseline score, a BUY / SELL-spread recommendation and the reasons any
// fresh entry is blocked. Zero LLM tokens; the AI prediction and the validator both work from this snapshot.
import type { Env } from '../env';
import {
  adx, aggregate, atr, clamp, cpr, expectedMove, impliedVol, macd, macroRegime, oiWalls, pcr, percentileRank, pointOfControl,
  superTrend, vwap, type Bar, type ChainRow,
} from './indicators';
import { FO_SESSION, INTRADAY_ENTRY_CUTOFF, sessionCloseIso } from '../lib/market';
import { allTicks, tickAgeSec, TICK_MAX_AGE_SEC, type LiveTick } from '../lib/live-tick';
import { breadth, divergenceBlock, HEAVYWEIGHTS, oiVelocity, strategyFor, type MarketIntel } from './intel';
import { latestGlobalQuotes, latestNiftyBarTs } from '../lib/market-reads';
import { memoRead } from '../lib/read-memo';
import { neutralCandidates, type NeutralCandidate } from './neutral';

export type Direction = 'BULLISH' | 'BEARISH' | 'NEUTRAL';
export type Action = 'BUY_CE' | 'BUY_PE' | 'BULL_PUT_SPREAD' | 'BEAR_CALL_SPREAD' | 'BULL_CALL_SPREAD' | 'BEAR_PUT_SPREAD'
  | 'SELL_CE' | 'SELL_PE' | 'SHORT_STRADDLE' | 'SHORT_STRANGLE' | 'IRON_FLY' | 'IRON_CONDOR' | 'LONG_STRADDLE' | 'LONG_STRANGLE' | 'NO_TRADE';
export interface Leg { side: 'BUY' | 'SELL'; option_type: 'CE' | 'PE'; strike: number; expiry: string; ltp: number | null }

export interface Limits {
  learning_lot_cap_enabled?: number; consensus_min_models?: number;
  max_lots: number; muzzle_lots: number; muzzle_multiplier_threshold: number; max_auto_trades_per_day: number; max_open_positions: number; max_open_positional: number;
  capital_inr: number | null; daily_loss_limit_pct: number; square_off_time_ist: string; square_off_market_fallback_sec: number; exhaustion_cutoff_pct: number; breakeven_safety_factor: number;
  gap_deadband_pct: number; gap_backing_pass_score: number; gap_weight_global: number; gap_weight_dxy: number; gap_weight_pcr: number; gap_weight_oi_wall: number;
  oi_wall_proximity_pts: number; oi_fresh_writing_pct: number; min_vol_confidence_pct: number; tier2_min_vol_confidence_pct: number; tier2_exhaustion_cutoff_pct: number;
}

export interface Snapshot {
  at: string;                       // when computed (UTC)
  sessionDate: string | null;       // IST trading day the data belongs to
  live: boolean;                    // market open and today's candles are arriving
  istTime: string;
  spot: number | null;
  futures: number | null;
  basis: number | null;
  vix: number | null;
  dayOpen: number | null; dayHigh: number | null; dayLow: number | null; prevClose: number | null;
  changePct: number | null;
  lotSize: number; strikeStep: number;
  indicators: {
    vwap: number | null; poc: number | null; superTrend: { value: number; direction: 'UP' | 'DOWN' } | null;
    macd: { line: number; signal: number; hist: number; lastCross: string | null; crossBarsAgo: number | null } | null;
    adx: { adx: number; plusDi: number; minusDi: number } | null; atr5m: number | null; atrDaily: number | null;
    cpr: ReturnType<typeof cpr> | null; ema20_5m: number | null;
  };
  options: {
    expiry: string | null; chainAt: string | null; atmStrike: number | null; pcr: { oi: number | null; volume: number | null };
    walls: ReturnType<typeof oiWalls> | null; atmIvPct: number | null; ivPercentile: number | null; ivPercentileBasis: string;
    straddle: number | null; daysToExpiry: number | null; strikes: number;
    quotes: Record<string, number | null>;   // "CE24500" → LTP, for strike / premium validation
  };
  risk: {
    expectedMove: ReturnType<typeof expectedMove>; expectedMoveToExpiry: number | null; exhaustionPct: number | null;
    volConfidence: number; volConfidenceParts: Record<string, number>; breakeven: { premium: number; requiredPts: number; availablePts: number | null; ok: boolean } | null;
  };
  gap: {
    gapPct: number | null; active: boolean; state: 'NORMAL' | 'WAIT_WINDOW' | 'RESOLVED_WITH_GAP' | 'RESOLVED_FADE' | 'CONFLICT' | 'EXPIRED_NORMAL' | 'UNKNOWN';
    openingRange: { high: number; low: number } | null; backingScore: number | null; passScore: number; conditions: { name: string; pass: boolean; detail: string }[];
  };
  macro: ReturnType<typeof macroRegime> & { quotes: Record<string, { price: number; changePct: number | null; ts: string }> };
  intel: MarketIntel;               // heavyweight breadth, OI velocity and the IV strategy selector (see intel.ts)
  score: { baseline: number; components: Record<string, number> };
  direction: Direction;
  recommendation: { action: Action; legs: Leg[]; netPremium: number | null; stopLoss: number | null; target: number | null };
  neutralCandidates?: NeutralCandidate[];
  blocks: string[];
  intradayEntryOpen: boolean;   // false after the intraday entry cutoff: only POSITIONAL entries then
  intradayCutoff: string;       // IST HH:MM
  debitBlocks: string[];   // momentum gates (exhaustion, vol confidence, premium breakeven): block option BUYING only
  tier: number;
  dataAges: Record<string, number | null>;  // minutes since the latest row of each input
}

const r2 = (v: number | null | undefined, dp = 2) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.round(v * 10 ** dp) / 10 ** dp);
export const istNowDate = () => new Date(Date.now() + 5.5 * 3600_000);
export const istDateStr = (d = istNowDate()) => d.toISOString().slice(0, 10);
const istMins = (d = istNowDate()) => d.getUTCHours() * 60 + d.getUTCMinutes();
const minsOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
// Daily-candle dates are NIFTY index (cash-market) candles, which still close at 15:30 — not the 15:40 F&O close.
const ageMin = (ts: string | null | undefined) => (ts ? r2((Date.now() - Date.parse(ts.length === 10 ? `${ts}T15:30:00+05:30` : ts)) / 60_000, 1) : null);

export async function loadLimits(env: Env): Promise<Limits> {
  return (await env.DB.prepare('SELECT * FROM limits WHERE id = 1').first<Limits>())!;
}

export async function systemTier(env: Env): Promise<number> {
  const r = await env.DB.prepare("SELECT MAX(tier) AS t FROM regime_state").first<{ t: number | null }>();
  return r?.t ?? 0;
}

export async function computeSnapshot(env: Env, opts: { limits?: Limits; tier?: number } = {}): Promise<Snapshot> {
  const limits = opts.limits ?? (await loadLimits(env));
  const tier = opts.tier ?? (await systemTier(env));
  const DB = env.DB;
  const nowIst = istNowDate();
  const today = istDateStr(nowIst);

  const cfg = await DB.prepare("SELECT lot_size, strike_step FROM market_config WHERE underlying = 'NIFTY'").first<{ lot_size: number; strike_step: number }>();
  const lotSize = cfg?.lot_size ?? 65;
  const step = cfg?.strike_step ?? 50;

  // Session = the IST day of the latest NIFTY 1-minute candle.
  const lastTs = await latestNiftyBarTs({ DB });
  const sessionDate = lastTs ? lastTs.slice(0, 10) : null;
  const m = istMins(nowIst);
  const weekday = nowIst.getUTCDay() >= 1 && nowIst.getUTCDay() <= 5;
  const live = !!sessionDate && sessionDate === today && weekday && m >= FO_SESSION.openMin && m <= FO_SESSION.closeMin;

  const since = sessionDate ? new Date(Date.parse(`${sessionDate}T00:00:00Z`) - 4 * 86400_000).toISOString().slice(0, 10) : today;
  // Candle reads are memoised briefly per isolate (lib/read-memo.ts). The 1-minute keys include the latest NIFTY bar time,
  // which is read fresh above, so a new candle always triggers a fresh read; daily candles change at most once a day.
  const bars = `${since}|${sessionDate}|${lastTs}`;
  const [n1m, fut1m, vix1m, daily, vixDaily, quotes] = await Promise.all([
    memoRead(DB, `snap.n1m|${bars}`, 60_000, () => DB.prepare("SELECT ts, open, high, low, close, volume FROM hist_candles_1m WHERE symbol = 'NIFTY' AND ts >= ? ORDER BY ts").bind(since).all<Bar>()),
    sessionDate ? memoRead(DB, `snap.fut1m|${bars}`, 20_000, () => DB.prepare("SELECT ts, open, high, low, close, volume FROM hist_candles_1m WHERE symbol = 'NIFTY_FUT1' AND ts >= ? ORDER BY ts").bind(sessionDate).all<Bar>()) : null,
    sessionDate ? DB.prepare("SELECT ts, close FROM hist_candles_1m WHERE symbol = 'INDIAVIX' AND ts >= ? ORDER BY ts DESC LIMIT 1").bind(sessionDate).first<{ ts: string; close: number }>() : null,
    memoRead(DB, `snap.daily|${today}`, 300_000, () => DB.prepare("SELECT date AS ts, open, high, low, close FROM hist_candles_daily WHERE symbol = 'NIFTY' ORDER BY date DESC LIMIT 300").all<Bar>()),
    memoRead(DB, `snap.vixDaily|${today}`, 300_000, () => DB.prepare("SELECT date, close FROM hist_candles_daily WHERE symbol = 'INDIAVIX' ORDER BY date DESC LIMIT 252").all<{ date: string; close: number }>()),
    memoRead(DB, 'snap.quotes', 60_000, () => latestGlobalQuotes({ DB })),
  ]);
  const all1m = n1m.results;
  const session1m = sessionDate ? all1m.filter(b => b.ts.startsWith(sessionDate)) : [];
  const sessFut = fut1m?.results ?? [];
  const dailyAsc = [...daily.results].reverse();
  const prevDay = [...dailyAsc].reverse().find(d => !sessionDate || d.ts < sessionDate) ?? null;
  const dailyHist = dailyAsc.filter(d => !sessionDate || d.ts < sessionDate);

  // While live, prices come from the latest tick (~3 s old) rather than the last closed 1-minute candle.
  const ticks = live ? await allTicks(env) : {};
  const tick = (sym: string): LiveTick | null => { const t = ticks[sym]; return t && tickAgeSec(t) <= TICK_MAX_AGE_SEC ? t : null; };
  const nTick = tick('NIFTY');
  const spot = nTick?.ltp ?? session1m.at(-1)?.close ?? dailyAsc.at(-1)?.close ?? null;
  const futures = (live ? tick('NIFTY_FUT1')?.ltp : null) ?? sessFut.at(-1)?.close ?? null;
  const basis = spot !== null && futures !== null ? futures - spot : null;
  const vix = tick('INDIAVIX')?.ltp ?? vix1m?.close ?? vixDaily.results[0]?.close ?? null;
  const dayOpen = session1m[0]?.open ?? nTick?.day?.open ?? null;
  const hi = [...session1m.map(b => b.high), nTick?.day?.high, nTick?.ltp].filter((v): v is number => typeof v === 'number');
  const lo = [...session1m.map(b => b.low), nTick?.day?.low, nTick?.ltp].filter((v): v is number => typeof v === 'number');
  const dayHigh = hi.length ? Math.max(...hi) : null;
  const dayLow = lo.length ? Math.min(...lo) : null;
  const prevClose = prevDay?.close ?? null;

  // Price indicators on 5-minute bars (last few sessions for warm-up).
  const bars5 = aggregate(all1m, 5);
  const st = bars5.length > 12 ? superTrend(bars5, 10, 3).at(-1)! : null;
  const md = bars5.length > 35 ? macd(bars5.map(b => b.close)) : null;
  const ad = bars5.length > 30 ? adx(bars5, 14) : null;
  const atr5 = bars5.length > 15 ? atr(bars5, 14).at(-1)! : null;
  const atrD = dailyHist.length > 15 ? atr(dailyHist, 14).at(-1)! : null;
  const ema20 = bars5.length > 20 ? (() => { const k = 2 / 21; let e = bars5[0].close; for (const b of bars5) e = b.close * k + e * (1 - k); return e; })() : null;
  // VWAP and POC use futures volume (the index has none), shifted back to spot terms by the basis.
  const vwapFut = vwap(sessFut);
  const pocFut = pointOfControl(sessFut, 10);
  const toSpot = (v: number | null) => (v !== null && basis !== null ? v - basis : null);
  const cprV = prevDay ? cpr(prevDay) : null;

  // Option chain: latest snapshot of the nearest expiry, and the session's first snapshot for fresh writing.
  const chainTs = sessionDate ? (await DB.prepare("SELECT MAX(ts) AS ts FROM chain_snapshots_intraday WHERE underlying = 'NIFTY' AND ts >= ?").bind(sessionDate).first<{ ts: string | null }>())?.ts ?? null : null;
  let chain: ChainRow[] = [], opening: ChainRow[] = [], expiry: string | null = null;
  if (chainTs) {
    expiry = (await DB.prepare("SELECT MIN(expiry) AS e FROM chain_snapshots_intraday WHERE underlying = 'NIFTY' AND ts = ?").bind(chainTs).first<{ e: string }>())?.e ?? null;
    chain = (await DB.prepare("SELECT strike, option_type, ltp, volume, oi FROM chain_snapshots_intraday WHERE underlying = 'NIFTY' AND ts = ? AND expiry = ?").bind(chainTs, expiry).all<ChainRow>()).results;
    const openTs = (await DB.prepare("SELECT MIN(ts) AS ts FROM chain_snapshots_intraday WHERE underlying = 'NIFTY' AND ts >= ? AND expiry = ?").bind(sessionDate, expiry).first<{ ts: string }>())?.ts;
    if (openTs && openTs !== chainTs) opening = (await DB.prepare("SELECT strike, option_type, ltp, volume, oi FROM chain_snapshots_intraday WHERE underlying = 'NIFTY' AND ts = ? AND expiry = ?").bind(openTs, expiry).all<ChainRow>()).results;
  }
  const ltpOf = (t: 'CE' | 'PE', k: number) => chain.find(r => r.option_type === t && r.strike === k)?.ltp ?? null;
  const atm = spot !== null ? Math.round(spot / step) * step : null;
  const tYears = expiry ? Math.max((Date.parse(sessionCloseIso(expiry)) - Date.now()) / (365 * 86400_000), 1 / (365 * 24 * 4)) : null;
  const ivs = atm !== null && spot !== null && tYears ? (['CE', 'PE'] as const).map(t => { const p = ltpOf(t, atm); return p ? impliedVol(t, p, spot, atm, tYears) : null; }).filter((x): x is number => x !== null) : [];
  const atmIv = ivs.length ? (ivs.reduce((a, b) => a + b, 0) / ivs.length) * 100 : null;
  const ivPct = vix !== null ? percentileRank(vixDaily.results.map(v => v.close), vix) : null;
  const straddle = atm !== null && ltpOf('CE', atm) !== null && ltpOf('PE', atm) !== null ? ltpOf('CE', atm)! + ltpOf('PE', atm)! : null;
  const pcrV = pcr(chain);
  const walls = spot !== null && chain.length ? oiWalls(chain, spot, step, opening) : null;

  // OI velocity: the same strikes against the snapshots ~5 and ~15 minutes earlier (the near expiry is snapshotted every 5 min).
  // Only while live: after the close the last snapshots describe the finished session, not a current flow.
  const oiV: MarketIntel['oiVelocity'] = { fiveMin: null, fifteenMin: null };
  if (live && chainTs && expiry && atm !== null && chain.length) {
    const prevTs = (await DB.prepare("SELECT DISTINCT ts FROM chain_snapshots_intraday WHERE underlying = 'NIFTY' AND expiry = ? AND ts < ? ORDER BY ts DESC LIMIT 3")
      .bind(expiry, chainTs).all<{ ts: string }>()).results.map(r => r.ts);
    const minsBetween = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / 60_000);
    const rowsAt = async (ts: string) => (await DB.prepare("SELECT strike, option_type, oi FROM chain_snapshots_intraday WHERE underlying = 'NIFTY' AND ts = ? AND expiry = ?")
      .bind(ts, expiry).all<ChainRow>()).results;
    const five = prevTs[0];
    const fifteen = prevTs.reduce<string | undefined>((best, ts) => (best === undefined || Math.abs(minsBetween(ts, chainTs) - 15) < Math.abs(minsBetween(best, chainTs) - 15) ? ts : best), undefined);
    if (five) oiV.fiveMin = oiVelocity(chain, await rowsAt(five), atm, step, minsBetween(five, chainTs));
    if (fifteen) oiV.fifteenMin = oiVelocity(chain, await rowsAt(fifteen), atm, step, minsBetween(fifteen, chainTs));
  }

  // Heavyweight breadth: each stock's price (live tick, else its last session candle) against its previous close
  // (live tick), else the session's open.
  const hwSymbols = HEAVYWEIGHTS.map(h => h.symbol);
  const nextDay = sessionDate ? new Date(Date.parse(`${sessionDate}T00:00:00Z`) + 86400_000).toISOString().slice(0, 10) : null;
  // Each heavyweight's first open and last close of the session, by two index seeks per symbol (reading every session
  // candle of all of them cost about 1,800 rows per snapshot).
  const hwBars = new Map<string, { open: number; close: number }>();
  if (sessionDate && nextDay) {
    const hw = (await DB.prepare(`WITH s(symbol) AS (VALUES ${hwSymbols.map(() => '(?)').join(', ')})
      SELECT s.symbol,
        (SELECT open FROM hist_candles_1m WHERE symbol = s.symbol AND ts >= ? AND ts < ? ORDER BY ts LIMIT 1) AS open,
        (SELECT close FROM hist_candles_1m WHERE symbol = s.symbol AND ts >= ? AND ts < ? ORDER BY ts DESC LIMIT 1) AS close
      FROM s`).bind(...hwSymbols, sessionDate, nextDay, sessionDate, nextDay).all<{ symbol: string; open: number | null; close: number | null }>()).results;
    for (const b of hw) if (b.open !== null && b.close !== null) hwBars.set(b.symbol, { open: b.open, close: b.close });
  }
  const hwMoves: Record<string, number | null> = {};
  for (const h of HEAVYWEIGHTS) {
    const t = tick(h.symbol), bar = hwBars.get(h.symbol);
    const last = t?.ltp ?? bar?.close ?? null;
    const ref = t?.day?.prevClose ?? bar?.open ?? null;
    hwMoves[h.symbol] = last !== null && ref ? r2(((last - ref) / ref) * 100, 3) : null;
  }
  const strategy = strategyFor(ivPct);
  const intel: MarketIntel = { breadth: breadth(hwMoves), oiVelocity: oiV, strategy };

  // Global macro regime.
  const qmap: Snapshot['macro']['quotes'] = {};
  for (const q of quotes.results) qmap[q.instrument] = { price: q.price, changePct: q.change_pct, ts: q.ts };
  const macro = { ...macroRegime(Object.fromEntries(Object.entries(qmap).map(([k, v]) => [k, v.changePct]))), quotes: qmap };

  // Baseline score (−100 … +100).
  const comp: Record<string, number> = {};
  if (st) comp.superTrend = st.direction === 1 ? 20 : -20;
  if (md) comp.macd = (md.hist.at(-1)! > 0 ? 12 : -12) + (md.crossBarsAgo !== null && md.crossBarsAgo <= 3 ? (md.lastCross === 'BULLISH' ? 3 : -3) : 0);
  const vw = toSpot(vwapFut);
  if (vw !== null && spot !== null) comp.vwap = spot > vw ? 15 : -15;
  if (cprV && spot !== null) comp.cpr = spot > cprV.tc ? 10 : spot < cprV.bc ? -10 : 0;
  if (pcrV.oi !== null) comp.pcr = r2(clamp((pcrV.oi - 1) * 25, -10, 10))!;
  comp.macro = r2(macro.factor * 15)!;
  if (walls?.support && walls?.resistance) {
    const ds = walls.support.distance, dr = walls.resistance.distance;
    comp.oiWalls = r2(clamp(((dr - ds) / Math.max(dr + ds, 1)) * 10, -10, 10))!; // nearer support than resistance = room to rise
  }
  if (ema20 !== null && spot !== null) comp.ema20 = spot > ema20 ? 5 : -5;
  const raw = Object.values(comp).reduce((a, b) => a + b, 0);
  const strength = ad && Number.isFinite(ad.adx) ? 0.6 + 0.4 * Math.min(ad.adx / 30, 1) : 0.8;
  const baseline = r2(clamp(raw * strength, -100, 100))!;
  const direction: Direction = baseline >= 25 ? 'BULLISH' : baseline <= -25 ? 'BEARISH' : 'NEUTRAL';
  const sign = direction === 'BULLISH' ? 1 : direction === 'BEARISH' ? -1 : 0;

  // Expected move, exhaustion, volatility confidence, breakeven.
  const em = spot !== null ? expectedMove(spot, vix, dailyHist) : { vixMove: null, ocMove: null, blended: null };
  const daysToExpiry = tYears !== null ? r2(tYears * 365, 2) : null;
  const emToExpiry = spot !== null && vix !== null && tYears !== null ? r2((spot * vix) / 100 * Math.sqrt(tYears)) : null;
  const movedInDir = spot !== null && dayOpen !== null && sign !== 0 ? Math.max(0, (spot - dayOpen) * sign) : null;
  const exhaustionPct = movedInDir !== null && em.blended ? r2((movedInDir / em.blended) * 100, 1) : null;
  const vcParts: Record<string, number> = {};
  vcParts.trendStrength = ad && Number.isFinite(ad.adx) ? r2(clamp((ad.adx - 15) / 20, 0, 1) * 30)! : 10;
  const aligned = sign === 0 ? 0 : [st ? (st.direction === 1 ? 1 : -1) : 0, md ? Math.sign(md.hist.at(-1)!) : 0, vw !== null && spot !== null ? Math.sign(spot - vw) : 0, cprV && spot !== null ? (spot > cprV.tc ? 1 : spot < cprV.bc ? -1 : 0) : 0].filter(x => x === sign).length;
  vcParts.alignment = r2((aligned / 4) * 30)!;
  vcParts.volRegime = ivPct === null ? 10 : ivPct > 95 ? 0 : ivPct >= 20 && ivPct <= 80 ? 20 : 10;
  vcParts.roomLeft = exhaustionPct === null ? 10 : r2(clamp(1 - exhaustionPct / 100, 0, 1) * 20)!;
  const volConfidence = r2(Object.values(vcParts).reduce((a, b) => a + b, 0), 1)!;

  // Gap dead-band (§2.4).
  const gapPct = dayOpen !== null && prevClose ? r2(((dayOpen - prevClose) / prevClose) * 100, 3) : null;
  const gapActive = gapPct !== null && Math.abs(gapPct) > limits.gap_deadband_pct;
  const orBars = session1m.filter(b => minsOf(b.ts.slice(11, 16)) < 9 * 60 + 30);
  const openingRange = orBars.length ? { high: Math.max(...orBars.map(b => b.high)), low: Math.min(...orBars.map(b => b.low)) } : null;
  const gapDir = gapPct !== null ? Math.sign(gapPct) : 0;
  const conditions: Snapshot['gap']['conditions'] = [];
  let backingScore: number | null = null;
  const passScore = tier >= 2 ? 100 : limits.gap_backing_pass_score;
  if (gapActive) {
    const g = ['DJI', 'IXIC', 'SPX', 'DAX'].map(k => qmap[k]?.changePct).filter((v): v is number => typeof v === 'number');
    const gAvg = g.length ? g.reduce((a, b) => a + b, 0) / g.length : null;
    conditions.push({ name: 'Global indices', pass: gAvg !== null && gAvg * gapDir > 0.5, detail: gAvg === null ? 'no global quotes' : `avg Dow/Nasdaq/S&P/DAX ${r2(gAvg, 2)}%` });
    const dxy = qmap.DXY?.changePct ?? null;
    conditions.push({ name: 'Dollar index', pass: dxy !== null && -dxy * gapDir > 0.3, detail: dxy === null ? 'no DXY quote' : `DXY ${dxy}%` });
    const pOk = pcrV.oi !== null && pcrV.volume !== null && (gapDir > 0 ? pcrV.oi > 1.15 && pcrV.volume > 1.15 : pcrV.oi < 0.85 && pcrV.volume < 0.85);
    conditions.push({ name: 'PCR (OI and volume)', pass: pOk, detail: `OI ${pcrV.oi ?? '—'}, volume ${pcrV.volume ?? '—'}` });
    // The wall in the gap's direction is being tested or broken, and writers are defending the other side (fresh OI).
    const front = gapDir > 0 ? walls?.resistance : walls?.support;
    const back = gapDir > 0 ? walls?.support : walls?.resistance;
    const testing = !!front && spot !== null && (Math.abs(front.strike - spot) <= limits.oi_wall_proximity_pts || (gapDir > 0 ? spot > front.strike : spot < front.strike));
    const fresh = !!back && back.freshPct !== null && back.freshPct > limits.oi_fresh_writing_pct;
    conditions.push({ name: 'OI wall test + fresh writing', pass: testing && fresh, detail: `${gapDir > 0 ? 'call' : 'put'} wall ${front?.strike ?? '—'} (${front?.distance ?? '—'} pts); ${gapDir > 0 ? 'put' : 'call'} writing ${back?.freshPct ?? '—'}%` });
    const w = [limits.gap_weight_global, limits.gap_weight_dxy, limits.gap_weight_pcr, limits.gap_weight_oi_wall];
    backingScore = conditions.reduce((a, c, i) => a + (c.pass ? w[i] : 0), 0);
  }
  let gapState: Snapshot['gap']['state'] = gapPct === null ? 'UNKNOWN' : gapActive ? 'WAIT_WINDOW' : 'NORMAL';
  if (gapActive && m >= 9 * 60 + 30) {
    const orbDir = openingRange && spot !== null ? (spot > openingRange.high ? 1 : spot < openingRange.low ? -1 : 0) : 0;
    const cprDir = cprV && spot !== null ? (spot > cprV.tc ? 1 : spot < cprV.bc ? -1 : 0) : 0;
    if (orbDir !== 0 && orbDir === cprDir && orbDir === gapDir && (backingScore ?? 0) >= passScore) gapState = 'RESOLVED_WITH_GAP';
    else if (orbDir !== 0 && orbDir === cprDir && orbDir === -gapDir) gapState = 'RESOLVED_FADE';
    else gapState = m > 10 * 60 + 15 ? 'EXPIRED_NORMAL' : 'CONFLICT';
  }
  if (!live && gapActive) gapState = 'EXPIRED_NORMAL';

  // Recommendation.
  const exhaustionCutoff = tier >= 2 ? limits.tier2_exhaustion_cutoff_pct : limits.exhaustion_cutoff_pct;
  const minVc = tier >= 2 ? limits.tier2_min_vol_confidence_pct : limits.min_vol_confidence_pct;
  let action: Action = 'NO_TRADE';
  let legs: Leg[] = [];
  if (sign !== 0 && atm !== null && expiry) {
    const sell = strategy.allowed === 'CREDIT_SPREADS';   // IV percentile above 70: credit spreads, not debit buys
    if (sign > 0 && !sell) { action = 'BUY_CE'; legs = [{ side: 'BUY', option_type: 'CE', strike: atm, expiry, ltp: ltpOf('CE', atm) }]; }
    if (sign < 0 && !sell) { action = 'BUY_PE'; legs = [{ side: 'BUY', option_type: 'PE', strike: atm, expiry, ltp: ltpOf('PE', atm) }]; }
    if (sign > 0 && sell) { action = 'BULL_PUT_SPREAD'; legs = [{ side: 'SELL', option_type: 'PE', strike: atm - step, expiry, ltp: ltpOf('PE', atm - step) }, { side: 'BUY', option_type: 'PE', strike: atm - 4 * step, expiry, ltp: ltpOf('PE', atm - 4 * step) }]; }
    if (sign < 0 && sell) { action = 'BEAR_CALL_SPREAD'; legs = [{ side: 'SELL', option_type: 'CE', strike: atm + step, expiry, ltp: ltpOf('CE', atm + step) }, { side: 'BUY', option_type: 'CE', strike: atm + 4 * step, expiry, ltp: ltpOf('CE', atm + 4 * step) }]; }
  }
  const neutral = sign === 0 ? neutralCandidates({ spot, sessionDate, istTime: nowIst.toISOString().slice(11, 16), strikeStep: step, dayHigh, dayLow,
    options: { expiry, quotes: Object.fromEntries(chain.map(r => [`${r.option_type}${r.strike}`, r.ltp])) } as Snapshot['options'],
    risk: { expectedMove: em } as Snapshot['risk'] }) : [];
  const neutralPick = neutral.find(c => c.eligible && c.action === 'IRON_CONDOR') ?? neutral.find(c => c.eligible && c.action === 'IRON_FLY') ?? neutral.find(c => c.eligible);
  if (neutralPick) { action = neutralPick.action; legs = neutralPick.legs; }
  const net = legs.length && legs.every(l => l.ltp !== null) ? r2(legs.reduce((a, l) => a + (l.side === 'BUY' ? l.ltp! : -l.ltp!), 0)) : null;
  // Debit (net > 0): stop 30% below, target 50% above. Credit (net < 0): stop when closing costs 2× the credit, target 40%.
  const stopLoss = neutralPick?.stopLoss ?? (net === null ? null : net > 0 ? r2(net * 0.7) : r2(net * 2));
  const target = neutralPick?.target ?? (net === null ? null : net > 0 ? r2(net * 1.5) : r2(net * 0.4));
  const premium = legs[0]?.side === 'BUY' ? legs[0].ltp : null;
  const breakeven = premium !== null && action.startsWith('BUY_') ? { premium, requiredPts: r2(premium * limits.breakeven_safety_factor)!, availablePts: emToExpiry, ok: emToExpiry !== null && premium * limits.breakeven_safety_factor <= emToExpiry } : null;

  const blocks: string[] = [];
  if (!live) blocks.push('Market is closed or today\'s live candles have not arrived');
  // Intraday entries stop at 14:30 (or 30 min before the square-off if earlier); positional entries stay open.
  const cutoffMin = Math.min(INTRADAY_ENTRY_CUTOFF.min, minsOf(limits.square_off_time_ist) - 30);
  const intradayEntryOpen = live && m < cutoffMin;
  if (gapState === 'WAIT_WINDOW') blocks.push(`Gap of ${gapPct}% (> ${limits.gap_deadband_pct}%): entries blocked during the 09:15–09:30 opening window`);
  if (gapState === 'CONFLICT') blocks.push(`Gap of ${gapPct}% unresolved: opening-range break, CPR and structural backing (${backingScore}/${passScore}) disagree — re-checked every 5 min until 10:15`);
  if (gapState === 'RESOLVED_WITH_GAP' && sign !== 0 && sign !== gapDir) blocks.push('Signal direction is against the confirmed gap direction');
  if (gapState === 'RESOLVED_FADE' && sign !== 0 && sign !== -gapDir) blocks.push('Signal direction is against the confirmed gap fade');
  // Momentum gates guard premium BUYING (chasing a move that has already run). They do not block credit trades;
  // the validator instead requires a credit trade's short strikes to sit beyond the day's range and the move.
  const debitBlocks: string[] = [];
  if (exhaustionPct !== null && exhaustionPct > exhaustionCutoff) debitBlocks.push(`Exhaustion ${exhaustionPct}% of the expected move is above the ${exhaustionCutoff}% cutoff`);
  if (sign !== 0 && volConfidence < minVc) debitBlocks.push(`Volatility Confidence Gauge ${volConfidence}% is below the ${minVc}% minimum${tier >= 2 ? ' (Tier 2)' : ''}`);
  if (breakeven && !breakeven.ok) debitBlocks.push(`Premium breakeven needs ${breakeven.requiredPts} pts but the expected move to expiry is ${breakeven.availablePts ?? '—'} pts`);
  const divergence = action.startsWith('BUY_') ? divergenceBlock(sign, intel.breadth) : null;
  if (divergence) debitBlocks.push(divergence);
  if (!chain.length) blocks.push('No option-chain snapshot for this session');

  return {
    at: new Date().toISOString(), sessionDate, live, istTime: nowIst.toISOString().slice(11, 16), spot: r2(spot), futures: r2(futures), basis: r2(basis), vix: r2(vix), neutralCandidates: neutral,
    dayOpen: r2(dayOpen), dayHigh: r2(dayHigh), dayLow: r2(dayLow), prevClose: r2(prevClose), changePct: spot !== null && prevClose ? r2(((spot - prevClose) / prevClose) * 100, 3) : null,
    lotSize, strikeStep: step,
    indicators: {
      vwap: r2(vw), poc: r2(toSpot(pocFut)),
      superTrend: st && Number.isFinite(st.value) ? { value: r2(st.value)!, direction: st.direction === 1 ? 'UP' : 'DOWN' } : null,
      macd: md ? { line: r2(md.line.at(-1)!)!, signal: r2(md.signal.at(-1)!)!, hist: r2(md.hist.at(-1)!)!, lastCross: md.lastCross, crossBarsAgo: md.crossBarsAgo } : null,
      adx: ad && Number.isFinite(ad.adx) ? { adx: r2(ad.adx)!, plusDi: r2(ad.plusDi)!, minusDi: r2(ad.minusDi)! } : null,
      atr5m: r2(atr5), atrDaily: r2(atrD), cpr: cprV, ema20_5m: r2(ema20),
    },
    options: {
      expiry, chainAt: chainTs, atmStrike: atm, pcr: pcrV, walls, atmIvPct: r2(atmIv), ivPercentile: ivPct, ivPercentileBasis: 'India VIX percentile over the last 252 sessions',
      straddle: r2(straddle), daysToExpiry, strikes: chain.length / 2,
      quotes: Object.fromEntries(chain.map(r => [`${r.option_type}${r.strike}`, r.ltp])),
    },
    risk: { expectedMove: em, expectedMoveToExpiry: emToExpiry, exhaustionPct, volConfidence, volConfidenceParts: vcParts, breakeven },
    gap: { gapPct, active: gapActive, state: gapState, openingRange, backingScore, passScore, conditions },
    macro,
    intel,
    score: { baseline, components: comp },
    direction,
    recommendation: { action, legs, netPremium: net, stopLoss, target },
    blocks,
    intradayEntryOpen,
    intradayCutoff: `${String(Math.floor(cutoffMin / 60)).padStart(2, '0')}:${String(cutoffMin % 60).padStart(2, '0')}`,
    debitBlocks,
    tier,
    dataAges: {
      nifty1m: ageMin(lastTs ? new Date(Date.parse(lastTs) + 60_000).toISOString() : null), chain: ageMin(chainTs), vix1m: ageMin(vix1m?.ts ?? null),
      futures1m: ageMin(sessFut.at(-1)?.ts ?? null), dailyCandle: ageMin(dailyAsc.at(-1)?.ts ?? null),
      globalQuotes: ageMin(quotes.results.map(q => q.ts).sort().at(-1) ?? null),
      liveTick: nTick ? r2(tickAgeSec(nTick) / 60, 2) : null,
    },
  };
}

// Persists a snapshot (scheduler only) and returns its id.
export async function storeSnapshot(env: Env, s: Snapshot): Promise<string> {
  const id = `snap_${s.at.replace(/[-:.TZ]/g, '').slice(0, 14)}_${Math.random().toString(36).slice(2, 6)}`;
  await env.DB.prepare('INSERT INTO signal_snapshots (id, at, spot, baseline_score, direction, recommendation, blocks_json, snapshot_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(id, s.at, s.spot, s.score.baseline, s.direction, s.recommendation.action, JSON.stringify(s.blocks), JSON.stringify(s)).run();
  return id;
}
