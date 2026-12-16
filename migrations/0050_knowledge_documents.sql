-- Adds KNOWLEDGE rows: our own study notes on market and derivatives topics (summaries written in our own words from
-- public learning material, each with its source link). Shared by every agent and model in retrieval, never a trade rule.
-- SQLite cannot widen a CHECK constraint in place, so the table is rebuilt with its rows and index kept.
CREATE TABLE rag_documents_new (
  id TEXT NOT NULL PRIMARY KEY,
  doc_type TEXT NOT NULL CHECK (doc_type IN ('CLOSED_TRADE', 'GLOBAL_MARKETS', 'MCP_SNAPSHOT', 'AGENT_MEMORY', 'KNOWLEDGE')),
  doc_date TEXT NOT NULL,
  symbol TEXT NOT NULL DEFAULT 'NIFTY',
  text TEXT NOT NULL,
  outcome TEXT,
  created_at TEXT NOT NULL
) WITHOUT ROWID;

INSERT INTO rag_documents_new (id, doc_type, doc_date, symbol, text, outcome, created_at)
SELECT id, doc_type, doc_date, symbol, text, outcome, created_at FROM rag_documents;

DROP TABLE rag_documents;
ALTER TABLE rag_documents_new RENAME TO rag_documents;

CREATE INDEX rag_documents_type_date ON rag_documents (doc_type, doc_date);
