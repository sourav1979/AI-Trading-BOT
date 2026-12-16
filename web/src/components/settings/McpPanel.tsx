// Universal Multi-MCP Manager with the read-only tool policy.
import { useState } from 'react';
import { api, type TestResult } from '../../api';
import { ConfirmButton, Empty, ErrorNotice, LastTested, StatusBadge, Switch, TestResultView, useAction, useApi } from '../common';

interface Tool { tool_name: string; description: string; classification: 'ALLOWED' | 'BLOCKED_ORDER' | 'BLOCKED_UNKNOWN'; user_allowed: number }
interface Server { id: string; name: string; transport: string; url: string; auth_type: string; oauth_status: string | null; oauth_expires_at: string | null; timeout_ms: number; enabled: number; last_test_at: string | null; last_test_status: string | null; tools: Tool[] }

function ServerForm({ initial, onDone, onCancel }: { initial?: Server; onDone: () => void; onCancel: () => void }) {
  const [f, setF] = useState({
    name: initial?.name ?? '', transport: initial?.transport ?? 'http', url: initial?.url ?? '', auth_type: initial?.auth_type ?? 'none',
    token: '', header: 'X-API-Key', headers: '', timeout_ms: initial?.timeout_ms ?? 15000,
  });
  const { busy, error, setError, run } = useAction();
  const set = (k: string, v: unknown) => setF(p => ({ ...p, [k]: v }));
  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    let auth: Record<string, unknown> | undefined;
    if (f.auth_type === 'bearer') auth = { token: f.token };
    if (f.auth_type === 'api_key_header') auth = { header: f.header, token: f.token };
    if (f.auth_type === 'custom_headers') {
      try { auth = { headers: JSON.parse(f.headers || '{}') }; } catch { setError('Custom headers must be a JSON object'); return; }
    }
    run(async () => {
      const body: Record<string, unknown> = { name: f.name, transport: f.transport, url: f.url, timeout_ms: Number(f.timeout_ms) };
      // On edit, auth is only resent when its type changed or a new secret was typed (blank keeps the stored one).
      const authChanged = !initial || f.auth_type !== initial.auth_type || !!f.token || !!f.headers;
      if (authChanged) Object.assign(body, { auth_type: f.auth_type, auth });
      if (initial) await api.put(`/mcp/${initial.id}`, body); else await api.post('/mcp', { ...body, auth_type: f.auth_type, auth });
      onDone();
    });
  };
  return (
    <form className="card stack" onSubmit={submit}>
      <h3>{initial ? `Edit ${initial.name}` : 'Add MCP server'}</h3>
      <div className="form-grid">
        <label className="field">Name<input value={f.name} onChange={e => set('name', e.target.value)} placeholder="e.g. TradingView MCP" required /></label>
        <label className="field">Transport
          <select value={f.transport} onChange={e => set('transport', e.target.value)}>
            <option value="http">Streamable HTTP</option><option value="sse">HTTP + SSE (legacy)</option><option value="json_http">JSON over HTTP</option>
          </select>
        </label>
        <label className="field">URL<input type="url" value={f.url} onChange={e => set('url', e.target.value)} placeholder="https://…/mcp" required /></label>
        <label className="field">Auth
          <select value={f.auth_type} onChange={e => set('auth_type', e.target.value)}>
            <option value="none">None</option><option value="oauth">OAuth — sign in with the provider (e.g. TradingView)</option><option value="bearer">Bearer token</option><option value="api_key_header">API key header</option><option value="custom_headers">Custom headers (JSON)</option>
          </select>
        </label>
        {f.auth_type === 'api_key_header' && <label className="field">Header name<input value={f.header} onChange={e => set('header', e.target.value)} /></label>}
        {(f.auth_type === 'bearer' || f.auth_type === 'api_key_header') && <label className="field">Token{initial && f.auth_type === initial.auth_type && <span className="muted small"> (blank = keep)</span>}<input type="password" autoComplete="off" value={f.token} onChange={e => set('token', e.target.value)} required={!initial || f.auth_type !== initial.auth_type} /></label>}
        {f.auth_type === 'custom_headers' && <label className="field">Headers JSON<input value={f.headers} onChange={e => set('headers', e.target.value)} placeholder='{"X-Key": "…"}' /></label>}
        <label className="field">Timeout (ms)<input type="number" min={2000} max={60000} value={f.timeout_ms} onChange={e => set('timeout_ms', e.target.value)} /></label>
      </div>
      {f.auth_type === 'oauth' && <p className="muted small">After saving, press <strong>Sign in</strong> on the server card to log in with the provider. The app registers itself automatically and stores the tokens encrypted.</p>}
      <ErrorNotice error={error} />
      <div className="row"><button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button><button type="button" className="btn" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

const CLS: Record<Tool['classification'], [string, string]> = { ALLOWED: ['pass', 'Allowed (read-only)'], BLOCKED_ORDER: ['fail', 'Blocked — order tool'], BLOCKED_UNKNOWN: ['warn', 'Blocked — unknown'] };

export function McpPanel() {
  const { data, error, reload } = useApi(() => api.get<{ servers: Server[] }>('/mcp'));
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Server | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, TestResult>>({});
  const act = useAction();

  const test = (s: Server) => act.run(async () => { const r = await api.post<TestResult>(`/mcp/${s.id}/test`); setTests(t => ({ ...t, [s.id]: r })); setOpen(s.id); reload(); });
  const toggle = (s: Server) => act.run(async () => { await api.put(`/mcp/${s.id}`, { enabled: !s.enabled }); reload(); });
  const remove = (s: Server) => act.run(async () => { await api.del(`/mcp/${s.id}`); reload(); });
  const signIn = (s: Server) => act.run(async () => {
    const r = await api.post<{ url: string }>(`/mcp/${s.id}/oauth/start`, { returnOrigin: location.origin });
    location.href = r.url;
  });
  const signOut = (s: Server) => act.run(async () => { await api.post(`/mcp/${s.id}/oauth/signout`); reload(); });
  const loginResult = new URLSearchParams(location.search).get('mcp_login');
  const allowTool = (s: Server, t: Tool, v: boolean) => act.run(async () => { await api.put(`/mcp/${s.id}/tools/${encodeURIComponent(t.tool_name)}`, { allowed: v }); reload(); });

  return (
    <div className="card">
      <div className="card-head">
        <div><h2>MCP servers</h2><p>Read-only policy: tools that can place, modify, cancel or exit orders are always blocked; unknown tools are blocked until you allow them.</p></div>
        <button className="btn primary" onClick={() => setAdding(true)}>+ Add MCP server</button>
      </div>
      {loginResult === 'ok' && <div className="notice pass">Signed in. Press Test on the server to load its tools.</div>}
      {loginResult === 'failed' && <div className="notice fail">Sign-in was cancelled or failed. Press Sign in to try again.</div>}
      <ErrorNotice error={error ?? act.error} />
      {adding && <ServerForm onCancel={() => setAdding(false)} onDone={() => { setAdding(false); reload(); }} />}
      {editing && <ServerForm key={editing.id} initial={editing} onCancel={() => setEditing(null)} onDone={() => { setEditing(null); reload(); }} />}
      {data && !data.servers.length && !adding && <Empty title="No MCP servers">TradingView and NSE MCP servers are hosted on the VPS in Phase 2 — add their URLs here then.</Empty>}
      <div className="stack" style={{ marginTop: 10 }}>
        {data?.servers.map(s => (
          <div key={s.id} className="card" style={{ margin: 0 }}>
            <div className="row">
              <Switch label={`Enable ${s.name}`} checked={!!s.enabled} onChange={() => toggle(s)} />
              <strong>{s.name}</strong><StatusBadge status={s.last_test_status} />
              {s.auth_type === 'oauth' && <span className={`badge ${s.oauth_status === 'SIGNED_IN' ? 'pass' : 'warn'}`}>{s.oauth_status === 'SIGNED_IN' ? 'Signed in' : s.oauth_status === 'EXPIRED' ? 'Sign-in expired' : 'Sign-in required'}</span>}
              <span className="spacer" />
              {s.auth_type === 'oauth' && (s.oauth_status === 'SIGNED_IN'
                ? <button className="btn small" onClick={() => signOut(s)}>Sign out</button>
                : <button className="btn small primary" disabled={act.busy} onClick={() => signIn(s)}>Sign in</button>)}
              <button className="btn small primary" disabled={act.busy} onClick={() => test(s)}>{act.busy ? 'Testing…' : 'Test'}</button>
              <button className="btn small" onClick={() => setOpen(open === s.id ? null : s.id)}>Tools ({s.tools.length})</button>
              <button className="btn small" onClick={() => { setAdding(false); setEditing(s); }}>Edit</button>
              <ConfirmButton className="btn small danger" label="Remove" confirmLabel="Remove" question={`Remove MCP server "${s.name}"?`} onConfirm={() => remove(s)} />
            </div>
            <p className="muted small mono" style={{ marginTop: 6 }}>{s.transport} · {s.url}</p>
            <LastTested at={s.last_test_at} status={s.last_test_status} />
            <TestResultView result={tests[s.id] ?? null} context={`MCP test: ${s.name} (${s.url})`} />
            {(s.auth_type === 'oauth' && s.oauth_status !== 'SIGNED_IN') && (
              <div className="notice warn" style={{ marginTop: 10 }}>
                <div className="row">
                  <span><strong>Sign-in required.</strong> This server needs you to log in with your {s.name} account. You'll be sent to the provider, then back here.</span>
                  <span className="spacer" />
                  <button className="btn primary" disabled={act.busy} onClick={() => signIn(s)}>{act.busy ? 'Opening…' : `Sign in now`}</button>
                </div>
              </div>
            )}
            {open === s.id && (
              <div className="table-wrap" style={{ marginTop: 10 }}>
                <table>
                  <thead><tr><th>Tool</th><th>Policy</th><th>Description</th><th>Allow</th></tr></thead>
                  <tbody>
                    {s.tools.map(t => (
                      <tr key={t.tool_name}>
                        <td className="mono">{t.tool_name}</td>
                        <td><span className={`badge ${t.user_allowed ? 'pass' : CLS[t.classification][0]}`}>{t.user_allowed ? 'Allowed by you' : CLS[t.classification][1]}</span></td>
                        <td className="muted">{t.description}</td>
                        <td>{t.classification === 'BLOCKED_UNKNOWN' ? <Switch label={`Allow ${t.tool_name}`} checked={!!t.user_allowed} onChange={v => allowTool(s, t, v)} /> : <span className="muted small">{t.classification === 'BLOCKED_ORDER' ? 'never' : '—'}</span>}</td>
                      </tr>
                    ))}
                    {!s.tools.length && <tr><td colSpan={4} className="muted">Run Test to discover tools.</td></tr>}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
