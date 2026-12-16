import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { route } from '../src/ai/router';
import { callAi } from '../src/providers/ai';

vi.mock('../src/providers/ai', () => ({ callAi: vi.fn(), isDecisionModel: () => false }));
vi.mock('../src/routes/ai', () => ({ providerConfig: vi.fn(async () => ({ provider_type: 'custom_http', model: 'test', apiKey: '', extra: {} })) }));
vi.mock('../src/lib/db', () => ({ logOp: vi.fn(), logSystemError: vi.fn() }));
vi.mock('../src/ai/exhaustion', () => ({ classify: () => null, clearExhausted: vi.fn(), markExhausted: vi.fn() }));

const provider = { id: 'p1', name: 'Test', model: 'test', daily_call_budget: null, daily_token_budget: null, exhausted_kind: null };
const bindings: unknown[][] = [];
const env = { DB: { prepare: () => ({ all: async () => ({ results: [provider] }), first: async () => ({ temperature: 0.2 }), bind: (...values: unknown[]) => { bindings.push(values); return { run: async () => ({ meta: { changes: 1 } }) }; } }) } } as unknown as Env;
const request = { messages: [{ role: 'user' as const, content: 'Review evidence' }], maxTokens: 1800, json: true, singleAttempt: true };
beforeEach(() => { vi.resetAllMocks(); bindings.length = 0; });

describe('single-attempt advisory router', () => {
  it('repairs one truncated prediction with more output room, recording both calls', async () => {
    vi.mocked(callAi).mockResolvedValueOnce({ text: '{', model: 'test', truncated: true, outputTokens: 6000 })
      .mockResolvedValueOnce({ text: '{"action":"IRON_CONDOR"}', model: 'test', outputTokens: 1000 });
    const result = await route(env, 'analysis', 'ANALYSIS', { ...request, maxTokens: 6000, repairTruncated: true }, { only: 'p1' });
    expect(result.text).toContain('IRON_CONDOR');
    expect(callAi).toHaveBeenCalledTimes(2);
    expect(vi.mocked(callAi).mock.calls.map(c => c[1].maxTokens)).toEqual([6000, 12000]);
    expect(bindings.filter(values => values[1] === 'ANALYSIS')).toHaveLength(2);
  });
  it('stops after one output repair and does not repair a transient error', async () => {
    vi.mocked(callAi).mockResolvedValue({ text: '{', model: 'test', truncated: true });
    await expect(route(env, 'analysis', 'ANALYSIS', { ...request, repairTruncated: true }, { only: 'p1' })).rejects.toThrow('cut off');
    expect(callAi).toHaveBeenCalledTimes(2);
    vi.mocked(callAi).mockReset().mockRejectedValue(new Error('HTTP 429: requests per minute'));
    await expect(route(env, 'analysis', 'ANALYSIS', { ...request, repairTruncated: true }, { only: 'p1' })).rejects.toThrow('429');
    expect(callAi).toHaveBeenCalledTimes(1);
  });
  it('does not retry a transient provider error', async () => {
    vi.mocked(callAi).mockRejectedValue(new Error('fetch failed'));
    await expect(route(env, 'analysis', 'REVIEW', request, { only: 'p1' })).rejects.toThrow();
    expect(callAi).toHaveBeenCalledTimes(1);
  });
  it('does not double output tokens or retry a truncated reply', async () => {
    vi.mocked(callAi).mockResolvedValue({ text: '', model: 'test', truncated: true });
    await expect(route(env, 'analysis', 'REVIEW', request, { only: 'p1' })).rejects.toThrow('cut off');
    expect(callAi).toHaveBeenCalledTimes(1);
    expect(vi.mocked(callAi).mock.calls[0][1].maxTokens).toBe(1800);
  });
  it('records final truncated response usage once, without a phantom extra call', async () => {
    vi.mocked(callAi).mockResolvedValue({ text: '{', model: 'test', truncated: true, inputTokens: 17000, outputTokens: 1800 });
    await expect(route(env, 'analysis', 'REVIEW', request, { only: 'p1' })).rejects.toThrow('cut off');
    const usage = bindings.filter(values => values[1] === 'REVIEW');
    expect(usage).toHaveLength(1);
    expect(usage[0].slice(2, 4)).toEqual([17000, 1800]);
  });
  it('does not retry a failed predictor as the refiner in the same cycle', async () => {
    await expect(route(env, 'refiner', 'REFINER', request, { exclude: ['p1'] })).rejects.toThrow('No tested AI model');
    expect(callAi).not.toHaveBeenCalled();
  });
  it('does not retry invalid JSON', async () => {
    vi.mocked(callAi).mockResolvedValue({ text: 'No JSON', model: 'test' });
    await expect(route(env, 'analysis', 'REVIEW', request, { only: 'p1' })).rejects.toThrow();
    expect(callAi).toHaveBeenCalledTimes(1);
  });
});
