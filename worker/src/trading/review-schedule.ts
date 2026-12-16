// Review scores are event thresholds, not probabilities. Protective exits do not use this scheduler.
export interface ReviewState { attempted_at: string; spot: number | null; vix: number | null }
export function reviewReason(type: string, previous: ReviewState | null, now: number, spot: number | null, vix: number | null): string | null {
  const elapsed = previous ? now - Date.parse(previous.attempted_at) : Infinity;
  if (elapsed < 3 * 60_000) return null; // shared cooldown, including failed API calls
  if (previous && spot && previous.spot && Math.abs(spot / previous.spot - 1) >= 0.003) return 'PRICE_EVENT';
  if (previous && vix && previous.vix && Math.abs(vix / previous.vix - 1) >= 0.05) return 'VOLATILITY_EVENT';
  return elapsed >= (type === 'POSITIONAL' ? 15 : 5) * 60_000 ? 'SCHEDULED' : null;
}
