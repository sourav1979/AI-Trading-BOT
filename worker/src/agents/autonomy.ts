import type { Env } from '../env';
import { nowIso, write } from '../lib/db';

export function reviewDecision(type: string, text: string): 'REWARD' | 'PUNISH' | 'IGNORE' {
  if (type === 'praise') return 'REWARD';
  // Evidence already penalised by incident-specific rules must not be punished twice.
  if (/punished|trust\s*[−-]\d|possible rubber-stamping/i.test(text)) return 'IGNORE';
  return type === 'misbehaving' ? 'PUNISH' : 'IGNORE';
}

// Fixed-catalogue actions only. Reboots wait for no live exposure and an off-session window.
export async function actionAllowed(env: Env, code: string, now = new Date()) {
  if (code !== 'vps.reboot' && code !== 'vps.security_updates' && code !== 'vps.restart:atb-broker-gateway') return true;
  const exposure = await env.DB.prepare("SELECT COUNT(*) AS n FROM paper_trades WHERE venue = 'LIVE' AND status IN ('PENDING', 'OPEN', 'CLOSING')").first<{ n: number }>();
  if ((exposure?.n ?? 0) > 0) return false;
  if (code !== 'vps.reboot' && code !== 'vps.security_updates') return true;
  const ist = new Date(now.getTime() + 19_800_000);
  const minute = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return minute < 8 * 60 || minute >= 18 * 60;
}

export async function queueCoordinatorAction(env: Env, code: string, target: string, payload: unknown) {
  if (!await actionAllowed(env, code)) return null;
  if (code === 'vps.reboot' && await env.DB.prepare("SELECT 1 FROM telegram_approvals WHERE action_code = 'vps.reboot' AND decided_at >= ? LIMIT 1")
    .bind(new Date(Date.now() - 86400_000).toISOString()).first()) return null;
  const hour = nowIso().slice(0, 13);
  const id = `auto_${code}_${code === 'vps.reboot' ? hour.slice(0, 10) : hour}`;
  const now = nowIso();
  await write(env, { table: 'telegram_approvals', op: 'INSERT', source: 'coordinator.autofix' },
    env.DB.prepare(`INSERT OR IGNORE INTO telegram_approvals
      (id, expires_at, kind, action_code, payload_json, status, decided_at, target, user_note)
      VALUES (?, ?, 'AGENT_FIX', ?, ?, 'PROCEED', ?, ?, 'Automatically authorised by Coordinator')`)
      .bind(id, new Date(Date.now() + 3600_000).toISOString(), code, JSON.stringify(payload), now, target));
  return id;
}
