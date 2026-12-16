// Broker gateway daemon (PM2). Outbound-only: polls the Worker for jobs every ~2 s, runs them from the VPS's
// whitelisted static IP and posts results back: connection tests, and (Phase 5) live orders, margin and funds through
// orders.mjs. A second loop in the same process runs the exit monitor and the funds sync.
import { loadConfig, signedPost } from '../lib/worker-client.mjs';
import { testAngel } from './angel.mjs';
import { executeLegs, funds, margin, monitorLoop } from './orders.mjs';
import { testKite, testUpstox } from './oauth-brokers.mjs';
import { Steps } from './steps.mjs';

const cfg = loadConfig();
const IDLE_POLL_MS = 6000;
const ACTIVE_POLL_MS = 1000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString(), ...a);

async function handle(job) {
  if (job.kind === 'broker.test') {
    const { broker, credentials, session } = job.payload;
    const steps = new Steps([...Object.values(credentials ?? {}), ...Object.values(session ?? {})]);
    if (broker === 'angelone') await testAngel(credentials, steps);
    else if (broker === 'kite') await testKite(credentials, session, steps);
    else if (broker === 'upstox') await testUpstox(credentials, session, steps);
    else steps.skip('Broker', `unsupported broker ${broker}`);
    return { ok: steps.ok, steps: steps.list };
  }
  // Live orders use the active broker's daily session (Angel One). The payload carries legs, never credentials.
  if (job.kind === 'broker.place') {
    const res = await executeLegs(cfg, job.payload);
    return { ok: res.complete, data: res, error: res.error ?? undefined };
  }
  if (job.kind === 'broker.margin') return { ok: true, data: await margin(cfg, job.payload.legs, job.payload.productType) };
  if (job.kind === 'broker.funds') return { ok: true, data: await funds(cfg) };
  return { ok: false, error: `unknown job kind ${job.kind}` };
}

let backoff = IDLE_POLL_MS;
log(`broker-gateway started → ${cfg.workerUrl} as ${cfg.host}`);
monitorLoop(cfg); // runs forever alongside the job poller
for (;;) {
  try {
    const { job } = await signedPost(cfg, '/api/gateway/claim', {});
    backoff = IDLE_POLL_MS;
    if (!job) { await sleep(IDLE_POLL_MS); continue; }
    log(`job ${job.id} ${job.kind}`);
    let result;
    try {
      result = await handle(job);
    } catch (e) {
      result = { ok: false, error: String(e?.message ?? e).slice(0, 400) };
    }
    await signedPost(cfg, `/api/gateway/jobs/${job.id}/result`, result);
    log(`job ${job.id} → ${result.ok ? 'ok' : 'failed'}`);
    await sleep(ACTIVE_POLL_MS);
  } catch (e) {
    log(`poll error: ${e.message}; retrying in ${Math.round(backoff / 1000)} s`);
    await sleep(backoff);
    backoff = Math.min(backoff * 2, 60_000);
  }
}
