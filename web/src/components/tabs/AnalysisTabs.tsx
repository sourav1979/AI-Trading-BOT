// Live Analysis (Phase 3 engine), AI Suggestion (tickets + paper trades), AI Chat and Learning Graph (Phase 4).
import { useEffect, useRef, useState } from 'react';
import { api, fmtTime } from '../../api';
import { latestPredictionOutage } from '../../analysisState';
import { ConfirmButton, Empty, ErrorNotice, PageHead, useAction, useApi } from '../common';
import { ChartBoundary, NiftyChart } from '../NiftyChart';
import { ArchitectureGraph3D } from './ArchitectureGraph3D';
import { WorkflowMonitor } from './WorkflowMonitor';
import { TradeDetail } from '../TradeDetail';
import { AgentProgressChart, type AgentPoint, type AgentTrend, type TrustEvent } from '../AgentProgressChart';

type Num = number | null;
interface Snapshot {
  at: string; sessionDate: string | null; live: boolean; istTime: string; spot: Num; futures: Num; basis: Num; vix: Num;
  dayOpen: Num; dayHigh: Num; dayLow: Num; prevClose: Num; changePct: Num; lotSize: number;
  indicators: { vwap: Num; poc: Num; superTrend: { value: number; direction: string } | null; macd: { line: number; signal: number; hist: number; lastCross: string | null; crossBarsAgo: Num } | null;
    adx: { adx: number; plusDi: number; minusDi: number } | null; atr5m: Num; atrDaily: Num; cpr: { pivot: number; tc: number; bc: number; r1: number; s1: number; widthPct: number } | null; ema20_5m: Num };
  options: { expiry: string | null; chainAt: string | null; atmStrike: Num; pcr: { oi: Num; volume: Num }; walls: { resistance: Wall | null; support: Wall | null } | null;
    atmIvPct: Num; ivPercentile: Num; straddle: Num; daysToExpiry: Num };
  risk: { expectedMove: { vixMove: Num; ocMove: Num; blended: Num }; expectedMoveToExpiry: Num; exhaustionPct: Num; volConfidence: number; breakeven: { premium: number; requiredPts: number; availablePts: Num; ok: boolean } | null };
  gap: { gapPct: Num; active: boolean; state: string; openingRange: { high: number; low: number } | null; backingScore: Num; passScore: number; conditions: { name: string; pass: boolean; detail: string }[] };
  macro: { factor: number; label: string; avgEquityChangePct: number; dxyChangePct: number; crudeChangePct: number };
  score: { baseline: number; components: Record<string, number> };
  direction: 'BULLISH' | 'BEARISH' | 'NEUTRAL';
  recommendation: { action: string; legs: { side: string; option_type: string; strike: number; ltp: Num }[]; netPremium: Num; stopLoss: Num; target: Num };
  blocks: string[]; debitBlocks?: string[]; intradayEntryOpen?: boolean; intradayCutoff?: string; tier: number; dataAges: Record<string, Num>;
  intel?: Intel;
  neutralCandidates?: { action: string; eligible: boolean; reason: string; netPremium: Num }[];
}
interface Wall { strike: number; oi: number; freshPct: Num; distance: number }
interface OiVelocity { lookbackMin: number; strikes: number; ceChgPct: Num; peChgPct: Num; pattern: string | null }
interface Intel {
  breadth: { coverage: number; score: Num; moves: Record<string, Num>; divergence: string | null; reason: string };
  oiVelocity: { fiveMin: OiVelocity | null; fifteenMin: OiVelocity | null };
  strategy: { regime: string | null; allowed: string | null; rule: string };
}
const HEAVYWEIGHT_NAMES: Record<string, string> = { HDFCBANK: 'HDFC Bank', RELIANCE: 'Reliance', ICICIBANK: 'ICICI Bank', INFY: 'Infosys', TCS: 'TCS' };

const f = (v: Num | undefined, dp = 2) => (v === null || v === undefined ? '—' : v.toLocaleString('en-IN', { maximumFractionDigits: dp }));
const dirBadge = (d: string) => <span className={`badge ${d === 'BULLISH' ? 'pass' : d === 'BEARISH' ? 'fail' : ''}`}>{d === 'BULLISH' ? '▲' : d === 'BEARISH' ? '▼' : '◆'} {d}</span>;

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return <div className="card stat"><span className="label">{label}</span><span className="value">{value}</span>{sub && <span className="muted small">{sub}</span>}</div>;
}

function Rows({ rows }: { rows: [string, string][] }) {
  return <div className="table-wrap"><table><tbody>{rows.map(([k, v]) => <tr key={k}><td>{k}</td><td className="mono">{v}</td></tr>)}</tbody></table></div>;
}

const oiText = (v: OiVelocity | null) => v
  ? `${v.pattern ? v.pattern.replace(/_/g, ' ').toLowerCase() : 'no clear pattern'} · calls ${v.ceChgPct ?? '—'}% · puts ${v.peChgPct ?? '—'}% (${v.lookbackMin} min, ${v.strikes} strikes)`
  : '—';

function intelRows(i: Intel): [string, string][] {
  const b = i.breadth;
  return [
    ['Heavyweight breadth', b.score !== null ? `${b.score > 0 ? '+' : ''}${b.score} (${b.coverage}/5 priced)` : `not enough data (${b.coverage}/5 priced)`],
    ...Object.entries(b.moves).map(([k, v]): [string, string] => [HEAVYWEIGHT_NAMES[k] ?? k, v === null ? '—' : `${v > 0 ? '+' : ''}${v}%`]),
    ['Constituent divergence', b.divergence ? `${b.divergence.toLowerCase()}: ${b.reason}` : 'none'],
    ['OI velocity, 5 min', oiText(i.oiVelocity.fiveMin)],
    ['OI velocity, 15 min', oiText(i.oiVelocity.fifteenMin)],
    ['IV strategy', i.strategy.allowed ? `${i.strategy.allowed.replace(/_/g, ' ').toLowerCase()}: ${i.strategy.rule}` : i.strategy.rule],
  ];
}

