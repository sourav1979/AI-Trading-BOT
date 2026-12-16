// AI Model Connections: add any provider/model with key, base URL, extra fields; Test; set active; budgets.
import { useState } from 'react';
import { api, fmtTime, type TestResult } from '../../api';
import { ConfirmButton, Empty, ErrorNotice, LastTested, StatusBadge, TestResultView, useAction, useApi } from '../common';
import type { SettingsData } from './EnginePanel';

type ProviderType = 'anthropic' | 'gemini' | 'openai_compatible' | 'custom_http';
interface Provider {
  id: string; name: string; provider_type: ProviderType; base_url: string | null; model: string; api_key_last4: string;
  use_analysis: number; use_chat: number; use_refiner: number; priority: number; daily_call_budget: number | null; daily_token_budget: number | null;
  enabled: number; last_test_at: string | null; last_test_status: string | null; usage_today: { calls: number; tokens: number }; temperature_supported: boolean;
  price_in_per_m: number | null; price_out_per_m: number | null; price_currency: 'USD' | 'INR';
  exhausted_kind: string | null; revive_at: string | null; next_check_at: string | null;
  use_decision: number; decision_vote_live: number;
  decision_evidence?: { days: number; judged: number; correct: number; min_days: number };   // decision models only
}

const TYPE_LABEL: Record<ProviderType, string> = { anthropic: 'Anthropic (Claude)', gemini: 'Google Gemini', openai_compatible: 'OpenAI-compatible', custom_http: 'Custom HTTP' };

// "OpenRouter" is a preset of the OpenAI-compatible type with its endpoint and the free router model filled in.
type Choice = ProviderType | 'openrouter';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1';
const OPENROUTER_DEFAULT_MODEL = 'openrouter/free';
const CHOICES: [Choice, string][] = [
  ['anthropic', 'Anthropic (Claude)'], ['gemini', 'Google Gemini'], ['openrouter', 'OpenRouter (free & routed models)'],
  ['openai_compatible', 'OpenAI-compatible (other)'], ['custom_http', 'Custom HTTP'],
];
const hostOf = (url?: string | null) => { try { return url ? new URL(url).hostname : ''; } catch { return ''; } };
// Same rule as the Worker (providers/ai.ts): TypeSafe Jev decision models answer typed questions, never text.
const isDecisionModel = (model: string) => /^(?:typesafe\/|~typesafe\/)?jev-(?:\d|latest|preview)/i.test(model);
const isOpenRouter = (url?: string | null) => /(^|\.)openrouter\.ai$/.test(hostOf(url));
const providerLabel = (p: { provider_type: ProviderType; base_url: string | null }) => (isOpenRouter(p.base_url) ? 'OpenRouter' : TYPE_LABEL[p.provider_type]);

const blankForm = { name: '', provider_type: 'anthropic' as ProviderType, base_url: '', model: '', api_key: '', extra: '', use_analysis: true, use_chat: true, use_refiner: true, use_decision: true, priority: 100, daily_call_budget: '', daily_token_budget: '', price_in_per_m: '', price_out_per_m: '', price_currency: 'USD' as 'USD' | 'INR' };

