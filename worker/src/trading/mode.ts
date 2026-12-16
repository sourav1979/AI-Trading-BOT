// Paper ⇄ Live switch. Paper is the default and switching back to it is instant. Switching to Live needs the
// dashboard confirmation, a ready live venue (Angel One tested + gateway online) and a Telegram Proceed.
import type { Env } from '../env';
import { requestApproval } from '../agents/core';
import { nowIso, write } from '../lib/db';
import { sendTelegram } from '../lib/telegram';
import { latestFunds, liveReadiness, syncFunds } from './live';

export async function requestLiveMode(env: Env) {
  const ready = await liveReadiness(env);
  if (!ready.ok) throw new Error(`Live trading is not ready: ${ready.problems.join('; ')}`);
  const funds = await syncFunds(env, ready.brokerId!);
  const id = await requestApproval(env, {
    kind: 'LIVE_MODE', expiresMin: 15, payload: { brokerId: ready.brokerId },
    text: `⚠️ Switch AI trading to LIVE?\nValidated AI tickets will place REAL orders on your broker${(await autoOn(env)) ? ' automatically (auto-trade is on)' : ' when you press Execute'}.\nAvailable margin ₹${funds.available_margin ?? '—'} · cash ₹${funds.available_cash ?? '—'} · collateral ₹${funds.collateral ?? '—'}`,
  });
  await write(env, { table: 'ai_system_settings', op: 'UPDATE', source: 'api.trading.mode.request' },
    env.DB.prepare('UPDATE ai_system_settings SET live_approval_id = ?, updated_at = ? WHERE id = 1').bind(id, nowIso()));
  return id;
}

const autoOn = async (env: Env) => !!(await env.DB.prepare("SELECT 1 FROM ai_system_settings WHERE id = 1 AND execution_mode = 'AUTO' AND auto_trade_enabled = 1").first());

export async function setPaperMode(env: Env, source: string) {
  await write(env, { table: 'ai_system_settings', op: 'UPDATE', source },
    env.DB.prepare("UPDATE ai_system_settings SET trading_mode = 'PAPER', live_approval_id = NULL, updated_at = ? WHERE id = 1").bind(nowIso()));
}

// Applies the Telegram decision on a pending Live request (called by the cron and by the Trading page poll).
export async function applyLiveModeDecision(env: Env) {
  const s = await env.DB.prepare('SELECT live_approval_id FROM ai_system_settings WHERE id = 1').first<{ live_approval_id: string | null }>();
  if (!s?.live_approval_id) return null;
  const a = await env.DB.prepare('SELECT status FROM telegram_approvals WHERE id = ?').bind(s.live_approval_id).first<{ status: string }>();
  if (!a || a.status === 'PENDING') return 'PENDING';
  if (a.status === 'PROCEED') {
    const ready = await liveReadiness(env);
    if (ready.ok) {
      await write(env, { table: 'ai_system_settings', op: 'UPDATE', source: 'telegram.live_mode' },
        env.DB.prepare("UPDATE ai_system_settings SET trading_mode = 'LIVE', live_approval_id = NULL, updated_at = ? WHERE id = 1").bind(nowIso()));
      await sendTelegram(env, '🟢 AI trading is now LIVE. Switch back to Paper any time in Settings → Execution.').catch(() => {});
      return 'LIVE';
    }
    await sendTelegram(env, `⚠️ Live switch approved but not applied: ${ready.problems.join('; ')}. Still on PAPER.`).catch(() => {});
  }
  await env.DB.prepare('UPDATE ai_system_settings SET live_approval_id = NULL WHERE id = 1').run();
  await env.DB.prepare('UPDATE telegram_approvals SET applied_at = ? WHERE id = ?').bind(nowIso(), s.live_approval_id).run();
  return 'PAPER';
}

// Cron safety net for funds: every 5 min in market hours (every 30 min otherwise) when the VPS push is older.
export async function cronFundsSync(env: Env, marketHours: boolean) {
  const ready = await liveReadiness(env);
  if (!ready.ok) return;
  const f = await latestFunds(env);
  const age = f ? Date.now() - Date.parse(f.at) : Infinity;
  if (age > (marketHours ? 4 : 30) * 60_000) await syncFunds(env, ready.brokerId!);
}
