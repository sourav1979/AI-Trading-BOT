import { Hono } from 'hono';
import type { AppContext } from '../env';
import { nowIso } from '../lib/db';
import { AGENTS, CHANNELS, HubError, LIMITS, clean } from '../collaboration/policy';
import { addHumanMessage, audit, controlConversation, createConversation, getConversation, hubWrite, notify, rateLimit } from '../collaboration/store';
import { decideProposal, recordTest } from '../collaboration/improvements';
import { isDecisionModel } from '../providers/ai';
import { reviewWindow } from '../ai/roundtable';

const hub=new Hono<AppContext>();
hub.onError((error,c)=>{if(error instanceof HubError)return c.json({error:error.message},409);if(error instanceof SyntaxError)return c.json({error:'Invalid JSON body'},400);throw error;});
hub.use('*',async(c,next)=>{
  try {
    if(c.req.method!=='GET') {
      if(Number(c.req.header('Content-Length')??0)>24000)return c.json({error:'Request body is too large'},413);
      await rateLimit(c.env,c.get('sessionId')??'admin');
      if((await c.req.text()).length>24000)return c.json({error:'Request body is too large'},413);
      const body=await c.req.json<unknown>();
      if(!body||typeof body!=='object'||Array.isArray(body))return c.json({error:'A JSON object is required'},400);
    }
    await next();
  }
  catch(error){if(error instanceof HubError)return c.json({error:error.message},409);throw error;}
});
hub.get('/events',async c=>{
  if(c.req.header('Origin')!==new URL(c.req.url).origin)return c.json({error:'Origin not allowed'},403);
  const headers=new Headers(c.req.raw.headers);headers.set('X-Hub-Session',c.get('sessionId')!);
  return c.env.HUB.get(c.env.HUB.idFromName('collaboration')).fetch(new Request(c.req.url,{headers}));
});
hub.get('/',async c=>{
  const channel=c.req.query('channel')??'',date=c.req.query('date')??'',search=(c.req.query('q')??'').slice(0,150);
  const before=c.req.query('before')??'9999';
  const beforeId=c.req.query('beforeId')??'~';
  const [threads,settings,heartbeats,proposals,budget,metrics,models,scorecards,critical]=await Promise.all([
    c.env.DB.prepare("SELECT * FROM agent_conversations WHERE (?='' OR channel=?) AND (?='' OR trading_date=?) AND (?='' OR instr(lower(title),lower(?))>0 OR EXISTS(SELECT 1 FROM agent_messages m WHERE m.conversation_id=agent_conversations.id AND instr(lower(m.content),lower(?))>0)) AND (created_at<? OR (created_at=? AND id<?)) ORDER BY CASE WHEN status='ACTIVE' THEN 0 ELSE 1 END,updated_at DESC,id DESC LIMIT 40").bind(channel,channel,date,date,search,search,search,before,before,beforeId).all<{id:string;created_at:string}>(),
    c.env.DB.prepare('SELECT * FROM agent_hub_settings WHERE id=1').first(),
    c.env.DB.prepare('SELECT agent,last_run_at,last_status FROM agent_heartbeats').all<{agent:string;last_run_at:string;last_status:string}>(),
    c.env.DB.prepare('SELECT * FROM agent_improvement_proposals ORDER BY updated_at DESC LIMIT 30').all(),
    c.env.DB.prepare('SELECT COUNT(*) AS used FROM agent_model_requests WHERE at>=?').bind(nowIso().slice(0,10)+'T00:00:00.000Z').first(),
    c.env.DB.prepare('SELECT model,model_version,horizon,period,n,accuracy,brier,beats_baseline,updated_at FROM model_metrics ORDER BY updated_at DESC LIMIT 16').all(),
    c.env.DB.prepare("SELECT id,name,model,last_test_status,enabled,use_chat FROM ai_providers ORDER BY priority,created_at LIMIT 30").all(),
    c.env.DB.prepare('SELECT agent,COUNT(*) AS recorded_runs,SUM(checks_performed) AS recorded_checks,SUM(rows_examined) AS rows_examined,MAX(run_at) AS latest_at FROM agent_evidence WHERE run_at>=? GROUP BY +agent').bind(nowIso().slice(0,10)+'T00:00:00Z').all(),
    c.env.DB.prepare("SELECT 1 FROM agent_findings WHERE resolved_at IS NULL AND is_canary=0 AND severity='CRITICAL' AND agent IN ('system_health','data_pipeline','execution_guardian','security') LIMIT 1").first(),
  ]);
  return c.json({dispatchNotice:!reviewWindow()?'Model discussions wait until before 09:00 or after 16:45 IST; trading jobs retain priority.':critical?'Model discussions are deferred while a critical health, data, execution or security finding is unresolved. Deterministic safety agents continue running.':null,threads:threads.results,nextThreadCursor:threads.results.length===40?{at:threads.results[39].created_at,id:threads.results[39].id}:null,settings,agents:AGENTS.map(agent=>{
    const heartbeat=heartbeats.results.find(item=>item.agent===agent.id);
    return {...agent,heartbeat,status:!heartbeat?'unavailable':heartbeat.last_status==='ERROR'?'failed':Date.now()-Date.parse(heartbeat.last_run_at)>3600000?'idle':'active'};
  }),channels:CHANNELS,proposals:proposals.results,budget,limits:LIMITS,metrics:metrics.results,models:models.results.map(item=>({...item,chatEligible:!!item.enabled&&item.last_test_status==='PASS'&&!!item.use_chat&&!isDecisionModel(String(item.model))})),scorecards:scorecards.results});
});
hub.get('/threads/:id',async c=>{
  const id=c.req.param('id');const thread=await getConversation(c.env,id);
  const search=(c.req.query('q')??'').slice(0,150),sender=(c.req.query('sender')??'').slice(0,80),model=(c.req.query('model')??'').slice(0,160);
  const before=Number(c.req.query('before')??Number.MAX_SAFE_INTEGER);if(!Number.isSafeInteger(before)||before<1)throw new HubError('Invalid page cursor');
  const [messages,evidence,participants,requests,tests,memory]=await Promise.all([
    c.env.DB.prepare("SELECT * FROM agent_messages WHERE conversation_id=? AND seq<? AND (?='' OR instr(lower(content),lower(?))>0) AND (?='' OR sender=?) AND (?='' OR model=?) ORDER BY seq DESC LIMIT 60").bind(id,before,search,search,sender,sender,model,model).all<{seq:number}>(),
    c.env.DB.prepare('SELECT * FROM agent_discussion_evidence WHERE conversation_id=? ORDER BY observed_at,id').bind(id).all(),
    c.env.DB.prepare('SELECT agent FROM agent_participants WHERE conversation_id=?').bind(id).all(),
    c.env.DB.prepare('SELECT * FROM agent_model_requests WHERE conversation_id=? ORDER BY at DESC LIMIT 12').bind(id).all(),
    c.env.DB.prepare('SELECT t.* FROM agent_improvement_tests t JOIN agent_improvement_proposals p ON p.id=t.proposal_id WHERE p.conversation_id=? ORDER BY t.at DESC LIMIT 30').bind(id).all(),
    c.env.DB.prepare("SELECT m.* FROM agent_learning_memory m JOIN agent_improvement_proposals p ON p.id=m.proposal_id WHERE (m.agent='shared' OR m.agent IN (SELECT agent FROM agent_participants WHERE conversation_id=?)) AND p.status IN ('APPROVED_FOR_IMPLEMENTATION','MONITORING') ORDER BY m.at DESC LIMIT 10").bind(id).all(),
  ]);
  return c.json({thread,messages:messages.results.reverse(),nextCursor:messages.results.length===60?messages.results[0].seq:null,evidence:evidence.results,participants:participants.results,requests:requests.results,tests:tests.results,memory:memory.results});
});
hub.post('/threads',async c=>{
  const body=await c.req.json<Record<string,unknown>>();
  if(typeof body.title!=='string'||typeof body.channel!=='string'||typeof body.date!=='string'||!Array.isArray(body.participants))throw new HubError('Topic, channel, date and participants are required');
  const thread=await createConversation(c.env,{title:body.title,channel:body.channel,date:body.date,participants:body.participants as string[]},c.get('sessionId')!);
  return c.json({thread},201);
});
hub.post('/threads/:id/messages',async c=>{
  const body=await c.req.json<Record<string,unknown>>();
  if(typeof body.content!=='string'||typeof body.messageId!=='string'||(body.replyTo!=null&&typeof body.replyTo!=='string'))throw new HubError('Invalid message');
  await addHumanMessage(c.env,c.req.param('id'),c.get('sessionId')!,{content:body.content,messageId:body.messageId,replyTo:body.replyTo as string|undefined});return c.json({ok:true});
});
hub.post('/threads/:id/control',async c=>{
  const body=await c.req.json<Record<string,unknown>>();
  await controlConversation(c.env,c.req.param('id'),c.get('sessionId')!,String(body.action),body.consent===true&&body.maxRequests===LIMITS.requests);return c.json({ok:true});
});
hub.post('/threads/:id/consult',async c=>{
  const body=await c.req.json<Record<string,unknown>>(),id=c.req.param('id');
  if(typeof body.providerId!=='string'||body.consent!==true||body.maxRequests!==LIMITS.requests)throw new HubError('Select a configured model and approve the bounded consultation');
  const provider=await c.env.DB.prepare('SELECT id FROM ai_providers WHERE id=?').bind(body.providerId).first();if(!provider)throw new HubError('Unknown configured model');
  const row=await getConversation(c.env,id);if(row.turns>=LIMITS.turns-1)throw new HubError('The last discussion turn is reserved for Coordination Manager');
  await controlConversation(c.env,id,c.get('sessionId')!,'resume',true);
  const results=await hubWrite(c.env,'agent_conversations',[
    c.env.DB.prepare("UPDATE agent_conversations SET requested_provider=?,next_agent='coordination_manager',updated_at=? WHERE id=? AND requested_provider IS NULL AND NOT EXISTS(SELECT 1 FROM agent_model_requests WHERE conversation_id=? AND status='RUNNING')").bind(body.providerId,nowIso(),id,id),
    audit(c.env,c.get('sessionId')!,'CONSULT_REQUEST',id,'Human requested a real independent model opinion; model eligibility still applies'),
  ]);if(!results[0].meta.changes)throw new HubError('A consultation is already pending or running');await notify(c.env,id);return c.json({ok:true});
});
hub.post('/settings',async c=>{
  const body=await c.req.json<Record<string,unknown>>();
  if(typeof body.enabled!=='boolean'||typeof body.autonomous!=='boolean'||!Number.isInteger(body.dailyRequests)||Number(body.dailyRequests)<1||Number(body.dailyRequests)>LIMITS.dailyRequests|| (body.autonomous===true&&body.consent!==true))throw new HubError('Explicit consent and a daily request cap (1-100) are required');
  await hubWrite(c.env,'agent_hub_settings',[
    c.env.DB.prepare('UPDATE agent_hub_settings SET enabled=?,autonomous=?,daily_requests=? WHERE id=1').bind(body.enabled?1:0,body.autonomous?1:0,body.dailyRequests),
    ...(body.enabled?[]:[c.env.DB.prepare("UPDATE agent_conversations SET status='PAUSED',notice='Hub disabled by human' WHERE status='ACTIVE'"),c.env.DB.prepare("UPDATE agent_model_requests SET error='Hub disabled during dispatch' WHERE status='RUNNING'")]),
    ...(body.autonomous?[]:[c.env.DB.prepare("UPDATE agent_model_requests SET error='Autonomous discussions disabled during dispatch' WHERE status='RUNNING' AND conversation_id IN (SELECT id FROM agent_conversations WHERE consent=0)")]),
    audit(c.env,c.get('sessionId')!,'SETTINGS',null,'Explicit hub settings change, independent of trading'),
  ]);await notify(c.env,'settings');return c.json({ok:true});
});
hub.post('/proposals/:id/test',async c=>{await recordTest(c.env,c.req.param('id'),c.get('sessionId')!,await c.req.json());return c.json({ok:true});});
hub.post('/proposals/:id/decision',async c=>{
  const body=await c.req.json<Record<string,unknown>>();
  if(typeof body.action!=='string'||typeof body.note!=='string')throw new HubError('Decision and reason required');
  await decideProposal(c.env,c.req.param('id'),c.get('sessionId')!,body.action,clean(c.env,body.note,1500));return c.json({ok:true});
});
export default hub;
