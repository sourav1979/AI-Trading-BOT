// Data Sources: market-data API keys for global quotes. Symbols per instrument are editable; Test shows each one.
import { useState } from 'react';
import { api, type TestResult } from '../../api';
import { ConfirmButton, Empty, ErrorNotice, LastTested, StatusBadge, Switch, TestResultView, useAction, useApi } from '../common';

const NAMES: Record<string, string> = { DJI: 'Dow Jones', SPX: 'S&P 500', IXIC: 'NASDAQ Composite', DAX: 'DAX', N225: 'Nikkei 225', SSEC: 'Shanghai Composite', HSI: 'Hang Seng', WTI: 'Crude Oil WTI', BRENT: 'Brent Crude', GOLD: 'Gold', DXY: 'Dollar Index', US10Y: 'US 10Y yield (%)' };
interface Source { id: string; name: string; provider: 'alphavantage'; api_key_last4: string; symbol_map: Record<string, string>; priority: number; enabled: number; last_test_at: string | null; last_test_status: string | null }

type Recommended = Record<Source['provider'], Record<string, string>>;

function SourceForm({ instruments, recommended, initial, onDone, onCancel }: { instruments: string[]; recommended: Recommended; initial?: Source; onDone: () => void; onCancel: () => void }) {
  const [provider, setProvider] = useState<Source['provider']>(initial?.provider ?? 'alphavantage');
  const [name, setName] = useState(initial?.name ?? '');
  const [key, setKey] = useState('');
  const [priority, setPriority] = useState(initial?.priority ?? 100);
  const [map, setMap] = useState<Record<string, string>>(initial?.symbol_map ?? {});
  const { busy, error, run } = useAction();
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const body: Record<string, unknown> = { name, provider, symbol_map: map, priority };
      if (key) body.api_key = key;
      if (initial) await api.put(`/data-sources/${initial.id}`, body); else await api.post('/data-sources', body);
      onDone();
    });
  };
  return (
    <form className="card stack" onSubmit={submit}>
      <h3>{initial ? `Edit ${initial.name}` : 'Add data source'}</h3>
      <div className="form-grid">
        <label className="field">Provider
          <select value={provider} disabled={!!initial} onChange={e => setProvider(e.target.value as Source['provider'])}>
            <option value="alphavantage">Alpha Vantage</option>
          </select>
        </label>
        <label className="field">Name<input value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Alpha Vantage free" /></label>
        <label className="field">API key{initial && <span className="muted small"> (blank = keep ••••{initial.api_key_last4})</span>}<input type="password" autoComplete="off" value={key} onChange={e => setKey(e.target.value)} required={!initial} /></label>
        <label className="field">Priority (lower first)<input type="number" min={1} value={priority} onChange={e => setPriority(Number(e.target.value))} /></label>
      </div>
      <div className="row">
        <p className="muted small">Enter this provider's symbol for each instrument, or use the recommended ones. Test checks each one and removes any your plan can't serve; the VPS scraper fills every instrument left blank.</p>
        <span className="spacer" />
        <button type="button" className="btn small" disabled={!Object.keys(recommended[provider] ?? {}).length} onClick={() => setMap(recommended[provider] ?? {})}>Use recommended symbols</button>
      </div>
      <div className="form-grid">
        {instruments.map(i => <label key={i} className="field">{NAMES[i] ?? i}<input className="mono" value={map[i] ?? ''} onChange={e => setMap(m => ({ ...m, [i]: e.target.value }))} /></label>)}
      </div>
      <ErrorNotice error={error} />
      <div className="row"><button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button><button type="button" className="btn" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

export function DataSourcesPanel() {
  const { data, error, reload } = useApi(() => api.get<{ sources: Source[]; instruments: string[]; recommended: Recommended }>('/data-sources'));
  const [editing, setEditing] = useState<Source | 'new' | null>(null);
  const [tests, setTests] = useState<Record<string, TestResult>>({});
  const act = useAction();
  const test = (s: Source) => act.run(async () => { const r = await api.post<TestResult>(`/data-sources/${s.id}/test`); setTests(t => ({ ...t, [s.id]: r })); reload(); });
  const toggle = (s: Source) => act.run(async () => { await api.put(`/data-sources/${s.id}`, { enabled: !s.enabled }); reload(); });
  const remove = (s: Source) => act.run(async () => { await api.del(`/data-sources/${s.id}`); reload(); });

  return (
    <div className="card">
      <div className="card-head">
        <div><h2>Data sources — global quotes</h2><p>API sources for the Global Markets quotes. Where a source has the instrument, its quote wins; the VPS scraper (Yahoo) covers all of them as the fallback.</p></div>
        <button className="btn primary" onClick={() => setEditing('new')}>+ Add data source</button>
      </div>
      <ErrorNotice error={error ?? act.error} />
      {editing && data && <SourceForm instruments={data.instruments} recommended={data.recommended} initial={editing === 'new' ? undefined : editing} onCancel={() => setEditing(null)} onDone={() => { setEditing(null); reload(); }} />}
      {data && !data.sources.length && !editing && <Empty title="No data sources">Add an Alpha Vantage API key.</Empty>}
      <div className="stack" style={{ marginTop: 10 }}>
        {data?.sources.map(s => (
          <div key={s.id} className="card" style={{ margin: 0 }}>
            <div className="row">
              <Switch label={`Enable ${s.name}`} checked={!!s.enabled} onChange={() => toggle(s)} />
              <strong>{s.name}</strong><StatusBadge status={s.last_test_status} />
              <span className="spacer" />
              <button className="btn small primary" disabled={act.busy} onClick={() => test(s)}>{act.busy ? 'Testing…' : 'Test'}</button>
              <button className="btn small" onClick={() => setEditing(s)}>Edit</button>
              <ConfirmButton className="btn small danger" label="Delete" confirmLabel="Delete" question={`Delete data source "${s.name}"?`} onConfirm={() => remove(s)} />
            </div>
            <p className="muted small" style={{ marginTop: 6 }}>{s.provider} · key ••••{s.api_key_last4} · {Object.keys(s.symbol_map).length}/{data.instruments.length} instruments mapped · priority {s.priority}</p>
            <LastTested at={s.last_test_at} status={s.last_test_status} />
            <TestResultView result={tests[s.id] ?? null} context={`Data source test: ${s.name} (${s.provider})`} />
          </div>
        ))}
      </div>
    </div>
  );
}
