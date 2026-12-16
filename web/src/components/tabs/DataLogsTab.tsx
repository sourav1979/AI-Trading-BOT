// Data & DB Logs: DB operation audit (filter by status, search by table), system errors, agent findings, tests, daemons.
import { useState } from 'react';
import { api, fmtTime } from '../../api';
import { CopyErrorButton, Empty, ErrorNotice, PageHead, StatusBadge, useApi } from '../common';
import { IngestionView } from './IngestionView';
import { RagStoresView } from './RagStoresView';
import { SyncAllPanel } from './SyncAllPanel';

interface DbLog { id: number; timestamp: string; target_table: string; operation_type: string; record_count: number; status: 'SUCCESS' | 'FAILED'; source: string | null; detailed_reason: string | null }
interface SysLog { id: number; timestamp: string; component: string; severity: string; message: string; stack: string | null; context_json: string | null }

const VIEWS = ['DB operations', 'RAG & Vectorize', 'Ingestion', 'System errors', 'Agent findings', 'Connection tests', 'Daemons'] as const;

function DbOps() {
  const [status, setStatus] = useState('');
  const [table, setTable] = useState('');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState<number | null>(null);
  const tables = useApi(() => api.get<{ tables: string[] }>('/logs/db/tables'));
  const query = new URLSearchParams({ ...(status && { status }), ...(table && { table }), ...(q && { q }), limit: '200' }).toString();
  const { data, error, reload, loading } = useApi(() => api.get<{ logs: DbLog[]; last24h: Record<string, number> }>(`/logs/db?${query}`), [query]);

  return (
    <>
      <div className="grid grid-4" style={{ marginBottom: 14 }}>
        <div className="card stat"><span className="label">Successful writes (24 h)</span><span className="value" style={{ color: 'var(--pass)' }}>{data?.last24h.SUCCESS ?? 0}</span></div>
        <div className="card stat"><span className="label">Failed writes (24 h)</span><span className="value" style={{ color: (data?.last24h.FAILED ?? 0) ? 'var(--fail)' : undefined }}>{data?.last24h.FAILED ?? 0}</span></div>
      </div>
      <div className="row" style={{ marginBottom: 10 }}>
        <select aria-label="Status" value={status} onChange={e => setStatus(e.target.value)}><option value="">All statuses</option><option value="SUCCESS">SUCCESS</option><option value="FAILED">FAILED</option></select>
        <select aria-label="Table" value={table} onChange={e => setTable(e.target.value)}><option value="">All tables</option>{tables.data?.tables.map(t => <option key={t}>{t}</option>)}</select>
        <input aria-label="Search" placeholder="Search table, source or reason…" value={q} onChange={e => setQ(e.target.value)} style={{ minWidth: 240 }} />
        <span className="spacer" />
        <button className="btn" onClick={reload} disabled={loading}>Refresh</button>
      </div>
      <ErrorNotice error={error} />
      <div className="table-wrap">
        <table>
          <thead><tr><th>Time</th><th>Table</th><th>Operation</th><th className="num">Records</th><th>Status</th><th>Source</th></tr></thead>
          <tbody>
            {data?.logs.map(l => (<>
              <tr key={l.id} className={l.detailed_reason ? 'clickable' : ''} onClick={() => l.detailed_reason && setOpen(open === l.id ? null : l.id)}>
                <td className="mono">{fmtTime(l.timestamp)}</td><td className="mono">{l.target_table}</td><td>{l.operation_type}</td>
                <td className="num">{l.record_count}</td><td><StatusBadge status={l.status} /></td><td className="muted mono">{l.source}</td>
              </tr>
              {open === l.id && l.detailed_reason && (
                <tr key={`${l.id}-d`}><td colSpan={6}>
                  <div className="row"><strong>Failure details</strong><span className="spacer" /><CopyErrorButton context={`DB ${l.operation_type} on ${l.target_table} (source ${l.source}) at ${l.timestamp}`} error={l.detailed_reason} /></div>
                  <pre className="trace">{l.detailed_reason}</pre>
                </td></tr>
              )}
            </>))}
            {data && !data.logs.length && <tr><td colSpan={6}><Empty title="No log entries match" /></td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}

function SystemErrors() {
  const { data, error, reload } = useApi(() => api.get<{ logs: SysLog[] }>('/logs/system?limit=200'));
  const [open, setOpen] = useState<number | null>(null);
  return (
    <>
      <div className="row" style={{ marginBottom: 10 }}><span className="spacer" /><button className="btn" onClick={reload}>Refresh</button></div>
      <ErrorNotice error={error} />
      <div className="table-wrap">
        <table>
          <thead><tr><th>Time</th><th>Severity</th><th>Component</th><th>Message</th></tr></thead>
          <tbody>
            {data?.logs.map(l => (<>
              <tr key={l.id} className="clickable" onClick={() => setOpen(open === l.id ? null : l.id)}>
                <td className="mono">{fmtTime(l.timestamp)}</td><td><span className={`badge ${l.severity === 'ERROR' || l.severity === 'CRITICAL' ? 'fail' : 'warn'}`}>{l.severity}</span></td>
                <td className="mono">{l.component}</td><td>{l.message}</td>
              </tr>
              {open === l.id && (
                <tr key={`${l.id}-d`}><td colSpan={4}>
                  <div className="row"><strong>Stack trace</strong><span className="spacer" /><CopyErrorButton context={`${l.severity} in ${l.component} at ${l.timestamp}`} error={[l.message, l.stack, l.context_json && `context: ${l.context_json}`].filter(Boolean).join('\n')} /></div>
                  <pre className="trace">{l.stack ?? l.message}</pre>
                </td></tr>
              )}
            </>))}
            {data && !data.logs.length && <tr><td colSpan={4}><Empty title="No system errors" /></td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}

function AgentFindings() {
  const { data, error } = useApi(() => api.get<{ findings: any[]; scorecards: any[]; heartbeats: any[] }>('/logs/agents'));
  return (
    <>
      <ErrorNotice error={error} />
      <h3 style={{ marginBottom: 8 }}>Agent scorecards</h3>
      <div className="table-wrap" style={{ marginBottom: 14 }}>
        <table>
          <thead><tr><th>Agent</th><th>Version</th><th className="num">Trust score</th><th>State</th><th className="num">Rewards</th><th className="num">Punishments</th></tr></thead>
          <tbody>{data?.scorecards.map(s => (
            <tr key={s.agent}><td className="mono">{s.agent}</td><td><span className="badge pass">v{s.generation ?? 1}</span></td><td className="num">{s.trust_score}</td><td><span className={`badge ${s.state === 'TRUSTED' ? 'pass' : 'warn'}`}>{s.state}</span></td><td className="num">{s.rewards}</td><td className="num">{s.punishments}</td></tr>
          ))}</tbody>
        </table>
      </div>
      <h3 style={{ marginBottom: 8 }}>Findings</h3>
      {data && !data.findings.length ? <div className="card"><Empty title="No findings yet">Monitoring agents start reporting in Phase 2.</Empty></div> : (
        <div className="table-wrap"><table>
          <thead><tr><th>Time</th><th>Agent</th><th>Severity</th><th>Finding</th><th>Details, Reason & Remediation</th></tr></thead>
          <tbody>{data?.findings.map(f => (
            <tr key={f.id}>
              <td className="mono">{fmtTime(f.at)}</td>
              <td className="mono">{f.agent}</td>
              <td><span className={`badge ${f.severity === 'CRITICAL' ? 'fail' : 'warn'}`}>{f.severity}</span></td>
              <td><strong>{f.title}</strong>{f.occurrences > 1 && <span className="muted small"> ({f.occurrences}×)</span>}</td>
              <td className="small" style={{ maxWidth: 450 }}>
                {f.detail ? <div style={{ whiteSpace: 'pre-wrap', lineHeight: 1.4 }}>{f.detail}</div> : '—'}
              </td>
            </tr>
          ))}</tbody>
        </table></div>
      )}
    </>
  );
}

function Tests() {
  const { data, error } = useApi(() => api.get<{ tests: any[] }>('/logs/tests?limit=100'));
  return (
    <>
      <ErrorNotice error={error} />
      <div className="table-wrap"><table>
        <thead><tr><th>Time</th><th>Kind</th><th>Target</th><th>Result</th><th className="num">Latency</th><th>Steps</th></tr></thead>
        <tbody>
          {data?.tests.map(t => {
            const steps = JSON.parse(t.steps_json) as { step: string; status: string; detail: string }[];
            const fails = steps.filter(s => s.status === 'FAIL').map(s => `${s.step}: ${s.detail}`).join('\n');
            return (
              <tr key={t.id}>
                <td className="mono">{fmtTime(t.at)}</td><td>{t.kind}</td><td className="mono">{t.target_id}</td><td><StatusBadge status={t.status} /></td><td className="num">{t.latency_ms} ms</td>
                <td>{steps.map(s => `${s.status === 'PASS' ? '✓' : s.status === 'FAIL' ? '✗' : '–'} ${s.step}`).join(' · ')}{fails && <div style={{ marginTop: 6 }}><CopyErrorButton context={`${t.kind} test ${t.target_id} at ${t.at}`} error={fails} /></div>}</td>
              </tr>
            );
          })}
          {data && !data.tests.length && <tr><td colSpan={6}><Empty title="No connection tests yet" /></td></tr>}
        </tbody>
      </table></div>
    </>
  );
}

function Daemons() {
  const { data, error, reload } = useApi(() => api.get<{ daemons: any[] }>('/logs/daemons'));
  return (
    <>
      <div className="row" style={{ marginBottom: 10 }}><span className="spacer" /><button className="btn" onClick={reload}>Refresh</button></div>
      <ErrorNotice error={error} />
      <div className="table-wrap"><table>
        <thead><tr><th>Daemon</th><th>Host</th><th>Last seen</th><th>Status</th></tr></thead>
        <tbody>
          {data?.daemons.map(d => {
            const stale = Date.now() - Date.parse(d.last_seen_at) > (d.stale_after_min ?? 10) * 60_000;
            return <tr key={d.daemon}><td className="mono">{d.daemon}</td><td>{d.host}</td><td className="mono">{fmtTime(d.last_seen_at)}</td><td><span className={`badge ${stale ? 'warn' : d.status === 'ERROR' ? 'fail' : 'pass'}`}>{stale ? 'Stale' : d.status}</span>{d.detail && <div className="muted small">{d.detail}</div>}</td></tr>;
          })}
          {data && !data.daemons.length && <tr><td colSpan={4}><Empty title="No heartbeats yet" /></td></tr>}
        </tbody>
      </table></div>
    </>
  );
}

export function DataLogsTab() {
  const [view, setView] = useState<(typeof VIEWS)[number]>('DB operations');
  return (
    <>
      <PageHead title="Data & DB Logs" sub="Every database write, failure reason, agent finding and connection test." />
      <SyncAllPanel />
      <div className="subtabs" role="tablist">{VIEWS.map(v => <button key={v} role="tab" aria-selected={view === v} className={view === v ? 'active' : ''} onClick={() => setView(v)}>{v}</button>)}</div>
      {view === 'DB operations' && <DbOps />}
      {view === 'RAG & Vectorize' && <RagStoresView />}
      {view === 'Ingestion' && <IngestionView />}
      {view === 'System errors' && <SystemErrors />}
      {view === 'Agent findings' && <AgentFindings />}
      {view === 'Connection tests' && <Tests />}
      {view === 'Daemons' && <Daemons />}
    </>
  );
}
