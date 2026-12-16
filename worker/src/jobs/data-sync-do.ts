import { DurableObject } from 'cloudflare:workers';
import type { Env } from '../env';
import { getSyncStatus, saveRun, syncAllData, type SyncRun } from './data-sync';

// Alarms have their own lifetime, independent of the HTTP request's 30-second waitUntil grace.
export class DataSync extends DurableObject<Env> {
  private running = false;
  async start(trigger: SyncRun['trigger']) {
    return this.ctx.blockConcurrencyWhile(async () => {
      const active = await this.ctx.storage.get<SyncRun>('run');
      if (active?.status === 'RUNNING') {
        if (!this.running && await this.ctx.storage.getAlarm() === null) {
          await this.ctx.storage.setAlarm(Date.now() + 100);
          return { started: true };
        }
        return { started: false };
      }
      const now = new Date().toISOString();
      const run: SyncRun = { trigger, startedAt: now, updatedAt: now, finishedAt: null, status: 'RUNNING', steps: [] };
      await this.ctx.storage.put('run', run);
      await this.ctx.storage.setAlarm(Date.now() + 100);
      await saveRun(this.env, run);
      return { started: true };
    });
  }

  async alarm() {
    const job = await this.ctx.storage.get<SyncRun>('run');
    if (!job || job.status !== 'RUNNING') return;
    const last = await getSyncStatus(this.env);
    const run = last?.startedAt === job.startedAt ? last : job;
    // Each completed step is checkpointed in D1. Alarm retries resume at the next step.
    this.running = true;
    try {
      const completed = await syncAllData(this.env, job.trigger, run);
      await this.ctx.storage.put('run', completed);
    } finally { this.running = false; }
  }
}

export async function startDataSync(env: Env, trigger: SyncRun['trigger']) {
  return env.SYNC.get(env.SYNC.idFromName('data-sync')).start(trigger);
}
