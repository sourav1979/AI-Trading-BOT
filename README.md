<div align="center">

<img src="docs/assets/social-preview.png" alt="AI Trading BOT — Multi-Model AI Consensus for Index Options (NIFTY 50 today; Indian and global indices on the roadmap)" width="100%" />

# 🤖 AI Trading BOT

**A multi-model AI trading assistant for index options, with risk rules enforced on the server.**

Trades **NIFTY 50** options today · already collects **Bank Nifty** data · designed to extend to **Bank Nifty** and
**Sensex**, and to global index options such as the **S&P 500**, **Nasdaq-100**, **Nikkei 225**, **KOSPI 200**,
**FTSE 100** and **CAC 40** ([see supported indices](#supported-indices)).

Several AI models vote on every trade idea. A rule-based engine, local machine-learning forecasts and 14 monitoring
agents check the result, and the server's risk limits always have the final say.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers%20%7C%20D1%20%7C%20Vectorize-F38020?logo=cloudflare&logoColor=white)
![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)
![Python](https://img.shields.io/badge/Python-3.12%2B-3776AB?logo=python&logoColor=white)
![LangGraph](https://img.shields.io/badge/LangGraph-orchestration-1C3C3C)
![Tests](https://img.shields.io/badge/tests-724%20passing-brightgreen)

[📦 Installation](INSTALLATION.md) · [60-Second Quick Start](#60-second-quick-start) · [Architecture](#architecture) · [Contributing](CONTRIBUTING.md) · [Launch Kit](docs/LAUNCH_KIT.md)

</div>

> **Disclaimer.** This is experimental software, not investment advice. Trading derivatives can lose more than
> you put in. Run it in **paper mode** until you understand it, and use live trading at your own risk. The code
> comes with no warranty (see [LICENSE](LICENSE)).

## Why AI Trading BOT?

Single-LLM trading bots fail in predictable ways: one hallucinated strike, ignored OI wall, or oversized lot can wipe out a week of gains. **AI Trading BOT** treats LLMs as **advisory voters**, never as unchecked order routers:

- **Deterministic signals first:** Computes PCR, OI walls, IV, VWAP, SuperTrend, MACD, ADX, CPR, and exhaustion rules in TypeScript before spending a single AI token.
- **Multi-model consensus:** Every tested LLM (Anthropic, Gemini, OpenAI-compatible) votes; a separate model refines the ticket; a validator enforces hard server-side lot caps, daily loss limits, and mandatory stop-loss.
- **Self-auditing 24/7:** 14 monitoring agents + planted canary tests continuously verify data freshness, security, and execution integrity.

## 60-Second Quick Start

Run the TypeScript checks, 724 unit tests, and local dashboard + Worker in under a minute (no cloud account required):

```bash
git clone https://github.com/<you>/Ai_Trading_Bot.git
cd Ai_Trading_Bot
npm install
npm test                 # runs 724 unit tests in worker/
npm run dev -w worker    # starts local API on http://127.0.0.1:8787
npm run dev -w web       # starts React dashboard on http://localhost:5180
```

Ready to deploy to your own Cloudflare account? Follow the full **[Installation Guide](INSTALLATION.md)** (includes `$0` free-tier options, `.env` setup, free AI keys, Oracle Cloud Free & AWS Lightsail VPS).

## Table of contents

- [Overview](#overview)
- [Supported indices](#supported-indices)
- [Key features](#key-features)
- [Architecture](#architecture)
- [How a trade decision is made](#how-a-trade-decision-is-made)
- [Data pipeline](#data-pipeline)
- [Login and security](#login-and-security)
- [Features in detail](#features-in-detail)
  - [Multi-model AI consensus](#1-multi-model-ai-consensus)
  - [Rule-based signal engine](#2-rule-based-signal-engine)
  - [Risk management and lot sizing](#3-risk-management-and-lot-sizing)
  - [Paper and live execution](#4-paper-and-live-execution)
  - [Monitoring agents](#5-monitoring-agents)
  - [Learning, rewards and penalties](#6-learning-rewards-and-penalties)
  - [Local prediction engine](#7-local-prediction-engine)
  - [RAG memory and knowledge](#8-rag-memory-and-knowledge)
  - [Agent collaboration hub](#9-agent-collaboration-hub)
  - [Telegram bot](#10-telegram-bot)
  - [Dashboard pages](#11-dashboard-pages)
  - [Settings and connections](#12-settings-and-connections)
- [Tech stack](#tech-stack)
- [Project structure](#project-structure)
- [Getting started](INSTALLATION.md)
  - [Cost & free-tier options](INSTALLATION.md#cost--free-tier-options)
  - [Requirements](INSTALLATION.md#requirements)
  - [1. Install & configure `.env` (Cloudflare + Telegram)](INSTALLATION.md#1-install--configure-env-cloudflare--telegram)
  - [2. Create the Worker secrets](INSTALLATION.md#2-create-the-worker-secrets)
  - [3. Deploy to Cloudflare](INSTALLATION.md#3-deploy-to-cloudflare)
  - [4. First login, free AI API keys & settings](INSTALLATION.md#4-first-login-free-ai-api-keys--settings)
  - [5. Optional: VPS daemons (Oracle Always Free or AWS Lightsail)](INSTALLATION.md#5-optional-vps-daemons-oracle-always-free-or-aws-lightsail)
  - [6. Optional: local prediction engine (Windows)](INSTALLATION.md#6-optional-local-prediction-engine-windows)
- [Development](#development)
- [Security](#security)
- [License](#license)

## Overview

The bot watches an index (NIFTY today) and its option chain during market hours. When the evidence lines up, it asks
every connected AI model for a trade idea. Each model votes. The weighted majority becomes a draft **trade ticket**,
which a second model refines and a validator checks against hard risk rules. The ticket then goes to you
(**Manual** mode) or is executed automatically (**AUTO** mode), on a **paper** account by default.

It runs on your own accounts:

| Part | Where it runs | What it does |
|------|---------------|--------------|
| `worker/` | Cloudflare Worker + D1 + Vectorize + Durable Objects | API, trading engine, risk rules, AI routing, Telegram bot |
| `web/` | Served by the same Worker | React dashboard (login with password + Telegram OTP) |
| `vps/` | A Linux VPS under PM2 (optional) | Broker gateway with a static IP, market-data ingest, news and global quotes |
| `ai_agent/`, `models/` | Your laptop (optional, CPU only) | Local prediction models (GARCH, HMM, XGBoost, LightGBM…). Advisory only |
| `migrations/` | D1 | Database schema |

Read [`AI_TRADING_AGENTS.md`](AI_TRADING_AGENTS.md) for the binding risk and safety rules, and
[`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md) for the full design.

## Supported indices

AI Trading BOT is designed as a general **index options** platform. Its signal engine, multi-model AI pipeline, risk
framework and execution layer don't depend on any one market; today they are connected to a single underlying,
**NIFTY 50**, with further Indian and global indices on the roadmap.

**Legend:** ✅ Live trading · 🟡 Market data collected, trading on the roadmap · 📈 Used as a macro signal · 🔜 Roadmap

### Indian indices

| Index | Exchange | Options contract | Status |
|-------|----------|------------------|--------|
| **NIFTY 50** | NSE | NIFTY weekly and monthly options | ✅ **Fully supported:** live data, option-chain analytics, AI predictions, paper and live trading |
| **Nifty Bank** (Bank Nifty) | NSE | BANKNIFTY options | 🟡 **Data collected:** live ticks, 5-year daily and 1-minute history, Bhavcopy option chains, PCR and max pain. Trading on the roadmap |
| **S&P BSE Sensex** | BSE | SENSEX options | 🔜 **Roadmap:** requires BSE market data and contracts in the VPS gateway and ingest |
| Nifty Financial Services, Nifty Midcap Select, Bankex | NSE / BSE | FINNIFTY, MIDCPNIFTY, BANKEX options | 🔜 **Roadmap** |

### Global indices

| Index | Market | Options contract | Status |
|-------|--------|------------------|--------|
| **S&P 500** | United States | SPX options (Cboe) | 📈 **Macro signal:** quoted every 15 minutes; feeds the opening-gap rule and the global risk-on/risk-off score. Trading on the roadmap |
| **Nasdaq** | United States | NDX options on the Nasdaq-100 (Cboe) | 📈 **Macro signal:** Nasdaq Composite quoted every 15 minutes; feeds the opening-gap rule and the global risk-on/risk-off score. Trading on the roadmap |
| **Nikkei 225** | Japan | Nikkei 225 options (Osaka Exchange) | 📈 **Macro signal:** quoted every 15 minutes; feeds the global risk-on/risk-off score. Trading on the roadmap |
| **KOSPI 200** | South Korea | KOSPI 200 options (Korea Exchange) | 🔜 **Roadmap** |
| **FTSE 100** | United Kingdom | FTSE 100 options (ICE Futures Europe) | 🔜 **Roadmap** |
| **CAC 40** | France | CAC 40 options (Euronext Paris) | 🔜 **Roadmap** |

> **Important:** the engine currently analyses and trades **NIFTY 50 only**. Selecting another index will not make
> the bot trade it until the integration steps below are complete. Contributions that add an index are welcome.

### Adding an index

**Indian indices** (NSE and BSE, through the existing brokers):

1. **Contract specifications:** add a `market_config` row (lot size, strike step, freeze quantity) from the broker's
   instrument master.
2. **Market data:** add the index to the VPS ingest (`vps/ingest/live.mjs`, `vps/ingest/bhavcopy.mjs`,
   `vps/lib/angel-data.mjs`). Bank Nifty is already ingested; Sensex also needs BSE quotes and option chains.
3. **Engine and execution:** replace the fixed `'NIFTY'` underlying in `worker/src/engine/signals.ts` and
   `worker/src/trading/` with the selected index.
4. **Dashboard:** add an index selector and show the active index on the chart and trade tickets.
5. **Tests:** cover the new index's lot size, strike step and expiry calendar.

**Global indices** need the same steps, plus:

- **A broker with access to that market.** The current brokers (Angel One, Upstox) cover Indian exchanges only, so a
  new gateway adapter is required, for example for a multi-market broker.
- **Market sessions and holidays:** trading hours, square-off time and holiday calendars per exchange. The engine
  currently runs on IST market hours.
- **Currency and contract terms:** multipliers, tick sizes, settlement style (cash or physical, European or American
  exercise) and margin rules per contract.
- **Option-chain data:** a licensed source of live and historical option chains for that market.
- **Local regulation:** check that automated trading of that product is permitted for your account and residence.

## Key features

| Area | What you get |
|------|--------------|
| 🧠 **AI consensus** | Every tested AI model (Anthropic, Gemini, any OpenAI-compatible API or custom HTTP) votes on each run. A weighted majority picks the direction; a different model refines the ticket |
| 📈 **Signal engine** | PCR, OI walls, IV, VWAP, SuperTrend, MACD, ADX, ATR, CPR, volume profile, expected move, gap and exhaustion rules, all computed without AI tokens |
| 🛡️ **Risk first** | Server-enforced lot caps, daily loss limit, mandatory stop-loss, max open positions, forced square-off at 15:15 IST and a kill switch |
| 📊 **Index options** | Built for index options: NIFTY 50 today, Bank Nifty data already collected, and Sensex plus global indices (S&P 500, Nasdaq-100, Nikkei 225, KOSPI 200, FTSE 100, CAC 40) on the roadmap |
| 🎯 **Strategies** | Directional buys (CE/PE), debit and credit spreads, straddles, strangles, iron condors and iron flies |
| 📝 **Paper & live** | Paper trading by default. Live trading needs a dashboard confirmation **and** a Telegram approval |
| 🕵️ **14 agents** | Deterministic monitors for health, data, security, execution, unauthorized trades and more, with trust scores and planted "canary" tests |
| 🏆 **Self-scoring** | Rewards and penalties per model and per agent, penalty tiers that shrink lot size after losses, and a daily ROI review |
| 🔮 **Local ML** | GARCH, EGARCH, HMM, XGBoost, LightGBM and Monte Carlo models on your laptop, voting only after they prove their accuracy |
| 📚 **RAG memory** | Past trades, news, reflections and study notes in a vector index that models and agents recall from |
| 💬 **AI chat & hub** | Chat with your models about the market, and a bounded hub where agents discuss evidence after hours |
| 📲 **Telegram** | Login codes, trade alerts, Proceed/Hold approvals and a daily report |
| 🔐 **Secure by design** | Encrypted credentials, hashed passwords, HMAC-signed daemons and read-only MCP tools |

## Architecture

```mermaid
flowchart LR
    subgraph User["👤 You"]
        Browser["Web dashboard<br/>(React)"]
        TG["Telegram app"]
    end

    subgraph CF["☁️ Cloudflare"]
        Worker["Worker: ai-trading-bot<br/>Hono API · trading engine<br/>LangGraph AI pipeline · agents"]
        D1[("D1<br/>ai-trading-db")]
        Vec[("Vectorize<br/>RAG index")]
        WAI["Workers AI<br/>embeddings"]
        DO["Durable Objects<br/>live ticks · auth · sync · hub"]
        Cron["Cron<br/>every minute"]
    end

    subgraph VPS["🖥️ Linux VPS (static IP, PM2)"]
        GW["Broker gateway"]
        ING["Ingest daemons<br/>live · backfill · Bhavcopy · news"]
        SCR["Playwright scrapers<br/>global quotes · calendar"]
        PRB["System probe"]
    end

    subgraph Laptop["💻 Laptop (optional)"]
        ML["Local prediction engine<br/>GARCH · HMM · XGBoost · LightGBM"]
    end

    subgraph Ext["🌐 External services"]
        AIP["AI providers<br/>Anthropic · Gemini · OpenAI-compatible"]
        BRK["Brokers<br/>Angel One · Upstox"]
        MKT["Market data<br/>NSE archives · RSS news · quote APIs"]
        MCP["MCP servers<br/>(read-only)"]
        TGAPI["Telegram Bot API"]
    end

    Browser <-->|"HTTPS + session"| Worker
    TG <--> TGAPI
    TGAPI <-->|"webhook"| Worker
    Cron --> Worker
    Worker <--> D1
    Worker <--> Vec
    Worker --> WAI
    Worker <--> DO
    Worker -->|"prompts"| AIP
    Worker -->|"read-only tools"| MCP
    GW -->|"HMAC-signed polling<br/>(outbound only)"| Worker
    ING -->|"HMAC-signed POST"| Worker
    SCR -->|"HMAC-signed POST"| Worker
    PRB -->|"heartbeats"| Worker
    GW <-->|"orders · quotes · funds"| BRK
    ING <--> BRK
    ING --> MKT
    SCR --> MKT
    ML -->|"HMAC-signed forecasts"| Worker
```

**Key design choices**

- **Serverless core.** The Worker hosts the API, the dashboard, every scheduled job and all trading logic. A single
  cron fires every minute and each job decides whether it's due.
- **No inbound ports.** The VPS and the laptop only make outbound, HMAC-signed HTTPS calls. The Worker queues broker
  jobs, and the gateway claims them about every 2 seconds.
- **Static IP for brokers.** Brokers require a whitelisted IP, so every broker call, even a connection test, goes
  through the VPS gateway.
- **Hot data in memory.** Live ticks sit in a Durable Object instead of D1, which keeps the 3-second feed fast and
  within free-tier write limits.

## How a trade decision is made

```mermaid
flowchart TD
    A["⏱️ Cron tick<br/>(trading hours, engine on)"] --> B{"Trader Neo:<br/>is there an opportunity?"}
    B -->|"no fresh evidence"| Z1["Wait for the next tick"]
    B -->|"yes"| C["Data Readiness agent<br/>candles · chain · VIX fresh?"]
    C -->|"stale or missing"| Z2["Retry 3× · then skip & log"]
    C -->|"ready"| D["Signal engine snapshot<br/>indicators · gap · exhaustion · expected move"]
    D --> E["Context: RAG recall · news · global markets<br/>local forecasts · past outcomes"]
    E --> F["🧠 Every tested AI model votes"]
    F --> G["Weighted majority<br/>(engine = 1 vote, local models only if proven)"]
    G -->|"tie / no valid ticket"| Z3["NO_TRADE"]
    G -->|"direction chosen"| H["Prediction Refiner<br/>(a different model)"]
    H --> I["Prediction Validator<br/>stop-loss · strikes · premiums · risk rules"]
    I -->|"fails"| Z4["Rejected & logged"]
    I -->|"passes"| J["Lot sizing = minimum of<br/>AI lots · caps · risk budget · margin · exposure"]
    J --> K{"Mode"}
    K -->|"Manual"| L["Ticket on dashboard<br/>expires at next run"]
    K -->|"AUTO"| M["Execution Guardian checks"]
    L -->|"you approve"| M
    M --> N["Paper ledger or<br/>live broker via VPS gateway"]
    N --> O["Exit monitor · trailing stop<br/>15:15 IST square-off"]
    O --> P["Outcome scored → rewards, penalties, lessons"]
```

## Data pipeline

```mermaid
flowchart LR
    subgraph Sources["Sources"]
        S1["Broker APIs<br/>live ticks · option chain"]
        S2["NSE Bhavcopy archives<br/>EOD chains · history"]
        S3["RSS news<br/>markets · RBI · Fed"]
        S4["Global quotes<br/>Dow · S&P · Nasdaq · DAX · crude · DXY"]
        S5["Economic calendar"]
        S6["MCP servers"]
    end

    subgraph Daemons["VPS daemons"]
        V1["atb-live"]
        V2["atb-backfill"]
        V3["atb-news"]
        V4["atb-quotes"]
        V5["atb-calendar"]
    end

    subgraph WorkerBox["Worker"]
        I["/api/ingest<br/>(HMAC verified)"]
        LT["LiveTicks<br/>Durable Object"]
        J["Jobs: chain metrics · news<br/>analysis · MCP snapshots"]
        EMB["Embeddings<br/>bge-base-en-v1.5"]
    end

    subgraph Storage["Storage"]
        D1[("D1 tables<br/>candles · chains · quotes · news<br/>trades · logs · scores")]
        VX[("Vectorize<br/>768-dim RAG index")]
    end

    S1 --> V1 --> LT
    V1 --> I
    S1 --> V2 --> I
    S2 --> V2
    S3 --> V3 --> I
    S4 --> V4 --> I
    S5 --> V5 --> I
    S6 --> J
    I --> D1
    J --> D1
    D1 --> EMB --> VX
    LT --> J
```

## Login and security

```mermaid
sequenceDiagram
    autonumber
    actor U as You
    participant W as Worker
    participant A as AuthState DO
    participant T as Telegram bot
    U->>W: Username + password
    W->>W: Verify PBKDF2 hash
    alt wrong password
        W->>A: Count failure (5 in a row → 15-min lock)
        W-->>U: Rejected
    else correct
        W->>A: Create one-time challenge
        W->>T: Send 6-digit OTP (valid 5 min)
        T-->>U: OTP message
        U->>W: Enter OTP
        W->>A: Verify & consume challenge
        W-->>U: Session cookie (12 h) + CSRF token
    end
    Note over U,W: Lost Telegram access? One of 10 single-use recovery codes works instead.
```

| Layer | Protection |
|-------|------------|
| Passwords & recovery codes | Stored only as PBKDF2-SHA256 hashes |
| AI, broker and MCP credentials | Entered only in Settings and stored AES-GCM encrypted with your `MASTER_ENC_KEY`; never returned to the browser |
| VPS and laptop | No inbound ports; every call is HMAC-SHA256 signed with a timestamp. The laptop has its own key, which can't sign VPS calls |
| Sessions | HTTP-only cookies, CSRF tokens, 12-hour expiry |
| Telegram | Buttons only work from your authorized chat, are single-use and expire |
| MCP | Read-only: any tool that can place, modify or cancel an order is always blocked; unknown tools are blocked by default |
| Logs | Secrets are scrubbed from logs, errors and Telegram messages |
| Repository | A pre-commit check blocks tokens, keys, password hashes and email addresses (see [Security](#security)) |

## Features in detail

### 1. Multi-model AI consensus

- **Any provider.** Connect Anthropic, Google Gemini, any OpenAI-compatible API (OpenAI, OpenRouter, DeepSeek, Groq,
  local servers…) or a custom HTTP endpoint. Each connection has a **Test** button and only tested models are used.
- **Everyone votes.** On each run, every enabled, tested model gives an independent direction and ticket. A model
  that fails or times out is **not** counted as a vote, and if no model answers there is **no ticket**.
- **Weighted majority.** Votes are weighted by each model's recent accuracy. The rule-based engine counts as one
  vote, and it can't veto the majority. A tie means no trade.
- **Refiner and validator.** A second, different model refines the draft (strikes, entry, stop-loss, target). It can
  change its mind, but it can never loosen a risk rule. The validator then checks every field against live data.
- **Shadow decision models.** Experimental decision helpers vote in *shadow* mode for 30 days. Their effect is
  recorded but not applied until you switch them live, and a tie-break from them can only ever mean NO_TRADE.
- **Cost controls.** Per-model daily budgets, automatic failover, cooldowns after errors, and an **AI Usage** page
  that shows tokens and cost per model at the prices you set.

### 2. Rule-based signal engine

All indicators are computed in code with **zero AI tokens**:

- **Options:** volume and OI put-call ratio, OI walls weighted by distance and freshness, ATM IV, IV percentile and
  the ATM straddle.
- **Price:** VWAP (from futures volume), SuperTrend (10, 3), MACD, ADX, ATR, Central Pivot Range and the volume-profile
  point of control.
- **Expected move & confidence:** a blended expected daily move (VIX plus the recent open-to-close average) and a
  volatility confidence gauge.
- **Gap dead-band:** when the open gaps more than 0.2%, fresh entries wait until 09:30 IST and need structural
  backing from global markets, the dollar index, PCR and OI walls.
- **Exhaustion filter:** no fresh entry once the day has already used more than 65% of its expected range.
- **Premium breakeven:** the required move (ATM premium × 1.15) must fit in the expected move that's left.
- **Neutral setups:** in range-bound markets, quoted iron condor, iron fly and strangle candidates are offered for
  the AI to evaluate.

### 3. Risk management and lot sizing

Every limit is enforced on the server. The dashboard only mirrors them.

| Rule | Default |
|------|---------|
| Lots per order | 1–50 hard cap; at most 5 when confidence is low |
| Auto-trades per day | 1 |
| Daily loss limit | 1.5% of your capital. Auto-trading stops when it's hit |
| Open positions | At most 2 |
| Stop-loss | Required on every ticket; a ticket without one is rejected |
| Square-off | All trades are intraday. Forced exit at 15:15 IST (configurable 15:00–15:20): limit order first, market order after 10 s |
| Order slicing | Orders are split at the exchange freeze quantity; short spreads fill the hedge leg first |
| Kill switch | Always available |

**Lot sizing** takes the **smallest** of five numbers: the AI's suggestion, the strategy cap (Limits panel, penalty
tier, loss streak), the lots your remaining daily-loss budget allows at the stop-loss, the lots your available
margin covers, and the lots your portfolio exposure allows. Every step can only lower the count, and each
reduction is logged with the rule that caused it.

### 4. Paper and live execution

- **Paper by default.** Paper trades use live prices and follow the same rules, square-off included.
- **Going live** needs three things: a confirmation on the dashboard, a tested broker with the VPS gateway online,
  and your **Proceed** on Telegram. Switching back to paper is instant.
- **Manual or AUTO.** In Manual mode the ticket waits for you and expires at the next analysis run. In AUTO mode it
  runs once every gate passes.
- **Exit management.** Live stop-loss, target and trailing-stop monitoring, broker reconciliation, and a full trade
  history with numbered trades, P&L and the reasoning behind each one.

### 5. Monitoring agents

Fourteen agents run **deterministic checks with zero AI tokens**, each leaving evidence for every run:

| Agent | Watches |
|-------|---------|
| System Health | Worker errors, cron runs, D1 and Vectorize health, VPS CPU/RAM/disk and PM2 processes |
| Communication Flow | Delays and failures between the Worker, VPS gateway and broker; session expiry |
| Data Pipeline | Freshness and gaps in candles, option chains, quotes and backfill |
| News Feed | RSS runs, item counts, duplicates and embedding failures |
| Functional Checker | Scheduled calls to every endpoint and connection test |
| Security | Secret leaks, login and OTP abuse, unprotected endpoints, VPS ports, SSH and file permissions |
| Data Readiness | That every input is present and fresh before a prediction |
| Prediction Validator | Ticket format, real strikes and expiries, stop-loss and premium sanity |
| Prediction Refiner | The second-model refinement; it may never loosen a risk rule |
| Execution Guardian | Pre-trade checklist, fills, slippage, hedge-first order and square-off |
| Unauthorized Trade | Every minute, broker orders and positions that don't match a ticket are flagged |
| Funds & Margin | Available margin against open and planned trades |
| Trader Neo | Watches for real opportunities and calls the AI pipeline only when evidence changes |
| Coordination Manager | Supervises the others: schedules, proof of work, spot re-checks and canary tests |

The Coordination Manager plants **canaries**, synthetic faults in sandbox tables, and an agent that misses one loses
trust. Fixes come from a **fixed catalogue** (for example, restarting a VPS daemon), so no agent can run arbitrary
commands.

### 6. Learning, rewards and penalties

- **Only executed trades count.** Profitable closed trades raise a model's score; losses lower it.
- **Penalty tiers** shrink risk after losing streaks: 2 losses cap lots at 10, 3 losses cap them at 5 with stricter
  entry filters, and a daily-loss breach or 5 losses switches to paper only. Leaving a tier needs winning trades
  plus your `/proceed` on Telegram.
- **Daily ROI rule.** A day under 0.5% return on margin used lowers trust for the models and trade agents involved,
  and each agent writes a lesson about it.
- **Agent trust scores.** A clean day adds trust; a score that stays low gets an extra penalty.
- **Learning Graph and Daily Learning pages** chart multipliers, streaks, tiers and trust over time, and a daily
  Telegram report summarises it all.

### 7. Local prediction engine

- Runs on your laptop (CPU only) with **GARCH, EGARCH, HMM, XGBoost, LightGBM and Monte Carlo** models.
- Fetches market data from the Worker, then sends back direction and volatility forecasts signed with its own key.
- **Advisory only.** Forecasts are one input among many. A local model starts as a *shadow* voter and only joins the
  vote after enough days of judged calls at or above an accuracy floor.
- Retraining uses walk-forward validation behind a promotion gate, so a worse model never replaces a better one.

### 8. RAG memory and knowledge

- Closed trades, news, end-of-day reflections, daily market summaries and study notes are embedded with Workers AI
  (`bge-base-en-v1.5`, 768 dimensions) into a Vectorize index, with the text kept in D1.
- AI prompts, agents and the chat **recall** relevant memories, so past outcomes inform new decisions.
- Each agent also keeps its own lessons, written after good and bad days.
- You can add private study notes that are deployed but never committed (see [Security](#security)).

### 9. Agent collaboration hub

- After market hours, agents can discuss recorded evidence in threads, as *model-assisted delegates*, through your
  connected AI models. It runs on the Worker behind admin-only APIs (`/api/collaboration`), and you can join the
  threads with your own questions.
- Strictly bounded: limited messages and requests per thread and per day, one request at a time, and paused
  whenever there's an open critical finding.
- Proposals follow a fixed path: hypothesis → paper or shadow test → your approval. Nothing in the hub can place
  orders, change limits or deploy code.

### 10. Telegram bot

- Login OTPs and trade notifications.
- **Proceed / Hold** buttons for going live, leaving penalty tiers and allowlisted fixes. No reply means Hold.
- Critical alerts are sent immediately; routine messages wait out quiet hours (18:00–08:00 IST).
- One consolidated daily report covering health, security, predictions, learning, execution and agent scores.

### 11. Dashboard pages

| Page | What it shows |
|------|---------------|
| Live Analysis | Index chart (NIFTY), live indicators, engine snapshot and market status |
| AI Suggestion | The current ticket: votes per model, original vs refined ticket, validation results |
| Trading | Paper/Live switch, open positions, execute panel and lot-sizing breakdown |
| Trade History | Every trade with entry, exit, P&L, reasons and agent checks |
| AI Forecast | Local-model forecasts and their accuracy |
| AI Chat | Chat with your models, grounded in live data and RAG memory |
| AI Usage | Tokens and cost per model, and exhausted-model rechecks |
| Global Markets | Global index, commodity and currency quotes |
| Macro News | Market news and the economic calendar |
| Data & DB Logs | Database operations, system errors, agent findings, ingestion status and RAG stores, with "Copy error for AI debugging" |
| Learning Graph | Model and agent scores over time, a 3D architecture graph and a live workflow monitor |
| Daily Learning | Each day's lessons, ROI review and improvement checks |
| Settings | Connections, engine controls, limits, Telegram and account |

### 12. Settings and connections

| Panel | Purpose |
|-------|---------|
| AI Models | Add providers, pick models and uses (analysis, chat, refiner), set priority and daily budgets, then **Test** |
| Brokers | Angel One (automatic TOTP login), Upstox and Kite (daily login button); tested through the VPS gateway |
| Data Sources | Market-data APIs for global quotes, with the scraper as automatic fallback |
| MCP Servers | Add read-only MCP tool servers; handshake, tool list and a read-only call on Test |
| Engine | Start/stop analysis, activate AI, Manual/AUTO mode and temperature |
| Limits | Capital, lot caps, daily loss, open positions, square-off time and entry thresholds |
| Telegram & Account | Bot settings, webhook registration, password change and recovery codes |

## Tech stack

| Component | Technologies |
|-----------|--------------|
| Backend | TypeScript, [Hono](https://hono.dev), Cloudflare Workers, Durable Objects, Cron Triggers |
| AI orchestration | LangGraph.js, LangChain core, Anthropic SDK, OpenAI-compatible and Gemini APIs |
| Data | Cloudflare D1 (SQLite), Vectorize, Workers AI embeddings |
| Frontend | React 18, Vite, TradingView Lightweight Charts, three.js / React Three Fiber |
| VPS daemons | Node.js, PM2, Playwright, WebSocket |
| Local ML | Python 3.12+, scikit-learn, XGBoost, LightGBM, arch (GARCH), statsmodels, LangGraph |
| Testing | Vitest (724 tests), Python unittest |
| Messaging | Telegram Bot API |

## Project structure

```text
Ai_Trading_Bot/
├── worker/                  Cloudflare Worker (API, engine, AI, agents)
│   ├── src/
│   │   ├── agents/          14 monitoring agents, Coordination Manager, Trader Neo
│   │   ├── ai/              AI router, consensus, LangGraph pipeline, RAG, learning
│   │   ├── auth/            Login state (Durable Object)
│   │   ├── collaboration/   Agent collaboration hub
│   │   ├── engine/          Indicators, signals, option-chain metrics, neutral setups
│   │   ├── jobs/            Scheduled jobs (analysis, news, health, sync…)
│   │   ├── lib/             Crypto, HMAC, sessions, Telegram, DB helpers
│   │   ├── live/            Live-tick Durable Object
│   │   ├── providers/       AI provider adapters
│   │   ├── routes/          REST endpoints
│   │   └── trading/         Sizing, execution, paper/live, rewards, reviews
│   ├── test/                Vitest unit tests
│   └── wrangler.jsonc       Worker configuration
├── web/                     React dashboard (Vite)
├── vps/                     VPS daemons: broker gateway, ingest, scrapers, probes
├── ai_agent/                Local prediction engine (Python)
├── models/                  Local models: GARCH, EGARCH, HMM, XGBoost, LightGBM, Monte Carlo
├── migrations/              D1 schema migrations
├── scripts/                 Provision, deploy, secrets and safety checks
├── config/                  Templates for local settings
├── docs/                    Design documents
├── .githooks/               Pre-commit secret check
└── AI_TRADING_AGENTS.md     Binding risk and safety rules
```

---

# Getting started

> **Full step-by-step guide moved to [INSTALLATION.md](INSTALLATION.md)** — including cost & `$0` free-tier options, Cloudflare account & `.env` setup, free AI API keys (Gemini, OpenRouter, Groq), and **Oracle Cloud Always Free** / **AWS Lightsail** VPS deployment.

Quick overview:
1. **Clone & configure `.env`:** `cp .env.example .env` with your Cloudflare Account ID, Cloudflare API Token, and Telegram Bot Token + Chat ID ([details](INSTALLATION.md#1-install--configure-env-cloudflare--telegram)).
2. **Generate secrets & deploy:** run `node scripts/make-secrets.mjs` and `node scripts/deploy.mjs` ([details](INSTALLATION.md#3-deploy-to-cloudflare)).
3. **Add free AI keys in Settings:** connect Google Gemini / OpenRouter / Groq in **Settings → AI models** ([details](INSTALLATION.md#how-to-get-free-ai-api-keys)).
4. **Optional VPS & local ML:** deploy broker gateway & scrapers to Oracle Always Free (`$0`) or AWS Lightsail ([details](INSTALLATION.md#5-optional-vps-daemons-oracle-always-free-or-aws-lightsail)).

## Development

```bash
npm run typecheck        # worker + web
npm test                 # worker unit tests (vitest)
npm run dev -w worker    # local Worker on 127.0.0.1:8787 (uses worker/.dev.vars)
npm run dev -w web       # dashboard on http://localhost:5180
```

The local dashboard sends `/api` requests to your live Worker when `config/.env` has a `WORKER_URL`, or when
`ATB_LIVE_API` is set. Otherwise, or with `ATB_API=local`, it uses `wrangler dev`.

## Security

- Never commit `.env`, `worker/.dev.vars`, `config/.env`, `*.key` or `*.pem`. `.gitignore` already excludes them.
- Turn on the pre-commit check once: `git config core.hooksPath .githooks`. Each commit is then scanned for tokens,
  keys, password hashes and email addresses (`node scripts/check-public.mjs` checks the whole repo). Copy
  `config/private-names.example.txt` to `config/private-names.txt` to also block your own username, email or other
  personal words.
- Commit with GitHub's private noreply address (GitHub → Settings → Emails), not your personal email.
- Private study notes can go in `worker/src/ai/varsity-notes.private.ts` (gitignored). The deploy scripts include
  them in the Worker without committing them.
- If a token is ever exposed, revoke it at its provider (for example with @BotFather) and set a new one.
- Report vulnerabilities privately through GitHub's *Report a vulnerability* button, not in public issues. See [SECURITY.md](SECURITY.md) for the full policy, response times and scope.

## Contributing

Contributions, bug reports, and feature ideas are welcome! See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, good first issues, and safety guidelines.

## License

[MIT](LICENSE)
