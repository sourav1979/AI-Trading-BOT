# ai-trading-bot — Implementation Plan

Status: planning (no application code yet) · Last updated: 2026-10-11
Source: the Master Specification plus the user's answers recorded in §2. Items marked **PENDING** wait on user answers listed in §12.

---

## 1. Ground rules

- All code lives in this repository, with a single GitHub remote.
- The only Cloudflare resources used are the Worker `ai-trading-bot`, the D1 database `ai-trading-db` and the Vectorize index `ai-trading-vector-index` (768 dimensions, cosine). The optional R2 bucket is `aibot`.
- Never touch any other Worker or D1 database in the account. Deploy scripts refuse any resource name outside this allowlist.
- Guardrails live in `AI_TRADING_AGENTS.md`; any existing `AGENTS.md` is never modified.
- **Connections only through the UI:** AI models, brokers and MCP servers are entered only through Settings panels, each with a **Test Connection** button. The running app never reads them from `.env`. The Angel One values in `.env` are used only by Phase 0 spike scripts.
- Bootstrap secrets come from `.env` and are uploaded as Worker secrets: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, the admin password hash, `MASTER_ENC_KEY`, `INGEST_HMAC_SECRET`, `VPS_GATEWAY_TOKEN`.
- No direct scraping of the exchange's web UI. Exchange data comes only from Bhavcopy archives, broker APIs and the NSE MCP.

## 2. Confirmed decisions

### 2.1 Login
- Username `Admin` plus the user-chosen password. It's stored only as a hash and can be changed from Settings.
- After the password, a **6-digit OTP via the Telegram bot**, valid for 5 minutes.
- A session lasts 12 hours. **5 failed attempts in a row lock the account for 15 minutes.**
- **10 single-use backup recovery codes** are shown once at setup and stored as hashes; they allow login if Telegram fails.
- A **dedicated new Telegram bot** is used for ai-trading-bot only, never shared with other projects. Its token and chat ID start as Worker secrets taken from `.env`. **The values saved in Settings (D1) take priority over the secrets** and apply immediately, with no redeploy.

### 2.2 Chat
- Chat is available when **at least one AI model has passed its Test** and is active.
- It works even while the Start/Stop Analysis engine is Stopped.

### 2.3 Limits Panel (Settings)
| Setting | Value |
|---|---|
| Max lots per order | 1–50 hard cap; the muzzle cap of 5 applies when `confidence_multiplier < 0.6` |
| Max auto-trades per day | default 1 |
| Forced square-off time | default **15:15 IST**, adjustable from 15:00 to 15:20 |
| Square-off method | Limit order at the best bid or ask, falling back to a **market order after 10 s** |
| Capital base | A **fixed capital amount you enter** in the Limits Panel. An optional toggle uses the broker's available margin at 09:15 IST instead |
| Daily loss limit | Default **1.5% of capital**. When hit, **auto-trades stop**. Manual trades are still allowed, with a warning banner |
| Max open positions | Default **2** |
| Min Volatility Confidence Gauge | **≥ 60%** in normal mode; **≥ 75%** in Tier 2 |
| Scope | All trades are intraday, including SELL spreads. Square-off rules apply to paper trades too |

### 2.4 Gap dead-band (0.2%)
- Gap % = (first NIFTY tick at 09:15:00 − official previous close) / previous close × 100.
- If |Gap| ≤ 0.2%, it's a normal open and standard evaluation applies right away.
- If |Gap| > 0.2%, the rule is active.
- The **wait window runs 09:15–09:30**, and the Opening Range is that window's high and low. **All fresh entries are blocked** during the window, whether market or limit orders.
- **Structural backing:** a score out of 100, with each condition worth **25 points** by default. The **pass score is 75**, i.e. at least 3 of the 4 conditions. Both the weights and the pass score can be changed in Settings. The conditions:
  1. The **average** % move of Dow, Nasdaq, S&P 500 and DAX at their previous close is > 0.5% in the gap's direction.
  2. DXY moved > 0.3% in the opposite direction.
  3. **Both** volume PCR and OI PCR are > 1.15 for a gap-up, or < 0.85 for a gap-down.
  4. Spot or futures price is **testing** a major OI wall (within **±25 points**, adjustable) or breaking it. There must also be **fresh writing** on that strike: OI up **> 20%** (adjustable) over the opening window compared with pre-market.
