// Spike (run on the VPS): Angel One SmartAPI login with TOTP, profile/funds, instrument tokens from the
// official scrip master, LTP, historical candle depth/limits, and a SmartStream WebSocket connection.
// Read-only: places no orders. Logs out at the end.
import { createHmac } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import WebSocket from 'ws';
import { loadEnv, Spike, env, fetchWithTimeout } from './lib.mjs';

loadEnv();
const s = new Spike('angel');
const BASE = 'https://apiconnect.angelone.in';
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clientCode = env('ANGEL_CLIENT_ID', 'ANGELONE_CLIENT_CODE');
const apiKey = env('ANGEL_API_KEY', 'ANGELONE_API_KEY');

// RFC 6238 TOTP (SHA1, 30 s, 6 digits) from a base32 secret.
function totp(secretB32) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secretB32.replace(/=+$/, '').replace(/\s/g, '').toUpperCase()) bits += alphabet.indexOf(c).toString(2).padStart(5, '0');
  const key = Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = createHmac('sha1', key).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}

const nic = Object.values(networkInterfaces()).flat().find(i => i && !i.internal && i.family === 'IPv4');
const publicIp = await fetchWithTimeout('https://api.ipify.org').then(r => r.text()).catch(() => '0.0.0.0');
s.note(`calling from public IP ${publicIp}`);
let jwt;
const call = async (method, path, body) => {
  const r = await fetchWithTimeout(BASE + path, {
    method,
    headers: {
      'Content-Type': 'application/json', Accept: 'application/json', 'X-UserType': 'USER', 'X-SourceID': 'WEB',
      'X-ClientLocalIP': nic?.address ?? '127.0.0.1', 'X-ClientPublicIP': publicIp, 'X-MACAddress': nic?.mac ?? '00:00:00:00:00:00',
      'X-PrivateKey': apiKey, ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  }, 30000);
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); } catch { throw new Error(`HTTP ${r.status} non-JSON: ${text.slice(0, 150)}`); }
  if (!r.ok || j.status === false) throw new Error(`HTTP ${r.status} ${j.errorcode || ''} ${j.message || ''}`.trim());
  return j.data;
};

let feedToken;
const loggedIn = await s.step('login (client code + PIN + TOTP)', async () => {
  const d = await call('POST', '/rest/auth/angelbroking/user/v1/loginByPassword', {
    clientcode: clientCode, password: env('ANGEL_PIN', 'ANGELONE_PASSWORD'), totp: totp(env('ANGEL_TOTP_SECRET', 'ANGELONE_TOTP_SECRET')),
  });
  jwt = d.jwtToken;
  feedToken = d.feedToken;
  return 'JWT + feed token received';
});

