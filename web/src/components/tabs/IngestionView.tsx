// Data & DB Logs → Ingestion: write budget, job switches, backfill progress, data coverage, manual runs.
import { useState } from 'react';
import { api } from '../../api';
import { Empty, ErrorNotice, Switch, useAction, useApi } from '../common';

interface Resp {
  settings: Record<string, number>;
  budget: { budget: number; reserve: number; used: number; backfillUsed: number };
  history: { day: string; rows_written: number; backfill_rows: number; rejected_batches: number }[];
  checkpoints: { job: string; status: string; parts: number; rows: number; last: string }[];
  coverage: { dataset: string; approxRows: number | null; rows: { symbol: string; first: string | null; last: string | null }[] }[];
  snapshotJobs: { id: string; server_name: string | null; tool: string; schedule: string; enabled: number; last_run_at: string | null; last_status: string | null; last_detail: string | null }[];
}

const JOBS: [string, string, string][] = [
  ['live_feed_enabled', 'Live market feed', '1-minute candles + option-chain snapshots during market hours (~10k rows/day)'],
  ['news_enabled', 'News (every 15 min)', 'Google News, RBI, Fed — same story from several feeds stored once'],
  ['global_quotes_enabled', 'Global quotes (every 15 min)', 'Uses Settings → Data sources; one row per instrument per 15 min'],
  ['backfill_daily_enabled', '5-year daily candles', 'NIFTY, BANKNIFTY, INDIA VIX (~4k rows, one-time)'],
  ['backfill_bhavcopy_enabled', '5-year EOD option chains (Bhavcopy)', 'ATM ±10, 3 expiries, NIFTY + BANKNIFTY (~300k rows, one-time)'],
  ['backfill_1m_enabled', '5-year 1-minute candles', 'NIFTY, BANKNIFTY, INDIA VIX (~1.4M rows, one-time)'],
];
const SCHEDULE: Record<string, string> = { market_15m: 'Every 15 min, market hours', daily_evening: 'Daily, 18:00–22:00 IST until published' };
const JOB_NAMES: Record<string, string> = { 'angel.daily': 'Daily candles', 'angel.1m': '1-minute candles', 'nse.bhavcopy': 'Bhavcopy chains' };

