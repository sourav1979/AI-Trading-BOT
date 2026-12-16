// LangGraph workflow layer for the prediction run. The graph owns the order of the stages and the routing between them
// (which stage runs next). The stage bodies stay in ai/pipeline.ts, unchanged in behaviour. Each stage is traced: one span
// per node (start, duration, OK / SKIPPED / ERROR) is written to ai_workflow_spans after the run, so the monitoring page
// can show the real path a run took. Tracing never throws into the run.
import { StateGraph, Annotation, START, END } from '@langchain/langgraph';
import type { Env } from '../env';
import { nowIso } from '../lib/db';

export interface Span { node: string; startedAt: string; durationMs: number; status: 'OK' | 'SKIPPED' | 'ERROR'; detail: string }
// What a node returns: the next node (or END) and a short detail for the trace.
export interface NodeOut { next: string; detail?: string; skipped?: boolean }
export interface Edge { from: string; to: string; when: string }

// The analysis workflow as data. The compiled LangGraph uses it, and so does the monitoring view and the 3D map.
export type AnalysisNode = (typeof ANALYSIS_NODES)[number];
export const ANALYSIS_NODES = ['readiness', 'gate', 'local', 'predict', 'unavailable', 'refine', 'validate', 'persist', 'precheck', 'trade', 'refused'] as const;
export const ANALYSIS_EDGES: Edge[] = [
  { from: 'START', to: 'readiness', when: 'always' },
  { from: 'readiness', to: 'gate', when: 'readiness check completed' },
  { from: 'readiness', to: 'END', when: 'readiness check failed' },
  { from: 'gate', to: 'local', when: 'data ready and no hard block' },
  { from: 'local', to: 'predict', when: 'always: local models recorded as shadow voters, then the consensus runs' },
  { from: 'gate', to: 'END', when: 'not ready (scheduled) or hard block' },
  { from: 'predict', to: 'unavailable', when: 'no AI model answered' },
  { from: 'predict', to: 'refine', when: 'consensus proposed a trade' },
  { from: 'predict', to: 'validate', when: 'consensus is NO_TRADE' },
  { from: 'unavailable', to: 'END', when: 'always' },
  { from: 'refine', to: 'validate', when: 'always' },
  { from: 'validate', to: 'persist', when: 'always' },
  { from: 'persist', to: 'precheck', when: 'validated trade in AUTO mode' },
  { from: 'persist', to: 'END', when: 'NO_TRADE, rejected, or MANUAL mode' },
  { from: 'precheck', to: 'trade', when: 'pre-trade checks pass' },
  { from: 'precheck', to: 'refused', when: 'pre-trade checks refuse the ticket' },
  { from: 'trade', to: 'END', when: 'always' },
  { from: 'refused', to: 'END', when: 'always' },
];

const State = Annotation.Root({
  next: Annotation<string>({ reducer: (_old, value) => value, default: () => 'readiness' }),
});

// Shared per-run context, passed to every node through the LangGraph config (not through graph state).
export interface TracedContext { env: Env; spans: Span[] }
export type NodeFn<C extends TracedContext> = (ctx: C) => Promise<NodeOut>;

// Build and compile the graph. Each node's conditional routing only accepts the targets declared in ANALYSIS_EDGES,
// so an undeclared jump fails loudly instead of silently changing the workflow.
export function compileWorkflow<C extends TracedContext>(nodes: Record<(typeof ANALYSIS_NODES)[number], NodeFn<C>>) {
  let graph: any = new StateGraph(State);
  for (const name of ANALYSIS_NODES) {
    graph = graph.addNode(name, async (_state: unknown, config: { configurable?: { ctx?: C } }) => {
      const ctx = config.configurable?.ctx;
      if (!ctx) throw new Error('workflow: missing run context');
      const startedAt = nowIso();
      const started = Date.now();
      try {
        const out = await nodes[name](ctx);
        ctx.spans.push({ node: name, startedAt, durationMs: Date.now() - started, status: out.skipped ? 'SKIPPED' : 'OK', detail: (out.detail ?? '').slice(0, 300) });
        if (!ANALYSIS_EDGES.some(e => e.from === name && e.to === out.next))
          throw new Error(`workflow: ${name} routed to undeclared step "${out.next}"`);
        return { next: out.next };
      } catch (e) {
        ctx.spans.push({ node: name, startedAt, durationMs: Date.now() - started, status: 'ERROR', detail: (e as Error).message.slice(0, 300) });
        throw e;
      }
    });
  }
  graph = graph.addEdge(START, 'readiness');
  for (const name of ANALYSIS_NODES) {
    const targets = ANALYSIS_EDGES.filter(e => e.from === name).map(e => (e.to === 'END' ? END : e.to));
    if (!targets.length) continue;
    const map = Object.fromEntries(targets.map(t => [t, t]));
    graph = graph.addConditionalEdges(name, (s: { next: string }) => (s.next === 'END' ? END : s.next), map);
  }
  return graph.compile();
}

// Runs the compiled graph for one analysis run. Node errors propagate to the caller after their span is recorded.
export async function runWorkflow<C extends TracedContext>(graph: { invoke: (input: unknown, config: unknown) => Promise<unknown> }, ctx: C): Promise<void> {
  await graph.invoke({}, { configurable: { ctx }, recursionLimit: 25 });
}

// Writes the spans of one run. Monitoring data only: a failure here is logged by the caller's usual path, never raised.
export async function saveSpans(env: Env, runId: string, spans: Span[]): Promise<void> {
  if (!spans.length) return;
  const stmts = spans.map((s, i) => env.DB.prepare('INSERT INTO ai_workflow_spans (run_id, seq, node, started_at, duration_ms, status, detail) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bind(runId, i, s.node, s.startedAt, s.durationMs, s.status, s.detail));
  await env.DB.batch(stmts);
}
