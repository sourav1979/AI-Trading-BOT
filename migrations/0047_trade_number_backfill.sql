-- Fills trade numbers left empty by 0046: SQLite's strftime has no %y, so the two-digit year is taken from %Y instead.
-- Only rows with no number are touched, in opening order within each expiry (NIFTY-<day><MON><yy>-<seq>).
UPDATE paper_trades SET trade_no = 'NIFTY-'
  || strftime('%d', COALESCE(expiry, date(opened_at)))
  || upper(substr('JANFEBMARAPRMAYJUNJULAUGSEPOCTNOVDEC', CAST(strftime('%m', COALESCE(expiry, date(opened_at))) AS INTEGER) * 3 - 2, 3))
  || substr(strftime('%Y', COALESCE(expiry, date(opened_at))), 3, 2)
  || '-'
  || printf('%04d', (SELECT COUNT(*) FROM paper_trades p2
       WHERE COALESCE(p2.expiry, date(p2.opened_at)) = COALESCE(paper_trades.expiry, date(paper_trades.opened_at))
         AND (p2.opened_at < paper_trades.opened_at OR (p2.opened_at = paper_trades.opened_at AND p2.id <= paper_trades.id))))
WHERE trade_no IS NULL;
