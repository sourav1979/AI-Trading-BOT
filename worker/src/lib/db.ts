// Every D1 write goes through `write()`, which records the outcome in db_operation_logs (spec §5).
import type { Env } from '../env';

export type OpType = 'INSERT' | 'UPDATE' | 'UPSERT' | 'BATCH' | 'DELETE';

const SECRET_KEYS: (keyof Env)[] = ['MASTER_ENC_KEY', 'ADMIN_PASSWORD_HASH', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET', 'INGEST_HMAC_SECRET', 'PREDICTOR_HMAC_SECRET'];

export function scrub(env: Env, text: string): string {
  let out = text;
  for (const k of SECRET_KEYS) {
    const v = env[k];
    if (typeof v === 'string' && v.length >= 6) out = out.split(v).join(`<${String(k)}>`);
  }
  // Common credential shapes that may appear in upstream error messages.
  return out
    .replace(/(sk-ant-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, '$1…')
    .replace(/(AIza[0-9A-Za-z_-]{4})[0-9A-Za-z_-]+/g, '$1…')
    .replace(/(bot\d+:)[A-Za-z0-9_-]+/g, '$1…')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, '$1…');
}

export function errorDetail(env: Env, err: unknown): string {
  const e = err as { message?: string; stack?: string; cause?: unknown };
  const parts = [e?.stack || e?.message || String(err)];
  if (e?.cause) parts.push(`cause: ${String((e.cause as Error)?.message ?? e.cause)}`);
  return scrub(env, parts.join('\n')).slice(0, 8000);
}

export async function logOp(
  env: Env,
  entry: { table: string; op: OpType; count: number; status: 'SUCCESS' | 'FAILED'; source: string; reason?: string },
): Promise<void> {
  try {
    await env.DB.prepare(
      'INSERT INTO db_operation_logs (target_table, operation_type, record_count, status, source, detailed_reason) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(entry.table, entry.op, entry.count, entry.status, entry.source, entry.reason ?? null).run();
  } catch (e) {
    console.error('db_operation_logs insert failed', e);
  }
}

// Transient D1 failures Cloudflare documents as safe to retry ("Network connection lost", object reset, overload).
export const isD1Transient = (err: unknown) =>
  /network connection lost|reset because its code was updated|storage caused object to be reset|overloaded|internal error in D1|timed out/i.test(
    String((err as Error)?.message ?? err)
  );

export async function d1Retry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i >= attempts || !isD1Transient(err)) throw err;
      await new Promise(r => setTimeout(r, 200 * 2 ** (i - 1) + Math.random() * 200));
    }
  }
}

export async function batchWithRetry(env: Env, statements: D1PreparedStatement[], attempts = 3): Promise<D1Result[]> {
  return d1Retry(() => env.DB.batch(statements), attempts);
}

// Runs one or more statements atomically (D1 batch) and logs the result. Re-throws on failure.
export async function write(
  env: Env,
  meta: { table: string; op: OpType; source: string },
  statements: D1PreparedStatement | D1PreparedStatement[],
): Promise<D1Result[]> {
  const list = Array.isArray(statements) ? statements : [statements];
  try {
    const results = await batchWithRetry(env, list);
    const count = results.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
    await logOp(env, { ...meta, count, status: 'SUCCESS' });
    return results;
  } catch (err) {
    await logOp(env, { ...meta, count: 0, status: 'FAILED', reason: errorDetail(env, err) });
    throw err;
  }
}

export async function logSystemError(env: Env, component: string, severity: 'INFO' | 'WARN' | 'ERROR' | 'CRITICAL', err: unknown, context?: unknown) {
  try {
    const e = err as Error;
    await env.DB.prepare('INSERT INTO system_error_logs (component, severity, message, stack, context_json) VALUES (?, ?, ?, ?, ?)')
      .bind(component, severity, scrub(env, e?.message ?? String(err)).slice(0, 2000), e?.stack ? scrub(env, e.stack).slice(0, 8000) : null, context ? scrub(env, JSON.stringify(context)).slice(0, 4000) : null)
      .run();
  } catch (inner) {
    console.error('system_error_logs insert failed', inner);
  }
}

export const nowIso = () => new Date().toISOString();
export const plusMinutes = (min: number) => new Date(Date.now() + min * 60_000).toISOString();

// Parses a JSON request body; a missing or malformed body becomes an empty object.
export async function readJson<T extends object>(req: { json: <J>() => Promise<J> }): Promise<Partial<T>> {
  try {
    return ((await req.json<T>()) ?? {}) as Partial<T>;
  } catch {
    return {};
  }
}
