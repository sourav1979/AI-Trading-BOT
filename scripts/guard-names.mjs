// Aborts any deploy/migration whose Cloudflare resource names fall outside the project allowlist
// (AI_TRADING_AGENTS.md §1). Run automatically by `npm run deploy` and `npm run db:migrate`.
import { existsSync, readFileSync } from 'node:fs';

const ALLOWED = {
  worker: ['ai-trading-bot'],
  d1: ['ai-trading-db'],
  vectorize: ['ai-trading-vector-index'],
  r2: ['aibot'],
};

const raw = readFileSync(new URL('../worker/wrangler.jsonc', import.meta.url), 'utf8');
const cfg = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1'));

const problems = [];
const check = (kind, name) => { if (!ALLOWED[kind].includes(name)) problems.push(`${kind} "${name}" is not in the allowlist`); };

check('worker', cfg.name);
for (const d of cfg.d1_databases ?? []) check('d1', d.database_name);
for (const v of cfg.vectorize ?? []) check('vectorize', v.index_name);
for (const b of cfg.r2_buckets ?? []) check('r2', b.bucket_name);
// Binding types this project never uses; any of them could point at another project's resources.
for (const kind of ['services', 'kv_namespaces', 'queues', 'hyperdrive', 'dispatch_namespaces', 'tail_consumers'])
  if (cfg[kind] && JSON.stringify(cfg[kind]) !== '{}' && JSON.stringify(cfg[kind]) !== '[]') problems.push(`unexpected "${kind}" binding — not on the allowlist`);
for (const d of cfg.d1_databases ?? []) if (!d.database_id || d.database_id === 'PROVISION_ME') problems.push(`d1 "${d.database_name}" has no database_id — run scripts/provision.mjs`);
// Optional local list of other projects' names that must never appear in the config: config/private-names.txt
// (gitignored), one name per line. See config/private-names.example.txt.
const privateNames = new URL('../config/private-names.txt', import.meta.url);
const blocked = existsSync(privateNames) ? readFileSync(privateNames, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#')) : [];
const body = raw.replace(/^\s*\/\/.*$/gm, '').toLowerCase();
for (const name of blocked) if (body.includes(name.toLowerCase())) problems.push(`config mentions a blocked name from config/private-names.txt`);

if (problems.length) {
  console.error('GUARD FAILED:\n - ' + problems.join('\n - '));
  process.exit(1);
}
console.log('guard: all Cloudflare resource names are in the allowlist');
