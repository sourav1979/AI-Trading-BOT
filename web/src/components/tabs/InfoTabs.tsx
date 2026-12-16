// Global Markets and Macro News tabs (Live Analysis, AI Suggestion, AI Chat and Learning Graph are in AnalysisTabs).
import { useEffect, useState } from 'react';
import { api, fmtTime } from '../../api';
import { Empty, ErrorNotice, PageHead, useAction, useApi } from '../common';

// Grouped like vps/quotes/tickers.json; keys match global_macro_quotes.instrument (INSTRUMENTS in datasources.ts).
const INSTRUMENT_GROUPS: [string, [string, string][]][] = [
  ['US equities', [['DJI', 'Dow Jones'], ['SPX', 'S&P 500'], ['IXIC', 'NASDAQ Composite']]],
  ['Europe & Asia', [['DAX', 'DAX'], ['N225', 'Nikkei 225'], ['SSEC', 'Shanghai Composite'], ['HSI', 'Hang Seng']]],
  ['Commodities & FX', [['WTI', 'Crude WTI'], ['BRENT', 'Brent'], ['GOLD', 'Gold'], ['DXY', 'Dollar Index']]],
  ['Fixed income', [['US10Y', 'US 10Y yield']]],
];
const YIELDS = new Set(['US10Y']);
const STALE_MIN = 60;
type GlobalQuote = { instrument: string; price: number; change_pct: number | null; ts: string; source: string };

export function GlobalMarketsTab() {
  const { data, error, reload } = useApi(() => api.get<{ quotes: GlobalQuote[] }>('/data/global-quotes'));
  const [checkedAt, setCheckedAt] = useState(() => new Date());
  const fetchNow = useAction();
  // Pulls fresh quotes from the API sources now (the VPS scraper keeps its own 15-minute schedule).
  const refresh = () => fetchNow.run(async () => { await api.post('/data/global-quotes/refresh'); reload(); setCheckedAt(new Date()); });
  // New quotes land every 15 minutes (VPS scraper / API cron); poll every minute while the tab is visible.
  useEffect(() => {
    const id = setInterval(() => { if (!document.hidden) { reload(); setCheckedAt(new Date()); } }, 60_000);
    return () => clearInterval(id);
  }, [reload]);
  const latest = data?.quotes.reduce<string | null>((m, q) => (!m || q.ts > m ? q.ts : m), null);
  return (
    <>
      <PageHead title="Global Markets" sub="Overnight cues used for the gap dead-band and market regime. Updates every 15 minutes.">
        <span className="muted small">{latest ? `Latest quote ${fmtTime(latest)}` : 'Waiting for quotes'} · checked {checkedAt.toLocaleTimeString()}</span>
        <button className="btn" disabled={fetchNow.busy} onClick={refresh}>{fetchNow.busy ? 'Fetching…' : 'Refresh'}</button>
      </PageHead>
      <ErrorNotice error={error ?? fetchNow.error} />
      {data && !data.quotes.length ? (
        <div className="card"><Empty title="No quotes yet">The VPS quotes scraper (atb-quotes) posts every 15 minutes. You can also add an API source in Settings → Data sources.</Empty></div>
      ) : (
        INSTRUMENT_GROUPS.map(([group, items]) => (
          <section key={group} style={{ marginBottom: 18 }}>
            <h2 style={{ marginBottom: 10 }}>{group}</h2>
            <div className="grid grid-4">
              {items.map(([k, name]) => {
                const q = data?.quotes.find(x => x.instrument === k);
                const up = (q?.change_pct ?? 0) >= 0;
                const stale = q && Date.now() - Date.parse(q.ts) > STALE_MIN * 60_000;
                return (
                  <div key={k} className="card stat">
                    <span className="label">{name}</span>
                    <span className="value">{q ? `${q.price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: YIELDS.has(k) ? 3 : 2 })}${YIELDS.has(k) ? '%' : ''}` : '—'}</span>
                    <span className="small" style={{ color: q?.change_pct == null ? 'var(--muted)' : up ? 'var(--pass)' : 'var(--fail)' }}>
                      {q?.change_pct != null ? `${up ? '▲' : '▼'} ${Math.abs(q.change_pct).toFixed(2)}%` : q ? 'change n/a' : 'no data'}
                    </span>
                    {q && <span className="muted small" title={stale ? 'Market closed or source not updating' : undefined}>{fmtTime(q.ts)} · {q.source}{stale ? ' · as of last close' : ''}</span>}
                  </div>
                );
              })}
            </div>
          </section>
        ))
      )}
    </>
  );
}

