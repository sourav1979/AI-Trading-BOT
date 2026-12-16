// Multi-provider AI adapters: one call shape for Anthropic (official SDK), Gemini, OpenAI-compatible and custom HTTP.
import Anthropic from '@anthropic-ai/sdk';

export type ProviderType = 'anthropic' | 'gemini' | 'openai_compatible' | 'custom_http';

export interface ProviderConfig {
  provider_type: ProviderType;
  base_url: string | null;
  model: string;
  apiKey: string;
  extra: Record<string, string>; // custom headers / provider-specific fields
}

export interface ChatMessage { role: 'user' | 'assistant'; content: string }

export interface AiRequest {
  singleAttempt?: boolean;
  repairTruncated?: boolean; // one bounded output repair; transient failures still obey singleAttempt
  signal?: AbortSignal;
  system?: string;
  messages: ChatMessage[];
  maxTokens: number;
  temperature?: number;
  json?: boolean; // the caller needs one JSON object back (Gemini is then put in JSON output mode)
  noThinking?: boolean; // connection tests only: ask an OpenAI-compatible reasoning model (e.g. NVIDIA Nemotron) to skip thinking
}

// truncated: the reply stopped at maxTokens (thinking models count their reasoning against it), so it is incomplete.
export interface AiResponse { text: string; model: string; inputTokens?: number; outputTokens?: number; note?: string; truncated?: boolean }

export const DEFAULT_MODELS: Partial<Record<ProviderType, string>> = { anthropic: 'claude-opus-5-5', gemini: 'gemini-3.8-flash' };

// Current Claude models reject non-default sampling parameters (400), so temperature is omitted for them.
// Older models (Opus 4.6, Sonnet 4.6, Haiku 4.5 and earlier) still accept it.
export function anthropicAcceptsTemperature(model: string): boolean {
  return !/^claude-(fable|mythos|opus-5|opus-4-[78]|sonnet-5|haiku-5)/.test(model);
}

// Google says to drop sampling parameters for Gemini 3+ — a low temperature can make them loop until timeout.
export function geminiAcceptsTemperature(model: string): boolean {
  return !/^gemini-([3-9]|\d{2,})/.test(model);
}

export function acceptsTemperature(type: ProviderType, model: string): boolean {
  return type === 'anthropic' ? anthropicAcceptsTemperature(model) : type === 'gemini' ? geminiAcceptsTemperature(model) : true;
}

// Generation calls get 150 s: reasoning models and free routes often pass 60 s on a full analysis prompt, and the
// per-model retry in ai/router.ts handles any remaining timeout. Model-list calls stay at 60 s.
async function httpJson(url: string, init: RequestInit, timeoutMs = 150_000, maxRetries = 0): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    let r: Response;
    let text: string;
    try {
      r = await fetch(url, { ...init, signal: init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
      text = await r.text();
    } catch (err) {
      init.signal?.throwIfAborted();
      if (attempt < maxRetries) {
        await new Promise(res => setTimeout(res, 1500));
        continue;
      }
      throw err;
    }
    let body: any;
    try { body = JSON.parse(text); } catch { body = text; }
    if (!r.ok) {
      const msg = typeof body === 'object' ? body?.error?.message ?? body?.message ?? JSON.stringify(body).slice(0, 300) : String(body).slice(0, 300);
      const retry = retryHint(r.headers.get('retry-after'), typeof body === 'object' ? body?.error?.details : null);
      const isTransient = (r.status === 429 || (r.status >= 500 && r.status <= 504) || r.status === 529 || /high demand|overloaded|UNAVAILABLE/i.test(msg))
        && ((/generativelanguage|Free Tier|ai\.google\.dev/i.test(msg) || /HTTP 429/i.test(msg)) && !/per.?day|daily|free-models-per-day/i.test(msg) || !/insufficient_quota|no credits|credit balance|billing|per.?day|daily|free-models-per-day/i.test(msg));
      if (attempt < maxRetries && isTransient) {
        const sec = retry ? Number(retry.match(/\d+/)?.[0]) : null;
        const delayMs = sec ? Math.min(sec, 10) * 1000 : 1500;
        await new Promise(res => setTimeout(res, delayMs));
        continue;
      }
      throw new Error(`HTTP ${r.status}: ${msg}${typeof body === 'object' && body?.error?.status ? ` (${body.error.status})` : ''}${retry}`);
    }
    return body;
  }
}

