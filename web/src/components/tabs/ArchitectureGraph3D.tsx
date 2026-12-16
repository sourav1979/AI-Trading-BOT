// Read-only 3D digital twin of the trading system, shown on the Learning Graph page. Data comes from /api/architecture/graph
// (real heartbeats, scorecards, provider list, predictor status and trade counts). Nothing here sends an order, starts a
// model or changes a setting. Motion is driven by the data: a component pulses only when a recent record shows it working,
// and dots travel only along links whose source is working and whose link is healthy.
import { Component, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import { Html, Line, OrbitControls } from '@react-three/drei';
import { QuadraticBezierCurve3, Vector3 } from 'three';
import type { OrbitControls as OrbitControlsImpl } from 'three-stdlib';
import { api } from '../../api';
import { useApi } from '../common';

type Status = 'RUNNING' | 'DEGRADED' | 'ERROR' | 'OFFLINE' | 'CONFIGURED' | 'UNKNOWN' | 'IDLE';
type Activity = 'ACTIVE' | 'IDLE' | 'FAILED' | 'UNKNOWN';
type EdgeType = 'DATA' | 'PREDICTION' | 'APPROVED_TRADE' | 'RISK' | 'ERROR' | 'LEARNING' | 'SECURITY';
interface GNode { id: string; label: string; layer: number; group: string; where: string; status: Status; summary: string;
  details: Record<string, string | number | null>; evidence: string; doing: string; activity: Activity }
interface GEdge { id: string; from: string; to: string; type: EdgeType; readOnly: boolean; evidence: string; health: Status; carries: string; active: boolean }
interface Graph { generatedAt: string; nodes: GNode[]; edges: GEdge[] }

const VIEWS: { id: string; label: string; group: string | null }[] = [
  { id: 'all', label: 'Complete System', group: null }, { id: 'data', label: 'Data Flow', group: 'data' },
  { id: 'prediction', label: 'Prediction Flow', group: 'prediction' }, { id: 'agents', label: 'AI Agents', group: 'agents' },
  { id: 'trading', label: 'Trading Execution', group: 'trading' }, { id: 'learning', label: 'Learning Loop', group: 'learning' },
  { id: 'security', label: 'Security', group: 'security' }, { id: 'infrastructure', label: 'Infrastructure', group: 'infrastructure' },
];
const STATUS_COLOR: Record<Status, string> = { RUNNING: '#22c55e', DEGRADED: '#eab308', ERROR: '#ef4444', OFFLINE: '#6b7280', CONFIGURED: '#3b82f6', UNKNOWN: '#475569', IDLE: '#64748b' };
const EDGE_COLOR: Record<EdgeType, string> = { DATA: '#38bdf8', PREDICTION: '#a855f7', APPROVED_TRADE: '#22c55e', RISK: '#f97316', ERROR: '#ef4444', LEARNING: '#06b6d4', SECURITY: '#94a3b8' };
const EDGE_TYPES = Object.keys(EDGE_COLOR) as EdgeType[];
const LAYER_CENTER: Record<number, [number, number, number]> = { 1: [-16, 1, -13], 2: [0, 0, -13], 3: [16, 2, -13], 4: [-16, 1, 4], 5: [0, 2, 4], 6: [16, 0, 4], 7: [0, -1, 21] };
const LAYER_COLOR: Record<number, string> = { 1: '#52d6e8', 2: '#7d9cff', 3: '#be9aff', 4: '#65b7ff', 5: '#ffd089', 6: '#65e2b3', 7: '#9aaec9' };
const LAYER_NAME: Record<number, string> = { 1: 'External sources', 2: 'Processing & storage', 3: 'Local models', 4: 'Cloud AI', 5: 'Agents & coordinator', 6: 'Trading & risk', 7: 'Learning, security & infrastructure' };

export function layout(nodes: GNode[]): Record<string, [number, number, number]> {
  const out: Record<string, [number, number, number]> = {};
  const byLayer = new Map<number, GNode[]>();
  for (const node of nodes) byLayer.set(node.layer, [...(byLayer.get(node.layer) ?? []), node]);
  for (const [layer, list] of byLayer) {
    const [centerX, centerY, centerZ] = LAYER_CENTER[layer] ?? [0, 0, 0];
    const columns = Math.min(3, list.length);
    const rows = Math.ceil(list.length / columns);
    list.forEach((node, index) => {
      out[node.id] = [centerX + ((index % columns) - (columns - 1) / 2) * 4, centerY + 1.1, centerZ + (Math.floor(index / columns) - (rows - 1) / 2) * 3];
    });
  }
  return out;
}

function connectionCurve(from: [number, number, number], to: [number, number, number]) {
  const start = new Vector3(...from), end = new Vector3(...to);
  const middle = start.clone().lerp(end, 0.5);
  middle.x -= (end.z - start.z) * 0.12;
  middle.z += (end.x - start.x) * 0.12;
  middle.y += 1.5 + Math.min(start.distanceTo(end) * 0.12, 5);
  return new QuadraticBezierCurve3(start, middle, end);
}

// Pure: which node ids are visible for a view and a search string.
export function visibleIds(nodes: GNode[], view: string, query: string): Set<string> {
  const group = VIEWS.find(v => v.id === view)?.group ?? null;
  const q = query.trim().toLowerCase();
  return new Set(nodes.filter(n => (!group || n.group === group || view === 'prediction' && ['d1', 'worker'].includes(n.id)) && (!q || n.label.toLowerCase().includes(q) || n.id.includes(q))).map(n => n.id));
}

// Pure: is WebGL usable here? Checked before mounting the canvas, so a device without it gets the 2D list.
export function webglAvailable(): boolean {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch { return false; }
}

function lowPerformance(): boolean {
  const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency ?? 8 : 8;
  return !!reduced || cores <= 4;
}

class CanvasBoundary extends Component<{ onFail: () => void; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidCatch() { this.props.onFail(); }
  render() { return this.state.failed ? null : this.props.children; }
}

const short = (s: string, n = 46) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function NodeMesh({ node, pos, dim, selected, paused, labels, onSelect }: {
  node: GNode; pos: [number, number, number]; dim: boolean; selected: boolean; paused: boolean; labels: boolean; onSelect: (id: string) => void;
}) {
  const [hover, setHover] = useState(false);
  const core = useRef<any>(null);
  const ring = useRef<any>(null);
  const active = node.activity === 'ACTIVE';
  const failed = node.activity === 'FAILED';
  const accent = LAYER_COLOR[node.layer] ?? '#65b7ff';
  const { camera, size } = useThree();
  const point = useMemo(() => new Vector3(...pos), [pos]);
  const [readable, setReadable] = useState(false);
  const readableRef = useRef(false);
  const statusColor = failed ? STATUS_COLOR.ERROR : STATUS_COLOR[node.status];
  useFrame(({ clock }, delta) => {
    const nextReadable = size.height * 4 / (2 * Math.tan(48 * Math.PI / 360) * Math.max(1, camera.position.distanceTo(point))) > 100;
    if (readableRef.current !== nextReadable) {
      readableRef.current = nextReadable;
      setReadable(nextReadable);
    }
    if (paused || dim) return;
    if (core.current && active) core.current.rotation.y += delta * 0.35;
    if (ring.current && (active || failed)) ring.current.material.opacity = 0.45 + Math.sin(clock.elapsedTime * (failed ? 5 : 2)) * 0.25;
  });
  return <group position={pos}>
    <mesh position={[0, -0.6, 0]}>
      <cylinderGeometry args={[0.9, 1.05, 0.28, 6]} />
      <meshStandardMaterial color="#182e4a" metalness={0.6} roughness={0.3} transparent opacity={dim ? 0.18 : 1} />
    </mesh>
    <mesh ref={ring} rotation={[-Math.PI / 2, 0, 0]} position={[0, -0.44, 0]}>
      <ringGeometry args={[0.76, selected ? 1.03 : 0.87, 48]} />
      <meshBasicMaterial color={statusColor} transparent opacity={dim ? 0.06 : 0.85} depthWrite={false} />
    </mesh>
    <mesh ref={core} scale={selected || hover ? 1.18 : 1} onClick={event => { event.stopPropagation(); onSelect(node.id); }} onPointerOver={event => { event.stopPropagation(); setHover(true); }} onPointerOut={() => setHover(false)}>
      {node.layer === 1 || node.layer === 2 || node.layer === 7 ? <cylinderGeometry args={[0.48, 0.48, 0.8, 16]} /> : node.layer === 3 ? <octahedronGeometry args={[0.7, 0]} /> : node.layer === 4 ? <sphereGeometry args={[0.56, 20, 16]} /> : node.layer === 5 ? <icosahedronGeometry args={[0.62, 0]} /> : <boxGeometry args={[0.8, 0.8, 0.8]} />}
      <meshStandardMaterial color={accent} emissive={accent} emissiveIntensity={selected ? 0.8 : active ? 0.32 : 0.08} metalness={0.45} roughness={0.25} transparent opacity={dim ? 0.12 : 1} />
    </mesh>
    <mesh position={[0, 0.95, 0]}><sphereGeometry args={[0.1, 10, 10]} /><meshBasicMaterial color={statusColor} transparent opacity={dim ? 0.1 : 1} /></mesh>
    {(labels && readable || selected || hover) && !dim && <Html position={[0, -0.4, 1]} center zIndexRange={[15, 0]} style={{ pointerEvents: 'none' }}><div className={'twin-3d-label' + (selected ? ' selected' : '')}>{short(node.label, 34)}</div></Html>}
    {hover && !dim && <Html position={[0, 1.5, 0]} center zIndexRange={[30, 20]} style={{ pointerEvents: 'none' }}><div className="twin-3d-tooltip"><strong>{node.label}</strong><span style={{ color: statusColor }}>{node.status} / {node.where}</span><p>{node.doing || node.summary || 'No recent activity recorded'}</p><small>Click to inspect evidence and connections</small></div></Html>}
  </group>;
}

// A dot travels along a link. Dots only exist on links the data marks active, so motion means real work. Hovering a dot
// says what it carries and what the sending component is doing right now.
function Dot({ from, to, color, offset, paused, carries, sender }: {
  from: [number, number, number]; to: [number, number, number]; color: string; offset: number; paused: boolean; carries: string; sender: string;
}) {
  const ref = useRef<any>(null);
  const [hover, setHover] = useState(false);
  const phase = useRef(offset);
  const curve = useMemo(() => connectionCurve(from, to), [from, to]);
  useFrame((_, delta) => {
    if (!ref.current) return;
    if (!paused) phase.current = (phase.current + Math.min(delta, 0.1) * 0.16) % 1;
    ref.current.position.copy(curve.getPoint(phase.current));
  });
  return (
    <mesh ref={ref} onPointerOver={() => setHover(true)} onPointerOut={() => setHover(false)}>
      <sphereGeometry args={[hover ? 0.12 : 0.07, 10, 10]} />
      <meshBasicMaterial color={color} />
      {hover && (
        <Html center zIndexRange={[30, 0]} style={{ pointerEvents: 'none', whiteSpace: 'nowrap', transform: 'translate(12px, -16px)' }}>
          <div style={{ background: 'rgba(15,23,42,.95)', padding: '5px 8px', borderRadius: 6, border: `1px solid ${color}`, fontSize: 11, color: '#e2e8f0', maxWidth: 260, whiteSpace: 'normal' }}>
            <div><strong>Carries:</strong> {carries}</div>
            <div style={{ color: '#94a3b8' }}>from {sender}</div>
          </div>
        </Html>
      )}
    </mesh>
  );
}

// Moves the camera smoothly toward a focused node, and resets it when asked.
function CameraRig({ focus, resetKey, controls }: { focus: [number, number, number] | null; resetKey: number; controls: MutableRefObject<OrbitControlsImpl | null> }) {
  const { camera, size } = useThree();
  const target = useRef<Vector3 | null>(null);
  useEffect(() => {
    const scale = Math.max(1.12, 1.25 / (size.width / Math.max(1, size.height)));
    camera.position.set(30 * scale, 34 * scale, 3 + 43 * scale);
    camera.lookAt(0, 0, 3);
    controls.current?.target.set(0, 0, 3);
    controls.current?.saveState();
    target.current = null;
  }, [camera, controls, size.width, size.height]);
  useEffect(() => { target.current = focus ? new Vector3(...focus) : null; }, [focus]);
  useEffect(() => { target.current = null; controls.current?.reset(); }, [resetKey, controls]);
  useFrame(() => {
    const c = controls.current;
    const t = target.current;
    if (!c || !t) return;
    c.target.lerp(t, 0.08);
      camera.position.lerp(new Vector3(t.x + 8, t.y + 10, t.z + 14), 0.08);
    if (c.target.distanceTo(t) < 0.05) target.current = null;
  });
  return null;
}

function Scene({ graph, view, query, selected, onSelect, paused, labels, focus, resetKey }: {
  graph: Graph; view: string; query: string; selected: string | null; onSelect: (id: string) => void; paused: boolean; labels: boolean;
  focus: [number, number, number] | null; resetKey: number;
}) {
  const controls = useRef<OrbitControlsImpl | null>(null);
  const pos = useMemo(() => layout(graph.nodes), [graph.nodes]);
  const visible = useMemo(() => visibleIds(graph.nodes, view, query), [graph.nodes, view, query]);
  const localTrace = selected === 'laptop_engine' || !!selected?.startsWith('local_');
  const connected = useMemo(() => {
    const ids = new Set(selected ? [selected] : []);
    if (selected) for (const edge of graph.edges) {
      if (edge.from === selected) ids.add(edge.to);
      if (edge.to === selected) ids.add(edge.from);
    }
    if (localTrace) {
      for (const id of ['d1', 'laptop_engine', 'worker', 'pipeline']) if (graph.nodes.some(node => node.id === id)) ids.add(id);
      if (selected === 'laptop_engine') for (const node of graph.nodes) if (node.id.startsWith('local_')) ids.add(node.id);
    }
    return ids;
  }, [selected, localTrace, graph.edges, graph.nodes]);
  const routeFocused = (edge: GEdge) => edge.from === selected || edge.to === selected || localTrace && connected.has(edge.from) && connected.has(edge.to);
  const routes = useMemo(() => graph.edges.flatMap(edge => {
    const from = pos[edge.from], to = pos[edge.to];
    if (!from || !to) return [];
    return [{ edge, from, to, points: connectionCurve(from, to).getPoints(24).map(point => [point.x, point.y, point.z] as [number, number, number]) }];
  }), [graph.edges, pos]);
  return <>
    <color attach="background" args={['#091728']} />
    <fog attach="fog" args={['#091728', 170, 350]} />
    <ambientLight intensity={0.85} />
    <directionalLight position={[10, 28, 12]} intensity={2.4} color="#d5e7ff" />
    <pointLight position={[-20, 12, -10]} intensity={90} distance={70} color="#698cff" />
    <gridHelper args={[110, 55, '#294762', '#142b40']} position={[0, -3, 3]} />
    {Object.entries(LAYER_CENTER).map(([key, center]) => {
      const layer = Number(key), nodes = graph.nodes.filter(node => node.layer === layer);
      if (!nodes.length) return null;
      const accent = LAYER_COLOR[layer];
      const depth = Math.max(9, Math.ceil(nodes.length / 3) * 3 + 3);
      const dim = !nodes.some(node => visible.has(node.id));
      const border: [number, number, number][] = [[-6.5, 0.27, -depth / 2], [6.5, 0.27, -depth / 2], [6.5, 0.27, depth / 2], [-6.5, 0.27, depth / 2], [-6.5, 0.27, -depth / 2]];
      return <group key={key} position={center}>
        <mesh><boxGeometry args={[13, 0.5, depth]} /><meshStandardMaterial color="#14283f" metalness={0.6} roughness={0.4} transparent opacity={dim ? 0.15 : 0.95} /></mesh>
        <Line points={border} color={accent} lineWidth={1.5} transparent opacity={dim ? 0.08 : 0.65} />
        <mesh position={[0, -0.6, 0]}><boxGeometry args={[12, 0.65, depth - 1]} /><meshStandardMaterial color="#0e2034" transparent opacity={dim ? 0.1 : 0.9} /></mesh>
        {!dim && <Html position={[0, 0.5, -depth / 2 - 0.9]} center zIndexRange={[10, 0]} style={{ pointerEvents: 'none' }}><div className="twin-3d-stage" style={{ borderColor: accent }}><span style={{ color: accent }}>LAYER {key}</span><strong>{LAYER_NAME[layer]}</strong><small>{nodes.length} components / {nodes.filter(node => node.activity === 'ACTIVE').length} active</small></div></Html>}
      </group>;
    })}
    {routes.map(({ edge, points }) => {
      const dim = !visible.has(edge.from) || !visible.has(edge.to) || !!selected && !routeFocused(edge);
      return <Line key={edge.id} points={points} color={edge.health === 'ERROR' ? STATUS_COLOR.ERROR : EDGE_COLOR[edge.type]} lineWidth={selected && !dim ? 2 : 1} transparent opacity={dim ? 0.025 : selected ? 0.9 : edge.active ? 0.38 : 0.1} dashed={edge.health !== 'RUNNING'} dashSize={0.3} gapSize={0.25} />;
    })}
    {routes.map(({ edge, from, to }, index) => {
      if (!edge.active || edge.health !== 'RUNNING' || !visible.has(edge.from) || !visible.has(edge.to) || selected && !routeFocused(edge)) return null;
      return <Dot key={edge.id} from={from} to={to} color={EDGE_COLOR[edge.type]} offset={(index * 0.137) % 1} paused={paused} carries={edge.carries} sender={graph.nodes.find(node => node.id === edge.from)?.label ?? edge.from} />;
    })}
    {graph.nodes.map(node => <NodeMesh key={node.id} node={node} pos={pos[node.id]} dim={!visible.has(node.id) || !!selected && !connected.has(node.id)} selected={selected === node.id} paused={paused} labels={labels} onSelect={onSelect} />)}
    <OrbitControls ref={controls} target={[0, 0, 3]} minDistance={10} maxDistance={280} maxPolarAngle={Math.PI / 2.12} enableDamping makeDefault />
    <CameraRig focus={focus} resetKey={resetKey} controls={controls} />
  </>;
}

export function ArchitectureGraph3D() {
  const { data, error, loading, reload } = useApi(() => api.get<Graph>('/architecture/graph'));
  const [view, setView] = useState('all');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [paused, setPaused] = useState(lowPerformance);
  const [labels, setLabels] = useState(true);
  const [edgeFilter, setEdgeFilter] = useState<Set<EdgeType>>(new Set(EDGE_TYPES));
  const [canWebgl] = useState(webglAvailable);
  const [use2d, setUse2d] = useState(() => !canWebgl);
  const [webglFailed, setWebglFailed] = useState(false);
  const [resetKey, setResetKey] = useState(0);
  const [focusPos, setFocusPos] = useState<[number, number, number] | null>(null);
  const wrap = useRef<HTMLDivElement>(null);

  // Live monitoring: refresh the read-only snapshot every 30 s. A failed refresh keeps the last good picture.
  useEffect(() => { const t = setInterval(() => { if (!document.hidden) reload(); }, 120_000); return () => clearInterval(t); }, [reload]);

  const graph = data;
  const pos = useMemo(() => (graph ? layout(graph.nodes) : {}), [graph]);
  const selectedNode = graph?.nodes.find(n => n.id === selected) ?? null;
  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const n of graph?.nodes ?? []) c[n.status] = (c[n.status] ?? 0) + 1;
    return c;
  }, [graph]);
  const activeCount = (graph?.nodes ?? []).filter(n => n.activity === 'ACTIVE').length;
  const failedCount = (graph?.nodes ?? []).filter(n => n.activity === 'FAILED').length;
  const shownEdges = (graph?.edges ?? []).filter(e => edgeFilter.has(e.type));
  const neighbours = (id: string) => ({ up: shownEdges.filter(e => e.to === id), down: shownEdges.filter(e => e.from === id) });
  const labelOf = (id: string) => graph?.nodes.find(x => x.id === id)?.label ?? id;

  const select = (id: string) => {
    setSelected(id);
    const p = pos[id];
    if (p) setFocusPos(p);
  };
  const toggleEdgeType = (t: EdgeType) => setEdgeFilter(prev => {
    const next = new Set(prev);
    if (next.has(t)) next.delete(t); else next.add(t);
    return next;
  });
  const fullscreen = () => { void wrap.current?.requestFullscreen?.(); };
  const showCanvas = !!graph && !use2d && !webglFailed && canWebgl;

  return (
    <div className="twin-shell">
      <header className="twin-header"><div><div className="twin-eyebrow">SYSTEM OBSERVATORY / READ-ONLY</div><h2>Inside your trading engine</h2><p>Market data. Intelligence. Execution. One connected system.</p></div><div className="twin-live">Snapshot every 30 seconds<small>{graph ? new Date(graph.generatedAt).toLocaleTimeString() : "Awaiting telemetry"}</small></div></header>
      <div className="twin-metrics">{[{ label: "Components", value: graph?.nodes.length ?? 0, note: "Across seven system layers" }, { label: "Running", value: counts.RUNNING ?? 0, note: "Healthy status reported" }, { label: "Working now", value: activeCount, note: "Recent activity recorded" }, { label: "Needs attention", value: (counts.ERROR ?? 0) + (counts.DEGRADED ?? 0), note: "Errors and degraded services" }, { label: "Offline / unknown", value: (counts.OFFLINE ?? 0) + (counts.UNKNOWN ?? 0), note: "Not necessarily a failure" }].map(stat => <div className="twin-metric" key={stat.label}><span>{stat.label}</span><strong>{stat.value}</strong><small>{stat.note}</small></div>)}</div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center', marginBottom: 10 }}>
        <strong>Explore the system</strong>
        <span className="muted small">read-only · refreshes every 30 s{graph ? ` · updated ${new Date(graph.generatedAt).toLocaleTimeString()}` : ''}</span>
        {error && <span className="badge fail">Refresh failed — showing last good data</span>}
        <span style={{ flex: 1 }} />
        <input placeholder="Search a component…" value={query} onChange={e => setQuery(e.target.value)} style={{ minWidth: 200 }} aria-label="Search components" />
        {!use2d && <button className="btn small" onClick={() => setLabels(v => !v)}>{labels ? 'Hide labels' : 'Show labels'}</button>}
        {!use2d && <button className="btn small" onClick={() => setPaused(p => !p)}>{paused ? 'Resume motion' : 'Pause motion'}</button>}
        {!use2d && <button className="btn small" onClick={() => { setSelected(null); setFocusPos(null); setResetKey(k => k + 1); }}>Reset camera</button>}
        <button className="btn small" onClick={() => setUse2d(value => !value)} disabled={!canWebgl || webglFailed}>{use2d ? "Explore in 3D" : "System map"}</button>
        <button className="btn small" onClick={fullscreen}>Full screen</button>
        <button className="btn small" onClick={() => { setView('prediction'); setQuery(''); setSelected('laptop_engine'); setFocusPos(null); setResetKey(value => value + 1); }}>Trace local models</button>
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }} role="group" aria-label="Views">
        {VIEWS.map(v => <button key={v.id} aria-pressed={view === v.id} className={`nav-btn ${view === v.id ? 'active' : ''}`} onClick={() => setView(v.id)}>{v.label}</button>)}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 10 }} role="group" aria-label="Connection types">
        {EDGE_TYPES.map(t => (
          <button key={t} className="btn small" aria-pressed={edgeFilter.has(t)} onClick={() => toggleEdgeType(t)} style={{ opacity: edgeFilter.has(t) ? 1 : 0.4, borderColor: EDGE_COLOR[t] }}>
            <span style={{ color: EDGE_COLOR[t] }}>●</span> {t.replace('_', ' ').toLowerCase()}
          </button>
        ))}
      </div>

      {!canWebgl && <div className="badge warn" style={{ marginBottom: 8 }}>This browser has no WebGL, so the system map is shown.</div>}
      {webglFailed && <div className="badge warn" style={{ marginBottom: 8 }}>3D could not start on this device; showing the system map.</div>}
      {error && !graph && <div className="badge fail" style={{ marginBottom: 8 }}>Architecture data unavailable: {error}</div>}
      {loading && !graph && !error && <div className="muted small">Loading architecture…</div>}

      <div className="small" style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginBottom: 10 }}>
        {(Object.keys(STATUS_COLOR) as Status[]).map(s => <span key={s}><span style={{ color: STATUS_COLOR[s] }}>●</span> {s.toLowerCase()} {counts[s] ?? 0}</span>)}
        <span>· <strong>{activeCount}</strong> working now</span>
        {failedCount > 0 && <span style={{ color: STATUS_COLOR.ERROR }}>· {failedCount} failed</span>}
      </div>
      <div className="muted small" style={{ marginBottom: 8 }}>
        {showCanvas ? "Drag to orbit / scroll to zoom / select a node for its connections. Motion reflects recorded activity, not simulated work." : "Follow the numbered layers from sources to execution. Select any component to inspect its live evidence and connections."}
      </div>

      <div className="twin-workspace">
        <div ref={wrap} className="twin-map">
          {showCanvas && (
            <div className="twin-3d-viewport" role="region" aria-label="Interactive 3D system model"><div className="twin-3d-hud"><span>3D SYSTEM MODEL</span><strong>Seven layers. One trading engine.</strong><small>Drag to orbit / zoom in for names / click to inspect</small></div>
              <div className="twin-3d-flow-note">Local flow: market history &gt; laptop models &gt; signed forecast &gt; Worker &gt; AI analysis <span>Advisory only / animation requires recent activity</span></div>
              <CanvasBoundary onFail={() => setWebglFailed(true)}>
                <Canvas camera={{ position: [30, 34, 46], fov: 48, near: 0.1, far: 400 }} dpr={[1, 1.5]} gl={{ antialias: true, powerPreference: 'low-power' }} onPointerMissed={() => { setSelected(null); setFocusPos(null); }}>
                  <Scene graph={graph!} view={view} query={query} selected={selected} onSelect={select} paused={paused} labels={labels} focus={focusPos} resetKey={resetKey} />
                </Canvas>
              </CanvasBoundary>
            </div>
          )}
          {graph && (!showCanvas) && (
            <div className="twin-layers">
              {Object.entries(LAYER_NAME).map(([layer, name]) => {
                const nodes = graph.nodes.filter(node => node.layer === Number(layer) && visibleIds(graph.nodes, view, query).has(node.id));
                if (!nodes.length) return null;
                return <section className="twin-layer" key={layer} aria-label={name}>
                  <div className="twin-layer-title"><span>{String(layer).padStart(2, '0')}</span><div><h3>{name}</h3><small>{nodes.length} components / {nodes.filter(node => node.activity === 'ACTIVE').length} active</small></div></div>
                  <div className="twin-node-grid">{nodes.map(node => <button key={node.id} className={'twin-node' + (selected === node.id ? ' is-selected' : '')} onClick={() => select(node.id)} aria-pressed={selected === node.id}>
                    <span className="twin-node-top"><span style={{ color: STATUS_COLOR[node.status] }}>&#9679; {node.status.toLowerCase()}</span><span>{node.where}</span></span>
                    <strong>{node.label}</strong><span className="twin-node-summary">{node.summary || 'No description available'}</span>
                    <span className="twin-node-bottom"><span>{node.activity === 'ACTIVE' ? 'Working now' : node.activity === 'FAILED' ? 'Activity failed' : 'Inspect component'}</span><span aria-hidden="true">&#8599;</span></span>
                  </button>)}</div>
                </section>;
              })}
              {!visibleIds(graph.nodes, view, query).size && <div className="empty"><h3>No matching components</h3><p>Try another search or select Complete System.</p><button className="btn" onClick={() => { setQuery(''); setView('all'); }}>Clear filters</button></div>}
            </div>
          )}
          {graph && !showCanvas && <details className="twin-connections"><summary>Inspect connections / {shownEdges.filter(edge => visibleIds(graph.nodes, view, query).has(edge.from) || visibleIds(graph.nodes, view, query).has(edge.to)).length} in this view</summary><div className="table-wrap"><table><thead><tr><th>Route</th><th>Carries</th><th>Health</th></tr></thead><tbody>{shownEdges.filter(edge => visibleIds(graph.nodes, view, query).has(edge.from) || visibleIds(graph.nodes, view, query).has(edge.to)).map(edge => <tr key={edge.id}><td><button className="twin-route" onClick={() => select(edge.from)}>{labelOf(edge.from)}</button><span aria-hidden="true"> / </span><button className="twin-route" onClick={() => select(edge.to)}>{labelOf(edge.to)}</button></td><td>{edge.carries}<div className="muted small">{edge.readOnly ? 'Read-only' : 'Can start an action'}</div></td><td>{edge.health.toLowerCase()}{edge.active ? ' / active' : ''}</td></tr>)}</tbody></table></div></details>}
          {!graph && !error && !loading && <div className="muted small">No data yet.</div>}
        </div>

        {!selectedNode && <aside className="twin-overview" aria-label="System overview"><div className="twin-eyebrow">OPERATIONS DESK</div><h3>What is happening?</h3><p>Select a component to inspect its evidence, live details, and connections.</p>
          <h4>Attention queue</h4>
          {(graph?.nodes ?? []).filter(node => ['ERROR', 'DEGRADED'].includes(node.status) || node.activity === 'FAILED').map(node => <button className="twin-activity" key={node.id} onClick={() => select(node.id)}><strong>{node.label}</strong><span>{node.doing || node.status.toLowerCase()}</span></button>)}
          {graph && !failedCount && !(counts.ERROR || counts.DEGRADED) && <div className="twin-clear">No errors or degraded components reported in this snapshot.</div>}
          <h4>Recent activity / {activeCount}</h4>
          {(graph?.nodes ?? []).filter(node => node.activity === 'ACTIVE').slice(0, 6).map(node => <button className="twin-activity" key={node.id} onClick={() => select(node.id)}><strong>{node.label}</strong><span>{node.doing || 'Recent activity recorded'}</span></button>)}
          {graph && !activeCount && <p>No recent activity recorded.</p>}
          <div className="twin-note">Configured is not running. Unknown means evidence is unavailable, not that a service has failed. This view cannot place trades or change settings.</div>
        </aside>}
        {selectedNode && graph && (
          <aside className="twin-inspector" aria-label="Component details">
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
              <strong>{selectedNode.label}</strong>
              <button className="btn small" onClick={() => { setSelected(null); setFocusPos(null); }}>Close</button>
            </div>
            <div className="small" style={{ marginTop: 6 }}><span style={{ color: STATUS_COLOR[selectedNode.status] }}>● {selectedNode.status}</span> · {LAYER_NAME[selectedNode.layer]} · runs on {selectedNode.where}</div>
            <div className="small" style={{ marginTop: 6 }}><strong>Doing now:</strong> {selectedNode.doing || '—'} <span className="muted">({selectedNode.activity.toLowerCase()})</span></div>
            <p className="small" style={{ margin: '8px 0' }}>{selectedNode.summary}</p>
            <div className="small">
              {Object.entries(selectedNode.details).map(([k, v]) => <div key={k}><span className="muted">{k}:</span> {v ?? '—'}</div>)}
              {!Object.keys(selectedNode.details).length && <div className="muted">No live details for this component.</div>}
            </div>
            <div className="small muted" style={{ marginTop: 8 }}>Implemented in: {selectedNode.evidence}</div>
            {(() => { const n = neighbours(selectedNode.id); return (
              <div className="small" style={{ marginTop: 8 }}>
                <div className="muted">Receives from</div>
                {n.up.map(e => <div key={e.id}>{labelOf(e.from)} · <span className="muted">{e.carries}</span> · {e.health}{e.active ? ' · moving' : ''}</div>)}
                {!n.up.length && <div className="muted">nothing</div>}
                <div className="muted" style={{ marginTop: 4 }}>Sends to</div>
                {n.down.map(e => <div key={e.id}>{labelOf(e.to)} · <span className="muted">{e.carries}</span> · {e.health} · {e.readOnly ? 'read-only' : 'can start an action'}</div>)}
                {!n.down.length && <div className="muted">nothing</div>}
              </div>
            ); })()}
          </aside>
        )}
      </div>
      <div className="muted small" style={{ marginTop: 10 }}>
        Replay of past sessions is not built yet: no recorded event stream exists in this view. Unknown means no evidence was found, not that the part is broken.
      </div>
    </div>
  );
}
