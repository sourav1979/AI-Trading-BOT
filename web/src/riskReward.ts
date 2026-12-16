// Risk-to-reward for a trade, in net-premium points. A trade profits when the net mark rises (see TradeDetail), so the stop
// sits below the mark and the target above it. With a trailing stop the active stop is the higher of the fixed stop and
// (peak − trail_by) once the peak has reached the activation level, so the ratio moves as the trail moves.

export interface RiskRewardInput {
  mark: number | null;
  stop: number;
  target: number;
  entry?: number | null;
  initialStop?: number | null;
  peak?: number | null;
  trailing?: { activate_at: number; trail_by: number } | null;
}

export interface RiskReward {
  activeStop: number;
  risk: number | null;          // mark − active stop
  reward: number | null;        // target − mark
  ratio: number | null;         // reward ÷ risk, null when it cannot be measured
  state: 'OPEN' | 'STOP_HIT' | 'TARGET_HIT' | 'NO_MARK';
  atEntry: number | null;       // planned ratio when the trade was opened: (target − entry) ÷ (entry − initial stop)
}

export function activeStopOf(stop: number, peak: number | null | undefined, trailing: RiskRewardInput['trailing']) {
  if (!trailing || peak == null || peak < trailing.activate_at) return stop;
  return Math.max(stop, peak - trailing.trail_by);
}

export function riskReward(i: RiskRewardInput): RiskReward {
  const activeStop = activeStopOf(i.stop, i.peak, i.trailing);
  const atEntry = i.entry != null && i.initialStop != null && i.entry - i.initialStop > 0 ? (i.target - i.entry) / (i.entry - i.initialStop) : null;
  if (i.mark == null) return { activeStop, risk: null, reward: null, ratio: null, state: 'NO_MARK', atEntry };
  const risk = i.mark - activeStop;
  const reward = i.target - i.mark;
  if (risk <= 0) return { activeStop, risk, reward, ratio: null, state: 'STOP_HIT', atEntry };
  if (reward <= 0) return { activeStop, risk, reward, ratio: null, state: 'TARGET_HIT', atEntry };
  return { activeStop, risk, reward, ratio: reward / risk, state: 'OPEN', atEntry };
}

// "1 : 2.4" for display; "—" when the ratio cannot be measured.
export const formatRatio = (ratio: number | null) => (ratio == null ? '—' : `1 : ${ratio.toFixed(2)}`);
