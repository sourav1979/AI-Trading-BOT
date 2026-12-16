// RAG memory over the Vectorize index (Workers AI bge-base-en-v1.5, 768 dims). Documents: news items embedded by the news
// jobs ("news:<id prefix>"), end-of-day reflections ("refl:<date>"), closed trades with their outcome ("trade:<id>"), and
// daily global-markets and MCP summaries ("macro:<date>", "mcp:<date>"). Vectors carry no text, so the text is read back
// from D1 by id (news and reflections from their own tables, the rest from rag_documents).
import { RunnableLambda } from '@langchain/core/runnables';
import type { Env } from '../env';
import { logSystemError, nowIso, write } from '../lib/db';

export type DocType = 'NEWS' | 'REFLECTION' | 'CLOSED_TRADE' | 'GLOBAL_MARKETS' | 'MCP_SNAPSHOT' | 'AGENT_MEMORY' | 'KNOWLEDGE';
export interface Memory { kind: DocType; date: string | null; text: string; score: number; outcome?: string | null; agent?: string | null }
export interface RagDocument { id: string; docType: Exclude<DocType, 'NEWS' | 'REFLECTION'>; date: string; symbol: string; text: string; outcome: string | null; runId?: string | null }

const TEXT_LIMIT = 1200;   // characters of text kept per document, and sent to the embedder

// Batch knowledge refreshes to stay within the Worker's subrequest budget.
// A failure propagates so callers never count a failed embedding as indexed.
export async function indexDocuments(env: Env, documents: RagDocument[]) {
  for (let offset = 0; offset < documents.length; offset += 20) {
    const docs = documents.slice(offset, offset + 20).map(d => ({ ...d, text: d.text.slice(0, TEXT_LIMIT) }));
    const vectors = await embed(env, docs.map(d => d.text));
    if (vectors.length !== docs.length || vectors.some(v => v.length !== 768 || v.some(n => !Number.isFinite(n)))) {
      throw new Error('Invalid knowledge embedding batch');
    }
    await write(env, { table: 'rag_documents', op: 'UPSERT', source: 'rag.knowledge' }, docs.map(d => env.DB.prepare(`INSERT INTO rag_documents (id, doc_type, doc_date, symbol, text, outcome, created_at)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7) ON CONFLICT(id) DO UPDATE SET
      doc_type = ?2, doc_date = ?3, symbol = ?4, text = ?5, outcome = ?6, created_at = ?7`)
      .bind(d.id, d.docType, d.date, d.symbol, d.text, d.outcome, nowIso())));
    await env.VECTORS.upsert(docs.map((d, i) => ({ id: d.id, values: vectors[i], metadata: { doc_type: d.docType, date: d.date, symbol: d.symbol } })));
  }
}

export async function embed(env: Env, texts: string[]): Promise<number[][]> {
  const r = (await env.AI.run('@cf/baai/bge-base-en-v1.5', { text: texts })) as { data: number[][] };
  return r.data;
}

// Stores a document's text in D1 and its embedding in Vectorize. Re-indexing the same id overwrites both.
export async function indexDocument(env: Env, doc: RagDocument) {
  const text = doc.text.slice(0, TEXT_LIMIT);
  await env.DB.prepare(`INSERT INTO rag_documents (id, doc_type, doc_date, symbol, text, outcome, created_at, run_id) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
    ON CONFLICT(id) DO UPDATE SET text = ?5, outcome = ?6, created_at = ?7, run_id = COALESCE(?8, run_id)`)
    .bind(doc.id, doc.docType, doc.date, doc.symbol, text, doc.outcome, nowIso(), doc.runId ?? null).run();
  const [vec] = await embed(env, [text]);
  await env.VECTORS.upsert([{ id: doc.id, values: vec, metadata: { doc_type: doc.docType, date: doc.date, symbol: doc.symbol } }]);
}

// Indexes a document without holding up the caller: failures are logged, never thrown.
export function indexDocumentSafe(env: Env, doc: RagDocument) {
  return indexDocument(env, doc).catch(e => logSystemError(env, 'rag.index', 'WARN', e));
}

