// LangGraph analysis workflow: the declared topology, the routing guard, the real runAnalysis wiring (skip and error paths),
// and tracing that never breaks a run. The engine and agent runtime are replaced with small fakes; the stage code is real.
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { ANALYSIS_EDGES, ANALYSIS_NODES, compileWorkflow, runWorkflow, type NodeFn } from '../src/ai/workflow';
import { runAnalysis } from '../src/ai/pipeline';

vi.setConfig({ testTimeout: 20_000 });

const fx = vi.hoisted(() => ({
  snap: null as any,
  readinessThrows: false,
}));

vi.mock('../src/engine/signals', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  loadLimits: async () => ({ capital_inr: 0, daily_loss_limit_pct: 0 }),
  systemTier: async () => 1,
  computeSnapshot: async () => fx.snap,
  storeSnapshot: async () => 'snap-1',
}));

vi.mock('../src/agents/core', async orig => ({
  ...(await orig<Record<string, unknown>>()),
  runAgent: async (env: unknown, agent: string, _every: number, fn: (run: unknown) => Promise<void>) => {
    if (agent === 'data_readiness' && fx.readinessThrows) throw new Error('readiness exploded');
    await fn({ env, check() {}, input() {}, find() {} });
  },
}));

// A D1 stand-in: every query returns nothing; batches and statements are recorded so the trace can be inspected.
function fakeEnv() {
  const batches: any[][] = [];
  const prepare = (sql: string) => {
    const s: any = {
      sql, args: [] as unknown[],
      bind(...a: unknown[]) { s.args = a; return s; },
      first: async () => null,
      all: async () => ({ results: [] }),
      run: async () => ({}),
    };
    return s;
  };
  const env: any = { DB: { prepare, batch: async (stmts: any[]) => { batches.push(stmts); return []; } } };
  return { env, batches };
}

const notReadySnap = () => ({
  live: false,
  dataAges: { nifty1m: null, chain: null, vix1m: null, globalQuotes: null, dailyCandle: null },
  indicators: { superTrend: null, macd: null },
  blocks: [], gap: { state: 'OK' }, intradayEntryOpen: true, direction: 'NEUTRAL', spot: 0,
});

// Trace rows as the graph wrote them: [node, status].
const traceOf = (batches: any[][]) => (batches.at(-1) ?? []).map((s: any) => [s.args[2], s.args[5]]);

describe('analysis workflow topology', () => {
  it('every declared edge uses a known node or START/END, and every node is reachable from START', () => {
    const known = new Set<string>([...ANALYSIS_NODES, 'START', 'END']);
    for (const e of ANALYSIS_EDGES) { expect(known.has(e.from)).toBe(true); expect(known.has(e.to)).toBe(true); }
    const reached = new Set<string>(['START']);
    let grew = true;
    while (grew) {
      grew = false;
      for (const e of ANALYSIS_EDGES) if (reached.has(e.from) && !reached.has(e.to)) { reached.add(e.to); grew = true; }
    }
    for (const n of ANALYSIS_NODES) expect(reached.has(n)).toBe(true);
  });
});

describe('workflow routing and tracing', () => {
  const stub = (route: Record<string, string>): Record<(typeof ANALYSIS_NODES)[number], NodeFn<any>> =>
    Object.fromEntries(ANALYSIS_NODES.map(n => [n, async (ctx: any) => { ctx.visited = [...(ctx.visited ?? []), n]; return { next: route[n] ?? 'END' }; }])) as any;

  it('refuses a jump the topology does not declare, and records that node as ERROR', async () => {
    const graph = compileWorkflow<any>(stub({ readiness: 'validate' }));   // readiness -> validate is not declared
    const ctx: any = { env: {}, spans: [] as any[] };
    await expect(runWorkflow(graph, ctx)).rejects.toThrow('undeclared step');
    expect(ctx.spans.at(-1)).toMatchObject({ node: 'readiness', status: 'ERROR' });
  });

  const toPrecheck = { readiness: 'gate', gate: 'local', local: 'predict', predict: 'refine', refine: 'validate', validate: 'persist', persist: 'precheck' };

  it('routes a passing pre-trade check to the trade stage', async () => {
    const graph = compileWorkflow<any>(stub({ ...toPrecheck, precheck: 'trade', trade: 'END' }));
    const ctx: any = { env: {}, spans: [] as any[] };
    await runWorkflow(graph, ctx);
    expect(ctx.visited).toEqual(['readiness', 'gate', 'local', 'predict', 'refine', 'validate', 'persist', 'precheck', 'trade']);
  });

  it('routes a refused ticket to the refusal notice and never to the trade stage', async () => {
    const graph = compileWorkflow<any>(stub({ ...toPrecheck, precheck: 'refused', refused: 'END' }));
    const ctx: any = { env: {}, spans: [] as any[] };
    await runWorkflow(graph, ctx);
    expect(ctx.visited).toContain('refused');
    expect(ctx.visited).not.toContain('trade');
  });

  it('follows the declared path and records each visited node in order', async () => {
    const graph = compileWorkflow<any>(stub({ readiness: 'gate', gate: 'END' }));
    const ctx: any = { env: {}, spans: [] as any[] };
    await runWorkflow(graph, ctx);
    expect(ctx.visited).toEqual(['readiness', 'gate']);
    expect(ctx.spans.map((s: { node: string; status: string }) => [s.node, s.status])).toEqual([['readiness', 'OK'], ['gate', 'OK']]);
  });
});

describe('runAnalysis through the workflow', () => {
  beforeEach(() => {
    fx.snap = notReadySnap(); fx.readinessThrows = false;
    // A scheduled run retries readiness every 30 s (the production behaviour); run those waits immediately here.
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void) => { fn(); return 0; }) as unknown as typeof setTimeout);
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('a scheduled run with data not ready stops at the gate and writes the trace', async () => {

    const { env, batches } = fakeEnv();
    const result = await runAnalysis(env, 'SCHEDULE');
    expect(result.status).toBe('SKIPPED_NOT_READY');
    expect(traceOf(batches)).toEqual([['readiness', 'OK'], ['gate', 'SKIPPED']]);
  });

  it('an error in the readiness stage propagates as before and is still traced', async () => {

    const { env, batches } = fakeEnv();
    fx.readinessThrows = true;
    await expect(runAnalysis(env, 'SCHEDULE')).rejects.toThrow('readiness exploded');
    expect(traceOf(batches)).toEqual([['readiness', 'ERROR']]);
  });

  it('a failing trace write never changes the outcome of the run', async () => {

    const { env } = fakeEnv();
    env.DB.batch = async () => { throw new Error('D1 unavailable'); };
    const result = await runAnalysis(env, 'SCHEDULE');
    expect(result.status).toBe('SKIPPED_NOT_READY');
  });
});
