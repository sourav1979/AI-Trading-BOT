// Deploy only to the existing allowlisted site; no provisioning or secret changes.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const cfg = JSON.parse(readFileSync('worker/wrangler.jsonc', 'utf8').replace(/^\s*\/\/.*$/gm, ''));
if (cfg.name !== 'ai-trading-bot' || cfg.d1_databases.length !== 1 || cfg.d1_databases[0].database_name !== 'ai-trading-db') throw Error('Target guard failed');
const values = Object.fromEntries(readFileSync('.env', 'utf8').split(/\r?\n/).map(l => l.match(/^([A-Z_]+)=(.*)$/)).filter(Boolean).map(m => [m[1], m[2].replace(/^["']|["']$/g, '').trim()]));
const env = { ...process.env, CLOUDFLARE_API_TOKEN: values.CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID: values.CLOUDFLARE_ACCOUNT_ID };
const run = args => {
  const r = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', ...args], { env, stdio: 'inherit' });
  if (r.status !== 0) process.exit(r.status ?? 1);
};
run(['d1', 'execute', 'ai-trading-db', '--remote', '--file', 'migrations/0025_review_schedule.sql', '--config', 'worker/wrangler.jsonc']);
run(['deploy', '--config', 'worker/wrangler.jsonc']);
