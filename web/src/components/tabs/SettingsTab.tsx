import { useState } from 'react';
import { api } from '../../api';
import { ErrorNotice, PageHead, useApi } from '../common';
import { AiModelsPanel } from '../settings/AiModelsPanel';
import { BrokersPanel } from '../settings/BrokersPanel';
import { DataSourcesPanel } from '../settings/DataSourcesPanel';
import { EnginePanel, type SettingsData } from '../settings/EnginePanel';
import { LimitsPanel } from '../settings/LimitsPanel';
import { McpPanel } from '../settings/McpPanel';
import { AccountPanel, TelegramPanel } from '../settings/TelegramAccountPanels';
import { ModeSwitch, type State } from './TradingTab';

const SECTIONS = ['AI', 'Execution', 'Brokers', 'MCP servers', 'Data sources', 'Limits', 'Telegram', 'Account'] as const;
type Section = (typeof SECTIONS)[number];

// Paper / Live switch and the execution state, moved here from the Trading page.
function ExecutionPanel() {
  const { data, error, reload } = useApi(() => api.get<State>('/trading/state'));
  if (!data) return <ErrorNotice error={error} />;
  return <ModeSwitch s={data.settings} ready={data.ready} funds={data.live.funds} reload={reload} />;
}

export function SettingsTab() {
  const params = new URLSearchParams(location.search);
  const initial: Section = params.has('broker_login') ? 'Brokers' : params.has('mcp_login') ? 'MCP servers' : 'AI';
  const [section, setSection] = useState<Section>(initial);
  const { data, error, reload } = useApi(() => api.get<SettingsData>('/settings'));

  return (
    <>
      <PageHead title="Settings" sub="Connections, AI engine, risk limits and account security." />
      <div className="subtabs" role="tablist">
        {SECTIONS.map(s => <button key={s} role="tab" aria-selected={section === s} className={section === s ? 'active' : ''} onClick={() => setSection(s)}>{s}</button>)}
      </div>
      <ErrorNotice error={error} />
      {data && section === 'AI' && <><EnginePanel data={data} reload={reload} /><AiModelsPanel settings={data} reloadSettings={reload} /></>}
      {section === 'Execution' && <ExecutionPanel />}
      {section === 'Brokers' && <BrokersPanel />}
      {section === 'MCP servers' && <McpPanel />}
      {section === 'Data sources' && <DataSourcesPanel />}
      {data && section === 'Limits' && <LimitsPanel limits={data.limits} reload={reload} />}
      {data && section === 'Telegram' && <TelegramPanel telegram={data.telegram} reload={reload} />}
      {section === 'Account' && <AccountPanel />}
    </>
  );
}
