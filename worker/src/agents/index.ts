// Agent schedule (driven by the 5-minute Worker cron). UTC minutes map to IST :00/:30 because IST = UTC+5:30.
import type { Env } from '../env';
import { logSystemError } from '../lib/db';
import { communicationFlow, dataPipeline, functionalChecker, newsFeed, security, systemHealth } from './checks';
import { coordinationManager, plantSlot } from './coordinator';
import { executionGuardian, fundsMargin, unauthorizedTrade } from './trading-checks';
import { executeApprovedWorkerActions, istNow, runAgent } from './core';

// Canaries are planted once per slot (see plantSlot in coordinator.ts), decided from the day's seed.
// Agents need migration 0007. Once the table exists it stays, so the check is remembered for the isolate's lifetime
// (it ran twice a minute and read sqlite_master each time).
let agentTablesSeen = false;
async function agentTablesReady(env: Env): Promise<boolean> {
  if (!agentTablesSeen) agentTablesSeen = !!(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'agent_state'").first());
  return agentTablesSeen;
}

function plantNow(): boolean {
  const t = istNow();
  const day = t.toISOString().slice(0, 10);
  const seed = [...day].reduce((a, ch) => a + ch.charCodeAt(0), 0);
  return plantSlot(t, seed);
}

// The Worker cron fires every minute; the manager itself runs with the five-minute agent cohort.
export async function runCoordinationManager(env: Env) {
  if (!(await agentTablesReady(env))) return;
  await runAgent(env, 'coordination_manager', 1, run => coordinationManager(run, { plantCanaries: plantNow() }))
    .catch(e => logSystemError(env, 'agents.coordination_manager', 'ERROR', e));
}

export async function runAgents(env: Env, scheduledTime: number) {
  const utc = new Date(scheduledTime);
  const m = utc.getUTCMinutes();
  const h = utc.getUTCHours();
  const safe = (name: string, p: Promise<unknown>) => p.catch(e => logSystemError(env, `agents.${name}`, 'ERROR', e));
  // Agents need migration 0007; skip quietly until it has been applied.
  if (!(await agentTablesReady(env))) return;

  await safe('actions', executeApprovedWorkerActions(env));

  // All other AI agents run every 5 minutes:
  if (m % 5 === 0) {
    await safe('system_health', runAgent(env, 'system_health', 5, systemHealth));
    await safe('communication_flow', runAgent(env, 'communication_flow', 5, communicationFlow));
    await safe('data_pipeline', runAgent(env, 'data_pipeline', 5, dataPipeline));
    await safe('execution_guardian', runAgent(env, 'execution_guardian', 5, executionGuardian));
    await safe('unauthorized_trade', runAgent(env, 'unauthorized_trade', 5, unauthorizedTrade));
    await safe('funds_margin', runAgent(env, 'funds_margin', 5, fundsMargin));
    await safe('news_feed', runAgent(env, 'news_feed', 5, newsFeed));
    await safe('functional_checker', runAgent(env, 'functional_checker', 5, functionalChecker));
    await safe('security', runAgent(env, 'security', 5, security));
  }

  // The single daily Coordinator report runs after EOD analysis in index.ts.
}