function ProviderForm({ initial, onDone, onCancel, defaults }: { initial?: Provider; onDone: () => void; onCancel: () => void; defaults: Record<string, string> }) {
  const [f, setF] = useState(initial ? {
    ...blankForm, ...initial, base_url: isOpenRouter(initial.base_url) ? OPENROUTER_URL : initial.base_url ?? '', api_key: '', extra: '',
    use_analysis: !!initial.use_analysis, use_chat: !!initial.use_chat, use_refiner: !!initial.use_refiner, use_decision: !!initial.use_decision,
    daily_call_budget: initial.daily_call_budget?.toString() ?? '', daily_token_budget: initial.daily_token_budget?.toString() ?? '',
    price_in_per_m: initial.price_in_per_m?.toString() ?? '', price_out_per_m: initial.price_out_per_m?.toString() ?? '', price_currency: initial.price_currency ?? 'USD',
  } : { ...blankForm, model: defaults.anthropic ?? '' });
  const [models, setModels] = useState<string[]>([]);
  const [choice, setChoice] = useState<Choice>(initial ? (isOpenRouter(initial.base_url) ? 'openrouter' : initial.provider_type) : 'anthropic');
  const { busy, error, setError, run } = useAction();
  const set = (k: string, v: unknown) => setF(p => ({ ...p, [k]: v }));
  const needsBase = choice === 'openai_compatible' || choice === 'custom_http';

  const pickChoice = (c: Choice) => {
    setChoice(c);
    setModels([]);
    if (c === 'openrouter') {
      setF(p => ({ ...p, provider_type: 'openai_compatible', base_url: OPENROUTER_URL, model: OPENROUTER_DEFAULT_MODEL, name: p.name || 'OpenRouter' }));
    } else {
      setF(p => ({ ...p, provider_type: c, base_url: isOpenRouter(p.base_url) ? '' : p.base_url, model: defaults[c] ?? '' }));
    }
  };

  const parseExtra = (): Record<string, string> | null => {
    if (!f.extra.trim()) return {};
    const out: Record<string, string> = {};
    for (const line of f.extra.split('\n')) {
      if (!line.trim()) continue;
      const i = line.indexOf(':');
      if (i < 1) { setError(`Extra fields: use "Name: value" per line (problem: "${line}")`); return null; }
      out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
    return out;
  };

  const loadModels = () => run(async () => {
    const body = initial && !f.api_key ? { id: initial.id } : { provider_type: f.provider_type, base_url: f.base_url, api_key: f.api_key, extra: parseExtra() ?? {} };
    const r = await api.post<{ models: string[] }>('/ai-providers/models', body);
    setModels(r.models);
    if (!r.models.length) setError('The provider returned no models — type the model name manually.');
    else setError(null);
  });

  const submit = (e: React.FormEvent) => {
    e.preventDefault();
    const extra = parseExtra();
    if (extra === null) return;
    run(async () => {
      const body: Record<string, unknown> = {
        name: f.name, provider_type: f.provider_type, base_url: f.base_url || null, model: f.model, use_analysis: f.use_analysis, use_chat: f.use_chat, use_refiner: f.use_refiner,
        use_decision: isDecisionModel(f.model) && f.use_decision,
        priority: Number(f.priority) || 100, daily_call_budget: f.daily_call_budget ? Number(f.daily_call_budget) : null, daily_token_budget: f.daily_token_budget ? Number(f.daily_token_budget) : null,
        price_in_per_m: f.price_in_per_m === '' ? null : Number(f.price_in_per_m), price_out_per_m: f.price_out_per_m === '' ? null : Number(f.price_out_per_m), price_currency: f.price_currency,
      };
      if (f.api_key) body.api_key = f.api_key;
      if (f.extra.trim() || !initial) body.extra = extra;
      if (initial) await api.put(`/ai-providers/${initial.id}`, body); else await api.post('/ai-providers', body);
      onDone();
    });
  };

  return (
    <form className="card stack" onSubmit={submit}>
      <h3>{initial ? `Edit ${initial.name}` : 'Add AI model'}</h3>
      <div className="form-grid">
        <label className="field">Connection name<input value={f.name} onChange={e => set('name', e.target.value)} placeholder="e.g. Claude main" required /></label>
        <label className="field">Provider
          <select value={choice} onChange={e => pickChoice(e.target.value as Choice)}>
            {CHOICES.map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
        </label>
        <label className="field">API key{initial && <span className="muted small"> (leave blank to keep ••••{initial.api_key_last4})</span>}
          <input type="password" autoComplete="off" value={f.api_key} onChange={e => set('api_key', e.target.value.trim().replace(/^(x-goog-api-key|x-api-key|authorization)\s*:\s*(bearer\s+)?/i, ''))} placeholder="paste only the key" required={!initial} />
        </label>
        <label className="field">{needsBase ? 'Base URL / endpoint (required)' : 'Base URL (optional override)'}
          <input type="url" value={f.base_url} readOnly={choice === 'openrouter'} onChange={e => set('base_url', e.target.value.trim())} placeholder={choice === 'openai_compatible' ? 'https://api.example.com/v1' : 'leave empty — default endpoint is used'} required={needsBase} />
        </label>
        <label className="field">Model {models.length > 0 && <span className="muted small">({models.length} available — type to search, or enter any id)</span>}
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            {/* Always a free-text box: the loaded list only offers suggestions, so any id (e.g. openrouter/free) can be used. */}
            <input style={{ flex: 1 }} list="atb-model-options" value={f.model} onChange={e => set('model', e.target.value.trim())} placeholder="model id" required />
            <datalist id="atb-model-options">{models.map(m => <option key={m} value={m} />)}</datalist>
            <button type="button" className="btn small" disabled={busy || (!f.api_key && !initial && choice !== 'openrouter')} onClick={loadModels}>Load list</button>
          </div>
          {choice === 'openrouter' && (
            <span className="row small" style={{ gap: 6 }}>
              <button type="button" className={`btn small ${f.model === 'openrouter/free' ? 'primary' : ''}`} onClick={() => set('model', 'openrouter/free')}>openrouter/free</button>
              <button type="button" className={`btn small ${f.model === 'openrouter/auto' ? 'primary' : ''}`} onClick={() => set('model', 'openrouter/auto')}>openrouter/auto</button>
              <button type="button" className={`btn small ${f.model === 'typesafe/jev-1.13' ? 'primary' : ''}`} onClick={() => set('model', 'typesafe/jev-1.13')}>typesafe/jev-1.13 (decision model)</button>
              <span className="muted">free = OpenRouter picks a free model for each request · auto = picks the best model (paid)</span>
            </span>
          )}
        </label>
        <label className="field">Priority (failover order, lower first)<input type="number" min={1} value={f.priority} onChange={e => set('priority', e.target.value)} /></label>
        <label className="field">Daily call budget<input type="number" min={1} value={f.daily_call_budget} onChange={e => set('daily_call_budget', e.target.value)} placeholder="no limit" /></label>
        <label className="field">Daily token budget<input type="number" min={1} value={f.daily_token_budget} onChange={e => set('daily_token_budget', e.target.value)} placeholder="no limit" /></label>
        <label className="field">Input price per 1M tokens (for the AI Usage cost estimate)<input type="number" min={0} step="any" value={f.price_in_per_m} onChange={e => set('price_in_per_m', e.target.value)} placeholder="not set" /></label>
        <label className="field">Output price per 1M tokens<input type="number" min={0} step="any" value={f.price_out_per_m} onChange={e => set('price_out_per_m', e.target.value)} placeholder="not set" /></label>
        <label className="field">Price currency<select value={f.price_currency} onChange={e => set('price_currency', e.target.value)}><option value="USD">USD ($)</option><option value="INR">INR (₹)</option></select></label>
      </div>
      <label className="field">Extra fields / headers (optional, one "Name: value" per line — encrypted)
        <textarea rows={2} value={f.extra} onChange={e => set('extra', e.target.value)} placeholder={initial ? 'leave blank to keep existing' : 'anthropic-beta: …'} />
      </label>
      <div className="row">
        <span className="muted small">Use for:</span>
        {isDecisionModel(f.model) ? (<>
          <label className="check"><input type="checkbox" checked={f.use_decision} onChange={e => set('use_decision', e.target.checked)} />Decision helper</label>
          <span className="muted small">Typed answers only: direction vote (shadow until you count it), stand-aside, trade check (would-veto recorded, never blocks).</span>
        </>) : (<>
          <label className="check"><input type="checkbox" checked={f.use_analysis} onChange={e => set('use_analysis', e.target.checked)} />Analysis</label>
          <label className="check"><input type="checkbox" checked={f.use_chat} onChange={e => set('use_chat', e.target.checked)} />Chat</label>
          <label className="check"><input type="checkbox" checked={f.use_refiner} onChange={e => set('use_refiner', e.target.checked)} />Refiner</label>
        </>)}
      </div>
      <ErrorNotice error={error} />
      <div className="row"><button className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button><button type="button" className="btn" onClick={onCancel}>Cancel</button></div>
    </form>
  );
}

export function AiModelsPanel({ settings, reloadSettings }: { settings: SettingsData; reloadSettings: () => void }) {
  const { data, error, reload } = useApi(() => api.get<{ providers: Provider[]; defaults: Record<string, string> }>('/ai-providers'));
  const [editing, setEditing] = useState<Provider | 'new' | null>(null);
  const [tests, setTests] = useState<Record<string, TestResult>>({});
  const act = useAction();
  const refresh = () => { reload(); reloadSettings(); };

  const test = (p: Provider) => act.run(async () => {
    const r = await api.post<TestResult>(`/ai-providers/${p.id}/test`);
    setTests(t => ({ ...t, [p.id]: r }));
    refresh();
  });
  const remove = (p: Provider) => act.run(async () => { await api.del(`/ai-providers/${p.id}`); if (editing !== 'new' && editing?.id === p.id) setEditing(null); refresh(); });
  const toggle = (p: Provider) => act.run(async () => { await api.put(`/ai-providers/${p.id}`, { enabled: !p.enabled }); refresh(); });
  const setVoteLive = (p: Provider, live: boolean) => act.run(async () => { await api.put(`/ai-providers/${p.id}`, { decision_vote_live: live }); refresh(); });

  return (
    <div className="card">
      <div className="card-head">
        <div><h2>AI model connections</h2><p>Keys are encrypted (AES-GCM) and never shown again. Add any provider; Test proves it works.</p></div>
        <button className="btn primary" onClick={() => setEditing('new')}>+ Add AI model</button>
      </div>
      <ErrorNotice error={error ?? act.error} />
      {editing && <ProviderForm initial={editing === 'new' ? undefined : editing} defaults={data?.defaults ?? {}} onCancel={() => setEditing(null)} onDone={() => { setEditing(null); refresh(); }} />}
      {data && !data.providers.length && !editing && <Empty title="No AI models yet">Add a Claude, Gemini or other model with its API key, then press Test.</Empty>}
      <div className="stack" style={{ marginTop: 10 }}>
        {data?.providers.map(p => (
          <div key={p.id} className="card" style={{ margin: 0 }}>
            <div className="row">
              <strong>{p.name}</strong><StatusBadge status={p.last_test_status} />
              {!p.enabled && <span className="badge">Disabled</span>}
              {isDecisionModel(p.model) && <span className="badge warn" title="Answers typed questions through OpenRouter's Decisions API: direction vote, stand-aside and a trade check. Never used for text, chat or refining.">{p.use_decision ? `Decision helper · vote ${p.decision_vote_live ? 'counted' : 'in shadow'}` : 'Decision model · helper off'}</span>}
              <span className="spacer" />
              <button className="btn small primary" disabled={act.busy} onClick={() => test(p)}>{act.busy ? 'Testing…' : 'Test'}</button>
              <button className="btn small" onClick={() => setEditing(p)}>Edit</button>
              <button className="btn small" onClick={() => toggle(p)}>{p.enabled ? 'Disable' : 'Enable'}</button>
              <ConfirmButton className="btn small danger" disabled={act.busy} label="Delete" confirmLabel="Delete" question={`Delete "${p.name}"? Its stored key is erased.`} onConfirm={() => remove(p)} />
            </div>
            <p className="muted small" style={{ marginTop: 6 }}>
              {providerLabel(p)} · <span className="mono">{p.model}</span> · key ••••{p.api_key_last4} · priority {p.priority}
              {' · '}today {p.usage_today.calls}{p.daily_call_budget ? `/${p.daily_call_budget}` : ''} calls, {p.usage_today.tokens.toLocaleString()}{p.daily_token_budget ? `/${p.daily_token_budget.toLocaleString()}` : ''} tokens
              {!p.temperature_supported && ' · temperature not applied for this model'}
              {p.exhausted_kind && <> · <span className="badge fail">{p.exhausted_kind.toLowerCase()} exhausted</span> {p.revive_at ? `revives ~${fmtTime(p.revive_at)}` : 'revives after top-up'} (details on AI Usage)</>}
            </p>
            {isDecisionModel(p.model) && p.decision_evidence && (() => {
              const ev = p.decision_evidence;
              const enough = ev.days >= ev.min_days;
              return (
                <div className="row small" style={{ marginTop: 6 }}>
                  <span className="muted">
                    Shadow evidence: {ev.days}/{ev.min_days} trading days judged
                    {ev.judged ? ` · direction ${Math.round((ev.correct / ev.judged) * 100)}% (${ev.correct}/${ev.judged}, ±0.25× expected-move band)` : ''}.
                    {' '}Would-veto and stand-aside answers are on each ticket's consensus. Its scores are typed answers, not probabilities of success.
                  </span>
                  <span className="spacer" />
                  {p.decision_vote_live
                    ? <button className="btn small" disabled={act.busy} onClick={() => setVoteLive(p, false)}>Back to shadow</button>
                    : <ConfirmButton className="btn small" disabled={act.busy || !enough} label={enough ? 'Count its vote' : `Count its vote (after ${ev.min_days} days)`} confirmLabel="Count it"
                        question={`Count ${p.name}'s direction vote in the consensus from the next run (weight from its 30-day accuracy)? This can change which trades are suggested.`} onConfirm={() => setVoteLive(p, true)} />}
                </div>
              );
            })()}
            <div className="row" style={{ marginTop: 6 }}>
              <LastTested at={p.last_test_at} status={p.last_test_status} />
              <span className="spacer" />
            </div>
            <TestResultView result={tests[p.id] ?? null} context={`AI model test: ${p.name} (${p.provider_type}, ${p.model})`} />
          </div>
        ))}
      </div>
    </div>
  );
}
