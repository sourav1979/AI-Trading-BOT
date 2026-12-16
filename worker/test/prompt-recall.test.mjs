// Orchestration step 4: recalled memory for AI prompts stays off unless the 'ai.prompt_recall' flag is on, and never breaks a prompt.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { recallBlockText, promptRecallBlock } from '../src/ai/prompt-recall';

vi.mock('../src/ai/rag', () => ({ retrieve: vi.fn() }));
import { retrieve } from '../src/ai/rag';

function envWithFlag(value) {
  return {
    DB: {
      prepare: () => ({
        bind: () => ({ first: async () => (value === undefined ? null : { value_json: value }) }),
      }),
    },
  };
}

const memories = [{ kind: 'CLOSED_TRADE', date: '2026-10-30', text: 'BULL_PUT_SPREAD lost on a gap down', score: 0.9 }];

beforeEach(() => { vi.mocked(retrieve).mockReset(); });

describe('recalled memory in prompts (step 4)', () => {
  it('adds nothing when the flag is off or missing, and does not query memory', async () => {
    expect(await promptRecallBlock(envWithFlag(undefined), 'refine BULLISH BUY_PE')).toBe('');
    expect(await promptRecallBlock(envWithFlag(JSON.stringify({ enabled: false })), 'refine BULLISH BUY_PE')).toBe('');
    expect(retrieve).not.toHaveBeenCalled();
  });

  it('adds the recalled setups when the flag is on', async () => {
    vi.mocked(retrieve).mockResolvedValueOnce(memories);
    const block = await promptRecallBlock(envWithFlag(JSON.stringify({ enabled: true })), 'refine BULLISH BUY_PE');
    expect(block).toContain('Recalled from memory');
    expect(block).toContain('- 2026-10-30: BULL_PUT_SPREAD lost on a gap down');
    expect(block).toContain('never to loosen a risk rule');
  });

  it('adds nothing when retrieval fails, so the prompt is unchanged', async () => {
    vi.mocked(retrieve).mockRejectedValueOnce(new Error('vectorize unavailable'));
    expect(await promptRecallBlock(envWithFlag(JSON.stringify({ enabled: true })), 'refine')).toBe('');
  });

  it('formats nothing for an empty recall', () => {
    expect(recallBlockText([])).toBe('');
  });
});
