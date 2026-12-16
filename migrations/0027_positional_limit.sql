-- Separate open-trade limit for POSITIONAL trades. Intraday trades keep using max_open_positions (existing setting).
-- While either limit is reached, scheduled AI runs wait; a manual execute still goes ahead, with a warning.
ALTER TABLE limits ADD COLUMN max_open_positional INTEGER NOT NULL DEFAULT 3 CHECK (max_open_positional >= 1);
