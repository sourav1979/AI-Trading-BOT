// Study notes on the stock and derivatives markets for the RAG store. Each note is our own summary, written in our own
// words, with the link to its source lesson kept in the stored text. Notes are reference material only: they never set
// a trade, a limit or a stop.
import type { Env } from '../env';
import { indexDocuments } from './rag';
import { KNOWLEDGE_NOTES } from './knowledge-notes';
import { istDate } from '../lib/market';

// Runs once a day at 00:05 IST (the cron fires every minute): reloads the notes so the store always matches the code.
// An agent_state marker stops a second run the same day.
export async function refreshKnowledgeDaily(env: Env, scheduledMs: number): Promise<{ indexed: number } | null> {
  const ist = new Date(scheduledMs + 5.5 * 3600_000);
  if (ist.getUTCHours() !== 0 || ist.getUTCMinutes() !== 5) return null;
  const day = ist.toISOString().slice(0, 10);
  const claimed = await env.DB.prepare('INSERT OR IGNORE INTO agent_state (key, value_json, updated_at) VALUES (?1, ?2, ?3)')
    .bind(`knowledge.daily.${day}`, JSON.stringify({ started: true }), new Date().toISOString()).run();
  if (!claimed.meta.changes) return null;
  return indexKnowledge(env);
}

// Writes every note as a KNOWLEDGE document. Idempotent: the id is fixed, so a rerun replaces the same rows.
export async function indexKnowledge(env: Env): Promise<{ indexed: number }> {
  const date = istDate(new Date());
  await indexDocuments(env, KNOWLEDGE_NOTES.map(note => ({
      id: `knowledge:${note.id}`,
      docType: 'KNOWLEDGE',
      date,
      symbol: note.topic,
      text: `${note.title} (${note.topic}). ${note.summary}${note.source ? ` Source: ${note.source}` : ''}`,
      outcome: null,
    })));
  return { indexed: KNOWLEDGE_NOTES.length };
}
