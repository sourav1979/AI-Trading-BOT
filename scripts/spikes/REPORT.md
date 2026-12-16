# Phase 0 Spike Report

Generated 2026-10-10T19:53:40.182Z. Secrets are scrubbed from all details.

| Spike | Pass | Fail | Skip | Ran at |
|---|---|---|---|---|
| angel | 15 | 0 | 0 | 2026-10-10T19:44:52.934Z |
| bhavcopy | 6 | 0 | 0 | 2026-10-10T19:43:23.211Z |
| cloudflare | 5 | 1 | 0 | 2026-10-10T19:52:29.906Z |
| embeddings | 1 | 0 | 0 | 2026-10-10T19:42:37.398Z |
| env-check | 16 | 0 | 0 | 2026-10-10T19:42:05.695Z |
| global-quotes | 2 | 19 | 0 | 2026-10-10T19:51:41.497Z |
| news | 5 | 0 | 0 | 2026-10-10T19:43:21.010Z |
| telegram | 4 | 0 | 0 | 2026-10-10T19:45:45.594Z |

## angel

- ✅ **login (client code + PIN + TOTP)** — JWT + feed token received (55 ms)
- ✅ **getProfile** — exchanges: nse_fo,nse_cm,cde_fo,bse_fo,bse_cm; products: MARGIN,MIS,NRML,CNC,CO,BO (46 ms)
- ✅ **getRMS (funds)** — fields: net, availablecash, availableintradaypayin, availablelimitmargin, collateral, m2munrealized… (values not shown) (22 ms)
- ✅ **scrip master: resolve NIFTY / BANKNIFTY / INDIA VIX / NIFTY near-month FUT** — 149479 instruments; NIFTY=99926000, BANKNIFTY=99926009, VIX=99926017, FUT=NIFTY27OCT26FUT(48704); NIFTY option lot size=65 (694 ms)
- ✅ **LTP quote: NIFTY, BANKNIFTY, VIX** — Nifty 50=22520.45, Nifty Bank=55256.65, India VIX=14.38 (48 ms)
- ✅ **daily NIFTY, 5 years in one request** — 1239 candles, 2021-10-12T00:00:00+05:30 → 2026-10-09T00:00:00+05:30 (434 ms)
- ✅ **daily INDIA VIX, 5 years** — 1239 candles, 2021-10-12T00:00:00+05:30 → 2026-10-09T00:00:00+05:30 (428 ms)
- ✅ **1-min NIFTY, last 30 days** — 7220 candles, 2026-09-10T09:15:00+05:30 → 2026-10-09T15:29:00+05:30 (506 ms)
- ✅ **1-min NIFTY, ~5 years ago (history depth)** — 1500 candles, 2021-10-11T09:15:00+05:30 → 2021-10-14T15:29:00+05:30 (437 ms)
- ✅ **1-min NIFTY, ~2 years ago (history depth)** — 1126 candles, 2024-10-10T09:15:00+05:30 → 2024-10-15T09:15:00+05:30 (432 ms)
- ✅ **1-min NIFTY, 60-day window (per-request limit probe)** — 7581 candles, 2026-09-09T09:15:00+05:30 → 2026-10-09T15:29:00+05:30 (505 ms)
- ✅ **daily NIFTY near-month FUT (volume proxy)** — 19 candles, 2026-09-11T00:00:00+05:30 → 2026-10-09T00:00:00+05:30 (425 ms)
- ✅ **1-min NIFTY near-month FUT** — 2695 candles, 2026-09-30T09:15:00+05:30 → 2026-10-09T15:39:00+05:30 (447 ms)
- ✅ **SmartStream WebSocket: connect + subscribe NIFTY (10 s)** — connected; 1 binary tick frames in 10 s (0 is expected when the market is closed) (10011 ms)
- ✅ **logout** — session closed (50 ms)
- 📝 calling from public IP <VPS_HOST>

## bhavcopy

- ✅ **legacy: download** — 2024-06-28, 3271 KB (481 ms)
- ✅ **legacy: parse + NIFTY ATM±10** — 41519 rows; NIFTY ref 24132.25, ATM 24150, 18 expiries, near 04-Jul-2024: 42 CE/PE rows in ATM±10 (100 ms)
- ✅ **legacy: BANKNIFTY ATM±10** — ATM 52500, near 03-Jul-2024: 42 rows (81 ms)
- ✅ **udiff: download** — 2026-10-08, 6555 KB (295 ms)
- ✅ **udiff: parse + NIFTY ATM±10** — 36982 rows; NIFTY ref 22520.45, ATM 22500, 18 expiries, near 2026-10-13: 42 CE/PE rows in ATM±10 (131 ms)
- ✅ **udiff: BANKNIFTY ATM±10** — ATM 55300, near 2026-10-27: 42 rows (119 ms)

## cloudflare

- ✅ **API token valid** — status=active (507 ms)
- ✅ **Workers: list scripts** — ai-trading-bot is free (942 ms)
- ✅ **D1: list databases** — ai-trading-db does not exist yet; CLOUDFLARE_D1_DATABASE_ID matches no database (stale) (518 ms)
- ✅ **Vectorize: list indexes** — ai-trading-vector-index does not exist yet (832 ms)
- ❌ **R2: list buckets** — HTTP 403 10042: Please enable R2 through the Cloudflare Dashboard. (476 ms)
- ✅ **workers.dev subdomain** — ai-trading-bot would be served at ai-trading-bot.<your-subdomain>.workers.dev (820 ms)

## embeddings

