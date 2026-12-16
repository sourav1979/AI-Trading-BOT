// Global quotes scraper (PM2: atb-quotes). Every 15 minutes a headless Chromium visits the quote page of each ticker
// in tickers.json, reads price and day change from stable data attributes, appends every result to a local JSONL log
// and posts the changed quotes (HMAC-signed) to the Worker, which stores them in D1 global_macro_quotes for /global.
// API data sources (Settings → Data sources) outrank 'playwright' for the same 15-minute slot (SPECS.globalQuotes).
//
// Usage: node scraper.js                 run forever, aligned to the 15-minute slots (PM2)
//        node scraper.js --once          one pass then exit (crontab / manual test)
//        node scraper.js --once --dry-run [--only=DJI,US10Y]   scrape and print; nothing is posted
import { chromium } from 'playwright';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

const args = process.argv.slice(2);
const ONCE = args.includes('--once');
const DRY_RUN = args.includes('--dry-run');
const ONLY = args.find(a => a.startsWith('--only='))?.slice(7).split(',').map(s => s.trim().toUpperCase());
const CONFIG = JSON.parse(readFileSync(new URL('./tickers.json', import.meta.url), 'utf8'));
const DATA_DIR = new URL('./data/', import.meta.url);
const STATE_FILE = new URL('./data/last-posted.json', import.meta.url);
const DAEMON = 'atb-quotes';
const KEEP_LOG_DAYS = 30;
const EVERY_MS = (CONFIG.intervalMinutes ?? 15) * 60_000;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const jitter = (min, max) => min + Math.floor(Math.random() * (max - min));
const pick = list => list[Math.floor(Math.random() * list.length)];
const log = (...a) => console.log(new Date().toISOString(), ...a);

// Same 15-minute slot the Worker cron uses (worker/src/jobs/global-quotes.ts), so sources compete per slot.
const quoteSlot = (d = new Date()) => {
  const t = new Date(d);
  t.setUTCSeconds(0, 0);
  t.setUTCMinutes(t.getUTCMinutes() - (t.getUTCMinutes() % 15));
  return t.toISOString();
};

// "42,345.67" → 42345.67, "(+0.52%)" → 0.52, "−1.2%" → -1.2 (Unicode minus).
export function parseNumber(text) {
  if (text == null) return null;
  const m = String(text).replace(/[−–]/g, '-').replace(/,/g, '').match(/[-+]?\d*\.?\d+/);
  return m ? Number(m[0]) : null;
}

// ^TNX quirk: Yahoo quotes the 10-year yield ×10 (42.5 = 4.25%). The guard keeps it correct if Yahoo shows the plain yield.
function applyScale(t, value) {
  if (value == null || !t.divideBy) return value;
  if (t.divideIfAbove != null && Math.abs(value) <= t.divideIfAbove) return value;
  return value / t.divideBy;
}

const fill = (template, t) => template.replaceAll('{symbol}', t.symbol).replaceAll('{path}', t.path ?? '');
const fillUrl = (template, t) => template.replaceAll('{symbol}', encodeURIComponent(t.symbol)).replaceAll('{path}', t.path ?? '');

// --- Browser (stealth-ish: real engine version in a desktop UA, random viewport, no webdriver flag, no heavy assets) ---

const PLATFORMS = ['Windows NT 10.0; Win64; x64', 'Macintosh; Intel Mac OS X 10_15_7', 'X11; Linux x86_64'];
const VIEWPORTS = [[1366, 768], [1440, 900], [1536, 864], [1600, 900], [1920, 1080]];

let browser = null;
let stopping = false; // set on SIGINT/SIGTERM so a restart mid-pass isn't logged as ticker failures

