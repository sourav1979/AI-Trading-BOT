import type { Env } from '../env';
import { hubWrite } from './store';

export async function retainHubHistory(env:Env) {
  const cutoff=new Date(Date.now()-180*86400000).toISOString();
  const candidates=(await env.DB.prepare("SELECT id FROM agent_conversations WHERE status='COMPLETE' AND updated_at<? AND NOT EXISTS(SELECT 1 FROM agent_improvement_proposals p WHERE p.conversation_id=agent_conversations.id) AND NOT EXISTS(SELECT 1 FROM agent_model_requests r WHERE r.conversation_id=agent_conversations.id AND r.status='RUNNING') ORDER BY updated_at LIMIT 5").bind(cutoff).all<{id:string}>()).results;
  for(const row of candidates)await hubWrite(env,'agent_conversations',[
    env.DB.prepare('DELETE FROM agent_messages WHERE conversation_id=?').bind(row.id),
    env.DB.prepare('DELETE FROM agent_model_requests WHERE conversation_id=?').bind(row.id),
    env.DB.prepare('DELETE FROM agent_discussion_evidence WHERE conversation_id=?').bind(row.id),
    env.DB.prepare('DELETE FROM agent_participants WHERE conversation_id=?').bind(row.id),
    env.DB.prepare('DELETE FROM agent_daily_reviews WHERE conversation_id=?').bind(row.id),
    env.DB.prepare('DELETE FROM agent_conversations WHERE id=?').bind(row.id),
  ]);
  await hubWrite(env,'agent_discussion_audit_logs',env.DB.prepare('DELETE FROM agent_discussion_audit_logs WHERE id IN (SELECT id FROM agent_discussion_audit_logs WHERE at<? ORDER BY id LIMIT 1000)').bind(new Date(Date.now()-30*86400000).toISOString()));
}
