// Spike: download and parse official NSE F&O Bhavcopy archives in both formats
// (legacy fo<DD><MON><YYYY>bhav.csv.zip, and UDiFF BhavCopy_NSE_FO_..._F_0000.csv.zip since July 2024),
// then filter NIFTY index options to ATM ±10 strikes.
import { unzipSync, strFromU8 } from 'fflate';
import { loadEnv, Spike, fetchWithTimeout, BROWSER_UA } from './lib.mjs';

loadEnv();
const s = new Spike(process.argv[2] === '--tag' ? `bhavcopy-${process.argv[3]}` : 'bhavcopy');
const MON = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];
const pad = n => String(n).padStart(2, '0');
const headers = { 'User-Agent': BROWSER_UA, Accept: '*/*', Referer: 'https://www.nseindia.com/' };

const urls = {
  legacy: d => `https://nsearchives.nseindia.com/content/historical/DERIVATIVES/${d.getFullYear()}/${MON[d.getMonth()]}/fo${pad(d.getDate())}${MON[d.getMonth()]}${d.getFullYear()}bhav.csv.zip`,
  udiff: d => `https://nsearchives.nseindia.com/content/fo/BhavCopy_NSE_FO_0_0_0_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_F_0000.csv.zip`,
};

// Walks back from `start` over weekdays until an archive downloads (skips holidays without a calendar).
async function download(format, start, maxDays = 10) {
  const d = new Date(start);
  const tried = [];
  for (let i = 0; i < maxDays; i++, d.setDate(d.getDate() - 1)) {
    if (d.getDay() === 0 || d.getDay() === 6) continue;
    const url = urls[format](d);
    const r = await fetchWithTimeout(url, { headers }, 30000);
    tried.push(`${d.toISOString().slice(0, 10)}:${r.status}`);
    if (!r.ok) continue;
    const files = unzipSync(new Uint8Array(await r.arrayBuffer()));
    const csv = strFromU8(Object.values(files)[0]);
    return { date: d.toISOString().slice(0, 10), csv };
  }
  throw new Error(`no archive found; tried ${tried.join(', ')}`);
}

function parse(csv) {
  const [head, ...lines] = csv.trim().split(/\r?\n/);
  const cols = head.split(',').map(c => c.trim());
  return lines.map(l => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v.trim()])));
}

// Normalises both formats to { kind, symbol, expiry, strike, optType, close, oi, chgOi, volume, underlying }.
function normalise(row, format) {
  if (format === 'udiff') {
    return {
      kind: { IDO: 'OPTIDX', IDF: 'FUTIDX' }[row.FinInstrmTp] ?? row.FinInstrmTp, symbol: row.TckrSymb, expiry: row.XpryDt,
      strike: +row.StrkPric, optType: row.OptnTp, close: +row.ClsPric, oi: +row.OpnIntrst, chgOi: +row.ChngInOpnIntrst,
      volume: +row.TtlTradgVol, underlying: +row.UndrlygPric,
    };
  }
  return {
    kind: row.INSTRUMENT, symbol: row.SYMBOL, expiry: row.EXPIRY_DT, strike: +row.STRIKE_PR, optType: row.OPTION_TYP,
    close: +row.CLOSE, oi: +row.OPEN_INT, chgOi: +row.CHG_IN_OI, volume: +row.CONTRACTS, underlying: NaN,
  };
}

function atmWindow(rows, symbol, step) {
  const opts = rows.filter(r => r.kind === 'OPTIDX' && r.symbol === symbol);
  const futs = rows.filter(r => r.kind === 'FUTIDX' && r.symbol === symbol).sort((a, b) => new Date(a.expiry) - new Date(b.expiry));
  const spot = opts.find(r => r.underlying > 0)?.underlying || futs[0]?.close; // legacy has no underlying column: near-month future as proxy
  if (!spot) throw new Error(`no ${symbol} reference price`);
  const expiries = [...new Set(opts.map(r => r.expiry))].sort((a, b) => new Date(a) - new Date(b));
  const atm = Math.round(spot / step) * step;
  const near = opts.filter(r => r.expiry === expiries[0] && Math.abs(r.strike - atm) <= 10 * step);
  return { spot, atm, expiries: expiries.length, nearExpiry: expiries[0], windowRows: near.length, totalOpts: opts.length };
}

const tests = [
  ['legacy', new Date('2024-06-28')], // last month of the old format
  ['udiff', new Date()],              // most recent trading day
];

for (const [format, start] of tests) {
  let got;
  await s.step(`${format}: download`, async () => {
    got = await download(format, start);
    return `${got.date}, ${(got.csv.length / 1024).toFixed(0)} KB`;
  });
  if (!got) continue;
  await s.step(`${format}: parse + NIFTY ATM±10`, async () => {
    const rows = parse(got.csv).map(r => normalise(r, format));
    const w = atmWindow(rows, 'NIFTY', 50);
    if (w.windowRows < 30) throw new Error(`only ${w.windowRows} rows in ATM±10 window`);
    return `${rows.length} rows; NIFTY ref ${w.spot}, ATM ${w.atm}, ${w.expiries} expiries, near ${w.nearExpiry}: ${w.windowRows} CE/PE rows in ATM±10`;
  });
  await s.step(`${format}: BANKNIFTY ATM±10`, async () => {
    const w = atmWindow(parse(got.csv).map(r => normalise(r, format)), 'BANKNIFTY', 100);
    return `ATM ${w.atm}, near ${w.nearExpiry}: ${w.windowRows} rows`;
  });
}

process.exitCode = s.save() ? 1 : 0;
