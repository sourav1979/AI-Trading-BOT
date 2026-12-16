// Lot sizing for one trade (pure). The approved lot count is the MINIMUM of:
//   AI-recommended lots · strategy cap (lotCap: Limits Panel max, ceiling, muzzle, tier, loss streak, improvement cap)
//   · risk-budget lots (daily loss left ÷ loss at stop per lot incl. costs) · available-margin lots · portfolio-exposure lots.
// Every step can only lower the count: AI confidence, the multiplier and past wins never raise it. Below MIN_LOTS the
// trade is refused (never resized up). Each reduction names the component and rule that made it, for the trade log.
import { MIN_LOTS } from './rewards';

export const MARGIN_BUFFER = 1.05;      // same 5% buffer as the live broker-margin check (live.ts)
export const COST_RATE = 0.0022;        // per ₹ of premium per leg: ~0.06% exchange/GST/stamp each side + 0.1% STT on sells
export const BROKERAGE_PER_ORDER = 20;  // flat, per order (entry + exit per leg)

export interface SizingInput {
  requested: number;                    // AI ticket lots
  confidence: number | null;            // AI confidence % — logged only, never used to raise lots
  multiplier: number;                   // lowest confidence multiplier among the scored parties (lotCap)
  cap: { cap: number; reasons: string[] };
  lotSize: number;
  riskPerUnit: number;                  // |entry − stop_loss| in net premium per unit
  legPremiums: number[];                // current LTP per leg (for transaction costs)
  dailyLossLeft: number | null;         // ₹ left before the daily loss limit; null when no capital is set
  marginPerLot: number;                 // margin for one lot (estimate for paper, broker-derived for live)
  availableMargin: number | null;       // broker available margin (live) or null (paper)
  capital: number | null;               // Limits Panel capital
  openMargin: number;                   // margin already used by open trades on this venue
}

export interface Reduction { component: string; rule: string; from: number; to: number }
export interface Sizing {
  ok: boolean; lots: number; refusal: string | null; binding: string;
  caps: { ai: number; strategy: number; risk: number | null; margin: number | null; exposure: number | null };
  reductions: Reduction[];
  inputs: SizingInput & { costPerLot: number; fixedCosts: number; lossAtStopPerLot: number };
}

const r2 = (v: number) => Math.round(v * 100) / 100;
const floorOrNull = (v: number | null) => (v === null ? null : Math.max(0, Math.floor(v)));

export function sizeLots(i: SizingInput): Sizing {
  const costPerLot = r2(i.legPremiums.reduce((a, p) => a + Math.abs(p), 0) * i.lotSize * COST_RATE);
  const fixedCosts = i.legPremiums.length * 2 * BROKERAGE_PER_ORDER;
  const lossAtStopPerLot = r2(Math.abs(i.riskPerUnit) * i.lotSize + costPerLot);
  const inputs = { ...i, costPerLot, fixedCosts, lossAtStopPerLot };
  const marginNeed = i.marginPerLot * MARGIN_BUFFER;

  const caps = {
    ai: Math.floor(i.requested),
    strategy: i.cap.cap,
    risk: i.dailyLossLeft === null ? null : floorOrNull((i.dailyLossLeft - fixedCosts) / lossAtStopPerLot),
    margin: i.availableMargin === null ? null : floorOrNull(i.availableMargin / marginNeed),
    exposure: i.capital ? floorOrNull((i.capital - i.openMargin) / marginNeed) : null,
  };

  const refuse = (refusal: string, binding: string): Sizing => ({ ok: false, lots: 0, refusal, binding, caps, reductions: [], inputs });
  if (![i.requested, i.cap.cap, i.lotSize, i.riskPerUnit, i.marginPerLot, i.openMargin, ...i.legPremiums].every(Number.isFinite)
    || [i.dailyLossLeft, i.availableMargin, i.capital].some(v => v !== null && !Number.isFinite(v))) return refuse('sizing inputs must be finite numbers', 'invalid_input');
  // Safety inputs: a trade without a stop-loss distance or a margin figure is never sized.
  if (!(i.riskPerUnit > 0)) return refuse('no stop-loss distance (entry − stop_loss must be > 0)', 'stop_loss');
  if (!(i.marginPerLot > 0)) return refuse('no margin figure for one lot', 'margin');
  if (!(i.lotSize > 0)) return refuse('no lot size', 'lot_size');

  let lots = caps.ai;
  let binding = 'ai';
  const reductions: Reduction[] = [];
  const apply = (component: string, cap: number | null, rule: string) => {
    if (cap === null || cap >= lots) return;
    reductions.push({ component, rule, from: lots, to: cap });
    lots = cap; binding = component;
  };
  apply('strategy', caps.strategy, `lot cap ${caps.strategy}: ${i.cap.reasons.join('; ')}`);
  apply('risk', caps.risk, `daily loss left ₹${r2(i.dailyLossLeft ?? 0)} − ₹${fixedCosts} brokerage ÷ ₹${lossAtStopPerLot} loss at stop per lot (incl. ₹${costPerLot} costs)`);
  apply('margin', caps.margin, `available margin ₹${r2(i.availableMargin ?? 0)} ÷ ₹${r2(marginNeed)} per lot (+5% buffer)`);
  apply('exposure', caps.exposure, `capital ₹${r2(i.capital ?? 0)} − ₹${r2(i.openMargin)} open margin ÷ ₹${r2(marginNeed)} per lot (+5% buffer)`);

  const out = { caps, reductions, inputs, binding };
  if (caps.ai < MIN_LOTS) return { ...out, ok: false, lots: 0, refusal: `${i.requested} lot(s) requested is below the minimum of ${MIN_LOTS} lots` };
  if (lots < MIN_LOTS) {
    const last = reductions[reductions.length - 1];
    return { ...out, ok: false, lots: 0, refusal: `${binding} allows only ${lots} lot(s), below the minimum of ${MIN_LOTS}${last ? ` (${last.rule})` : ''}` };
  }
  return { ...out, ok: true, lots, refusal: null };
}

// One-line summary for logs / Telegram.
export function sizingSummary(s: Sizing): string {
  const c = s.caps;
  const fmt = (v: number | null) => (v === null ? '—' : String(v));
  return `lots ${s.ok ? s.lots : 'REFUSED'} · AI ${c.ai} · strategy ${c.strategy} · risk ${fmt(c.risk)} · margin ${fmt(c.margin)} · exposure ${fmt(c.exposure)} · binding ${s.binding}` +
    (s.refusal ? ` · ${s.refusal}` : '');
}
