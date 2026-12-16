import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { withPrivateNotes } from './lib/private-notes.mjs';

const envFile = readFileSync(new URL('../.env', import.meta.url), 'utf8');
const envVars = Object.fromEntries(
  envFile.split(/\r?\n/)
    .map(l => l.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/))
    .filter(Boolean)
    .map(m => [m[1], m[2].replace(/^["']|["']$/g, '').trim()])
);

// Only inject CLOUDFLARE_API_TOKEN if explicitly set in process.env, not from local .env
delete envVars.CLOUDFLARE_API_TOKEN;

const args = process.argv.slice(2);
const runWrangler = () => execFileSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['wrangler', ...args], {
  cwd: 'worker',
  stdio: 'inherit',
  shell: true,
  env: { ...process.env, ...envVars }
});
// Deploys include the private study notes (scripts/lib/private-notes.mjs); other commands use the public files.
if (args[0] === 'deploy') await withPrivateNotes(runWrangler);
else runWrangler();
