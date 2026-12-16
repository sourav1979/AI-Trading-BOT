import type { Env } from '../env';
import { nowIso, write } from '../lib/db';
import { validReviewDate } from '../ai/roundtable';
import { collectHubEvidence } from './evidence';
import { AGENTS, CHANNELS, HubError, LIMITS, agentId, clean, mentions } from './policy';

export interface Conversation {
  id:string; topic_key:string; title:string; channel:string; trading_date:string; origin:'HUMAN'|'EVENT'|'EOD';
  status:'ACTIVE'|'PAUSED'|'COMPLETE'|'FAILED'; created_at:string; updated_at:string; next_agent:string;
  turns:number; requests:number; consent:number; failed_providers_json:string; requested_provider:string|null; notice:string|null;
}
export interface HubMessage { seq:number; id:string; sender:string; sender_type:string; at:string; content:string; recipients_json:string; evidence_json:string; provider:string|null; model:string|null; reply_to:string|null; status:string; data_at:string|null }
export const hubWrite = (env:Env, table:string, statements:D1PreparedStatement|D1PreparedStatement[]) => write(env,{table,op:'BATCH',source:'collaboration'},statements);
export function audit(env:Env,actor:string,action:string,id:string|null,detail:string) {
  return env.DB.prepare('INSERT INTO agent_discussion_audit_logs(at,actor,action,conversation_id,detail) VALUES(?,?,?,?,?)').bind(nowIso(),actor,action,id,clean(env,detail,500));
}
export async function notify(env:Env,id:string) { await env.HUB.get(env.HUB.idFromName('collaboration')).publish(id).catch(()=>{}); }
export async function rateLimit(env:Env,actor:string) {
  const results=await hubWrite(env,'agent_discussion_audit_logs',env.DB.prepare("INSERT INTO agent_discussion_audit_logs(at,actor,action,detail) SELECT ?,?,'REQUEST','Authenticated hub write' WHERE (SELECT COUNT(*) FROM agent_discussion_audit_logs WHERE actor=? AND action='REQUEST' AND at>?)<20")
    .bind(nowIso(),actor,actor,new Date(Date.now()-60000).toISOString()));
  if(!results[0].meta.changes)throw new HubError('Too many changes; wait one minute');
}
export async function getConversation(env:Env,id:string) {
  const row=await env.DB.prepare('SELECT * FROM agent_conversations WHERE id=?').bind(id).first<Conversation>();
  if(!row)throw new HubError('Discussion not found');return row;
}
export async function createConversation(env:Env,input:{title:string;channel:string;date:string;participants:string[];key?:string;origin?:'HUMAN'|'EVENT'|'EOD'},actor:string) {
  if(!validReviewDate(input.date)||!CHANNELS.includes(input.channel as typeof CHANNELS[number])||!input.title.trim()||input.title.length>180)throw new HubError('Choose a valid topic, channel and non-future date');
  if(!Array.isArray(input.participants)||input.participants.length>AGENTS.length||input.participants.some(id=>!agentId(id)))throw new HubError('Unknown agent participant');
  const participants=[...new Set(['coordination_manager',...input.participants])];
  const key=input.key ?? 'human:'+crypto.randomUUID();
  const existing=await env.DB.prepare('SELECT * FROM agent_conversations WHERE topic_key=?').bind(key).first<Conversation>();if(existing)return existing;
  const recent=await env.DB.prepare('SELECT * FROM agent_conversations WHERE channel=? AND title=? AND trading_date=? AND created_at>? LIMIT 1').bind(input.channel,clean(env,input.title,180),input.date,new Date(Date.now()-3600000).toISOString()).first<Conversation>();if(recent)return recent;
  const id=crypto.randomUUID(),now=nowIso();
  const evidence=await collectHubEvidence(env,input.date);
  const statements=[env.DB.prepare('INSERT OR IGNORE INTO agent_conversations(id,topic_key,title,channel,trading_date,origin,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)').bind(id,key,clean(env,input.title,180),input.channel,input.date,input.origin??'HUMAN',now,now)];
  for(const agent of participants)statements.push(env.DB.prepare('INSERT INTO agent_participants(conversation_id,agent) SELECT ?,? WHERE EXISTS(SELECT 1 FROM agent_conversations WHERE id=?)').bind(id,agent,id));
  for(const item of evidence)statements.push(env.DB.prepare('INSERT INTO agent_discussion_evidence(id,conversation_id,source,source_id,observed_at,title,detail_json) SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM agent_conversations WHERE id=?)').bind(crypto.randomUUID(),id,item.source,item.sourceId,item.at,item.title,JSON.stringify(item.detail),id));
  statements.push(audit(env,actor,'CREATE',id,'Created advisory thread; no model calls'));
  await hubWrite(env,'agent_conversations',statements);
  const row=await env.DB.prepare('SELECT * FROM agent_conversations WHERE topic_key=?').bind(key).first<Conversation>();if(!row)throw new HubError('Discussion changed; refresh');
  await notify(env,row.id);return row;
}
export async function addHumanMessage(env:Env,id:string,actor:string,input:{content:string;replyTo?:string;messageId:string}) {
  const row=await getConversation(env,id);
  if(!input.content.trim()||input.content.length>4000||!/^[-a-zA-Z0-9_]{8,80}$/.test(input.messageId))throw new HubError('Message must contain 1-4000 characters and a valid request ID');
  if(row.status==='COMPLETE')throw new HubError('This discussion is closed. Start a follow-up with new evidence');
  if(input.replyTo&&!await env.DB.prepare('SELECT 1 FROM agent_messages WHERE id=? AND conversation_id=?').bind(input.replyTo,id).first())throw new HubError('Reply target is not in this discussion');
  const selected=mentions(input.content);
  const results=await hubWrite(env,'agent_messages',[
    ...selected.map(agent=>env.DB.prepare('INSERT OR IGNORE INTO agent_participants(conversation_id,agent) VALUES(?,?)').bind(id,agent)),
    env.DB.prepare("INSERT OR IGNORE INTO agent_messages(id,conversation_id,thread_id,reply_to,sender,sender_type,recipients_json,at,content,status,trading_date,correlation_id) SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM agent_messages WHERE conversation_id=?)<200 AND EXISTS(SELECT 1 FROM agent_conversations WHERE id=? AND status!='COMPLETE')")
      .bind(input.messageId,id,id,input.replyTo??null,'human','human',JSON.stringify(selected),nowIso(),clean(env,input.content),'RECORDED',row.trading_date,input.messageId,id,id),
    env.DB.prepare("UPDATE agent_conversations SET updated_at=?,next_agent='coordination_manager' WHERE id=?").bind(nowIso(),id),
    audit(env,actor,'MESSAGE',id,'Human contribution; no execution authority'),
  ]);
  if(!results[selected.length].meta.changes&&!await env.DB.prepare('SELECT 1 FROM agent_messages WHERE id=? AND conversation_id=?').bind(input.messageId,id).first())throw new HubError('Message was not saved: the discussion closed, its 200-message limit was reached, or the request ID belongs to another thread');
  await notify(env,id);
}
export async function controlConversation(env:Env,id:string,actor:string,action:string,consent:boolean) {
  const row=await getConversation(env,id);
  if(!['start','pause','resume'].includes(action))throw new HubError('Unknown discussion control');
  if(action!=='pause'&&(!consent||row.turns>=LIMITS.turns||row.requests>=LIMITS.requests||row.status==='COMPLETE'))throw new HubError('Approve the request limit; completed or exhausted discussions cannot restart');
  const settings=await env.DB.prepare('SELECT enabled FROM agent_hub_settings WHERE id=1').first<{enabled:number}>();
  if(action!=='pause'&&!settings?.enabled)throw new HubError('The collaboration hub is disabled');
  const results=await hubWrite(env,'agent_conversations',[
    env.DB.prepare("UPDATE agent_conversations SET status=?,consent=?,notice=?,updated_at=? WHERE id=? AND (?='PAUSED' OR (turns<8 AND requests<12 AND status!='COMPLETE' AND (SELECT COUNT(*) FROM agent_conversations WHERE status='ACTIVE' AND id!=?)<3))")
      .bind(action==='pause'?'PAUSED':'ACTIVE',action==='pause'?row.consent:1,action==='pause'?'Paused by human. An already dispatched model request may still incur usage.':'Human approved up to 12 total model requests, including failures, and 8 discussion turns.',nowIso(),id,action==='pause'?'PAUSED':'ACTIVE',id),
    ...(action==='pause'?[env.DB.prepare("UPDATE agent_model_requests SET error='Cancelled by human during dispatch' WHERE conversation_id=? AND status='RUNNING'").bind(id)]:[]),
    audit(env,actor,action.toUpperCase(),id,'Advisory control; no trading settings changed'),
  ]);
  if(!results[0].meta.changes) throw await startFailure(env,id,row);
  await notify(env,id);
}

// Says which condition stopped a Start or Resume, instead of one generic message.
async function startFailure(env:Env,id:string,before:Conversation):Promise<HubError> {
  const now=await getConversation(env,id);
  if(now.status==='COMPLETE') return new HubError('This discussion is already complete and cannot restart. Start a new one.');
  if(now.turns>=LIMITS.turns||now.requests>=LIMITS.requests) return new HubError(`This discussion used its limit (${now.turns}/${LIMITS.turns} turns, ${now.requests}/${LIMITS.requests} model requests). Start a new one.`);
  const active=await env.DB.prepare("SELECT COUNT(*) AS n FROM agent_conversations WHERE status='ACTIVE' AND id!=?").bind(id).first<{n:number}>();
  if((active?.n??0)>=LIMITS.active) return new HubError(`${LIMITS.active} discussions are already active. Pause or finish one, then try again.`);
  if(now.status!==before.status) return new HubError(`The discussion changed while you were acting (now ${now.status}). Refresh and try again.`);
  return new HubError('The discussion could not be started. Refresh and try again.');
}
