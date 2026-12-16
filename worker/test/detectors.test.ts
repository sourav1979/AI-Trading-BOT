import { describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import {
  candleStaleFinding, fundsStaleFinding, ingestFailureFinding, positionMismatchFinding, runCanaries, stoppedProcessFinding, unknownOrderFinding,
} from '../src/agents/detectors';
import { CANARIES } from '../src/agents/coordinator';

interface TestDatabase {
  exec(sql: string): void;
  prepare(sql: string): { get(...args: unknown[]): Record<string, unknown> | undefined; all(...args: unknown[]): Record<string, unknown>[]; run(...args: unknown[]): unknown };
}
const runtime = (globalThis as unknown as { process: { getBuiltinModule(name: string): unknown } }).process;
const { DatabaseSync } = runtime.getBuiltinModule('node:sqlite') as { DatabaseSync: new (path: string) => TestDatabase };

// Real rules, benign and faulty inputs. Each faulty input is what a canary injects; each benign input must stay quiet.
describe('pure detection rules', () => {
  it('a stopped PM2 process is flagged; an online one is not', () => {
    expect(stoppedProcessFinding({ name: 'atb-live', status: 'online' })).toBeNull();
    expect(stoppedProcessFinding({ name: 'atb-live', status: 'stopped' })).toMatchObject({ severity: 'CRITICAL', title: 'PM2 process atb-live is stopped' });
  });

  it('ingest failures: none is quiet; one is a warning; five or more are critical', () => {
    expect(ingestFailureFinding(0, { source: '', reason: null })).toBeNull();
    expect(ingestFailureFinding(1, { source: 'ingest.candles', reason: 'timeout' })).toMatchObject({ severity: 'WARN' });
    expect(ingestFailureFinding(5, { source: 'ingest.candles', reason: null })).toMatchObject({ severity: 'CRITICAL' });
  });

  it('candles: fresh (under 5 min) is quiet; 60 min old is stale', () => {
    expect(candleStaleFinding('2026-10-28T09:58:00Z', 2)).toBeNull();
    expect(candleStaleFinding('2026-10-28T08:58:00Z', 60)).toMatchObject({ severity: 'CRITICAL', action: 'vps.restart:atb-live' });
  });

  it('funds: 6 min old is stale with live exposure, but quiet with none; closed markets are never checked', () => {
    expect(fundsStaleFinding(6, true, true)).toMatchObject({ severity: 'CRITICAL' });
    expect(fundsStaleFinding(6, false, true)).toBeNull();
    expect(fundsStaleFinding(60, true, false)).toBeNull();
  });

  it('positions: an expected quantity that matches the broker is quiet; a mismatch is critical', () => {
    expect(positionMismatchFinding('NIFTY-CE', 65, 65)).toBeNull();
    expect(positionMismatchFinding('NIFTY-CE', 65, 0)).toMatchObject({ severity: 'CRITICAL', title: 'Live position does not match the broker' });
  });

  it('orders: a system-placed or tagged order is quiet; an untagged order the system did not place is critical', () => {
    const order = { orderid: 'o1', symbol: 'NIFTY-CE', side: 'BUY', qty: 65, status: 'COMPLETE', at: '10:01' };
    expect(unknownOrderFinding({ ...order, tag: null }, new Set(['o1']))).toBeNull();
    expect(unknownOrderFinding({ ...order, tag: 'atb-entry' }, new Set())).toBeNull();
    expect(unknownOrderFinding({ ...order, tag: null }, new Set())).toMatchObject({ severity: 'CRITICAL' });
  });
});

describe('canaries run through the same rules', () => {
  it('every planted canary kind has an injected payload that its rule would catch', () => {
    const payloadFor = (kind: string) => CANARIES.find(c => c.kind === kind)!.payload() as Record<string, unknown>;
    expect(stoppedProcessFinding(payloadFor('stopped_process') as { name: string; status: string })).not.toBeNull();
    expect(candleStaleFinding(String(payloadFor('stale_candle').ts), 60)).not.toBeNull();
    expect(positionMismatchFinding(String(payloadFor('orphan_position').symbol), 65, 0)).not.toBeNull();
  });

  it('a canary is caught only when the rule fires on its input; a benign input is not reported', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec(`CREATE TABLE canary_sandbox (id TEXT PRIMARY KEY, target_agent TEXT, kind TEXT, payload TEXT, caught_at TEXT);`);
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const insert = sqlite.prepare('INSERT INTO canary_sandbox (id, target_agent, kind, payload) VALUES (?, ?, ?, ?)');
    insert.run('cn_bad', 'data_pipeline', 'stale_candle', JSON.stringify({ ts: ago(60) }));
    insert.run('cn_ok', 'data_pipeline', 'stale_candle', JSON.stringify({ ts: ago(1) }));
    const DB = { prepare: (sql: string) => { let args: unknown[] = []; const s = { bind: (...v: unknown[]) => { args = v; return s; }, all: async () => ({ results: sqlite.prepare(sql).all(...args) }) }; return s; } };
    const find = vi.fn();
    const run = { agent: 'data_pipeline', env: { DB } as unknown as Env, check: vi.fn(), find };
    await runCanaries(run as never, 'stale_candle', p => candleStaleFinding(p.ts, (Date.now() - Date.parse(p.ts)) / 60_000));
    expect(find).toHaveBeenCalledTimes(1);
    expect(find.mock.calls[0][0]).toMatchObject({ canaryId: 'cn_bad', title: '[CANARY] Live NIFTY candles have stopped arriving' });
    expect(find.mock.calls[0][0].action).toBeUndefined();
  });
});
