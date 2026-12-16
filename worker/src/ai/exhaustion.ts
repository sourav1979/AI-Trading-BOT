// Exhausted AI models: which limit was hit, when the model should work again, and the cron re-check that revives it.
//  BUDGET  — this app's daily call/token budget (Settings → AI); resets at 00:00 UTC (05:30 IST).
//  QUOTA   — the provider's rate or quota limit; revives at the provider's retry time when it sends one, at midnight
//            US Pacific for Gemini daily quotas, otherwise it is re-tested after 15 minutes.
//  CREDITS — the provider's balance/billing is used up; it only revives after a top-up, so it is re-tested hourly
//            (providers don't expose the remaining balance through the API).
import type { Env } from '../env';
import { logSystemError, nowIso } from '../lib/db';
import { providerConfig } from '../routes/ai';
import { callAi, callDecisions, isDecisionModel } from '../providers/ai';

export type ExhaustKind = 'BUDGET' | 'QUOTA' | 'CREDITS';

const CREDITS = /no credits|credits? remaining|credit balance|insufficient_quota|billing|payment required|HTTP 402|exceeded your current quota|insufficient (funds|balance)/i;
const QUOTA = /HTTP 429|RESOURCE_EXHAUSTED|quota|rate.?limit|too many requests/i;
export const trialPlanExhausted = (msg: string) => /used your \d+ free-plan trial requests|free models? .{0,100} need the Go plan/i.test(msg);

export function classify(msg: string, providerType?: string): ExhaustKind | null {
  if (trialPlanExhausted(msg)) return 'CREDITS';
  if (/per ?minute|requests per minute/i.test(msg)) return 'QUOTA';
  if (/per.?day|daily|free-models-per-day|free_tier_exhausted|free tier is exhausted/i.test(msg)) return 'QUOTA';
  if (/generate_content_free_tier_requests|ai\.google\.dev/i.test(msg)) return 'QUOTA';
  if (providerType === 'gemini' && (/HTTP 429|RESOURCE_EXHAUSTED/i.test(msg) || /rate.?limit|quota/i.test(msg))) return 'QUOTA';
  if (CREDITS.test(msg) && !/Free Tier/i.test(msg)) return 'CREDITS';
  if (QUOTA.test(msg)) return 'QUOTA';
  return null;
}

// Retry time the provider sent, as added to the error text by providers/ai.ts ("[retry-after 37s]").
export const retryAfterSec = (msg: string) => { const m = msg.match(/\[retry-after (\d+)s\]/); return m ? Number(m[1]) : null; };

export const nextUtcMidnight = (now = new Date()) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));

// The next 00:00 in an IANA time zone, as a UTC instant.
export function nextMidnightIn(tz: string, now = new Date()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).filter(x => x.type !== 'literal').map(x => [x.type, Number(x.value)]));
  const offset = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(now.getTime() / 1000) * 1000;
  return new Date(Date.UTC(p.year, p.month - 1, p.day + 1) - offset);
}

const HOUR = 3600_000;
export function revivePlan(kind: ExhaustKind, msg: string, providerType: string, now = new Date()): { reviveAt: Date | null; basis: string; nextCheck: Date } {
  if (kind === 'BUDGET') { const t = nextUtcMidnight(now); return { reviveAt: t, basis: 'daily budget resets at 00:00 UTC (05:30 IST)', nextCheck: t }; }
  const sec = retryAfterSec(msg);
  if (sec !== null) { const t = new Date(now.getTime() + sec * 1000); return { reviveAt: t, basis: `provider asked to retry after ${sec} s`, nextCheck: t }; }
  if (/free-models-per-day/i.test(msg)) { const t = nextUtcMidnight(now); return { reviveAt: t, basis: 'OpenRouter daily free-models limit resets at 00:00 UTC (05:30 IST)', nextCheck: t }; }
  if (providerType === 'gemini' && /per ?day|PerDay|daily/i.test(msg)) { const t = nextMidnightIn('America/Los_Angeles', now); return { reviveAt: t, basis: 'Gemini daily quota resets at midnight US Pacific', nextCheck: t }; }
  if (providerType === 'gemini') { const t = new Date(now.getTime() + 60_000); return { reviveAt: t, basis: 'Gemini rate limit resets after 1 minute', nextCheck: t }; }
  if (kind === 'CREDITS') return { reviveAt: null, basis: 'provider credits/billing used up — revives after you top up; re-tested every hour', nextCheck: new Date(now.getTime() + HOUR) };
  const t = new Date(now.getTime() + 15 * 60_000);
  return { reviveAt: t, basis: 'provider rate/quota limit without a retry time — estimate; re-tested after 15 minutes', nextCheck: t };
}

