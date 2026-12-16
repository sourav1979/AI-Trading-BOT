// Shared runner for panel "Test Connection" buttons: timed steps, stored history, last-test fields.
import type { Env } from '../env';
import { errorDetail, scrub, write } from './db';

export interface TestStep { step: string; status: 'PASS' | 'FAIL' | 'SKIP'; detail: string; ms: number }

export class TestRun {
  steps: TestStep[] = [];
  private started = Date.now();
  constructor(private env: Env) {}

  async step<T>(name: string, fn: () => Promise<T>, describe: (v: T) => string = v => String(v ?? '')): Promise<T | undefined> {
    const t = Date.now();
    try {
      const v = await fn();
      this.steps.push({ step: name, status: 'PASS', detail: scrub(this.env, describe(v)).slice(0, 500), ms: Date.now() - t });
      return v;
    } catch (e) {
      this.steps.push({ step: name, status: 'FAIL', detail: errorDetail(this.env, e).split('\n')[0].slice(0, 500), ms: Date.now() - t });
      return undefined;
    }
  }

  skip(name: string, detail: string) { this.steps.push({ step: name, status: 'SKIP', detail, ms: 0 }); }

  get passed() { return this.steps.length > 0 && this.steps.every(s => s.status !== 'FAIL'); }

  // Records the run in connection_tests and stamps last_test_* on the target row.
  async finish(kind: 'ai' | 'broker' | 'mcp' | 'data_source' | 'telegram', targetId: string, table?: string) {
    const status = this.passed ? 'PASS' : 'FAIL';
    const latency = Date.now() - this.started;
    const summary = this.steps.map(s => `${s.status === 'PASS' ? '✓' : s.status === 'FAIL' ? '✗' : '–'} ${s.step}`).join(' · ');
    const stmts = [this.env.DB.prepare('INSERT INTO connection_tests (kind, target_id, status, latency_ms, steps_json) VALUES (?, ?, ?, ?, ?)')
      .bind(kind, targetId, status, latency, JSON.stringify(this.steps))];
    if (table) {
      stmts.push(this.env.DB.prepare(`UPDATE ${table} SET last_test_at = ?, last_test_status = ?, last_test_detail = ? WHERE id = ?`)
        .bind(new Date().toISOString(), status, summary.slice(0, 1000), targetId));
    }
    await write(this.env, { table: 'connection_tests', op: 'BATCH', source: `test.${kind}` }, stmts);
    return { status, latencyMs: latency, steps: this.steps };
  }
}
