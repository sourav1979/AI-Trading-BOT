// AI Forecast: output of the local (laptop) prediction engine — XGBoost, LightGBM, GARCH/EGARCH, regime model,
// Monte Carlo. Prediction-only and advisory; an expired forecast is always shown as STALE, never as live.
import { useEffect, useState } from 'react';
import { api, fmtTime } from '../../api';
import { Empty, ErrorNotice, PageHead, useAction, useApi } from '../common';

type Probs = { bearish: number; sideways: number; bullish: number };
type Range = { sigma_pct: number; expected_move_pts: number; range68: [number, number]; range95: [number, number] };
interface Horizon {
  reliable?: boolean; outlook: string; reason?: string; probabilities?: Probs; weights?: Record<string, number>;
  skill_vs_baseline?: Record<string, number>; model_probabilities: Record<string, Probs>; agreement?: string; model_tops?: Record<string, string>;
  max_prob_gap?: number | null; expected_range?: Range;
}
interface McHorizon { p_up: number; p_down: number; quantiles: Record<string, number>; touch: Record<string, { level: number; p_touch: number }> }
interface Forecast {
  id: string; createdAt: string; validUntil: string; trigger: string; engineVersion: string; spot: number | null; spotAt: string | null;
  outlook: string; status: string; primaryHorizon: number; regime: string | null; stale: boolean;
  horizons: Record<string, Horizon>;
  models: Record<string, { ok: boolean; health: string; version: string | null; error: string | null; latency_ms: number | null; warning?: string | null }>;
  volatility: { lead_model?: string; monte_carlo?: { paths: number; horizons: Record<string, McHorizon>; walkforward: Record<string, { coverage90?: number }> } } | null;
  data: { missing: string[]; inputs: Record<string, { ok: boolean; last: string | null; reason?: string; note?: string }>; directional_as_of: string; missingModels: string[];
    regime_detail?: { regime: string; probabilities: Record<string, number> } | null };
  factors: { model: string; feature: string; share?: number; value?: unknown }[] | null;
}
interface Metric { model: string; model_version: string; horizon: number; period: string; n: number; accuracy: number | null; balanced_accuracy: number | null; brier: number | null; log_loss: number | null;
  baseline_log_loss: number | null; beats_baseline: number | null; vol_error: number | null; range_coverage: number | null; updated_at: string }
interface Latest {
  inference?: { state: 'ONLINE' | 'OFFLINE' | 'NO_CYCLES'; since: string | null };
  forecast: Forecast | null; metrics: Metric[]; spot: { ts: string; close: number } | null;
  engine: { updatedAt: string; host: string | null; reported: string; online: boolean; overall: string; health: { issues?: string[]; models?: Record<string, { status: string; detail?: string; version?: string; latency_ms?: number }> } } | null;
}

const pct = (v?: number | null) => (v === null || v === undefined ? '—' : `${(v * 100).toFixed(1)}%`);
const num = (v?: number | null, dp = 0) => (v === null || v === undefined ? '—' : v.toLocaleString('en-IN', { maximumFractionDigits: dp }));
const tone = (s?: string) => (['RUNNING', 'OK', 'HEALTHY', 'AGREE'].includes(s ?? '') ? 'pass' : ['DEGRADED', 'VALIDATING', 'DISAGREE', 'STALE', 'NO_RELIABLE_PREDICTION'].includes(s ?? '') ? 'warn' : s ? 'fail' : '');
const label = (s?: string | null) => (s ?? '—').replace(/_/g, ' ');

function ProbBar({ p }: { p: Probs }) {
  return (
    <div style={{ display: 'flex', height: 10, borderRadius: 5, overflow: 'hidden', background: 'var(--surface-2)' }} aria-label={`bearish ${pct(p.bearish)}, sideways ${pct(p.sideways)}, bullish ${pct(p.bullish)}`}>
      <div style={{ width: `${p.bearish * 100}%`, background: 'var(--fail)' }} />
      <div style={{ width: `${p.sideways * 100}%`, background: 'var(--muted)' }} />
      <div style={{ width: `${p.bullish * 100}%`, background: 'var(--pass)' }} />
    </div>
  );
}