export async function markExhausted(env: Env, id: string, providerType: string, kind: ExhaustKind, msg: string) {
  const plan = revivePlan(kind, msg, providerType);
  await env.DB.prepare(`UPDATE ai_providers SET exhausted_kind = ?, exhausted_at = COALESCE(CASE WHEN exhausted_kind = ? THEN exhausted_at END, ?), exhausted_detail = ?,
    revive_at = ?, revive_basis = ?, next_check_at = ? WHERE id = ?`)
    .bind(kind, kind, nowIso(), msg.slice(0, 500), plan.reviveAt?.toISOString() ?? null, plan.basis, plan.nextCheck.toISOString(), id).run();
}

export async function clearExhausted(env: Env, id: string) {
  await env.DB.prepare('UPDATE ai_providers SET exhausted_kind = NULL, exhausted_at = NULL, exhausted_detail = NULL, revive_at = NULL, revive_basis = NULL, next_check_at = NULL WHERE id = ? AND exhausted_kind IS NOT NULL')
    .bind(id).run();
}

// Cron (every 5 min): exhausted models whose check time has come get one tiny request; success revives them.
// Also catches enabled models whose last_test_status is still FAIL despite a newer successful request so recovered
// models do not remain excluded by candidates() or flagged by communication_flow.
export async function recheckExhausted(env: Env) {
  const rows = (await env.DB.prepare(
    "SELECT * FROM ai_providers WHERE enabled = 1 AND ((exhausted_kind IS NOT NULL AND next_check_at <= ?) OR (exhausted_kind IS NULL AND last_test_status = 'FAIL' AND EXISTS (SELECT 1 FROM ai_usage_log u WHERE u.provider_id = ai_providers.id AND u.status = 'OK' AND u.at > COALESCE(ai_providers.last_test_at, ''))))"
  ).bind(nowIso()).all<any>()).results;
  for (const r of rows) {
    // The daily budget has reset; the router re-marks the model if it is still over budget.
    if (r.exhausted_kind === 'BUDGET') { await clearExhausted(env, r.id); continue; }
    const t = Date.now();
    try {
      const cfg = await providerConfig(env, r);
      const res = isDecisionModel(r.model)
        ? await callDecisions(cfg, { message: 'Availability check.' }, { ok: { type: 'noul', instructions: 'Is this an availability check?' } })
        : await callAi(cfg, { messages: [{ role: 'user', content: 'Availability check. Reply with exactly: OK' }], maxTokens: 32 });
      await env.DB.prepare("INSERT INTO ai_usage_log (provider_id, purpose, input_tokens, output_tokens, latency_ms, status, error, cost_usd) VALUES (?, 'RECHECK', ?, ?, ?, 'OK', NULL, ?)")
        .bind(r.id, res.inputTokens ?? null, res.outputTokens ?? null, Date.now() - t, 'costUsd' in res ? res.costUsd : null).run();
      await clearExhausted(env, r.id);
      const hasReply = isDecisionModel(r.model) || ('text' in res && typeof res.text === 'string' && res.text.trim().length > 0);
      if (hasReply && r.last_test_status === 'FAIL') {
        const detail = isDecisionModel(r.model)
          ? '✓ Decrypt stored key · ✓ Live decision request (auto-recheck)'
          : '✓ Decrypt stored key · ✓ Live request (auto-recheck)';
        await env.DB.prepare("UPDATE ai_providers SET last_test_at = ?, last_test_status = 'PASS', last_test_detail = ? WHERE id = ? AND last_test_status != 'PASS'")
          .bind(nowIso(), detail, r.id).run();
      }
    } catch (e) {
      const msg = (e as Error).message;
      await env.DB.prepare("INSERT INTO ai_usage_log (provider_id, purpose, latency_ms, status, error) VALUES (?, 'RECHECK', ?, 'ERROR', ?)").bind(r.id, Date.now() - t, msg.slice(0, 500)).run();
      const kind = classify(msg, r.provider_type);
      if (kind) {
        await markExhausted(env, r.id, r.provider_type, kind, msg);
        if (trialPlanExhausted(msg) || /HTTP 402|never purchased credits/i.test(msg)) {
          await env.DB.prepare('UPDATE ai_providers SET enabled = 0 WHERE id = ?').bind(r.id).run();
        }
      }
      else { await clearExhausted(env, r.id); await logSystemError(env, 'ai.recheck', 'WARN', e, { provider: r.name }); }   // limit gone; a different problem shows in normal calls
    }
  }
}
