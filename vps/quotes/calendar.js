// Economic calendar scraper (PM2: atb-calendar). Every 30 minutes a headless Chromium opens Investing.com's economic
// calendar and reads this week's and next week's medium/high-impact releases for India and the major economies
// through the page's own calendar service (a plain HTTPS client is refused with 403). Events are posted HMAC-signed to
// the Worker (/api/ingest/calendar), which upserts them by event id, so unchanged events cost no D1 writes.
// If Investing.com fails, ForexFactory's weekly JSON (no India events, no actuals) is sent instead.
// Around a high-impact release whose actual is still blank, it re-checks every 5 minutes to pick up the figure.
//
// Usage: node calendar.js                 run forever (PM2)
//        node calendar.js --once          one pass then exit
//        node calendar.js --once --dry-run   scrape and print; nothing is posted
import { chromium } from 'playwright';
import { createHash } from 'node:crypto';

const args = process.argv.slice(2);
const ONCE = args.includes('--once');
const DRY_RUN = args.includes('--dry-run');
const DAEMON = 'atb-calendar';
const EVERY_MS = 30 * 60_000;
const FAST_MS = 5 * 60_000;

// Investing.com country ids → shown as their currency code (same codes as ForexFactory).
const COUNTRIES = { 14: 'INR', 5: 'USD', 72: 'EUR', 4: 'GBP', 35: 'JPY', 37: 'CNY' };
const IMPORTANCE = { 1: 'low', 2: 'medium', 3: 'high' };
const TZ_IST = 23; // Investing.com time-zone id for GMT+5:30 (datetimes come back in IST)
const FF_URL = 'https://nfs.faireconomy.media/ff_calendar_{week}.json';
const FF_CURRENCIES = new Set(Object.values(COUNTRIES));

const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);
const text = html => html.replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim();
const istDay = (d = new Date()) => new Date(d.getTime() + 5.5 * 3600_000).toISOString().slice(0, 10);
const addDays = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400_000).toISOString().slice(0, 10);

// One <tr class="js-event-item"> → event. Rows without a datetime (all-day holidays) are skipped.
export function parseInvestingRows(html) {
  const events = [];
  for (const row of html.split(/<tr /).filter(s => s.includes('js-event-item'))) {
    const id = /id="eventRowId_(\d+)"/.exec(row)?.[1];
    const dt = /data-event-datetime="(\d{4})\/(\d\d)\/(\d\d) (\d\d:\d\d:\d\d)"/.exec(row);
    const cur = /class="left flagCur[^"]*"[^>]*>[\s\S]*?<\/span>\s*([A-Z]{3})/.exec(row)?.[1];
    const bulls = /data-img_key="bull(\d)"/.exec(row)?.[1];
    const title = text(/<td class="left event"[^>]*>([\s\S]*?)<\/td>/.exec(row)?.[1] ?? '');
    const cell = name => text(new RegExp(`id="event${name}_${id}"[^>]*>([\\s\\S]*?)</td>`).exec(row)?.[1] ?? '') || null;
    if (!id || !dt || !title) continue;
    events.push({
      id: `inv:${id}`,
      event_time: new Date(`${dt[1]}-${dt[2]}-${dt[3]}T${dt[4]}+05:30`).toISOString(),
      country: cur ?? null, title, importance: IMPORTANCE[bulls] ?? 'low',
      actual: cell('Actual'), forecast: cell('Forecast'), previous: cell('Previous'),
    });
  }
  return events;
}

