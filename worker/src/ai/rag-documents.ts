// Builds the RAG documents for closed trades and for the daily global-markets and MCP context. The text is what the AI
// reads back when it retrieves a similar setup, so it states facts only: legs, prices, P&L, outcome and exit reason.
import type { Env } from '../env';
import { indexDocument, indexDocumentSafe, type RagDocument } from './rag';
import { latestQuotesSql } from '../lib/market-reads';

// IST calendar day helpers, local so that trades.ts can import this module without an import cycle.
const IST_OFFSET_MS = (5 * 60 + 30) * 60_000;
const istDay = (iso: string) => new Date(Date.parse(iso) + IST_OFFSET_MS).toISOString().slice(0, 10);
export const istDayStart = (day: string) => new Date(Date.parse(`${day}T00:00:00+05:30`)).toISOString();
export const istDayEnd = (day: string) => new Date(Date.parse(`${day}T00:00:00+05:30`) + 86_400_000).toISOString();

export interface ClosedTradeFacts {
  id: string; venue: string; trade_type: string; action: string;
  legs: { side: string; option_type: string; strike: number; entry: number; exit?: number }[];
  lots: number; lot_size: number; entry_net: number | null; exit_net: number | null;
  pnl: number; charges: number; margin_used: number | null; result: string; exit_reason: string;
  opened_at: string; closed_at: string;
}

const r1 = (v: number) => Math.round(v * 10) / 10;

// One closed trade: what was traded, what it returned on its margin, and how it ended.
export function tradeDocument(t: ClosedTradeFacts): RagDocument {
  const legs = t.legs.map(l => `${l.side} ${l.strike}${l.option_type} entry ${l.entry} exit ${l.exit ?? '-'}`).join(' / ');
  const roi = t.margin_used ? `, return ${r1((t.pnl / t.margin_used) * 100)}% on ₹${Math.round(t.margin_used)} margin` : '';
  const minutes = Math.max(0, Math.round((Date.parse(t.closed_at) - Date.parse(t.opened_at)) / 60_000));
  const text = `${t.venue} ${t.trade_type} ${t.action} on NIFTY: ${legs}. ${t.lots} lots of ${t.lot_size}. ` +
    `Net entry ${t.entry_net ?? '-'}, net exit ${t.exit_net ?? '-'}. P&L ₹${Math.round(t.pnl)} after ₹${Math.round(t.charges)} charges (${t.result})${roi}. ` +
    `Exit: ${t.exit_reason.replace(/_/g, ' ')}. Held ${minutes} min, opened ${t.opened_at}.`;
  return { id: `trade:${t.id}`, docType: 'CLOSED_TRADE', date: istDay(t.closed_at), symbol: 'NIFTY', text, outcome: t.result };
}

// One day's global markets: the latest quote for each instrument on that IST day, with its change.
export function macroDocument(date: string, quotes: { instrument: string; price: number; change_pct: number | null }[]): RagDocument | null {
  if (!quotes.length) return null;
  const parts = quotes.map(q => `${q.instrument} ${q.price}${q.change_pct === null ? '' : ` (${q.change_pct >= 0 ? '+' : ''}${r1(q.change_pct)}%)`}`);
  return { id: `macro:${date}`, docType: 'GLOBAL_MARKETS', date, symbol: 'MACRO', text: `Global markets on ${date}: ${parts.join(', ')}.`, outcome: null };
}

// One day's MCP reads, each cut to a short excerpt so the record stays small.
export function mcpDocument(date: string, snapshots: { job_id: string; payload_json: string }[]): RagDocument | null {
  if (!snapshots.length) return null;
  const parts = snapshots.map(s => `${s.job_id}: ${s.payload_json.replace(/\s+/g, ' ').slice(0, 240)}`);
  return { id: `mcp:${date}`, docType: 'MCP_SNAPSHOT', date, symbol: 'MACRO', text: `MCP data on ${date}. ${parts.join(' | ')}`, outcome: null };
}

