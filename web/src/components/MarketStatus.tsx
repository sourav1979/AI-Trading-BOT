// NSE F&O session bar shown at the top of every page: live open/closed state, today's holiday, next open and the
// upcoming NSE trading holidays. Source: GET /api/data/market-status (worker/src/lib/market.ts).
import { useEffect, useState } from 'react';
import { api } from '../api';
import { useApi } from './common';

interface MarketStatusData {
  state: 'OPEN' | 'PRE_OPEN' | 'CLOSED' | 'HOLIDAY' | 'WEEKEND';
  today: string; istTime: string; holiday: string | null; text: string;
  session: { open: string; close: string; closingPriceWindow: string };
  closesAt: string | null; nextOpen: string | null;
  upcomingHolidays: { date: string; description: string | null }[];
  calendarThrough: string | null;
}

const LABEL: Record<MarketStatusData['state'], [string, string]> = {
  OPEN: ['Market open', 'pass'], PRE_OPEN: ['Opens today', 'warn'], CLOSED: ['Market closed', ''], HOLIDAY: ['NSE holiday', 'fail'], WEEKEND: ['Weekend', ''],
};
const day = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const when = (iso: string) => `${day(iso.slice(0, 10))} ${iso.slice(11, 16)} IST`;

export function MarketStatusBar() {
  const { data, reload } = useApi(() => api.get<MarketStatusData>('/data/market-status'));
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const id = setInterval(() => { if (!document.hidden) reload(); }, 300_000);
    return () => clearInterval(id);
  }, [reload]);
  if (!data) return null;
  const [label, tone] = LABEL[data.state];
  return (
    <div className="card" style={{ padding: '10px 14px', marginBottom: 16 }}>
      <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
        <div className="row" style={{ flexWrap: 'wrap', gap: 8 }}>
          <span className={`badge ${tone}`}>{label}{data.holiday ? `: ${data.holiday}` : ''}</span>
          <span className="small">
            NSE F&amp;O {data.session.open}–{data.session.close} IST, Mon–Fri, except NSE holidays
            {data.closesAt ? ` · closes ${data.session.close} IST` : data.nextOpen ? ` · next open ${when(data.nextOpen)}` : ''}
          </span>
        </div>
        <button className="btn" onClick={() => setOpen(o => !o)} aria-expanded={open}>{open ? 'Hide holidays' : 'NSE holidays'}</button>
      </div>
      {open && (
        <div style={{ marginTop: 10 }}>
          <p className="muted small" style={{ marginBottom: 6 }}>
            Upcoming F&amp;O trading holidays (NSE holiday master, synced daily). Closing price = VWAP {data.session.closingPriceWindow} IST.
            {data.calendarThrough && ` Calendar published through ${day(data.calendarThrough)}.`}
          </p>
          {data.upcomingHolidays.length ? (
            <div className="table-wrap"><table>
              <thead><tr><th>Date</th><th>Holiday</th></tr></thead>
              <tbody>{data.upcomingHolidays.map(h => <tr key={h.date}><td className="mono">{day(h.date)}</td><td>{h.description}</td></tr>)}</tbody>
            </table></div>
          ) : <p className="small">No upcoming holidays published yet. NSE releases next year's list in December.</p>}
        </div>
      )}
    </div>
  );
}
