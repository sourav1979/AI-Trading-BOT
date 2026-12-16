// Angel One SmartAPI adapter (read-only for Phase 1): TOTP login, profile, funds, LTP, SmartStream check.
import { createHmac } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import WebSocket from 'ws';

const BASE = 'https://apiconnect.angelone.in';
const SCRIP_MASTER = 'https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json';

// RFC 6238 TOTP (SHA1, 30 s, 6 digits) from a base32 secret.
export function totp(secretB32) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const c of secretB32.replace(/=+$/, '').replace(/\s/g, '').toUpperCase()) {
    const v = alphabet.indexOf(c);
    if (v < 0) throw new Error('TOTP secret is not valid base32');
    bits += v.toString(2).padStart(5, '0');
  }
  const key = Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)));
  const h = createHmac('sha1', key).update(counter).digest();
  const o = h[h.length - 1] & 0xf;
  return String((h.readUInt32BE(o) & 0x7fffffff) % 1e6).padStart(6, '0');
}

let publicIp;
let indexTokens; // { NIFTY, BANKNIFTY, VIX, loadedOn }

async function getPublicIp() {
  publicIp ??= await fetch('https://api.ipify.org', { signal: AbortSignal.timeout(5000) }).then(r => r.text()).catch(() => '0.0.0.0');
  return publicIp;
}

// Index tokens come from Angel's official scrip master (refreshed daily), never hard-coded.
async function getIndexTokens() {
  const today = new Date().toISOString().slice(0, 10);
  if (indexTokens?.loadedOn === today) return indexTokens;
  const master = await (await fetch(SCRIP_MASTER, { signal: AbortSignal.timeout(90000) })).json();
  const idx = name => master.find(m => m.exch_seg === 'NSE' && m.instrumenttype === 'AMXIDX' && m.name.toUpperCase() === name)?.token;
  indexTokens = { NIFTY: idx('NIFTY'), BANKNIFTY: idx('BANKNIFTY'), VIX: idx('INDIA VIX'), loadedOn: today };
  if (!indexTokens.NIFTY) throw new Error('NIFTY not found in scrip master');
  return indexTokens;
}

export class AngelSession {
  constructor(creds) { this.creds = creds; this.jwt = null; this.feedToken = null; }

  async call(method, path, body) {
    const nic = Object.values(networkInterfaces()).flat().find(i => i && !i.internal && i.family === 'IPv4');
    const r = await fetch(BASE + path, {
      method,
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json', 'X-UserType': 'USER', 'X-SourceID': 'WEB',
        'X-ClientLocalIP': nic?.address ?? '127.0.0.1', 'X-ClientPublicIP': await getPublicIp(), 'X-MACAddress': nic?.mac ?? '00:00:00:00:00:00',
        'X-PrivateKey': this.creds.api_key, ...(this.jwt ? { Authorization: `Bearer ${this.jwt}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
    const text = await r.text();
    let j;
    try { j = JSON.parse(text); } catch { throw new Error(`HTTP ${r.status}: ${text.slice(0, 150)}`); }
    if (!r.ok || j.status === false) throw new Error(`HTTP ${r.status} ${j.errorcode ?? ''} ${j.message ?? ''}`.trim());
    return j.data;
  }

  async login() {
    const d = await this.call('POST', '/rest/auth/angelbroking/user/v1/loginByPassword', { clientcode: this.creds.client_code, password: this.creds.pin, totp: totp(this.creds.totp_secret) });
    this.jwt = d.jwtToken;
    this.feedToken = d.feedToken;
  }

  profile() { return this.call('GET', '/rest/secure/angelbroking/user/v1/getProfile'); }
  funds() { return this.call('GET', '/rest/secure/angelbroking/user/v1/getRMS'); }

  async ltp() {
    const t = await getIndexTokens();
    const q = await this.call('POST', '/rest/secure/angelbroking/market/v1/quote/', { mode: 'LTP', exchangeTokens: { NSE: [t.NIFTY, t.BANKNIFTY, t.VIX].filter(Boolean) } });
    return q.fetched;
  }

  // Connects to SmartStream and subscribes to NIFTY for a few seconds (no ticks expected when the market is closed).
  async streamCheck(seconds = 5) {
    const t = await getIndexTokens();
    return new Promise((resolve, reject) => {
      const ws = new WebSocket('wss://smartapisocket.angelone.in/smart-stream', {
        headers: { Authorization: this.jwt, 'x-api-key': this.creds.api_key, 'x-client-code': this.creds.client_code, 'x-feed-token': this.feedToken },
      });
      let frames = 0;
      const timer = setTimeout(() => { ws.close(); resolve(frames); }, seconds * 1000);
      ws.on('open', () => ws.send(JSON.stringify({ correlationID: 'atbtest01', action: 1, params: { mode: 1, tokenList: [{ exchangeType: 1, tokens: [t.NIFTY] }] } })));
      ws.on('message', (_d, isBinary) => { if (isBinary) frames++; });
      ws.on('unexpected-response', (_req, res) => { clearTimeout(timer); reject(new Error(`handshake HTTP ${res.statusCode}`)); });
      ws.on('error', e => { clearTimeout(timer); reject(e); });
    });
  }

  async logout() {
    if (this.jwt) await this.call('POST', '/rest/secure/angelbroking/user/v1/logout', { clientcode: this.creds.client_code }).catch(() => {});
    this.jwt = null;
  }
}

export async function testAngel(creds, steps) {
  const s = new AngelSession(creds);
  if (!(await steps.run('Login (client code + PIN + TOTP)', () => s.login(), () => `session opened from VPS IP`))) return;
  try {
    await steps.run('Profile', () => s.profile(), p => `segments: ${(p.exchanges ?? []).join(', ')}`);
    await steps.run('Funds (RMS)', () => s.funds(), () => 'available (values not shown)');
    await steps.run('LTP: NIFTY / BANKNIFTY / VIX', () => s.ltp(), q => q.map(x => `${x.tradingSymbol} ${x.ltp}`).join(', '));
    await steps.run('SmartStream WebSocket (5 s)', () => s.streamCheck(5), n => `connected; ${n} tick frames`);
  } finally {
    await s.logout();
  }
}
