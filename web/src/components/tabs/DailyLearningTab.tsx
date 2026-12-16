// Daily Learning: per trading day, what the AI agents, the AI models and the local ML models learned, with that day's
// suggestions, trades and improvements against the history. Read-only; nothing on this page changes execution.
import { useState, type ReactNode } from 'react';
import { api } from '../../api';
import { Empty, ErrorNotice, PageHead, useApi } from '../common';

type Num = number | null;
interface Totals { tickets: number; validated: number; trades: number; closed: number; wins: number; losses: number; pnl: number; judgedVotes: number; correctVotes: number; ticketAccuracy: Num }
interface AiModel { id: string; name: string; votes: number; judged: number; correct: number; accuracy: Num; bandAccuracy: Num; sevenDayAccuracy: Num; sevenDayJudged: number }
interface Suggestion { time: string; direction: string; action: string | null; lots: Num; entry: Num; stopLoss: Num; target: Num; confidence: Num; validation: string; status: string; predictor: string | null; directionCorrect: boolean | null; rationale: string | null }
interface Trade { time: string; mode: string; action: string; status: string; result: string | null; pnl: Num; exitReason: string | null }
interface Reward { party: string; role: string; result: string; pnl: number; from: number; to: number }
interface LocalModel { model: string; horizon: number; n: number; accuracy: Num; brier: Num; beats_baseline: boolean | null }
interface Agent { agent: string; trust_score: number; state: string; rewards: number; punishments: number }
interface Multiplier { party: string; name: string | null; multiplier: number; tier: number; status: string }
interface Day {
  date: string; summary: string | null; totals: Totals; aiModels: AiModel[]; suggestions: Suggestion[]; trades: Trade[]; rewards: Reward[];
  local: { predictions: number; outlooks: Record<string, number>; degraded: number; models: LocalModel[] | null };
  agents: Agent[] | null; multipliers: Multiplier[] | null; improvements: string[]; noImprovement: string[]; advice: string[]; hasSnapshot: boolean;
}

const COMPONENTS = ['trade_suggestions', 'trade_execution', 'security', 'pipeline', 'db', 'data_fetching', 'news_fetching',
  'live_analysis', 'local_models', 'ai_models', 'ai_agents'];

// Log a change made today for a component: it counts as that component's improvement for the day's check.
function LogImprovement({ onSaved }: { onSaved: () => void }) {
  const [component, setComponent] = useState(COMPONENTS[0]);
  const [detail, setDetail] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  const save = async () => {
    try {
      await api.post('/analysis/improvements', { component, detail });
      setDetail(''); setMsg('Logged for today.'); onSaved();
    } catch (e) { setMsg((e as Error).message); }
  };
  return (
    <div className="card" style={{ marginBottom: 14 }}>
      <h3 style={{ margin: '0 0 6px' }}>Log an improvement made today</h3>
      <p className="small muted" style={{ margin: '0 0 8px' }}>Each component without a logged change or a measured gain on a trading day is punished at the 16:45 check.</p>
      <div className="stack">
        <select value={component} onChange={e => setComponent(e.target.value)} aria-label="Component">
          {COMPONENTS.map(c => <option key={c} value={c}>{c.replace(/_/g, ' ')}</option>)}
        </select>
        <input value={detail} onChange={e => setDetail(e.target.value)} maxLength={300} placeholder="What changed, e.g. tightened news de-duplication" aria-label="What changed" />
        <button className="btn small" disabled={!detail.trim()} onClick={save}>Log change</button>
        {msg && <span className="small muted">{msg}</span>}
      </div>
    </div>
  );
}

const pctText = (v: Num) => (v === null || v === undefined ? '—' : `${v}%`);
const money = (v: Num) => (v === null || v === undefined ? '—' : `${v < 0 ? '−' : ''}₹${Math.abs(v).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`);
const pnlClass = (v: number) => (v > 0 ? 'pass' : v < 0 ? 'fail' : '');
const label = (s: string) => s.replace(/_/g, ' ').toLowerCase();
const dayLabel = (d: string) => new Date(`${d}T00:00:00+05:30`).toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });

function Section({ title, count, children }: { title: string; count?: number; children: ReactNode }) {
  return (
    <div style={{ marginTop: 14 }}>
      <h3 style={{ margin: '0 0 6px' }}>{title}{count !== undefined ? <span className="muted small"> ({count})</span> : null}</h3>
      {children}
    </div>
  );
}

