# AI_TRADING_AGENTS.md — Guardrails for ai-trading-bot

Binding rules for every human or AI agent working on this project. If anything else conflicts with this file, this file wins.
Full design: `docs/IMPLEMENTATION_PLAN.md`. Do not modify, rename or overwrite any `AGENTS.md` file.

## 1. Isolation
- All code lives in this repository. Push only to your own `origin` remote.
- **Allowed Cloudflare resources:** Worker `ai-trading-bot`, D1 `ai-trading-db`, Vectorize `ai-trading-vector-index` (768 dimensions, cosine), R2 `aibot`.
- **Never touch** (read, modify, deploy to, bind, call, log into, or report on) any Cloudflare resource, repository, broker account or server that is not on the allowlist above, and **anything Zerodha** (other than the Varsity exception below).
- **Exception (approved by the user):** read-only study of `https://zerodha.com/varsity/` for private use. Fetch one page at a time with a pause between requests. Store only original summaries in the private RAG store, each with a link back to its source lesson. No verbatim copying, no re-publishing, no commercial use, and no account, login or trading connection to Zerodha. Kite stays skipped by the daily health run.
- The only server in scope is the **Oracle Cloud VPS** (`VPS_HOST`, region ap-mumbai-1, VM.Standard.A1.Flex). Verify the host before every VPS action.
- Read-only Cloudflare listings filter to our allowlisted names only and never print or count other resources.
- Deploy and provisioning scripts must check the target name against the allowlist above and abort otherwise.

## 2. Secrets
- Never commit `.env`, `*.key`, `*.pem` or `.dev.vars`. Never print secrets in logs, Telegram messages, UI, errors or commit messages.
- **Connections only through the UI:** AI models, brokers and MCP servers are entered only through Settings panels (each with a Test button), stored AES-GCM encrypted in D1, and never read from `.env` by the running app. The Angel One values in `.env` are for Phase 0 spike scripts only.
- **Bootstrap secrets** from `.env` become Worker secrets: Telegram bot token and chat ID, the admin password hash, the master encryption key, the ingest HMAC secret, the VPS gateway token. Telegram values saved in Settings override the secrets.
- The admin password and recovery codes are stored only as hashes and never in code or docs.

## 3. Trading limits (enforced on the server; the UI only mirrors them)
- **Lots:** 1–50 per order, a hard cap. Rewards can never raise it.
- **Muzzle:** at most **5 lots** when `confidence_multiplier < 0.6`.
- **Auto-trades:** at most `max_auto_trades_per_day` (default 1). When reached, auto-execution stops.
- **Daily loss limit:** default **1.5% of user-defined capital**. Hitting it stops auto-trades; manual trades are allowed with a warning banner. It also triggers Tier 3/4 (paper only).
- **Open positions:** max 2 (default).
- **Intraday only,** SELL spreads included. Forced square-off at **15:15 IST** by default (configurable 15:00–15:20): limit order at the best bid or ask, then a market order after 10 s. Applies to paper trades too.
- **Stop-loss:** every ticket must have one; a ticket without SL is rejected.
- **Orders:** sliced by the exchange freeze quantity (read from config, never hard-coded). Short spreads fill the **hedge leg first**, confirm the fill, then sell; if the short leg fails, unwind the hedge.
- **Exhaustion:** reject fresh entries if the move so far is more than **65%** of the expected daily range (50% in Tier 2).
- **Premium breakeven:** required move = live ATM premium × **1.15**. It must fit within the expected move that's left for the day.
- **Gap dead-band:** see `docs/IMPLEMENTATION_PLAN.md` §2.4.
  - If |gap| > 0.2%, all fresh entries are blocked 09:15–09:30. A backing score of at least 75/100 is needed (100 in Tier 2).
  - Otherwise NO_TRADE, with rule-based re-checks every 5 min until 10:15.
- **Reward and punishment tiers, and the lowest-multiplier rule:** see §7 of the plan. Leaving any tier requires the user's Telegram `/proceed`.
- **Kill switch:** always available. Live auto-trading is enabled only after a paper burn-in and explicit user approval.

## 4. Data sources
- **No scraping of exchange web UIs** (NSE or BSE websites). Exchange data comes only from official Bhavcopy archives, broker APIs and NSE MCP tools.
- Global index and commodity quotes may come from the Playwright scraper on the VPS, at low frequency, with API fallbacks.
- **All broker API calls go through the VPS broker gateway** (static IP). The Worker never calls brokers directly.

## 5. AI usage
- When the engine is **Stopped**, analysis uses zero AI tokens. Chat works whenever at least one AI model has passed its Test.
- Monitoring agents are **deterministic, with zero tokens**. The LLM is used only for predictions, the Refiner, chat, and "Explain with AI" on request, plus the 00:00 IST daily health run, which asks an AI model to diagnose a failed test only (§7).
- The Refiner can never loosen a risk rule.
- Embeddings use Workers AI `bge-base-en-v1.5` (768 dimensions) only. Never mix embedding models in the index.

## 6. MCP
- MCP tools are **read-only**. Any tool that can place, modify, cancel or exit an order or position is always blocked. Unknown tools are blocked by default. Blocked calls are logged.

## 7. Agents and approvals
- Agents run fixes only from a fixed list, and only after the user taps **Proceed** on Telegram. If there's no reply, the default is **Hold** (nothing is done).
- **Exception (approved by the user):** the 00:00 IST daily health run tests every enabled AI model, MCP server, data source and broker, and may apply these fixes without Telegram approval: `RETRY`, `CLEAR_COOLDOWN` (AI models only, clears a cooldown row) and `WAIT_AND_RETRY` (30 s, then retest). At most two retests per item. An AI model picks the action, and the run never changes keys, URLs, models, trading limits or broker sessions. Broker tests are read-only, and Kite (Zerodha) is skipped. The result goes to Telegram.
- Agents never run arbitrary shell commands, change code, or touch resources outside §1.
- Telegram buttons work only from the authorized chat ID, are single-use, and expire.

## 8. Logging
- Every D1 write records an entry in `db_operation_logs` (`target_table`, `operation_type`, `record_count`, `status`, `detailed_reason`).
- Failures keep their full stack traces (with secrets scrubbed) for "Copy Error for AI Debugging".

## 9. Git
- Commit with `-m` (no editor). Push only to your own `origin`. Never force-push `main`.
