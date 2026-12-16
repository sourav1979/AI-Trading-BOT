---
name: security-review-trading
description: Use when reviewing code, config or logs in the trading bot for security problems: leaked secrets, credentials in .env or code, unsafe logging, unsafe endpoints, or actions outside the allowed resources. Run before any commit or deploy.
---

# Security review for the trading bot

Rules come from `AI_TRADING_AGENTS.md` sections 1, 2 and 8. This skill is a checklist. It does not change code by itself.

## Secrets
- Nothing secret in code, logs, Telegram messages, UI text, errors or commit messages.
- `.env`, `*.key`, `*.pem` and `.dev.vars` are never committed. Check `.gitignore` covers them.
- AI, broker and MCP credentials live in Settings (AES-GCM encrypted in D1), not `.env`. Flag any new `.env` entry for a service key.
- Bootstrap secrets (Telegram token, admin hash, master key, ingest HMAC, VPS token) become Worker secrets. Flag any that are read from the app at runtime.

## Scope
- Only allowed resources: Worker `ai-trading-bot`, D1 `ai-trading-db`, Vectorize `ai-trading-vector-index`, R2 `aibot`, and the Oracle VPS. Flag any reference to another Worker, D1 database, repository or server, or to Zerodha/Kite.
- Deploy scripts must check the target name against the allowlist and abort otherwise.

## Endpoints and input
- Telegram buttons work only from the authorized chat ID, are single-use, and expire.
- Check that every route validates its input and checks the session or HMAC.
- No user data in URL query strings.

## Logging
- Every D1 write has a `db_operation_logs` entry.
- Error stack traces are scrubbed of secrets before storage or display.

## Output
Findings table: severity, file and line, issue, fix. Mark each as "must fix before commit" or "note". Do not print any secret value in the report, only its name.
