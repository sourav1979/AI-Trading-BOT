// Deploys vps/ to the Oracle VPS (never any other host) and (re)starts the daemons under PM2.
// Usage: node scripts/deploy-vps.mjs https://ai-trading-bot.<subdomain>.workers.dev
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const workerUrl = process.argv[2];
if (!/^https:\/\/ai-trading-bot\.[a-z0-9-]+\.workers\.dev$/.test(workerUrl ?? '')) throw new Error('pass the ai-trading-bot workers.dev URL');

const env = Object.fromEntries(readFileSync(join(root, '.env'), 'utf8').split(/\r?\n/).map(l => l.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/)).filter(Boolean).map(m => [m[1], m[2].replace(/^["']|["']$/g, '').trim()]));
const devVars = Object.fromEntries(readFileSync(join(root, 'worker/.dev.vars'), 'utf8').split(/\r?\n/).filter(Boolean).map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
const target = `${env.VPS_USER}@${env.VPS_HOST}`;
const key = join(root, 'ssh-key-2026-10-10.key');
const sshOpts = ['-i', key, '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15'];
const ssh = (cmd, input) => execFileSync('ssh', [...sshOpts, target, cmd], { stdio: [input ? 'pipe' : 'inherit', 'inherit', 'inherit'], input });

// Safety: only the Oracle Cloud instance is allowed (AI_TRADING_AGENTS.md §1).
const meta = execFileSync('ssh', [...sshOpts, target, 'curl -s -m 5 -H "Authorization: Bearer Oracle" http://169.254.169.254/opc/v2/instance/ | grep -c VM.Standard.A1.Flex'], { encoding: 'utf8' }).trim();
if (meta !== '1') throw new Error('Target is not the expected Oracle VPS — aborting');

ssh('mkdir -p ~/ai-trading-bot/vps && chmod 700 ~/ai-trading-bot');
execFileSync('scp', [...sshOpts, '-r', join(root, 'vps/gateway'), join(root, 'vps/lib'), join(root, 'vps/ingest'), join(root, 'vps/agents'), join(root, 'vps/package.json'), join(root, 'vps/ecosystem.config.cjs'), `${target}:ai-trading-bot/vps/`], { stdio: 'inherit' });
// Global quotes scraper: source files only (never a local node_modules/ or data/). Chromium's apt libraries are a
// one-time manual step (sudo npx playwright install-deps chromium) — see vps/quotes/README.md.
ssh('mkdir -p ~/ai-trading-bot/vps/quotes');
execFileSync('scp', [...sshOpts, ...['package.json', 'tickers.json', 'scraper.js', 'calendar.js', 'README.md'].map(f => join(root, 'vps/quotes', f)), `${target}:ai-trading-bot/vps/quotes/`], { stdio: 'inherit' });
ssh('umask 077 && cat > ~/ai-trading-bot/vps/.env', `WORKER_URL=${workerUrl}\nINGEST_HMAC_SECRET=${devVars.INGEST_HMAC_SECRET}\nATB_HOST_LABEL=oracle-mumbai\n`);
ssh('cd ~/ai-trading-bot/vps && npm install --omit=dev --no-audit --no-fund && (cd quotes && npm install --omit=dev --no-audit --no-fund && npx playwright install chromium) && (pm2 reload ecosystem.config.cjs --update-env || pm2 start ecosystem.config.cjs) && pm2 save && pm2 status');
console.log('\nTo survive reboots (once): run the "sudo env PATH=… pm2 startup" line printed by: ssh … pm2 startup');
