// Idempotent provisioning of the project's own Cloudflare resources:
// D1 "ai-trading-db" and Vectorize "ai-trading-vector-index" (768 dims, cosine) plus its metadata indexes.
// Creates only what is missing and only names on the allowlist; writes the D1 id into worker/wrangler.jsonc.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const envFile = readFileSync(new URL('../.env', import.meta.url), 'utf8');
const env = Object.fromEntries(envFile.split(/\r?\n/).map(l => l.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)).filter(Boolean).map(m => [m[1], m[2].replace(/^["']|["']$/g, '').trim()]));
const ACCOUNT = env.CLOUDFLARE_ACCOUNT_ID;
const headers = { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`, 'Content-Type': 'application/json' };

const D1_NAME = 'ai-trading-db';
const VEC_NAME = 'ai-trading-vector-index';
const METADATA_INDEXES = [['doc_type', 'string'], ['date', 'string'], ['symbol', 'string']];

async function api(method, path, body) {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}${path}`, { method, headers, body: body && JSON.stringify(body) });
  const j = await r.json();
  if (!j.success) throw new Error(`${method} ${path}: ${JSON.stringify(j.errors)}`);
  return j.result;
}

// D1
let db = (await api('GET', `/d1/database?name=${D1_NAME}`)).find(d => d.name === D1_NAME);
if (db) console.log(`D1 ${D1_NAME} already exists (${db.uuid})`);
else {
  db = await api('POST', '/d1/database', { name: D1_NAME });
  console.log(`D1 ${D1_NAME} created (${db.uuid})`);
}

// Vectorize
const indexes = await api('GET', '/vectorize/v2/indexes');
if (indexes.some(i => i.name === VEC_NAME)) console.log(`Vectorize ${VEC_NAME} already exists`);
else {
  await api('POST', '/vectorize/v2/indexes', { name: VEC_NAME, config: { dimensions: 768, metric: 'cosine' }, description: 'ai-trading-bot RAG memory (Workers AI bge-base-en-v1.5)' });
  console.log(`Vectorize ${VEC_NAME} created (768 dims, cosine)`);
}
const existingMeta = (await api('GET', `/vectorize/v2/indexes/${VEC_NAME}/metadata_index/list`)).metadataIndexes?.map(m => m.propertyName) ?? [];
for (const [propertyName, indexType] of METADATA_INDEXES) {
  if (existingMeta.includes(propertyName)) continue;
  await api('POST', `/vectorize/v2/indexes/${VEC_NAME}/metadata_index/create`, { propertyName, indexType });
  console.log(`  metadata index "${propertyName}" (${indexType}) created`);
}

// Write the D1 id into wrangler.jsonc
const cfgUrl = new URL('../worker/wrangler.jsonc', import.meta.url);
const cfg = readFileSync(cfgUrl, 'utf8');
const updated = cfg.replace(/("database_name": "ai-trading-db",\s*"database_id": ")[^"]*(")/, `$1${db.uuid}$2`);
if (updated !== cfg) { writeFileSync(cfgUrl, updated); console.log('worker/wrangler.jsonc updated with database_id'); }

execFileSync(process.execPath, [fileURLToPath(new URL('./guard-names.mjs', import.meta.url))], { stdio: 'inherit' });
