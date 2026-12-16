// AI Model Connections panel: add / edit / delete / test / list models. Keys are AES-GCM encrypted.
import { Hono } from 'hono';
import type { AppContext, Env } from '../env';
import { decryptJson, decryptString, encryptJson, encryptString, last4, randomId } from '../lib/crypto';
import { nowIso, write } from '../lib/db';
import { TestRun } from '../lib/tests';
import { classify, clearExhausted, markExhausted, retryAfterSec, trialPlanExhausted } from '../ai/exhaustion';
import { acceptsTemperature, callAi, callDecisions, isDecisionModel, DEFAULT_MODELS, listModels, normalizeBaseUrl, type ProviderConfig, type ProviderType } from '../providers/ai';

const TYPES: ProviderType[] = ['anthropic', 'gemini', 'openai_compatible', 'custom_http'];

type Row = {
  id: string; name: string; provider_type: ProviderType; base_url: string | null; model: string; api_key_enc: string; api_key_last4: string;
  extra_enc: string | null; use_analysis: number; use_chat: number; use_refiner: number; priority: number; daily_call_budget: number | null;
  daily_token_budget: number | null; enabled: number; last_test_at: string | null; last_test_status: string | null; last_test_detail: string | null;
};

const PUBLIC_COLS = 'id, name, provider_type, base_url, model, api_key_last4, use_analysis, use_chat, use_refiner, use_decision, decision_vote_live, priority, daily_call_budget, daily_token_budget, enabled, last_test_at, last_test_status, last_test_detail, created_at, updated_at, price_in_per_m, price_out_per_m, price_currency, exhausted_kind, exhausted_at, revive_at, revive_basis, next_check_at';

export async function providerConfig(env: Env, row: Row): Promise<ProviderConfig> {
  return {
    provider_type: row.provider_type,
    base_url: row.base_url,
    model: row.model,
    apiKey: await decryptString(env, row.api_key_enc),
    extra: row.extra_enc ? await decryptJson<Record<string, string>>(env, row.extra_enc) : {},
  };
}

function validate(body: Record<string, unknown>, partial: boolean): string | null {
  if (!partial || body.provider_type !== undefined) if (!TYPES.includes(body.provider_type as ProviderType)) return 'provider_type is invalid';
  if (!partial || body.name !== undefined) if (typeof body.name !== 'string' || !body.name.trim()) return 'name is required';
  if (!partial || body.model !== undefined) if (typeof body.model !== 'string' || !body.model.trim()) return 'model is required';
  if (!partial) if (typeof body.api_key !== 'string' || !body.api_key.trim()) return 'api_key is required';
  if ((body.provider_type === 'openai_compatible' || body.provider_type === 'custom_http') && !body.base_url && !partial) return 'base_url is required for this provider type';
  if (body.extra !== undefined && (typeof body.extra !== 'object' || body.extra === null)) return 'extra must be an object of key/value strings';
  if (typeof body.base_url === 'string' && body.base_url.trim()) {
    const u = body.base_url.trim();
    let ok = false;
    try { normalizeBaseUrl(u); ok = true; } catch { /* invalid */ }
    if (!ok) return 'Base URL must be a plain web address like https://api.example.com/v1 (not a curl command). For Anthropic and Gemini, leave it empty.';
  }
  return null;
}

const ai = new Hono<AppContext>();
// Saved in clean form: "https://x/v1](https://x/v1" (a pasted Markdown link) → "https://x/v1". validate() ran first.
const cleanUrl = (v: unknown) => (typeof v === 'string' && v.trim() ? normalizeBaseUrl(v) : null);
const price = (v: unknown) => (typeof v === 'number' && v >= 0 && v < 100_000 ? v : null);

