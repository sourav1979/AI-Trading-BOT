import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '../src/env';
import { cleanLearningValue, learningReader, readLearningDataset, readKnowledge, sharedLearningContext, visibleColumn } from '../src/ai/learning-access';
import { retrieve } from '../src/ai/rag';
import { hmacHex, requirePredictorSignature } from '../src/lib/hmac';
import learning from '../src/routes/learning';
import { AgentRun } from '../src/agents/core';
vi.mock('../src/ai/rag', () => ({ retrieve: vi.fn(async () => [{ kind: 'KNOWLEDGE', text: 'Gamma changes delta', score: 0.8 }]) }));

function fakeEnv() {
  const notes = Array.from({ length: 151 }, (_, i) => ({ id: `knowledge:${i < 120 ? 'v-' : ''}${String(i).padStart(3, '0')}`, text: `Original note ${i}`, symbol: 'Risk', doc_date: '2026-10-31' }));
  const queries: string[] = [];
  const prepare = (sql: string) => {
    queries.push(sql);
    let args: unknown[] = [];
    const statement = {
      bind: (...values: unknown[]) => { args = values; return statement; },
      first: async () => sql.includes('snapshot_json') ? { date: '2026-10-30', snapshot_json: '{"agents":[],"localModels":[]}' } : { documents: 151, varsity_notes: 120 },
      all: async () => {
        if (sql.includes('sqlite_master')) return { results: ['rag_documents', 'model_metrics', 'sessions', 'admin_auth', 'agent_state', 'ai_providers'].map(name => ({ name })) };
        if (sql.startsWith('PRAGMA')) return { results: [ { name: 'id', type: 'TEXT', pk: 1 }, { name: 'text', type: 'TEXT', pk: 0 }, { name: 'api_key_enc', type: 'TEXT', pk: 0 }, { name: 'model', type: 'TEXT', pk: 0 } ] };
        if (sql.includes("doc_type = 'KNOWLEDGE'")) return { results: notes.slice(Number(args[1]), Number(args[1]) + Number(args[0])) };
        return { results: [{ id: '1', text: '{"lesson":"Check risk","api_key":"hidden"}', model: 'test' }, { id: '2', text: 'Next record' }] };
      },
    };
    return statement;
  };
  return { env: { DB: { prepare }, PREDICTOR_HMAC_SECRET: 'predictor-test-secret-12345' } as unknown as Env, queries };
}
beforeEach(() => vi.mocked(retrieve).mockClear());
describe('shared learning data access', () => {
  it('offers all business datasets while excluding authentication and credentials', async () => {
    const { env } = fakeEnv();
    expect((await learningReader(env).catalog()).datasets).toEqual(['rag_documents', 'model_metrics', 'ai_providers']);
    expect(visibleColumn('ai_providers', 'extra_json')).toBe(false);
    expect(visibleColumn('ai_providers', 'model')).toBe(true);
    expect(visibleColumn('rag_documents', 'payload', 'BLOB')).toBe(false);
  });
  it('rejects SQL input, private tables, unknown tables and unbounded pages', async () => {
    const { env, queries } = fakeEnv();
    for (const name of ['rag_documents; DROP TABLE paper_trades', 'sessions', 'admin_auth', 'agent_state', 'unknown']) {
      await expect(readLearningDataset(env, name)).rejects.toThrow();
    }
    await expect(readLearningDataset(env, 'rag_documents', 0, 1000)).rejects.toThrow();
    expect(queries.some(sql => /DROP|DELETE|UPDATE|INSERT/.test(sql))).toBe(false);
  });
  it('pages through every full knowledge document, including all 120 Varsity notes', async () => {
    const { env } = fakeEnv();
    const first = await readKnowledge(env, 0, 100), second = await readKnowledge(env, first.nextOffset!, 100);
    expect(first.rows).toHaveLength(100); expect(second.rows).toHaveLength(51); expect(second.nextOffset).toBeNull();
    expect([...first.rows, ...second.rows].filter(r => String(r.id).startsWith('knowledge:v-'))).toHaveLength(120);
  });
  it('selects shareable columns and recursively removes credentials inside JSON cells', async () => {
    const { env, queries } = fakeEnv();
    const page = await readLearningDataset(env, 'rag_documents', 0, 1);
    expect(page.nextOffset).toBe(1);
    expect(JSON.stringify(page.rows)).toContain('Check risk');
    expect(JSON.stringify(page.rows)).not.toContain('hidden');
    expect(queries.at(-1)).not.toContain('api_key_enc');
    expect(queries.at(-1)).toContain('ORDER BY "id" LIMIT ? OFFSET ?');
  });
  it('redacts bootstrap secrets and structured credentials from reference text', () => {
    const { env } = fakeEnv();
    expect(cleanLearningValue(env, { lesson: env.PREDICTOR_HMAC_SECRET, nested: { access_token: 'hidden', note: 'okay' } })).toEqual({ lesson: '<PREDICTOR_HMAC_SECRET>', nested: { note: 'okay' } });
  });
  it('every agent can use the common reader without an AI call or trading action', async () => {
    const { env } = fakeEnv();
    const run = new AgentRun(env, 'execution_guardian');
    expect((await run.learning.knowledge()).rows).toHaveLength(100);
    expect((await run.learning.search('gamma'))[0].kind).toBe('KNOWLEDGE');
    expect(run.checks).toBe(0); // Making data available is not counted as a performed check.
  });
  it('shares cached context containing RAG, the D1 catalog and performance references', async () => {
    const { env } = fakeEnv();
    const context = await sharedLearningContext(env, 'model_metrics gamma');
    expect(context).toMatchObject({ knowledge: { varsity_notes: 120 }, mode: 'READ_ONLY_REFERENCE', memories: [{ kind: 'KNOWLEDGE' }], datasets: ['rag_documents', 'model_metrics', 'ai_providers'] });
    expect(await sharedLearningContext(env, 'model_metrics gamma')).toBe(context);
    expect(retrieve).toHaveBeenCalledTimes(1);
  });
  it('requires predictor HMAC for local-model research endpoints', async () => {
    const { env } = fakeEnv();
    const app = new Hono<any>(); app.use('/api/predictor/*', requirePredictorSignature); app.route('/api/predictor/learning', learning);
    const path = '/api/predictor/learning/knowledge', body = '{"offset":0,"limit":100}', ts = String(Date.now());
    expect((await app.request(path, { method: 'POST', body }, env)).status).toBe(401);
    const sig = await hmacHex(env.PREDICTOR_HMAC_SECRET!, `${ts}.${path}.${body}`);
    const response = await app.request(path, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-ATB-Timestamp': ts, 'X-ATB-Signature': sig } }, env);
    expect(response.status).toBe(200); expect((await response.json() as { rows: unknown[] }).rows).toHaveLength(100);
  });
});
