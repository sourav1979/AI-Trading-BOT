import { afterEach, describe, expect, it, vi } from 'vitest';
import { callDecisions, decisionsUrl, type ProviderConfig } from '../src/providers/ai';
import { decisionDirection, DIRECTION_QUESTIONS, EDGE_LEVELS, TRADE_QUESTIONS } from '../src/ai/decisions';
import { classify } from '../src/ai/exhaustion';

const cfg: ProviderConfig = { provider_type: 'openai_compatible', base_url: 'https://openrouter.ai/api/v1', model: 'typesafe/jev-1.13', apiKey: 'k', extra: {} };
afterEach(() => vi.unstubAllGlobals());

// Shape of OpenRouter's documented Decisions API response.
const reply = {
  answers: { direction: { type: 'choice', choice: 'BEARISH', confidence: 0.71, probabilities: { BULLISH: 0.1, BEARISH: 0.78, NEUTRAL: 0.12 } }, stand_aside: { type: 'choice', choice: 'WAIT', confidence: 0.6 } },
  id: 'gen-dec-1', model: 'typesafe/jev-1.13-20260917', provider: 'TypeSafe', usage: { cost: 0.00002, input_tokens: 476, output_tokens: 70 },
};

describe('decision models (Jev via the OpenRouter Decisions API)', () => {
  it('posts {model, state, questions} to /api/alpha/decisions and reads answers and usage', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(reply));
    vi.stubGlobal('fetch', fetch);
    const r = await callDecisions(cfg, { spot: 25000 }, DIRECTION_QUESTIONS);
    expect(fetch.mock.calls[0][0]).toBe('https://openrouter.ai/api/alpha/decisions');
    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(body).toEqual({ model: 'typesafe/jev-1.13', state: { spot: 25000 }, questions: DIRECTION_QUESTIONS });
    expect(fetch.mock.calls[0][1].headers.Authorization).toBe('Bearer k');
    expect(r).toMatchObject({ inputTokens: 476, outputTokens: 70, costUsd: 0.00002, model: 'typesafe/jev-1.13-20260917' });
    expect(decisionDirection(r)).toBe('BEARISH');
  });

  it('rejects a reply that skips a question and maps 402 to credit exhaustion', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ answers: {}, usage: { input_tokens: 1, output_tokens: 0 } })));
    await expect(callDecisions(cfg, {}, DIRECTION_QUESTIONS)).rejects.toThrow('did not answer: direction');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: { code: 402, message: 'Insufficient credits. Add more using https://openrouter.ai/credits' } }, { status: 402 })));
    const err = await callDecisions(cfg, {}, DIRECTION_QUESTIONS).then(() => '', e => (e as Error).message);
    expect(classify(err)).toBe('CREDITS');
  });

  it('only works through OpenRouter', () => {
    expect(decisionsUrl('https://openrouter.ai/api/v1/')).toBe('https://openrouter.ai/api/alpha/decisions');
    expect(() => decisionsUrl('https://api.example.com/v1')).toThrow('OpenRouter');
    expect(() => decisionsUrl(null)).toThrow();
  });

  it('asks well-formed questions', () => {
    const d = DIRECTION_QUESTIONS.direction;
    expect(d.type === 'choice' && Object.keys(d.criteria)).toEqual(['BULLISH', 'BEARISH', 'NEUTRAL']);
    const e = TRADE_QUESTIONS.edge;
    expect(e.type === 'score' && e.criteria).toEqual(EDGE_LEVELS);
    const t = TRADE_QUESTIONS.take_trade;
    expect(t.type === 'noul' && Object.keys(t.criteria ?? {})).toEqual(['true', 'false']);
  });
});
