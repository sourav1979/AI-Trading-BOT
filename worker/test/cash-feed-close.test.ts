import { describe, expect, it, vi } from 'vitest';
import { dataPipeline } from '../src/agents/checks';
import type { AgentRun } from '../src/agents/core';

describe('cash feed monitoring at the F&O closing window', () => {
  it('does not flag stopped cash ticks or candles after the 15:30 cash close', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-04T10:05:00Z')); // 15:35 IST; F&O is still open.
    try {
      const findings: { title: string }[] = [];
      const scopes: string[] = [];
      const DB = { prepare: (sql: string) => ({
        first: async () => sql.includes('live_feed_enabled') ? { live_feed_enabled: 1 }
          : sql.includes('MAX(ts) AS ts FROM hist_candles_1m') ? { ts: '2026-11-04T15:29:00+05:30' }
          : sql.includes('MAX(ts) AS ts FROM chain_snapshots_intraday') ? { ts: '2026-11-04T15:32:00+05:30' }
          : sql.includes('MAX(date) AS d FROM hist_candles_daily') ? { d: '2026-11-04' }
          : null,
        all: async () => ({ results: [] }),
        bind: (..._args: unknown[]) => DB.prepare(sql),
      }) };
      const run = {
        env: { DB }, agent: 'data_pipeline', check: () => {}, input: () => {},
        find: (finding: { title: string }) => findings.push(finding),
        completeScope: (scope: string) => scopes.push(scope),
      } as unknown as AgentRun;
      await dataPipeline(run);
      expect(findings.map(f => f.title)).not.toContain('Live NIFTY candles have stopped arriving');
      expect(findings.map(f => f.title)).not.toContain('Live NIFTY ticks have stopped');
      expect(findings.map(f => f.title)).not.toContain('Heavyweight constituent ticks are missing');
      expect(scopes).toContain('live_feed');
      expect(scopes).toContain('option_chain');
    } finally {
      vi.useRealTimers();
    }
  });
});
