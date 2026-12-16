// Limits Panel: risk caps, square-off, gap dead-band scoring, volatility/exhaustion thresholds.
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { ErrorNotice, Switch, useAction } from '../common';

type F = { key: string; label: string; step?: number; min?: number; max?: number; suffix?: string; help?: string };

// Labels for the fields the AI may suggest (same names as the sections below).
const TUNABLE_LABELS: Record<string, string> = {
  exhaustion_cutoff_pct: 'Momentum exhaustion cutoff', breakeven_safety_factor: 'Premium breakeven factor',
  min_vol_confidence_pct: 'Min volatility confidence', tier2_min_vol_confidence_pct: 'Tier 2: min volatility confidence',
  tier2_exhaustion_cutoff_pct: 'Tier 2: exhaustion cutoff', gap_deadband_pct: 'Dead-band', gap_backing_pass_score: 'Backing pass score',
  oi_wall_proximity_pts: 'OI wall "testing" distance', oi_fresh_writing_pct: 'Fresh writing OI increase',
  daily_loss_limit_pct: 'Daily loss limit', max_lots: 'Max lots per order',
};

const SECTIONS: { title: string; fields: F[] }[] = [
  { title: 'Position & risk', fields: [
    { key: 'max_lots', label: 'Max lots per order', min: 1, max: 50, help: 'Hard cap 50; muzzle cap 5 applies automatically when confidence < 0.6' },
    { key: 'max_auto_trades_per_day', label: 'Max auto-trades per day', min: 0, max: 20 },
    { key: 'max_open_positions', label: 'Max open intraday trades', min: 1, max: 10, help: 'Scheduled AI runs wait while this many intraday trades are open; a manual execute still goes ahead with a warning' },
    { key: 'max_open_positional', label: 'Max open positional trades', min: 1, max: 10, help: 'Same rule for carried (positional) trades' },
    { key: 'capital_inr', label: 'Capital (₹)', min: 0, step: 1000, help: 'Base for the daily loss limit' },
    { key: 'daily_loss_limit_pct', label: 'Daily loss limit', step: 0.1, min: 0.1, max: 10, suffix: '%', help: 'Stops auto-trades; manual trades show a warning' },
  ] },
  { title: 'Square-off', fields: [
    { key: 'square_off_market_fallback_sec', label: 'Market-order fallback after', min: 1, max: 60, suffix: 's' },
  ] },
  { title: 'Entry filters', fields: [
    { key: 'exhaustion_cutoff_pct', label: 'Momentum exhaustion cutoff', min: 10, max: 100, suffix: '%' },
    { key: 'breakeven_safety_factor', label: 'Premium breakeven factor', step: 0.01, min: 1, max: 3, suffix: '×' },
    { key: 'min_vol_confidence_pct', label: 'Min volatility confidence', min: 0, max: 100, suffix: '%' },
    { key: 'tier2_min_vol_confidence_pct', label: 'Tier 2: min volatility confidence', min: 0, max: 100, suffix: '%' },
    { key: 'tier2_exhaustion_cutoff_pct', label: 'Tier 2: exhaustion cutoff', min: 10, max: 100, suffix: '%' },
  ] },
  { title: 'Gap dead-band (09:15–09:30)', fields: [
    { key: 'gap_deadband_pct', label: 'Dead-band', step: 0.05, min: 0, max: 2, suffix: '%' },
    { key: 'gap_backing_pass_score', label: 'Backing pass score', min: 0, max: 100, suffix: '/100' },
    { key: 'gap_weight_global', label: 'Weight: global indices', min: 0, max: 100 },
    { key: 'gap_weight_dxy', label: 'Weight: DXY', min: 0, max: 100 },
    { key: 'gap_weight_pcr', label: 'Weight: PCR (vol + OI)', min: 0, max: 100 },
    { key: 'gap_weight_oi_wall', label: 'Weight: OI wall', min: 0, max: 100 },
    { key: 'oi_wall_proximity_pts', label: 'OI wall "testing" distance', min: 1, max: 500, suffix: 'pts' },
    { key: 'oi_fresh_writing_pct', label: 'Fresh writing OI increase', min: 1, max: 500, suffix: '%' },
  ] },
];

interface Suggestion { id: string; at: string; trigger: string; field: string; current_value: number; suggested_value: number; reason: string }

