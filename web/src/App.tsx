import { useEffect, useState } from 'react';
import { api } from './api';
import { Login } from './components/Login';
import { DataLogsTab } from './components/tabs/DataLogsTab';
import { AiUsageTab } from './components/tabs/AiUsageTab';
import { ForecastTab } from './components/tabs/ForecastTab';
import { AiChatTab, AiSuggestionTab, LearningGraphTab, LiveAnalysisTab } from './components/tabs/AnalysisTabs';
import { DailyLearningTab } from './components/tabs/DailyLearningTab';
import { GlobalMarketsTab, MacroNewsTab } from './components/tabs/InfoTabs';
import { SettingsTab } from './components/tabs/SettingsTab';
import { TradingTab } from './components/tabs/TradingTab';
import { TradeHistoryTab } from './components/tabs/TradeHistoryTab';
import { MarketStatusBar } from './components/MarketStatus';

const TABS = [
  { id: 'live', label: 'Live Analysis', path: '/' },
  { id: 'suggestion', label: 'AI Suggestion', path: '/suggestion' },
  { id: 'trading', label: 'Trading', path: '/trading' },
  { id: 'history', label: 'Trade History', path: '/trade-history' },
  { id: 'forecast', label: 'AI Forecast', path: '/forecast' },
  { id: 'chat', label: 'AI Chat', path: '/chat' },
  { id: 'usage', label: 'AI Usage', path: '/usage' },
  { id: 'global', label: 'Global Markets', path: '/global' },
  { id: 'news', label: 'Macro News', path: '/news' },
  { id: 'logs', label: 'Data & DB Logs', path: '/logs' },
  { id: 'learning', label: 'Learning Graph', path: '/learning' },
  { id: 'daily', label: 'Daily Learning', path: '/daily-learning' },
  { id: 'settings', label: 'Settings', path: '/settings' },
] as const;
type TabId = (typeof TABS)[number]['id'];

const tabFromPath = (): TabId => TABS.find(t => t.path === location.pathname)?.id ?? 'live';

export function App() {
  const [auth, setAuth] = useState<'loading' | 'in' | 'out'>('loading');
  const [tab, setTab] = useState<TabId>(tabFromPath);
  const [engine, setEngine] = useState<{ running: boolean; models: number } | null>(null);

  const checkAuth = () => api.get<{ authenticated: boolean }>('/auth/me').then(r => setAuth(r.authenticated ? 'in' : 'out')).catch(() => setAuth('out'));
  useEffect(() => { checkAuth(); }, []);
  useEffect(() => {
    const out = () => setAuth('out');
    const pop = () => setTab(tabFromPath());
    window.addEventListener('atb:logged-out', out);
    window.addEventListener('popstate', pop);
    return () => { window.removeEventListener('atb:logged-out', out); window.removeEventListener('popstate', pop); };
  }, []);
  useEffect(() => {
    if (auth !== 'in') return;
    api.get<{ settings: { engine_running: number }; testedModelCount: number }>('/settings')
      .then(s => setEngine({ running: !!s.settings.engine_running, models: s.testedModelCount })).catch(() => {});
  }, [auth, tab]);

  const go = (id: TabId) => {
    const t = TABS.find(x => x.id === id)!;
    history.pushState(null, '', t.path);
    setTab(id);
  };
  const logout = async () => { await api.post('/auth/logout').catch(() => {}); setAuth('out'); };

  if (auth === 'loading') return <div className="login-wrap muted">Loading…</div>;
  if (auth === 'out') return <Login onLoggedIn={() => { setAuth('in'); history.replaceState(null, '', location.pathname); }} />;

  const nav = TABS.map(t => (
    <button key={t.id} className={`nav-btn ${tab === t.id ? 'active' : ''}`} aria-current={tab === t.id ? 'page' : undefined} onClick={() => go(t.id)}>{t.label}</button>
  ));

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand"><span className="brand-mark">▲</span> AI Trading Bot</div>
        {nav}
        <div className="sidebar-foot">
          {engine && <span className={`badge ${engine.running ? 'pass' : ''}`}><span className="dot" />AI analysis {engine.running ? 'running' : 'stopped'}</span>}
          <button className="btn small" onClick={logout}>Log out</button>
        </div>
      </aside>
      <div className="workspace">
        <nav className="mobile-nav">{nav}<button className="nav-btn" onClick={logout}>Log out</button></nav>
        <main className="main">
          <MarketStatusBar />
          {tab === 'live' && <LiveAnalysisTab />}
          {tab === 'suggestion' && <AiSuggestionTab />}
          {tab === 'trading' && <TradingTab />}
          {tab === 'history' && <TradeHistoryTab />}
          {tab === 'forecast' && <ForecastTab />}
          {tab === 'usage' && <AiUsageTab />}
          {tab === 'chat' && <AiChatTab testedModelCount={engine?.models ?? 0} />}
          {tab === 'global' && <GlobalMarketsTab />}
          {tab === 'news' && <MacroNewsTab />}
          {tab === 'logs' && <DataLogsTab />}
          {tab === 'learning' && <LearningGraphTab />}
          {tab === 'daily' && <DailyLearningTab />}
          {tab === 'settings' && <SettingsTab />}
        </main>
      </div>
    </div>
  );
}