function DayCard({ day, open }: { day: Day; open: boolean }) {
  const t = day.totals;
  return (
    <details className="card" open={open} style={{ marginBottom: 14 }}>
      <summary style={{ cursor: 'pointer', listStyle: 'none' }}>
        <strong>{dayLabel(day.date)}</strong>
        <span className="small" style={{ marginLeft: 10 }}>
          <span className={`badge ${pnlClass(t.pnl)}`}>{money(t.pnl)} net</span>{' '}
          <span className="badge">{t.trades} trade{t.trades === 1 ? '' : 's'} · {t.wins}W/{t.losses}L</span>{' '}
          <span className="badge">{t.tickets} suggestion{t.tickets === 1 ? '' : 's'}</span>{' '}
          <span className="badge">direction {pctText(t.judgedVotes ? Math.round((t.correctVotes / t.judgedVotes) * 100) : null)}</span>
          {!day.hasSnapshot && <span className="badge warn" style={{ marginLeft: 6 }}>no snapshot</span>}
        </span>
      </summary>

      {day.summary && <pre className="small" style={{ whiteSpace: 'pre-wrap', margin: '10px 0 0' }}>{day.summary}</pre>}

      <Section title="What improved" count={day.improvements.length}>
        {day.improvements.length ? <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>{day.improvements.map((x, i) => <li key={i}>{x}</li>)}</ul>
          : <span className="muted small">No logged change or measured gain on this day.</span>}
        {day.noImprovement.length > 0 && (
          <p className="small" style={{ margin: '8px 0 0' }}><span className="badge fail">Punished</span> No measured improvement: {day.noImprovement.map(c => c.replace(/_/g, ' ')).join(', ')}.</p>
        )}
      </Section>

      <Section title="Suggestions for next session" count={day.advice.length}>
        {day.advice.length ? <ul className="small" style={{ margin: 0, paddingLeft: 18 }}>{day.advice.map((x, i) => <li key={i}>{x}</li>)}</ul>
          : <span className="muted small">Nothing flagged.</span>}
      </Section>

      <Section title="AI agents" count={day.agents?.length}>
        {day.agents ? (
          <div className="grid grid-4">{day.agents.map(a => (
            <div key={a.agent} className="stat">
              <span className="label">{label(a.agent)}</span>
              <span className="value">{a.trust_score}</span>
              <span className="small"><span className={`badge ${a.state === 'TRUSTED' ? 'pass' : 'warn'}`}>{a.state}</span> <span className="muted">+{a.rewards} / −{a.punishments}</span></span>
            </div>
          ))}</div>
        ) : <span className="muted small">Snapshot not saved for this day (saved at the 16:45 EOD job from now on).</span>}
      </Section>

      <Section title="AI models" count={day.aiModels.length}>
        {day.aiModels.length ? (
          <div className="table-wrap"><table>
            <thead><tr><th>Model</th><th>Votes</th><th>Judged</th><th>Direction today</th><th>Shadow (±band)</th><th>7-day accuracy</th></tr></thead>
            <tbody>{day.aiModels.map(m => (
              <tr key={m.id}><td className="small">{m.name}</td><td>{m.votes}</td><td>{m.judged}</td>
                <td className="mono">{pctText(m.accuracy)} {m.judged ? <span className="muted">({m.correct}/{m.judged})</span> : null}</td>
                <td className="mono">{pctText(m.bandAccuracy)}</td>
                <td className="mono">{pctText(m.sevenDayAccuracy)} <span className="muted">({m.sevenDayJudged})</span></td></tr>
            ))}</tbody>
          </table></div>
        ) : <span className="muted small">No model votes on this day.</span>}
        {day.rewards.length > 0 && (
          <div className="table-wrap" style={{ marginTop: 8 }}><table>
            <thead><tr><th>Learned from trade</th><th>Party</th><th>Result</th><th>P&amp;L</th><th>Multiplier</th></tr></thead>
            <tbody>{day.rewards.map((r, i) => (
              <tr key={i}><td className="small">{label(r.role)}</td><td className="small">{r.party}</td>
                <td><span className={`badge ${r.result === 'WIN' ? 'pass' : r.result === 'LOSS' ? 'fail' : 'warn'}`}>{r.result}</span></td>
                <td className="mono">{money(r.pnl)}</td><td className="mono">{r.from.toFixed(2)} → {r.to.toFixed(2)}</td></tr>
            ))}</tbody>
          </table></div>
        )}
      </Section>

      <Section title="Suggestions (tickets)" count={day.suggestions.length}>
        {day.suggestions.length ? (
          <div className="table-wrap"><table>
            <thead><tr><th>Time</th><th>Model</th><th>Direction</th><th>Action</th><th>Entry / SL / Target</th><th>Validation</th><th>Result</th></tr></thead>
            <tbody>{day.suggestions.map((s, i) => (
              <tr key={i}><td className="small">{s.time}</td><td className="small">{s.predictor ?? '—'}</td><td className="small">{label(s.direction)}</td>
                <td className="small">{s.action ? label(s.action) : '—'}{s.lots ? ` · ${s.lots} lot` : ''}</td>
                <td className="mono small">{s.entry ?? '—'} / {s.stopLoss ?? '—'} / {s.target ?? '—'}</td>
                <td><span className={`badge ${s.validation === 'VALIDATED' ? 'pass' : 'fail'}`}>{s.validation}</span> <span className="muted small">{label(s.status)}</span></td>
                <td>{s.directionCorrect === null ? <span className="muted small">pending</span> : <span className={`badge ${s.directionCorrect ? 'pass' : 'fail'}`}>{s.directionCorrect ? 'direction right' : 'direction wrong'}</span>}</td></tr>
            ))}</tbody>
          </table></div>
        ) : <span className="muted small">No suggestion was made on this day.</span>}
        {day.suggestions.some(s => s.rationale) && (
          <ul className="small muted" style={{ margin: '8px 0 0', paddingLeft: 18 }}>
            {day.suggestions.filter(s => s.rationale).map((s, i) => <li key={i}>{s.time}: {s.rationale}</li>)}
          </ul>
        )}
      </Section>

      <Section title="Trades" count={day.trades.length}>
        {day.trades.length ? (
          <div className="table-wrap"><table>
            <thead><tr><th>Time</th><th>Mode</th><th>Action</th><th>Status</th><th>Exit</th><th>Result</th><th>P&amp;L</th></tr></thead>
            <tbody>{day.trades.map((x, i) => (
              <tr key={i}><td className="small">{x.time}</td><td className="small">{x.mode}</td><td className="small">{label(x.action)}</td><td className="small">{label(x.status)}</td>
                <td className="small">{x.exitReason ? label(x.exitReason) : '—'}</td>
                <td>{x.result ? <span className={`badge ${x.result === 'WIN' ? 'pass' : x.result === 'LOSS' ? 'fail' : ''}`}>{x.result}</span> : '—'}</td>
                <td className="mono">{money(x.pnl)}</td></tr>
            ))}</tbody>
          </table></div>
        ) : <span className="muted small">No trade was executed on this day.</span>}
      </Section>

      <Section title="Local models (laptop)">
        <p className="small" style={{ margin: '0 0 6px' }}>
          {day.local.predictions} forecast{day.local.predictions === 1 ? '' : 's'} saved
          {day.local.predictions ? ` · bullish ${day.local.outlooks.BULLISH ?? 0}, bearish ${day.local.outlooks.BEARISH ?? 0}, sideways ${day.local.outlooks.SIDEWAYS ?? 0}, no reliable ${day.local.outlooks.NO_RELIABLE_PREDICTION ?? 0}` : ''}
          {day.local.degraded ? ` · ${day.local.degraded} degraded` : ''}
        </p>
        {day.local.models?.length ? (
          <div className="table-wrap"><table>
            <thead><tr><th>Model</th><th>Horizon</th><th>Live accuracy</th><th>Brier</th><th>Beats baseline</th><th>Judged</th></tr></thead>
            <tbody>{day.local.models.map((m, i) => (
              <tr key={i}><td className="small">{m.model}</td><td>{m.horizon}d</td><td className="mono">{m.accuracy === null ? '—' : `${(m.accuracy * 100).toFixed(1)}%`}</td>
                <td className="mono">{m.brier ?? '—'}</td><td>{m.beats_baseline === null ? '—' : <span className={`badge ${m.beats_baseline ? 'pass' : 'fail'}`}>{m.beats_baseline ? 'yes' : 'no'}</span>}</td><td>{m.n}</td></tr>
            ))}</tbody>
          </table></div>
        ) : <span className="muted small">No live metrics saved for this day.</span>}
        {day.multipliers?.length ? <p className="small muted" style={{ margin: '8px 0 0' }}>Confidence multipliers: {day.multipliers.map(m => `${m.party === 'SYSTEM' ? 'System' : m.name ?? m.party} ${m.multiplier.toFixed(2)}× (tier ${m.tier})`).join(' · ')}</p> : null}
      </Section>
    </details>
  );
}

