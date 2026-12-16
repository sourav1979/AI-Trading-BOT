import { describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } }));
vi.mock('../src/jobs/data-sync', () => ({ getSyncStatus: vi.fn(), saveRun: vi.fn(), syncAllData: vi.fn() }));
import { DataSync } from '../src/jobs/data-sync-do';
import { getSyncStatus, saveRun, syncAllData } from '../src/jobs/data-sync';

function context() {
  const data = new Map();
  let alarm = null;
  const ctx = { blockConcurrencyWhile: fn => fn(), storage: {
    get: async key => data.get(key), put: async (key, value) => data.set(key, value),
    getAlarm: async () => alarm, setAlarm: vi.fn(async value => { alarm = value; }),
  } };
  return { ctx, data, resetAlarm: () => { alarm = null; } };
}
describe('persistent data sync runner', () => {
  it('queues an alarm before returning and rejects a simultaneous second start', async () => {
    const { ctx, data } = context();
    const runner = new DataSync(ctx, {});
    expect(await runner.start('MANUAL')).toEqual({ started: true });
    expect(ctx.storage.setAlarm).toHaveBeenCalledTimes(1);
    expect(data.get('run').status).toBe('RUNNING');
    expect(await runner.start('MANUAL')).toEqual({ started: false });
  });
  it('resumes the exact saved run after a request ends or the object restarts', async () => {
    const { ctx, data, resetAlarm } = context();
    const first = new DataSync(ctx, {});
    await first.start('MANUAL');
    const job = data.get('run');
    const checkpoint = { ...job, steps: [{ step: 'News feeds', ok: true, detail: 'stored' }] };
    vi.mocked(getSyncStatus).mockResolvedValueOnce(checkpoint);
    vi.mocked(syncAllData).mockImplementationOnce(async (_env, _trigger, resume) => ({ ...resume, status: 'DONE' }));
    resetAlarm();
    const restarted = new DataSync(ctx, {});
    await restarted.alarm();
    expect(syncAllData.mock.calls.at(-1)[2]).toBe(checkpoint);
    expect(data.get('run').status).toBe('DONE');
  });
});
