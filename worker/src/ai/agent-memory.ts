// Agent memory: each agent recalls from the shared RAG store (closed trades, global markets, MCP) plus its own past
// lessons, and writes back what it learned. An agent never recalls another agent's lessons.
import type { Env } from '../env';
import { indexDocumentSafe, retrieve, type Memory, type RagDocument } from './rag';
import { istDayEnd, istDayStart } from './rag-documents';

const SHARED_KINDS: Memory['kind'][] = ['CLOSED_TRADE', 'GLOBAL_MARKETS', 'MCP_SNAPSHOT', 'KNOWLEDGE'];

// What an agent recalls for a situation: relevant market memory and its own lessons, never another agent's.
export async function recallForAgent(env: Env, agent: string, situation: string, topK = 4): Promise<Memory[]> {
  const memories = await retrieve(env, `${agent.replace(/_/g, ' ')}: ${situation}`, topK * 2);
  return memories.filter(m => SHARED_KINDS.includes(m.kind) || (m.kind === 'AGENT_MEMORY' && m.agent === agent)).slice(0, topK);
}

// Memory lines for a prompt, one per recalled item.
export function memoryLines(memories: Memory[]): string[] {
  return memories.map(m => `[${m.kind} ${m.date?.slice(0, 10) ?? ''}${m.outcome ? ` ${m.outcome}` : ''}] ${m.text}`);
}

// A lesson an agent wrote on a given IST day, from one source (e.g. the ROI self-review or the daily trust record).
export function lessonDocument(agent: string, date: string, source: string, text: string): RagDocument {
  return { id: `lesson:${agent}:${date}:${source}`, docType: 'AGENT_MEMORY', date, symbol: agent, text, outcome: null };
}

export function rememberLesson(env: Env, agent: string, date: string, source: string, text: string) {
  return indexDocumentSafe(env, lessonDocument(agent, date, source, text));
}

// The agent's trust and lifecycle on a day, recorded at end of day so the agent can recall how it has been doing.
export function dayRecordDocument(agent: string, date: string, text: string): RagDocument {
  return { id: `agent-day:${agent}:${date}`, docType: 'AGENT_MEMORY', date, symbol: agent, text, outcome: null };
}

// End of day: one record per agent with its trust, version, state and any lifecycle events that day.
export async function indexAgentDays(env: Env, date: string) {
  const start = istDayStart(date), end = istDayEnd(date);
  const cards = (await env.DB.prepare('SELECT agent, trust_score, generation, state, rewards, punishments FROM agent_scorecards')
    .all<{ agent: string; trust_score: number; generation: number; state: string; rewards: number; punishments: number }>()).results;
  const events = (await env.DB.prepare('SELECT agent, event, trust_before, trust_after FROM agent_lifecycle WHERE at >= ? AND at < ? ORDER BY at')
    .bind(start, end).all<{ agent: string; event: string; trust_before: number; trust_after: number }>()).results;
  for (const c of cards) {
    const mine = events.filter(e => e.agent === c.agent).map(e => `${e.event} ${e.trust_before}→${e.trust_after}`);
    const text = `${c.agent} on ${date}: trust ${c.trust_score}, version ${c.generation}, ${c.state}, ${c.rewards} rewards, ${c.punishments} punishments.` +
      (mine.length ? ` Lifecycle: ${mine.join(', ')}.` : '');
    await indexDocumentSafe(env, dayRecordDocument(c.agent, date, text));
  }
}
