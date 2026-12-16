import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { AppContext, Env } from '../src/env';
import { candidates, route, withinBudget } from '../src/ai/router';
import { AGENTS, clean, mentions, parseReply } from '../src/collaboration/policy';
import { addHumanMessage, controlConversation, createConversation, getConversation } from '../src/collaboration/store';
import { advanceHub, discoverDiscussions, queueDailyDiscussion, queueActivityDiscussion } from '../src/collaboration/engine';
import { decideProposal, recordTest } from '../src/collaboration/improvements';
import hub from '../src/routes/collaboration';
import { requireSession } from '../src/lib/session';
import { sha256Hex } from '../src/lib/crypto';
import { retainHubHistory } from '../src/collaboration/retention';

vi.mock('../src/ai/router',()=>({candidates:vi.fn(),route:vi.fn(),withinBudget:vi.fn(),extractJson:(raw:string)=>JSON.parse(raw)}));
const NOW='2026-10-27T12:00:00.000Z';
const DATE='2026-10-27';
interface TestDatabase {exec(sql:string):void;close():void;prepare(sql:string):{get(...args:unknown[]):Record<string,unknown>|undefined;all(...args:unknown[]):Record<string,unknown>[];run(...args:unknown[]):{changes:number|bigint}}}
const runtime=(globalThis as unknown as {process:{getBuiltinModule(name:string):unknown}}).process;
const {DatabaseSync}=runtime.getBuiltinModule('node:sqlite') as {DatabaseSync:new(path:string)=>TestDatabase};
const {readFileSync,readdirSync}=runtime.getBuiltinModule('node:fs') as {readFileSync(path:string,encoding:string):string;readdirSync(path:string):string[]};
const {resolve}=runtime.getBuiltinModule('node:path') as {resolve(...paths:string[]):string};
let sqlite:TestDatabase,env:Env;
function statement(sql:string,args:unknown[]=[]):D1PreparedStatement {
  const execute=()=>{
    const prepared=sqlite.prepare(sql);return prepared;
  };
  return {bind:(...values:unknown[])=>statement(sql,values),first:async()=>execute().get(...args as never[])??null,
    all:async()=>({results:execute().all(...args as never[]),success:true,meta:{changes:0}}),
    run:async()=>({results:[],success:true,meta:{changes:Number(execute().run(...args as never[]).changes)}}),
    raw:async()=>[] } as unknown as D1PreparedStatement;
}
beforeEach(()=>{
  vi.useFakeTimers();vi.setSystemTime(new Date(NOW));vi.clearAllMocks();
  sqlite=new DatabaseSync(':memory:');
  const folder=resolve('../migrations');for(const file of readdirSync(folder).filter(file=>file.endsWith('.sql')).sort())sqlite.exec(readFileSync(resolve(folder,file),'utf8'));
  env={DB:{prepare:statement,batch:async(statements:D1PreparedStatement[])=>{
    sqlite.exec('BEGIN');try{const results=[];for(const item of statements)results.push(await item.run());sqlite.exec('COMMIT');return results;}catch(error){sqlite.exec('ROLLBACK');throw error;}
  }},HUB:{idFromName:()=> 'events',get:()=>({publish:vi.fn().mockResolvedValue(undefined)})},MASTER_ENC_KEY:'secret-master-value'} as unknown as Env;
  vi.mocked(candidates).mockResolvedValue([{id:'p1',name:'Primary',model:'text-v1'},{id:'p2',name:'Backup',model:'text-v2'}] as never);
  vi.mocked(withinBudget).mockResolvedValue(true);
  vi.mocked(route).mockImplementation(async(_env,_use,_purpose,request,options)=>{
    const payload=JSON.parse(String(request.messages[0].content));
    return {text:JSON.stringify({message:'Recorded data are insufficient to confirm causation. Please compare the timestamped evidence.',evidenceIds:[payload.evidence[0].id],recipients:payload.participants.includes('data_pipeline')?['data_pipeline']:[],conclusion:'CONTINUE'}),providerId:options?.only??'p1',providerName:'Test provider',model:'text-v1',inputTokens:120,outputTokens:80,latencyMs:1};
  });
});
afterEach(()=>{sqlite.close();vi.useRealTimers();});
async function thread(){return createConversation(env,{title:'Investigate stale quote rejection',channel:'Trade Execution',date:DATE,participants:['data_pipeline','execution_guardian']},'human');}
// Normal threads run model-free turns. Model-consult threads (requested provider) make a real model call per turn.
async function startRecorded(id:string){await controlConversation(env,id,'human','start',true);}
async function start(id:string){await startRecorded(id);sqlite.prepare("UPDATE agent_conversations SET requested_provider='p1' WHERE id=?").run(id);}
function rows(sql:string){return sqlite.prepare(sql).all();}
function validReply(){return {message:'Missing latency measurements leave this unresolved.',evidenceIds:['E1'],recipients:['data_pipeline'],conclusion:'CONTINUE'};}

