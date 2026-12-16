// Read-only monitoring for the LangGraph analysis workflow: the declared graph (nodes and edges) and the most recent runs
// with the path each one took through it. Mounted under /api, behind the same session check as every dashboard route.
// Nothing here starts a run, changes a setting or places an order.
import { Hono } from 'hono';
import type { AppContext } from '../env';
import { ANALYSIS_EDGES, ANALYSIS_NODES } from '../ai/workflow';

const workflow = new Hono<AppContext>();

interface RunRow { id: string; at: string; trigger: string; status: string; detail: string; finished_at: string | null }
interface SpanRow { run_id: string; seq: number; node: string; started_at: string; duration_ms: number; status: string; detail: string }

workflow.get('/', async c => {
  const requested = Number(c.req.query('limit') ?? 20);
  const limit = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 1), 50) : 20;
  const runs = (await c.env.DB.prepare('SELECT id, at, trigger, status, detail, finished_at FROM ai_analysis_runs ORDER BY at DESC LIMIT ?')
    .bind(limit).all<RunRow>()).results;
  const ids = runs.map(r => r.id);
  // Runs before the trace existed have no spans; they are listed without a path.
  const spans = ids.length
    ? (await c.env.DB.prepare(`SELECT run_id, seq, node, started_at, duration_ms, status, detail FROM ai_workflow_spans WHERE run_id IN (${ids.map(() => '?').join(',')}) ORDER BY run_id, seq`)
        .bind(...ids).all<SpanRow>()).results
    : [];
  const byRun = new Map<string, SpanRow[]>();
  for (const s of spans) byRun.set(s.run_id, [...(byRun.get(s.run_id) ?? []), s]);
  return c.json({
    graph: { nodes: ANALYSIS_NODES, edges: ANALYSIS_EDGES },
    runs: runs.map(r => ({
      ...r,
      path: (byRun.get(r.id) ?? []).map(s => ({ node: s.node, status: s.status, durationMs: s.duration_ms, startedAt: s.started_at, detail: s.detail })),
    })),
  });
});

export default workflow;
