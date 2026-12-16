import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { ApiError, fmtTime, type TestResult } from '../api';

export function useApi<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const reload = useCallback(async () => {
    setLoading(true);
    try { setData(await load()); setError(null); } catch (e) { setError((e as Error).message); } finally { setLoading(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(() => { reload(); }, [reload]);
  return { data, error, loading, reload, setData };
}

export function Switch({ checked, onChange, disabled, label }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label: string }) {
  return (
    <label className="switch" title={label}>
      <input type="checkbox" role="switch" aria-label={label} checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} />
      <span />
    </label>
  );
}

export function StatusBadge({ status }: { status?: string | null }) {
  if (!status) return <span className="badge">Untested</span>;
  const cls = status === 'PASS' || status === 'SUCCESS' || status === 'CONNECTED' ? 'pass' : status === 'FAIL' || status === 'FAILED' ? 'fail' : 'warn';
  const label = status === 'PASS' ? 'Connected' : status === 'FAIL' ? 'Failed' : status.charAt(0) + status.slice(1).toLowerCase().replace(/_/g, ' ');
  return <span className={`badge ${cls}`}><span className="dot" />{label}</span>;
}

export function CopyErrorButton({ context, error }: { context: string; error: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    const text = [
      'ai-trading-bot — error report for AI debugging',
      `Context: ${context}`,
      `Copied at: ${new Date().toISOString()}`,
      '',
      error,
    ].join('\n');
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };
  return <button className="btn small" onClick={copy}>{copied ? 'Copied ✓' : 'Copy Error for AI Debugging'}</button>;
}

export function TestResultView({ result, context }: { result: TestResult | null; context: string }) {
  if (!result) return null;
  const failText = result.steps.filter(s => s.status === 'FAIL').map(s => `${s.step}: ${s.detail}`).join('\n');
  return (
    <div className={`notice ${result.status === 'PASS' ? 'pass' : 'fail'}`} style={{ marginTop: 10 }} role="status">
      <div className="row">
        <strong>{result.status === 'PASS' ? '✅ Connected' : '❌ Test failed'}</strong>
        <span className="muted small">{result.latencyMs} ms</span>
        <span className="spacer" />
        {result.status === 'FAIL' && <CopyErrorButton context={context} error={failText} />}
      </div>
      <ul className="steps">
        {result.steps.map((s, i) => (
          <li key={i}>
            <span className={`ic-${s.status}`}>{s.status === 'PASS' ? '✓' : s.status === 'FAIL' ? '✗' : '–'}</span>
            <span><strong>{s.step}</strong>{s.detail ? <span className="muted"> — {s.detail}</span> : null}</span>
            <span className="muted small">{s.ms ? `${s.ms} ms` : ''}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function LastTested({ at, status }: { at?: string | null; status?: string | null }) {
  return <span className="muted small">Last tested: {at ? `${fmtTime(at)} · ${status === 'PASS' ? 'passed' : 'failed'}` : 'never'}</span>;
}

export function ErrorNotice({ error }: { error: string | null }) {
  if (!error) return null;
  return <div className="notice fail" role="alert">{error}</div>;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="empty"><h3>{title}</h3>{children && <p>{children}</p>}</div>;
}

export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    setBusy(true); setError(null);
    try { return await fn(); } catch (e) { setError(e instanceof ApiError ? e.message : (e as Error).message); return undefined; } finally { setBusy(false); }
  };
  return { busy, error, setError, run };
}

export function PageHead({ title, sub, children }: { title: string; sub?: string; children?: ReactNode }) {
  return (
    <div className="page-head">
      <div><h1>{title}</h1>{sub && <p>{sub}</p>}</div>
      {children && <div className="row">{children}</div>}
    </div>
  );
}

// Two-step button: the first click asks inline, the second does it. Used instead of window.confirm(), which a browser
// silently answers "no" once the user has ticked "prevent this page from creating additional dialogs".
export function ConfirmButton({ label, confirmLabel, question, onConfirm, className = 'btn small', disabled }: {
  label: ReactNode; confirmLabel?: string; question: ReactNode; onConfirm: () => void; className?: string; disabled?: boolean;
}) {
  const [asking, setAsking] = useState(false);
  if (!asking) return <button type="button" className={className} disabled={disabled} onClick={() => setAsking(true)}>{label}</button>;
  return (
    <span className="row" style={{ gap: 6 }} role="group">
      <span className="small">{question}</span>
      <button type="button" className={`${className} danger`} disabled={disabled} onClick={() => { setAsking(false); onConfirm(); }}>{confirmLabel ?? 'Confirm'}</button>
      <button type="button" className="btn small" onClick={() => setAsking(false)}>Cancel</button>
    </span>
  );
}
