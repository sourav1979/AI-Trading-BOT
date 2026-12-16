// Login: username + password → Telegram OTP; recovery code as fallback; recovery codes shown once after first login.
import { useState } from 'react';
import { api } from '../api';
import { ErrorNotice, useAction } from './common';

type Step = 'password' | 'otp' | 'recovery' | 'codes';

export function Login({ onLoggedIn }: { onLoggedIn: () => void }) {
  const [step, setStep] = useState<Step>('password');
  const [username, setUsername] = useState('Admin');
  const [password, setPassword] = useState('');
  const [otp, setOtp] = useState('');
  const [code, setCode] = useState('');
  const [challengeId, setChallengeId] = useState('');
  const [codes, setCodes] = useState<string[]>([]);
  const { busy, error, setError, run } = useAction();

  const submitPassword = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const r = await api.post<{ challengeId: string }>('/auth/login', { username, password });
      setChallengeId(r.challengeId);
      setStep('otp');
    });
  };

  const submitOtp = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => {
      const r = await api.post<{ ok: true; recoveryCodes?: string[] }>('/auth/verify', { challengeId, otp });
      if (r.recoveryCodes?.length) { setCodes(r.recoveryCodes); setStep('codes'); } else onLoggedIn();
    });
  };

  const submitRecovery = (e: React.FormEvent) => {
    e.preventDefault();
    run(async () => { await api.post('/auth/recovery', { username, password, code }); onLoggedIn(); });
  };

  return (
    <div className="login-wrap">
      <div className="card login-card">
        <div className="brand" style={{ padding: '0 0 14px' }}><span className="brand-mark">▲</span> AI Trading Bot</div>

        {step === 'password' && (
          <form className="stack" onSubmit={submitPassword}>
            <h2>Sign in</h2>
            <label className="field">Username<input autoComplete="username" value={username} onChange={e => setUsername(e.target.value)} required /></label>
            <label className="field">Password<input type="password" autoComplete="current-password" value={password} onChange={e => setPassword(e.target.value)} required autoFocus /></label>
            <ErrorNotice error={error} />
            <button className="btn primary" disabled={busy}>{busy ? 'Checking…' : 'Continue'}</button>
            <button type="button" className="btn" onClick={() => { setError(null); setStep('recovery'); }}>Use a recovery code instead</button>
          </form>
        )}

        {step === 'otp' && (
          <form className="stack" onSubmit={submitOtp}>
            <h2>Enter the Telegram code</h2>
            <p className="muted">A 6-digit code was sent to your Telegram bot. It's valid for 5 minutes.</p>
            <label className="field">Code<input inputMode="numeric" autoComplete="one-time-code" pattern="\d{6}" maxLength={6} value={otp} onChange={e => setOtp(e.target.value.replace(/\D/g, ''))} required autoFocus /></label>
            <ErrorNotice error={error} />
            <button className="btn primary" disabled={busy || otp.length !== 6}>{busy ? 'Verifying…' : 'Sign in'}</button>
            <button type="button" className="btn" onClick={() => { setOtp(''); setError(null); setStep('password'); }}>Back</button>
          </form>
        )}

        {step === 'recovery' && (
          <form className="stack" onSubmit={submitRecovery}>
            <h2>Sign in with a recovery code</h2>
            <p className="muted">Use one of the codes you saved at first login. Each code works once.</p>
            <label className="field">Username<input value={username} onChange={e => setUsername(e.target.value)} required /></label>
            <label className="field">Password<input type="password" value={password} onChange={e => setPassword(e.target.value)} required /></label>
            <label className="field">Recovery code<input className="mono" placeholder="0000-0000-0000" value={code} onChange={e => setCode(e.target.value)} required /></label>
            <ErrorNotice error={error} />
            <button className="btn primary" disabled={busy}>{busy ? 'Checking…' : 'Sign in'}</button>
            <button type="button" className="btn" onClick={() => { setError(null); setStep('password'); }}>Back</button>
          </form>
        )}

        {step === 'codes' && (
          <div className="stack">
            <h2>Save your recovery codes</h2>
            <div className="notice warn">These 10 codes are shown <strong>only once</strong>. Store them somewhere safe. Each one lets you sign in if Telegram is unavailable.</div>
            <div className="codes">{codes.map(c => <code key={c}>{c}</code>)}</div>
            <button className="btn" onClick={() => navigator.clipboard.writeText(codes.join('\n'))}>Copy all</button>
            <button className="btn primary" onClick={onLoggedIn}>I've saved them — continue</button>
          </div>
        )}
      </div>
    </div>
  );
}
