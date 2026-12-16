// Activate AI toggle, Start/Stop Analysis, interval, temperature, execution mode, kill switch.
import { useEffect, useState } from 'react';
import { api } from '../../api';
import { ConfirmButton, ErrorNotice, Switch, useAction } from '../common';

export interface SettingsData {
  settings: {
    engine_running: number; ai_active: number; analysis_interval_min: number; temperature: number; auto_schedule: number; schedule_held: number;
    execution_mode: 'MANUAL' | 'AUTO'; auto_trade_enabled: number; kill_switch: number;
    active_analysis_provider_id: string | null; active_chat_provider_id: string | null;
  };
  limits: Record<string, any>;
  telegram: { configured: boolean; source?: string; chatIdHint?: string };
  testedModelCount: number;
}

export function EnginePanel({ data, reload }: { data: SettingsData; reload: () => void }) {
  const s = data.settings;
  const [temp, setTemp] = useState(s.temperature);
  const { busy, error, run } = useAction();
  useEffect(() => setTemp(s.temperature), [s.temperature]);
  const save = (patch: Record<string, unknown>) => run(async () => { await api.put('/settings', patch); reload(); });
  const noModel = data.testedModelCount === 0;

  return (
    <div className="card">
      <div className="card-head">
        <div><h2>AI engine</h2><p>Controls whether the AI reads market data, predicts direction and creates trade tickets.</p></div>
      </div>
      {noModel && <div className="notice warn" style={{ marginBottom: 12 }}>Add an AI model below and pass its <strong>Test</strong> to enable these controls.</div>}
      <div className="grid grid-2">
        <div className="row">
          <Switch label="Activate AI" checked={!!s.ai_active} disabled={busy || (noModel && !s.ai_active)} onChange={v => save({ ai_active: v })} />
          <div><strong>Activate AI</strong><p className="muted small">Master switch for AI reading data and generating tickets.</p></div>
        </div>
        <div className="row">
          <button className={`btn ${s.engine_running ? '' : 'primary'}`} disabled={busy || (!s.engine_running && (!s.ai_active || noModel))}
            onClick={() => save({ engine_running: !s.engine_running })}>
            {s.engine_running ? '■ Stop AI Analysis' : '▶ Start AI Analysis'}
          </button>
          <span className={`badge ${s.engine_running ? 'pass' : ''}`}><span className="dot" />{s.engine_running ? 'Running' : s.schedule_held ? 'Paused — trade limit reached' : 'Stopped — zero AI tokens used'}</span>
        </div>
        <div className="row">
          <Switch label="Run automatically" checked={!!s.auto_schedule} disabled={busy} onChange={v => save({ auto_schedule: v })} />
          <div><strong>Run automatically on market days</strong><p className="muted small">Starts at 09:15 IST and stops at 14:00 IST every trading day. Pauses while a trade limit is reached and restarts when a trade closes.</p></div>
        </div>
        <p className="muted small">Trader Neo v1 checks fresh market evidence every minute while running. AI predictions are requested only for eligible opportunities; trading mode and risk limits remain under your control.</p>
        <label className="field">AI temperature: <strong style={{ color: 'var(--text)' }}>{temp.toFixed(2)}</strong>
          <input type="range" min={0} max={1} step={0.05} value={temp} disabled={busy}
            onChange={e => setTemp(Number(e.target.value))} onMouseUp={() => save({ temperature: temp })} onKeyUp={() => save({ temperature: temp })} onTouchEnd={() => save({ temperature: temp })} />
          <span className="muted small">Applies to OpenAI-compatible models, Gemini 2.x and older Claude models. Gemini 3+ and current Claude models (Opus 5.5, Sonnet 5.5, Haiku 5.5, Fable) don't accept a temperature setting, so it's skipped for them.</span>
        </label>
      </div>
      <hr className="divider" />
      <div className="grid grid-2">
        <div>
          <strong>Execution mode</strong>
          <div className="tf-bar" role="radiogroup" aria-label="Execution mode" style={{ margin: '8px 0' }}>
            <button role="radio" aria-checked={s.execution_mode === 'MANUAL'} className={`btn small${s.execution_mode === 'MANUAL' ? ' primary' : ''}`} disabled={busy || s.execution_mode === 'MANUAL'}
              onClick={() => save({ execution_mode: 'MANUAL' })}>Manual</button>
            {s.execution_mode === 'AUTO'
              ? <button role="radio" aria-checked className="btn small primary" disabled>Fully automatic (AI only)</button>
              : <ConfirmButton disabled={busy} label="Fully automatic (AI only)" confirmLabel="Switch to automatic"
                  question="The AI will open, adjust and exit trades by itself (paper or live per the Paper/Live switch in Settings → Execution)." onConfirm={() => save({ execution_mode: 'AUTO' })} />}
          </div>
          <p className="muted small">{s.execution_mode === 'MANUAL'
            ? 'Manual: every analysis run, all your AI models, the local models and the engine agents vote on one consolidated suggestion. A validated ticket waits on the AI Suggestion page for your Execute until the next run replaces it; it is re-checked at current prices when you press it. Once executed, stop-loss, target and trailing are enforced and the AI review agent manages the trade.'
            : 'Fully automatic: the same consolidated suggestion is executed by the AI itself, which also adjusts open trades (stop, target, trailing, risk-reducing leg changes) and exits them.'} Paper or real broker orders follow the Paper/Live switch in Settings → Execution. Use the kill switch to stop all orders, or Close on a trade in an emergency.</p>
        </div>
        <div className="row">
          <Switch label="Kill switch" checked={!!s.kill_switch} disabled={busy} onChange={v => save({ kill_switch: v })} />
          <div><strong>Kill switch</strong><p className="muted small">When on, no orders of any kind are sent.</p></div>
        </div>
      </div>
      <ErrorNotice error={error} />
    </div>
  );
}
