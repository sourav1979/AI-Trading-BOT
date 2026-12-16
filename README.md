# ai_trading_bot

An AI-assisted NIFTY options trading system: several AI models and rule-based agents vote on each trade idea,
and strict risk rules on the server decide what is allowed. It runs on your own accounts:

| Part | Where it runs | What it does |
|------|---------------|--------------|
| `worker/` | Cloudflare Worker + D1 + Vectorize + Durable Objects | API, trading engine, risk rules, AI routing, Telegram bot |
| `web/` | Served by the same Worker | React dashboard (login with password + Telegram OTP) |
| `vps/` | A Linux VPS under PM2 (optional) | Broker gateway with a static IP, market-data ingest, news and global quotes |
| `ai_agent/`, `models/` | Your laptop (optional, CPU only) | Local prediction models (GARCH, HMM, XGBoost, LightGBM…). Advisory only |
| `migrations/` | D1 | Database schema |

> **Disclaimer.** This is experimental software, not investment advice. Trading derivatives can lose more than
> you put in. Run it in **paper mode** until you understand it, and use live trading at your own risk. The code
> comes with no warranty (see [LICENSE](LICENSE)).

Read [`AI_TRADING_AGENTS.md`](AI_TRADING_AGENTS.md) for the binding risk and safety rules, and
[`docs/IMPLEMENTATION_PLAN.md`](docs/IMPLEMENTATION_PLAN.md) for the full design.

## Requirements

- Node.js 22 or newer and npm
- A Cloudflare account (the Workers **Paid** plan is recommended; the free D1 plan works for light use)
- A **new** Telegram bot from [@BotFather](https://t.me/BotFather), used only by this app
- Optional: a broker account (Angel One SmartAPI, Upstox…), a Linux VPS, and Python 3.12+ for local models

## 1. Install

```bash
git clone https://github.com/<you>/ai_trading_bot.git
cd ai_trading_bot
npm install
cp .env.example .env          # Windows PowerShell: copy .env.example .env
```

Fill in `.env`: your Cloudflare account ID and API token, and the Telegram bot token and chat ID.
`.env` is gitignored. Never commit it.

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

## 4. First login and settings

1. Open the dashboard. Log in as `Admin` with your password, then enter the 6-digit code the Telegram bot sends you.
   Save the recovery codes that appear.
2. **Settings → Telegram:** click *Register app webhook* so the Proceed/Hold buttons work.
3. **Settings → AI models:** add at least one AI provider and press **Test**.
4. **Settings → Brokers:** add your broker and press **Test**.
5. **Settings → MCP:** add any MCP servers and press **Test**. MCP servers are read-only.

AI, broker and MCP keys are entered **only** in these panels. They're stored AES-GCM encrypted in D1 and are never
read from `.env`. The bot starts in paper mode. Live auto-trading needs a paper burn-in and your explicit approval.

## 5. Optional: VPS daemons

Brokers need calls from a static IP, so all broker traffic goes through `vps/gateway`. To use it:

1. Put `VPS_HOST` and `VPS_USER` in `.env`.
2. Save your SSH key at the repo root as `ssh-key-2026-10-10.key` (gitignored).
3. Run:

```bash
node scripts/deploy-vps.mjs https://ai-trading-bot.<your-subdomain>.workers.dev
```

The script is built for an Oracle Cloud Ampere A1 (`VM.Standard.A1.Flex`) Ubuntu instance, and it aborts on any
other host. Edit that check in the script to use a different server. Playwright's system libraries need a
one-time manual install, described in `vps/quotes/README.md`.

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
- Report vulnerabilities privately through GitHub's *Report a vulnerability* button, not in public issues.

## License

[MIT](LICENSE)