// A decision model's shadow evidence: trading days with judged direction votes (shadow band score) and its accuracy.
// Its vote may count in the consensus once DECISION_VOTE_MIN_DAYS such days are reached (0 = immediately), and only when the user turns it on.
export const DECISION_VOTE_MIN_DAYS = 0;
async function decisionEvidence(env: Env, id?: string) {
  const rows = await env.DB.prepare(`SELECT provider_id, COUNT(DISTINCT substr(at, 1, 10)) AS days, COUNT(*) AS judged, SUM(direction_correct_band) AS correct
    FROM ai_model_votes WHERE action = 'DECISION' AND direction_correct_band IS NOT NULL ${id ? 'AND provider_id = ?' : ''} GROUP BY provider_id`)
    .bind(...(id ? [id] : [])).all<{ provider_id: string; days: number; judged: number; correct: number }>();
  return Object.fromEntries(rows.results.map(r => [r.provider_id, { days: r.days, judged: r.judged, correct: r.correct ?? 0 }]));
}

ai.get('/', async c => {
  const rows = await c.env.DB.prepare(`SELECT ${PUBLIC_COLS} FROM ai_providers ORDER BY priority, created_at`).all();
  const usage = await c.env.DB.prepare(
    "SELECT provider_id, COUNT(*) AS calls, COALESCE(SUM(input_tokens),0) + COALESCE(SUM(output_tokens),0) AS tokens FROM ai_usage_log WHERE at >= date('now') AND purpose NOT IN ('TEST', 'RECHECK') GROUP BY provider_id",
  ).all<{ provider_id: string; calls: number; tokens: number }>();
  const byId = Object.fromEntries(usage.results.map(u => [u.provider_id, u]));
  const evidence = rows.results.some(r => isDecisionModel(r.model as string)) ? await decisionEvidence(c.env) : {};
  return c.json({
    providers: rows.results.map(r => ({ ...r, usage_today: byId[r.id as string] ?? { calls: 0, tokens: 0 }, temperature_supported: acceptsTemperature(r.provider_type as ProviderType, r.model as string),
      ...(isDecisionModel(r.model as string) ? { decision_evidence: { ...(evidence[r.id as string] ?? { days: 0, judged: 0, correct: 0 }), min_days: DECISION_VOTE_MIN_DAYS } } : {}) })),
    defaults: DEFAULT_MODELS,
  });
});