// Institutional memory for trade reviews & decisions: stored in RAG/Vectorize for AI agents & models to learn.
export function reviewDocument(r: { id: number | string; trade_id: string; decision: string; reason: string; applied_json?: string; at: string; model?: string }): RagDocument {
  const parts = [
    `AI Trade Review [Trade ${r.trade_id}]: Decision ${r.decision}`,
    r.model ? `Model: ${r.model}` : null,
    `Reason: ${r.reason}`,
    r.applied_json && r.applied_json !== '{}' ? `Applied adjustments: ${r.applied_json}` : null,
    `Review time: ${r.at}`,
    `Institutional memory for trade execution, risk adjustments, and local/cloud prediction models.`
  ].filter(Boolean);
  return {
    id: `review:${r.id}`,
    docType: 'AGENT_MEMORY',
    date: istDay(r.at),
    symbol: 'NIFTY',
    text: parts.join(' | ').slice(0, 1200),
    outcome: r.decision,
  };
}

// End of day: index that day's global markets and MCP reads. Runs after the reflection, so a failure never stops the EOD job.
export async function indexDailyContext(env: Env, date: string) {
  const start = istDayStart(date), end = istDayEnd(date);
  const quotes = (await env.DB.prepare(latestQuotesSql('q.instrument, q.price, q.change_pct', true)).bind(start, end).all<{ instrument: string; price: number; change_pct: number | null }>()).results;
  const snapshots = (await env.DB.prepare('SELECT job_id, payload_json FROM mcp_snapshots WHERE fetched_at >= ? AND fetched_at < ? ORDER BY fetched_at DESC LIMIT 5')
    .bind(start, end).all<{ job_id: string; payload_json: string }>()).results;
  const macro = macroDocument(date, quotes);
  const mcp = mcpDocument(date, snapshots);
  if (macro) await indexDocumentSafe(env, macro);
  if (mcp) await indexDocumentSafe(env, mcp);
}

// Backfill for what closed or ended before the RAG store existed: every closed trade, and the daily context for the
// last `days` IST days. Ids are fixed, so running it again only overwrites the same rows.
export async function backfillRagDocuments(env: Env, days = 7) {
  const trades = (await env.DB.prepare(`SELECT id, venue, trade_type, action, legs_json, lots, lot_size, entry_net, exit_net, pnl, charges,
      margin_used, result, exit_reason, opened_at, closed_at FROM paper_trades WHERE status = 'CLOSED' AND pnl IS NOT NULL`)
    .all<Omit<ClosedTradeFacts, 'legs'> & { legs_json: string }>()).results;
  let closedTrades = 0, failedTrades = 0;
  for (const { legs_json, ...t } of trades) {
    try {
      await indexDocument(env, tradeDocument({ ...t, legs: JSON.parse(legs_json) }));
      closedTrades++;
    } catch {
      failedTrades++;
    }
  }
  for (let i = 0; i < days; i++) await indexDailyContext(env, istDay(new Date(Date.now() - i * 86_400_000).toISOString()));
  await indexTradeReviewsBacklog(env).catch(() => null);
  return { closedTrades, failedTrades, days };
}

// Indexes historical or unindexed trade monitoring decisions into RAG & Vector DB
export async function indexTradeReviewsBacklog(env: Env, limit = 50) {
  const unindexed = (await env.DB.prepare(`
    SELECT r.id, r.trade_id, r.at, r.decision, r.reason, r.applied_json, p.name AS model
    FROM trade_reviews r
    LEFT JOIN ai_providers p ON p.id = r.provider_id
    WHERE NOT EXISTS (SELECT 1 FROM rag_documents d WHERE d.id = 'review:' || r.id)
    ORDER BY r.id DESC LIMIT ?
  `).bind(limit).all<{ id: number; trade_id: string; at: string; decision: string; reason: string; applied_json: string; model: string | null }>()).results;

  let indexed = 0;
  for (const rev of unindexed) {
    await indexDocumentSafe(env, reviewDocument({
      id: rev.id,
      trade_id: rev.trade_id,
      decision: rev.decision,
      reason: rev.reason ?? '',
      applied_json: rev.applied_json ?? '',
      at: rev.at,
      model: rev.model ?? undefined,
    }));
    indexed++;
  }
  return { indexed };
}