describe('collaboration policy',()=>{
  it('reuses all registered agents and resolves handles without inventing agents',()=>{expect(AGENTS).toHaveLength(14);expect(mentions('@CoordinationManager @DataPipeline @fake')).toEqual(['data_pipeline','coordination_manager']);});
  it('redacts secrets before persistence or model context',()=>{const result=clean(env,'password=private API_KEY=private sk-exampletoken123 Bearer privatebearertoken secret-master-value');expect(result).not.toContain('private');expect(result).not.toContain('secret-master-value');expect(result).not.toContain('sk-example');});
  it('rejects tool instructions and unknown evidence/recipients',()=>{
    const reply=validReply();for(const data of [{...reply,tool:'place_order'},{...reply,evidenceIds:['invented']},{...reply,recipients:['outsider']},{...reply,evidenceIds:[]}])expect(()=>parseReply(JSON.stringify(data),['E1'],['data_pipeline'],true)).toThrow();
  });
  it('only the moderator can close or propose changes',()=>{expect(()=>parseReply(JSON.stringify({...validReply(),conclusion:'RESOLVED'}),['E1'],['data_pipeline'],false)).toThrow();});
});
describe('persistent collaboration and real provider requests',()=>{
  it('creates a paused evidence-backed thread without model calls or fabricated chat',async()=>{const row=await thread();expect(row.status).toBe('PAUSED');expect(rows('SELECT * FROM agent_discussion_evidence')).toHaveLength(10);expect(rows('SELECT * FROM agent_messages')).toHaveLength(0);expect(route).not.toHaveBeenCalled();});
  it('supports human replies, mentions and idempotent persistence across reads',async()=>{
    const row=await thread();await addHumanMessage(env,row.id,'human',{messageId:'human-msg-0001',content:'@FundsMargin Can we investigate this without weakening limits?'});
    await addHumanMessage(env,row.id,'human',{messageId:'human-msg-0001',content:'Duplicate send'});
    await addHumanMessage(env,row.id,'human',{messageId:'human-msg-0002',content:'Please cite timestamps.',replyTo:'human-msg-0001'});
    expect(rows('SELECT * FROM agent_messages')).toHaveLength(2);expect(rows("SELECT * FROM agent_participants WHERE agent='funds_margin'")).toHaveLength(1);expect((await getConversation(env,row.id)).id).toBe(row.id);
  });
  it('rejects cross-thread replies and unknown agents',async()=>{const row=await thread();await expect(addHumanMessage(env,row.id,'human',{messageId:'human-msg-0003',content:'Question',replyTo:'not-here'})).rejects.toThrow();await expect(createConversation(env,{title:'Invalid',channel:'Trade Execution',date:DATE,participants:['fake']},'human')).rejects.toThrow();});
  it('deduplicates the same topic and date within its cooldown',async()=>{expect((await thread()).id).toBe((await thread()).id);});
  it('requires explicit consent before starting',async()=>{const row=await thread();await expect(controlConversation(env,row.id,'human','start',false)).rejects.toThrow();await advanceHub(env);expect(route).not.toHaveBeenCalled();});
  it('moderates a recorded debate with no model call: the moderator opens, then agents speak in rotation',async()=>{
    const row=await thread();await startRecorded(row.id);await advanceHub(env);await advanceHub(env);await advanceHub(env);
    const messages=rows('SELECT * FROM agent_messages ORDER BY seq');expect(messages.map(item=>item.sender)).toEqual(['coordination_manager','data_pipeline','execution_guardian']);expect(messages.every(item=>item.status==='RECORDED'&&item.sender_type==='agent')).toBe(true);
    expect(route).not.toHaveBeenCalled();expect(rows("SELECT * FROM agent_model_requests")).toHaveLength(0);
  });
  it('allows human participation while an investigation is active',async()=>{const row=await thread();await start(row.id);await advanceHub(env);await addHumanMessage(env,row.id,'human',{messageId:'human-msg-0004',content:'@ExecutionGuardian Challenge this assumption.'});await advanceHub(env);expect(rows("SELECT * FROM agent_messages WHERE sender_type='human'")).toHaveLength(1);expect(route).toHaveBeenCalledTimes(1);expect(rows("SELECT * FROM agent_messages WHERE status='RECORDED' AND sender_type='agent'")).toHaveLength(1);});
  it('uses a different configured provider after a temporary failure, without replaying it',async()=>{
    const row=await thread();await start(row.id);vi.mocked(route).mockRejectedValueOnce(new Error('HTTP 503 high demand'));await advanceHub(env);
    // A failed consult clears the request; the user asks the backup model explicitly, and the failed one is not replayed.
    sqlite.prepare("UPDATE agent_conversations SET requested_provider='p2' WHERE id=?").run(row.id);await advanceHub(env);
    expect(vi.mocked(route).mock.calls.map(call=>call[4]?.only)).toEqual(['p1','p2']);expect((await getConversation(env,row.id)).requests).toBe(2);expect(rows("SELECT * FROM agent_messages WHERE status='MODEL_UNAVAILABLE'")).toHaveLength(1);
  });
  it('reports unavailable models without inventing a consultation',async()=>{const row=await thread();await start(row.id);vi.mocked(candidates).mockResolvedValue([]);await advanceHub(env);expect((await getConversation(env,row.id)).notice).toContain('could not be consulted');expect(route).not.toHaveBeenCalled();expect(rows('SELECT * FROM agent_model_requests')).toHaveLength(0);});
  it('rejects unsafe response shapes without inserting an agent contribution',async()=>{const row=await thread();await start(row.id);vi.mocked(route).mockResolvedValueOnce({text:JSON.stringify({...validReply(),tool:'disable_risk_checks'})} as never);await advanceHub(env);expect(rows("SELECT * FROM agent_messages WHERE status='MODEL_ASSISTED'")).toHaveLength(0);});
  it('defers all requests during trading hours and critical incidents',async()=>{
    const row=await thread();await start(row.id);vi.setSystemTime(new Date(DATE+'T05:00:00Z'));await advanceHub(env);expect(route).toHaveBeenCalledTimes(1);vi.mocked(route).mockClear();vi.setSystemTime(new Date(NOW));sqlite.exec("INSERT INTO agent_findings(agent,severity,title) VALUES('execution_guardian','CRITICAL','Unresolved live entry')");await advanceHub(env);expect(route).not.toHaveBeenCalled();
  });
  it('manual consent works with stopped engine but never changes its settings',async()=>{const row=await thread();await start(row.id);await advanceHub(env);expect(route).toHaveBeenCalledTimes(1);expect(sqlite.prepare('SELECT engine_running FROM ai_system_settings').get()?.engine_running).toBe(0);});
  it('honors the global daily cap and individual model budgets',async()=>{const row=await thread();await start(row.id);sqlite.exec('UPDATE agent_hub_settings SET daily_requests=1');await advanceHub(env);await advanceHub(env);expect(route).toHaveBeenCalledTimes(1);});
  it('makes no consult when the requested model is out of budget',async()=>{const row=await thread();await start(row.id);vi.mocked(withinBudget).mockResolvedValue(false);await advanceHub(env);expect(route).not.toHaveBeenCalled();expect((await getConversation(env,row.id)).notice).toContain('could not be consulted');});
  it('continues a finished discussion as an active follow-up without a new consent',async()=>{sqlite.exec('UPDATE ai_system_settings SET ai_active=1 WHERE id=1');const row=await thread();await start(row.id);sqlite.prepare('UPDATE agent_conversations SET turns=8 WHERE id=?').run(row.id);await advanceHub(env);expect(rows(`SELECT * FROM agent_conversations WHERE id='${row.id}' AND status='COMPLETE'`)).toHaveLength(1);expect(rows("SELECT * FROM agent_conversations WHERE title LIKE 'Follow-up 1:%' AND status='ACTIVE'")).toHaveLength(1);});
  it('enforces turn/request limits without more API calls',async()=>{const row=await thread();await start(row.id);sqlite.prepare('UPDATE agent_conversations SET turns=8 WHERE id=?').run(row.id);await advanceHub(env);expect((await getConversation(env,row.id)).status).toBe('COMPLETE');expect(route).not.toHaveBeenCalled();});
  it('does not accept a response after pause even if resumed before dispatch completes',async()=>{
    const row=await thread();await start(row.id);const implementation=vi.mocked(route).getMockImplementation()!;vi.mocked(route).mockImplementationOnce(async(...args)=>{await controlConversation(env,row.id,'human','pause',false);await controlConversation(env,row.id,'human','resume',true);return implementation(...args);});await advanceHub(env);expect(rows("SELECT * FROM agent_messages WHERE status='MODEL_ASSISTED'")).toHaveLength(0);expect(rows("SELECT * FROM agent_model_requests WHERE status='DISCARDED'")).toHaveLength(1);
  });
  it('fails closed on an expired model lease rather than silently billing again',async()=>{const row=await thread();await start(row.id);sqlite.prepare("INSERT INTO agent_model_requests(id,conversation_id,agent,provider_id,provider,model,at,lease_until,status) VALUES('expired',?,'coordination_manager','p1','Primary','text-v1',?,?,'RUNNING')").run(row.id,NOW,'2026-10-27T11:00:00Z');await advanceHub(env);expect((await getConversation(env,row.id)).status).toBe('FAILED');expect(route).not.toHaveBeenCalled();});
});
describe('daily review, agent events, APIs and approval gates',()=>{
  it('detects the original production schema before spending and upgrades without losing history',async()=>{
    const row=await thread();await addHumanMessage(env,row.id,'human',{messageId:'schema-history-1',content:'Preserve this question.'});await start(row.id);
    sqlite.exec('ALTER TABLE agent_conversations DROP COLUMN requested_provider');await advanceHub(env);
    expect(route).not.toHaveBeenCalled();expect((await getConversation(env,row.id)).notice).toContain('migration 0041');
    sqlite.exec(readFileSync(resolve('../migrations/0041_collaboration_requested_provider.sql'),'utf8'));
    await controlConversation(env,row.id,'human','resume',true);sqlite.prepare("UPDATE agent_conversations SET requested_provider='p1' WHERE id=?").run(row.id);await advanceHub(env);expect(route).toHaveBeenCalledTimes(1);expect(rows("SELECT * FROM agent_messages WHERE sender_type='human'")).toHaveLength(1);
  });
  it('starts a bounded discussion despite oversized stored evidence',async()=>{
    const row=await thread();const evidence=rows('SELECT id FROM agent_discussion_evidence')[0];
    sqlite.prepare('UPDATE agent_discussion_evidence SET detail_json=? WHERE id=?').run(JSON.stringify({records:Array.from({length:70},()=>({check:'freshness',detail:'evidence '.repeat(1000)}))}),evidence.id);
    await start(row.id);await advanceHub(env);expect(route).toHaveBeenCalledTimes(1);expect((await getConversation(env,row.id)).turns).toBe(1);
    const context=String(vi.mocked(route).mock.calls[0][3].messages[0].content);expect(context.length).toBeLessThanOrEqual(28000);expect(JSON.parse(context).evidenceCatalogue.length).toBeGreaterThan(0);
  });
  it('delivers requested stored evidence on the next real model turn',async()=>{
    const row=await thread();await start(row.id);const original=vi.mocked(route).getMockImplementation()!;
    vi.mocked(route).mockImplementationOnce(async(...args)=>{const result=await original(...args),reply=JSON.parse(result.text);return {...result,text:JSON.stringify({...reply,requestEvidenceIds:reply.evidenceIds})};});
    await advanceHub(env);sqlite.prepare("UPDATE agent_conversations SET requested_provider='p1' WHERE id=?").run(row.id);await advanceHub(env);expect(rows("SELECT * FROM agent_messages WHERE status='EVIDENCE_REQUEST'")).toHaveLength(1);
    const payload=JSON.parse(String(vi.mocked(route).mock.calls[1][3].messages[0].content));expect(payload.evidence[0].requestedPage.page).toBe(1);
  });
  it('creates one explicitly incomplete activity investigation and preserves a human pause',async()=>{
    sqlite.exec('UPDATE agent_hub_settings SET autonomous=1; UPDATE ai_system_settings SET ai_active=1');
    const row=await queueActivityDiscussion(env,DATE);expect(row).toBeDefined();expect((await getConversation(env,row!.id)).status).toBe('ACTIVE');
    expect(rows("SELECT content FROM agent_messages WHERE status='REVIEW_SCOPE'")[0].content).toContain('reconciled EOD report is missing');
    await controlConversation(env,row!.id,'human','pause',false);await queueActivityDiscussion(env,DATE);expect(rows('SELECT * FROM agent_conversations')).toHaveLength(1);expect((await getConversation(env,row!.id)).status).toBe('PAUSED');expect(route).not.toHaveBeenCalled();
  });
  it('does not start unconsented activity discussions or start the trading engine',async()=>{
    expect(await queueActivityDiscussion(env,DATE)).toBeUndefined();expect(rows('SELECT * FROM agent_conversations')).toHaveLength(0);
    const row=await thread();sqlite.prepare("UPDATE agent_conversations SET status='ACTIVE',consent=0 WHERE id=?").run(row.id);await advanceHub(env);expect(route).not.toHaveBeenCalled();expect(sqlite.prepare('SELECT engine_running FROM ai_system_settings').get()?.engine_running).toBe(0);
  });
  it('does not let an old model response close a newly updated human conversation',async()=>{
    const row=await thread();await start(row.id);const implementation=vi.mocked(route).getMockImplementation()!;
    vi.mocked(route).mockImplementationOnce(async(...args)=>{await addHumanMessage(env,row.id,'human',{messageId:'midflight-human-1',content:'Please challenge that conclusion using newer evidence.'});const result=await implementation(...args);const parsed=JSON.parse(result.text);result.text=JSON.stringify({...parsed,conclusion:'CONTINUE'});return result;});
    await advanceHub(env);expect((await getConversation(env,row.id)).status).toBe('ACTIVE');expect(rows("SELECT * FROM agent_model_requests WHERE status='DISCARDED'")).toHaveLength(1);expect(rows("SELECT * FROM agent_messages WHERE status='MODEL_ASSISTED'")).toHaveLength(0);
  });
  it('paginates same-timestamp threads without losing history and searches their messages',async()=>{
    for(let index=0;index<41;index++)await createConversation(env,{title:'History investigation '+index,channel:'Human Discussion',date:DATE,participants:[]},'human');
    const app=new Hono<AppContext>();app.route('/',hub);
    const first=await (await app.request('/',{},env)).json() as {threads:{id:string}[];nextThreadCursor:{at:string;id:string}};
    const second=await (await app.request('/?'+new URLSearchParams({before:first.nextThreadCursor.at,beforeId:first.nextThreadCursor.id}),{},env)).json() as {threads:{id:string}[]};
    expect(first.threads).toHaveLength(40);expect(second.threads).toHaveLength(1);expect(new Set([...first.threads,...second.threads].map(item=>item.id)).size).toBe(41);
    await addHumanMessage(env,second.threads[0].id,'human',{messageId:'history-message-1',content:'unique evidence marker'});
    const search=await (await app.request('/?q=unique%20evidence%20marker',{},env)).json() as {threads:unknown[]};expect(search.threads).toHaveLength(1);
  });
  it('requires an authenticated session and CSRF header for hub changes',async()=>{
    const app=new Hono<AppContext>();app.use('*',requireSession);app.route('/',hub);
    expect((await app.request('/',{},env)).status).toBe(401);
    sqlite.prepare('INSERT INTO sessions(id_hash,expires_at) VALUES(?,?)').run(await sha256Hex('test-session'),'2026-10-28T12:00:00Z');
    const cookie='atb_session=test-session';
    expect((await app.request('/settings',{method:'POST',headers:{Cookie:cookie,'Content-Type':'application/json'},body:'{}'},env)).status).toBe(403);
    expect((await app.request('/settings',{method:'POST',headers:{Cookie:cookie,'Content-Type':'application/json','X-ATB-Request':'1'},body:JSON.stringify({enabled:true,autonomous:true,dailyRequests:24})},env)).status).toBe(409);
    expect((await app.request('/events',{headers:{Cookie:cookie,Origin:'https://untrusted.example'}},env)).status).toBe(403);
  });
  it('recorded turns reply to the previous speaker, not only alternating reports',async()=>{
    const row=await thread();await startRecorded(row.id);
    await advanceHub(env);await advanceHub(env);await advanceHub(env);
    expect(rows('SELECT sender FROM agent_messages ORDER BY seq').map(item=>item.sender)).toEqual(['coordination_manager','data_pipeline','execution_guardian']);
    const replies=rows("SELECT content FROM agent_messages WHERE sender_type='agent' ORDER BY seq").map(item=>String(item.content));
    expect(replies[2]).toContain('Replying to');expect(route).not.toHaveBeenCalled();
  });
  it('records a genuine independent-model consultation distinctly from an agent delegate',async()=>{
    const row=await thread();await start(row.id);sqlite.prepare('UPDATE agent_conversations SET requested_provider=? WHERE id=?').run('p2',row.id);await advanceHub(env);
    expect(vi.mocked(route).mock.calls[0][4]?.only).toBe('p2');expect(rows('SELECT sender_type FROM agent_messages')[0].sender_type).toBe('model');
  });
  it('clears an unavailable requested model so a different model can resume',async()=>{
    const row=await thread();await start(row.id);sqlite.prepare('UPDATE agent_conversations SET requested_provider=? WHERE id=?').run('missing-provider',row.id);await advanceHub(env);
    expect((await getConversation(env,row.id)).requested_provider).toBeNull();expect((await getConversation(env,row.id)).notice).toContain('requested model could not be consulted');await controlConversation(env,row.id,'human','resume',true);sqlite.prepare("UPDATE agent_conversations SET requested_provider='p1' WHERE id=?").run(row.id);await advanceHub(env);expect(route).toHaveBeenCalledTimes(1);
  });
  it('runs opted-in learning chat independently of the stopped trading analysis engine',async()=>{
    const row=await thread();sqlite.prepare("UPDATE agent_conversations SET status='ACTIVE',origin='EVENT',consent=0,requested_provider='p1' WHERE id=?").run(row.id);sqlite.exec('UPDATE agent_hub_settings SET autonomous=1; UPDATE ai_system_settings SET ai_active=1');await advanceHub(env);expect(route).toHaveBeenCalledTimes(1);expect(sqlite.prepare('SELECT engine_running FROM ai_system_settings').get()?.engine_running).toBe(0);
  });
  it('repeated incident discovery cannot override a human pause',async()=>{
    sqlite.exec("UPDATE agent_hub_settings SET autonomous=1; UPDATE ai_system_settings SET engine_running=1,ai_active=1; INSERT INTO agent_findings(agent,at,severity,title) VALUES('data_pipeline','2026-10-27T11:00:00Z','WARN','Quote coverage incomplete')");await discoverDiscussions(env,DATE);const row=rows('SELECT * FROM agent_conversations')[0];await controlConversation(env,String(row.id),'human','pause',false);await discoverDiscussions(env,DATE);expect((await getConversation(env,String(row.id))).status).toBe('PAUSED');
  });
  it('serializes model dispatch across competing cron invocations',async()=>{
    const row=await thread();await start(row.id);const implementation=vi.mocked(route).getMockImplementation()!;let release!:()=>void,entered!:()=>void;
    const started=new Promise<void>(resolve=>{entered=resolve;});const pending=new Promise<void>(resolve=>{release=resolve;});
    vi.mocked(route).mockImplementationOnce(async(...args)=>{entered();await pending;return implementation(...args);});
    const first=advanceHub(env);await started;await advanceHub(env);expect(route).toHaveBeenCalledTimes(1);release();await first;expect(rows('SELECT * FROM agent_model_requests')).toHaveLength(1);
  });
  it('blocks invalid measured tests and preserves original trading settings',async()=>{
    const row=await thread();sqlite.prepare("INSERT INTO agent_improvement_proposals(id,conversation_id,proposing_agent,participants_json,problem,evidence_json,root_cause_confidence,solution,expected_benefit,risk,test_method,owner,created_at,updated_at) VALUES('invalid-test',?,'coordination_manager','[]','Problem','[]','unknown','Hypothesis','Unknown','Unknown','Holdout','data_pipeline',?,?)").run(row.id,NOW,NOW);
    await expect(recordTest(env,'invalid-test','human',{baseline:NaN,result:1,sampleSize:0})).rejects.toThrow();expect(rows('SELECT * FROM agent_improvement_tests')).toHaveLength(0);expect(rows('SELECT trading_mode FROM ai_system_settings')[0].trading_mode).toBe('PAPER');
  });
  it('retains proposal-free history for 180 days, then removes only completed threads',async()=>{
    const row=await thread();sqlite.prepare("UPDATE agent_conversations SET status='COMPLETE',updated_at='2025-01-01T00:00:00Z' WHERE id=?").run(row.id);await retainHubHistory(env);expect(rows('SELECT * FROM agent_conversations')).toHaveLength(0);expect(rows('SELECT * FROM agent_discussion_evidence')).toHaveLength(0);
  });
  it('creates a real daily discussion without inventing missing events or reconciliation',async()=>{const row=await queueDailyDiscussion(env,DATE);expect(row.origin).toBe('EOD');expect((await getConversation(env,row.id)).status).toBe('PAUSED');expect(rows('SELECT * FROM agent_daily_reviews')[0].readiness).toContain('missing');expect(route).not.toHaveBeenCalled();});
  it('automatically queues a reconciled day only with explicit autonomous opt-in',async()=>{sqlite.exec("INSERT INTO eod_reflections(date,at,summary,stats_json) VALUES('2026-10-27','2026-10-27T11:15:00Z','No recorded trades','{}'); UPDATE agent_hub_settings SET autonomous=1; UPDATE ai_system_settings SET engine_running=1,ai_active=1");const row=await queueDailyDiscussion(env,DATE);expect((await getConversation(env,row.id)).status).toBe('ACTIVE');expect((await queueDailyDiscussion(env,DATE)).id).toBe(row.id);});
  it('routes actual agent findings to the coordinator without calling an LLM monitor',async()=>{sqlite.exec("UPDATE agent_hub_settings SET autonomous=1; INSERT INTO agent_findings(agent,at,severity,title) VALUES('data_pipeline','2026-10-27T11:00:00Z','WARN','Option quote coverage incomplete')");await discoverDiscussions(env,DATE);await discoverDiscussions(env,DATE);expect(rows("SELECT * FROM agent_conversations WHERE channel='Incident Analysis'")).toHaveLength(1);expect(rows("SELECT * FROM agent_messages WHERE status='RECORDED_AGENT_EVENT'")).toHaveLength(1);expect(route).not.toHaveBeenCalled();});
  it('provides searchable server-side messages after reload',async()=>{const row=await thread();await addHumanMessage(env,row.id,'human',{messageId:'human-msg-0005',content:'@DataPipeline investigate quote timestamps'});const app=new Hono<AppContext>();app.route('/',hub);const response=await app.request('/threads/'+row.id+'?q=timestamps',{},env);expect(response.status).toBe(200);expect((await response.json() as {messages:unknown[]}).messages).toHaveLength(1);});
  it('never allows proposal approval without a measured holdout test',async()=>{const row=await thread();sqlite.prepare("INSERT INTO agent_improvement_proposals(id,conversation_id,proposing_agent,participants_json,problem,evidence_json,root_cause_confidence,solution,expected_benefit,risk,test_method,owner,created_at,updated_at) VALUES('proposal',?,'coordination_manager','[]','Stale quotes','[]','unresolved','Measure latency','Fewer avoidable rejects','No relaxed gates','Paper replay','execution_guardian',?,?)").run(row.id,NOW,NOW);await expect(decideProposal(env,'proposal','human','approve','I agree')).rejects.toThrow();
    await recordTest(env,'proposal','human',{metric:'reject rate',methodology:'Unseen chronological paper replay',artifact:'paper-run-42',riskResult:'Safety gates unchanged',baseline:0.3,result:0.2,sampleSize:100,direction:'LOWER',holdoutStart:'2026-10-01',holdoutEnd:'2026-10-20',riskPassed:true,noLeakage:true,costsIncluded:true});await decideProposal(env,'proposal','human','approve','Reviewed paper-run-42');expect(rows('SELECT * FROM agent_improvement_proposals')[0].status).toBe('APPROVED_FOR_IMPLEMENTATION');expect(rows('SELECT * FROM agent_learning_memory')).toHaveLength(2);expect(rows('SELECT * FROM paper_trades')).toHaveLength(0);expect(rows('SELECT * FROM gateway_jobs')).toHaveLength(0);
  });
});
