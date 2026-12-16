-- NSE equity-derivatives (F&O) trading holidays. Source: NSE holiday master (api/holiday-master?type=trading, segment FO),
-- circulars NSE/CMTR/71775 and NSE/CMTR/72260 (15 Jan added). The VPS live daemon re-syncs this table from NSE daily,
-- so later years and NSE revisions arrive without a migration. Weekend entries are kept for information only.
ALTER TABLE market_holidays ADD COLUMN segment TEXT NOT NULL DEFAULT 'FO';
ALTER TABLE market_holidays ADD COLUMN source TEXT NOT NULL DEFAULT 'migration';
ALTER TABLE market_holidays ADD COLUMN updated_at TEXT;

INSERT OR REPLACE INTO market_holidays (date, description, segment, source, updated_at) VALUES
  ('2026-01-15', 'Municipal Corporation Election - Maharashtra', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-01-26', 'Republic Day', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-02-15', 'Mahashivratri (Sunday)', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-03-03', 'Holi', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-03-21', 'Id-Ul-Fitr (Ramadan Eid) (Saturday)', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-03-26', 'Shri Ram Navami', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-03-31', 'Shri Mahavir Jayanti', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-04-03', 'Good Friday', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-04-14', 'Dr. Baba Saheb Ambedkar Jayanti', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-05-01', 'Maharashtra Day', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-05-28', 'Bakri Id', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-06-26', 'Muharram', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-08-15', 'Independence Day (Saturday)', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-09-14', 'Ganesh Chaturthi', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-10-02', 'Mahatma Gandhi Jayanti', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-10-20', 'Dussehra', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-11-08', 'Diwali Laxmi Pujan (Sunday) — Muhurat trading session, timing announced by NSE circular', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-11-10', 'Diwali-Balipratipada', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-11-24', 'Prakash Gurpurb Sri Guru Nanak Dev', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  ('2026-12-25', 'Christmas', 'FO', 'migration', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'));
