-- Run lineage, step 1 (docs/AI_ORCHESTRATION_DESIGN.md). One run_id per prediction run already exists on trade_tickets,
-- ai_model_votes, ai_workflow_spans and ai_usage_log. This adds it to the trades and to the RAG documents made from trades,
-- so a trade, its outcome and its memory can be traced back to the run that produced it.
ALTER TABLE paper_trades ADD COLUMN run_id TEXT;
ALTER TABLE rag_documents ADD COLUMN run_id TEXT;
CREATE INDEX IF NOT EXISTS idx_paper_trades_run ON paper_trades (run_id);
CREATE INDEX IF NOT EXISTS idx_rag_documents_run ON rag_documents (run_id);

-- Backfill from the ticket each trade was opened from.
UPDATE paper_trades
   SET run_id = (SELECT t.run_id FROM trade_tickets t WHERE t.id = paper_trades.ticket_id)
 WHERE run_id IS NULL;

-- Backfill the closed-trade memory documents ("trade:<trade id>") from their trades.
UPDATE rag_documents
   SET run_id = (SELECT t.run_id FROM paper_trades p JOIN trade_tickets t ON t.id = p.ticket_id WHERE 'trade:' || p.id = rag_documents.id)
 WHERE run_id IS NULL AND id LIKE 'trade:%';
