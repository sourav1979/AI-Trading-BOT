// Deploys the ai-trading-bot Worker: guard → provision (idempotent) → build UI → remote migrations → secrets → deploy.
// Secrets come from worker/.dev.vars (see scripts/make-secrets.mjs) and are uploaded with `wrangler secret bulk`.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withPrivateNotes } from './lib/private-notes.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const wrangler = join(root, 'node_modules/wrangler/bin/wrangler.js');
const env = Object.fromEntries(readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/).map(l => l.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)).filter(Boolean).map(m => [m[1], m[2].replace(/^["']|["']$/g, '').trim()]));
const cfEnv = { ...process.env, CLOUDFLARE_API_TOKEN: env.CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID };
const run = (label, cmd, args, cwd = root) => { console.log(`\n▶ ${label}`); execFileSync(cmd, args, { cwd, stdio: 'inherit', env: cfEnv }); };

run('Guard + provision D1/Vectorize', process.execPath, [join(root, 'scripts/provision.mjs')]);
run('Typecheck dashboard', process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '--noEmit', '-p', 'web'], root);
run('Build dashboard', process.execPath, [join(root, 'node_modules/vite/bin/vite.js'), 'build'], join(root, 'web'));
run('Apply D1 migrations (remote)', process.execPath, [wrangler, 'd1', 'migrations', 'apply', 'ai-trading-db', '--remote'], join(root, 'worker'));

const devVars = Object.fromEntries(readFileSync(join(root, 'worker/.dev.vars'), 'utf8').split(/\r?\n/).filter(Boolean).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const dir = mkdtempSync(join(tmpdir(), 'atb-'));
const secretsFile = join(dir, 'secrets.json');
try {
  writeFileSync(secretsFile, JSON.stringify(devVars), { mode: 0o600 });
  run('Upload Worker secrets', process.execPath, [wrangler, 'secret', 'bulk', secretsFile], join(root, 'worker'));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
await withPrivateNotes(() => run('Deploy Worker', process.execPath, [wrangler, 'deploy'], join(root, 'worker')));
