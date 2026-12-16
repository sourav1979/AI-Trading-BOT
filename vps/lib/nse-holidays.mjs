// NSE F&O trading holidays from NSE's own holiday master (segment "FO"), posted to the Worker's market_holidays.
// NSE blocks Cloudflare IPs, so the VPS fetches it. Called once a day by the live daemon; the Worker only writes
// rows that changed, so a daily sync of an unchanged list costs no D1 writes.
import { signedPost } from './worker-client.mjs';

const URL_FO = 'https://www.nseindia.com/api/holiday-master?type=trading';
const MONTHS = { Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06', Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12' };

// "20-Oct-2026" → "2026-10-20"
const toIso = s => { const m = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(String(s).trim()); return m && MONTHS[m[2]] ? `${m[3]}-${MONTHS[m[2]]}-${m[1]}` : null; };

export async function fetchFoHolidays() {
  const r = await fetch(URL_FO, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
      Accept: 'application/json', 'Accept-Language': 'en-US,en;q=0.9', Referer: 'https://www.nseindia.com/resources/exchange-communication-holidays',
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!r.ok) throw new Error(`NSE holiday master HTTP ${r.status}`);
  const fo = (await r.json())?.FO;
  if (!Array.isArray(fo) || !fo.length) throw new Error('NSE holiday master has no FO list');
  return fo.map(h => ({ date: toIso(h.tradingDate), description: `${String(h.description ?? '').trim()}${/^(Saturday|Sunday)$/.test(h.weekDay) ? ` (${h.weekDay})` : ''}` }))
    .filter(h => h.date && h.description);
}

export async function syncHolidays(cfg) {
  const holidays = await fetchFoHolidays();
  return signedPost(cfg, '/api/ingest/holidays', { holidays });
}