export function ForecastTab() {
  const { data, error, reload } = useApi(() => api.get<Latest>('/forecast/latest'));
  const explain = useAction();
  const [explanation, setExplanation] = useState<{ text: string; model: string; forecastId: string } | null>(null);
  const [h, setH] = useState<string | null>(null);
  useEffect(() => { const t = setInterval(reload, 60_000); return () => clearInterval(t); }, [reload]);

  const f = data?.forecast;
  const sel = h ?? (f?.horizons?.['1'] ? '1' : String(f?.primaryHorizon ?? 1));   // next trading day first
  const hz = f?.horizons?.[sel];
  const mc = f?.volatility?.monte_carlo?.horizons?.[sel];
  const dailyDays = Object.keys(f?.horizons ?? {}).filter(day => day !== '0').sort((a, b) => Number(a) - Number(b));
  const missingDays = Array.from({ length: 10 }, (_, i) => i + 1).filter(day => !dailyDays.includes(String(day)));
  const eng = data?.engine;
  const healthModels = eng?.online && eng.health?.models ? eng.health.models : null;
  const currentVersion = (model: string) => healthModels?.[model]?.version ?? f?.models?.[model]?.version;
  const currentMetrics = (data?.metrics ?? []).filter(m => m.model_version === currentVersion(m.model));
  const wf = currentMetrics.filter(m => m.period === 'walkforward');
  const live = currentMetrics.filter(m => m.period === 'live30d');
  const archivedLive = (data?.metrics ?? []).some(m => m.period === 'live30d' && m.model_version !== currentVersion(m.model));

  const runExplain = () => explain.run(async () => {
    const r = await api.post<{ explanation: string; model: string; forecastId: string }>('/forecast/explain');
    setExplanation({ text: r.explanation, model: r.model, forecastId: r.forecastId });
  });

  return (
    <>
      <PageHead title="AI Forecast" sub="Local statistical models on the laptop (XGBoost, LightGBM, GARCH, EGARCH, regime model, Monte Carlo). Prediction-only — these forecasts never place or change trades.">
        <button className="btn" onClick={reload}>Refresh</button>
        <button className="btn primary" onClick={runExplain} disabled={!f || explain.busy}>{explain.busy ? 'Explaining…' : 'Explain with AI'}</button>
      </PageHead>
      <ErrorNotice error={error ?? explain.error} />

      <div className="grid grid-4" style={{ marginBottom: 14 }}>
        <div className="card stat">
          <span className="label">Laptop engine</span>
          <span className="value"><span className={`badge ${tone(eng?.overall)}`}>{eng?.overall ?? 'NEVER CONNECTED'}</span></span>
          <span className="muted small">{eng ? `last seen ${fmtTime(eng.updatedAt)}${eng.online ? '' : ` · last reported ${eng.reported}`}` : 'start_models.bat on the laptop'}</span>
        </div>
        <div className="card stat">
          <span className="label">Latest NIFTY 1m close</span>
          <span className="value">{num(data?.spot?.close, 2)}</span>
          <span className="muted small">{data?.spot ? fmtTime(data.spot.ts) : 'no live data'}</span>
        </div>
        <div className="card stat">
          <span className="label">Outlook ({f?.primaryHorizon ?? '—'} trading days)</span>
          <span className="value"><span className={`badge ${f?.stale ? 'warn' : tone(f?.outlook)}`}>{f ? label(f.outlook) : '—'}</span></span>
          <span className="muted small">{f ? `status ${label(f.status)}` : 'no forecast yet'}</span>
        </div>
        <div className="card stat">
          <span className="label">Forecast time</span>
          <span className="value small">{f ? fmtTime(f.createdAt) : '—'}</span>
          <span className="small">{f ? (f.stale ? <span className="badge warn">STALE — expired {fmtTime(f.validUntil)}</span> : <span className="badge pass">valid until {fmtTime(f.validUntil)}</span>) : null}</span>
        </div>
      </div>

      {f?.stale && <div className="notice warn" style={{ marginBottom: 14 }}>This is the last forecast the laptop published. It has expired and is shown for reference only — it is not live.</div>}
      {data?.inference?.state === 'OFFLINE' && <div className="notice warn" style={{ marginBottom: 14 }}><strong>Stale forecast.</strong> Local models offline since {data.inference.since ? new Date(data.inference.since).toLocaleString() : 'unknown'}: the laptop did not answer the last prediction cycle. No local-model prediction is published until it answers again.</div>}
      {eng && !eng.online && <div className="notice warn" style={{ marginBottom: 14 }}>The laptop engine has not reported for over 20 minutes (laptop off or engine stopped). Existing trades are unaffected — the forecast system is display/advisory only.</div>}

      {!f ? <div className="card"><Empty title="No forecast yet">Run start_models.bat on the laptop. The first start trains and walk-forward-tests every model (about 5 minutes), then publishes a forecast here.</Empty></div> : (
        <>
          <div className="card" style={{ marginBottom: 14 }}>
            <div className="row" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
              <h2>Direction by horizon</h2>
              <div className="row">{Object.keys(f.horizons).map(k => (
                <button key={k} className={`btn ${sel === k ? 'primary' : ''}`} onClick={() => setH(k)} title={k === '0' ? "Today's running session: now → today's close" : undefined}>{k === '0' ? 'Today (0d)' : `${k}d`}</button>
              ))}</div>
            </div>
            {hz && (
              <div className="stack">
                <div className="row">
                  <span className={`badge ${tone(hz.outlook)}`}>{label(hz.outlook)}</span>
                  {hz.agreement && <span className={`badge ${tone(hz.agreement)}`}>XGBoost vs LightGBM: {hz.agreement}</span>}
                  {hz.reason && <span className="muted small">{hz.reason}</span>}
                </div>
                {hz.probabilities && (
                  <div>
                    <ProbBar p={hz.probabilities} />
                    <div className="row small" style={{ marginTop: 4 }}>Combined (validated models): bearish {pct(hz.probabilities.bearish)} · sideways {pct(hz.probabilities.sideways)} · bullish {pct(hz.probabilities.bullish)}
                      <span className="muted">weights {Object.entries(hz.weights ?? {}).map(([m, w]) => `${m} ${w}`).join(', ')}</span></div>
                  </div>
                )}
                <div className="table-wrap"><table>
                  <thead><tr><th>Model</th><th>Bearish</th><th>Sideways</th><th>Bullish</th><th>Used in combined</th></tr></thead>
                  <tbody>{Object.entries(hz.model_probabilities).map(([m, p]) => (
                    <tr key={m}><td>{m}</td><td className="mono">{pct(p.bearish)}</td><td className="mono">{pct(p.sideways)}</td><td className="mono">{pct(p.bullish)}</td>
                      <td>{hz.weights?.[m] ? <span className="badge pass">yes · skill {pct(hz.skill_vs_baseline?.[m])}</span> : <span className="badge warn">no — not validated vs baseline</span>}</td></tr>
                  ))}</tbody>
                </table></div>
              </div>
            )}
            <h3 style={{ marginTop: 18, marginBottom: 6 }}>Daily forecast summary</h3>
            <div className="muted small" style={{ marginBottom: 8 }}>Measured from the latest completed daily close. Shown horizons: {dailyDays.join(', ')} trading days. {missingDays.length > 0 && `No forecast for ${missingDays.join(', ')}d.`} Today (0d) is a separate intraday model.</div>
            <div className="table-wrap"><table>
              <thead><tr><th>Trading days ahead</th><th>Validated direction</th><th>Estimated 68% range</th><th>Why direction is withheld</th></tr></thead>
              <tbody>{dailyDays.map(day => {
                const forecast = f.horizons[day];
                return (
                <tr key={day}>
                  <td><button className={`btn ${sel === day ? 'primary' : ''}`} onClick={() => setH(day)}>{day}d</button></td>
                  <td><span className={`badge ${tone(forecast.outlook)}`}>{forecast.reliable ? label(forecast.outlook) : 'NO RELIABLE PREDICTION'}</span></td>
                  <td className="mono">{forecast.expected_range ? `${num(forecast.expected_range.range68[0])} – ${num(forecast.expected_range.range68[1])}` : '—'}</td>
                  <td className="small muted">{forecast.reliable ? '—' : forecast.reason ?? 'Not validated'}</td>
                </tr>
              ); })}</tbody>
            </table></div>
            <div className="muted small" style={{ marginTop: 6 }}>Ranges estimate possible movement and do not indicate bullish or bearish direction. The model probabilities above are unvalidated when direction is withheld.</div>
          </div>

          <div className="grid grid-2">
            <div className="card">
              <h2 style={{ marginBottom: 10 }}>Expected range ({sel === '0' ? "to today's close" : `${sel}d`}) · {f.volatility?.lead_model?.toUpperCase() ?? '—'}</h2>
              {hz?.expected_range ? (
                <div className="stack small">
                  <div>σ {sel === '0' ? "to today's close" : `over ${sel} day(s)`}: <strong>{hz.expected_range.sigma_pct}%</strong> (≈ {num(hz.expected_range.expected_move_pts)} pts) from spot {num(f.spot, 2)}</div>
                  <div>68% range: <span className="mono">{num(hz.expected_range.range68[0])} – {num(hz.expected_range.range68[1])}</span></div>
                  <div>95% range: <span className="mono">{num(hz.expected_range.range95[0])} – {num(hz.expected_range.range95[1])}</span></div>
                  <div className="muted">Volatility is not a directional signal. Ranges assume normally distributed h-day log returns with the GARCH variance.</div>
                </div>
              ) : <Empty title="Volatility model unavailable" />}
            </div>
            <div className="card">
              <h2 style={{ marginBottom: 10 }}>Market regime</h2>
              {f.data.regime_detail ? (
                <div className="stack small">
                  <span className={`badge ${f.regime === 'HIGH_VOLATILITY' ? 'warn' : ''}`} style={{ alignSelf: 'flex-start' }}>{label(f.regime)}</span>
                  {Object.entries(f.data.regime_detail.probabilities).map(([k, v]) => <div key={k} className="row"><span style={{ width: 150 }}>{label(k)}</span><span className="mono">{pct(v)}</span></div>)}
                  <div className="muted">Hidden Markov (Markov-switching) model, filtered probabilities — uses no future data.</div>
                </div>
              ) : <Empty title="Regime model unavailable">{f.models.hmm?.error ?? ''}</Empty>}
            </div>
          </div>

          {mc && (
            <div className="card">
              <h2 style={{ marginBottom: 10 }}>Monte Carlo ({sel}d) — simulated, not observed probabilities</h2>
              <div className="row small" style={{ marginBottom: 8 }}>
                <span>P(up) {pct(mc.p_up)} · P(down) {pct(mc.p_down)}</span>
                <span className="mono">5% {num(mc.quantiles.p5)} · 25% {num(mc.quantiles.p25)} · median {num(mc.quantiles.p50)} · 75% {num(mc.quantiles.p75)} · 95% {num(mc.quantiles.p95)}</span>
              </div>
              <div className="row small">{Object.entries(mc.touch).map(([k, v]) => <span key={k} className="badge">{k} ({num(v.level)}): {pct(v.p_touch)}</span>)}</div>
              <div className="muted small" style={{ marginTop: 6 }}>{f.volatility?.monte_carlo?.paths} GARCH-filtered bootstrap paths. Walk-forward 90% interval coverage: {pct(f.volatility?.monte_carlo?.walkforward?.[sel]?.coverage90)}.</div>
            </div>
          )}

          <div className="grid grid-2">
            <div className="card">
              <h2 style={{ marginBottom: 10 }}>Model health</h2>
              <div className="table-wrap"><table>
                <thead><tr><th>Model</th><th>Status</th><th>Version</th><th>Latency</th></tr></thead>
                <tbody>{Object.entries(f.models).map(([m, snapshot]) => {
                  const current = healthModels?.[m];
                  const s = current ? { ...snapshot, ok: true, health: current.status, version: current.version ?? snapshot.version,
                    latency_ms: current.latency_ms ?? snapshot.latency_ms, error: current.detail ?? null, warning: null } : snapshot;
                  return (
                  <tr key={m}><td>{m}</td><td><span className={`badge ${s.ok ? tone(s.health) : 'fail'}`}>{s.ok ? s.health : s.health ?? 'UNAVAILABLE'}</span>{s.error && <div className="muted small">{s.error.slice(0, 120)}</div>}{s.warning && <div className="muted small">{s.warning}</div>}</td>
                    <td className="small mono">{s.version ?? '—'}</td><td className="mono small">{s.latency_ms ? `${s.latency_ms} ms` : '—'}</td></tr>
                ); })}</tbody>
              </table></div>
              {eng?.health?.issues?.length ? <div className="notice warn small" style={{ marginTop: 10 }}>{eng.health.issues.slice(0, 6).map(i => <div key={i}>• {i}</div>)}</div> : null}
            </div>
            <div className="card">
              <h2 style={{ marginBottom: 10 }}>Data freshness</h2>
              <div className="small muted" style={{ marginBottom: 6 }}>Directional models use completed sessions up to {f.data.directional_as_of}.</div>
              <div className="table-wrap"><table>
                <thead><tr><th>Input</th><th>Status</th><th>Latest</th></tr></thead>
                <tbody>{Object.entries(f.data.inputs).map(([k, v]) => (
                  <tr key={k}><td>{label(k)}</td><td><span className={`badge ${v.ok ? 'pass' : 'warn'}`}>{v.ok ? 'OK' : 'MISSING / STALE'}</span>{(v.reason || v.note) && <div className="muted small">{v.reason ?? v.note}</div>}</td><td className="small mono">{v.last ?? '—'}</td></tr>
                ))}</tbody>
              </table></div>
            </div>
          </div>
        </>
      )}

      {explanation && explanation.forecastId === f?.id && (
        <div className="card">
          <h2 style={{ marginBottom: 10 }}>AI explanation <span className="muted small">({explanation.model}) — based only on the stored model numbers</span></h2>
          <pre className="small" style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{explanation.text}</pre>
        </div>
      )}

      <div className="card">
        <h2 style={{ marginBottom: 10 }}>Out-of-sample accuracy</h2>
        {!wf.length ? <Empty title="No current metrics yet">Walk-forward results for the current model versions appear after training.</Empty> : (
          <div className="table-wrap"><table>
            <thead><tr><th>Model</th><th>Version</th><th>Horizon</th><th>Period</th><th>n</th><th>Accuracy</th><th>Balanced</th><th>Log-loss (baseline)</th><th>Brier</th><th>σ error</th><th>Range coverage</th><th>Beats baseline</th></tr></thead>
            <tbody>{[...wf, ...live].map(m => (
              <tr key={`${m.model}-${m.model_version}-${m.horizon}-${m.period}`}>
                <td>{m.model}</td><td className="small mono">{m.model_version}</td><td>{m.horizon}d</td><td className="small">{m.period}</td><td className="mono">{m.n}</td><td className="mono">{pct(m.accuracy)}</td><td className="mono">{pct(m.balanced_accuracy)}</td>
                <td className="mono">{m.log_loss ?? '—'}{m.baseline_log_loss ? ` (${m.baseline_log_loss})` : ''}</td><td className="mono">{m.brier ?? '—'}</td><td className="mono">{m.vol_error ?? '—'}</td>
                <td className="mono">{pct(m.range_coverage)}</td><td>{m.beats_baseline === null ? '—' : <span className={`badge ${m.beats_baseline ? 'pass' : 'warn'}`}>{m.beats_baseline ? 'yes' : 'no'}</span>}</td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
        {wf.length > 0 && !live.length && <div className="notice warn small" style={{ marginTop: 8 }}>Current model versions have no judged live forecasts yet. Live accuracy will appear after forecasts reach their target dates.</div>}
        {archivedLive && <div className="muted small" style={{ marginTop: 8 }}>Live scores from older model versions are hidden because they cannot validate the current artifacts.</div>}
        <div className="muted small" style={{ marginTop: 8 }}>Chronological walk-forward with an h-day purge gap. Directional models count as validated only if their log-loss beats the class-frequency baseline with statistical significance. Past accuracy does not guarantee future results.</div>
      </div>
    </>
  );
}
