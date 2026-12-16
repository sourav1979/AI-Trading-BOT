// Fetch and sync all data: one button runs news, global markets, MCP reads, RAG memory and agent memory on the Worker.
// The same run happens every day at 17:00 IST. The panel shows the last run's steps and polls while one is going.
import { useEffect } from 'react';
import { api, fmtTime } from '../../api';
import { ErrorNotice, useAction, useApi } from '../common';

interface SyncStep { step: string; ok: boolean; detail: string; state?: string }
interface SyncRun { trigger: 'MANUAL' | 'DAILY_5PM'; startedAt: string; updatedAt?: string; finishedAt: string | null; status: 'RUNNING' | 'DONE'; steps: SyncStep[] }

export function SyncAllPanel() {
  const { data, error, reload } = useApi(() => api.get<{ run: SyncRun | null }>('/logs/sync-status'));
  const act = useAction();
  const run = data?.run ?? null;
  const running = run?.status === 'RUNNING';
  const stalled = running && Date.now() - Date.parse(run.updatedAt ?? run.startedAt) > 5 * 60_000;

  // While a run is going, check its progress every few seconds.
  useEffect(() => {
    if (!running) return;
    const id = setInterval(() => { if (!document.hidden) reload(); }, 20_000);
    return () => clearInterval(id);
  }, [running, reload]);

  const start = () => act.run(async () => {
    await api.post('/logs/sync-all');
    reload();
  });

  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <div className="card-head">
        <div>
          <h2>Fetch & sync all data</h2>
          <p>Pulls news, global markets and MCP reads, then stores them in the database and in RAG memory, and records each agent's day. Runs by hand here, and every day at 17:00 IST.</p>
        </div>
        <button className="btn primary" disabled={act.busy || (running && !stalled)} onClick={start}>{act.busy || (running && !stalled) ? 'Syncing…' : stalled ? 'Resume sync' : 'Fetch & sync all data'}</button>
      </div>
      <ErrorNotice error={error ?? act.error} />
      {run ? (
        <>
          <p className="muted small">
            {stalled ? 'No recent progress — automatic recovery queued; you can also resume' : run.status === 'RUNNING' ? 'Running' : 'Last run'} · {run.trigger === 'DAILY_5PM' ? 'daily 17:00 IST' : 'manual'} · started {fmtTime(run.startedAt)}
            {run.finishedAt ? ` · finished ${fmtTime(run.finishedAt)}` : ''}
          </p>
          <div className="table-wrap"><table>
            <thead><tr><th>Step</th><th>Result</th><th>Detail</th></tr></thead>
            <tbody>{run.steps.map(s => (
              <tr key={s.step}>
                <td>{s.step}</td>
                <td><span className={`badge ${s.state === 'PARTIAL' || s.state === 'NO_DATA' ? 'warn' : s.ok ? 'pass' : 'fail'}`}>{s.state?.replace(/_/g, ' ') ?? (s.ok ? 'OK' : 'FAILED')}</span></td>
                <td className="small">{s.detail}</td>
              </tr>
            ))}{running && <tr><td colSpan={3} className="muted small">Working on the next step…</td></tr>}</tbody>
          </table></div>
        </>
      ) : <p className="muted small">No sync has run yet.</p>}
    </div>
  );
}
