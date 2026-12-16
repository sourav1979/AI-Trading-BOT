// NSE F&O Bhavcopy (official archive) → EOD option chains (ATM ±10, nearest 3 expiries) and near-month futures
// daily candles, for NIFTY and BANKNIFTY. Handles the legacy format (to Jun 2024) and UDiFF (from Jul 2024).
import { unzipSync, strFromU8 } from 'fflate';

const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const pad = n => String(n).padStart(2, '0');
const UDIFF_FROM = '2024-07-08';
// NSE's CDN stalls requests that don't look like a browser (tested from the VPS: custom/curl agents time out,
// a standard browser User-Agent + Accept-Language returns 200 in ~0.1 s). These are NSE's official public archive
// files, downloaded politely (one file every 2 s by the backfill daemon).
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36',
  Accept: '*/*',
  'Accept-Language': 'en-US,en;q=0.9',
  Referer: 'https://www.nseindia.com/',
};
const UNDERLYINGS = { NIFTY: 50, BANKNIFTY: 100 };
const STRIKES_EACH_SIDE = 10;
const EXPIRIES = 3;

export function bhavcopyUrls(isoDate) {
  const d = new Date(`${isoDate}T00:00:00Z`);
  const y = d.getUTCFullYear(), m = d.getUTCMonth(), day = d.getUTCDate();
  const legacy = `https://nsearchives.nseindia.com/content/historical/DERIVATIVES/${y}/${MON[m]}/fo${pad(day)}${MON[m]}${y}bhav.csv.zip`;
  const udiff = `https://nsearchives.nseindia.com/content/fo/BhavCopy_NSE_FO_0_0_0_${y}${pad(m + 1)}${pad(day)}_F_0000.csv.zip`;
  return isoDate >= UDIFF_FROM ? [['udiff', udiff], ['legacy', legacy]] : [['legacy', legacy], ['udiff', udiff]];
}

// Returns { format, csv } or null when no file exists for that date (holiday / not yet published).
export async function downloadBhavcopy(isoDate) {
  for (const [format, url] of bhavcopyUrls(isoDate)) {
    const r = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(60_000) });
    if (r.status === 404 || r.status === 403) continue;
    if (!r.ok) throw new Error(`HTTP ${r.status} for ${format} ${isoDate}`);
    const files = unzipSync(new Uint8Array(await r.arrayBuffer()));
    return { format, csv: strFromU8(Object.values(files)[0]) };
  }
  return null;
}

const toIso = s => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(s); // legacy "04-Jul-2024"
  return m ? `${m[3]}-${pad(MON.indexOf(m[2].toUpperCase()) + 1)}-${m[1]}` : null;
};

function parseRows(csv, format) {
  const [head, ...lines] = csv.trim().split(/\r?\n/);
  const cols = head.split(',').map(c => c.trim());
  const ix = Object.fromEntries(cols.map((c, i) => [c, i]));
  const get = (parts, name) => parts[ix[name]]?.trim();
  return lines.map(l => {
    const p = l.split(',');
    if (format === 'udiff') {
      return {
        kind: { IDO: 'OPTIDX', IDF: 'FUTIDX' }[get(p, 'FinInstrmTp')] ?? get(p, 'FinInstrmTp'), symbol: get(p, 'TckrSymb'), expiry: toIso(get(p, 'XpryDt')),
        strike: Number(get(p, 'StrkPric')), type: get(p, 'OptnTp'), open: Number(get(p, 'OpnPric')), high: Number(get(p, 'HghPric')), low: Number(get(p, 'LwPric')),
        close: Number(get(p, 'ClsPric')), settle: Number(get(p, 'SttlmPric')), volume: Number(get(p, 'TtlTradgVol')), oi: Number(get(p, 'OpnIntrst')),
        chgOi: Number(get(p, 'ChngInOpnIntrst')), underlying: Number(get(p, 'UndrlygPric')),
      };
    }
    return {
      kind: get(p, 'INSTRUMENT'), symbol: get(p, 'SYMBOL'), expiry: toIso(get(p, 'EXPIRY_DT')), strike: Number(get(p, 'STRIKE_PR')), type: get(p, 'OPTION_TYP'),
      open: Number(get(p, 'OPEN')), high: Number(get(p, 'HIGH')), low: Number(get(p, 'LOW')), close: Number(get(p, 'CLOSE')), settle: Number(get(p, 'SETTLE_PR')),
      volume: Number(get(p, 'CONTRACTS')), oi: Number(get(p, 'OPEN_INT')), chgOi: Number(get(p, 'CHG_IN_OI')), underlying: NaN,
    };
  });
}

// → { chainRows, futRows } in the Worker's dataset shapes.
export function extract(csv, format, tradeDate) {
  const rows = parseRows(csv, format);
  const chainRows = [];
  const futRows = [];
  for (const [und, step] of Object.entries(UNDERLYINGS)) {
    const futs = rows.filter(r => r.kind === 'FUTIDX' && r.symbol === und && r.expiry).sort((a, b) => a.expiry.localeCompare(b.expiry));
    const near = futs[0];
    if (near && Number.isFinite(near.close)) {
      futRows.push({ symbol: `${und}_FUT1`, date: tradeDate, open: near.open, high: near.high, low: near.low, close: near.close, volume: near.volume, oi: near.oi, source: 'bhavcopy' });
    }
    const opts = rows.filter(r => r.kind === 'OPTIDX' && r.symbol === und && r.expiry && (r.type === 'CE' || r.type === 'PE'));
    const ref = opts.find(r => r.underlying > 0)?.underlying || near?.close;
    if (!ref) continue;
    const atm = Math.round(ref / step) * step;
    const expiries = [...new Set(opts.map(r => r.expiry))].sort().slice(0, EXPIRIES);
    for (const r of opts) {
      if (!expiries.includes(r.expiry) || Math.abs(r.strike - atm) > STRIKES_EACH_SIDE * step) continue;
      chainRows.push({
        underlying: und, trade_date: tradeDate, expiry: r.expiry, strike: r.strike, option_type: r.type, open: r.open, high: r.high, low: r.low,
        close: r.close, settle: r.settle, volume: r.volume, oi: r.oi, chg_oi: r.chgOi, underlying_price: Number.isFinite(r.underlying) && r.underlying > 0 ? r.underlying : ref, source_format: format,
      });
    }
  }
  return { chainRows, futRows };
}
