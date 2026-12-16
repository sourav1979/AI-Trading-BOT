// Data & DB Logs → RAG & Vectorize: which stores are RAG memory (the Vectorize index and the text it reads back) and which
// are ordinary D1, with row counts, the documents indexed by type, and the Vectorize index's own description.
import { useState } from 'react';
import { api, fmtTime } from '../../api';
import { Empty, ErrorNotice, useAction, useApi } from '../common';

interface Store { table: string; role: string; rows: number | null }
interface RagStatus {
  rag: {
    embeddingModel: string; retrievedInto: string[];
    indexedDocuments: { doc_type: string; documents: number; last_indexed_at: string }[] | null;
    sourceTables: Record<string, number> | null;
    vectorIndex: { dimensions?: number; vectorCount?: number; vectorsCount?: number } | null;
    stores: Store[];
  };
  d1: { stores: Store[] };
}

const fmt = (n: number | null | undefined) => (n === null || n === undefined ? '—' : n.toLocaleString('en-IN'));

function StoreTable({ title, badge, stores, tone }: { title: string; badge: string; stores: Store[]; tone: string }) {
  return (
    <div className="card">
      <h2 style={{ marginBottom: 10 }}>{title} <span className={`badge ${tone}`} style={{ fontWeight: 700 }}>{badge}</span></h2>
      {stores.length ? (
        <div className="table-wrap"><table>
          <thead><tr><th>Table</th><th>What it holds</th><th>Rows</th></tr></thead>
          <tbody>{stores.map(s => <tr key={s.table}><td className="mono small">{s.table}</td><td className="small">{s.role}</td><td>{fmt(s.rows)}</td></tr>)}</tbody>
        </table></div>
      ) : <Empty title="No stores reported" />}
    </div>
  );
}

export function RagStoresView() {
  const { data, error, reload } = useApi(() => api.get<RagStatus>('/logs/rag'));
  const act = useAction();
  const [note, setNote] = useState<string | null>(null);
  const backfill = () => act.run(async () => {
    const r = await api.post<{ closedTrades: number; failedTrades: number; days: number }>('/logs/rag/backfill');
    setNote(`Indexed ${r.closedTrades} closed trade(s) (${r.failedTrades} failed) and the last ${r.days} day(s) of daily context.`);
    reload();
  });
  if (!data) return <><ErrorNotice error={error} />{!error && <p className="muted">Loading RAG status…</p>}</>;
  const r = data.rag;
  const vectors = r.vectorIndex?.vectorCount ?? r.vectorIndex?.vectorsCount ?? null;
  return (
    <>
      <ErrorNotice error={error ?? act.error} />
      <div className="row" style={{ marginBottom: 12 }}>
        <button className="btn" disabled={act.busy} onClick={backfill}>{act.busy ? 'Backfilling…' : 'Backfill RAG memory'}</button>
        <span className="muted small">Indexes closed trades and the last 7 days of daily context. Safe to run again.</span>
      </div>
      {note && <p className="small" style={{ marginBottom: 12 }}>{note}</p>}
      <div className="grid grid-4" style={{ marginBottom: 14 }}>
        <div className="card stat"><span className="label">Vectorize vectors</span><span className="value">{fmt(vectors)}</span><span className="muted small">index ai-trading-vector-index</span></div>
        <div className="card stat"><span className="label">Dimensions</span><span className="value">{fmt(r.vectorIndex?.dimensions ?? null)}</span><span className="muted small">{r.embeddingModel}</span></div>
        <div className="card stat"><span className="label">RAG documents indexed</span><span className="value">{fmt(r.indexedDocuments?.reduce((a, d) => a + d.documents, 0) ?? null)}</span><span className="muted small">in rag_documents</span></div>
        <div className="card stat"><span className="label">Retrieved into</span><span className="value small">{r.retrievedInto.length}</span><span className="muted small">{r.retrievedInto.join(' · ')}</span></div>
      </div>

      <div className="grid grid-2" style={{ marginBottom: 14 }}>
        <StoreTable title="RAG & Vectorize stores" badge="RAG" tone="warn" stores={r.stores} />
        <StoreTable title="Normal D1 stores" badge="D1" tone="" stores={data.d1.stores} />
      </div>

      <div className="card">
        <h2 style={{ marginBottom: 10 }}>Indexed documents by type</h2>
        {r.indexedDocuments?.length ? (
          <div className="table-wrap"><table>
            <thead><tr><th>Document type</th><th>Documents</th><th>Last indexed</th></tr></thead>
            <tbody>{r.indexedDocuments.map(d => <tr key={d.doc_type}><td>{d.doc_type}</td><td>{fmt(d.documents)}</td><td className="small">{fmtTime(d.last_indexed_at)}</td></tr>)}</tbody>
          </table></div>
        ) : <Empty title="Nothing indexed yet">Closed trades, daily summaries and agent memory appear here once they are written.</Empty>}
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <h2 style={{ marginBottom: 10 }}>Source sizes</h2>
        <div className="account-metrics">
          <div className="card stat"><span className="label">News items</span><span className="value">{fmt(r.sourceTables?.news_items)}</span></div>
          <div className="card stat"><span className="label">Reflections</span><span className="value">{fmt(r.sourceTables?.reflections)}</span></div>
          <div className="card stat"><span className="label">MCP snapshots</span><span className="value">{fmt(r.sourceTables?.mcp_snapshots)}</span></div>
          <div className="card stat"><span className="label">Global quotes</span><span className="value">{fmt(r.sourceTables?.global_quotes)}</span></div>
        </div>
      </div>
    </>
  );
}
