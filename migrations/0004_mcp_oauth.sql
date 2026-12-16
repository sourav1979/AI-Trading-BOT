-- MCP servers that require an OAuth sign-in (e.g. TradingView): new auth_type 'oauth' plus encrypted OAuth state.
-- SQLite can't alter a CHECK constraint, so mcp_servers is rebuilt. Dropping it would cascade-delete mcp_tools
-- (ON DELETE CASCADE), so the tool rows are copied aside first and restored afterwards.
PRAGMA defer_foreign_keys = true;

CREATE TABLE mcp_tools_backup AS SELECT * FROM mcp_tools;

CREATE TABLE mcp_servers_new (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  transport TEXT NOT NULL CHECK (transport IN ('http', 'sse', 'json_http')),
  url TEXT NOT NULL,
  auth_type TEXT NOT NULL DEFAULT 'none' CHECK (auth_type IN ('none', 'bearer', 'api_key_header', 'custom_headers', 'oauth')),
  auth_enc TEXT,
  oauth_enc TEXT,                                     -- encrypted JSON: endpoints, client id/secret, access/refresh tokens
  oauth_status TEXT CHECK (oauth_status IN ('SIGNED_IN', 'SIGN_IN_REQUIRED', 'EXPIRED')),
  oauth_expires_at TEXT,
  timeout_ms INTEGER NOT NULL DEFAULT 15000,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_test_at TEXT,
  last_test_status TEXT CHECK (last_test_status IN ('PASS', 'FAIL')),
  last_test_detail TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT INTO mcp_servers_new (id, name, transport, url, auth_type, auth_enc, timeout_ms, enabled, last_test_at, last_test_status, last_test_detail, created_at, updated_at)
SELECT id, name, transport, url, auth_type, auth_enc, timeout_ms, enabled, last_test_at, last_test_status, last_test_detail, created_at, updated_at FROM mcp_servers;

DROP TABLE mcp_servers;
ALTER TABLE mcp_servers_new RENAME TO mcp_servers;

DELETE FROM mcp_tools;
INSERT INTO mcp_tools (server_id, tool_name, description, classification, user_allowed, discovered_at)
SELECT server_id, tool_name, description, classification, user_allowed, discovered_at FROM mcp_tools_backup;
DROP TABLE mcp_tools_backup;

-- In-flight sign-ins: the random state is single-use and expires after 10 minutes.
CREATE TABLE mcp_oauth_pending (
  state TEXT PRIMARY KEY,
  server_id TEXT NOT NULL,
  verifier_enc TEXT NOT NULL,                         -- PKCE code_verifier (encrypted)
  redirect_uri TEXT NOT NULL,
  return_to TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
