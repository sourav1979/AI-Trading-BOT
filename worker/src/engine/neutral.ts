import type { Action, Leg, Snapshot } from './signals';

export interface NeutralCandidate {
  action: Action; legs: Leg[]; netPremium: number | null; stopLoss: number | null; target: number | null;
  eligible: boolean; reason: string;
}
type NeutralInput = Pick<Snapshot, 'spot' | 'sessionDate' | 'istTime' | 'options' | 'risk' | 'dayHigh' | 'dayLow' | 'strikeStep'>;
const round = (n: number) => Math.round(n * 100) / 100;

// Quoted candidates for AI evaluation, never executable orders. The full validator still checks every ticket.
export function neutralCandidates(s: NeutralInput): NeutralCandidate[] {
  const actions: Action[] = ['IRON_CONDOR', 'IRON_FLY', 'SHORT_STRANGLE', 'SHORT_STRADDLE'];
  const grid = 100; // same strike grid enforced by validateTicket
  const atm = s.spot == null ? null : Math.round(s.spot / grid) * grid;
  const expiry = s.options.expiry;
  const hour = Number(s.istTime?.slice(0, 2)), minute = Number(s.istTime?.slice(3, 5));
  const remaining = s.risk?.expectedMove?.blended;
  const move = remaining && Number.isFinite(hour + minute) ? remaining * Math.sqrt(Math.max(930 - (hour * 60 + minute), 0) / 375) : null;
  const distance = expiry === s.sessionDate ? move : remaining ? remaining / 2 : null;
  return actions.map(action => {
    const fail = (reason: string): NeutralCandidate => ({ action, legs: [], netPremium: null, stopLoss: null, target: null, eligible: false, reason });
    if (atm == null || !expiry || s.spot == null || distance == null) return fail('Spot, expiry or expected-move data unavailable');
    const strangle = action === 'IRON_CONDOR' || action === 'SHORT_STRANGLE';
    const ce = strangle ? Math.ceil(Math.max(s.spot + distance, (s.dayHigh ?? s.spot) + grid) / grid) * grid : atm;
    const pe = strangle ? Math.floor(Math.min(s.spot - distance, (s.dayLow ?? s.spot) - grid) / grid) * grid : atm;
    if (strangle && (ce - atm > 8 * (s.strikeStep ?? 50) || atm - pe > 8 * (s.strikeStep ?? 50))) return fail('Short strikes outside the supported eight-strike range');
    const leg = (side: Leg['side'], option_type: Leg['option_type'], strike: number): Leg => ({ side, option_type, strike, expiry, ltp: s.options.quotes[`${option_type}${strike}`] ?? null });
    const legs = [leg('SELL', 'CE', ce), leg('SELL', 'PE', pe)];
    const hedged = action === 'IRON_CONDOR' || action === 'IRON_FLY';
    if (hedged) legs.push(leg('BUY', 'CE', ce + grid), leg('BUY', 'PE', pe - grid));
    if (legs.some(l => l.ltp == null || !Number.isFinite(l.ltp) || l.ltp <= 0)) return fail('One or more required option quotes are unavailable or non-positive');
    const netPremium = round(legs.reduce((n, l) => n + (l.side === 'BUY' ? l.ltp! : -l.ltp!), 0));
    const credit = -netPremium;
    if (credit <= 0 || (hedged && credit >= grid)) return fail('Quoted legs do not provide a valid credit within the wing width');
    const risk = Math.min(credit * 0.5, hedged ? (grid - credit) * 0.5 : credit * 0.5);
    if (risk < 0.02) return fail('Quoted credit has insufficient room for a valid stop');
    return { action, legs, netPremium, stopLoss: round(netPremium - risk), target: round(netPremium + risk * 0.6), eligible: true,
      reason: `${hedged ? 'Hedged' : 'Naked intraday only'} quoted candidate; AI must verify timing, reachable target, consensus and risk budget` };
  });
}