// The provider's retry time, appended to the error text as "[retry-after Ns]" (read by ai/exhaustion.ts):
// the Retry-After header (seconds or an HTTP date), or Gemini's RetryInfo.retryDelay ("37s").
export function retryHint(header: string | null | undefined, details?: unknown): string {
  let sec: number | null = null;
  if (header) sec = /^\d+$/.test(header.trim()) ? Number(header) : Number.isFinite(Date.parse(header)) ? Math.max(0, Math.round((Date.parse(header) - Date.now()) / 1000)) : null;
  if (sec === null && Array.isArray(details)) {
    const d = details.find((x: any) => typeof x?.retryDelay === 'string');
    const m = d && String(d.retryDelay).match(/^(\d+(?:\.\d+)?)s$/);
    if (m) sec = Math.ceil(Number(m[1]));
  }
  return sec !== null ? ` [retry-after ${sec}s]` : '';
}

const trimSlash = (u: string) => u.replace(/\/+$/, '');

// Recover a duplicated Markdown link pasted into older saved connections.
// Only unwrap it when both addresses match; never guess a different destination.
export function normalizeBaseUrl(value: string): string {
  let url = value.trim();
  const link = url.match(/^\[([^\]]+)\]\((https?:\/\/[^\s()]+)\)$/)
    ?? url.match(/^(https?:\/\/[^\s\[\]()]+)\]\((https?:\/\/[^\s()]+)\)?$/);
  if (link && link[1] === link[2]) url = link[2];
  if (/[\s\[\]()]/.test(url)) throw new Error('Base URL must be a plain web address, without Markdown link formatting.');
  const parsed = new URL(url);
  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('Base URL must be an HTTP(S) address without credentials, query parameters or fragments.');
  }
  return trimSlash(url);
}

export const isDecisionModel = (model: string) => /^(?:typesafe\/|~typesafe\/)?jev-(?:\d|latest|preview)/i.test(model);

// Some models (e.g. Google Gemma, which openrouter/free can route to) reject system/developer instructions with a 400.
// The request is then retried once with the instructions placed at the top of the first user message.
const NO_SYSTEM_PROMPT = /developer instruction is not enabled|system (prompt|message|instruction|role)s? (is |are )?not (supported|enabled|allowed)/i;

export async function callAi(cfg: ProviderConfig, req: AiRequest): Promise<AiResponse> {
  try {
    return await callAiOnce(cfg, req);
  } catch (e) {
    if (req.singleAttempt || !req.system || !NO_SYSTEM_PROMPT.test((e as Error).message)) throw e;
    const [first, ...rest] = req.messages;
    const merged: ChatMessage[] = first?.role === 'user'
      ? [{ role: 'user', content: `${req.system}\n\n---\n\n${first.content}` }, ...rest]
      : [{ role: 'user', content: req.system }, ...req.messages];
    const res = await callAiOnce(cfg, { ...req, system: undefined, messages: merged });
    return { ...res, note: [res.note, 'model does not accept system instructions; they were sent in the user message'].filter(Boolean).join('; ') };
  }
}

