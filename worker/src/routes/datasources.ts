// Data Sources panel: market-data API keys for global quotes (the INSTRUMENTS below).
// Provider symbols differ and free tiers may not cover every instrument, so the symbol map is user-editable
// and the Test button reports each instrument separately.
import { Hono } from 'hono';
import type { AppContext, Env } from '../env';
import { decryptString, encryptString, last4, randomId } from '../lib/crypto';
import { nowIso, write } from '../lib/db';
import { TestRun } from '../lib/tests';

export const INSTRUMENTS = ['DJI', 'SPX', 'IXIC', 'DAX', 'N225', 'SSEC', 'HSI', 'WTI', 'BRENT', 'GOLD', 'DXY', 'US10Y'] as const;
type Provider = 'alphavantage';

export interface Quote { price: number; prevClose?: number; changePct?: number }
export type Instrument = (typeof INSTRUMENTS)[number];

// Plausible price band per instrument. Same-named tickers on other venues (e.g. a US-listed "DAX" ETF or the "WTI" stock)
// return a real but wrong price; anything outside the band is rejected, never stored.
export const PLAUSIBLE: Record<Instrument, [number, number]> = {
  DJI: [10000, 200000], SPX: [1000, 30000], IXIC: [3000, 80000], DAX: [5000, 80000], N225: [10000, 200000],
  SSEC: [1000, 10000], HSI: [5000, 80000], WTI: [10, 300], BRENT: [10, 300], GOLD: [500, 25000], DXY: [60, 160], US10Y: [0, 20],
};
export const isInstrument = (v: unknown): v is Instrument => INSTRUMENTS.includes(v as Instrument);
export const plausible = (inst: string, price: number) => isInstrument(inst) && price >= PLAUSIBLE[inst][0] && price <= PLAUSIBLE[inst][1];

// Provider symbols per instrument ("Use recommended symbols" in the panel). Alpha Vantage has no recommended set here;
// Test removes whatever the key's plan can't serve and the VPS scraper fills every instrument left unmapped.
export const RECOMMENDED: Record<Provider, Partial<Record<Instrument, string>>> = {
  alphavantage: {},
};

// Instruments a provider never carries. A mapped symbol for these is ignored (no API call), so a stale or invented
// mapping such as DXY = "DXY" can't spend credits or log a 404 on every 15-minute run. The VPS scraper supplies them.
export const UNSUPPORTED: Record<Provider, readonly Instrument[]> = {
  alphavantage: ['DXY', 'US10Y'],
};

// A permanent "this key/plan can't serve this symbol" answer (as opposed to a timeout or rate limit).
export class Unavailable extends Error {}

export async function fetchQuote(provider: Provider, apiKey: string, symbol: string, inst: string): Promise<Quote> {
  const q = await fetchRaw(provider, apiKey, symbol);
  if (!plausible(inst, q.price)) throw new Unavailable(`price ${q.price} is outside the expected ${inst} range, so "${symbol}" is a different instrument on this provider`);
  return q;
}

async function fetchRaw(provider: Provider, apiKey: string, symbol: string): Promise<Quote> {
  const r = await fetch(`https://www.alphavantage.co/query?function=GLOBAL_QUOTE&symbol=${encodeURIComponent(symbol)}&apikey=${encodeURIComponent(apiKey)}`, { signal: AbortSignal.timeout(15000) });
  const j = await r.json<any>();
  if (j.Note || j.Information) throw new Error(String(j.Note ?? j.Information).slice(0, 160));
  if (j['Error Message']) throw new Unavailable(String(j['Error Message']).slice(0, 160));
  const q = j['Global Quote'];
  const price = Number(q?.['05. price']);
  if (!Number.isFinite(price)) throw new Unavailable('symbol not covered (empty Global Quote)');
  return { price, prevClose: Number(q['08. previous close']) || undefined, changePct: parseFloat(q['10. change percent']) };
}

type Row = { id: string; name: string; provider: Provider; api_key_enc: string; api_key_last4: string; symbol_map_json: string; priority: number; enabled: number };

const ds = new Hono<AppContext>();

ds.get('/', async c => {
  const rows = await c.env.DB.prepare('SELECT id, name, provider, api_key_last4, symbol_map_json, priority, enabled, last_test_at, last_test_status, last_test_detail, created_at FROM data_sources ORDER BY priority, created_at').all<Record<string, any>>();
  return c.json({ sources: rows.results.map(r => ({ ...r, symbol_map: JSON.parse(r.symbol_map_json), symbol_map_json: undefined })), instruments: INSTRUMENTS, recommended: RECOMMENDED });
});

function parseMap(map: unknown): Record<string, string> | string {
  if (!map || typeof map !== 'object') return 'symbol_map is required';
  const out: Record<string, string> = {};
  for (const k of INSTRUMENTS) {
    const v = (map as Record<string, unknown>)[k];
    if (typeof v === 'string' && v.trim()) out[k] = v.trim();
  }
  return Object.keys(out).length ? out : 'enter at least one provider symbol';
}

