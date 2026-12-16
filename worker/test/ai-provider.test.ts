import { afterEach, describe, expect, it, vi } from 'vitest';
import { callAi, listModels, normalizeBaseUrl, type ProviderConfig } from '../src/providers/ai';
import { explainAuthError, within, TEST_TIMEOUT_MS } from '../src/routes/ai';

const cfg: ProviderConfig = { provider_type: 'openai_compatible', base_url: 'https://openrouter.ai/api/v1](https://openrouter.ai/api/v1', model: 'text-model', apiKey: 'test-key', extra: {} };
const req = { messages: [{ role: 'user' as const, content: 'Connection test' }], maxTokens: 32 };
afterEach(() => vi.unstubAllGlobals());

describe('OpenAI-compatible connections', () => {
  it('propagates cancellation without retrying a timed-out analysis request', async () => {
    const controller = new AbortController();
    const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));
    vi.stubGlobal('fetch', fetch);
    const pending = callAi(cfg, { ...req, signal: controller.signal });
    const check = expect(pending).rejects.toThrow('analysis deadline');
    controller.abort(new Error('analysis deadline'));
    await check;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('does not make a compatibility retry for a capped advisory request', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { message: 'System prompt is not supported' } }), { status: 400 }));
    vi.stubGlobal('fetch', fetch);
    await expect(callAi(cfg, { ...req, system: 'Review the evidence.', singleAttempt: true })).rejects.toThrow('System prompt');
    expect(fetch).toHaveBeenCalledTimes(1);
  });
  it('repairs identical pasted Markdown URLs and rejects ambiguous destinations', () => {
    expect(normalizeBaseUrl(cfg.base_url!)).toBe('https://openrouter.ai/api/v1');
    expect(normalizeBaseUrl('[https://example.com/v1](https://example.com/v1)')).toBe('https://example.com/v1');
    expect(() => normalizeBaseUrl('https://one.com](https://two.com')).toThrow();
    expect(() => normalizeBaseUrl('https://user:password@example.com')).toThrow();
  });
  it('sends the request to the corrected path', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: 'OK' } }] }));
    vi.stubGlobal('fetch', fetch);
    expect((await callAi(cfg, req)).text).toBe('OK');
    expect(fetch.mock.calls[0][0]).toBe('https://openrouter.ai/api/v1/chat/completions');
  });
  it('requests JSON-capable routing and disables optional reasoning only for OpenRouter', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: '{}' } }] }));
    vi.stubGlobal('fetch', fetch);
    await callAi(cfg, { ...req, json: true, noThinking: true });
    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.provider).toEqual({ require_parameters: true });
    expect(body.reasoning).toEqual({ enabled: false });
    fetch.mockResolvedValue(Response.json({ choices: [{ message: { content: '{}' } }] }));
    await callAi({ ...cfg, base_url: 'https://example.com/v1' }, { ...req, json: true, noThinking: true });
    const other = JSON.parse(fetch.mock.calls[1][1].body);
    expect(other.response_format).toBeUndefined();
    expect(other.reasoning).toBeUndefined();
  });
  it('rejects JEV before sending an incompatible chat request', async () => {
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    await expect(callAi({ ...cfg, model: 'typesafe/jev-1.13' }, req)).rejects.toThrow('structured decision model');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('offers text models and excludes decision models', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: [
      { id: 'typesafe/jev-1.13' }, { id: 'text-model', architecture: { output_modalities: ['text'] } },
      { id: 'other-decision', architecture: { output_modalities: ['decision'] } }, { id: 'typesafe/jev-router' },
    ] })));
    expect(await listModels(cfg)).toEqual(['text-model', 'typesafe/jev-router']);
  });
  it('does not pass empty provider replies', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ choices: [] })));
    await expect(callAi(cfg, req)).rejects.toThrow('Empty reply');
  });
  it('reports a reasoning-only reply cut off at maxTokens as truncated so the router can retry with more room', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: null, reasoning: '...' }, finish_reason: 'length' }] })));
    const res = await callAi(cfg, req);
    expect(res.truncated).toBe(true);
    expect(res.text).toBe('');
  });

  it('explains 429 rate limit and free tier quota in explainAuthError', () => {
    const row: any = { model: 'gemini-3.8-flash', name: 'Gemeni Ai', provider_type: 'gemini' };
    const explanation = explainAuthError(row, 'Error: HTTP 429: You exceeded your current quota, please check your plan and billing details.');
    expect(explanation).toContain('rate limit reached');
    expect(explanation).toContain('5 requests per minute');
  });
  it('explains a permanent AnyRouter free-trial 403', () => {
    const row: any = { model: 'google/gemma-4-31b', name: 'anyrouter', provider_type: 'openai_compatible' };
    const explanation = explainAuthError(row, 'HTTP 403: You have used your 5 Free-plan trial requests. Free models such as "google/gemma-4-31b" need the Go plan.');
    expect(explanation).toContain('used its free-plan trial requests');
    expect(explanation).toContain('another tested connection');
  });
  it('explains HTTP 402 insufficient credits in explainAuthError', () => {
    const row: any = { model: 'typesafe/jev-1.13', name: 'JEV', provider_type: 'openai_compatible' };
    const explanation = explainAuthError(row, 'HTTP 402: Insufficient credits. This account never purchased credits. Make sure your key is on the correct account or org, and if so, purchase more at https://openrouter.ai/settings/credits');
    expect(explanation).toContain('requires purchased credits');
    expect(explanation).toContain('openrouter.ai/settings/credits');
  });
});