export function IngestionView() {
  const { data, error, reload } = useApi(() => api.get<Resp>('/ingestion'));
  const act = useAction();
  const [budget, setBudget] = useState<string>('');
  const [reserve, setReserve] = useState<string>('');
  const [msg, setMsg] = useState<string | null>(null);

  const save = (patch: Record<string, unknown>) => act.run(async () => { await api.put('/ingestion', patch); reload(); });
  const runNow = (what: 'news' | 'global-quotes' | 'mcp-snapshots') => act.run(async () => {
    const r = await api.post<Record<string, unknown>>(`/ingestion/run/${what}`);
    setMsg(`${what}: ${JSON.stringify(r)}`);
    reload();
  });

  if (!data) return <ErrorNotice error={error} />;
  const b = data.budget;
  const backfillLimit = Math.max(0, b.budget - b.reserve);
  const pct = b.budget ? Math.min(100, Math.round((b.used / b.budget) * 100)) : 0;

  return (
    <div className="stack">
      <div className="grid grid-4">
        <div className="card stat"><span className="label">Rows written today (UTC)</span><span className="value">{b.used.toLocaleString()}</span><span className="muted small">{pct}% of {b.budget.toLocaleString()} budget</span></div>
        <div className="card stat"><span className="label">Backfill today</span><span className="value">{b.backfillUsed.toLocaleString()}</span><span className="muted small">limit {backfillLimit.toLocaleString()} (budget − live reserve)</span></div>
        <div className="card stat"><span className="label">Duplicates</span><span className="value" style={{ fontSize: 16 }}>Skipped at 0 cost</span><span className="muted small">identical rows are never re-written</span></div>
      </div>

      <div className="card">
        <div className="card-head"><div><h2>Daily write budget</h2><p>Protects your Cloudflare D1 daily write quota (account-wide; resets 00:00 UTC). Backfill pauses automatically when its share is used up.</p></div></div>
        <div className="row">
          <label className="field">Total rows / day<input type="number" min={0} placeholder={String(b.budget)} value={budget} onChange={e => setBudget(e.target.value)} /></label>
          <label className="field">Reserved for live data<input type="number" min={0} placeholder={String(b.reserve)} value={reserve} onChange={e => setReserve(e.target.value)} /></label>
          <button className="btn primary" style={{ alignSelf: 'end' }} disabled={act.busy || (!budget && !reserve)}
            onClick={() => save({ ...(budget ? { daily_write_budget_rows: Number(budget) } : {}), ...(reserve ? { live_reserve_rows: Number(reserve) } : {}) }).then(() => { setBudget(''); setReserve(''); })}>Save budget</button>
        </div>
      </div>

      <div className="card">
        <div className="card-head">
          <div><h2>Data jobs</h2><p>Large one-time backfills stay off until you confirm your Cloudflare plan can absorb the writes.</p></div>
          <div className="row">
            <button className="btn small" disabled={act.busy} onClick={() => runNow('news')}>Fetch news now</button>
            <button className="btn small" disabled={act.busy} onClick={() => runNow('global-quotes')}>Fetch global quotes now</button>
            <button className="btn small" disabled={act.busy} onClick={() => act.run(async () => { const r = await api.post<{ cleared: number }>('/ingestion/retry-failed'); setMsg(`Cleared ${r.cleared} failed parts — they'll be retried`); reload(); })}>Retry failed parts</button>
          </div>
        </div>
        <div className="stack">
          {JOBS.map(([key, title, desc]) => (
            <div key={key} className="row">
              <Switch label={title} checked={!!data.settings[key]} disabled={act.busy} onChange={v => save({ [key]: v })} />
              <div><strong>{title}</strong><p className="muted small">{desc}</p></div>
            </div>
          ))}
        </div>
        {msg && <div className="notice pass" style={{ marginTop: 10 }}>{msg}</div>}
        <ErrorNotice error={act.error} />
      </div>

      <div className="card">
        <div className="card-head">
          <div><h2>MCP snapshots</h2><p>Saved on a schedule for history and AI memory. Error or empty replies are not stored, and a reply identical to the last stored one costs no write.</p></div>
          <button className="btn small" disabled={act.busy} onClick={() => runNow('mcp-snapshots')}>Run now</button>
        </div>
        {!data.snapshotJobs.length ? <Empty title="No snapshot jobs">Jobs appear automatically once an MCP server that offers get_pcr, get_max_pain or get_fii_dii_data passes its Test (e.g. Indian Market MCP).</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>On</th><th>Job</th><th>Server · tool</th><th>Schedule</th><th>Last run</th><th>Result</th></tr></thead>
            <tbody>{data.snapshotJobs.map(j => (
              <tr key={j.id}>
                <td><Switch label={`Enable ${j.id}`} checked={!!j.enabled} disabled={act.busy} onChange={v => act.run(async () => { await api.put(`/ingestion/snapshot-jobs/${encodeURIComponent(j.id)}`, { enabled: v }); reload(); })} /></td>
                <td className="mono">{j.id}</td><td>{j.server_name ?? '—'} · <span className="mono">{j.tool}</span></td><td>{SCHEDULE[j.schedule] ?? j.schedule}</td>
                <td className="mono">{j.last_run_at ?? 'never'}</td>
                <td><span className={`badge ${j.last_status === 'STORED' ? 'pass' : j.last_status === 'ERROR' ? 'fail' : ''}`}>{j.last_status ?? '—'}</span>{j.last_detail && <div className="muted small">{j.last_detail}</div>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>

      <div className="card">
        <h2 style={{ marginBottom: 10 }}>Backfill progress</h2>
        {!data.checkpoints.length ? <Empty title="No backfill parts recorded yet">The VPS backfill daemon records each finished part here; finished parts are never fetched again.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Job</th><th>Status</th><th className="num">Parts</th><th className="num">Rows written</th><th>Last update</th></tr></thead>
            <tbody>{data.checkpoints.map(c => (
              <tr key={`${c.job}-${c.status}`}><td>{JOB_NAMES[c.job] ?? c.job}</td><td><span className={`badge ${c.status === 'FAILED' ? 'fail' : c.status === 'DONE' ? 'pass' : ''}`}>{c.status === 'EMPTY' ? 'No data (holiday / not available)' : c.status}</span></td>
                <td className="num">{c.parts}</td><td className="num">{(c.rows ?? 0).toLocaleString()}</td><td className="mono">{c.last}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </div>

      <div className="card">
        <h2 style={{ marginBottom: 4 }}>Data coverage</h2>
        <p className="muted small" style={{ marginBottom: 10 }}>Date ranges come from index lookups and row totals from backfill records, so this page doesn't use up the database's daily read allowance.</p>
        <div className="table-wrap"><table>
          <thead><tr><th>Dataset</th><th>Symbol</th><th>From</th><th>To</th><th className="num">Backfilled rows</th></tr></thead>
          <tbody>
            {data.coverage.flatMap(d => (d.rows.length ? d.rows : [{ symbol: '—', first: null, last: null }]).map((r, i) => (
              <tr key={`${d.dataset}-${r.symbol}`}><td>{i === 0 ? d.dataset : ''}</td><td className="mono">{r.symbol}</td><td className="mono">{r.first ?? '—'}</td><td className="mono">{r.last ?? '—'}</td>
                <td className="num">{i === 0 && d.approxRows != null ? `≈ ${d.approxRows.toLocaleString()}` : ''}</td></tr>
            )))}
          </tbody>
        </table></div>
      </div>

      <div className="card">
        <h2 style={{ marginBottom: 10 }}>Last 14 days of writes</h2>
        {!data.history.length ? <p className="muted">No ingestion writes yet.</p> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Day (UTC)</th><th className="num">Rows written</th><th className="num">Of which backfill</th><th className="num">Batches refused (budget)</th></tr></thead>
            <tbody>{data.history.map(h => <tr key={h.day}><td className="mono">{h.day}</td><td className="num">{h.rows_written.toLocaleString()}</td><td className="num">{h.backfill_rows.toLocaleString()}</td><td className="num">{h.rejected_batches}</td></tr>)}</tbody>
          </table></div>
        )}
      </div>
    </div>
  );
}
