// News ingestion. RBI + Federal Reserve feeds are fetched by the Worker cron; Google News blocks Cloudflare's egress
// (HTTP 503), so the VPS fetches those feeds and posts the raw RSS to /api/ingest/news-feed. Both paths share
// the same parser and storage below.
// The same story often appears in several feeds; it is stored once — matched by canonical URL OR normalised title.
// New items are embedded with Workers AI into Vectorize (vector id = news id, so re-embedding never duplicates).
import type { Env } from '../env';
import { sha256Hex } from '../lib/crypto';
import { batchWithRetry, d1Retry, errorDetail, logOp, logSystemError } from '../lib/db';
import { utcDay } from '../lib/ingest';

const FEEDS: { source: string; url: string }[] = [
  { source: 'rbi', url: 'https://www.rbi.org.in/pressreleases_rss.xml' },
  { source: 'fed', url: 'https://www.federalreserve.gov/feeds/press_all.xml' },
];
const EMBED_MODEL = '@cf/baai/bge-base-en-v1.5';

const decode = (s: string) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/<[^>]+>/g, '').trim();
const tag = (item: string, name: string) => { const m = item.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, 'i')); return m ? decode(m[1]) : ''; };

// Google News titles end with " - Publisher"; tracking parameters and fragments vary between feeds.
export function normaliseTitle(title: string): string {
  return title.replace(/\s+-\s+[^-]{2,60}$/, '').toLowerCase().replace(/[^a-z0-9%₹$]+/g, ' ').trim();
}
export function canonicalUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const p of [...u.searchParams.keys()]) if (/^(utm_|oc$|ved$|usg$|fbclid|gclid)/i.test(p)) u.searchParams.delete(p);
    u.hash = '';
    return `${u.hostname.replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return url.trim();
  }
}

interface Item { id: string; title_key: string; title: string; url: string; source: string; published_at: string | null; summary: string | null }

async function fetchFeed(feed: { source: string; url: string }): Promise<Item[]> {
  const r = await fetch(feed.url, { headers: { 'User-Agent': 'ai-trading-bot/1.0 (+news reader)', Accept: 'application/rss+xml, application/xml, text/xml' }, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${feed.source}: HTTP ${r.status}`);
  return parseFeed(await r.text(), feed.source);
}

export async function parseFeed(xml: string, source: string): Promise<Item[]> {
  const feed = { source };
  const items: Item[] = [];
  for (const m of xml.matchAll(/<item[\s>][\s\S]*?<\/item>/gi)) {
    const it = m[0];
    const title = tag(it, 'title');
    const url = tag(it, 'link') || (it.match(/<link[^>]*href="([^"]+)"/i)?.[1] ?? '');
    if (!title || !url) continue;
    // RBI's pubDate carries no zone ("Mon, 12 Oct 2026 11:25:00") and is IST; parsed bare it would read as UTC.
    const raw = tag(it, 'pubDate') || tag(it, 'dc:date');
    const pub = raw && !/(GMT|UTC|Z|[+-]\d{2}:?\d{2})\s*$/i.test(raw) && /^\w{3}, /.test(raw) ? `${raw} +0530` : raw;
    const published = pub && !Number.isNaN(Date.parse(pub)) ? new Date(pub).toISOString() : null;
    const desc = tag(it, 'description');
    items.push({
      id: await sha256Hex(canonicalUrl(url)),
      title_key: await sha256Hex(normaliseTitle(title)),
      title: title.slice(0, 500), url: url.slice(0, 1000), source: feed.source, published_at: published,
      summary: desc && desc !== title ? desc.slice(0, 1000) : null,
    });
  }
  return items;
}

export async function ingestNews(env: Env): Promise<{ fetched: number; inserted: number; embedded: number; errors: string[] }> {
  const s = await env.DB.prepare('SELECT news_enabled FROM ingestion_settings WHERE id = 1').first<{ news_enabled: number }>();
  if (!s?.news_enabled) return { fetched: 0, inserted: 0, embedded: 0, errors: [] };
  const errors: string[] = [];
  const all: Item[] = [];
  for (const f of FEEDS) {
    try { all.push(...(await fetchFeed(f))); } catch (e) { errors.push((e as Error).message); }
  }
  return storeNews(env, all, errors, 'cron.news', FEEDS.length);
}