export function MacroNewsTab() {
  const [q, setQ] = useState('');
  const { data, error } = useApi(() => api.get<{ news: { id: string; title: string; url: string; source: string; published_at: string | null }[] }>(`/data/news?limit=100${q ? `&q=${encodeURIComponent(q)}` : ''}`), [q]);
  return (
    <>
      <PageHead title="Macro News" sub="Google News RSS, RBI and Federal Reserve announcements, and the economic calendar.">
        <input aria-label="Search headlines" placeholder="Search headlines…" value={q} onChange={e => setQ(e.target.value)} />
      </PageHead>
      <ErrorNotice error={error} />
      <div className="grid grid-2">
        <div className="card">
          <h2 style={{ marginBottom: 10 }}>Headlines</h2>
          {data && !data.news.length ? <Empty title="No headlines yet">{q ? 'No stored headline matches this search.' : 'The news feeds are checked every 15 minutes.'}</Empty> : (
            <div className="stack">{data?.news.map(n => (
              <div key={n.id}><a href={n.url} target="_blank" rel="noreferrer noopener">{n.title}</a><p className="muted small">{n.source} · {fmtTime(n.published_at)}</p></div>
            ))}</div>
          )}
        </div>
        <EconomicCalendar />
      </div>
    </>
  );
}

type CalEvent = { id: string; event_time: string; country: string | null; title: string; importance: string; actual: string | null; forecast: string | null; previous: string | null; source: string };
const CAL_SOURCES: Record<string, string> = { investing: 'Investing.com', forexfactory: 'ForexFactory (fallback)' };
const istDayLabel = (iso: string) => new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', weekday: 'short', day: '2-digit', month: 'short' });
const istClock = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });

// Medium/high-impact releases for India and the major economies, scraped by atb-calendar (VPS) every 30 minutes.
function EconomicCalendar() {
  const { data, error } = useApi(() => api.get<{ events: CalEvent[]; scraper: { last_seen_at: string; status: string; detail: string | null } | null }>('/data/calendar'));
  const [highOnly, setHighOnly] = useState(false);
  const [country, setCountry] = useState('');
  const all = data?.events ?? [];
  const countries = [...new Set(all.map(e => e.country).filter((c): c is string => !!c))].sort();
  const events = all.filter(e => (!highOnly || e.importance === 'high') && (!country || e.country === country));
  const days = [...new Set(events.map(e => istDayLabel(e.event_time)))];
  const sources = [...new Set(all.map(e => CAL_SOURCES[e.source] ?? e.source))];
  return (
    <div className="card">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
        <h2>Economic calendar</h2>
        <div className="row" style={{ gap: 8, alignItems: 'center' }}>
          <select aria-label="Country" value={country} onChange={e => setCountry(e.target.value)}>
            <option value="">All countries</option>
            {countries.map(c => <option key={c} value={c}>{c}</option>)}
          </select>
          <label className="small"><input type="checkbox" checked={highOnly} onChange={e => setHighOnly(e.target.checked)} /> High impact only</label>
        </div>
      </div>
      <ErrorNotice error={error} />
      {data && !events.length ? (
        <Empty title="No upcoming events">
          {all.length ? 'No event matches these filters.' : data.scraper ? `Last scraper run ${fmtTime(data.scraper.last_seen_at)}: ${data.scraper.detail ?? data.scraper.status}` : 'The VPS calendar scraper (atb-calendar) checks every 30 minutes.'}
        </Empty>
      ) : (
        <div className="table-wrap" style={{ maxHeight: 560 }}><table>
          <thead><tr><th>Time (IST)</th><th>Ccy</th><th>Event</th><th className="num">Actual</th><th className="num">Forecast</th><th className="num">Previous</th></tr></thead>
          {days.map(day => (
            <tbody key={day}>
              <tr><td colSpan={6}><strong>{day}</strong></td></tr>
              {events.filter(e => istDayLabel(e.event_time) === day).map(e => (
                <tr key={e.id}>
                  <td className="mono">{istClock(e.event_time)}</td>
                  <td>{e.country ?? '—'}</td>
                  <td>{e.title} <span className={`badge${e.importance === 'high' ? ' fail' : e.importance === 'medium' ? ' warn' : ''}`}>{e.importance}</span></td>
                  <td className="num mono"><strong>{e.actual ?? '—'}</strong></td>
                  <td className="num mono">{e.forecast ?? '—'}</td>
                  <td className="num mono">{e.previous ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          ))}
        </table></div>
      )}
      {!!all.length && <p className="muted small" style={{ marginTop: 8 }}>Source: {sources.join(', ')} · scraper last ran {fmtTime(data?.scraper?.last_seen_at)}</p>}
    </div>
  );
}
