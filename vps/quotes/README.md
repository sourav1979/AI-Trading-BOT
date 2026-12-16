# Global quotes scraper (`atb-quotes`)

A headless Chromium (Playwright) script that reads 12 global market quotes from Yahoo Finance every 15 minutes.
It sends them to the Worker, which stores them in D1. The **Global Markets** page
(`https://ai-trading-bot.<your-subdomain>.workers.dev/global`) shows the latest quotes and refreshes itself every minute.

```
tickers.json ─► scraper.js (Oracle VPS, PM2) ─► data/quotes-YYYY-MM-DD.jsonl   (local log, 30 days)
                    │
                    └─ HMAC-signed POST /api/ingest/rows/global-quotes ─► D1 global_macro_quotes ─► /global
```

| Group | Instruments (D1 key → Yahoo symbol) |
|---|---|
| US equities | `DJI` ^DJI · `SPX` ^GSPC · `IXIC` ^IXIC |
| European equities | `DAX` ^GDAXI |
| Asian equities | `N225` ^N225 · `SSEC` 000001.SS · `HSI` ^HSI |
| Commodities & FX | `WTI` CL=F · `BRENT` BZ=F · `GOLD` GC=F · `DXY` DX-Y.NYB |
| Fixed income | `US10Y` ^TNX (divided by 10, see below) |

Yahoo no longer serves `^SSEC`, `XAUUSD=X` or `DXY` under those names, so the equivalent symbols above are used.

## How it works

- **Config-driven.** You can add, remove or re-point tickers, and change selectors, in `tickers.json` without touching the code.
  Each ticker's `instrument` is the key stored in D1. Any new key must also be added to `INSTRUMENTS` in
  `worker/src/routes/datasources.ts` and to the names in `web/src/components/tabs/InfoTabs.tsx`.
- **Extraction.** The scraper waits explicitly (`waitForSelector`) for stable data attributes (`[data-testid="qsp-price"]`,
  `fin-streamer[data-field=…]`, `[data-test=…]`), never for CSS classes. It also waits until the element holds a number,
  which skips the loading placeholder. If the page layout changes, it falls back to Yahoo's chart JSON inside the same
  browser context. The local log records which method was used (`dom` or `api`).
- **^TNX quirk.** Yahoo has historically quoted the 10-year yield ×10 (42.5 = 4.25%). `divideBy: 10` converts it, and
  `divideIfAbove: 15` stops it from dividing again if Yahoo shows the plain yield.
- **Stealth.** Each pass uses a desktop Chrome user-agent that matches the real engine version, a random platform and
  viewport, the `en-US` locale, no `navigator.webdriver` flag, and no automation blink feature. It doesn't load images or
  fonts, and it waits 1.5–4 s between pages. EU cookie-consent walls are dismissed automatically.
- **Error isolation.** Each ticker is scraped inside its own `try/catch`. A timeout or failure is logged, and the scraper
  moves on to the next ticker. Failures are listed in the daemon heartbeat, which the System Health agent watches.
- **Logging.** Every pass appends one JSON line per ticker to `data/quotes-<UTC date>.jsonl`. Each line has the asset
  name, symbol, price, daily change % and a UTC timestamp, or the error.
- **D1 write budget.** Rows are keyed per instrument per 15-minute slot (the same slot as the Worker's API cron). A quote
  that hasn't changed since the last post (closed market, weekend) isn't sent again. A normal day costs about 500–1,100
  writes out of the 100k free-plan limit. If an API data source is set up in *Settings → Data sources*, its quote wins
  over the scraped one for the same slot.

## Install on the Oracle VPS (Ubuntu, arm64)

`scripts/deploy-vps.mjs` copies this folder, runs `npm install`, downloads Chromium and starts `atb-quotes` under PM2.
Chromium's system libraries need root, so install them once by hand:

```bash
cd ~/ai-trading-bot/vps/quotes
npm install --omit=dev
sudo npx playwright install-deps chromium   # one-time: apt libraries Chromium needs
npx playwright install chromium             # browser binary (~/.cache/ms-playwright)
```

`vps/.env` must already contain `WORKER_URL` and `INGEST_HMAC_SECRET`. The deploy script writes both.

## Test

```bash
node scraper.js --once --dry-run                  # scrape all tickers, print them, post nothing
node scraper.js --once --dry-run --only=US10Y,DXY # just a few
HEADLESS=false node scraper.js --once --dry-run   # watch it (needs a display)
node scraper.js --once                            # one real pass → D1, then open /global
tail -n 12 data/quotes-$(date -u +%F).jsonl
```

The exit code is 0 when at least one ticker was scraped.

## Run on a schedule

**PM2 (recommended, what deploy uses).** `atb-quotes` is defined in `vps/ecosystem.config.cjs`. It runs a pass about
one minute into every 15-minute slot and stays `online` between passes, which the System Health agent expects.

```bash
pm2 start ~/ai-trading-bot/vps/ecosystem.config.cjs --only atb-quotes
pm2 logs atb-quotes --lines 50
```

**Plain cron (alternative).** Use this only if `atb-quotes` is **not** running under PM2. Otherwise both will scrape.

```bash
crontab -e
# every 15 minutes, one minute into the slot; uses the node on PATH at install time
1-59/15 * * * * cd $HOME/ai-trading-bot/vps/quotes && /usr/bin/env node scraper.js --once >> $HOME/ai-trading-bot/vps/quotes/data/cron.log 2>&1
```

## Troubleshooting

| Symptom | Fix |
|---|---|
| `browserType.launch: Executable doesn't exist` | `npx playwright install chromium` |
| `error while loading shared libraries` | `sudo npx playwright install-deps chromium` |
| Every ticker shows `method: "api"` in the log | Yahoo changed its markup. Update the `price` / `changePct` selectors in `tickers.json` |
| HTTP 429 from the Worker | The D1 daily write budget is used up. It resets at 00:00 UTC |
| `/global` shows "no data" for a new instrument | Add its key to `INSTRUMENTS` (Worker) and the names map (web), then redeploy |

## Economic calendar (`atb-calendar`, `calendar.js`)

Every 30 minutes (every 5 minutes just after a high-impact release, until its actual is published), a headless
Chromium session reads Investing.com's economic calendar for this week and next. It keeps medium- and
high-impact events for India, the US, the Euro Zone, the UK, Japan and China, with all times in IST. A plain HTTPS
client is refused with 403. The bot check passes about half of the browser sessions, so the script tries 3 fresh
browsers. If all 3 fail, it sends ForexFactory's weekly JSON instead (no India events and no actuals).

Events are posted to `POST /api/ingest/calendar` and upserted by event id, so unchanged events write 0 rows. The
Worker keeps a single source per date range: a ForexFactory upload is ignored where Investing.com events exist,
and an Investing.com upload replaces any ForexFactory rows and removes cancelled future events.

```bash
node calendar.js --once --dry-run   # print events, post nothing
pm2 logs atb-calendar --lines 20
```