export function LiveAnalysisTab() {
  const { data, error, reload } = useApi(() => api.get<{ snapshot: Snapshot }>('/analysis/snapshot'));
  useEffect(() => { const id = setInterval(() => { if (!document.hidden) reload(); }, 60_000); return () => clearInterval(id); }, [reload]);
  const s = data?.snapshot;
  return (
    <>
      <PageHead title="Live Analysis" sub="Deterministic NIFTY engine: indicators, option-chain metrics, gap dead-band, macro regime and the baseline score. No AI tokens.">
        {s && <span className="muted small">{s.live ? 'Live' : `Market closed — session ${s.sessionDate ?? '—'}`} · computed {fmtTime(s.at)}</span>}
        <button className="btn" onClick={reload}>Refresh</button>
      </PageHead>
      <ErrorNotice error={error} />
      {s && (
        <>
          <div className="grid grid-4" style={{ marginBottom: 14 }}>
            <Stat label="NIFTY" value={f(s.spot)} sub={s.changePct !== null ? `${s.changePct >= 0 ? '▲' : '▼'} ${Math.abs(s.changePct).toFixed(2)}% vs ${f(s.prevClose)}` : undefined} />
            <Stat label="India VIX" value={f(s.vix)} sub={`IV percentile ${f(s.options.ivPercentile, 1)}`} />
            <Stat label="Baseline score" value={`${s.score.baseline > 0 ? '+' : ''}${s.score.baseline}`} sub="−100 bearish … +100 bullish" />
            <div className="card stat"><span className="label">Engine direction</span><span className="value">{dirBadge(s.direction)}</span><span className="muted small">{s.recommendation.action.replace(/_/g, ' ')}{s.tier ? ` · Tier ${s.tier}` : ''}</span></div>
          </div>
          {!!s.neutralCandidates?.length && <div className="card"><h2>Neutral strategy candidates</h2><p className="small muted">Quoted candidates for AI review. A candidate must pass consensus, timing, margin and stop-loss checks before execution.</p>{s.neutralCandidates.map(c => <p className="small" key={c.action}><strong>{c.action.replace(/_/g, ' ')}</strong> · {c.eligible ? `quoted net premium ${f(c.netPremium)}` : 'unavailable'} · {c.reason}</p>)}</div>}
          {s.blocks.length > 0 && <div className="notice warn" style={{ marginBottom: 14 }}><strong>Fresh entries blocked:</strong><ul style={{ margin: '6px 0 0 18px' }}>{s.blocks.map(b => <li key={b}>{b}</li>)}</ul></div>}
          {s.live && s.intradayEntryOpen === false && <div className="notice warn" style={{ marginBottom: 14 }}><strong>Intraday entries closed</strong> after {s.intradayCutoff} IST — the AI may still open positional (hedged) trades until 14:00, when the auto analysis stops.</div>}
          {!!s.debitBlocks?.length && <div className="notice warn" style={{ marginBottom: 14 }}><strong>Option buying blocked</strong> (credit trades still allowed with short strikes beyond the day's range and half the expected move):<ul style={{ margin: '6px 0 0 18px' }}>{s.debitBlocks.map(b => <li key={b}>{b}</li>)}</ul></div>}
          <div className="grid grid-2">
            <div className="card"><h2 style={{ marginBottom: 10 }}>Price indicators (5-min)</h2><Rows rows={[
              ['VWAP (futures volume, spot terms)', f(s.indicators.vwap)], ['Volume Profile POC', f(s.indicators.poc)],
              ['SuperTrend (10,3)', s.indicators.superTrend ? `${s.indicators.superTrend.direction} @ ${f(s.indicators.superTrend.value)}` : '—'],
              ['MACD (12,26,9)', s.indicators.macd ? `hist ${s.indicators.macd.hist} · ${s.indicators.macd.lastCross ?? 'no'} cross ${s.indicators.macd.crossBarsAgo ?? '—'} bars ago` : '—'],
              ['ADX (14)', s.indicators.adx ? `${s.indicators.adx.adx} (+DI ${s.indicators.adx.plusDi} / −DI ${s.indicators.adx.minusDi})` : '—'],
              ['ATR 5-min / daily', `${f(s.indicators.atr5m)} / ${f(s.indicators.atrDaily)}`],
              ['CPR (TC / P / BC)', s.indicators.cpr ? `${s.indicators.cpr.tc} / ${s.indicators.cpr.pivot} / ${s.indicators.cpr.bc} (width ${s.indicators.cpr.widthPct}%)` : '—'],
              ['Day open / high / low', `${f(s.dayOpen)} / ${f(s.dayHigh)} / ${f(s.dayLow)}`], ['Futures basis', f(s.basis)],
            ]} /></div>
            <div className="card"><h2 style={{ marginBottom: 10 }}>Options ({s.options.expiry ?? 'no chain'})</h2><Rows rows={[
              ['PCR OI / volume', `${f(s.options.pcr.oi, 3)} / ${f(s.options.pcr.volume, 3)}`], ['ATM strike / straddle', `${f(s.options.atmStrike)} / ${f(s.options.straddle)}`],
              ['ATM IV', s.options.atmIvPct !== null ? `${s.options.atmIvPct}%` : '—'], ['Days to expiry', f(s.options.daysToExpiry)],
              ['Call wall (resistance)', s.options.walls?.resistance ? `${s.options.walls.resistance.strike} · OI ${f(s.options.walls.resistance.oi, 0)} · fresh ${f(s.options.walls.resistance.freshPct, 1)}%` : '—'],
              ['Put wall (support)', s.options.walls?.support ? `${s.options.walls.support.strike} · OI ${f(s.options.walls.support.oi, 0)} · fresh ${f(s.options.walls.support.freshPct, 1)}%` : '—'],
              ['Chain snapshot', fmtTime(s.options.chainAt)],
            ]} /></div>
            <div className="card"><h2 style={{ marginBottom: 10 }}>Risk & probability</h2><Rows rows={[
              ['Expected move today (blended)', `${f(s.risk.expectedMove.blended)} pts (VIX ${f(s.risk.expectedMove.vixMove)}, 15-day O–C ${f(s.risk.expectedMove.ocMove)})`],
              ['Expected move to expiry', `${f(s.risk.expectedMoveToExpiry)} pts`], ['Exhaustion', s.risk.exhaustionPct !== null ? `${s.risk.exhaustionPct}%` : '—'],
              ['Volatility Confidence Gauge', `${s.risk.volConfidence}%`],
              ['Premium breakeven', s.risk.breakeven ? `${s.risk.breakeven.requiredPts} pts needed vs ${f(s.risk.breakeven.availablePts)} available — ${s.risk.breakeven.ok ? 'OK' : 'fails'}` : '—'],
            ]} /></div>
            <div className="card"><h2 style={{ marginBottom: 10 }}>Gap dead-band & macro</h2><Rows rows={[
              ['Gap', s.gap.gapPct !== null ? `${s.gap.gapPct}% → ${s.gap.state.replace(/_/g, ' ')}` : '—'],
              ['Opening range 09:15–09:30', s.gap.openingRange ? `${s.gap.openingRange.low} – ${s.gap.openingRange.high}` : '—'],
              ...(s.gap.active ? [['Structural backing', `${s.gap.backingScore}/${s.gap.passScore}`] as [string, string], ...s.gap.conditions.map(c => [`${c.pass ? '✓' : '✗'} ${c.name}`, c.detail] as [string, string])] : []),
              ['Macro regime', `${s.macro.label} (${s.macro.factor})`], ['Global equities avg / DXY / crude', `${s.macro.avgEquityChangePct}% / ${s.macro.dxyChangePct}% / ${s.macro.crudeChangePct}%`],
            ]} /></div>
            {s.intel && <div className="card"><h2 style={{ marginBottom: 10 }}>Market intel: heavyweights, OI velocity, IV strategy</h2><Rows rows={intelRows(s.intel)} /></div>}
            <ChartBoundary><NiftyChart live={s.live} /></ChartBoundary>
          </div>
          <div className="card"><h2 style={{ marginBottom: 10 }}>Score components & engine recommendation</h2>
            <Rows rows={[
              ...Object.entries(s.score.components).map(([k, v]) => [k, `${v > 0 ? '+' : ''}${v}`] as [string, string]),
              ['Recommendation', `${s.recommendation.action.replace(/_/g, ' ')} ${s.recommendation.legs.map(l => `${l.side} ${l.strike}${l.option_type} @ ${f(l.ltp)}`).join(', ')}`],
              ['Net premium · SL · target', `${f(s.recommendation.netPremium)} · ${f(s.recommendation.stopLoss)} · ${f(s.recommendation.target)}`],
              ['Data age (min)', Object.entries(s.dataAges).map(([k, v]) => `${k} ${v ?? '—'}`).join(' · ')],
            ]} />
          </div>
        </>
      )}
    </>
  );
}

interface TicketData { sizing_reason?: string; direction: string; action: string; expiry: string; legs: { side: string; option_type: string; strike: number }[]; entry: number; stop_loss: number; target: number; lots: number; confidence: number; trailing?: { activate_at: number; trail_by: number } | null; nifty_target?: Num; nifty_invalidation?: Num; rationale: string; changes?: string[]; independent_direction?: string }
interface Consensus {
  validationResult?: { action: string; lots: number; valid: boolean; failures: { check: string; detail: string }[] };
  participation?: { reason: string; allowed: boolean; reduced: boolean };
  sizingBudget?: { minimumLots: number; maximumLots: number; capReasons: string[]; dailyLossLeft: number | null; learning?: { enabled: boolean; active: boolean; expiresAt: string | null } };
  strategyDecisions?: { providerId: string; action: string; direction: string; status: string; reason: string }[];
  direction: string | null; sharePct: number; totals: Record<string, number>; engineDirection: string; reason: string; chosen: string | null;
  votes: { voter: string; name: string; kind: 'MODEL' | 'ENGINE' | 'LOCAL' | 'DECISION'; direction: string; weight: number; detail?: string }[];
  // takeTradeProbability: the same typed score on tickets made before 2026-10-13.
  tradeCheck?: { providerId: string; name: string; takeTradeScore?: number | null; takeTradeProbability?: number | null; wouldVeto?: boolean; vetoThreshold?: number; edgeScore?: number | null; edgeConfidence?: number | null; edgeLabel?: string | null; error?: string }[];
  shadow?: {
    withJev: { direction: string | null; sharePct: number }; withoutJev: { direction: string | null; sharePct: number }; jevWouldChangeOutcome: boolean; bandPts: number | null;
    decisionModels: { providerId: string; name: string; direction?: string | null; standAside?: string | null; voteLive?: boolean; confirmsNoTrade?: boolean | null; error?: string }[];
  };
  models: { providerId: string; name: string; ok: boolean; weight: number; direction?: string; action?: string; confidence?: number; legs?: string; error?: string }[];
}
interface TicketRow { consensus: Consensus | null; id: string; created_at: string; status: string; validation_status: string; trade_type: string | null; source: string | null; predictor_name: string | null; refiner_name: string | null; original: TicketData; refined: TicketData | null; final: TicketData; validation: { check: string; ok: boolean; detail: string }[]; spot_at_creation: Num; direction_correct: Num }
interface TradeRow { id: string; trade_no: string | null; ticket_id: string; venue: 'PAPER' | 'LIVE'; opened_at: string; mode: string; trade_type: string; expiry: string | null; action: string; legs: { side: string; option_type: string; strike: number; expiry?: string; entry: number; exit?: number }[]; lots: number; lot_size: number; entry_net: number; stop_loss: number; initial_stop: Num; target: number; trail_activate: Num; trail_by: Num; peak_net: Num; status: string; last_mark: Num; last_mark_at: string | null; pnl: Num; result: string | null; exit_reason: string | null; closed_at: string | null }

function ConsensusView({ c }: { c: Consensus }) {
  const total = Object.values(c.totals).reduce((a, b) => a + b, 0) || 1;
  return (
    <details style={{ marginTop: 10 }} open>
      <summary className="small"><strong>Consensus</strong> — {c.direction ? `${c.direction} ${c.sharePct}%` : 'no majority'} · engine {c.engineDirection} · {c.models.filter(m => m.ok).length}/{c.models.length} AI models answered</summary>
      <p className="small" style={{ margin: '6px 0' }}>{c.reason}</p>
      {c.participation && <p className={`notice ${!c.participation.allowed ? 'fail' : c.participation.reduced ? 'warn' : ''}`}>{c.participation.reason}</p>}
      {c.sizingBudget && <p className="small">Lot range {c.sizingBudget.minimumLots}–{c.sizingBudget.maximumLots} · daily loss budget left ₹{c.sizingBudget.dailyLossLeft?.toLocaleString('en-IN') ?? 'unavailable'}<br />{c.sizingBudget.capReasons.join('; ')}{c.sizingBudget.learning?.active ? ` · learning restriction expires ${fmtTime(c.sizingBudget.learning.expiresAt)}` : ''}</p>}
      {!!c.strategyDecisions?.length && <details className="small"><summary>Strategy selection reasons</summary>{c.strategyDecisions.map((d, i) => <p key={`${d.providerId}-${i}`}><strong>{d.action.replace(/_/g, ' ')}</strong> · {d.status.replace(/_/g, ' ').toLowerCase()} · {d.reason}</p>)}</details>}
      {c.validationResult && <p className="small">Final strategy: {c.validationResult.action.replace(/_/g, ' ')} · {c.validationResult.lots} lots · {c.validationResult.valid ? 'validation passed' : c.validationResult.failures.map(f => `${f.check}: ${f.detail}`).join('; ')}</p>}
      <div className="row small" style={{ gap: 14, marginBottom: 6 }}>
        {Object.entries(c.totals).map(([d, w]) => <span key={d}>{dirBadge(d)} <span className="mono">{w}</span> <span className="muted">({Math.round((w / total) * 100)}%)</span></span>)}
      </div>
      <div className="table-wrap"><table>
        <thead><tr><th>Voter</th><th>Direction vote</th><th>Weight</th><th>Its ticket</th></tr></thead>
        <tbody>
          {c.models.map(m => (
            <tr key={m.providerId}>
              <td className="small">{m.name}{c.chosen === m.providerId && <> <span className="badge pass">chosen</span></>}</td>
              {m.ok ? <><td>{dirBadge(m.direction ?? '')}</td><td className="mono">{m.weight}</td><td className="small">{(m.action ?? '').replace(/_/g, ' ')} {m.legs}{m.action !== 'NO_TRADE' && m.confidence !== undefined ? ` · ${m.confidence}%` : ''}</td></>
                : <td colSpan={3} className="small"><span className="badge fail">skipped</span> <span className="muted">{m.error?.slice(0, 160)}</span></td>}
            </tr>
          ))}
          {c.votes.filter(v => v.kind !== 'MODEL').map(v => (
            <tr key={v.voter}><td className="small">{v.name}</td><td>{dirBadge(v.direction)}</td><td className="mono">{v.weight}</td><td className="small muted">{v.detail}</td></tr>
          ))}
        </tbody>
      </table></div>
      {!!c.tradeCheck?.length && (
        <div className="small" style={{ marginTop: 8 }}>
          <strong>Decision-model trade check</strong> (advisory — given to the refiner; the validator still decides. The take-trade score is a typed answer, not a probability that the trade succeeds):
          {c.tradeCheck.map(x => {
            const score = x.takeTradeScore ?? x.takeTradeProbability;
            return (
              <div key={x.providerId}>
                {x.name}: {x.error ? <span className="muted">unavailable — {x.error.slice(0, 120)}</span> : <>
                  take-trade score <span className="mono">{score !== null && score !== undefined ? score.toFixed(2) : '—'}</span>
                  {x.wouldVeto !== undefined && <> <span className={`badge ${x.wouldVeto ? 'warn' : ''}`} title={`Shadow gatekeeper: scores below ${x.vetoThreshold ?? 0.4} are recorded as "would veto". Nothing is blocked.`}>{x.wouldVeto ? 'would veto (shadow)' : 'would allow (shadow)'}</span></>}
                  {' '}· edge <strong>{x.edgeLabel ?? '—'}</strong>{x.edgeScore !== null && x.edgeScore !== undefined ? <span className="muted"> ({x.edgeScore.toFixed(2)} of 3{x.edgeConfidence ? `, confidence ${Math.round(x.edgeConfidence * 100)}%` : ''})</span> : null}
                </>}
              </div>
            );
          })}
        </div>
      )}
      {c.shadow && !!c.shadow.decisionModels.length && (
        <div className="small" style={{ marginTop: 8 }}>
          <strong>Decision helper (shadow record)</strong> — <span className="muted">never changes this ticket; kept for the with/without comparison.</span>
          <div>With Jev's vote: {c.shadow.withJev.direction ?? 'no majority'}{c.shadow.withJev.direction ? ` ${c.shadow.withJev.sharePct}%` : ''} · without: {c.shadow.withoutJev.direction ?? 'no majority'}{c.shadow.withoutJev.direction ? ` ${c.shadow.withoutJev.sharePct}%` : ''}
            {c.shadow.jevWouldChangeOutcome && <> <span className="badge warn">Jev would change the outcome</span></>}</div>
          {c.shadow.decisionModels.map(d => (
            <div key={d.providerId}>{d.name}: {d.error ? <span className="muted">unavailable — {d.error.slice(0, 120)}</span> : <>
              direction {d.direction ? dirBadge(d.direction) : '—'} {d.voteLive ? '(counted)' : '(shadow)'} · stand-aside <strong>{(d.standAside ?? '—').replace(/_/g, ' ')}</strong>
              {d.confirmsNoTrade !== null && d.confirmsNoTrade !== undefined && <> · {d.confirmsNoTrade ? 'confirms the no-majority NO TRADE' : 'would have traded (no effect)'}</>}
            </>}</div>
          ))}
          {c.shadow.bandPts !== null && <div className="muted">Shadow scoring band ±{c.shadow.bandPts} pts (0.25 × expected move for the rest of the session; unvalidated).</div>}
        </div>
      )}
    </details>
  );
}

interface HorizonView { outlook: string | null; reliable: boolean; probabilities: Record<string, number> | null; expectedRange: { range68?: [number, number]; range95?: [number, number] } | null; reason: string | null }
interface AiUnavailable {
  label: string; status: 'AI_UNAVAILABLE' | 'NO_RELIABLE_PREDICTION'; note: string; spot: Num; remainingSessionMovePts: Num;
  engine: { direction: string; baselineScore: number; blocks: string[] } | null;
  statistical: { createdAt: string | null; validUntil: string | null; regime: string | null; today: HorizonView | null; nextDay: HorizonView | null } | null;
  decisionModels: { name: string; direction?: string | null; standAside?: string | null; voteLive?: boolean; error?: string }[]; aiErrors: string[]; warnings: string[];
}

// Every AI model unavailable: the prediction-only record of that run. No ticket exists for it.
function AiUnavailableCard({ at, p }: { at: string; p: AiUnavailable }) {
  const horizon = (label: string, h: HorizonView | null) => h && (
    <li><strong>{label}:</strong> {h.reliable && h.probabilities
      ? <>{(h.outlook ?? '').replace(/_/g, ' ')} — bullish {Math.round((h.probabilities.bullish ?? 0) * 100)}% / sideways {Math.round((h.probabilities.sideways ?? 0) * 100)}% / bearish {Math.round((h.probabilities.bearish ?? 0) * 100)}% (walk-forward validated)</>
      : <span className="muted">no reliable direction{h.reason ? ` — ${h.reason}` : ''}</span>}
      {h.expectedRange?.range68 && <span className="muted"> · 68% range {h.expectedRange.range68.join(' – ')}</span>}</li>
  );
  return (
    <div className="card">
      <div className="row" style={{ marginBottom: 8 }}>
        <strong>{fmtTime(at)}</strong>
        <span className="badge warn">AI UNAVAILABLE</span>
        {p.status === 'NO_RELIABLE_PREDICTION' && <span className="badge fail">NO RELIABLE PREDICTION</span>}
        <span className="badge">no trade ticket</span>
        <span className="spacer" /><span className="muted small">NIFTY {f(p.spot)}</span>
      </div>
      <p className="small">{p.note}</p>
      <ul className="small" style={{ margin: '6px 0 0 18px' }}>
        {p.engine && <li><strong>Engine + agents (rule-based):</strong> {dirBadge(p.engine.direction)} score {p.engine.baselineScore}{p.engine.blocks.length ? ` · blocks: ${p.engine.blocks.join('; ')}` : ''}</li>}
        {p.remainingSessionMovePts !== null && <li><strong>Expected move, rest of session:</strong> ±{p.remainingSessionMovePts} pts</li>}
        {p.statistical?.regime && <li><strong>Regime (HMM):</strong> {p.statistical.regime.replace(/_/g, ' ')}</li>}
        {horizon('Statistical, rest of today', p.statistical?.today ?? null)}
        {horizon('Statistical, next trading day', p.statistical?.nextDay ?? null)}
        {p.decisionModels.map(d => <li key={d.name}><strong>{d.name} (decision helper, {d.voteLive ? 'voting enabled' : 'shadow'}):</strong> {d.error ? <span className="muted">unavailable</span> : <>{d.direction ? dirBadge(d.direction) : '—'} · stand-aside {(d.standAside ?? '—').replace(/_/g, ' ')}</>}</li>)}
      </ul>
      {!!p.warnings.length && <div className="notice warn small" style={{ marginTop: 8 }}>{p.warnings.join(' · ')}</div>}
      <details style={{ marginTop: 8 }}><summary className="small">Why the AI models were unavailable</summary><ul className="small muted">{p.aiErrors.map(e => <li key={e}>{e.slice(0, 300)}</li>)}</ul></details>
    </div>
  );
}

function TicketCard({ t, title, name }: { t: TicketData; title: string; name: string | null }) {
  return (
    <div className="card" style={{ margin: 0 }}>
      <div className="row"><strong>{title}</strong><span className="muted small">{name ?? ''}</span><span className="spacer" />{dirBadge(t.direction)}</div>
      <p style={{ margin: '8px 0' }}><strong>{t.action.replace(/_/g, ' ')}</strong> {t.legs.map(l => `${l.side} ${l.strike}${l.option_type}`).join(' / ')} · {t.expiry}</p>
      {t.action !== 'NO_TRADE' && <p className="mono small">entry {t.entry} · SL {t.stop_loss} · target {t.target}{t.trailing ? ` · trail ${t.trailing.trail_by} after ${t.trailing.activate_at}` : ''} · {t.lots} lot(s) · confidence {t.confidence}%{t.nifty_target ? ` · NIFTY target ${t.nifty_target}` : ''}{t.nifty_invalidation ? ` / invalidation ${t.nifty_invalidation}` : ''}</p>}
      <p className="small" style={{ marginTop: 6 }}>{t.rationale}</p>
      {t.sizing_reason && <p className="small muted">Lot choice: {t.sizing_reason}</p>}
      {t.changes?.length ? <ul className="small muted" style={{ margin: '6px 0 0 18px' }}>{t.changes.map(c => <li key={c}>{c}</li>)}</ul> : null}
      {t.action !== 'NO_TRADE' && <TradeDetail legs={t.legs} expiry={t.expiry} entry={t.entry} stop={t.stop_loss} target={t.target} trailing={t.trailing} />}
    </div>
  );
}

export function AiSuggestionTab() {
  const tickets = useApi(() => api.get<{ tickets: TicketRow[]; executionMode: 'MANUAL' | 'AUTO' }>('/analysis/tickets'));
  const trades = useApi(() => api.get<{ trades: TradeRow[]; autoTradeBlockers: string[]; tradingMode: 'PAPER' | 'LIVE'; executionMode: 'MANUAL' | 'AUTO' }>('/analysis/trades'));
  const execAct = useAction();
  const runs = useApi(() => api.get<{ runs: { id: string; at: string; trigger: string; status: string; detail: string | null; predictor_name: string | null; refiner_name: string | null; tokens: number; prediction_json: string | null }[]; nextRunAt: string | null }>('/analysis/runs'));
  const latestAiRun = latestPredictionOutage(runs.data?.runs ?? []);
  const engine = useApi(() => api.get<{ settings: { engine_running: number; ai_active: number; analysis_interval_min: number } }>('/settings'));
  const runNow = useAction();
  const toggle = useAction();
  const manual = (trades.data?.executionMode ?? tickets.data?.executionMode) === 'MANUAL';
  const venue = trades.data?.tradingMode ?? 'PAPER';
  const execute = (t: TicketRow) => execAct.run(async () => { await api.post(`/analysis/tickets/${t.id}/execute`); reloadAll(); });
  const [result, setResult] = useState<{ status: string; detail: string } | null>(null);
  const reloadAll = () => { tickets.reload(); trades.reload(); runs.reload(); engine.reload(); };
  const es = engine.data?.settings;
  const auto = !!es?.engine_running;
  // Start = switch on auto analysis (every interval, market hours, until Stop) and run one analysis right away.
  const startStop = () => toggle.run(async () => {
    if (auto) { await api.put('/settings', { engine_running: false }); reloadAll(); return; }
    await api.put('/settings', { ai_active: true, engine_running: true });
    engine.reload();
    setResult(await api.post('/analysis/run'));
    reloadAll();
  });
  useEffect(() => { const id = setInterval(() => { if (!document.hidden) reloadAll(); }, 60_000); return () => clearInterval(id); });
  return (
    <>
      <PageHead title="AI Suggestion" sub="All AI models + local models + engine agents vote → Refiner (agent 11) → Validator (agent 5) → Execute (Manual: your button · Fully automatic: the AI), Paper or Live, Intraday or Positional.">
        <div className="row">
          <button className={`btn ${auto ? '' : 'primary'}`} disabled={toggle.busy || !engine.data} onClick={startStop}>{toggle.busy ? (auto ? 'Stopping…' : 'Starting… (first analysis up to a minute)') : auto ? '■ Stop analysis' : '▶ Run analysis'}</button>
          <button className="btn" disabled={runNow.busy || toggle.busy} onClick={() => runNow.run(async () => { setResult(await api.post('/analysis/run')); reloadAll(); })}>{runNow.busy ? 'Analysing…' : 'Run once now'}</button>
        </div>
      </PageHead>
      <div className={`notice ${auto ? 'pass' : ''}`} style={{ marginBottom: 14 }}>{auto
        ? <>Trader Neo v1 is <strong>watching opportunities</strong>. Fresh-data checks run every minute during the entry window. Available AI models are called only for eligible opportunities; consensus and risk validation decide execution. Paper/Live enablement remains under your control.</>
        : <>Trader Neo is <strong>stopped</strong>. Start analysis to enable opportunity monitoring; no scheduled AI prediction interval is used.</>}</div>
      <div className={`notice ${manual ? 'warn' : 'pass'}`} style={{ marginBottom: 14 }}>Execution mode: <strong>{manual ? 'Manual' : 'Fully automatic (AI only)'}</strong> — {manual
        ? 'validated suggestions wait below for your Execute until the next analysis run replaces them.'
        : 'the AI executes validated suggestions itself.'} Change it in Settings → AI.</div>
      <div className={`notice ${trades.data?.tradingMode === 'LIVE' ? 'fail' : ''}`} style={{ marginBottom: 14 }}>Trade execution is <strong>{trades.data?.tradingMode ?? '…'}</strong>{trades.data?.tradingMode === 'LIVE' ? ' — validated tickets place real orders on your broker.' : ' — validated tickets are paper-traded at live prices.'} Switch Paper ⇄ Live, see margin and monitor positions on the <a href="/trading">Trading</a> page.</div>
      <ErrorNotice error={toggle.error ?? runNow.error ?? tickets.error ?? execAct.error} />
      {result && <div className={`notice ${result.status === 'VALIDATED' ? 'pass' : result.status === 'ERROR' || result.status === 'REJECTED' ? 'fail' : 'warn'}`} style={{ marginBottom: 14 }}><strong>{result.status.replace(/_/g, ' ')}</strong> — {result.detail}</div>}

      {latestAiRun && <AiUnavailableCard at={latestAiRun.at} p={JSON.parse(latestAiRun.prediction_json!)} />}

      <h2 style={{ margin: '18px 0 10px' }}>Tickets</h2>
      {tickets.data && !tickets.data.tickets.length && <div className="card"><Empty title="No tickets yet">Press Run analysis above — it analyses now and then every interval during market hours until you stop it.</Empty></div>}
      {tickets.data?.tickets.map(t => (
        <div key={t.id} className="card">
          <div className="row" style={{ marginBottom: 10 }}>
            <strong>{fmtTime(t.created_at)}</strong>
            <span className={`badge ${t.validation_status === 'VALIDATED' ? 'pass' : 'fail'}`}>{t.final.action === 'NO_TRADE' ? 'NO TRADE' : t.validation_status}</span>
            <span className="badge">{t.status}</span>
            {t.final.action !== 'NO_TRADE' && <span className="badge">{t.trade_type === 'POSITIONAL' ? 'Positional' : 'Intraday'}</span>}
            {t.source === 'PREDICTION' && <span className="badge warn">from laptop forecast (old)</span>}
            {t.direction_correct !== null && <span className={`badge ${t.direction_correct ? 'pass' : 'fail'}`}>direction {t.direction_correct ? 'correct' : 'wrong'}</span>}
            <span className="spacer" /><span className="muted small">NIFTY {f(t.spot_at_creation)}</span>
          </div>
          <div className="grid grid-2">
            <TicketCard t={t.original} title={t.consensus ? (t.consensus.chosen ? 'Chosen by consensus' : 'Consensus result') : 'Original prediction'} name={t.predictor_name} />
            {t.refined ? <TicketCard t={t.refined} title="Refined (agent 11)" name={t.refiner_name} /> : <div className="card muted small" style={{ margin: 0 }}>No refinement{t.final.action === 'NO_TRADE' ? ' (no-trade calls are not refined)' : ' (refiner unavailable)'}.</div>}
          </div>
          {t.consensus && <ConsensusView c={t.consensus} />}
          {t.final.action !== 'NO_TRADE' && (
            <details style={{ marginTop: 10 }}>
              <summary className="small">Validator checks ({t.validation.filter(c => c.ok).length}/{t.validation.length} passed)</summary>
              <ul className="steps">{t.validation.map(c => <li key={c.check}><span className={`ic-${c.ok ? 'PASS' : 'FAIL'}`}>{c.ok ? '✓' : '✗'}</span> <strong>{c.check}</strong> — <span className="muted">{c.detail}</span></li>)}</ul>
            </details>
          )}
          {t.status === 'OPEN' && t.validation_status === 'VALIDATED' && t.final.action !== 'NO_TRADE' && (manual ? (
            <div className="row" style={{ marginTop: 10 }}>
              <ConfirmButton className={`btn ${venue === 'LIVE' ? 'danger' : 'primary'}`} disabled={execAct.busy}
                label={execAct.busy ? 'Executing…' : `Execute (${venue === 'LIVE' ? 'LIVE order' : 'paper'})`} confirmLabel={venue === 'LIVE' ? 'Place real order' : 'Paper trade'}
                question={`${venue === 'LIVE' ? 'REAL broker order' : 'Paper trade'}: ${t.final.action.replace(/_/g, ' ')} ${t.final.legs.map(l => `${l.side} ${l.strike}${l.option_type}`).join(' / ')} · ${t.final.lots} lot(s)?`}
                onConfirm={() => execute(t)} />
              <span className="muted small">Valid until the next analysis run. Re-checked at current prices when you press it; then managed like an AI trade (SL, target, trailing, review agent).</span>
            </div>
          ) : (
            <p className="muted small" style={{ marginTop: 10 }}>Not traded — the pre-trade checks refused it{trades.data?.autoTradeBlockers.length ? `: ${trades.data.autoTradeBlockers.join('; ')}` : ''}.</p>
          ))}
        </div>
      ))}

      <div className="card">
        <h2 style={{ marginBottom: 10 }}>Analysis runs</h2>
        <div className="table-wrap"><table>
          <thead><tr><th>Time</th><th>Trigger</th><th>Status</th><th>Models</th><th>Tokens</th><th>Detail</th></tr></thead>
          <tbody>{runs.data?.runs.map(r => <tr key={r.id}><td className="small">{fmtTime(r.at)}</td><td>{r.trigger}</td><td>{r.status}</td><td className="small">{[r.predictor_name, r.refiner_name].filter(Boolean).join(' → ') || '—'}</td><td>{r.tokens || '—'}</td><td className="small">{r.detail?.slice(0, 220)}</td></tr>)}</tbody>
        </table></div>
      </div>
    </>
  );
}

export function AiChatTab({ testedModelCount }: { testedModelCount: number }) {
  const [msgs, setMsgs] = useState<{ role: 'user' | 'assistant'; content: string; model?: string }[]>([]);
  const [text, setText] = useState('');
  const [session, setSession] = useState<string | null>(null);
  const act = useAction();
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ behavior: 'smooth' }); }, [msgs]);
  const send = () => {
    const m = text.trim();
    if (!m || act.busy) return;
    setText('');
    setMsgs(x => [...x, { role: 'user', content: m }]);
    act.run(async () => {
      const r = await api.post<{ session_id: string; reply: string; model: string }>('/analysis/chat', { session_id: session, message: m });
      setSession(r.session_id);
      setMsgs(x => [...x, { role: 'assistant', content: r.reply, model: r.model }]);
    });
  };
  return (
    <>
      <PageHead title="AI Chat Assistant" sub="Answers from the live engine snapshot, tickets, paper trades, headlines and RAG memory. Read-only — it cannot place orders.">
        {msgs.length > 0 && <button className="btn" onClick={() => { setMsgs([]); setSession(null); }}>New chat</button>}
      </PageHead>
      <div className="card chat">
        <div className="chat-log">
          {testedModelCount === 0 ? <Empty title="Connect an AI model first">Chat works once at least one AI model has passed its Test in Settings → AI.</Empty>
            : !msgs.length ? <Empty title="Ask about the market">e.g. "Why is the engine bearish right now?", "What are the OI walls telling us?", "How did yesterday's trades go?"</Empty>
            : msgs.map((m, i) => <div key={i} className={`bubble ${m.role}`} style={{ whiteSpace: 'pre-wrap' }}>{m.content}{m.model && <div className="muted small" style={{ marginTop: 4 }}>{m.model}</div>}</div>)}
          {act.busy && <div className="bubble assistant muted">Thinking…</div>}
          <div ref={end} />
        </div>
        <ErrorNotice error={act.error} />
        <div className="chat-input">
          <textarea rows={2} disabled={testedModelCount === 0} value={text} onChange={e => setText(e.target.value)} onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
            placeholder="Ask about NIFTY, option chains, news or a custom scenario…" aria-label="Message" />
          <button className="btn primary" disabled={testedModelCount === 0 || act.busy || !text.trim()} onClick={send}>Send</button>
        </div>
      </div>
    </>
  );
}

