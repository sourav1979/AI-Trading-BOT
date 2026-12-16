import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/env';
import { route } from '../src/ai/router';
import { askDecision, DIRECTION_QUESTIONS } from '../src/ai/decisions';
import { callAi, callDecisions } from '../src/providers/ai';
vi.mock('../src/ai/learning-access', () => ({ sharedLearningContext: async () => ({ knowledge: { varsity_notes: 120 }, datasets: ['model_metrics'], memories: [{ kind: 'KNOWLEDGE', text: 'Gamma risk' }] }) }));
vi.mock('../src/providers/ai', () => ({ callAi: vi.fn(), callDecisions: vi.fn(), isDecisionModel: () => false }));
vi.mock('../src/routes/ai', () => ({ providerConfig: async () => ({ model: 'test', provider_type: 'custom_http', apiKey: '', extra: {} }) }));
vi.mock('../src/lib/db', () => ({ nowIso: () => new Date().toISOString(), logOp: vi.fn(), logSystemError: vi.fn() }));
vi.mock('../src/ai/exhaustion', () => ({ classify: () => null, clearExhausted: vi.fn(), markExhausted: vi.fn() }));
const provider = { id: 'p1', name: 'Test', model: 'test', daily_call_budget: null, daily_token_budget: null, exhausted_kind: null };
const env = { DB: { prepare: () => ({ all: async () => ({ results: [provider] }), first: async () => ({ temperature: 0.2 }), bind: () => ({ run: async () => ({ meta: { changes: 1 } }) }) }) } } as unknown as Env;
beforeEach(() => {
  vi.mocked(callAi).mockResolvedValue({ text: '{}', model: 'test' });
  vi.mocked(callDecisions).mockResolvedValue({ answers: {}, model: 'test', inputTokens: 0, outputTokens: 0, costUsd: 0 });
});
describe('learning reference delivery to AI providers', () => {
  it.each(['ANALYSIS', 'REFINER', 'CHAT', 'EXPLAIN', 'REVIEW'] as const)('delivers shared RAG and D1 context for %s', async purpose => {
    await route(env, 'chat', purpose, { messages: [{ role: 'user', content: 'Original task' }], maxTokens: 100 });
    const request = vi.mocked(callAi).mock.calls.at(-1)![1];
    expect(request.messages[0].content).toBe('Original task');
    expect(JSON.parse(request.messages.at(-1)!.content).sharedLearningReference).toMatchObject({ knowledge: { varsity_notes: 120 }, datasets: ['model_metrics'] });
  });
  it('adds the same reference to typed decision-model state', async () => {
    await askDecision(env, provider as Parameters<typeof askDecision>[1], { spot: 25000 }, DIRECTION_QUESTIONS);
    expect(vi.mocked(callDecisions).mock.calls.at(-1)![1]).toMatchObject({ spot: 25000, sharedLearningReference: { knowledge: { varsity_notes: 120 } } });
  });
});
