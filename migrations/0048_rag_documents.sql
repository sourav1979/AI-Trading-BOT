-- Text behind the Vectorize RAG memory for records that are not news or reflections: closed trades with their outcome,
-- daily global-markets and MCP summaries. Vectors carry no text, so retrieval reads the text back from this table by id.
CREATE TABLE rag_documents (
  id TEXT NOT NULL PRIMARY KEY,                       -- trade:<id>, macro:<IST date>, mcp:<IST date>, lesson:<agent>:<date>:<source>, agent-day:<agent>:<date>
  doc_type TEXT NOT NULL CHECK (doc_type IN ('CLOSED_TRADE', 'GLOBAL_MARKETS', 'MCP_SNAPSHOT', 'AGENT_MEMORY')),
  doc_date TEXT NOT NULL,                             -- IST trading day, YYYY-MM-DD
  symbol TEXT NOT NULL DEFAULT 'NIFTY',               -- the agent id for AGENT_MEMORY rows
  text TEXT NOT NULL,
  outcome TEXT,                                       -- WIN / LOSS / SCRATCH for trades, NULL otherwise
  created_at TEXT NOT NULL
) WITHOUT ROWID;

CREATE INDEX rag_documents_type_date ON rag_documents (doc_type, doc_date);
