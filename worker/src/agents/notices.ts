import type { Env } from '../env';
import { scrub, write } from '../lib/db';

// Routine agent decisions are audit entries, consolidated into the daily report.
export async function recordAgentNotice(env: Env, text: string) {
  await write(env, { table: 'coordinator_events', op: 'INSERT', source: 'coordinator.notice' },
    env.DB.prepare('INSERT INTO coordinator_events (detail) VALUES (?)').bind(scrub(env, text).slice(0, 3000)));
}
