# Launch & Promotion Kit for AI Trading BOT

A ready-to-use playbook for launching **AI Trading BOT** across developer communities.

---

## 1. One-Time GitHub Settings (Manual)

1. **Social Preview Banner:**
   Go to **GitHub → Settings → General → Social preview → Edit → Upload an image** and upload [`docs/assets/social-preview.png`](assets/social-preview.png).
2. **Create Good First Issues:**
   Open 3–5 beginner-friendly issues labeled `good first issue` (ideas in [`CONTRIBUTING.md`](../CONTRIBUTING.md#good-first-issues--ideas)).
3. **Tag First Release:**
   Create a GitHub Release (`v1.0.0`) with a concise changelog so visitors see active maintenance.

---

## 2. Hacker News (`Show HN`)

**Title:**
> Show HN: Multi-model AI trading system for Indian index options on Cloudflare Workers

**First Comment (post immediately after submitting):**
> Hi HN! I built **AI Trading BOT** because single-LLM trading bots are brittle—one hallucinated strike or position size can blow up an account.
>
> How it works:
> - **Deterministic signal engine first:** Computes PCR, OI walls, IV, VWAP, SuperTrend, MACD, ADX, CPR, and exhaustion rules in TypeScript without spending AI tokens.
> - **Multi-model consensus:** Every configured model (Anthropic, Gemini, OpenAI-compatible) votes on the trade idea; a different model refines the ticket, and a validator checks it against hard server-side risk caps (daily loss limit, lot caps, mandatory stop-loss, 15:15 IST square-off).
> - **14 monitoring agents + canary tests:** Deterministic health, data-freshness, security, and execution checks with trust scores.
> - **Serverless core + optional VPS/local ML:** Runs on Cloudflare Workers + D1 + Vectorize + Durable Objects, with an optional static-IP VPS broker gateway and Python CPU-only GARCH/HMM/XGBoost/LightGBM forecasts.
> - **Paper trading by default:** Live execution requires explicit dashboard + Telegram approval.
>
> Current limitations:
> - Trades NIFTY index options today (IST market hours, Angel One / Upstox). Bank Nifty data is already collected; Bank Nifty and Sensex trading are on the roadmap.
> - Self-hosted on your own Cloudflare account (Workers Paid recommended for Cron/DO headroom).
>
> Happy to answer any questions about the LangGraph pipeline, Cloudflare D1 free-tier optimizations, or the 14-agent watchdog architecture!

---

## 3. Reddit Posts

### `r/algotrading` / `r/IndianStockMarket`
**Title:** `I open-sourced a multi-model AI consensus engine for Indian index options (NIFTY today, Bank Nifty and Sensex next) where server-side risk rules always override the LLM`

**Body:**
- Explain the problem: single-LLM prompts hallucinate strikes, ignore OI walls, or over-leverage.
- Explain the solution: deterministic signal engine → multi-LLM weighted majority vote → separate refiner model → hard server-side risk validator (lot caps, daily loss limit, mandatory SL, 15:15 IST square-off).
- Mention paper mode by default, 724 unit tests, MIT license, and link to your repository URL.

### `r/CloudFlare` / `r/typescript`
**Title:** `Running a full multi-agent AI trading dashboard & LangGraph pipeline inside Cloudflare Workers + D1 + Durable Objects + Vectorize`

**Body:**
- Highlight the serverless architecture: Hono API, Durable Objects for 3s live ticks & auth state (keeping D1 within free-tier read/write limits), Vectorize for RAG recall, and Workers AI for embeddings.
- Link to the architecture diagram in `README.md`.

---

## 4. Curated "Awesome" Lists (Submit PRs)

Search GitHub for `awesome-algotrading`, `awesome-cloudflare`, `awesome-langgraph`, `awesome-ai-agents`, and `awesome-indian-stock-market` and submit clean, 1-line PRs following each repo's `CONTRIBUTING.md`.

---

## 5. Technical Blog Post Ideas (DEV.to / Medium)

1. *"How I Kept a 3-Second Live Market Feed Within Cloudflare D1's Free Tier Using Durable Objects"*
2. *"Why I Let Multiple LLMs Vote on Every Trade — And Never Let Any of Them Set Lot Size"*
3. *"Using Planted Canaries to Test 14 Autonomous Monitoring Agents in Production"*
