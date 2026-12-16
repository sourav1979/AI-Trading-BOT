// System probe daemon (PM2: atb-sysprobe). Read-only facts for the System Health and Security agents:
//  • every 5 min: CPU load, memory, disk, PM2 process status/restarts
//  • every hour: failed SSH logins, listening ports, permissions of secret files
//  • daily at 07:00 IST: pending Ubuntu security updates, npm audit of the daemon packages
// It also executes approved fixes — only the codes below, and only after the user tapped Proceed on Telegram.
import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { scheduleOracleReboot } from './maintenance.mjs';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadConfig, signedPost } from '../lib/worker-client.mjs';

const run = promisify(execFile);
const cfg = loadConfig();
const VPS_DIR = fileURLToPath(new URL('..', import.meta.url));
const SECRET_FILES = [`${VPS_DIR}.env`];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sh = async (cmd, args, opts = {}) => { try { return (await run(cmd, args, { timeout: 120_000, maxBuffer: 20 * 1024 * 1024, ...opts })).stdout; } catch (e) { return e.stdout ?? ''; } };

// Fixed catalogue — mirrors ACTIONS in worker/src/agents/core.ts (VPS targets only).
const ALLOWED_RESTARTS = ['atb-broker-gateway', 'atb-backfill', 'atb-live', 'atb-news', 'atb-quotes', 'atb-calendar'];
async function execute(code) {
  if (code === 'vps.reboot') return scheduleOracleReboot(run, cfg.host);
  const restart = /^vps\.restart:(.+)$/.exec(code);
  if (restart && ALLOWED_RESTARTS.includes(restart[1])) {
    await run('pm2', ['restart', restart[1]]);
    return `restarted ${restart[1]}`;
  }
  if (code === 'vps.fix_env_permissions') {
    for (const f of SECRET_FILES) await run('chmod', ['600', f]);
    return `chmod 600 ${SECRET_FILES.join(', ')}`;
  }
  if (code === 'vps.security_updates') {
    const { stdout: out } = await run('sudo', ['-n', 'unattended-upgrade', '-v'], { timeout: 1_800_000 });
    return `unattended-upgrade finished: ${out.split('\n').filter(l => /Packages that will be upgraded|All upgrades installed|No packages found/.test(l)).join(' ').slice(0, 300) || 'done'}`;
  }
  throw new Error(`action ${code} is not in the VPS catalogue`);
}

async function pm2List() {
  try {
    const list = JSON.parse(await sh('pm2', ['jlist']));
    return list.map(p => ({ name: p.name, status: p.pm2_env.status, restarts: p.pm2_env.restart_time }));
  } catch { return []; }
}

async function diskPct() {
  const out = await sh('df', ['-P', '/']);
  const m = /\s(\d+)%\s+\/\s*$/m.exec(out);
  return m ? Number(m[1]) : null;
}

async function openPorts() {
  const out = await sh('ss', ['-H', '-tln']);
  return [...new Set(out.split('\n').map(l => l.trim().split(/\s+/)[3]).filter(Boolean)
    .filter(a => !/^(127\.|\[::1\]|::1)/.test(a)))];
}

async function sshFailures() {
  const out = await sh('sudo', ['-n', 'journalctl', '-u', 'ssh', '--since', '-1h', '--no-pager', '-q']);
  return out.split('\n').filter(l => /Failed password|Invalid user|authentication failure|Connection closed by invalid user/i.test(l)).length;
}

const permsOk = () => SECRET_FILES.every(f => { try { return (statSync(f).mode & 0o077) === 0; } catch { return true; } });

async function securityUpdates() {
  const out = await sh('apt-get', ['-s', '-o', 'Debug::NoLocking=1', 'upgrade']);
  return out.split('\n').filter(l => l.startsWith('Inst ') && /security/i.test(l)).length;
}

async function npmAudit() {
  try {
    const out = await sh('npm', ['audit', '--json', '--omit=dev'], { cwd: VPS_DIR });
    const v = JSON.parse(out).metadata?.vulnerabilities ?? {};
    return { high: v.high ?? 0, critical: v.critical ?? 0 };
  } catch { return null; }
}

const istHour = () => new Date(Date.now() + 5.5 * 3600_000).getUTCHours();
let lastHourly = 0;
let lastDailyDay = '';
let slow = { ssh_failed_1h: null, open_ports: null, env_perms_ok: null, security_updates: null, npm_audit: null };

async function probe() {
  if (Date.now() - lastHourly > 3600_000) {
    slow = { ...slow, ssh_failed_1h: await sshFailures(), open_ports: await openPorts(), env_perms_ok: permsOk(), security_updates: await securityUpdates() };
    lastHourly = Date.now();
  }
  const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
  if (lastDailyDay !== today && (istHour() >= 7 || slow.npm_audit === null)) {
    slow = { ...slow, security_updates: await securityUpdates(), npm_audit: await npmAudit() };
    lastDailyDay = today;
  }
  const mem = Math.round((1 - freemem() / totalmem()) * 100);
  await signedPost(cfg, '/api/ingest/probe', {
    disk_pct: await diskPct(), mem_pct: mem, load1: Math.round(loadavg()[0] * 100) / 100, cpus: cpus().length, pm2: await pm2List(), ...slow, reboot_required: existsSync('/var/run/reboot-required'),
  });
}

async function actions() {
  const { action } = await signedPost(cfg, '/api/ingest/actions/claim', {});
  if (!action) return;
  log(`executing approved action ${action.code}`);
  let ok = true;
  let result;
  try { result = await execute(action.code); } catch (e) { ok = false; result = e.message; }
  await signedPost(cfg, `/api/ingest/actions/${action.id}/result`, { ok, result });
  log(`action ${action.code}: ${ok ? 'ok' : 'failed'} — ${result}`);
  if (ok && action.code === 'vps.security_updates') {
    slow = { ...slow, security_updates: await securityUpdates() };
    await probe();
  }
}

log(`atb-sysprobe started → ${cfg.workerUrl}`);
let lastProbe = 0;
for (;;) {
  try {
    if (Date.now() - lastProbe >= 5 * 60_000) { await probe(); lastProbe = Date.now(); }
    await actions();
  } catch (e) {
    log(`error: ${e.message}`);
  }
  await sleep(30_000);
}