- ✅ **Workers AI @cf/baai/bge-base-en-v1.5 returns 768 dims** — 2 vectors × 768 dims (790 ms)

## env-check

- ✅ **Cloudflare account** — from CLOUDFLARE_ACCOUNT_ID
- ✅ **Cloudflare API token** — from CLOUDFLARE_API_TOKEN
- ✅ **VPS host** — from VPS_HOST
- ✅ **VPS user** — from VPS_USER
- ✅ **SSH key path** — from SSH_PRIVATE_KEY_PATH
- ✅ **GitHub token** — from GITHUB_PERSONAL_ACCESS_TOKEN
- ✅ **Telegram bot token** — from TELEGRAM_BOT_TOKEN
- ✅ **Telegram chat ID** — from TELEGRAM_CHAT_ID
- ✅ **Angel API key (spike only)** — from ANGEL_API_KEY
- ✅ **Angel client code (spike only)** — from ANGEL_CLIENT_ID
- ✅ **Angel PIN (spike only)** — from ANGEL_PIN
- ✅ **Angel TOTP secret (spike only)** — from ANGEL_TOTP_SECRET
- ✅ **ANGEL_API_KEY == ANGELONE_API_KEY** — 
- ✅ **ANGEL_CLIENT_ID == ANGELONE_CLIENT_CODE** — 
- ✅ **ANGEL_PIN == ANGELONE_PASSWORD** — 
- ✅ **ANGEL_TOTP_SECRET == ANGELONE_TOTP_SECRET** — 

## global-quotes

- ✅ **Playwright Google Finance: Dow Jones** — price 51654.95, change 0.83% (3417 ms)
- ❌ **Playwright Google Finance: S&P 500** — page.waitForFunction: Timeout 15000ms exceeded. (16198 ms)
- ❌ **Playwright Google Finance: NASDAQ Composite** — page.waitForFunction: Timeout 15000ms exceeded. (15846 ms)
- ❌ **Playwright Google Finance: DAX** — page.waitForFunction: Timeout 15000ms exceeded. (16655 ms)
- ❌ **Playwright Google Finance: Crude Oil WTI** — page.waitForFunction: Timeout 15000ms exceeded. (16305 ms)
- ❌ **Playwright Google Finance: Brent Crude** — page.waitForFunction: Timeout 15000ms exceeded. (16110 ms)
- ❌ **Playwright Google Finance: Dollar Index (DXY)** — page.waitForFunction: Timeout 15000ms exceeded. (15509 ms)
- ❌ **Fallback Yahoo chart JSON: Dow Jones** — HTTP 429 (106 ms)
- ❌ **Fallback Yahoo chart JSON: S&P 500** — HTTP 429 (76 ms)
- ❌ **Fallback Yahoo chart JSON: NASDAQ Composite** — HTTP 429 (107 ms)
- ❌ **Fallback Yahoo chart JSON: DAX** — HTTP 429 (122 ms)
- ❌ **Fallback Yahoo chart JSON: Crude Oil WTI** — HTTP 429 (61 ms)
- ❌ **Fallback Yahoo chart JSON: Brent Crude** — HTTP 429 (62 ms)
- ✅ **Fallback Yahoo chart JSON: Dollar Index (DXY)** — price 102.231, prev close 102.17, change 0.06% (8 ms)
- ❌ **Fallback Stooq CSV: Dow Jones** — HTTP 404 (627 ms)
- ❌ **Fallback Stooq CSV: S&P 500** — HTTP 404 (375 ms)
- ❌ **Fallback Stooq CSV: NASDAQ Composite** — HTTP 404 (124 ms)
- ❌ **Fallback Stooq CSV: DAX** — HTTP 404 (123 ms)
- ❌ **Fallback Stooq CSV: Crude Oil WTI** — HTTP 404 (122 ms)
- ❌ **Fallback Stooq CSV: Brent Crude** — HTTP 404 (122 ms)
- ❌ **Fallback Stooq CSV: Dollar Index (DXY)** — HTTP 404 (124 ms)
- 📝 Google Finance redesign: the quote header is no longer in page text; the Dow "PASS" is a FALSE POSITIVE (a Dow ticker strip appears on every page). Real result: 0/7 via Playwright.
- 📝 Yahoo chart JSON rate-limited (HTTP 429) from the VPS IP; Stooq CSV returned HTTP 404 for all symbols.

## news

- ✅ **Google News: NIFTY/Sensex (1d)** — 58 items; first: "Sensex Tanks 1.44%, Nifty Drops 1.64%; Midcap and Smallcap Indices Fall Over 2% " (731 ms)
- ✅ **Google News: RBI policy (7d)** — 100 items; first: "RBI’s Monetary Policy Committee meeting begins in Mumbai | Akashvani News - News" (490 ms)
- ✅ **Google News: Federal Reserve (7d)** — 100 items; first: "A Top Fed Official Casts Further Doubt on a Rate Rise This Month - The New York " (490 ms)
- ✅ **RBI press releases RSS** — 10 items; first: "RBI announces special window for Public Sector Oil Marketing Companies to meet d" (402 ms)
- ✅ **Federal Reserve press RSS** — 20 items; first: "Federal Reserve Board releases results of the 2025 Survey of Consumer Finances, " (375 ms)

## telegram

- ✅ **getMe (token valid)** — bot @nsepricealertbot (697 ms)
- ✅ **getWebhookInfo** — no webhook (polling available) (657 ms)
- ✅ **sendMessage with Proceed/Hold buttons** — message 5697 delivered to chat (400 ms)
- ✅ **receive button callback** — user tapped "hold"; authorized chat verified (121975 ms)
