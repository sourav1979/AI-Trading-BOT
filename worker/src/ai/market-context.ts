// Extra market context for the AI prompt: the NSE F&O session status, the economic calendar (atb-calendar) and the latest scheduled MCP
// snapshots (PCR, max pain, FII/DII). Read-only, small, and only recent data — stale snapshots are left out
// rather than shown as current.
import type { Env } from '../env';
import { marketStatus } from '../lib/market';

// The F&O session rule and where today stands in it (open/closed, holiday, next open).
export async function marketSession(env: Env) {
  const s = await marketStatus(env);
  return { rule: s.text, state: s.state, istTime: s.istTime, holiday: s.holiday, closesAt: s.closesAt, nextOpen: s.nextOpen };
}

const MCP_MAX_AGE_H: Record<string, number> = { market_15m: 6, daily_evening: 72 };   // FII/DII spans a weekend
const PAYLOAD_CHARS = 1200;

export interface CalendarLine { time_ist: string; country: string | null; importance: string; title: string; actual: string | null; forecast: string | null; previous: string | null }

const istStamp = (iso: string) => new Date(Date.parse(iso) + 5.5 * 3600_000).toISOString().slice(0, 16).replace('T', ' ');

// High-impact events from 12 h ago to 48 h ahead, plus medium-impact Indian (INR) events in the same window.
export async function economicCalendar(env: Env): Promise<CalendarLine[]> {
  const rows = await env.DB.prepare(`SELECT event_time, country, importance, title, actual, forecast, previous FROM macro_calendar_events
    WHERE event_time BETWEEN ? AND ? AND (importance = 'high' OR (importance = 'medium' AND country = 'INR')) ORDER BY event_time LIMIT 40`)
    .bind(new Date(Date.now() - 12 * 3600_000).toISOString(), new Date(Date.now() + 48 * 3600_000).toISOString())
    .all<{ event_time: string; country: string | null; importance: string; title: string; actual: string | null; forecast: string | null; previous: string | null }>();
  return rows.results.map(r => ({ time_ist: istStamp(r.event_time), country: r.country, importance: r.importance, title: r.title, actual: r.actual, forecast: r.forecast, previous: r.previous }));
}

// Latest stored payload per enabled MCP snapshot job, if recent enough for its schedule.
export async function mcpSnapshots(env: Env): Promise<Record<string, { fetched_at_ist: string; data: string }>> {
  const rows = await env.DB.prepare(`SELECT j.id, j.schedule, s.fetched_at, s.payload_json FROM mcp_snapshot_jobs j
    JOIN mcp_snapshots s ON s.job_id = j.id AND s.bucket = (SELECT MAX(bucket) FROM mcp_snapshots WHERE job_id = j.id)
    WHERE j.enabled = 1`).all<{ id: string; schedule: string; fetched_at: string; payload_json: string }>();
  const out: Record<string, { fetched_at_ist: string; data: string }> = {};
  for (const r of rows.results) {
    // A newly fetched fallback may contain a prior-session chain. Its data timestamp controls freshness.
    let asOf = r.fetched_at;
    try { const payload = JSON.parse(r.payload_json); if (payload.source === 'broker_option_chain') asOf = payload.as_of; } catch { /* normal MCP payload */ }
    const ageH = (Date.now() - Date.parse(asOf)) / 3600_000;
    if (!(ageH <= (MCP_MAX_AGE_H[r.schedule] ?? 6))) continue;
    out[r.id] = { fetched_at_ist: istStamp(r.fetched_at), data: r.payload_json.slice(0, PAYLOAD_CHARS) };
  }
  return out;
}