ai.post('/', async c => {
  const b = await c.req.json<Record<string, any>>();
  const err = validate(b, false);
  if (err) return c.json({ error: err }, 400);
  const id = randomId('ai');
  await write(c.env, { table: 'ai_providers', op: 'INSERT', source: 'api.ai.create' }, c.env.DB.prepare(
    `INSERT INTO ai_providers (id, name, provider_type, base_url, model, api_key_enc, api_key_last4, extra_enc, use_analysis, use_chat, use_refiner, use_decision, priority, daily_call_budget, daily_token_budget, enabled, price_in_per_m, price_out_per_m, price_currency)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(
    id, b.name.trim(), b.provider_type, cleanUrl(b.base_url), b.model.trim(), await encryptString(c.env, b.api_key.trim()), last4(b.api_key.trim()),
    b.extra && Object.keys(b.extra).length ? await encryptJson(c.env, b.extra) : null,
    b.use_analysis === false ? 0 : 1, b.use_chat === false ? 0 : 1, b.use_refiner === false ? 0 : 1,
    isDecisionModel(b.model) && b.use_decision !== false ? 1 : 0,   // a new decision model starts as a Decision helper, its vote in shadow
    Number.isFinite(b.priority) ? b.priority : 100, b.daily_call_budget ?? null, b.daily_token_budget ?? null, b.enabled === false ? 0 : 1,
    price(b.price_in_per_m), price(b.price_out_per_m), b.price_currency === 'INR' ? 'INR' : 'USD',
  ));
  return c.json({ id }, 201);
});

ai.put('/:id', async c => {
  const id = c.req.param('id');
  const b = await c.req.json<Record<string, any>>();
  const err = validate(b, true);
  if (err) return c.json({ error: err }, 400);
  const sets: string[] = [];
  const vals: unknown[] = [];
  const set = (col: string, v: unknown) => { sets.push(`${col} = ?`); vals.push(v); };
  if (b.name !== undefined) set('name', b.name.trim());
  if (b.provider_type !== undefined) set('provider_type', b.provider_type);
  if (b.base_url !== undefined) set('base_url', cleanUrl(b.base_url));
  if (b.model !== undefined) set('model', b.model.trim());
  if (typeof b.api_key === 'string' && b.api_key.trim()) { set('api_key_enc', await encryptString(c.env, b.api_key.trim())); set('api_key_last4', last4(b.api_key.trim())); }
  if (b.extra !== undefined) set('extra_enc', b.extra && Object.keys(b.extra).length ? await encryptJson(c.env, b.extra) : null);
  for (const k of ['use_analysis', 'use_chat', 'use_refiner', 'use_decision', 'enabled'] as const) if (b[k] !== undefined) set(k, b[k] ? 1 : 0);
  // Counting a decision model's vote is the user's call, and only after DECISION_VOTE_MIN_DAYS judged trading days.
  if (b.decision_vote_live !== undefined) {
    if (b.decision_vote_live) {
      const days = (await decisionEvidence(c.env, id))[id]?.days ?? 0;
      if (days < DECISION_VOTE_MIN_DAYS) return c.json({ error: `Its vote stays in shadow mode until ${DECISION_VOTE_MIN_DAYS} trading days of judged votes (so far ${days}).` }, 400);
    }
    set('decision_vote_live', b.decision_vote_live ? 1 : 0);
  }
  for (const k of ['priority', 'daily_call_budget', 'daily_token_budget'] as const) if (b[k] !== undefined) set(k, b[k]);
  // Prices per 1M tokens for the AI Usage cost estimate (null clears).
  for (const k of ['price_in_per_m', 'price_out_per_m'] as const) {
    if (b[k] === undefined) continue;
    if (b[k] !== null && !(typeof b[k] === 'number' && b[k] >= 0 && b[k] < 100_000)) return c.json({ error: `${k} must be a price per 1M tokens (≥ 0) or empty` }, 400);
    set(k, b[k]);
  }
  if (b.price_currency !== undefined) { if (!['USD', 'INR'].includes(b.price_currency)) return c.json({ error: 'price_currency must be USD or INR' }, 400); set('price_currency', b.price_currency); }
  if (!sets.length) return c.json({ error: 'nothing to update' }, 400);
  // A changed key/model/endpoint invalidates the previous test result.
  if (b.api_key || b.model || b.base_url !== undefined || b.provider_type) { set('last_test_status', null); }
  set('updated_at', nowIso());
  const [r] = await write(c.env, { table: 'ai_providers', op: 'UPDATE', source: 'api.ai.update' },
    c.env.DB.prepare(`UPDATE ai_providers SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, id));
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
});

ai.delete('/:id', async c => {
  const id = c.req.param('id');
  const [r] = await write(c.env, { table: 'ai_providers', op: 'DELETE', source: 'api.ai.delete' }, c.env.DB.prepare('DELETE FROM ai_providers WHERE id = ?').bind(id));
  await c.env.DB.prepare('UPDATE ai_system_settings SET active_analysis_provider_id = CASE WHEN active_analysis_provider_id = ?1 THEN NULL ELSE active_analysis_provider_id END, active_chat_provider_id = CASE WHEN active_chat_provider_id = ?1 THEN NULL ELSE active_chat_provider_id END WHERE id = 1').bind(id).run();
  await disableAiIfNoTestedModel(c.env);
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: 'not found' }, 404);
});

// List models — either for a saved connection (id) or for unsaved form values (provider_type/base_url/api_key).
ai.post('/models', async c => {
  const b = await c.req.json<Record<string, any>>();
  let cfg: Omit<ProviderConfig, 'model'>;
  if (b.id) {
    const row = await c.env.DB.prepare('SELECT * FROM ai_providers WHERE id = ?').bind(b.id).first<Row>();
    if (!row) return c.json({ error: 'not found' }, 404);
    cfg = await providerConfig(c.env, row);
  } else {
    // OpenRouter publishes its model list without a key, so the list can load before a key is entered.
    const host = (() => { try { return new URL(b.base_url).hostname; } catch { return ''; } })();
    const publicList = /(^|\.)openrouter\.ai$/.test(host);
    if (!TYPES.includes(b.provider_type) || (!b.api_key && !publicList)) return c.json({ error: 'provider_type and api_key are required' }, 400);
    cfg = { provider_type: b.provider_type, base_url: b.base_url || null, apiKey: b.api_key ?? '', extra: b.extra ?? {} };
  }
  try {
    return c.json({ models: await listModels(cfg) });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 502);
  }
});