describe('Gemini connections and transient error handling', () => {
  const geminiCfg: ProviderConfig = { provider_type: 'gemini', base_url: null, model: 'gemini-3.8-flash', apiKey: 'test-key', extra: {} };

  it('uses supported low thinking for Gemini 3 tests and JSON requests', async () => {
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(Response.json({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] })));
    vi.stubGlobal('fetch', fetch);
    for (const options of [{ noThinking: true }, { json: true }]) {
      await callAi(geminiCfg, { ...req, ...options });
      expect(JSON.parse(fetch.mock.calls.at(-1)![1].body).generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'low' });
    }
    await callAi({ ...geminiCfg, model: 'gemini-2.5-flash' }, { ...req, noThinking: true });
    expect(JSON.parse(fetch.mock.calls.at(-1)![1].body).generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
  });

  it('allows a response beyond 30 seconds and cancels at the test deadline', async () => {
    vi.useFakeTimers();
    try {
      const slow = within(() => new Promise(resolve => setTimeout(() => resolve('OK'), 31_000)), TEST_TIMEOUT_MS);
      await vi.advanceTimersByTimeAsync(31_000);
      await expect(slow).resolves.toBe('OK');
      let signal: AbortSignal | undefined;
      const hung = within(s => { signal = s; return new Promise(() => {}); }, TEST_TIMEOUT_MS);
      const check = expect(hung).rejects.toThrow('no answer within 120 s');
      await vi.advanceTimersByTimeAsync(TEST_TIMEOUT_MS);
      await check;
      expect(signal?.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('retries when Gemini experiences transient 503 high demand', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 503, message: 'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.', status: 'UNAVAILABLE' } }), { status: 503 }))
      .mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] }));
    vi.stubGlobal('fetch', fetch);
    const res = await callAi(geminiCfg, req);
    expect(res.text).toBe('OK');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not retry 503 on singleAttempt capped requests', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: 503, message: 'high demand', status: 'UNAVAILABLE' } }), { status: 503 }));
    vi.stubGlobal('fetch', fetch);
    await expect(callAi(geminiCfg, { ...req, singleAttempt: true })).rejects.toThrow('HTTP 503');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('explains 503 high demand in explainAuthError', () => {
    const row: any = { model: 'gemini-3.8-flash', name: 'Gemeni Ai', provider_type: 'gemini' };
    const explanation = explainAuthError(row, 'HTTP 503: This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later. (UNAVAILABLE).');
    expect(explanation).toContain('experiencing high demand or temporary downtime');
    expect(explanation).toContain('gemini-3.8-flash');
  });
});

