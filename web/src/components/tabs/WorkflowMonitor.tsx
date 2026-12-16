import { Component, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Canvas } from '@react-three/fiber';
import { Html, Line, OrbitControls } from '@react-three/drei';
import { QuadraticBezierCurve3, Quaternion, Vector3 } from 'three';
import { api, fmtTime } from '../../api';
import { Empty, ErrorNotice, useApi } from '../common';
import { webglAvailable } from './ArchitectureGraph3D';
import './WorkflowMonitor.css';

interface GraphEdge { from: string; to: string; when: string }
interface PathStep { node: string; status: 'OK' | 'SKIPPED' | 'ERROR'; durationMs: number; startedAt: string; detail: string }
interface Run { id: string; at: string; trigger: string; status: string; detail: string; finished_at: string | null; path: PathStep[] }
interface WorkflowData { graph: { nodes: string[]; edges: GraphEdge[] }; runs: Run[] }
type Point = [number, number, number];
const COLORS = { OK: '#50e0b5', SKIPPED: '#ffd181', ERROR: '#ff8398' };
const STAGES: Record<string, { label: string; detail: string; color: string; pos: Point }> = {
  START: { label: 'Start', detail: 'Analysis run begins.', color: '#94b8dc', pos: [-12, 0, 0] },
  readiness: { label: 'Readiness', detail: 'Checks market data and analysis prerequisites.', color: '#67d7ef', pos: [-9, 0, 0] },
  gate: { label: 'Safety gate', detail: 'Checks readiness and hard blocks before prediction.', color: '#67d7ef', pos: [-6, 0, 0] },
  predict: { label: 'AI prediction', detail: 'Collects model responses and forms the consensus.', color: '#b4a0ff', pos: [-3, 1, 0] },
  refine: { label: 'Refine', detail: 'Refines a proposed trade before validation.', color: '#b4a0ff', pos: [0, 2, -3] },
  validate: { label: 'Validate', detail: 'Validates the consensus and risk rules.', color: '#b4a0ff', pos: [3, 1, 0] },
  persist: { label: 'Save result', detail: 'Records the analysis, including no-trade decisions.', color: '#67d7ef', pos: [6, 0, 0] },
  precheck: { label: 'Pre-trade checks', detail: 'Checks the validated trade before automatic execution.', color: '#50e0b5', pos: [9, 1, -3] },
  trade: { label: 'Execute trade', detail: 'Executes only after the pre-trade checks pass.', color: '#50e0b5', pos: [12, 1, -3] },
  unavailable: { label: 'No AI response', detail: 'Fallback branch when no AI model answers. Records a prediction-only result; no trade ticket is created. Select a run to inspect its recorded reason.', color: '#ffd181', pos: [-1, -2, 5] },
  refused: { label: 'Trade refused', detail: 'Records a refusal when pre-trade checks reject the ticket.', color: '#ffd181', pos: [10, -2, 5] },
  END: { label: 'Complete', detail: 'The analysis path has finished.', color: '#94b8dc', pos: [15, 0, 0] },
};
const label = (id: string) => STAGES[id]?.label ?? id;
function positions(nodes: string[]) {
  return Object.fromEntries(['START', ...nodes, 'END'].map((id, i) => [id, STAGES[id]?.pos ?? [i * 3 - 12, 0, -6] as Point]));
}
function pathEdges(run: Run | null) {
  const path = run?.path ?? [], keys = new Set<string>();
  if (path.length) {
    keys.add(`START>${path[0].node}`);
    path.slice(1).forEach((p, i) => keys.add(`${path[i].node}>${p.node}`));
    if (run?.finished_at) keys.add(`${path[path.length - 1].node}>END`);
  }
  return keys;
}
function Connection({ from, to, active, terminal }: { from: Point; to: Point; active: boolean; terminal: boolean }) {
  const { points, arrow, rotation } = useMemo(() => {
    const a = new Vector3(...from), b = new Vector3(...to);
    const mid = a.clone().lerp(b, .5); mid.y += terminal ? -2.3 : .65;
    const curve = new QuadraticBezierCurve3(a, mid, b);
    return { points: curve.getPoints(40).map(p => p.toArray() as Point), arrow: curve.getPoint(.78).toArray() as Point, rotation: new Quaternion().setFromUnitVectors(new Vector3(0, 1, 0), curve.getTangent(.78).normalize()).toArray() as [number, number, number, number] };
  }, [from, to, terminal]);
  const color = active ? '#66e6ff' : terminal ? '#4b607a' : '#718eae';
  return <><Line points={points} color={color} transparent opacity={active ? 1 : .5} lineWidth={active ? 3 : 1} />
    <mesh position={arrow} quaternion={rotation}><coneGeometry args={[active ? .15 : .1, .4, 12]} /><meshBasicMaterial color={color} /></mesh></>;
}
function WorkflowScene({ data, run, rotate, selected, onSelect }: { data: WorkflowData; run: Run | null; rotate: boolean; selected: string; onSelect: (id: string) => void }) {
  const pos = useMemo(() => positions(data.graph.nodes), [data.graph.nodes]);
  const hot = pathEdges(run);
  return <>
    <color attach="background" args={['#101e33']} /><fog attach="fog" args={['#101e33', 45, 90]} />
    <ambientLight intensity={1.5} /><directionalLight position={[3, 12, 8]} intensity={3} /><pointLight position={[-8, 4, 5]} color="#55cfff" intensity={35} />
    <gridHelper args={[80, 40, '#294460', '#1c3049']} position={[0, -3.5, 0]} />
    {data.graph.edges.filter(e => pos[e.from] && pos[e.to]).map(e => <Connection key={`${e.from}>${e.to}`} from={pos[e.from]} to={pos[e.to]} terminal={e.to === 'END'} active={hot.has(`${e.from}>${e.to}`)} />)}
    {Object.keys(pos).map(id => {
      const step = run?.path.find(p => p.node === id), color = step ? COLORS[step.status] ?? '#94b8dc' : STAGES[id]?.color ?? '#94b8dc';
      return <group key={id} position={pos[id]}>
        <mesh onClick={e => { e.stopPropagation(); onSelect(id); }}><icosahedronGeometry args={[id === 'predict' ? .68 : .46, 1]} /><meshStandardMaterial color={color} metalness={.45} roughness={.25} emissive={color} emissiveIntensity={step ? .65 : .15} /></mesh>
        <mesh rotation={[-Math.PI / 2, 0, 0]} position={[0, -.65, 0]}><torusGeometry args={[selected === id ? .85 : .65, .035, 8, 48]} /><meshBasicMaterial color={color} /></mesh>
        <Html center position={[0, 1.2, 0]} zIndexRange={[20, 0]}><button className={`workflow-label ${selected === id ? 'is-selected' : ''}`} style={{ borderColor: color }} onClick={() => onSelect(id)}>{label(id)}<small>{step ? `${step.status.toLowerCase()} · ${step.durationMs} ms` : id === 'unavailable' || id === 'refused' ? 'Fallback branch' : 'Workflow stage'}</small></button></Html>
      </group>;
    })}
    <OrbitControls makeDefault target={[1, 0, 0]} autoRotate={rotate} autoRotateSpeed={.65} enableDamping minDistance={12} maxDistance={65} maxPolarAngle={Math.PI} />
  </>;
}
class SceneBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? <p className="workflow-fallback">The 3D renderer could not start. Explore all stages and run details below.</p> : this.props.children; }
}
export function WorkflowMonitor() {
  const { data, error, loading, reload } = useApi(() => api.get<WorkflowData>('/workflow?limit=20'));
  const [picked, setPicked] = useState<string | null>(null), [selected, setSelected] = useState('predict');
  const [rotate, setRotate] = useState(false), [view, setView] = useState(0), [reduced, setReduced] = useState(false);
  useEffect(() => { const q = window.matchMedia('(prefers-reduced-motion: reduce)'); const update = () => { setReduced(q.matches); if (q.matches) setRotate(false); }; update(); q.addEventListener('change', update); return () => q.removeEventListener('change', update); }, []);
  const runs = data?.runs ?? [], run = runs.find(r => r.id === picked) ?? runs.find(r => r.path.length > 0) ?? null;
  const step = run?.path.find(p => p.node === selected);
  return <section className="card workflow-monitor" style={{ marginBottom: 14 }}>
    <div className="card-head"><div><h2>Workflow monitor <span className="workflow-tag">LANGGRAPH / 3D</span></h2><p>Explore the analysis flow. Select a run to follow its recorded path through prediction, risk checks and execution.</p></div><button className="btn small" disabled={loading} onClick={() => reload()}>{loading ? 'Loading…' : 'Refresh'}</button></div>
    <ErrorNotice error={error} />
    {data && <>
      <div className="workflow-viewport">
        <div className="workflow-toolbar"><span>360° workflow explorer</span><div><button aria-pressed={rotate} disabled={reduced} onClick={() => setRotate(v => !v)}>{rotate ? 'Pause rotation' : 'Auto-rotate'}</button><button onClick={() => { setView(v => v + 1); setRotate(false); }}>Reset view</button></div></div>
        <div className="workflow-canvas" aria-label="Interactive 3D workflow. Drag to orbit, scroll to zoom. Stage buttons are also available below.">
          {webglAvailable() ? <SceneBoundary key={view}><Canvas camera={{ position: [2, 15, 30], fov: 48 }} dpr={[1, 1.75]}><WorkflowScene data={data} run={run} rotate={rotate && !reduced} selected={selected} onSelect={setSelected} /></Canvas></SceneBoundary> : <p className="workflow-fallback">WebGL is unavailable on this device. Explore the workflow using the stage buttons below.</p>}
        </div>
        <div className="workflow-caption"><span>Drag to orbit 360° · Scroll to zoom · Right-drag to pan</span><span><i style={{ background: COLORS.OK }} /> Passed <i style={{ background: COLORS.SKIPPED }} /> Skipped <i style={{ background: COLORS.ERROR }} /> Error <i style={{ background: '#66e6ff' }} /> Run path</span></div>
      </div>
      <div className="workflow-stages" aria-label="Workflow stages">{['START', ...data.graph.nodes, 'END'].map(id => <button key={id} aria-pressed={selected === id} onClick={() => setSelected(id)}>{label(id)}</button>)}</div>
      <div className="workflow-inspector" aria-live="polite"><strong>{label(selected)}</strong><span>{STAGES[selected]?.detail ?? 'Workflow stage supplied by the analysis service.'}</span><p>{step ? `${step.status} · ${step.durationMs} ms · ${step.detail || 'No additional detail recorded.'}` : run ? 'This stage was not visited in the selected recorded path.' : 'Select a recorded run to inspect stage results.'}</p>{data.graph.edges.filter(e => e.from === selected).map(e => <div key={e.to} className="small">? {label(e.to)}: {e.when}</div>)}{selected === 'unavailable' && step && run?.detail && <p>{run.detail}</p>}</div>
      {!runs.length && <Empty title="No analysis runs yet">The declared workflow is visible above. Recorded paths will appear after an analysis run.</Empty>}
      {run && <p className="small"><strong>Selected run</strong> {fmtTime(run.at)} · {run.trigger} · {run.status}{run.detail ? ` — ${run.detail}` : ''}</p>}
      {runs.length > 0 && <div style={{ overflowX: 'auto' }}><table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}><thead><tr style={{ textAlign: 'left' }}><th>Time</th><th>Trigger</th><th>Outcome</th><th>Recorded path</th></tr></thead><tbody>{runs.map(r => <tr key={r.id} style={{ background: run?.id === r.id ? 'rgba(56,189,248,0.12)' : undefined }}><td><button className="btn small" aria-pressed={run?.id === r.id} onClick={() => setPicked(r.id)}>{fmtTime(r.at)}</button></td><td>{r.trigger}</td><td>{r.status}</td><td>{r.path.length ? r.path.map((p, i) => <button className="workflow-path-step" key={i} title={p.detail} onClick={() => { setPicked(r.id); setSelected(p.node); }} style={{ borderColor: COLORS[p.status] }}>{label(p.node)}</button>) : <span className="small">No trace recorded for this run</span>}</td></tr>)}</tbody></table></div>}
    </>}
  </section>;
}

