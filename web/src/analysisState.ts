export function latestPredictionOutage<T extends { status: string; prediction_json: string | null }>(runs: T[]): T | undefined {
  const latest = runs.find(run => run.prediction_json || run.status === 'TICKET' || run.status === 'NO_TRADE');
  return latest?.status === 'AI_UNAVAILABLE' ? latest : undefined;
}
