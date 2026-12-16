import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { hmacHex, requirePredictorSignature, requireVpsSignature } from '../src/lib/hmac';
import { validatePrediction } from '../src/routes/predictor';

const INGEST = 'ingest-secret-0123456789';
const PREDICTOR = 'predictor-secret-9876543210';
const env = { INGEST_HMAC_SECRET: INGEST, PREDICTOR_HMAC_SECRET: PREDICTOR } as any;

// Two routers guarded like /api/ingest and /api/predictor.
const app = new Hono();
app.use('/api/ingest/*', requireVpsSignature as any);
app.use('/api/predictor/*', requirePredictorSignature as any);
app.post('/api/ingest/broker-session', c => c.json({ secret: 'broker credentials' }));
app.post('/api/predictor/ping', c => c.json({ ok: true }));

async function call(path: string, secret: string, body = '{}') {
  const ts = String(Date.now());
  const sig = await hmacHex(secret, `${ts}.${path}.${body}`);
  return app.request(path, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'X-ATB-Timestamp': ts, 'X-ATB-Signature': sig } }, env);
}

describe('predictor channel isolation', () => {
  it('the laptop secret opens /api/predictor', async () => {
    expect((await call('/api/predictor/ping', PREDICTOR)).status).toBe(200);
  });
  it('the laptop secret cannot reach VPS ingest routes (broker credentials)', async () => {
    expect((await call('/api/ingest/broker-session', PREDICTOR)).status).toBe(401);
  });
  it('the VPS secret cannot sign predictor requests', async () => {
    expect((await call('/api/predictor/ping', INGEST)).status).toBe(401);
  });
  it('a signature for one path does not work on another', async () => {
    const ts = String(Date.now());
    const sig = await hmacHex(PREDICTOR, `${ts}./api/predictor/ping.{}`);
    const r = await app.request('/api/ingest/broker-session', { method: 'POST', body: '{}', headers: { 'X-ATB-Timestamp': ts, 'X-ATB-Signature': sig } }, env);
    expect(r.status).toBe(401);
  });
  it('without PREDICTOR_HMAC_SECRET the channel is closed', async () => {
    const ts = String(Date.now());
    const r = await app.request('/api/predictor/ping', { method: 'POST', body: '{}', headers: { 'X-ATB-Timestamp': ts, 'X-ATB-Signature': 'x' } }, { INGEST_HMAC_SECRET: INGEST } as any);
    expect(r.status).toBe(503);
  });
});

const now = new Date();
const good = () => ({
  id: `${now.toISOString().slice(0, 16)}|MANUAL`, trigger: 'MANUAL', outlook: 'NO_RELIABLE_PREDICTION', status: 'NO_RELIABLE_PREDICTION',
  created_at: now.toISOString(), valid_until: new Date(now.getTime() + 45 * 60_000).toISOString(), primary_horizon: 5, spot: 25000,
  horizons: { '1': { outlook: 'NO_RELIABLE_PREDICTION' }, '5': { probabilities: { bullish: 0.4, bearish: 0.4, sideways: 0.2 } } }, models: {}, data: {},
});

describe('prediction validation', () => {
  it('accepts a well-formed forecast', () => expect(validatePrediction(good())).toBeNull());
  it('accepts an expanded ten-day forecast', () => {
    const p = { ...good(), horizons: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [String(i + 1), { outlook: 'NO_RELIABLE_PREDICTION' }])) };
    expect(validatePrediction(p)).toBeNull();
  });
  it('rejects probabilities that do not sum to 1', () => {
    const p = good(); p.horizons['5'].probabilities = { bullish: 0.9, bearish: 0.9, sideways: 0.9 };
    expect(validatePrediction(p)).toMatch(/sum to 1/);
  });
  it('rejects expiry before creation or longer than 4 days', () => {
    expect(validatePrediction({ ...good(), valid_until: new Date(now.getTime() - 1000).toISOString() })).toMatch(/valid_until/);
    expect(validatePrediction({ ...good(), valid_until: new Date(now.getTime() + 5 * 86400_000).toISOString() })).toMatch(/valid_until/);
  });
  it('rejects back-dated forecasts (cannot pass an old forecast off as current)', () => {
    const old = new Date(now.getTime() - 3600_000);
    expect(validatePrediction({ ...good(), created_at: old.toISOString() })).toMatch(/not current/);
  });
  it('rejects implausible spot, bad outlook and mismatched trigger', () => {
    expect(validatePrediction({ ...good(), spot: 12 })).toMatch(/spot/);
    expect(validatePrediction({ ...good(), outlook: 'BUY' })).toMatch(/outlook/);
    expect(validatePrediction({ ...good(), trigger: 'INTRADAY' })).toMatch(/trigger/);
  });
});
