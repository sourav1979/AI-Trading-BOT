// Spike: Workers AI bge-base-en-v1.5 must return 768-dimension vectors (matches ai-trading-vector-index).
import { loadEnv, Spike, env, fetchWithTimeout } from './lib.mjs';

loadEnv();
const s = new Spike('embeddings');
const MODEL = '@cf/baai/bge-base-en-v1.5';

await s.step(`Workers AI ${MODEL} returns 768 dims`, async () => {
  const r = await fetchWithTimeout(`https://api.cloudflare.com/client/v4/accounts/${env('CLOUDFLARE_ACCOUNT_ID')}/ai/run/${MODEL}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env('CLOUDFLARE_API_TOKEN')}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: ['NIFTY gapped up 0.4% on strong US cues; PCR 1.2 with fresh put writing at 25000.', 'RBI keeps repo rate unchanged.'] }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.success) throw new Error(`HTTP ${r.status} ${(j.errors || []).map(e => `${e.code}: ${e.message}`).join('; ')}`);
  const dims = j.result.data.map(v => v.length);
  if (dims.some(d => d !== 768)) throw new Error(`unexpected dims ${dims.join(',')}`);
  return `${dims.length} vectors × 768 dims`;
});

process.exitCode = s.save() ? 1 : 0;
