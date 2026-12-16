// AI Usage: tokens used by each API-connected AI model per analysis run and per trade, totals, estimated cost from
// the prices entered in Settings → AI, and whether a model is exhausted and when it should work again.
import { useEffect, useState } from 'react';
import { api, fmtTime } from '../../api';
import { Empty, ErrorNotice, PageHead, useApi } from '../common';

type Num = number | null;
interface Total { calls: number; errors: number; inTok: number; outTok: number; cost: Num }
interface Line { providerId: string; name: string; purpose?: string; calls: number; errors: number; inTok: number; outTok: number; cost: Num }
interface Model {
  id: string; name: string; providerType: string; model: string; enabled: boolean; tested: boolean; decisionModel?: boolean;
  budgets: { calls: Num; tokens: Num }; price: { in: Num; out: Num; currency: 'USD' | 'INR' };
  exhausted: { kind: 'BUDGET' | 'QUOTA' | 'CREDITS'; since: string; detail: string | null; reviveAt: string | null; basis: string | null; nextCheckAt: string | null } | null;
  today: Total; last7d: Total; last30d: Total; byPurpose30d: { purpose: string; calls: number; inTok: number; outTok: number; cost: Num }[];
}
interface AgentUse {
  agent: string; trust: number; generation: number; state: string;
  discussion: { providerId: string; name: string; calls: number; failed: number; inTok: number; outTok: number }[];
  knowledge: { lessons: number; latestLesson: string | null; proposals: number; accepted: number };
}
interface Usage {
  generatedAt: string; models: Model[]; agents: AgentUse[];
  daily: { day: string; providerId: string; tokens: number; cost: Num }[];
  runs: { id: string; at: string; trigger: string; status: string; detail: string | null; models: Line[] }[];
  trades: { id: string; opened_at: string; closed_at: string | null; venue: string; mode: string; action: string; status: string; pnl: Num; analysis: Line[]; review: Line[] }[];
}

const n = (v: number) => v.toLocaleString('en-IN');
const PURPOSE: Record<string, string> = { DECISION: 'decision vote / trade check', ANALYSIS: 'prediction', REFINER: 'refiner', REVIEW: 'trade review', CHAT: 'chat', EXPLAIN: 'forecast explain', TEST: 'test', RECHECK: 'revive check' };
const KIND: Record<string, string> = { BUDGET: 'Daily budget used up', QUOTA: 'Provider quota / rate limit', CREDITS: 'Provider credits used up' };

function money(lines: { providerId?: string; cost: Num }[], models: Model[]) {
  const cur = (id?: string) => models.find(m => m.id === id)?.price.currency ?? 'USD';
  const sums: Record<string, number> = {};
  for (const l of lines) if (l.cost !== null) sums[cur(l.providerId)] = (sums[cur(l.providerId)] ?? 0) + l.cost;
  const parts = Object.entries(sums).map(([c, v]) => `${c === 'INR' ? '₹' : '$'}${v.toFixed(v < 1 ? 4 : 2)}`);
  return parts.length ? parts.join(' + ') : '—';
}
const sym = (m: Model) => (m.price.currency === 'INR' ? '₹' : '$');
const costText = (m: Model, c: Num) => (c === null ? '—' : `${sym(m)}${c.toFixed(c < 1 ? 4 : 2)}`);

function countdown(iso: string | null, now: number) {
  if (!iso) return null;
  const s = Math.round((Date.parse(iso) - now) / 1000);
  if (s <= 0) return 'due now';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `in ${h} h ${m} min` : `in ${m} min ${s % 60} s`;
}

function Lines({ lines }: { lines: Line[] }) {
  if (!lines.length) return <span className="muted">—</span>;
  return <>{lines.map((l, i) => (
    <div key={i} className="small">
      <strong>{l.name}</strong> {l.purpose ? <span className="muted">{PURPOSE[l.purpose] ?? l.purpose}</span> : null} · {n(l.inTok)} in / {n(l.outTok)} out
      {l.calls > 1 ? ` · ${l.calls} calls` : ''}{l.errors ? <span className="badge fail" style={{ marginLeft: 4 }}>{l.errors} failed</span> : null}
    </div>
  ))}</>;
}

