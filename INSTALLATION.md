# Installation & Setup Guide

Complete step-by-step guide to installing **AI Trading BOT** on your own Cloudflare account (`$0/month` free starter option or `~$5/month` production), configuring free AI API keys, and optionally deploying the VPS daemons on **Oracle Cloud Always Free** or **AWS Lightsail**.

[← Back to README](README.md)

## Table of contents

- [Cost & free-tier options](#cost--free-tier-options)
- [Requirements](#requirements)
- [1. Install & configure `.env` (Cloudflare + Telegram)](#1-install--configure-env-cloudflare--telegram)
- [2. Create the Worker secrets](#2-create-the-worker-secrets)
- [3. Deploy to Cloudflare](#3-deploy-to-cloudflare)
- [4. First login, free AI API keys & settings](#4-first-login-free-ai-api-keys--settings)
- [5. Optional: VPS daemons (Oracle Always Free or AWS Lightsail)](#5-optional-vps-daemons-oracle-always-free-or-aws-lightsail)
- [6. Optional: local prediction engine (Windows)](#6-optional-local-prediction-engine-windows)
- [Development](#development)

---

## Cost & free-tier options

You can start completely free (`$0/month`) in **paper-trading mode**, or run a production setup for around **`$5/month`**:

| Component | Free Option (`$0/month`) | Paid / Recommended Option | Notes |
|---|---|---|---|
| **Cloudflare Workers + D1 + Vectorize + Workers AI** | **Workers Free** (`$0`) — 100k req/day, 5M D1 reads/day, 100k D1 writes/day, 10k Workers AI neurons/day | **Workers Paid (`$5/month`)** — 10M req/mo, 25B D1 reads/mo, 50M D1 writes/mo | Free works for testing & light paper mode; heavy 1-minute crons + dashboard polling can hit D1 free daily caps, so Paid (`$5/mo`) is recommended for market-hours reliability |
| **AI Model APIs** | **Google AI Studio (Gemini)**, **OpenRouter (`openrouter/free`)**, **Groq**, **Mistral / Cerebras** (`$0`) | **Anthropic Claude** / **OpenAI** / paid Gemini (`~$1–$10/mo` pay-as-you-go) | Connect 2+ free providers for zero-cost multi-model consensus voting |
| **Linux VPS (Static IP)** *(optional for paper, required for live broker APIs)* | **Oracle Cloud Always Free** (`VM.Standard.A1.Flex`, `$0` forever — up to 4 OCPUs, 24 GB RAM, static IP) | **AWS Lightsail** (`$3.50–$5/mo` for gateway-only, or `$10–$12/mo` 2 GB RAM if running Chromium scraper; 3-month free trial on eligible plans) | Only needed if you connect a live broker (static IP whitelist) or run 24/7 VPS scrapers/ingest |
| **Telegram Bot** | **`$0`** via `@BotFather` | **`$0`** | Used for 2FA login OTP, trade alerts, and Proceed/Hold buttons |
| **Broker API** *(optional)* | Paper trading built-in (`$0`, no broker needed). Angel One SmartAPI is free with a trading account | Upstox / Zerodha Kite (check broker API fees if applicable) | Keep paper mode enabled until your burn-in is complete |
| **Local ML Engine** *(optional)* | **`$0`** — runs CPU-only on your own PC/laptop | **`$0`** | Runs GARCH, HMM, XGBoost, LightGBM locally |

## Requirements

- Node.js 22 or newer and npm
- A Cloudflare account (free to open; the Workers **Paid** plan `$5/mo` is recommended for uninterrupted crons, while the free plan works for light use and testing)
- A **new** Telegram bot from [@BotFather](https://t.me/BotFather), used only by this app
- Optional: a broker account (Angel One SmartAPI, Upstox…), a Linux VPS (Oracle Cloud Always Free or AWS Lightsail), and Python 3.12+ for local models

## 1. Install & configure `.env` (Cloudflare + Telegram)

### A. Clone the repository and create `.env`

```bash
git clone https://github.com/<you>/Ai_Trading_Bot.git
cd Ai_Trading_Bot
npm install
cp .env.example .env          # Windows PowerShell: copy .env.example .env
```

### B. Open a Cloudflare account and get your ID & API token

1. **Create your account:** Sign up at [dash.cloudflare.com/sign-up](https://dash.cloudflare.com/sign-up) (free to create; no credit card required for the Free tier).
2. **Enable your `workers.dev` subdomain:** In the Cloudflare Dashboard, open **Workers & Pages → Overview** and choose your subdomain (for example `your-name.workers.dev`).
3. **Copy your Account ID:** On **Workers & Pages → Overview**, find **Account ID** in the right-hand sidebar and copy it.
4. **Create a scoped API Token:**
   - Go to **My Profile (top-right) → API Tokens → Create Token**.
   - Click **Use template** next to **Edit Cloudflare Workers**.
   - Under **Permissions**, ensure these account permissions are included:
     - `Account` → `Workers Scripts` → `Edit`
     - `Account` → `D1` → `Edit`
     - `Account` → `Vectorize` → `Edit`
     - `Account` → `Workers AI` → `Read` (or `Edit`)
     - `Account` → `Account Settings` → `Read`
   - Under **Account Resources**, select **Include → Your Account**.
   - Click **Continue to summary → Create Token** and copy the token (it is shown only once).

### C. Create your dedicated Telegram bot and get your Chat ID

1. Message [@BotFather](https://t.me/BotFather) on Telegram and send `/newbot`. Follow the prompts to get your `TELEGRAM_BOT_TOKEN`.
2. Open your new bot in Telegram and send it any message (e.g. `hello`).
3. Open `https://api.telegram.org/bot<YOUR_TELEGRAM_BOT_TOKEN>/getUpdates` in your browser and copy the numeric `"id"` inside `"chat": { "id": ... }` — this is your `TELEGRAM_CHAT_ID`.

### D. Fill in `.env`

Open `.env` in the repo root and fill in the values (`.env` is gitignored — never commit it):

```dotenv
# Cloudflare (used by scripts/provision.mjs and scripts/deploy.mjs)
CLOUDFLARE_ACCOUNT_ID=your_32_char_account_id
CLOUDFLARE_API_TOKEN=your_cloudflare_api_token

# Telegram (login OTP and alerts)
TELEGRAM_BOT_TOKEN=123456789:AA...your_bot_token
TELEGRAM_CHAT_ID=your_numeric_chat_id

# Optional VPS (used by scripts/deploy-vps.mjs)
VPS_HOST=
VPS_USER=ubuntu
```

## 2. Create the Worker secrets

```bash
ADMIN_PASSWORD='choose-a-strong-password' node scripts/make-secrets.mjs
# Windows PowerShell:  $env:ADMIN_PASSWORD='choose-a-strong-password'; node scripts/make-secrets.mjs
```

This writes `worker/.dev.vars` (gitignored) with a hash of your password, a random AES master key and random HMAC
secrets. **Back up `MASTER_ENC_KEY`**: without it, the credentials you save in Settings can't be decrypted.
Running it again keeps the existing keys.

## 3. Deploy to Cloudflare

```bash
node scripts/deploy.mjs
```

The script runs these steps in order:

1. Creates the D1 database `ai-trading-db` and the Vectorize index `ai-trading-vector-index` if they're missing.
   It then writes the new database ID into `worker/wrangler.jsonc`, in place of `PROVISION_ME`.
2. Type-checks and builds the dashboard.
3. Applies the D1 migrations.
4. Uploads the secrets from `worker/.dev.vars`.
5. Deploys the Worker.

The dashboard is then live at `https://ai-trading-bot.<your-subdomain>.workers.dev`.

Resource names are fixed by an allowlist (`scripts/guard-names.mjs`), so the scripts never touch other Workers or
databases in your account.

## 4. First login, free AI API keys & settings

1. Open the dashboard. Log in as `Admin` with your password, then enter the 6-digit code the Telegram bot sends you.
   Save the recovery codes that appear.
2. **Settings → Telegram:** click *Register app webhook* so the Proceed/Hold buttons work.
3. **Settings → AI models:** add at least one AI provider (two or more recommended for consensus voting) and press **Test**.
4. **Settings → Brokers:** add your broker and press **Test**.
5. **Settings → MCP:** add any MCP servers and press **Test**. MCP servers are read-only.

AI, broker and MCP keys are entered **only** in these panels. They're stored AES-GCM encrypted in D1 and are never
read from `.env`. The bot starts in paper mode. Live auto-trading needs a paper burn-in and your explicit approval.

### How to get free AI API keys

You can run multi-model consensus completely free (`$0`) using any combination of these supported providers in **Settings → AI models**:

| Provider | Cost | Setup in **Settings → AI models** | Where to get a free API key |
|---|---|---|---|
| **Google Gemini** | Free tier (`$0`, no card needed) | Provider type: `Gemini` · Model: `gemini-2.5-flash` (or another available Gemini model) | [aistudio.google.com/apikey](https://aistudio.google.com/apikey) → **Create API key** |
| **OpenRouter (Free Router)** | Free (`$0` on `:free` models) | Provider type: `OpenAI-Compatible` · Base URL: `https://openrouter.ai/api/v1` · Model: `openrouter/free` | [openrouter.ai/keys](https://openrouter.ai/keys) → **Create Key** |
| **Groq** | Free developer tier (`$0`) | Provider type: `OpenAI-Compatible` · Base URL: `https://api.groq.com/openai/v1` · Model: `llama-3.3-70b-versatile` | [console.groq.com/keys](https://console.groq.com/keys) → **Create API Key** |
| **Mistral / Cerebras** | Free tier (`$0`) | Provider type: `OpenAI-Compatible` · Base URL: provider's `/v1` OpenAI endpoint | [console.mistral.ai](https://console.mistral.ai/) / [cloud.cerebras.ai](https://cloud.cerebras.ai/) |
| **Anthropic Claude** *(paid)* | Pay-as-you-go | Provider type: `Anthropic` · Model: latest Claude model | [console.anthropic.com](https://console.anthropic.com/) |

> **Tip:** Add at least **2 free providers** (for example **Google Gemini** + **OpenRouter `openrouter/free`** or **Groq**) and assign one as a refiner so consensus voting and ticket refinement work with zero AI cost.

## 5. Optional: VPS daemons (Oracle Always Free or AWS Lightsail)

Brokers need calls from a static IP, so all broker traffic goes through `vps/gateway`. You can host the VPS daemons on either **Oracle Cloud Always Free (`$0/mo`)** or **AWS Lightsail (`~$3.50–$5/mo`)**. No inbound application ports need to be opened on either provider — only SSH (`22`) for deployment.

### Option A: Oracle Cloud Always Free (`$0/month` — automated deploy)

1. Sign up for [Oracle Cloud Free Tier](https://www.oracle.com/cloud/free/) and create a Compute instance:
   - **Image:** Ubuntu 24.04 or 22.04 LTS
   - **Shape:** Ampere **`VM.Standard.A1.Flex`** (Always Free allows up to 4 OCPUs and 24 GB RAM total)
   - **Networking:** Ensure a **Public IPv4 address** is assigned (add a Reserved Public IP if needed so your broker whitelist never changes).
   - **SSH Key:** Download the private key and save it at the repo root as `ssh-key-2026-10-10.key` (gitignored; on Linux/macOS run `chmod 600 ssh-key-2026-10-10.key`).
2. SSH into your Oracle VPS once and install **Node.js 22+** and **PM2**:
   ```bash
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
   sudo apt-get install -y nodejs
   sudo npm install -g pm2
   ```
3. Put `VPS_HOST=<your-oracle-public-ip>` and `VPS_USER=ubuntu` in `.env`, then deploy from your local machine:
   ```bash
   node scripts/deploy-vps.mjs https://ai-trading-bot.<your-subdomain>.workers.dev
   ```
4. Complete the one-time Playwright system libraries and PM2 boot persistence on the VPS:
   ```bash
   ssh -i ssh-key-2026-10-10.key ubuntu@<your-oracle-public-ip> "cd ~/ai-trading-bot/vps/quotes && sudo npx playwright install-deps chromium"
   ssh -i ssh-key-2026-10-10.key ubuntu@<your-oracle-public-ip> "pm2 startup"
   # Run the "sudo env PATH=..." command that pm2 startup prints
   ```

The script is built for an Oracle Cloud Ampere A1 (`VM.Standard.A1.Flex`) Ubuntu instance, and it aborts on any
other host. Edit that check in the script to use a different server. Playwright's system libraries need a
one-time manual install, described in `vps/quotes/README.md`.

### Option B: AWS Lightsail VPS (`~$3.50–$12/month`, 3-month free trial on eligible plans)

1. Open [AWS Lightsail](https://lightsail.aws.amazon.com/) → **Create instance**:
   - **Region:** Pick a region close to India (e.g., **Mumbai `ap-south-1`**) for low broker latency.
   - **Platform / Blueprint:** **Linux/Unix** → **OS Only** → **Ubuntu 24.04 LTS**.
   - **Plan:** **`$5/mo`** (1 GB RAM) for broker gateway + ingest, or **`$10–$12/mo`** (2 GB RAM) if also running headless Chromium (`atb-quotes` / `atb-calendar`). Eligible new accounts get a **3-month free trial** on select bundles.
2. In your Lightsail instance → **Networking** tab, click **Attach static IP** (free while attached to a running instance). Whitelist this Static IP in your broker portal (e.g., Angel One SmartAPI).
3. Download your Lightsail `.pem` SSH key from **Account → SSH keys** (e.g. `lightsail.pem`, `chmod 600 lightsail.pem`), then SSH into the server (`ssh -i lightsail.pem ubuntu@<STATIC_IP>`) and run:
   ```bash
   # 1. Install Node.js 22+ and PM2
   curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
   sudo apt-get install -y nodejs git
   sudo npm install -g pm2

   # 2. Fetch the vps/ directory
   git clone https://github.com/<you>/Ai_Trading_Bot.git ~/ai-trading-bot-src
   mkdir -p ~/ai-trading-bot
   cp -r ~/ai-trading-bot-src/vps ~/ai-trading-bot/vps
   rm -rf ~/ai-trading-bot-src

   # 3. Create vps/.env (copy INGEST_HMAC_SECRET from your local worker/.dev.vars)
   umask 077
   cat > ~/ai-trading-bot/vps/.env << 'EOF'
   WORKER_URL=https://ai-trading-bot.<your-subdomain>.workers.dev
   INGEST_HMAC_SECRET=<paste-INGEST_HMAC_SECRET-from-worker/.dev.vars>
   ATB_HOST_LABEL=lightsail
   EOF

   # 4. Install dependencies, Playwright Chromium, and start PM2 daemons
   cd ~/ai-trading-bot/vps
   npm install --omit=dev
   cd quotes && npm install --omit=dev && sudo npx playwright install-deps chromium && npx playwright install chromium
   cd ~/ai-trading-bot/vps
   pm2 start ecosystem.config.cjs
   pm2 save
   pm2 startup   # run the "sudo env PATH=..." command printed by this output
   ```
   *(Prefer automated deploys via `node scripts/deploy-vps.mjs`? Save your Lightsail `.pem` key as `ssh-key-2026-10-10.key` and remove or adjust the `VM.Standard.A1.Flex` host guard in `scripts/deploy-vps.mjs`.)*

## 6. Optional: local prediction engine (Windows)

```bat
python -m venv models\.venv
models\.venv\Scripts\python -m pip install -r requirements.txt
copy config\env.example config\.env
```

In `config\.env`:

- Set `WORKER_URL` to your Worker's URL.
- Copy `PREDICTOR_HMAC_SECRET` from `worker/.dev.vars`.

Then run `start_models.bat`. The engine only sends forecasts, it never trades. The AI treats the forecasts as one
input among many.

## Development

```bash
npm run typecheck        # worker + web
npm test                 # worker unit tests (vitest)
npm run dev -w worker    # local Worker on 127.0.0.1:8787 (uses worker/.dev.vars)
npm run dev -w web       # dashboard on http://localhost:5180
```

The local dashboard sends `/api` requests to your live Worker when `config/.env` has a `WORKER_URL`, or when
`ATB_LIVE_API` is set. Otherwise, or with `ATB_API=local`, it uses `wrangler dev`.
