// Spike: read-only Cloudflare checks — token validity, scopes, and that our resource names
// (ai-trading-bot / ai-trading-db / ai-trading-vector-index / aibot) are free or already ours.
// Never creates, modifies or deletes anything, and never reports on resources outside our allowlist
// (everything else in the account is off-limits — see AI_TRADING_AGENTS.md §1).
import { loadEnv, Spike, env, fetchWithTimeout } from './lib.mjs';

loadEnv();
const s = new Spike('cloudflare');
const acct = env('CLOUDFLARE_ACCOUNT_ID');
const headers = { Authorization: `Bearer ${env('CLOUDFLARE_API_TOKEN')}` };
const api = async path => {
  const r = await fetchWithTimeout(`https://api.cloudflare.com/client/v4${path}`, { headers });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.success === false) throw new Error(`HTTP ${r.status} ${(j.errors || []).map(e => `${e.code}: ${e.message}`).join('; ')}`);
  return j;
};

await s.step('API token valid', async () => {
  let j;
  try { j = await api(`/accounts/${acct}/tokens/verify`); } catch { j = await api('/user/tokens/verify'); }
  return `status=${j.result?.status}`;
});

await s.step('Workers: list scripts', async () => {
  const names = (await api(`/accounts/${acct}/workers/scripts`)).result.map(w => w.id);
  const ours = names.includes('ai-trading-bot');
  return `ai-trading-bot ${ours ? 'ALREADY EXISTS' : 'is free'}`;
});

await s.step('D1: list databases', async () => {
  const dbs = (await api(`/accounts/${acct}/d1/database?per_page=100`)).result;
  const ours = dbs.find(d => d.name === 'ai-trading-db');
  const envId = env('CLOUDFLARE_D1_DATABASE_ID');
  const envMatch = dbs.find(d => d.uuid === envId);
  if (envId && envMatch && envMatch.name !== 'ai-trading-db') throw new Error('CLOUDFLARE_D1_DATABASE_ID points to a database that is NOT ai-trading-db — do not use it');
  return `ai-trading-db ${ours ? `exists${envMatch ? ' and matches CLOUDFLARE_D1_DATABASE_ID' : ' but CLOUDFLARE_D1_DATABASE_ID does not match it'}` : 'does not exist yet'}${envId && !envMatch ? '; CLOUDFLARE_D1_DATABASE_ID matches no database (stale)' : ''}`;
});

await s.step('Vectorize: list indexes', async () => {
  const idx = (await api(`/accounts/${acct}/vectorize/v2/indexes`)).result;
  const ours = idx.find(i => i.name === 'ai-trading-vector-index');
  return `ai-trading-vector-index ${ours ? `exists (dims=${ours.config?.dimensions}, metric=${ours.config?.metric})` : 'does not exist yet'}`;
});

await s.step('R2: list buckets', async () => {
  const buckets = (await api(`/accounts/${acct}/r2/buckets`)).result.buckets || [];
  const want = env('CLOUDFLARE_R2_BUCKET_NAME') || 'aibot';
  return `"${want}" ${buckets.some(b => b.name === want) ? 'exists' : 'NOT found'}`;
});

await s.step('workers.dev subdomain', async () => {
  const j = await api(`/accounts/${acct}/workers/subdomain`);
  return `ai-trading-bot would be served at ai-trading-bot.${j.result.subdomain}.workers.dev`;
});

process.exitCode = s.save() ? 1 : 0;