function ModelCard({ m, now }: { m: Model; now: number }) {
  const status = !m.enabled ? <span className="badge">Disabled</span> : m.exhausted ? <span className="badge fail">Exhausted</span> : m.tested ? <span className="badge pass">Available</span> : <span className="badge warn">Not tested</span>;
  const budgetTok = m.budgets.tokens ? Math.min(100, ((m.today.inTok + m.today.outTok) / m.budgets.tokens) * 100) : null;
  return (
    <div className="card" style={{ margin: 0 }}>
      <div className="row"><strong>{m.name}</strong>{status}{m.decisionModel && <span className="badge warn" title="Bills input tokens only; cost is the exact amount OpenRouter reports">Decision model</span>}<span className="spacer" /><span className="muted small mono">{m.providerType} · {m.model}</span></div>
      {m.exhausted && (
        <div className="notice fail small" style={{ marginTop: 8 }}>
          <strong>{KIND[m.exhausted.kind]}</strong> since {fmtTime(m.exhausted.since)}<br />
          {m.exhausted.reviveAt ? <>Expected to work again <strong>{fmtTime(m.exhausted.reviveAt)}</strong> ({countdown(m.exhausted.reviveAt, now)})</> : <>Works again <strong>after you top up</strong> the provider account</>}
          <br /><span className="muted">{m.exhausted.basis}{m.exhausted.nextCheckAt ? ` · next automatic re-check ${fmtTime(m.exhausted.nextCheckAt)}` : ''}</span>
          {m.exhausted.detail && <><br /><span className="muted mono">{m.exhausted.detail.slice(0, 200)}</span></>}
        </div>
      )}
      <div className="table-wrap" style={{ marginTop: 8 }}><table>
        <thead><tr><th></th><th>Calls</th><th>Input tokens</th><th>Output tokens</th><th>Est. cost</th></tr></thead>
        <tbody>{([['Today', m.today], ['7 days', m.last7d], ['30 days', m.last30d]] as const).map(([k, t]) => (
          <tr key={k}><td>{k}</td><td className="mono">{n(t.calls)}{t.errors ? <span className="muted"> ({t.errors} failed)</span> : null}</td><td className="mono">{n(t.inTok)}</td><td className="mono">{n(t.outTok)}</td><td className="mono">{costText(m, t.cost)}</td></tr>
        ))}</tbody>
      </table></div>
      <p className="muted small" style={{ marginTop: 6 }}>
        Daily budget: {m.budgets.calls ? `${m.today.calls}/${m.budgets.calls} calls` : 'no call limit'} · {m.budgets.tokens ? `${n(m.today.inTok + m.today.outTok)}/${n(m.budgets.tokens)} tokens (${budgetTok!.toFixed(0)}%)` : 'no token limit'} — resets 05:30 IST.
        {' '}Price: {m.price.in === null && m.price.out === null ? 'not set (Settings → AI → Edit)' : `${sym(m)}${m.price.in ?? 0} in / ${sym(m)}${m.price.out ?? 0} out per 1M tokens`}.
      </p>
      {m.byPurpose30d.length > 0 && <p className="small" style={{ marginTop: 4 }}>30 days by use: {m.byPurpose30d.map(b => `${PURPOSE[b.purpose] ?? b.purpose} ${n(b.inTok + b.outTok)}`).join(' · ')}</p>}
    </div>
  );
}