- After the window, ORB is checked against CPR together with the Volatility Confidence Gauge.
- If signals conflict, the result is **NO_TRADE**. The engine then re-checks **every 5 minutes from 09:30 to 10:15**, then returns to the normal interval. These re-checks are **rule-based only, with no LLM tokens**. The LLM is called only once the rules confirm the dead-band has resolved and a viable setup has formed.

### 2.5 Telegram alerts and approvals
- In auto-trade mode, trades run without Telegram approval once all hard gates pass. Approval is requested **only in abnormal situations**, such as margin blocks, volatility anomalies or broker disconnects.
- If you don't reply, the default is **Hold**: the trade is cancelled, and for system fixes nothing is done and the current safe state is kept.
- Critical errors and executed trades are sent **immediately**. Routine digests are sent **once at 16:45 IST**.
- **Quiet hours are 18:00–08:00 IST.** Non-critical messages are held back during them and sent at 08:00; critical alerts and logging carry on.
- Monitoring agents use **deterministic code only, with zero LLM tokens**. An AI explanation is generated only when you click **"Explain with AI"** or ask for an audit report.
- Telegram buttons only work from the authorized chat ID, are single-use, and expire.

## 3. Corrections to the spec (from the workspace review)
1. Claude has no embeddings API. Embeddings use **Workers AI `bge-base-en-v1.5`** (768 dimensions, no user key needed). The whole index uses this one model.
2. Brokers don't serve 5 years of historical option chains. They're backfilled from the **NSE F&O Bhavcopy archives**; the parser handles both the old format and UDiFF (July 2024 onward).
3. The spot index has no volume, so VWAP and POC use a continuous near-month **futures** series. **India VIX** history is added to the backfill.
4. Broker APIs need the **static IP**, so every broker call, including the Test button, goes through the **VPS broker gateway**. A minimal gateway is built in Phase 1.
5. Kite and Upstox tokens expire every day. The UI has a "Login with Kite/Upstox" button and an expiry banner.
6. Cloudflare cron runs on UTC: 09:15 IST = 03:45 UTC, 16:45 = 11:15, 18:30 = 13:00. A holiday calendar is required.
7. Lot size and freeze quantity come from the instrument master and are stored in config, not hard-coded.
8. The RAG latency target is about 150 ms; "sub-millisecond" is not achievable.
9. MCP servers that only speak stdio are hosted on the VPS and exposed over HTTP/SSE through a Cloudflare Tunnel.

## 4. Architecture

**Cloudflare Worker `ai-trading-bot`**
- Serves the React UI (static assets) and the `/api/*` REST and SSE endpoints, with login, OTP and the Telegram webhook.
- Bindings: `DB` (D1), `VECTORS` (Vectorize), `AI` (Workers AI), `ARCHIVE` (R2).
- Cron jobs: analysis tick, news, agents, EOD reflection, broker login check.

**Oracle VPS** (static IP, PM2, outbound-only `cloudflared` tunnel)
- The broker gateway, which also proxies orders.
- Daemons: backfill, live tick→candle and chain snapshotter, Bhavcopy sync, Playwright scraper, exit and square-off monitor.
- TradingView and NSE MCP servers.
- The VPS-side agent probes: security, PM2 and the watchdog.

**Links** (updated in Phase 1: no inbound connections to the VPS, no domain needed)
- VPS → Worker: HMAC-signed POSTs to `/api/ingest/*` and `/api/gateway/*`.
- Worker → VPS: the Worker queues jobs in `gateway_jobs`; the VPS broker gateway claims them every ~2 s over HTTPS and posts results back. Credentials in job payloads are encrypted at rest and wiped once the job finishes.
- **Mutual watchdog:** each side alerts Telegram if the other goes silent.

**Folders:** `worker/`, `web/`, `migrations/`, `vps/`, `scripts/spikes/`, `tests/`, `docs/`.

**D1 tables**
- **Settings and connections:** `ai_system_settings`, `limits`, `admin_auth`, `recovery_codes`, `sessions`, `broker_connections`, `ai_providers`, `ai_usage_log`, `mcp_servers`, `mcp_tools`, `connection_tests`.
- **Market data:** `instruments`, `market_config`, `market_holidays`, `hist_candles_daily`, `hist_candles_1m`, `chain_snapshots_eod`, `chain_snapshots_intraday`, `global_macro_quotes`, `macro_news_feed`, `macro_calendar_events`.
- **Logs and agents:** `db_operation_logs`, `system_error_logs`, `daemon_heartbeats`, `agent_findings`, `agent_heartbeats`, `agent_evidence`, `agent_scorecards`, `canary_tests`, `telegram_approvals`, `security_findings`.
- **Analysis and trading:** `signal_snapshots`, `data_readiness_checks`, `ai_analysis_runs`, `trade_tickets` (original + refined + validated), `orders`, `positions`, `paper_trades`, `daily_trade_counter`.
- **Learning:** `regime_state`, `eod_reflections`, `reward_ledger`.
- **Chat and RAG:** `chat_sessions`, `chat_messages`, `vector_docs`.