// Key formats we can check with confidence. A mismatch is reported before the live call so a wrong key is obvious.
function keyFormatProblem(row: Row, key: string): string | null {
  const host = (() => { try { return row.base_url ? new URL(row.base_url).hostname : ''; } catch { return ''; } })();
  if (host.endsWith('openrouter.ai') && !key.startsWith('sk-or-')) {
    return `This doesn't look like an OpenRouter key (it starts with "${key.slice(0, 6)}…"). OpenRouter keys start with "sk-or-v1-". Create one at openrouter.ai/keys, then Edit this model and paste it.`;
  }
  if (row.provider_type === 'anthropic' && !key.startsWith('sk-ant-')) {
    return `This doesn't look like an Anthropic key (it starts with "${key.slice(0, 6)}…"). Anthropic keys start with "sk-ant-". Create one at console.anthropic.com, then Edit this model and paste it.`;
  }
  return null;
}

// Turns provider-specific auth errors into plain advice.
// Matches the provider call's own 120 s limit (providers/ai.ts), so the test never gives up before the model does.
export const TEST_TIMEOUT_MS = 120_000;
const hostOf = (url: string | null | undefined) => { try { return url ? new URL(url).hostname : ''; } catch { return ''; } };
// Cancel the old attempt before retrying so slow endpoints do not accumulate requests.
export const within = <T,>(start: (signal: AbortSignal) => Promise<T>, ms: number) => new Promise<T>((resolve, reject) => {
  const controller = new AbortController();
  const t = setTimeout(() => {
    const error = new Error(`TimeoutError: no answer within ${ms / 1000} s`);
    controller.abort(error);
    reject(error);
  }, ms);
  const p = Promise.resolve().then(() => start(controller.signal));
  p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
});

