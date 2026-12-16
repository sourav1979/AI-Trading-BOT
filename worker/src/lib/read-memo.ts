// A short-lived, per-isolate memo for D1 reads whose data changes slowly (closed 1-minute candles, daily candles).
// computeSnapshot() runs several times a minute (AI pipeline retries, Trader Neo, trade review, dashboard), and every run
// re-read the same few thousand candle rows. Entries are keyed per D1 binding, so tests with separate databases never share
// them. Live prices come from the tick Durable Object and are never memoised here. Callers must not mutate the result.
const stores = new WeakMap<object, Map<string, { at: number; value: Promise<unknown> }>>();
const MAX_ENTRIES = 64;

export function memoRead<T>(db: object, key: string, ttlMs: number, load: () => Promise<T>): Promise<T> {
  let store = stores.get(db);
  if (!store) { store = new Map(); stores.set(db, store); }
  const now = Date.now();
  const hit = store.get(key);
  if (hit && now - hit.at < ttlMs) return hit.value as Promise<T>;
  const value = load();
  store.set(key, { at: now, value });
  // A failed read is never served from the memo.
  value.catch(() => { if (store!.get(key)?.value === value) store!.delete(key); });
  for (const k of store.keys()) { if (store.size <= MAX_ENTRIES) break; store.delete(k); }
  return value;
}