if (loggedIn) {
  await s.step('getProfile', async () => {
    const p = await call('GET', '/rest/secure/angelbroking/user/v1/getProfile');
    return `exchanges: ${(p.exchanges || []).join(',')}; products: ${(p.products || []).join(',')}`;
  });
  await s.step('getRMS (funds)', async () => {
    const f = await call('GET', '/rest/secure/angelbroking/user/v1/getRMS');
    return `fields: ${Object.keys(f || {}).slice(0, 6).join(', ')}… (values not shown)`;
  });

  // Instrument tokens come from the official scrip master, never hard-coded.
  const tokens = {};
  await s.step('scrip master: resolve NIFTY / BANKNIFTY / INDIA VIX / NIFTY near-month FUT', async () => {
    const master = await (await fetchWithTimeout('https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json', {}, 90000)).json();
    const idx = name => master.find(m => m.exch_seg === 'NSE' && m.instrumenttype === 'AMXIDX' && m.name.toUpperCase() === name);
    tokens.NIFTY = idx('NIFTY');
    tokens.BANKNIFTY = idx('BANKNIFTY');
    tokens.VIX = idx('INDIA VIX');
    const parseExp = e => new Date(e);
    const today = new Date(new Date().toDateString());
    tokens.FUT = master.filter(m => m.exch_seg === 'NFO' && m.instrumenttype === 'FUTIDX' && m.name === 'NIFTY' && parseExp(m.expiry) >= today)
      .sort((a, b) => parseExp(a.expiry) - parseExp(b.expiry))[0];
    const lot = master.find(m => m.exch_seg === 'NFO' && m.instrumenttype === 'OPTIDX' && m.name === 'NIFTY')?.lotsize;
    const missing = Object.entries(tokens).filter(([, v]) => !v).map(([k]) => k);
    if (missing.length) throw new Error(`not found in master: ${missing.join(', ')}`);
    return `${master.length} instruments; NIFTY=${tokens.NIFTY.token}, BANKNIFTY=${tokens.BANKNIFTY.token}, VIX=${tokens.VIX.token}, FUT=${tokens.FUT.symbol}(${tokens.FUT.token}); NIFTY option lot size=${lot}`;
  });

  if (tokens.NIFTY) {
    await s.step('LTP quote: NIFTY, BANKNIFTY, VIX', async () => {
      const q = await call('POST', '/rest/secure/angelbroking/market/v1/quote/', { mode: 'LTP', exchangeTokens: { NSE: [tokens.NIFTY.token, tokens.BANKNIFTY.token, tokens.VIX.token] } });
      return q.fetched.map(f => `${f.tradingSymbol}=${f.ltp}`).join(', ');
    });

    const hist = async (label, exchange, token, interval, from, to) => s.step(label, async () => {
      await sleep(400); // stay under the historical API rate limit
      const d = await call('POST', '/rest/secure/angelbroking/historical/v1/getCandleData', { exchange, symboltoken: token, interval, fromdate: from, todate: to });
      if (!d?.length) throw new Error('0 candles returned');
      return `${d.length} candles, ${d[0][0]} → ${d[d.length - 1][0]}`;
    });
    const fmt = d => `${d.toISOString().slice(0, 10)} 09:15`;
    const now = new Date();
    const ago = days => new Date(now.getTime() - days * 864e5);

    await hist('daily NIFTY, 5 years in one request', 'NSE', tokens.NIFTY.token, 'ONE_DAY', fmt(ago(5 * 365)), fmt(now));
    await hist('daily INDIA VIX, 5 years', 'NSE', tokens.VIX.token, 'ONE_DAY', fmt(ago(5 * 365)), fmt(now));
    await hist('1-min NIFTY, last 30 days', 'NSE', tokens.NIFTY.token, 'ONE_MINUTE', fmt(ago(30)), fmt(now));
    await hist('1-min NIFTY, ~5 years ago (history depth)', 'NSE', tokens.NIFTY.token, 'ONE_MINUTE', fmt(ago(5 * 365)), fmt(ago(5 * 365 - 5)));
    await hist('1-min NIFTY, ~2 years ago (history depth)', 'NSE', tokens.NIFTY.token, 'ONE_MINUTE', fmt(ago(2 * 365)), fmt(ago(2 * 365 - 5)));
    await hist('1-min NIFTY, 60-day window (per-request limit probe)', 'NSE', tokens.NIFTY.token, 'ONE_MINUTE', fmt(ago(60)), fmt(now));
    await hist('daily NIFTY near-month FUT (volume proxy)', 'NFO', tokens.FUT.token, 'ONE_DAY', fmt(ago(30)), fmt(now));
    await hist('1-min NIFTY near-month FUT', 'NFO', tokens.FUT.token, 'ONE_MINUTE', fmt(ago(10)), fmt(now));

    await s.step('SmartStream WebSocket: connect + subscribe NIFTY (10 s)', () => new Promise((resolve, reject) => {
      const ws = new WebSocket('wss://smartapisocket.angelone.in/smart-stream', {
        headers: { Authorization: jwt, 'x-api-key': apiKey, 'x-client-code': clientCode, 'x-feed-token': feedToken },
      });
      let frames = 0;
      const done = setTimeout(() => { ws.close(); resolve(`connected; ${frames} binary tick frames in 10 s (0 is expected when the market is closed)`); }, 10000);
      ws.on('open', () => ws.send(JSON.stringify({ correlationID: 'spike01', action: 1, params: { mode: 1, tokenList: [{ exchangeType: 1, tokens: [tokens.NIFTY.token] }] } })));
      ws.on('message', (data, isBinary) => { if (isBinary) frames++; });
      ws.on('unexpected-response', (_req, res) => { clearTimeout(done); reject(new Error(`handshake HTTP ${res.statusCode} ${res.headers['x-error-message'] ?? ''}`)); });
      ws.on('error', e => { clearTimeout(done); reject(e); });
    }));
  }

  await s.step('logout', async () => { await call('POST', '/rest/secure/angelbroking/user/v1/logout', { clientcode: clientCode }); return 'session closed'; });
}

process.exitCode = s.save() ? 1 : 0;
