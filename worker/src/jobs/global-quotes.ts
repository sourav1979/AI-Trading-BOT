// Global quotes (Worker cron every 15 min, and Refresh on the Global Markets tab): mapped instruments from the Data Sources panel.
// Each instrument is stored once per 15-minute slot; sources are tried in priority order and a slot already filled
// by an API source is never overwritten by a lower-ranked one (see SPECS.globalQuotes).
import type { Env } from '../env';
import { decryptString } from '../lib/crypto';
import { logOp, logSystemError } from '../lib/db';
import { sha256Hex } from '../lib/crypto';
import { BudgetExceeded, ingestRows, SPECS } from '../lib/ingest';
import { enabledSources, fetchQuote, INSTRUMENTS, Unavailable, UNSUPPORTED } from '../routes/datasources';

export const quoteSlot = (d = new Date()) => {
  const t = new Date(d);
  t.setUTCSeconds(0, 0);
  t.setUTCMinutes(t.getUTCMinutes() - (t.getUTCMinutes() % 15));
  return t.toISOString();
};

// `reasons` says, for each missing instrument, why no source gave a quote (the provider's own error text), so a run that
// writes nothing can be explained rather than shown as a bare list of missing names.
export async function ingestGlobalQuotes(env: Env): Promise<{ written: number; missing: string[]; reasons: Record<string, string> }> {
  const s = await env.DB.prepare('SELECT global_quotes_enabled FROM ingestion_settings WHERE id = 1').first<{ global_quotes_enabled: number }>();
  if (!s?.global_quotes_enabled) return { written: 0, missing: [], reasons: {} };
  const sources = await enabledSources(env);
  const ts = quoteSlot();
  const got = new Map<string, Record<string, unknown>>();
  const errors = new Map<string, string>();
  for (const src of sources) {
    const key = await decryptString(env, src.api_key_enc);
    const map = JSON.parse(src.symbol_map_json) as Record<string, string>;
    for (const inst of INSTRUMENTS) {
      if (got.has(inst) || !map[inst] || UNSUPPORTED[src.provider].includes(inst)) continue; // first (highest-priority) source that has it wins
      // A different saved key or symbol bypasses the cooldown immediately. Never edit the user's connection.
      const cacheKey = `quotes.unavailable.${await sha256Hex(`${src.id}:${src.api_key_enc}:${inst}:${map[inst]}`)}`;
      const cached = await env.DB.prepare('SELECT value_json FROM agent_state WHERE key = ?').bind(cacheKey).first<{ value_json: string }>();
      if (cached) {
        try {
          const v = JSON.parse(cached.value_json);
          if (v.until > Date.now()) { errors.set(inst, `${v.reason} (API retry after ${new Date(v.until).toISOString()}; VPS fallback active)`); continue; }
        } catch { /* invalid/expired cache is retried */ }
      }
      try {
        const q = await fetchQuote(src.provider, key, map[inst], inst);
        got.set(inst, { instrument: inst, ts, price: q.price, prev_close: q.prevClose ?? null, change_pct: Number.isFinite(q.changePct) ? q.changePct : null, source: src.provider });
      } catch (e) {
        errors.set(inst, `${src.provider}: ${(e as Error).message.slice(0, 160)}`); // try the next source
        if (e instanceof Unavailable) {
          await env.DB.prepare(`INSERT INTO agent_state (key, value_json, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`)
            .bind(cacheKey, JSON.stringify({ until: Date.now() + 6 * 3600_000, reason: errors.get(inst) }), new Date().toISOString()).run();
          await logOp(env, { table: 'agent_state', op: 'UPSERT', count: 1, status: 'SUCCESS', source: 'cron.global_quotes', reason: `${src.provider}/${inst}: unavailable symbol cooldown; use VPS quotes` });
        }
      }
    }
  }
  const missing = INSTRUMENTS.filter(i => !got.has(i));
  const reasons = Object.fromEntries(missing.map(i => [i, errors.get(i) ?? (sources.length ? 'no source maps this instrument' : 'no quote source is enabled')]));
  if (!got.size) return { written: 0, missing, reasons };
  try {
    const r = await ingestRows(env, SPECS.globalQuotes, [...got.values()], { source: 'cron.global_quotes', kind: 'live' });
    return { written: r.written, missing, reasons };
  } catch (e) {
    if (!(e instanceof BudgetExceeded)) await logSystemError(env, 'cron.global_quotes', 'ERROR', e);
    return { written: 0, missing, reasons };
  }
}