## 5. Settings panels (all secrets AES-GCM encrypted; each panel has a Test button)

- **AI Model Connections**
  - Fields: name, provider type (Anthropic, Gemini, OpenAI-compatible, Custom HTTP), API key, base URL, model dropdown, extra fields, use (analysis, chat, refiner), priority/failover, daily budget, enabled.
  - Test: one tiny live request, showing ✅ or ❌, latency, the exact error, and "Copy Error for AI Debugging".
  - Also on this panel: the **Activate AI** toggle (disabled until a model passes its test), the Start/Stop Analysis button, the interval selector (30 min / 1 hr / 2 hr) and the temperature slider (0.0–1.0, default 0.2).
- **Broker Connections**
  - **Angel One:** API key, client ID, PIN and TOTP secret; logs in automatically.
  - **Kite (Zerodha):** API key and secret, plus a daily login button. **Inactive by default.** The system never calls, tests or connects to Zerodha unless you add credentials yourself.
  - **Upstox:** API key and secret, a redirect URI pre-filled with the Worker callback, plus a daily login button.
  - Test (through the VPS gateway): login, profile/funds, NIFTY LTP and a 5-second WebSocket check, with ✅/❌ per step.
  - Also on this panel: "Set as active broker", session status and expiry.
- **MCP Servers**
  - Fields: name, transport (HTTP/SSE/JSON), URL, auth, timeout, enabled.
  - Test: handshake, tool list, and one read-only call.
  - **Read-only policy:** order, modify, cancel and exit tools are always blocked; unknown tools are blocked by default.
- **Data Sources:** market-data API connections (provider, API key, enabled, priority) for global quotes, each with a Test button that shows a live quote for each of the 7 instruments. The scraper is listed as the automatic fallback.
- **Limits Panel:** see §2.3.
- **Account:** change password; regenerate recovery codes.

## 6. Agents (12)

