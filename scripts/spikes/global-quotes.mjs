// Spike (run on the VPS): Playwright headless Chromium extracts global index/commodity quotes from
// Google Finance quote pages; Yahoo chart JSON and Stooq CSV are tested as fallback sources.
import { chromium } from 'playwright';
import { loadEnv, Spike, fetchWithTimeout, BROWSER_UA } from './lib.mjs';

loadEnv();
const s = new Spike('global-quotes');

const instruments = [
  { name: 'Dow Jones', google: '.DJI:INDEXDJX', yahoo: '^DJI', stooq: '^dji' },
  { name: 'S&P 500', google: '.INX:INDEXSP', yahoo: '^GSPC', stooq: '^spx' },
  { name: 'NASDAQ Composite', google: '.IXIC:INDEXNASDAQ', yahoo: '^IXIC', stooq: '^ndq' },
  { name: 'DAX', google: 'DAX:INDEXDB', yahoo: '^GDAXI', stooq: '^dax' },
  { name: 'Crude Oil WTI', google: 'CLW00:NYMEX', yahoo: 'CL=F', stooq: 'cl.f' },
  { name: 'Brent Crude', google: 'BZW00:NYMEX', yahoo: 'BZ=F', stooq: 'cb.f' },
  { name: 'Dollar Index (DXY)', google: '.DXY:INDEXICE', yahoo: 'DX-Y.NYB', stooq: 'dx.f' },
];

const browser = await chromium.launch({ headless: true });
const page = await (await browser.newContext({ userAgent: BROWSER_UA, locale: 'en-US' })).newPage();

for (const inst of instruments) {
  await s.step(`Playwright Google Finance: ${inst.name}`, async () => {
    await page.goto(`https://www.google.com/finance/quote/${inst.google}?hl=en`, { waitUntil: 'domcontentloaded', timeout: 30000 });
    // Consent interstitial appears for some regions/IPs.
    const consent = page.locator('button:has-text("Accept all")');
    if (await consent.count()) { await consent.first().click(); await page.waitForLoadState('domcontentloaded'); }
    // Google Finance renders the quote header as text: "<name> · <EXCHANGE> 51,654.95 +0.83%".
    const exchange = inst.google.split(':')[1];
    await page.waitForFunction(ex => document.body.innerText.includes(`· ${ex}`), exchange, { timeout: 15000 });
    const text = (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ');
    const m = text.match(new RegExp(`·\\s*${exchange}\\s+\\$?([\\d,]+\\.?\\d*)\\s+([+\\-−]?[\\d.]+)%`));
    if (!m) throw new Error(`quote header for ${exchange} not found`);
    const price = Number(m[1].replace(/,/g, ''));
    const changePct = Number(m[2].replace('−', '-'));
    if (!Number.isFinite(price) || price <= 0) throw new Error('price not found');
    return `price ${price}, change ${changePct}%`;
  });
}
await browser.close();

for (const inst of instruments) {
  await s.step(`Fallback Yahoo chart JSON: ${inst.name}`, async () => {
    const r = await fetchWithTimeout(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(inst.yahoo)}?range=5d&interval=1d`, { headers: { 'User-Agent': BROWSER_UA } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const m = (await r.json()).chart.result[0].meta;
    return `price ${m.regularMarketPrice}, prev close ${m.chartPreviousClose}, change ${(((m.regularMarketPrice - m.chartPreviousClose) / m.chartPreviousClose) * 100).toFixed(2)}%`;
  });
}

for (const inst of instruments) {
  await s.step(`Fallback Stooq CSV: ${inst.name}`, async () => {
    const r = await fetchWithTimeout(`https://stooq.com/q/l/?s=${encodeURIComponent(inst.stooq)}&f=sd2t2ohlcp&h&e=csv`, { headers: { 'User-Agent': BROWSER_UA } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const [head, row] = (await r.text()).trim().split(/\r?\n/);
    const q = Object.fromEntries(head.split(',').map((k, i) => [k.trim(), row?.split(',')[i]]));
    const close = Number(q.Close), prev = Number(q.Prev);
    if (!Number.isFinite(close)) throw new Error(`no data: ${row}`);
    return `price ${close}, date ${q.Date}${Number.isFinite(prev) ? `, change ${(((close - prev) / prev) * 100).toFixed(2)}%` : ''}`;
  });
}

process.exitCode = s.save() ? 1 : 0;