ds.post('/', async c => {
  const b = await c.req.json<{ name: string; provider: Provider; api_key: string; symbol_map: Record<string, string>; priority?: number }>();
  if (b.provider !== 'alphavantage') return c.json({ error: 'provider must be alphavantage' }, 400);
  if (!b.api_key?.trim()) return c.json({ error: 'api_key is required' }, 400);
  const map = parseMap(b.symbol_map);
  if (typeof map === 'string') return c.json({ error: map }, 400);
  const id = randomId('ds');
  await write(c.env, { table: 'data_sources', op: 'INSERT', source: 'api.datasources.create' }, c.env.DB.prepare(
    'INSERT INTO data_sources (id, name, provider, api_key_enc, api_key_last4, symbol_map_json, priority) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).bind(id, (b.name || b.provider).trim(), b.provider, await encryptString(c.env, b.api_key.trim()), last4(b.api_key.trim()), JSON.stringify(map), b.priority ?? 100));
  return c.json({ id }, 201);
});

ds.put('/:id', async c => {
  const b = await c.req.json<Record<string, any>>();
  const sets: string[] = [];
  const vals: unknown[] = [];
  if (b.name?.trim()) { sets.push('name = ?'); vals.push(b.name.trim()); }
  if (b.api_key?.trim()) { sets.push('api_key_enc = ?', 'api_key_last4 = ?', 'last_test_status = NULL'); vals.push(await encryptString(c.env, b.api_key.trim()), last4(b.api_key.trim())); }
  if (b.symbol_map !== undefined) { const m = parseMap(b.symbol_map); if (typeof m === 'string') return c.json({ error: m }, 400); sets.push('symbol_map_json = ?'); vals.push(JSON.stringify(m)); }
  if (b.priority !== undefined) { sets.push('priority = ?'); vals.push(Number(b.priority)); }
  if (b.enabled !== undefined) { sets.push('enabled = ?'); vals.push(b.enabled ? 1 : 0); }
  if (!sets.length) return c.json({ error: 'nothing to update' }, 400);
  sets.push('updated_at = ?'); vals.push(nowIso());
  const [r] = await write(c.env, { table: 'data_sources', op: 'UPDATE', source: 'api.datasources.update' }, c.env.DB.prepare(`UPDATE data_sources SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, c.req.param('id')));
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
});

ds.delete('/:id', async c => {
  const [r] = await write(c.env, { table: 'data_sources', op: 'DELETE', source: 'api.datasources.delete' }, c.env.DB.prepare('DELETE FROM data_sources WHERE id = ?').bind(c.req.param('id')));
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
});

// Tests every mapped instrument; the connection passes if at least one returns a price (per-instrument results shown).
// Symbols the provider/plan permanently can't serve (or that resolve to a different instrument) are removed from the
// map, so the 15-minute cron doesn't spend API credits on them; the VPS scraper covers those instruments.
export async function testDataSource(env: Env, id: string) {
  const row = await env.DB.prepare('SELECT * FROM data_sources WHERE id = ?').bind(id).first<Row>();
  if (!row) return null;
  const run = new TestRun(env);
  const key = await run.step('Decrypt stored key', () => decryptString(env, row.api_key_enc), () => `key ••••${row.api_key_last4}`);
  if (key) {
    const map = JSON.parse(row.symbol_map_json) as Record<string, string>;
    const unavailable = new Set<string>();
    let anyOk = false;
    for (const inst of INSTRUMENTS) {
      if (UNSUPPORTED[row.provider].includes(inst)) { run.skip(inst, `${row.provider} does not carry ${inst} (the VPS scraper provides it)`); continue; }
      if (!map[inst]) { run.skip(inst, 'no symbol mapped (the VPS scraper provides it)'); continue; }
      const q = await run.step(`${inst} (${map[inst]})`, async () => {
        try { return await fetchQuote(row.provider, key, map[inst], inst); } catch (e) { if (e instanceof Unavailable) unavailable.add(inst); throw e; }
      }, v => `${v.price}${v.changePct !== undefined && Number.isFinite(v.changePct) ? ` (${v.changePct.toFixed(2)}%)` : ''}`);
      if (q) anyOk = true;
    }
    // Individual instrument failures are reported but don't fail the whole connection.
    if (anyOk) {
      run.steps = run.steps.map(s => {
        if (s.status !== 'FAIL' || s.step === 'Decrypt stored key') return s;
        const removed = unavailable.has(s.step.split(' ')[0]);
        return { ...s, status: 'SKIP', detail: `not available: ${s.detail}${removed ? ' (removed from map; the VPS scraper provides it)' : ''}` };
      });
      if (unavailable.size) {
        const kept = Object.fromEntries(Object.entries(map).filter(([k]) => !unavailable.has(k)));
        await write(env, { table: 'data_sources', op: 'UPDATE', source: 'api.datasources.prune' }, env.DB.prepare(
          'UPDATE data_sources SET symbol_map_json = ?, updated_at = ? WHERE id = ?',
        ).bind(JSON.stringify(kept), nowIso(), id));
      }
    }
  }
  return (await run.finish('data_source', id, 'data_sources'));
}

ds.post('/:id/test', async c => {
  const result = await testDataSource(c.env, c.req.param('id'));
  return result ? c.json(result) : c.json({ error: 'not found' }, 404);
});

export async function enabledSources(env: Env) {
  return (await env.DB.prepare('SELECT * FROM data_sources WHERE enabled = 1 ORDER BY priority').all<Row>()).results;
}

export default ds;