export function explainAuthError(row: Row, detail: string): string | null {
  if (/HTTP 402|insufficient credits|never purchased credits/i.test(detail)) return `${row.name ?? 'The provider'} requires purchased credits for "${row.model}" (HTTP 402: Insufficient credits). Add credits at openrouter.ai/settings/credits, switch to a free model (e.g. "openrouter/free"), or disable this provider in Settings → AI.`;
  if (trialPlanExhausted(detail)) return `${row.name} has used its free-plan trial requests. This account cannot call ${row.model} again until its AnyRouter plan or access changes. Use another tested connection in Settings → AI, or update this account and retest. Retrying the same key will keep returning HTTP 403.`;
  if (/Function '[^']+': Not found for account/i.test(detail)) return `"${row.model}" is listed but is not enabled for this API key's account: NVIDIA only serves a model to accounts that have it set up. Open the model's page on build.nvidia.com (signed in with the same account as the key), enable or accept it there, or pick another model in this connection's list that the key can use, then test again.`;
  if (/HTTP 404|404 page not found|not found/i.test(detail) && row.provider_type === 'openai_compatible') return `The endpoint answered 404 for model "${row.model}": the model ID is not in this provider's catalog. Model IDs on OpenAI-compatible providers often include the vendor, for example "vendor/model-name". Open this connection, press "List models" and pick the exact ID, then test again.`;
  if (/HTTP (500|502|503|504|529)|high demand|overloaded|UNAVAILABLE/i.test(detail)) return `${row.name ?? 'The provider'} is currently experiencing high demand or temporary downtime (${row.model}). Spikes in demand are usually temporary — please wait a moment and try testing again, or select another enabled model in Settings → AI.`;
  if (/HTTP 429|RESOURCE_EXHAUSTED|quota|rate.?limit/i.test(detail)) {
    if (/free-models-per-day/i.test(detail)) {
      return 'OpenRouter daily limit reached for free models (free-models-per-day). This account-wide limit resets at 00:00 UTC (05:30 IST). All free models on OpenRouter share this same daily account limit. Your other enabled providers (Nvidia Nemotron, SenseNova) continue to handle trading analysis.';
    }
    if (row.provider_type === 'gemini') {
      return `Google Gemini rate limit reached (${row.model}). Free Tier keys are limited to 5 requests per minute. Wait 60 seconds and test again, or link a billing account in Google AI Studio (ai.google.dev) for higher limits.`;
    }
    return `${row.name ?? 'The provider'} rate limit or quota exceeded (${row.model}). Please wait a moment before testing again, or check your account limits at the provider's dashboard.`;
  }
  if (/timeout|no answer within/i.test(detail)) return `${row.name ?? 'The provider'} did not answer in time. Its endpoint or this model may be slow or unavailable right now: try the test again, or set another model in Settings → AI. The analysis keeps trying other enabled models meanwhile.`;
  if (/openrouter\.ai/.test(row.base_url ?? '') && /Missing Authentication header/i.test(detail)) return 'OpenRouter did not recognise the API key format — use a key that starts with "sk-or-v1-" from openrouter.ai/keys.';
  if (/openrouter\.ai/.test(row.base_url ?? '') && /User not found/i.test(detail)) return 'OpenRouter does not know this key (deleted or mistyped). Create a new key at openrouter.ai/keys.';
  if (/\b401\b|authentication_error|invalid x-api-key|API key not valid|PERMISSION_DENIED|UNAUTHENTICATED/i.test(detail)) return 'The provider rejected the API key. Check you pasted the right key for this provider (Edit → API key).';
  return null;
}

