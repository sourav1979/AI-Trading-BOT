import { afterEach, describe, expect, it, vi } from 'vitest';
import { withDeadline } from '../src/ai/pipeline';

afterEach(() => { vi.useRealTimers(); });

describe('withDeadline (one AI call cannot stall a run)', () => {
  it('aborts the underlying request when its deadline expires', async () => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const pending = withDeadline(requestSignal => {
      signal = requestSignal;
      return new Promise<string>((resolve, reject) => requestSignal.addEventListener('abort', () => reject(requestSignal.reason), { once: true }));
    }, 'slow model', 1000);
    const check = expect(pending).rejects.toThrow('slow model: no answer within 1 s');
    await vi.advanceTimersByTimeAsync(1000);
    await check;
    expect(signal?.aborted).toBe(true);
  });

  it('passes through an answer that arrives in time', async () => {
    await expect(withDeadline(Promise.resolve('ok'), 'model', 1000)).resolves.toBe('ok');
  });

  it('passes through the original error when the call fails in time', async () => {
    await expect(withDeadline(Promise.reject(new Error('HTTP 502')), 'model', 1000)).rejects.toThrow('HTTP 502');
  });

  it('rejects with the model name once the deadline passes', async () => {
    vi.useFakeTimers();
    const hung = new Promise<string>(() => {});
    const pending = withDeadline(hung, 'Gemini', 120_000);
    const check = expect(pending).rejects.toThrow('Gemini: no answer within 120 s');
    await vi.advanceTimersByTimeAsync(120_000);
    await check;
  });
});