async function newContext() {
  browser = await chromium.launch({
    headless: process.env.HEADLESS !== 'false',
    args: ['--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage'],
  });
  const major = browser.version().split('.')[0];
  const [w, h] = pick(VIEWPORTS);
  const context = await browser.newContext({
    userAgent: `Mozilla/5.0 (${pick(PLATFORMS)}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    viewport: { width: w - jitter(0, 40), height: h - jitter(0, 60) },
    locale: 'en-US',
    timezoneId: 'America/New_York',
    extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
  });
  await context.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => undefined }));
  // Quotes need only HTML and scripts; skipping images, media and fonts keeps the 1-OCPU VPS fast and light.
  await context.route('**/*', route => (['image', 'media', 'font'].includes(route.request().resourceType()) ? route.abort() : route.continue()));
  context.setDefaultNavigationTimeout(CONFIG.navigationTimeoutMs ?? 30_000);
  return context;
}

async function dismissConsent(page, provider) {
  for (const sel of provider.consentButtons ?? []) {
    const btn = page.locator(sel).first();
    if (await btn.isVisible().catch(() => false)) {
      await btn.click({ timeout: 5_000 }).catch(() => {});
      break;
    }
  }
  // EU visitors are redirected to consent.yahoo.com / guce first; wait to be sent back to the quote page.
  if (/consent\.|guce\./.test(page.url())) await page.waitForURL(u => !/consent\.|guce\./.test(u.host), { timeout: 15_000 }).catch(() => {});
}

// First selector with a digit in its text wins; data-value is the fallback for fin-streamer elements.
async function readFirst(page, selectors) {
  for (const sel of selectors) {
    const el = page.locator(sel).first();
    if (!(await el.count())) continue;
    const text = (await el.textContent({ timeout: 2_000 }).catch(() => null))?.trim();
    const value = parseNumber(/\d/.test(text ?? '') ? text : await el.getAttribute('data-value').catch(() => null));
    if (value != null && Number.isFinite(value)) return value;
  }
  return null;
}

async function scrapeDom(context, t, provider) {
  const page = await context.newPage();
  try {
    await page.goto(fillUrl(provider.url, t), { waitUntil: 'domcontentloaded' });
    await dismissConsent(page, provider);
    const priceSels = provider.price.map(s => fill(s, t));
    const timeout = CONFIG.selectorTimeoutMs ?? 15_000;
    await page.waitForSelector(priceSels.join(', '), { state: 'attached', timeout });
    // Loading state: the element can exist before the streamer fills it — wait until it holds a number.
    await page.waitForFunction(sels => sels.some(s => /\d/.test(document.querySelector(s)?.textContent ?? '')), priceSels, { timeout });
    const price = await readFirst(page, priceSels);
    const changePct = await readFirst(page, provider.changePct.map(s => fill(s, t)));
    if (price == null) throw new Error('price element empty');
    return { price, changePct };
  } finally {
    await page.close().catch(() => {});
  }
}

// Fallback when the page layout changes: Yahoo's chart JSON through the same browser context (same cookies/UA).
async function scrapeApi(context, t, provider) {
  const r = await context.request.get(fillUrl(provider.apiFallback, t), { headers: { Accept: 'application/json' }, timeout: 20_000 });
  if (!r.ok()) throw new Error(`chart API HTTP ${r.status()}`);
  const meta = (await r.json())?.chart?.result?.[0]?.meta;
  const price = Number(meta?.regularMarketPrice);
  const prev = Number(meta?.previousClose ?? meta?.chartPreviousClose);
  if (!Number.isFinite(price)) throw new Error('chart API returned no price');
  return { price, changePct: Number.isFinite(prev) && prev ? (price / prev - 1) * 100 : null };
}

async function scrapeTicker(context, t) {
  const provider = CONFIG.providers[t.provider];
  if (!provider) throw new Error(`unknown provider "${t.provider}"`);
  let raw, method = 'dom', domError = null;
  try {
    raw = await scrapeDom(context, t, provider);
  } catch (e) {
    if (!provider.apiFallback) throw e;
    domError = e.message.split('\n')[0];
    raw = await scrapeApi(context, t, provider);
    method = 'api';
  }
  const price = applyScale(t, raw.price);
  if (!Number.isFinite(price) || price <= 0) throw new Error(`implausible price ${raw.price}`);
  const changePct = raw.changePct != null && Number.isFinite(raw.changePct) ? Math.round(raw.changePct * 100) / 100 : null;
  const prevClose = changePct != null ? Math.round((price / (1 + changePct / 100)) * 10_000) / 10_000 : null;
  return { price, changePct, prevClose, method, domError };
}

// --- Local log + state ---

function appendLog(records) {
  mkdirSync(DATA_DIR, { recursive: true });
  const file = new URL(`quotes-${new Date().toISOString().slice(0, 10)}.jsonl`, DATA_DIR);
  appendFileSync(file, records.map(r => JSON.stringify(r)).join('\n') + '\n');
  const cutoff = new Date(Date.now() - KEEP_LOG_DAYS * 86_400_000).toISOString().slice(0, 10);
  for (const f of readdirSync(DATA_DIR)) {
    const day = /^quotes-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(f)?.[1];
    if (day && day < cutoff) unlinkSync(new URL(f, DATA_DIR));
  }
}

const readState = () => { try { return existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {}; } catch { return {}; } };

// --- One pass ---

async function run(worker) {
  const tickers = CONFIG.tickers.filter(t => !ONLY || ONLY.includes(t.instrument));
  const slot = quoteSlot();
  const records = [];
  const context = await newContext();
  try {
    for (const t of tickers) {
      if (stopping) break;
      const base = { ts_utc: new Date().toISOString(), instrument: t.instrument, name: t.name, symbol: t.symbol };
      try {
        const q = await scrapeTicker(context, t);
        records.push({ ...base, ok: true, price: q.price, change_pct: q.changePct, prev_close: q.prevClose, method: q.method, ...(q.domError && { dom_error: q.domError }) });
        log(`${t.instrument.padEnd(6)} ${String(q.price).padStart(12)}  ${q.changePct == null ? '   n/a' : `${q.changePct >= 0 ? '+' : ''}${q.changePct.toFixed(2)}%`}  (${q.method})`);
      } catch (e) {
        if (stopping) break;
        const error = e.message.split('\n')[0].slice(0, 300);
        records.push({ ...base, ok: false, error });
        log(`${t.instrument.padEnd(6)} FAILED: ${error}`);
      }
      await sleep(jitter(1_500, 4_000)); // human-ish pacing between pages
    }
  } finally {
    await browser?.close().catch(() => {});
    browser = null;
  }
  appendLog(records);

  const good = records.filter(r => r.ok);
  const failed = records.filter(r => !r.ok).map(r => r.instrument);
  if (DRY_RUN) return { ok: good.length, total: records.length, written: 0, failed };

  // Unchanged quotes (markets closed, weekends) are not re-posted: each slot would otherwise cost a D1 write.
  const state = readState();
  const rows = good
    .filter(r => state[r.instrument]?.price !== r.price || state[r.instrument]?.change_pct !== r.change_pct)
    .map(r => ({ instrument: r.instrument, ts: slot, price: r.price, prev_close: r.prev_close, change_pct: r.change_pct, source: 'playwright' }));
  let written = 0;
  if (rows.length) {
    const res = await worker.signedPost(worker.cfg, '/api/ingest/rows/global-quotes', { rows, kind: 'live', source: 'playwright' }, 30_000);
    written = res?.written ?? 0;
    for (const r of rows) state[r.instrument] = { price: r.price, change_pct: r.change_pct, ts: r.ts };
    writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  }
  return { ok: good.length, total: records.length, written, posted: rows.length, failed };
}

// --- Main ---

async function connectWorker() {
  if (DRY_RUN) return null;
  const { loadConfig, signedPost } = await import('../lib/worker-client.mjs');
  const { heartbeat } = await import('../lib/angel-data.mjs');
  return { cfg: loadConfig(), signedPost, heartbeat };
}

async function pass(worker) {
  try {
    const r = await run(worker);
    const detail = `${r.ok}/${r.total} scraped, ${r.posted ?? 0} changed, ${r.written} written${r.failed.length ? ` | failed: ${r.failed.join(', ')}` : ''}`;
    log(detail);
    await worker?.heartbeat(worker.cfg, DAEMON, r.ok ? 'OK' : 'ERROR', detail);
    return r.ok > 0;
  } catch (e) {
    log(`error: ${e.message}`);
    await worker?.heartbeat(worker.cfg, DAEMON, 'ERROR', e.message.slice(0, 400));
    return false;
  }
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { stopping = true; await browser?.close().catch(() => {}); process.exit(0); });

const worker = await connectWorker();
if (ONCE || DRY_RUN) {
  process.exitCode = (await pass(worker)) ? 0 : 1;
} else {
  log(`${DAEMON} started → ${worker.cfg.workerUrl} (${CONFIG.tickers.length} tickers every ${EVERY_MS / 60_000} min)`);
  for (;;) {
    await pass(worker);
    // Start each pass ~1 min into the next 15-minute slot so it lands in a fresh slot.
    await sleep(EVERY_MS - (Date.now() % EVERY_MS) + 60_000);
  }
}