// Stores items once: same canonical URL (id) or same normalised title (title_key) = already stored = 0 writes.
export async function storeNews(env: Env, all: Item[], errors: string[], logSource: string, feedCount: number) {
  // De-duplicate inside this run first (same story in two feeds), keeping the first source seen.
  const seenUrl = new Set<string>();
  const seenTitle = new Set<string>();
  const unique = all.filter(i => (seenUrl.has(i.id) || seenTitle.has(i.title_key) ? false : (seenUrl.add(i.id), seenTitle.add(i.title_key), true)));

  // INSERT OR IGNORE: rows already stored (same URL id, or same title_key via the unique index) cost no writes.
  let inserted = 0;
  let billed = 0;
  const newIds: string[] = [];
  try {
    for (let i = 0; i < unique.length; i += 12) {
      const chunk = unique.slice(i, i + 12);
      const res = await batchWithRetry(env, chunk.map(n => env.DB.prepare(
        'INSERT OR IGNORE INTO macro_news_feed (id, published_at, source, title, url, summary, title_key) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).bind(n.id, n.published_at, n.source, n.title, n.url, n.summary, n.title_key)));
      res.forEach((r, k) => { if (r.meta.changes) { inserted++; billed += (r.meta as { rows_written?: number }).rows_written ?? r.meta.changes; newIds.push(chunk[k].id); } });
    }
    if (billed) {
      await d1Retry(() => env.DB.prepare('INSERT INTO write_usage (day, rows_written) VALUES (?1, ?2) ON CONFLICT(day) DO UPDATE SET rows_written = rows_written + ?2').bind(utcDay(), billed).run());
    }
    await logOp(env, { table: 'macro_news_feed', op: 'BATCH', count: inserted, status: 'SUCCESS', source: logSource,
      reason: `${all.length} fetched from ${feedCount - errors.length}/${feedCount} feeds, ${unique.length} unique, ${inserted} new, ${all.length - inserted} duplicates skipped${errors.length ? ` | feed errors: ${errors.join('; ')}` : ''}` });
  } catch (e) {
    await logOp(env, { table: 'macro_news_feed', op: 'BATCH', count: inserted, status: 'FAILED', source: logSource, reason: errorDetail(env, e) });
    throw e;
  }

  // Embed the new items now (bounded per run); anything left over is picked up by embedNewsBacklog().
  const embedded = await embedItems(env, unique.filter(n => newIds.includes(n.id)).slice(0, EMBED_BATCH));
  return { fetched: all.length, inserted, embedded, errors };
}

const EMBED_BATCH = 50;

// Vector id = news id, so re-embedding the same item overwrites rather than duplicates.
async function embedItems(env: Env, items: Pick<Item, 'id' | 'title' | 'summary' | 'published_at'>[]): Promise<number> {
  if (!items.length) return 0;
  try {
    const out = (await env.AI.run(EMBED_MODEL, { text: items.map(n => `${n.title}${n.summary ? `. ${n.summary}` : ''}`.slice(0, 1500)) })) as { data: number[][] };
    await env.VECTORS.upsert(items.map((n, k) => ({ id: `news:${n.id.slice(0, 48)}`, values: out.data[k], metadata: { doc_type: 'NEWS', date: (n.published_at ?? new Date().toISOString()).slice(0, 10), symbol: 'MACRO' } })));
    await batchWithRetry(env, [
      ...items.map(n => env.DB.prepare('INSERT OR IGNORE INTO vector_docs (vector_id, doc_type, ref_table, ref_id, date, text) VALUES (?, ?, ?, ?, ?, ?)')
        .bind(`news:${n.id.slice(0, 48)}`, 'NEWS', 'macro_news_feed', n.id, (n.published_at ?? '').slice(0, 10) || null, n.title)),
      ...items.map(n => env.DB.prepare('UPDATE macro_news_feed SET embedded = 1 WHERE id = ?').bind(n.id)),
    ]);
    return items.length;
  } catch (e) {
    await logSystemError(env, 'news.embed', 'WARN', e);
    return 0;
  }
}

// Called by the cron: embeds up to 100 stored items that don't have a vector yet (newest first).
export async function embedNewsBacklog(env: Env): Promise<number> {
  let total = 0;
  for (let round = 0; round < 2; round++) {
    const rows = await d1Retry(() => env.DB.prepare('SELECT id, title, summary, published_at FROM macro_news_feed WHERE embedded = 0 ORDER BY published_at DESC LIMIT ?').bind(EMBED_BATCH)
      .all<Pick<Item, 'id' | 'title' | 'summary' | 'published_at'>>());
    if (!rows.results.length) break;
    const n = await embedItems(env, rows.results);
    total += n;
    if (!n) break;
  }
  return total;
}