Detection is deterministic and runs at all times. LLM use is limited to the AI prediction, the Refiner (#11), the chat, and on-demand "Explain with AI". Every finding goes to `agent_findings`, appears in the UI's Agent Findings view, and is sent to Telegram according to §2.5. Fix actions come from a **fixed list** and only run after you tap **Proceed** in Telegram.

| # | Agent | Job |
|---|---|---|
| 1 | System Health | PM2 processes, CPU/RAM/disk, tunnel, Worker errors, cron runs, D1/Vectorize health |
| 2 | Communication Flow | VPS↔Worker↔gateway↔broker calls: delays, failures, session expiry, WebSocket disconnects |
| 3 | Data Pipeline | Freshness, gaps and anomalies in candles, chain, global quotes, Bhavcopy and backfill |
| 4 | News Feed | RSS run success, item counts, duplicates, embedding failures |
| 5 | AI Prediction Validator | Ticket format, agreement with the engine, strikes and expiry exist, SL and premium sanity, quoted data is real. Tracks accuracy |
| 6 | Trade Execution Guardian | Pre-trade checklist, fills, slippage, hedge-first order, broker reconciliation, 15:15 square-off |
| 7 | Functional Checker | Scheduled calls to every endpoint and connection test |
| 8 | Security Vulnerability | **Live checks run continuously** (log audits, secret leaks, SSH monitoring). **Heavy package and OS vulnerability scans run daily at 07:00 IST**; during quiet hours only critical findings are sent immediately. Covers package vulnerabilities, secrets in git or logs, login and OTP abuse, Telegram callback abuse, unprotected endpoints, token permissions, and on the VPS: open ports, SSH logs, OS updates, key and `.env` permissions, credential-encryption checks. **Every fix or package update needs Telegram approval and waits for it** |
| 9 | Unauthorized Trade Detection | Every **1 min** in market hours, compares the broker's order book and positions with the system's tickets. Manual trades and any order without a ticket, above caps, outside hours or from an unknown IP are **flagged and sent as Telegram alerts only, never blocked** |
| 10 | Prediction Data Readiness | Before each prediction: are all inputs present, valid and fresh? **Required:** 1-min candles, option chain, VIX, indicators. **Optional:** news, global quotes, MCP chart, RAG. **Staleness limits:** live price, option chain and VIX ≤ **2 min**; global quotes and news ≤ **30 min**; daily candles and Bhavcopy ≤ **24 h**. If required data is missing or stale: **3 retries, 30 s apart**, then the cycle is skipped and logged to `db_operation_logs`. If optional data is missing: log a warning and continue |
| 11 | Prediction Refiner | A **second AI call** on the draft ticket. It adjusts strikes, entry, SL, target and confidence, and **may give its own independent prediction, including a different direction**. It can never loosen a risk rule. The UI shows the original and refined tickets **side by side** with the reasons. Uses a **different connected model** from the one that made the prediction (e.g., Claude predicts, Gemini refines). If no second model is configured or it fails its test, it **falls back to the same model** |

| 12 | **Coordination Manager** | Supervises agents 1–11 and checks that each one does its job honestly (details in §6.1) |

### 6.1 Coordination Manager (agent 12)
Deterministic, with zero LLM tokens (consistent with §2.5). For every agent it checks:
- **Ran on schedule:** each run leaves a heartbeat. A missed or late run is flagged.
- **Proof of work:** every run must record evidence: what it checked, row counts, timestamps, and hashes of its inputs. A run that reports "all OK" with missing or reused evidence is flagged as possible **cheating**, e.g. returning a cached result or skipping steps.
- **Spot re-checks:** a random sample of each agent's conclusions is independently re-verified and compared.
- **Known-answer tests (canaries):** synthetic faults planted only in **sandbox/test tables**, e.g. a fake stale candle, a fake order with no matching ticket in the paper ledger, a fake leaked secret string. The responsible agent must catch them; missing a canary is a failure. Canaries never touch real trading or broker data. They run in the **08:30 IST pre-market check** and at **random times during market hours, about every 2 hours**.
- **Cross-agent consistency:** contradictions are flagged, e.g. the Data Pipeline agent says the feed is fresh while the Readiness agent says it's stale.
- **Behaviour checks:**
  - **Validator (5):** a 100% approval rate is flagged as rubber-stamping.
  - **Refiner (11):** a refined ticket that loosens any risk rule is flagged.
  - **AI prediction:** quoted figures that don't exist in the data are flagged.
  - **Execution Guardian (6):** trades that went through a failed check are flagged.
- **Agent scorecard:** each agent has a trust score and history, shown in the UI under Agent Findings and in the Learning Graph.

**Telegram flow:** when an agent isn't working properly, the Coordination Manager sends the agent's name, what went wrong, the evidence, and its recommendation, with buttons **[🏆 Reward] [⚠️ Punish] [Ignore]**. You may reply with your own explanation, which is logged with the decision. No reply means no change. Every decision is recorded in `agent_scorecards` and `reward_ledger`.

**Who watches the Coordination Manager:** the Functional Checker (7) and the VPS mutual watchdog check its heartbeat. If it goes silent, a Telegram alert is sent.

**Agent trust score (0–100):**
- **Punish:** lowers the score. **Below 60 the agent is DEGRADED**: the Coordination Manager double-checks all its findings, and its fix suggestions need your explicit Telegram confirmation. For the AI agents (prediction model and Refiner), Punish also counts as a loss toward that model's multiplier (§7).
- **Reward:** raises the score and restores a DEGRADED agent to trusted.
- **Praise prompts:** when an agent catches a **real** problem, the Coordination Manager also sends **[🏆 Reward] [⚠️ Punish] [Ignore]**, so good work can be acknowledged.

**Prediction flow:** Readiness (10) → AI prediction → Refiner (11) → Validator (5) → manual review or auto-execution → Execution Guardian (6) → broker → Unauthorized Trade Detection (9).

## 7. Reward and punishment system

**Only executed trades count**, both paper and live. Predictions that weren't traded, filtered signals and `NO_TRADE` don't change anything.
- **Win:** the trade hit its target, or closed with **net profit** before the stop-loss was hit.
- **Loss:** the stop-loss was hit, or the trade closed at a net loss (e.g., at square-off).
- **Scratch:** a trade that closes at exactly ₹0 net after charges counts as neither a win nor a loss. The multiplier doesn't change, loss streaks are neither increased nor reset, and it doesn't count toward a recovery win streak.

Results are written to `reward_ledger` for **both the prediction model and the Refiner model** (once, if they're the same model), **plus an aggregate system score**. That makes it possible to compare Claude and Gemini.

**Confidence multiplier**
- Starts at **1.0**.
- **+0.05 after a win**, capped at **1.0**.
- **−0.10 after a loss**, with a floor of **0.3**.
- Status becomes `TRUSTED` after a win and `PUNISHED` after a loss.
- The spec's muzzle (≤ 5 lots when the multiplier is below 0.6) also applies.
- **Governing multiplier:** the **lowest** of the prediction-model, Refiner-model and system multipliers sets the lot cap and muzzle for the next trade. If any one of them is in a penalty tier, the whole system follows that tier until its recovery rules are met.

| Tier | Trigger | Effect | Way out |
|---|---|---|---|
| 1 | **2 losses in a row** | Lot cap **10** (20% of 50) | **2 wins in a row** **+** your **`/proceed`** on Telegram |
| 2 | **3 losses in a row**, or one trade losing **≥ 1.0% of capital** | **Auto-trading keeps running**, capped at **5 lots**. The regime is marked `PUNISHED` in D1, a warning event is logged in the Learning Graph, and **stricter entry filters** apply: gap-backing pass score **100/100**; Volatility Confidence Gauge **≥ 75%**; exhaustion cutoff **≤ 50%** (instead of 65%); the prediction and Refiner models must **agree exactly on direction and strikes** | **2 wins in a row** **+** **`/proceed`** |
| 3/4 | Daily loss limit (**1.5% of capital**) breached, **or 5 losses in a row** | **Paper trading only** | **5 successful paper trades in a row** **+** **`/proceed`** |

Rewards can never go above the 50-lot hard cap or override any limit. A **Learning Graph** shows the multiplier, status, streaks and tier history for each model and overall. A reward/punishment summary is included in the 16:45 digest.

## 8. Phases

### Phase 0 — Guardrails and spikes
- `.gitignore` is done and the repo is connected.
- Write `AI_TRADING_AGENTS.md` with every rule in §1–§2.
- Spikes in `scripts/spikes/`, with results written to `REPORT.md`:
  - **Setup checks:** env vars, Cloudflare token scopes, and a read-only check that no resource names collide.
  - **VPS:** SSH, Node, PM2, Playwright and `cloudflared`; confirm the static IP.
  - **Angel One** (from the VPS): login, history and SmartStream.
  - **Data samples:** one month of daily and 1-minute candles, futures and VIX; record each broker's request limits.
  - **Bhavcopy:** one day in each format (old and UDiFF).
  - **News:** Google News RSS plus the RBI and Fed feeds.
  - **Global quotes:** the Playwright scraper and its fallback API.
  - **Telegram:** send a message and receive a button callback.
  - **Embeddings:** Workers AI, confirming 768 dimensions.
  - **MCP:** check that the candidate packages install.
  - **Square-off order types:** verify the broker accepts the planned square-off orders for NIFTY options (limit, then market fallback).
- Kite, Upstox and the AI spikes are deferred to the panel Test buttons.

### Phase 1 — Storage, Worker, login and UI shell
- **Provisioning and data layer:**
  - Provision D1 and Vectorize idempotently, set up `wrangler.toml`, run migrations, seed data.
  - DB helper that logs every write to `db_operation_logs`.
  - AES-GCM crypto module.
- **Login and Telegram:** password, Telegram OTP, recovery codes, sessions and lockout; the Telegram webhook with the alert/approval system.
- **Settings:** all panels in §5 with Test buttons, plus the **minimal VPS broker gateway** (login, test, quote) and the Kite/Upstox login callbacks.
- **UI tabs:**
  - Live Analysis, AI Suggestion, AI Chat, Global Markets, Macro News.
  - Data & DB Logs, with sub-views: DB Ops, System Errors, Agent Findings, Security. All have filters, search and **Copy Error for AI Debugging**.
  - Settings, Learning Graph.
- Deploy.

### Phase 2 — VPS daemons
- **VPS setup:** PM2, the tunnel and heartbeats.
- **Broker gateway:** the full version (history, WebSocket, orders, positions). It fetches credentials from the Worker and never stores them.
- **Historical backfill:** 5 years of daily data for NIFTY, BANKNIFTY and VIX; 1-minute data in chunks; a continuous futures series; EOD chains from Bhavcopy. It resumes after interruption and logs to `db_operation_logs`.
- **Live data:** 1-minute candles, and ATM±10 chain snapshots for the current and next expiry.
- **Scheduled sync and scraping:**
  - **Bhavcopy sync** at 18:30 IST, with the raw files kept in R2.
  - **Global quotes for Dow, S&P 500, Nasdaq, DAX, WTI, Brent and DXY, API first:**
    - **Primary source:** a market-data API (Alpha Vantage; Twelve Data was removed 2026-11-02). Its key is entered in the **Data Sources** panel, never `.env`.
    - **Fallback:** the Playwright scraper on the VPS takes over automatically on rate limits or errors. Phase 0 found that Google Finance's redesign broke the old selectors, so the scraper needs new selectors.
    - **To verify:** whether the chosen API's free tier covers all 7 instruments must be checked with the panel's Test button.
  - **Economic calendar** via Playwright.
- **News:** a Worker cron for news.
- **MCP:** host TradingView and NSE MCP on the VPS.
- **Agents:** 1, 2, 3, 4, 7, 8 and **12 (Coordination Manager)**, plus the mutual watchdog. Agent 12 takes on agents 5, 6, 9, 10 and 11 as they're built in Phases 4–5.

### Phase 3 — Indicator engine (`engine/signals.ts`)
- **Indicators:**
  - **Options:** PCR (volume and OI), OI walls weighted by proximity and freshness, ATM IV, IV percentile, ATM straddle.
  - **Price:** VWAP using futures volume, SuperTrend (10,3), MACD crossovers, ADX, ATR, CPR, Volume Profile POC.
- **Risk and probability measures:**
  - Blended Expected Move (VIX plus the 15-day open-to-close average).
  - Volatility Confidence Gauge.
  - Exhaustion filter (> 65%).
  - Premium breakeven (×1.15).
  - The **gap dead-band in §2.4**, and the global macro regime factor.
- **Output:** a baseline score, a BUY or SELL-spread recommendation, and the reasons for any block. Unit tests check results against reference values.

### Phase 4 — AI hub, RAG and agents 5, 10, 11
- Embedding pipeline and RAG retrieval.
- AI router with temperature, failover and budgets.
- Analysis scheduler: zero tokens when Stopped, plus the 09:30–10:15 accelerated re-check.
- Chat with streaming, RAG and read-only tools.
- MCP hub.
- **Agent 10 (Readiness), Agent 11 (Refiner, with the side-by-side view) and Agent 5 (Validator).**
- **EOD reflection at 16:45 IST**, including the reward/punishment system (§7) and the Learning Graph.

### Phase 5 — Execution and agents 6, 9
- **Execution flow:** ticket lifecycle and a shared validator, with two modes:
  - **Manual mode:** you edit lots (1–50), SL, target and strikes, then deploy.
  - **Auto mode:** checks the daily limit, the daily loss limit, the muzzle, punishment tiers and Agent 6 before executing.
- **Order handling:**
  - Orders are sliced to the freeze limit, and short spreads always fill the hedge first.
  - An exit monitor reloads exit settings live, and the 15:15 square-off uses the limit-then-market rule.
  - Reconciliation with the broker, and a paper-trade module.
- **Controls and display:**
  - Kill switch.
  - **Agent 9.**
  - Position cards and Learning Graph status cards.
- **Trading mode (user decision 2026-10-11):** a manual Paper / Live switch, with no mandatory paper-only burn-in. The default is PAPER. Live trading turns on only through the dashboard switch plus a Telegram Proceed from you.

## 9. Cross-cutting
- Vitest for the engine, validator, crypto and auth; Miniflare integration tests; a Playwright UI end-to-end test.
- D1 Time Travel, plus a weekly export to R2.
- Secrets are scrubbed from all logs and Telegram messages.

## 10. Spec coverage
| Spec section | Where it's covered |
|---|---|
| §1 Isolation | §1 and Phase 0–1 |
| §2 Panels and chat | §5, §2.2, Phase 1 and 4 |
| §3 Macro and news | Phase 2 and 4 |
| §4 History and option chains | Phase 2 and 4 |
| §5 DB logs | Phase 1 |
| §6 Engine | Phase 3 |
| §7 Invariants | §2.3, §2.4, §7, Phase 4 and 5 |
| §8 Phases | §8 |

## 11. Telegram bootstrap
`.env` already contains `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID`. They're uploaded as Worker secrets in Phase 1.

## 12. Open questions
None at the moment.
