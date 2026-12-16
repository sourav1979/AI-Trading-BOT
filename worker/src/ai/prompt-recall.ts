// Orchestration step 4: recalled memory for AI prompts (trade agents), behind the flag 'ai.prompt_recall'. The flag is off by
// default. Turning it on is a prompt change, so it must pass the replay check on the last 60 recorded runs before it is used.
// When the flag is off, or retrieval fails, the prompt is exactly what it was before.
import type { Env } from '../env';
import { retrieve, type Memory } from './rag';

export const PROMPT_RECALL_KEY = 'ai.prompt_recall';
export const PROMPT_RECALL_TOP_K = 3;
const MAX_CHARS = 140;

// Pure: the block added to a prompt, or '' when there is nothing to add.
export function recallBlockText(memories: Memory[]): string {
  if (!memories.length) return '';
  const lines = memories.map(m => `- ${m.date ?? m.kind}: ${m.text.replace(/\s+/g, ' ').slice(0, MAX_CHARS)}`);
  return `\nRecalled from memory (similar past setups and their outcomes; use them only where the data supports it, never to loosen a risk rule):\n${lines.join('\n')}`;
}

export async function promptRecallEnabled(env: Env): Promise<boolean> {
  try {
    const r = await env.DB.prepare('SELECT value_json FROM agent_state WHERE key = ?').bind(PROMPT_RECALL_KEY).first<{ value_json: string }>();
    return !!r && JSON.parse(r.value_json)?.enabled === true;
  } catch {
    return false;
  }
}

// The block for one prompt, or '' when the flag is off or retrieval fails.
export async function promptRecallBlock(env: Env, query: string): Promise<string> {
  if (!(await promptRecallEnabled(env))) return '';
  try {
    return recallBlockText(await retrieve(env, query.slice(0, 500), PROMPT_RECALL_TOP_K));
  } catch {
    return '';
  }
}

// The exact refiner request of one run, kept so a prompt change can later be replayed on recorded runs (step 4). One row per
// run; capped in size; a failed capture never affects the run.
export const CAPTURE_MAX_CHARS = 60_000;
export async function captureRefinerInput(env: Env, runId: string, req: { system?: string; messages: { role: string; content: string }[] }): Promise<void> {
  const system = req.system ?? '';
  const messages = JSON.stringify(req.messages);
  if (system.length + messages.length > CAPTURE_MAX_CHARS * 2) return;
  await env.DB.prepare('INSERT OR REPLACE INTO ai_prompt_inputs (run_id, purpose, at, system_text, messages_json) VALUES (?, ?, ?, ?, ?)')
    .bind(runId, 'REFINER', new Date().toISOString(), system, messages).run();
}