async function callAiOnce(cfg: ProviderConfig, req: AiRequest): Promise<AiResponse> {
  switch (cfg.provider_type) {
    case 'anthropic': {
      const client = new Anthropic({ apiKey: cfg.apiKey, baseURL: cfg.base_url || undefined, maxRetries: req.singleAttempt ? 0 : 1, timeout: 120_000 });
      const useTemp = req.temperature !== undefined && anthropicAcceptsTemperature(cfg.model);
      const msg = await client.messages.create({
        model: cfg.model,
        max_tokens: req.maxTokens,
        ...(req.system ? { system: req.system } : {}),
        messages: req.messages,
        ...(useTemp ? { temperature: req.temperature } : {}),
      }, { signal: req.signal }).catch((e: any) => {
        const retry = retryHint(typeof e?.headers?.get === 'function' ? e.headers.get('retry-after') : e?.headers?.['retry-after']);
        throw retry && e instanceof Error ? new Error(`${e.message}${retry}`) : e;
      });
      if (msg.stop_reason === 'refusal') throw new Error('Model declined the request (stop_reason: refusal)');
      const text = msg.content.map(b => (b.type === 'text' ? b.text : '')).join('');
      return {
        text, model: msg.model, inputTokens: msg.usage.input_tokens, outputTokens: msg.usage.output_tokens, truncated: msg.stop_reason === 'max_tokens',
        note: req.temperature !== undefined && !useTemp ? `temperature not applied: ${cfg.model} does not accept sampling parameters` : undefined,
      };
    }
    case 'gemini': {
      const base = trimSlash(cfg.base_url || 'https://generativelanguage.googleapis.com');
      const useTemp = req.temperature !== undefined && geminiAcceptsTemperature(cfg.model);
      const body = await httpJson(`${base}/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`, {
        method: 'POST',
        signal: req.signal,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': cfg.apiKey, ...cfg.extra },
        body: JSON.stringify({
          ...(req.system ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
          contents: req.messages.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
          generationConfig: {
            maxOutputTokens: req.maxTokens,
            ...(useTemp ? { temperature: req.temperature } : {}),
            ...(req.json ? { responseMimeType: 'application/json' } : {}),
            ...((req.noThinking || req.json) && /^gemini-([3-9]|\d{2,})/i.test(cfg.model)
              ? { thinkingConfig: { thinkingLevel: 'low' } }
              : (req.noThinking || req.json) && /^gemini-2\.5-flash/i.test(cfg.model)
                ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
          },
        }),
      }, 120_000, req.singleAttempt ? 0 : 1);
      const cand = body.candidates?.[0];
      if (!cand) throw new Error(`No candidates returned${body.promptFeedback?.blockReason ? ` (blocked: ${body.promptFeedback.blockReason})` : ''}`);
      const text = (cand.content?.parts ?? []).filter((p: { thought?: boolean }) => !p.thought).map((p: { text?: string }) => p.text ?? '').join('');
      if (!text.trim() && cand.finishReason !== 'MAX_TOKENS') throw new Error(`Empty reply (finishReason: ${cand.finishReason ?? 'none'})`);
      return {
        text, model: cfg.model, inputTokens: body.usageMetadata?.promptTokenCount, outputTokens: (body.usageMetadata?.candidatesTokenCount ?? 0) + (body.usageMetadata?.thoughtsTokenCount ?? 0) || undefined,
        truncated: cand.finishReason === 'MAX_TOKENS',
        note: req.temperature !== undefined && !useTemp ? `temperature not applied: ${cfg.model} does not accept sampling parameters` : undefined,
      };
    }
    case 'openai_compatible': {
      if (!cfg.base_url) throw new Error('Base URL is required for OpenAI-compatible providers');
      const base = normalizeBaseUrl(cfg.base_url);
      if (isDecisionModel(cfg.model)) throw new Error(`${cfg.model} is a structured decision model and cannot generate chat or trading analysis text. Edit this connection and set the model to typesafe/jev-router (TypeSafe's text model on OpenRouter, which runs on Jev) or another text-generation model, then Test again.`);
      const host = (() => { try { return new URL(base).hostname; } catch { return ''; } })();
      const isNvidia = /(^|\.)nvidia\.com$/i.test(host) || /nemotron/i.test(cfg.model);
      const isOpenRouter = /(^|\.)openrouter\.ai$/i.test(host);
      const isSensenova = /(^|\.)sensenova\.ai$/i.test(host);
      const send = (reasoningOff: boolean) => httpJson(`${base}/chat/completions`, {
        method: 'POST',
        signal: req.signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}`, ...cfg.extra },
        body: JSON.stringify({
          model: cfg.model,
          messages: [...(req.system ? [{ role: 'system', content: req.system }] : []), ...req.messages],
          max_tokens: req.maxTokens,
          ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
          ...(req.json && isOpenRouter ? { response_format: { type: 'json_object' }, provider: { require_parameters: true } } : {}),
          ...(reasoningOff && req.noThinking && isOpenRouter ? { reasoning: { enabled: false } } : {}),
          ...((req.noThinking || req.json) && isNvidia ? { chat_template_kwargs: { enable_thinking: false } } : {}),
          ...((req.noThinking || req.json) && isSensenova ? { enable_thinking: false } : {}),
        }),
      }, 120_000, req.singleAttempt ? 0 : 1);
      // Some OpenRouter models (the free router, for one) refuse reasoning being turned off, with HTTP 400 "Reasoning is
      // mandatory". Then the same request is sent once with reasoning left on.
      const body = await send(true).catch((e: unknown) => {
        if (req.noThinking && isOpenRouter && /Reasoning is mandatory/i.test((e as Error).message)) return send(false);
        throw e;
      });
      const choice = body.choices?.[0];
      const content = choice?.message?.content;
      const text = typeof content === 'string' ? content : Array.isArray(content) ? content.map((p: { text?: string }) => p?.text ?? '').join('') : '';
      const truncated = choice?.finish_reason === 'length';
      // A thinking model that spent all of maxTokens on reasoning has no text yet: report it as truncated so the router retries with more room.
      if (!text.trim() && !truncated) {
        const why = body.error?.message ?? choice?.error?.message ?? (choice?.finish_reason ? `finish_reason: ${choice.finish_reason}` : 'no choices');
        throw new Error(`Empty reply from ${body.model ?? cfg.model} (${String(why).slice(0, 200)})`);
      }
      return { text, model: body.model ?? cfg.model, inputTokens: body.usage?.prompt_tokens, outputTokens: body.usage?.completion_tokens, truncated };
    }
    case 'custom_http': {
      if (!cfg.base_url) throw new Error('Endpoint URL is required for custom HTTP providers');
      const prompt = [
        req.system ? `System: ${req.system}\n` : '',
        ...req.messages.map(m => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content}`),
      ].filter(Boolean).join('\n\n');
      const body = await httpJson(cfg.base_url, {
        method: 'POST',
        signal: req.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}`, 'X-API-Key': cfg.apiKey } : {}),
          ...cfg.extra,
        },
        body: JSON.stringify({
          model: cfg.model,
          prompt,
          system: req.system,
          messages: req.messages,
          max_tokens: req.maxTokens,
          temperature: req.temperature,
        }),
      }, 150_000, req.singleAttempt ? 0 : 1);
      const text = body.response ?? body.text ?? body.choices?.[0]?.message?.content ?? body.output ?? '';
      if (!text) throw new Error('Response has no "response", "text" or OpenAI-style "choices" field');
      return { text, model: cfg.model };
    }
  }
}

export async function listModels(cfg: Omit<ProviderConfig, 'model'>): Promise<string[]> {
  switch (cfg.provider_type) {
    case 'anthropic': {
      const client = new Anthropic({ apiKey: cfg.apiKey, baseURL: cfg.base_url || undefined, maxRetries: 1 });
      const ids: string[] = [];
      for await (const m of client.models.list()) ids.push(m.id);
      return ids;
    }
    case 'gemini': {
      const base = trimSlash(cfg.base_url || 'https://generativelanguage.googleapis.com');
      const body = await httpJson(`${base}/v1beta/models?pageSize=200`, { headers: { 'x-goog-api-key': cfg.apiKey, ...cfg.extra } }, 60_000, 1);
      return (body.models ?? [])
        .filter((m: { supportedGenerationMethods?: string[] }) => m.supportedGenerationMethods?.includes('generateContent'))
        .map((m: { name: string }) => m.name.replace(/^models\//, ''))
        // TTS, image, live-audio and embedding variants also accept generateContent but can't do text analysis.
        .filter((id: string) => !/(tts|image|live|audio|embedding|robotics|computer-use)/i.test(id));
    }
    case 'openai_compatible': {
      if (!cfg.base_url) throw new Error('Base URL is required');
      const body = await httpJson(`${normalizeBaseUrl(cfg.base_url)}/models`, { headers: { ...(cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {}), ...cfg.extra } }, 60_000, 1);
      const ids: string[] = (body.data ?? []).filter((m: { id: string; architecture?: { output_modalities?: string[] } }) =>
        !isDecisionModel(m.id) && (!m.architecture?.output_modalities || m.architecture.output_modalities.includes('text')),
      ).map((m: { id: string }) => m.id);
      // OpenRouter's router models first (openrouter/free picks a free model per request), then free models, then the rest.
      const rank = (id: string) => (id === 'openrouter/free' ? 0 : id === 'openrouter/auto' ? 1 : id.startsWith('openrouter/') ? 2 : id.endsWith(':free') ? 3 : 4);
      return ids.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    }
    case 'custom_http':
      return [];
  }
}

// ---- Decision models (TypeSafe Jev): typed answers instead of text ----
// OpenRouter Decisions API (POST https://openrouter.ai/api/alpha/decisions): {model, state, questions} where each
// question is {type: 'choice' | 'noul' | 'score', instructions, criteria}; the reply has `answers` keyed like the
// questions and `usage` {input_tokens, output_tokens, cost (USD)}. Only input tokens are billed; 32k-token context.
export type DecisionQuestion =
  | { type: 'choice'; instructions: string; criteria: Record<string, string | null> }
  | { type: 'noul'; instructions: string; criteria?: { true: string; false: string } }
  | { type: 'score'; instructions: string; criteria: string[] };
export interface DecisionAnswer { type: string; choice?: string; noul?: number; score?: number; confidence?: number; probabilities?: Record<string, number> }
export interface DecisionResponse { answers: Record<string, DecisionAnswer>; model: string; inputTokens: number; outputTokens: number; costUsd: number | null }

// Decision models are reached through OpenRouter (base URL https://openrouter.ai/api/v1 → /api/alpha/decisions).
export function decisionsUrl(baseUrl: string | null): string {
  if (!baseUrl) throw new Error('Base URL is required — use https://openrouter.ai/api/v1 for Jev');
  const u = new URL(normalizeBaseUrl(baseUrl));
  if (!/(^|\.)openrouter\.ai$/.test(u.hostname)) throw new Error('Jev decision models are supported through OpenRouter — set the base URL to https://openrouter.ai/api/v1');
  return `${u.origin}/api/alpha/decisions`;
}

export async function callDecisions(cfg: ProviderConfig, state: unknown, questions: Record<string, DecisionQuestion>): Promise<DecisionResponse> {
  const body = await httpJson(decisionsUrl(cfg.base_url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}`, ...cfg.extra },
    body: JSON.stringify({ model: cfg.model, state, questions }),
  });
  if (!body || typeof body.answers !== 'object' || body.answers === null) throw new Error('Decision model returned no answers');
  const missing = Object.keys(questions).filter(k => !body.answers[k]);
  if (missing.length) throw new Error(`Decision model did not answer: ${missing.join(', ')}`);
  return {
    answers: body.answers, model: String(body.model ?? cfg.model),
    inputTokens: Number(body.usage?.input_tokens ?? 0), outputTokens: Number(body.usage?.output_tokens ?? 0),
    costUsd: typeof body.usage?.cost === 'number' ? body.usage.cost : null,
  };
}
