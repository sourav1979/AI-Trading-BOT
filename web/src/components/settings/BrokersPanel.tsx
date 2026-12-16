// Broker Connections Manager: Angel One (auto TOTP login), Kite & Upstox (daily OAuth login). Kite inactive unless added.
import { useState } from 'react';
import { api, fmtTime, type TestResult } from '../../api';
import { ConfirmButton, Empty, ErrorNotice, LastTested, StatusBadge, TestResultView, useAction, useApi } from '../common';

type Broker = 'angelone' | 'kite' | 'upstox';
interface Conn {
  id: string; broker: Broker; name: string; credentials_hint: string; session_status: string; session_expires_at: string | null;
  enabled: number; last_test_at: string | null; last_test_status: string | null; active: boolean;
}
interface ListResp { brokers: Conn[]; fields: Record<Broker, { key: string; secret: boolean }[]>; gateway: { lastSeenAt: string | null; online: boolean } }

const LABEL: Record<Broker, string> = { angelone: 'Angel One (SmartAPI)', kite: 'Zerodha Kite Connect', upstox: 'Upstox API v2' };
const FIELD_LABEL: Record<string, string> = { api_key: 'API key', client_code: 'Client ID', pin: 'PIN / password', totp_secret: 'TOTP secret', api_secret: 'API secret', redirect_uri: 'Redirect URI' };

