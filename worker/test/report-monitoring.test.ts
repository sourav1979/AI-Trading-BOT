import { describe, expect, it, vi } from 'vitest';
import { communicationFlow, systemHealth } from '../src/agents/checks';
import type { AgentRun } from '../src/agents/core';

function fakeRun(agent: 'communication_flow' | 'system_health', models: unknown[] = [], detail = 'Daily write budget reached') {
  const findings: { title: string }[] = [];
  const mutations: string[] = [];
  const DB = { prepare: (sql: string) => {
    const query: any = {
      bind: () => query,
      first: async () => sql.includes('broker_connections') ? { name: 'Angel', broker: 'angelone' } : null,
      all: async () => ({ results: sql.includes('FROM ai_providers') ? models
        : sql.includes('FROM daemon_heartbeats') ? [{ daemon: 'atb-live', status: 'PAUSED', last_seen_at: new Date().toISOString(), detail }] : [] }),
      run: async () => { mutations.push(sql); return {}; },
    };
    return query;
  } };
  return { findings, mutations, run: {
    env: { DB }, agent, check: () => {}, input: () => {}, completeScope: () => {},
    find: (f: { title: string }) => findings.push(f),
  } as unknown as AgentRun };
}

describe('daily report monitoring regressions', () => {
  it('keeps provider configuration unchanged for temporary 403 and reports untested models without calls', async () => {
    const { run, findings, mutations } = fakeRun('communication_flow', [
      { id: 'one', name: 'Temporary', model: 'm', enabled: 1, last_test_status: 'FAIL', last_test_detail: 'HTTP 403 rate limit' },
      { id: 'two', name: 'New', model: 'm', enabled: 1, last_test_at: null },
    ]);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      await communicationFlow(run);
      expect(mutations).toEqual([]);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(findings.map(f => f.title)).toContain('AI model Temporary test failed');
      expect(findings.map(f => f.title)).toContain('AI model New has not been tested');
    } finally { fetchSpy.mockRestore(); }
  });
  it('does not call a write-budget pause a broker rate limit', async () => {
    const { run, findings } = fakeRun('system_health');
    await systemHealth(run);
    expect(findings.map(f => f.title)).toContain('atb-live reports PAUSED');
    expect(findings.map(f => f.title)).not.toContain('Live feed is waiting on broker rate limit');
  });
  it('still reports a confirmed broker rate limit', async () => {
    const { run, findings } = fakeRun('system_health', [], 'exceeding access rate');
    await systemHealth(run);
    expect(findings.map(f => f.title)).toContain('Live feed is waiting on broker rate limit');
  });
});
