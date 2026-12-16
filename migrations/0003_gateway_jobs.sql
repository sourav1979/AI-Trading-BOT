-- Work queue between the Worker and the VPS broker gateway. The VPS connects outbound only:
-- it claims jobs over HTTPS (HMAC-signed) and posts results back. Payloads holding credentials are encrypted.
CREATE TABLE gateway_jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                                 -- broker.test, broker.quote, …
  payload_enc TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'RUNNING', 'DONE', 'FAILED', 'EXPIRED')),
  result_json TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  claimed_at TEXT,
  finished_at TEXT,
  expires_at TEXT NOT NULL
);
CREATE INDEX idx_gateway_jobs_status ON gateway_jobs (status, created_at);