export function AiUsageTab() {
  const { data, error, reload } = useApi(() => api.get<Usage>('/ai-usage'));
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const id = setInterval(() => { setNow(Date.now()); }, 1000); return () => clearInterval(id); }, []);
  useEffect(() => { const id = setInterval(() => { if (!document.hidden) reload(); }, 60_000); return () => clearInterval(id); }, [reload]);
  const models = data?.models ?? [];
  const days = [...new Set(data?.daily.map(d => d.day) ?? [])].sort().reverse();
  return (
    <>
      <PageHead title="AI Usage" sub="Tokens used by API-connected AI models per analysis run and per trade, estimated cost and exhausted / revive status. The local ML models and the engine agents use no tokens, so they are not listed.">
        {data && <span className="muted small">updated {fmtTime(data.generatedAt)}</span>}
        <button className="btn" onClick={reload}>Refresh</button>
      </PageHead>
      <ErrorNotice error={error} />
      {data && !models.length && <div className="card"><Empty title="No AI models connected">Add one in Settings → AI.</Empty></div>}
      <div className="grid grid-2">{models.map(m => <ModelCard key={m.id} m={m} now={now} />)}</div>

      <div className="card" style={{ marginTop: 14 }}>
        <h2 style={{ marginBottom: 4 }}>Per analysis run</h2>
        <p className="muted small" style={{ marginBottom: 10 }}>Every model's prediction and the refiner, per run (the last 40 runs; tokens are tracked per run from this release onward).</p>
        {data && !data.runs.length ? <Empty title="No analysis runs yet" /> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Time</th><th>Trigger · status</th><th>Tokens by model</th><th>Total tokens</th><th>Est. cost</th></tr></thead>
            <tbody>{data?.runs.map(r => (
              <tr key={r.id}>
                <td className="small">{fmtTime(r.at)}</td><td className="small">{r.trigger}<br /><span className="muted">{r.status.replace(/_/g, ' ')}</span></td>
                <td>{r.models.length ? <Lines lines={r.models} /> : <span className="muted small">{['BLOCKED', 'SKIPPED_NOT_READY'].includes(r.status) ? 'no AI call (skipped before the models)' : 'not tracked (older run)'}</span>}</td>
                <td className="mono">{n(r.models.reduce((a, l) => a + l.inTok + l.outTok, 0))}</td><td className="mono">{money(r.models, models)}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>

      <div className="card">
        <h2 style={{ marginBottom: 4 }}>Per trade</h2>
        <p className="muted small" style={{ marginBottom: 10 }}>Placing an order uses no tokens. A trade's tokens are the analysis run that produced its ticket plus the AI review agent's HOLD / ADJUST / EXIT decisions while it was open.</p>
        {data && !data.trades.length ? <Empty title="No trades in the last 30 days" /> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Opened</th><th>Trade</th><th>Analysis (ticket)</th><th>Review decisions</th><th>Total tokens</th><th>Est. cost</th></tr></thead>
            <tbody>{data?.trades.map(t => {
              const all = [...t.analysis, ...t.review];
              return (
                <tr key={t.id}>
                  <td className="small">{fmtTime(t.opened_at)}<br /><span className="muted">{t.closed_at ? `closed ${fmtTime(t.closed_at)}` : t.status.toLowerCase()}</span></td>
                  <td className="small">{t.action.replace(/_/g, ' ')}<br /><span className="muted">{t.venue} · {t.mode}{t.pnl !== null ? ` · ₹${n(t.pnl)}` : ''}</span></td>
                  <td><Lines lines={t.analysis} /></td><td><Lines lines={t.review} /></td>
                  <td className="mono">{n(all.reduce((a, l) => a + l.inTok + l.outTok, 0))}</td><td className="mono">{money(all, models)}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
        )}
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <h2 style={{ marginBottom: 4 }}>Agents: models, tokens and learning</h2>
        <p className="muted small" style={{ marginBottom: 10 }}>Discussion calls per agent over the last 30 days, the models each agent used and the tokens it consumed. Learning shows lessons kept, improvement proposals made and how many were accepted. Prediction-pipeline calls are not yet tagged to a single agent, so they appear in the model cards above.</p>
        {data && !data.agents.length ? <Empty title="No agents registered" /> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Agent</th><th>Trust · generation</th><th>Discussion calls (failed)</th><th>Models used (calls)</th><th>Tokens in / out</th><th>Learning</th></tr></thead>
            <tbody>{data?.agents.map(a => {
              const calls = a.discussion.reduce((s, d) => s + d.calls, 0), failed = a.discussion.reduce((s, d) => s + d.failed, 0);
              const inTok = a.discussion.reduce((s, d) => s + d.inTok, 0), outTok = a.discussion.reduce((s, d) => s + d.outTok, 0);
              return (
                <tr key={a.agent}>
                  <td className="small">{a.agent.replace(/_/g, ' ')}</td>
                  <td className="small">{a.trust} · gen {a.generation}<br /><span className="muted">{a.state.toLowerCase()}</span></td>
                  <td className="mono">{calls}{failed ? ` (${failed})` : ''}</td>
                  <td className="small">{a.discussion.length ? a.discussion.map(d => `${d.name} (${d.calls})`).join(', ') : <span className="muted">none in 30 days</span>}</td>
                  <td className="mono">{n(inTok)} / {n(outTok)}</td>
                  <td className="small">{a.knowledge.lessons} lessons · {a.knowledge.proposals} proposals ({a.knowledge.accepted} accepted)
                    {a.knowledge.latestLesson && <><br /><span className="muted">{a.knowledge.latestLesson.slice(0, 140)}</span></>}</td>
                </tr>
              );
            })}</tbody>
          </table></div>
        )}
      </div>

      <div className="card">
        <h2 style={{ marginBottom: 10 }}>Daily tokens (IST days, last 30)</h2>
        {!days.length ? <Empty title="No usage yet" /> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Day</th>{models.map(m => <th key={m.id}>{m.name}</th>)}<th>Est. cost</th></tr></thead>
            <tbody>{days.map(d => {
              const rows = data!.daily.filter(x => x.day === d);
              return <tr key={d}><td className="small">{d}</td>{models.map(m => <td key={m.id} className="mono">{n(rows.find(x => x.providerId === m.id)?.tokens ?? 0)}</td>)}<td className="mono">{money(rows, models)}</td></tr>;
            })}</tbody>
          </table></div>
        )}
      </div>
    </>
  );
}