function BrokerForm({ fields, initial, onDone, onCancel }: { fields: ListResp['fields']; initial?: Conn; onDone: () => void; onCancel: () => void }) {
  const [broker, setBroker] = useState<Broker>(initial?.broker ?? 'angelone');
  const [name, setName] = useState(initial?.name ?? '');
  const [creds, setCreds] = useState<Record<string, string>>(() => ({ redirect_uri: `${location.origin}/api/brokers/upstox/callback` }));
  const { busy, error, run } = useAction();
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const c = Object.fromEntries(fields[broker].map(f => [f.key, creds[f.key] ?? '']));
      if (initial) await api.put(`/brokers/${initial.id}`, { name, credentials: c });
      else await api.post('/brokers', { broker, name: name || LABEL[broker], credentials: c });
      onDone();
    });
  };
  return (
    <form className="card stack" onSubmit={submit}>
      <h3>{initial ? `Edit ${initial.name}` : 'Add broker connection'}</h3>
      <div className="form-grid">
        <label className="field">Broker
          <select value={broker} disabled={!!initial} onChange={e => setBroker(e.target.value as Broker)}>
            {(Object.keys(LABEL) as Broker[]).map(b => <option key={b} value={b}>{LABEL[b]}</option>)}
          </select>
        </label>
        <label className="field">Connection name<input value={name} onChange={e => setName(e.target.value)} placeholder={LABEL[broker]} /></label>
        {fields[broker].map(f => (
          <label key={f.key} className="field">{FIELD_LABEL[f.key] ?? f.key}{initial && <span className="muted small"> (blank = keep)</span>}
            <input type={f.secret ? 'password' : 'text'} autoComplete="off" value={creds[f.key] ?? ''} onChange={e => setCreds(c => ({ ...c, [f.key]: e.target.value }))} required={!initial} />
          </label>
        ))}
      </div>
      {broker === 'upstox' && <p className="muted small">Set this exact Redirect URI in your Upstox app settings.</p>}
      {broker === 'kite' && <p className="muted small">In your Kite app settings, set the redirect URL to <code>{location.origin}/api/brokers/kite/callback</code>.</p>}
      <ErrorNotice error={error} />
      <div className="row"><button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save (encrypted)'}</button><button type="button" className="btn" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

export function BrokersPanel() {
  const { data, error, reload } = useApi(() => api.get<ListResp>('/brokers'));
  const [editing, setEditing] = useState<Conn | 'new' | null>(null);
  const [tests, setTests] = useState<Record<string, TestResult>>({});
  const act = useAction();
  const loginResult = new URLSearchParams(location.search).get('broker_login');

  const test = (b: Conn) => act.run(async () => { const r = await api.post<TestResult>(`/brokers/${b.id}/test`); setTests(t => ({ ...t, [b.id]: r })); reload(); });
  const login = (b: Conn) => act.run(async () => { const r = await api.get<{ url: string }>(`/brokers/${b.id}/login-url`); location.href = r.url; });
  const activate = (b: Conn) => act.run(async () => { await api.post(`/brokers/${b.id}/activate`); reload(); });
  const remove = (b: Conn) => act.run(async () => { await api.del(`/brokers/${b.id}`); reload(); });

  return (
    <div className="card">
      <div className="card-head">
        <div><h2>Broker connections</h2><p>All broker calls run from the Oracle VPS (whitelisted static IP). Credentials are encrypted.</p></div>
        <div className="row">
          {data && <span className={`badge ${data.gateway.online ? 'pass' : 'warn'}`}><span className="dot" />VPS gateway {data.gateway.online ? 'online' : data.gateway.lastSeenAt ? `offline (last seen ${fmtTime(data.gateway.lastSeenAt)})` : 'not connected yet'}</span>}
          <button className="btn primary" onClick={() => setEditing('new')}>+ Add broker</button>
        </div>
      </div>
      {loginResult === 'ok' && <div className="notice pass">Broker login completed. Press Test to verify.</div>}
      {loginResult === 'failed' && <div className="notice fail">Broker login failed. Check the API key/secret and redirect URL, then try again.</div>}
      <ErrorNotice error={error ?? act.error} />
      {editing && data && <BrokerForm fields={data.fields} initial={editing === 'new' ? undefined : editing} onCancel={() => setEditing(null)} onDone={() => { setEditing(null); reload(); }} />}
      {data && !data.brokers.length && !editing && <Empty title="No broker connections">Add Angel One, Kite or Upstox. Nothing contacts a broker until you add it here.</Empty>}
      <div className="stack" style={{ marginTop: 10 }}>
        {data?.brokers.map(b => (
          <div key={b.id} className="card" style={{ margin: 0 }}>
            <div className="row">
              <strong>{b.name}</strong><StatusBadge status={b.last_test_status} />
              <span className={`badge ${b.session_status === 'CONNECTED' ? 'pass' : 'warn'}`}>Session: {b.session_status.toLowerCase().replace('_', ' ')}</span>
              {b.active && <span className="badge pass">Active broker</span>}
              <span className="spacer" />
              {b.broker !== 'angelone' && <button className="btn small" onClick={() => login(b)}>Login with {b.broker === 'kite' ? 'Kite' : 'Upstox'}</button>}
              <button className="btn small primary" disabled={act.busy} onClick={() => test(b)}>{act.busy ? 'Testing…' : 'Test'}</button>
              <button className="btn small" onClick={() => setEditing(b)}>Edit</button>
              <ConfirmButton className="btn small danger" label="Delete" confirmLabel="Delete" question={`Delete broker connection "${b.name}"? Stored credentials are erased.`} onConfirm={() => remove(b)} />
            </div>
            <p className="muted small" style={{ marginTop: 6 }}>{LABEL[b.broker]} · {b.credentials_hint}{b.session_expires_at ? ` · session expires ${fmtTime(b.session_expires_at)}` : ''}</p>
            <div className="row" style={{ marginTop: 6 }}>
              <LastTested at={b.last_test_at} status={b.last_test_status} />
              <span className="spacer" />
              {!b.active && b.last_test_status === 'PASS' && <button className="btn small" onClick={() => activate(b)}>Set as active broker</button>}
            </div>
            <TestResultView result={tests[b.id] ?? null} context={`Broker test: ${b.name} (${b.broker})`} />
          </div>
        ))}
      </div>
    </div>
  );
}