// LangChain entry point to the same retrieval: query text in, memories out (same result as retrieve()). The workflow uses
// it for prediction context, so the retriever can be swapped or traced like any other LangChain component.
export const memoryRetriever = (env: Env, topK = 8, strict = false) =>
  RunnableLambda.from((query: string): Promise<Memory[]> => retrieve(env, query, topK, strict));

export async function retrieve(env: Env, query: string, topK = 8, strict = false): Promise<Memory[]> {
  try {
    const [vec] = await embed(env, [query.slice(0, 2000)]);
    const res = await env.VECTORS.query(vec, { topK, returnMetadata: 'indexed' });
    const out: Memory[] = [];
    for (const m of res.matches) {
      if (m.id.startsWith('news:')) {
        const n = await env.DB.prepare('SELECT title, source, published_at FROM macro_news_feed WHERE id >= ? AND id < ? LIMIT 1')
          .bind(m.id.slice(5), `${m.id.slice(5)}g`).first<{ title: string; source: string; published_at: string | null }>();
        if (n) out.push({ kind: 'NEWS', date: n.published_at, text: `${n.title} (${n.source})`, score: m.score });
      } else if (m.id.startsWith('refl:')) {
        const r = await env.DB.prepare('SELECT date, summary FROM eod_reflections WHERE date = ?').bind(m.id.slice(5)).first<{ date: string; summary: string }>();
        if (r) out.push({ kind: 'REFLECTION', date: r.date, text: r.summary.slice(0, 600), score: m.score });
      } else if (/^(trade|macro|mcp|lesson|agent-day|knowledge):/.test(m.id)) {
        const d = await env.DB.prepare('SELECT doc_type, doc_date, symbol, text, outcome FROM rag_documents WHERE id = ?').bind(m.id).first<{ doc_type: DocType; doc_date: string; symbol: string; text: string; outcome: string | null }>();
        if (d) out.push({ kind: d.doc_type, date: d.doc_date, text: d.text, score: m.score, outcome: d.outcome, agent: d.doc_type === 'AGENT_MEMORY' ? d.symbol : null });
      }
    }
    return out;
  } catch (error) {
    if (strict) throw error;
    return []; // retrieval is optional context; the caller still has live data
  }
}

export async function recentHeadlines(env: Env, limit = 10) {
  return (await env.DB.prepare('SELECT title, source, published_at FROM macro_news_feed ORDER BY published_at DESC LIMIT ?').bind(limit)
    .all<{ title: string; source: string; published_at: string | null }>()).results;
}

// What the memory holds right now, for the AI chat and the dashboard: stored documents by type, the sizes of the
// source tables, and the Vectorize index's own description. Read-only; failures leave that part empty.
export async function ragStatus(env: Env) {
  const [byType, sources, vectors] = await Promise.all([
    env.DB.prepare('SELECT doc_type, COUNT(*) AS documents, MAX(created_at) AS last_indexed_at FROM rag_documents GROUP BY doc_type')
      .all<{ doc_type: string; documents: number; last_indexed_at: string }>().then(r => r.results).catch(() => []),
    env.DB.prepare(`SELECT (SELECT COUNT(*) FROM macro_news_feed) AS news_items, (SELECT COUNT(*) FROM eod_reflections) AS reflections,
      (SELECT COUNT(*) FROM mcp_snapshots) AS mcp_snapshots, (SELECT COUNT(*) FROM global_macro_quotes) AS global_quotes`)
      .first<Record<string, number>>().catch(() => null),
    env.VECTORS.describe().catch(() => null),
  ]);
  return {
    embeddingModel: '@cf/baai/bge-base-en-v1.5 (768 dimensions)',
    retrievedInto: ['analysis prompts (AI Suggestion, Trader Neo runs, predictor and refiner)', 'AI chat'],
    indexedDocuments: byType,
    sourceTables: sources,
    vectorIndex: vectors,
  };
}

export async function indexReflection(env: Env, date: string, summary: string) {
  const [vec] = await embed(env, [summary.slice(0, 2000)]);
  await env.VECTORS.upsert([{ id: `refl:${date}`, values: vec, metadata: { doc_type: 'REFLECTION', date, symbol: 'NIFTY' } }]);
}
