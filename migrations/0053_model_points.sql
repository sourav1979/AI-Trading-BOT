-- User decision 2026-11-02: AI models keep a 1.00 confidence multiplier. Their direction accuracy is tracked on a separate
-- points score (1.00 = trusted; below 0.20 = not trusted). A wrong direction call lowers it, a correct one restores it.
ALTER TABLE regime_state ADD COLUMN points REAL NOT NULL DEFAULT 1.0;
