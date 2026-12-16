// Orchestration: the local models' consensus vote counts only after the shadow check (weight from shadow accuracy), and each
// refiner run keeps its exact input (migration 0058). Trader Neo's localVote() is unchanged.
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { consensusLocalVote, localVote } from '../src/ai/consensus';
import { captureRefinerInput } from '../src/ai/prompt-recall';

const reliableToday = { today: { reliable: true, outlook: 'BULLISH', probabilities: { bullish: 0.6, sideways: 0.2, bearish: 0.2 } } };

describe('consensus local vote (shadow gate)', () => {
  it('does not count before the shadow check passes', () => {
    expect(consensusLocalVote(reliableToday, null)).toBeNull();
    expect(consensusLocalVote(reliableToday, { eligible: false, judged: 40, correct: 30, accuracy: 0.75 })).toBeNull();
  });

  it('counts once eligible, weighted by shadow accuracy like an AI model', () => {
    const v = consensusLocalVote(reliableToday, { eligible: true, judged: 100, correct: 60, accuracy: 0.6 });
    expect(v).not.toBeNull();
    expect(v.kind).toBe('LOCAL');
    expect(v.direction).toBe('BULLISH');
    // accuracyWeight = 0.5 + (60 + 1) / (100 + 2) = 1.1
    expect(v.weight).toBe(1.1);
    expect(v.detail).toContain('shadow accuracy 60.0% over 100 calls');
  });

  it('still needs a reliable local forecast to vote', () => {
    expect(consensusLocalVote({ today: { reliable: false, outlook: 'BULLISH' } }, { eligible: true, judged: 100, correct: 60, accuracy: 0.6 })).toBeNull();
  });

  it('leaves Trader Neo\'s localVote() unchanged, so its retrain check still sees a reliable horizon', () => {
    expect(localVote(reliableToday).weight).toBe(1);
  });
});

describe('refiner input capture (migration 0058)', () => {
  const { DatabaseSync } = globalThis.process.getBuiltinModule('node:sqlite');
  const MIGRATION = readFileSync(resolve(globalThis.process.cwd(), '..', 'migrations', '0058_ai_prompt_inputs.sql'), 'utf8');

  it('stores one exact copy per run and replaces it on a repeat', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(MIGRATION);
    const env = { DB: { prepare: sql => ({ bind: (...a) => ({ run: async () => { db.prepare(sql).run(...a); return {}; } }) }) } };
    const req = { system: 'refine this', messages: [{ role: 'user', content: '{"draft":1}' }] };
    await captureRefinerInput(env, 'run-1', req);
    await captureRefinerInput(env, 'run-1', { ...req, system: 'refine this v2' });
    const row = db.prepare("SELECT system_text, messages_json FROM ai_prompt_inputs WHERE run_id = 'run-1'").get();
    expect(row.system_text).toBe('refine this v2');
    expect(JSON.parse(row.messages_json)).toEqual(req.messages);
    expect(db.prepare('SELECT COUNT(*) AS n FROM ai_prompt_inputs').get().n).toBe(1);
  });

  it('skips oversize inputs rather than storing them', async () => {
    const run = vi.fn(async () => ({}));
    const env = { DB: { prepare: () => ({ bind: () => ({ run }) }) } };
    await captureRefinerInput(env, 'run-2', { system: 'x'.repeat(130_000), messages: [] });
    expect(run).not.toHaveBeenCalled();
  });
});
