// Pure detection rules. The production checks and the Coordination Manager's canaries call the same functions, so a canary
// tests the real decision instead of emitting its own finding. Each rule returns a finding, or null when nothing is wrong.
import type { AgentRun, Finding } from './core';

export const aiModelFailureFinding = (name: string, model: string, detail: string): Finding => ({
  severity: 'WARN',
  title: `AI model ${name} communication failure`,
  detail: `${model}: ${detail.slice(0, 300)}`
});

export const stoppedProcessFinding = (proc: { name: string; status: string }): Finding | null =>
  proc.status === 'online' ? null
    : { severity: 'CRITICAL', title: `PM2 process ${proc.name} is ${proc.status}`, action: `vps.restart:${proc.name}` as Finding['action'] };

export const ingestFailureFinding = (count: number, sample: { source: string; reason: string | null }): Finding | null =>
  count === 0 ? null
    : { severity: count >= 5 ? 'CRITICAL' : 'WARN', title: 'VPS → Worker data writes are failing', detail: `${count} failed in the last hour, e.g. ${sample.source}: ${(sample.reason ?? '').split('\n')[0].slice(0, 200)}` };

// Live NIFTY candles are stale after 5 minutes (market hours are the caller's gate, not this rule's).
export const candleStaleFinding = (lastTs: string | null, ageMin: number): Finding | null =>
  ageMin > 5 ? { severity: 'CRITICAL', title: 'Live NIFTY candles have stopped arriving', detail: `latest candle ${lastTs ?? 'none'} (${Math.round(ageMin)} min old)`, action: 'vps.restart:atb-live' } : null;

// Broker funds are stale after 5 minutes with live exposure, 15 minutes otherwise, and only checked in market hours.
export const fundsStaleFinding = (ageMin: number, liveRelevant: boolean, marketOpen: boolean): Finding | null =>
  marketOpen && ageMin > (liveRelevant ? 5 : 15)
    ? { severity: liveRelevant ? 'CRITICAL' : 'WARN', title: 'Broker funds are out of sync', detail: `last sync ${Math.round(ageMin)} min ago`, action: 'vps.restart:atb-broker-gateway' }
    : null;

// The system's expected net quantity for a contract must equal what the broker shows.
export const positionMismatchFinding = (contract: string, expected: number, have: number): Finding | null =>
  have === expected ? null
    : { severity: 'CRITICAL', title: 'Live position does not match the broker', detail: `contract ${contract}: system expects ${expected}, broker shows ${have}` };

// An order the system did not place, and that carries no system tag, is unknown (manual or unrecognised source).
export const unknownOrderFinding = (o: { orderid: string; tag?: string | null; symbol: string; side: string; qty: number; status: string; at: string }, ours: Set<string>): Finding | null => {
  const tagged = !!o.tag?.startsWith('atb');
  return !ours.has(o.orderid) && !tagged
    ? { severity: 'CRITICAL', title: `Order not placed by the system: ${o.side} ${o.qty} ${o.symbol}`, detail: `broker order ${o.orderid} (${o.status}) at ${o.at} — manual or unknown source. Not blocked.` }
    : null;
};

// Canaries: each planted fault is run through the agent's own rule. Caught only when the rule fires on the injected input.
// The finding is titled [CANARY], carries the canary ID (so the outcome is attributed exactly) and never reaches Telegram.
export async function runCanaries(run: AgentRun, kind: string, detect: (payload: any) => Finding | null) {
  const rows = await run.env.DB.prepare('SELECT id, payload FROM canary_sandbox WHERE target_agent = ? AND kind = ? AND caught_at IS NULL')
    .bind(run.agent, kind).all<{ id: string; payload: string }>();
  run.check(`canary sandbox: ${kind}`, rows.results.length);
  for (const c of rows.results) {
    const f = detect(JSON.parse(c.payload));
    if (f) run.find({ ...f, title: `[CANARY] ${f.title}`, action: undefined, canaryId: c.id });
  }
}