export function LearningGraphTab() {
  const indexKnowledge = useAction();
  const [indexed, setIndexed] = useState<number | null>(null);
  const { data, error } = useApi(() => api.get<{
    regime: { party: string; name: string | null; multiplier: number; status: string; win_streak: number; loss_streak: number; tier: number; points?: number }[];
    ledger: { id: number; at: string; party: string; name: string | null; role: string; result: string; pnl: number; multiplier_before: number; multiplier_after: number; tier_after: number }[];
    reflections: { date: string; summary: string }[]; accuracy: { judged: number; correct: number } | null; accuracyByModel: { name: string; judged: number; correct: number }[];
    agentHistory: AgentPoint[]; trustEvents: TrustEvent[]; agentTrends: AgentTrend[];
  }>('/analysis/learning'));
  const agents = useApi(() => api.get<{ scorecards: { agent: string; trust_score: number; state: string; generation?: number }[] }>('/logs/agents'));
  const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}% (${a}/${b})` : '—');
  return (
    <>
      <PageHead title="Learning Graph" sub="Confidence multiplier, reward/punishment tiers, prediction accuracy and agent trust (§7)." />
      <section className="card" style={{ marginBottom: 14 }}>
        <div className="card-head"><div><h2>Knowledge base</h2><p>Loads the study notes (technical analysis, trading and derivatives) into the RAG store that agents and models read from. Safe to run again.</p></div>
          <button className="btn" disabled={indexKnowledge.busy} onClick={() => indexKnowledge.run(async () => { setIndexed((await api.post<{ indexed: number }>('/analysis/knowledge/index')).indexed); })}>{indexKnowledge.busy ? 'Loading…' : 'Load knowledge notes'}</button></div>
        {indexed !== null && <p className="small">Loaded {indexed} notes into the RAG store.</p>}
      </section>
      <AgentProgressChart history={data?.agentHistory ?? []} events={data?.trustEvents ?? []} trends={data?.agentTrends ?? []} />
      <ArchitectureGraph3D />
      <WorkflowMonitor />
      <ErrorNotice error={error} />
      <div className="grid grid-4" style={{ marginBottom: 14 }}>
        {data?.regime.map(r => (
          <div key={r.party} className="card stat">
            <span className="label">{r.party === 'SYSTEM' ? 'System' : r.name ?? r.party}</span>
            <span className="value">{r.multiplier.toFixed(2)}×</span>
            <span className="small"><span className={`badge ${r.status === 'TRUSTED' ? 'pass' : 'fail'}`}>{r.status === 'TRUSTED' ? 'TRUSTED' : 'NOT TRUSTED'}</span></span>
            {r.party !== 'SYSTEM' && r.party !== 'LOCAL' && r.points !== undefined ? <span className="muted small">points {r.points.toFixed(2)}</span> : null}
            <span className="muted small">streak {r.win_streak}W / {r.loss_streak}L</span>
          </div>
        ))}
        <Stat label="Direction accuracy" value={data?.accuracy ? pct(data.accuracy.correct, data.accuracy.judged) : '—'} sub={data?.accuracyByModel.map(m => `${m.name}: ${pct(m.correct, m.judged)}`).join(' · ') || 'judged at 16:45 IST'} />
      </div>
      <div className="grid grid-2">
        <div className="card">
          <h2 style={{ marginBottom: 10 }}>Reward ledger</h2>
          {data && !data.ledger.length ? <Empty title="No scores yet">Only a profitable closed trade is rewarded; a loss is punished. A day without a trade (NO TRADE) is never punished; IDLE DAY rows are from before 2026-10-13.</Empty> : (
            <div className="table-wrap"><table>
              <thead><tr><th>Time</th><th>Party</th><th>Result</th><th>P&L</th><th>Multiplier</th><th>Tier</th></tr></thead>
              <tbody>{data?.ledger.map(l => <tr key={l.id}><td className="small">{fmtTime(l.at)}</td><td className="small">{l.party === 'SYSTEM' ? 'System' : l.name ?? l.party} <span className="muted">{l.role.toLowerCase()}</span></td>
                <td><span className={`badge ${l.result === 'WIN' ? 'pass' : l.result === 'LOSS' ? 'fail' : l.result === 'IDLE' || l.result === 'UNDER_MIN_RETURN' ? 'warn' : ''}`}>{l.result === 'IDLE' ? 'IDLE DAY' : l.result === 'UNDER_MIN_RETURN' ? '≤ 0.25% OF MARGIN' : l.result}</span></td><td className="mono">₹{f(l.pnl, 0)}</td><td className="mono">{l.multiplier_before} → {l.multiplier_after}</td><td>{l.tier_after}</td></tr>)}</tbody>
            </table></div>
          )}
        </div>
        <div className="card">
          <h2 style={{ marginBottom: 10 }}>EOD reflections</h2>
          {data && !data.reflections.length ? <Empty title="No reflections yet">Written at 16:45 IST on trading days and stored as RAG memory.</Empty> : (
            <div className="stack">{data?.reflections.map(r => <div key={r.date}><strong>{r.date}</strong><pre className="small" style={{ whiteSpace: 'pre-wrap', margin: '4px 0 0' }}>{r.summary}</pre></div>)}</div>
          )}
        </div>
      </div>
      <div className="card">
        <h2 style={{ marginBottom: 10 }}>Agent trust</h2>
        <div className="grid grid-4">{agents.data?.scorecards.map(s => (
          <div key={s.agent} className="stat"><span className="label">{s.agent.replace(/_/g, ' ')} <small style={{ color: 'var(--accent)' }}>v{s.generation ?? 1}</small></span><span className="value">{s.trust_score}</span><span className={`badge ${s.state === 'TRUSTED' ? 'pass' : 'warn'}`} style={{ alignSelf: 'flex-start' }}>{s.state}</span></div>
        ))}</div>
      </div>
    </>
  );
}
