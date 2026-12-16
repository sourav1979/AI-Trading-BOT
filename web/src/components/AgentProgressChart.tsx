import { useEffect, useRef, useState } from 'react';
import { ColorType, CrosshairMode, LineSeries, createChart, type MouseEventParams, type Time, type UTCTimestamp } from 'lightweight-charts';
import { trustSeries, type AgentPoint, type AgentTrend, type TrustEvent } from '../agentProgress';
export type { AgentPoint, AgentTrend, TrustEvent } from '../agentProgress';

const TREND_LABEL = { IMPROVING: 'Improving', DECLINING: 'Declining', STEADY: 'Steady', NO_HISTORY: 'Not enough history' } as const;

// lightweight-charts draws UTC; shifting by +05:30 shows the same wall-clock times as IST.
const IST_SHIFT = 19_800;
const istLabel = (t: number) => new Date((t + IST_SHIFT) * 1000).toISOString().replace('T', ' ').slice(0, 16);
const istDate = (t: number) => new Date((t + IST_SHIFT) * 1000).toISOString().slice(0, 10);
const cssVar = (name: string, fallback: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

export function AgentProgressChart({ history, events, trends }: { history: AgentPoint[]; events: TrustEvent[]; trends: AgentTrend[] }) {
  const [agent, setAgent] = useState('ALL');
  const [hover, setHover] = useState<string | null>(null);
  const host = useRef<HTMLDivElement>(null);
  const series = trustSeries(history, events, agent);
  const change = series.length > 1 ? series.at(-1)!.score - series[0].score : null;

  useEffect(() => {
    if (!host.current || !series.length) return;
    const border = cssVar('--border', '#d8dee8');
    const c = createChart(host.current, {
      autoSize: true,
      layout: { background: { type: ColorType.Solid, color: 'transparent' }, textColor: cssVar('--muted', '#6b7280'), fontSize: 11 },
      grid: { vertLines: { color: border + '66' }, horzLines: { color: border + '66' } },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: border },
      timeScale: { borderColor: border, timeVisible: true, secondsVisible: false, rightOffset: 4, tickMarkFormatter: (t: Time) => istDate(Number(t)) },
      localization: { locale: 'en-IN', timeFormatter: (t: Time) => `${istLabel(Number(t))} IST` },
    });
    const line = c.addSeries(LineSeries, {
      color: cssVar('--accent', '#0f766e'), lineWidth: 2, pointMarkersVisible: true, priceFormat: { type: 'price', precision: 1, minMove: 0.1 }, title: 'Trust',
    });
    line.setData(series.map(p => ({ time: p.time as UTCTimestamp, value: p.score })));
    c.timeScale().fitContent();
    const move = (e: MouseEventParams) => {
      const v = typeof e.time === 'number' ? e.seriesData.get(line) as { value?: number } | undefined : undefined;
      setHover(v?.value != null ? `${istLabel(Number(e.time))} IST · trust ${v.value.toFixed(1)}` : null);
    };
    c.subscribeCrosshairMove(move);
    return () => { c.unsubscribeCrosshairMove(move); c.remove(); };
  }, [history, events, agent]);

  const agentNames = [...new Set([...history.map(p => p.agent), ...events.map(e => e.agent)])].sort();

  return <section className="card agent-progress" aria-label="AI agent improvement history">
    <div className="card-head"><div><h2>Agent improvement</h2><p>Trust scores over time · daily snapshots plus every recorded trust change · higher means stronger evaluated performance.</p></div>
      <label className="field">Agent<select value={agent} onChange={e => setAgent(e.target.value)}><option value="ALL">All agents · average trust</option>{agentNames.map(name => <option key={name} value={name}>{name.replace(/_/g, ' ')}</option>)}</select></label></div>
    {series.length ? <>
      <p className="small">Latest trust <strong className="mono">{series.at(-1)!.score.toFixed(1)}</strong> · Change <strong className="mono">{change == null ? 'Baseline only' : `${change > 0 ? '+' : ''}${change.toFixed(1)} points`}</strong></p>
      <div ref={host} style={{ width: '100%', height: 300 }} role="img" aria-label={`${agent === 'ALL' ? 'Average agent' : agent.replace(/_/g, ' ')} trust score over time`} />
      <p className="small muted">{hover ?? 'Hover the chart for the value and time (IST).'}</p>
      <div className="table-wrap"><table><thead><tr><th>Agent</th><th>Trust</th><th>7-day change</th><th>Trend</th><th>Upgrades / warnings / kills (7 days)</th></tr></thead><tbody>
        {trends.filter(t => agent === 'ALL' || t.agent === agent).map(t => <tr key={t.agent}>
          <td>{t.agent.replace(/_/g, ' ')}</td><td className="mono">{t.latest.toFixed(1)}</td>
          <td className="mono">{t.change == null ? '—' : `${t.change > 0 ? '+' : ''}${t.change.toFixed(1)}`}</td>
          <td>{TREND_LABEL[t.status]}</td><td className="mono">{t.upgrades} / {t.warnings} / {t.kills}</td></tr>)}
      </tbody></table></div>
      {series.length < 2 && <p className="small muted">Only one recorded value so far. The line draws as soon as a second daily snapshot or trust change is recorded.</p>}
      <details><summary className="small">View recorded scores</summary><div className="table-wrap"><table><thead><tr><th>IST time</th><th>Trust score</th></tr></thead><tbody>{series.map(p => <tr key={p.time}><td>{istLabel(p.time)}</td><td className="mono">{p.score.toFixed(1)}</td></tr>)}</tbody></table></div></details>
    </> : <p className="muted">No recorded agent history yet. The Coordinator records daily trust scores.</p>}
  </section>;
}
