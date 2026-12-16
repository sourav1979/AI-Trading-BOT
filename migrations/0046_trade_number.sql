-- Unique trade number for every trade, read as NIFTY-<expiry>-<seq>, e.g. NIFTY-28OCT26-0001. The sequence restarts for each
-- expiry. A trade with no expiry is numbered from its opening date. Existing trades are numbered in opening order.
ALTER TABLE paper_trades ADD COLUMN trade_no TEXT;

UPDATE paper_trades SET trade_no = 'NIFTY-'
  || strftime('%d', COALESCE(expiry, date(opened_at)))
  || upper(substr('JANFEBMARAPRMAYJUNJULAUGSEPOCTNOVDEC', CAST(strftime('%m', COALESCE(expiry, date(opened_at))) AS INTEGER) * 3 - 2, 3))
  || strftime('%y', COALESCE(expiry, date(opened_at)))
  || '-'
  || printf('%04d', (SELECT COUNT(*) FROM paper_trades p2
       WHERE COALESCE(p2.expiry, date(p2.opened_at)) = COALESCE(paper_trades.expiry, date(paper_trades.opened_at))
         AND (p2.opened_at < paper_trades.opened_at OR (p2.opened_at = paper_trades.opened_at AND p2.id <= paper_trades.id))));

CREATE UNIQUE INDEX IF NOT EXISTS idx_paper_trades_trade_no ON paper_trades (trade_no);
