// Telegram bot settings (override bootstrap secrets) and account security (password, recovery codes).
import { useState } from 'react';
import { api, type TestResult } from '../../api';
import { ErrorNotice, TestResultView, useAction } from '../common';
import type { SettingsData } from './EnginePanel';

export function TelegramPanel({ telegram, reload }: { telegram: SettingsData['telegram']; reload: () => void }) {
  const [botToken, setBotToken] = useState('');
  const [chatId, setChatId] = useState('');
  const [result, setResult] = useState<TestResult | null>(null);
  const [hookMsg, setHookMsg] = useState<string | null>(null);
  const act = useAction();
  const save = (e: React.FormEvent) => { e.preventDefault(); act.run(async () => { await api.put('/settings/telegram', { botToken, chatId }); setBotToken(''); setChatId(''); reload(); }); };
  const test = () => act.run(async () => setResult(await api.post<TestResult>('/settings/telegram/test')));
  const registerHook = () => {
    if (!confirm('Only do this for a bot used ONLY by ai-trading-bot. Registering a webhook stops any other program from receiving this bot\'s updates. Continue?')) return;
    act.run(async () => { const r = await api.post<{ url: string }>('/settings/telegram/register-webhook', { confirmDedicatedBot: true }); setHookMsg(`Webhook registered: ${r.url}`); });
  };
  return (
    <div className="card">
      <div className="card-head">
        <div><h2>Telegram</h2><p>Login codes, alerts and Proceed / Hold approvals. Values saved here override the deployment secrets immediately.</p></div>
        <span className={`badge ${telegram.configured ? 'pass' : 'warn'}`}><span className="dot" />{telegram.configured ? `Configured (${telegram.source === 'settings' ? 'from Settings' : 'from deployment secret'}, chat ${telegram.chatIdHint})` : 'Not configured'}</span>
      </div>
      <form className="form-grid" onSubmit={save}>
        <label className="field">Bot token (from @BotFather)<input type="password" autoComplete="off" value={botToken} onChange={e => setBotToken(e.target.value)} placeholder="leave blank to keep" /></label>
        <label className="field">Chat ID<input inputMode="numeric" value={chatId} onChange={e => setChatId(e.target.value)} placeholder="leave blank to keep" /></label>
        <div className="row" style={{ alignSelf: 'end' }}>
          <button className="btn primary" disabled={act.busy || (!botToken && !chatId)}>Save</button>
          <button type="button" className="btn" disabled={act.busy} onClick={test}>Test</button>
          <button type="button" className="btn" disabled={act.busy} onClick={registerHook}>Register approval webhook</button>
        </div>
      </form>
      {hookMsg && <div className="notice pass" style={{ marginTop: 10 }}>{hookMsg}</div>}
      <ErrorNotice error={act.error} />
      <TestResultView result={result} context="Telegram test" />
    </div>
  );
}

export function AccountPanel() {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirmPw, setConfirmPw] = useState('');
  const [codesPw, setCodesPw] = useState('');
  const [codes, setCodes] = useState<string[] | null>(null);
  const [done, setDone] = useState(false);
  const act = useAction();
  const change = (e: React.FormEvent) => {
    e.preventDefault();
    if (next !== confirmPw) { act.setError('New passwords do not match.'); return; }
    act.run(async () => { await api.post('/account/password', { current, next }); setDone(true); setCurrent(''); setNext(''); setConfirmPw(''); });
  };
  const regen = (e: React.FormEvent) => {
    e.preventDefault();
    if (!confirm('This invalidates all existing recovery codes. Continue?')) return;
    act.run(async () => { const r = await api.post<{ recoveryCodes: string[] }>('/account/recovery-codes', { password: codesPw }); setCodes(r.recoveryCodes); setCodesPw(''); });
  };
  return (
    <div className="card">
      <div className="card-head"><div><h2>Account security</h2><p>Username: Admin. Passwords are stored only as a hash.</p></div></div>
      <div className="grid grid-2">
        <form className="stack" onSubmit={change}>
          <h3>Change password</h3>
          <label className="field">Current password<input type="password" autoComplete="current-password" value={current} onChange={e => setCurrent(e.target.value)} required /></label>
          <label className="field">New password (min 8 characters)<input type="password" autoComplete="new-password" minLength={8} value={next} onChange={e => setNext(e.target.value)} required /></label>
          <label className="field">Confirm new password<input type="password" autoComplete="new-password" value={confirmPw} onChange={e => setConfirmPw(e.target.value)} required /></label>
          {done && <div className="notice pass">Password changed.</div>}
          <button className="btn primary" disabled={act.busy}>Change password</button>
        </form>
        <form className="stack" onSubmit={regen}>
          <h3>Recovery codes</h3>
          <p className="muted small">Generate a fresh set of 10 single-use codes. Old codes stop working.</p>
          <label className="field">Password<input type="password" value={codesPw} onChange={e => setCodesPw(e.target.value)} required /></label>
          <button className="btn" disabled={act.busy}>Regenerate codes</button>
          {codes && <><div className="notice warn">Shown once — save them now.</div><div className="codes">{codes.map(c => <code key={c}>{c}</code>)}</div></>}
        </form>
      </div>
      <ErrorNotice error={act.error} />
    </div>
  );
}