async function fromInvesting() {
  const browser = await chromium.launch({ args: ['--disable-blink-features=AutomationControlled', '--disable-dev-shm-usage'] });
  try {
    const major = browser.version().split('.')[0];
    const context = await browser.newContext({
      userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
      locale: 'en-US', extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
    });
    await context.addInitScript(() => Object.defineProperty(navigator, 'webdriver', { get: () => undefined }));
    await context.route('**/*', route => (['image', 'media', 'font'].includes(route.request().resourceType()) ? route.abort() : route.continue()));
    const page = await context.newPage();
    // The landing page may answer with a bot-check status, but it still sets the origin and cookies the service needs.
    await page.goto('https://www.investing.com/economic-calendar/', { waitUntil: 'domcontentloaded', timeout: 45_000 }).catch(() => { });
    // Give the bot check time to clear (it swaps the page for the real calendar table).
    await page.waitForSelector('#economicCalendarData, tr.js-event-item', { timeout: 25_000 }).catch(() => { });
    await sleep(2_000);
    const events = [];
    for (const tab of ['thisWeek', 'nextWeek']) {
      const call = () => page.evaluate(async ({ tab, countries, tz }) => {
        const body = new URLSearchParams([...countries.map(c => ['country[]', String(c)]), ['importance[]', '2'], ['importance[]', '3'],
        ['timeZone', String(tz)], ['timeFilter', 'timeOnly'], ['currentTab', tab], ['limit_from', '0']]);
        const r = await fetch('/economic-calendar/Service/getCalendarFilteredData', { method: 'POST', body, headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/x-www-form-urlencoded' } });
        return { status: r.status, body: await r.text() };
      }, { tab, countries: Object.keys(COUNTRIES).map(Number), tz: TZ_IST });
      let res = await call();
      if (res.status === 403) { await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => { }); await sleep(8_000); res = await call(); }
      if (res.status !== 200) throw new Error(`Investing.com ${tab}: HTTP ${res.status}`);
      const data = JSON.parse(res.body)?.data;
      if (typeof data !== 'string') throw new Error(`Investing.com ${tab}: unexpected response`);
      events.push(...parseInvestingRows(data));
    }
    if (!events.length) throw new Error('Investing.com returned no events');
    return events;
  } finally {
    await browser.close().catch(() => { });
  }
}

async function fromForexFactory() {
  const events = [];
  for (const week of ['thisweek', 'nextweek']) {
    const r = await fetch(FF_URL.replace('{week}', week), { headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36' }, signal: AbortSignal.timeout(20_000) });
    if (r.status === 404 && week === 'nextweek') continue; // published later in the week
    if (!r.ok) throw new Error(`ForexFactory ${week}: HTTP ${r.status}`);
    for (const e of await r.json()) {
      const impact = String(e.impact).toLowerCase();
      if (!FF_CURRENCIES.has(e.country) || !['high', 'medium'].includes(impact) || Number.isNaN(Date.parse(e.date))) continue;
      const event_time = new Date(e.date).toISOString();
      events.push({
        id: `ff:${createHash('sha256').update(`${e.country}|${event_time}|${e.title}`).digest('hex').slice(0, 32)}`,
        event_time, country: e.country, title: e.title, importance: impact,
        actual: null, forecast: e.forecast || null, previous: e.previous || null,
      });
    }
  }
  return events;
}

// Range covered by an upload, in IST days (used by the Worker to replace fallback rows and drop cancelled events).
const rangeOf = events => {
  const days = events.map(e => istDay(new Date(e.event_time))).sort();
  return { from: days[0], to: days.at(-1) };
};

// A high-impact release in the last 45 minutes without its actual yet → check again soon.
const awaitingActual = events => events.some(e => e.importance === 'high' && !e.actual && e.id.startsWith('inv:')
  && Date.now() - Date.parse(e.event_time) >= 0 && Date.now() - Date.parse(e.event_time) < 45 * 60_000);

let fallbackStreak = 0;

async function pass(worker) {
  let source = 'investing', events, fallbackReason = null;
  try {
    // The bot check passes some browser sessions and not others; a fresh browser usually gets through.
    for (let attempt = 1; ; attempt++) {
      try { events = await fromInvesting(); break; } catch (e) { if (attempt >= 3) throw e; log(`Investing.com attempt ${attempt}: ${e.message.split('\n')[0]}`); await sleep(10_000); }
    }
    fallbackStreak = 0;
  } catch (e) {
    fallbackReason = e.message.split('\n')[0].slice(0, 200);
    fallbackStreak++;
    log(`Investing.com failed (${fallbackReason}) → ForexFactory`);
    source = 'forexfactory';
    events = await fromForexFactory();
  }
  const { from, to } = events.length ? rangeOf(events) : { from: istDay(), to: addDays(istDay(), 7) };
  if (DRY_RUN) {
    for (const e of events) log(`${e.event_time.slice(0, 16)} ${String(e.country).padEnd(3)} ${e.importance.padEnd(6)} ${e.title}  A:${e.actual ?? '-'} F:${e.forecast ?? '-'} P:${e.previous ?? '-'}`);
    log(`${events.length} events from ${source} (${from} → ${to})`);
    return { events, source };
  }
  const res = await worker.signedPost(worker.cfg, '/api/ingest/calendar', { source, from, to, events }, 30_000);
  const detail = `${events.length} events from ${source} (${from} → ${to}), ${res?.written ?? 0} new/changed, ${res?.removed ?? 0} removed${res?.skipped ? ` (${res.skipped})` : ''}${fallbackReason ? ` | Investing.com: ${fallbackReason}` : ''}`;
  log(detail);
  const covered = events.length > 0 || Boolean(res?.skipped);
  const degraded = Boolean(fallbackReason) && (!covered || fallbackStreak >= 12);
  await worker.heartbeat(worker.cfg, DAEMON, degraded ? 'DEGRADED' : 'OK', detail);
  return { events, source };
}

async function connectWorker() {
  if (DRY_RUN) return null;
  const { loadConfig, signedPost } = await import('../lib/worker-client.mjs');
  const { heartbeat } = await import('../lib/angel-data.mjs');
  return { cfg: loadConfig(), signedPost, heartbeat };
}

const worker = await connectWorker();
process.on('SIGTERM', () => process.exit(0));
if (ONCE || DRY_RUN) {
  try { await pass(worker); } catch (e) { log(`error: ${e.message}`); process.exitCode = 1; }
} else {
  log(`${DAEMON} started → ${worker.cfg.workerUrl}`);
  for (; ;) {
    let fast = false;
    try {
      fast = awaitingActual((await pass(worker)).events);
    } catch (e) {
      log(`error: ${e.message}`);
      await worker.heartbeat(worker.cfg, DAEMON, 'ERROR', e.message.slice(0, 400));
    }
    await sleep(fast ? FAST_MS : EVERY_MS);
  }
}