export async function testAiProvider(env: Env, id: string) {
  const row = await env.DB.prepare('SELECT * FROM ai_providers WHERE id = ?').bind(id).first<Row>();
  if (!row) return null;
  const settings = await env.DB.prepare('SELECT temperature FROM ai_system_settings WHERE id = 1').first<{ temperature: number }>();
  const run = new TestRun(env);
  const cfg = await run.step('Decrypt stored key', () => providerConfig(env, row), () => `key ••••${row.api_key_last4}`);
  const formatProblem = cfg ? keyFormatProblem(row, cfg.apiKey) : null;
  if (formatProblem) run.steps.push({ step: 'API key format', status: 'FAIL', detail: formatProblem, ms: 0 });
  if (cfg && !formatProblem && isDecisionModel(row.model)) {
    // Decision model (Jev): one typed question through OpenRouter's Decisions API — it never generates text.
    const t = Date.now();
    const res = await run.step('Live decision request', () => callDecisions(cfg, { message: 'Connection test from ai-trading-bot.' }, {
      is_test: { type: 'noul', instructions: 'Is this message a connection test?', criteria: { true: 'It says it is a connection test.', false: 'It is about something else.' } },
    }), r => `model ${r.model} answered is_test = ${r.answers.is_test?.noul ?? '—'} (${r.inputTokens} input tokens${r.costUsd !== null ? `, $${r.costUsd}` : ''})`);
    await env.DB.prepare('INSERT INTO ai_usage_log (provider_id, purpose, input_tokens, output_tokens, latency_ms, status, error, cost_usd) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(id, 'TEST', res?.inputTokens ?? null, res?.outputTokens ?? null, Date.now() - t, res ? 'OK' : 'ERROR', res ? null : run.steps.at(-1)?.detail ?? null, res?.costUsd ?? null).run();
    const advice = res ? null : explainAuthError(row, run.steps.at(-1)?.detail ?? '');
    if (advice) run.steps.push({ step: 'What to do', status: 'FAIL', detail: advice, ms: 0 });
  } else if (cfg && !formatProblem) {
    const t = Date.now();
    // A connection test answers in well under a minute; a slow or hung endpoint is reported as such after 120 s (the
    // provider's own limit), with a short reply limit so reasoning models finish quickly.
    const res = await run.step('Live request', async () => {
      const maxAttempts = 3;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
          return await within(signal => callAi(cfg, {
            signal,
            singleAttempt: true,
            messages: [{ role: 'user', content: 'Connection test. Reply with exactly: OK' }],
            maxTokens: row.provider_type === 'gemini' ? 2048 : 256,
            temperature: settings?.temperature,
            // Connection tests reduce Gemini thinking and disable optional Nemotron thinking.
            noThinking: row.provider_type === 'gemini' || /(^|\.)nvidia\.com$/i.test(hostOf(row.base_url)) || /nemotron/i.test(row.model),
          }).then(r => {
            // A reasoning model can spend the whole reply budget on thinking: that is not a working connection.
            if (!r.text.trim()) throw new Error(r.truncated ? 'Empty reply: the model used its whole reply budget before answering (reasoning). Try again, or pick another model.' : 'Empty reply from the model');
            return r;
          }), TEST_TIMEOUT_MS);
        } catch (e) {
          const msg = (e as Error).message;
          const isTransient = /HTTP (429|500|502|503|504|529)\b|overloaded|high demand|UNAVAILABLE|rate.?limit|timed? ?out|timeout|ECONNRESET|fetch failed/i.test(msg);
          const isHardLimit = /no credits|credit balance|insufficient_quota|per.?day|daily|free-models-per-day/i.test(msg);
          if (attempt >= maxAttempts || !isTransient || isHardLimit) throw e;
          const sec = retryAfterSec(msg);
          const delayMs = sec ? Math.min(sec, 10) * 1000 : attempt * 1500;
          await new Promise(r => setTimeout(r, delayMs));
        }
      }
      throw new Error('All connection test attempts failed');
    }, r => `model ${r.model} replied "${r.text.trim().slice(0, 40)}"${r.note ? ` (${r.note})` : ''}`);
    await env.DB.prepare('INSERT INTO ai_usage_log (provider_id, purpose, input_tokens, output_tokens, latency_ms, status, error) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(id, 'TEST', res?.inputTokens ?? null, res?.outputTokens ?? null, Date.now() - t, res ? 'OK' : 'ERROR', res ? null : run.steps.at(-1)?.detail ?? null).run();
    const advice = res ? null : explainAuthError(row, run.steps.at(-1)?.detail ?? '');
    if (advice) run.steps.push({ step: 'What to do', status: 'FAIL', detail: advice, ms: 0 });
  }
  const result = await run.finish('ai', id, 'ai_providers');
  if (result.status === 'FAIL') {
    const failure = run.steps.find(s => s.status === 'FAIL' && (s.step === 'Live request' || s.step === 'Live decision request'))?.detail ?? '';
    const kind = classify(failure, row.provider_type);
    if (kind) await markExhausted(env, id, row.provider_type, kind, failure);
    if (trialPlanExhausted(failure) || /HTTP 402|never purchased credits/i.test(failure)) await env.DB.prepare('UPDATE ai_providers SET enabled = 0 WHERE id = ?').bind(id).run();
    await disableAiIfNoTestedModel(env);
  }
  else await clearExhausted(env, id);   // a passing test proves the model works again
  return (result);
}

ai.post('/:id/test', async c => {
  const result = await testAiProvider(c.env, c.req.param('id'));
  return result ? c.json(result) : c.json({ error: 'not found' }, 404);
});

// "Activate AI" may only stay on while at least one enabled model has passed its test.
export async function disableAiIfNoTestedModel(env: Env) {
  const ok = await env.DB.prepare("SELECT 1 FROM ai_providers WHERE enabled = 1 AND last_test_status = 'PASS' LIMIT 1").first();
  if (!ok) await env.DB.prepare('UPDATE ai_system_settings SET ai_active = 0, engine_running = 0, updated_at = ? WHERE id = 1 AND (ai_active = 1 OR engine_running = 1)').bind(nowIso()).run();
}

export default ai;
