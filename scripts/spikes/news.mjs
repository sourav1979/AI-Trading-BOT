// Spike: macro news RSS sources respond and contain items.
import { loadEnv, Spike, fetchWithTimeout, BROWSER_UA } from './lib.mjs';

loadEnv();
const s = new Spike('news');

const feeds = {
  'Google News: NIFTY/Sensex (1d)': 'https://news.google.com/rss/search?q=NIFTY+OR+Sensex+when:1d&hl=en-IN&gl=IN&ceid=IN:en',
  'Google News: RBI policy (7d)': 'https://news.google.com/rss/search?q=RBI+monetary+policy+when:7d&hl=en-IN&gl=IN&ceid=IN:en',
  'Google News: Federal Reserve (7d)': 'https://news.google.com/rss/search?q=Federal+Reserve+rates+when:7d&hl=en-US&gl=US&ceid=US:en',
  'RBI press releases RSS': 'https://www.rbi.org.in/pressreleases_rss.xml',
  'Federal Reserve press RSS': 'https://www.federalreserve.gov/feeds/press_all.xml',
};

for (const [label, url] of Object.entries(feeds)) {
  await s.step(label, async () => {
    const r = await fetchWithTimeout(url, { headers: { 'User-Agent': BROWSER_UA } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const xml = await r.text();
    const items = xml.match(/<item[\s>]/g)?.length ?? 0;
    if (!items) throw new Error('no <item> entries');
    const first = xml.match(/<item[\s\S]*?<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/)?.[1]?.trim().slice(0, 80);
    return `${items} items; first: "${first}"`;
  });
}

process.exitCode = s.save() ? 1 : 0;
