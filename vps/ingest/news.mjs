// News daemon (PM2: atb-news). Google News blocks Cloudflare Workers (HTTP 503) but not the VPS, so the VPS fetches
// these RSS feeds every 15 minutes and posts the raw XML to the Worker, which parses, de-duplicates (by URL and by
// normalised title, across all feeds) and embeds them. RBI and Fed feeds are fetched by the Worker itself.
import { loadConfig, signedPost } from '../lib/worker-client.mjs';
import { heartbeat } from '../lib/angel-data.mjs';

const cfg = loadConfig();
const DAEMON = 'atb-news';
const EVERY_MS = 15 * 60_000;
const FEEDS = [
  ['google-news:nifty', 'https://news.google.com/rss/search?q=NIFTY+OR+Sensex+OR+%22Bank+Nifty%22+when:1d&hl=en-IN&gl=IN&ceid=IN:en'],
  ['google-news:rbi', 'https://news.google.com/rss/search?q=RBI+monetary+policy+OR+repo+rate+when:2d&hl=en-IN&gl=IN&ceid=IN:en'],
  ['google-news:fed', 'https://news.google.com/rss/search?q=%22Federal+Reserve%22+rates+when:2d&hl=en-US&gl=US&ceid=US:en'],
  ['google-news:global', 'https://news.google.com/rss/search?q=crude+oil+OR+%22dollar+index%22+OR+%22Wall+Street%22+when:1d&hl=en-US&gl=US&ceid=US:en'],
];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function run() {
  const feeds = [];
  for (const [source, url] of FEEDS) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'ai-trading-bot/1.0 (+news reader)', Accept: 'application/rss+xml, application/xml' }, signal: AbortSignal.timeout(20_000) });
      feeds.push(r.ok ? { source, xml: await r.text() } : { source, error: `HTTP ${r.status}` });
    } catch (e) {
      feeds.push({ source, error: e.message });
    }
  }
  const res = await signedPost(cfg, '/api/ingest/news-feed', { feeds }, 60_000);
  log(`news: ${res.fetched ?? 0} fetched, ${res.inserted ?? 0} new, ${res.embedded ?? 0} embedded${res.errors?.length ? ` | errors: ${res.errors.join('; ')}` : ''}${res.skipped ? ` | ${res.skipped}` : ''}`);
  await heartbeat(cfg, DAEMON, 'OK', `${res.inserted ?? 0} new of ${res.fetched ?? 0}`);
}

log(`${DAEMON} started → ${cfg.workerUrl}`);
for (;;) {
  try { await run(); } catch (e) { log(`error: ${e.message}`); await heartbeat(cfg, DAEMON, 'ERROR', e.message.slice(0, 400)); }
  await sleep(EVERY_MS);
}