export function LimitsPanel({ limits, reload }: { limits: Record<string, any>; reload: () => void }) {
  const [f, setF] = useState<Record<string, any>>(limits);
  const { busy, error, run } = useAction();
  const [saved, setSaved] = useState(false);
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const loadSuggestions = () => api.get<{ suggestions: Suggestion[] }>('/settings/limit-suggestions').then(r => setSuggestions(r.suggestions)).catch(() => {});
  useEffect(() => { setF(limits); loadSuggestions(); }, [limits]);
  const decide = (id: string, action: 'apply' | 'dismiss') => run(async () => {
    await api.post(`/settings/limit-suggestions/${id}/${action}`, {});
    await loadSuggestions();
    reload();
  });
  const dirty = Object.keys(f).some(k => f[k] !== limits[k]);
  const weightTotal = ['gap_weight_global', 'gap_weight_dxy', 'gap_weight_pcr', 'gap_weight_oi_wall'].reduce((s, k) => s + Number(f[k] ?? 0), 0);

  const save = () => run(async () => {
    const patch: Record<string, unknown> = {};
    for (const k of Object.keys(f)) if (f[k] !== limits[k] && k !== 'updated_at' && k !== 'id') patch[k] = f[k];
    await api.put('/settings/limits', patch);
    setSaved(true); setTimeout(() => setSaved(false), 2000);
    reload();
  });

  return (
    <div className="card">
      <div className="card-head">
        <div><h2>Limits</h2><p>Enforced on the server. Changes apply to the next ticket.</p></div>
        <div className="row">{saved && <span className="badge pass">Saved</span>}<button className="btn primary" disabled={busy || !dirty || weightTotal !== 100} onClick={save}>{busy ? 'Saving…' : 'Save limits'}</button></div>
      </div>
      {suggestions.length > 0 && (
        <div className="notice" style={{ marginBottom: 16 }}>
          <strong>AI suggestions</strong>
          <p className="muted small">Suggested from recent analysis runs and trade results. Nothing changes until you press Apply.</p>
          {suggestions.map(s => (
            <div key={s.id} className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start', marginTop: 8 }}>
              <div>
                <strong>{TUNABLE_LABELS[s.field] ?? s.field}</strong>: {s.current_value} → <strong>{s.suggested_value}</strong>
                <div className="small">{s.reason}</div>
              </div>
              <div className="row">
                <button className="btn small primary" disabled={busy} onClick={() => decide(s.id, 'apply')}>Apply</button>
                <button className="btn small" disabled={busy} onClick={() => decide(s.id, 'dismiss')}>Dismiss</button>
              </div>
            </div>
          ))}
        </div>
      )}
      {SECTIONS.map(sec => (
        <div key={sec.title} style={{ marginBottom: 16 }}>
          <h3 style={{ marginBottom: 8 }}>{sec.title}</h3>
          <div className="form-grid">
            {sec.fields.map(fl => (
              <label key={fl.key} className="field">{fl.label}{fl.suffix ? ` (${fl.suffix})` : ''}
                <input type="number" step={fl.step ?? 1} min={fl.min} max={fl.max} value={f[fl.key] ?? ''} onChange={e => setF(p => ({ ...p, [fl.key]: e.target.value === '' ? null : Number(e.target.value) }))} />
                {fl.help && <span className="muted small">{fl.help}</span>}
              </label>
            ))}
            {sec.title === 'Square-off' && (
              <label className="field">Forced square-off time (IST)
                <input type="time" min="15:00" max="15:20" value={f.square_off_time_ist ?? '15:15'} onChange={e => setF(p => ({ ...p, square_off_time_ist: e.target.value }))} />
                <span className="muted small">Between 15:00 and 15:20</span>
              </label>
            )}
            {sec.title === 'Position & risk' && (
              <label className="field">Minimum successful AI models
                <input type="number" min={1} max={10} step={1} value={f.consensus_min_models ?? 1} onChange={e => setF(p => ({ ...p, consensus_min_models: Number(e.target.value) }))} />
                <span className="muted small">1 permits reduced consensus: engine and local votes are advisory with one responding AI. Set 2 or more to require broader agreement.</span>
              </label>
            )}
            {sec.title === 'Position & risk' && (
              <div><Switch label="Apply daily learning lot cap" checked={!!f.learning_lot_cap_enabled} onChange={v => setF(p => ({ ...p, learning_lot_cap_enabled: v ? 1 : 0 }))} /><p className="muted small">When enabled, no measured trade improvement caps lots at 5 for up to 36 hours. Margin, stop-loss risk and max lots always apply.</p></div>
            )}
            {sec.title === 'Position & risk' && (
              <div className="row"><Switch label="Use broker margin as capital" checked={!!f.use_broker_margin_as_capital} onChange={v => setF(p => ({ ...p, use_broker_margin_as_capital: v ? 1 : 0 }))} /><span className="small">Use broker margin at 09:15 as capital</span></div>
            )}
          </div>
          {sec.title.startsWith('Gap') && weightTotal !== 100 && <p className="small" style={{ color: 'var(--fail)', marginTop: 6 }}>Weights must add up to 100 (now {weightTotal}).</p>}
        </div>
      ))}
      <ErrorNotice error={error} />
    </div>
  );
}