export function DailyLearningTab() {
  const { data, error, reload } = useApi(() => api.get<{ days: Day[]; generatedAt: string }>('/analysis/daily-learning?days=30'));
  return (
    <>
      <PageHead title="Daily Learning" sub="What the AI agents, AI models and local models learned each trading day, with that day's suggestions, trades and the improvements against the history. Read-only." />
      <ErrorNotice error={error} />
      <div className="grid grid-2" style={{ marginBottom: 14 }}>
        <div className="card">
          <h3 style={{ margin: '0 0 6px' }}>AI agents</h3>
          <p className="small muted" style={{ margin: 0 }}>Monitoring agents earn +5 trust on a clean day and lose 15 after more than 5 days below 85. They learn which checks fail and what to fix.</p>
        </div>
        <div className="card">
          <h3 style={{ margin: '0 0 6px' }}>AI models</h3>
          <p className="small muted" style={{ margin: 0 }}>Every enabled model votes each run. Its direction call is judged at 16:45 IST and its 30-day accuracy sets its vote weight. A winning trade raises the confidence multiplier; a loss lowers it.</p>
        </div>
        <div className="card">
          <h3 style={{ margin: '0 0 6px' }}>Local models</h3>
          <p className="small muted" style={{ margin: 0 }}>The laptop's XGBoost, LightGBM, GARCH and Markov models are scored on live forecasts against the walk-forward baseline. They are advisory only and never place orders.</p>
        </div>
      </div>

      <LogImprovement onSaved={reload} />
      {data && !data.days.length && <Empty title="No learning yet">Days appear here after the first analysis run. Each trading day is saved at the 16:45 IST EOD job.</Empty>}
      {data?.days.map((d, i) => <DayCard key={d.date} day={d} open={i === 0} />)}
    </>
  );
}
