import { describe, expect, it } from 'vitest';
import { KNOWLEDGE_NOTES } from '../src/ai/knowledge-notes';

describe('knowledge notes', () => {
  it('have unique ids, summaries with no links or copied site text, and sources only on Varsity lesson URLs', () => {
    const ids = KNOWLEDGE_NOTES.map(n => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const n of KNOWLEDGE_NOTES) {
      expect(`${n.title} ${n.topic} ${n.summary}`).not.toMatch(/https?:\/\/|www\.|\.com/i);
      if (n.source) expect(n.source).toMatch(/^https:\/\/zerodha\.com\/varsity\//);
    }
  });

  it('keep every note short enough to retrieve as one memory', () => {
    for (const n of KNOWLEDGE_NOTES) expect(n.summary.length).toBeLessThan(800);
  });
});
