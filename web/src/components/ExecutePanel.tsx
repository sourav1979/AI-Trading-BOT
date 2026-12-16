// Read-only margin preview for the latest validated AI ticket (Trading page). Trades are opened only by the AI auto
// path — there are no manual Execute buttons; the Worker repeats the funds + margin check before any live order.
import { api } from '../api';
import { ErrorNotice, useApi } from './common';

type Num = number | null;
interface Margin { lots: number; qty: number; paper: number; tradeType: 'INTRADAY' | 'POSITIONAL'; live: { required: Num; available: Num; ok: boolean | null; error?: string } }
const inr = (v: Num | undefined) => (v === null || v === undefined ? '—' : `₹${Math.round(v).toLocaleString('en-IN')}`);

export function MarginPreview({ ticketId, tradeType }: { ticketId: string; tradeType: 'INTRADAY' | 'POSITIONAL' }) {
  const m = useApi(() => api.post<Margin>('/trading/margin', { ticketId, tradeType }), [ticketId, tradeType]);
  const live = m.data?.live;
  const short = live?.ok === false;
  return (
    <div className="stack" style={{ marginTop: 10, gap: 8 }}>
      <div className="grid grid-4">
        <div className="card stat"><span className="label">Quantity</span><span className="value">{m.data ? `${m.data.lots} × ${m.data.qty / m.data.lots}` : '—'}</span>{m.data && <span className="muted small">{m.data.qty} units</span>}</div>
        <div className="card stat"><span className="label">Paper margin (estimate)</span><span className="value">{inr(m.data?.paper)}</span></div>
        <div className="card stat"><span className="label">Live margin (broker, {tradeType === 'POSITIONAL' ? 'NRML' : 'MIS'})</span><span className="value" style={{ color: short ? 'var(--fail)' : undefined }}>{inr(live?.required)}</span><span className="muted small">{live?.error ?? (short ? 'exceeds available margin' : live?.ok ? 'fits available margin' : '')}</span></div>
        <div className="card stat"><span className="label">Broker margin available</span><span className="value">{inr(live?.available)}</span></div>
      </div>
      {short && <div className="notice fail"><strong>Insufficient margin for Live.</strong> This trade needs {inr(live?.required)} plus a 5% buffer; the broker shows {inr(live?.available)} available — the AI's live order will be refused until the account is funded.</div>}
      <ErrorNotice error={m.error} />
    </div>
  );
}
