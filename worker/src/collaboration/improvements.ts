import type { Env } from '../env';
import { nowIso } from '../lib/db';
import { HubError, clean } from './policy';
import { audit, hubWrite, notify } from './store';

interface Proposal {id:string;conversation_id:string;status:string;problem:string;solution:string;proposing_agent:string;evidence_json:string}
export async function recordTest(env:Env,id:string,actor:string,input:Record<string,unknown>) {
  const proposal=await env.DB.prepare('SELECT * FROM agent_improvement_proposals WHERE id=?').bind(id).first<Proposal>();
  if(!proposal||!['PROPOSED','TESTING','VALIDATED','MONITORING'].includes(proposal.status))throw new HubError('Proposal is not open for testing');
  for(const key of ['metric','methodology','artifact','riskResult','holdoutStart','holdoutEnd'])if(typeof input[key]!=='string'||!(input[key] as string).trim()||(input[key] as string).length>1500)throw new HubError('Record a metric, method, artifact, risk review, and holdout period');
  if(![input.baseline,input.result,input.sampleSize].every(value=>typeof value==='number'&&Number.isFinite(value))||!Number.isInteger(input.sampleSize)||Number(input.sampleSize)<1||!['LOWER','HIGHER'].includes(String(input.direction)))throw new HubError('Finite measured baseline/result and positive sample size required');
  const start=Date.parse(String(input.holdoutStart)),end=Date.parse(String(input.holdoutEnd));
  if(!Number.isFinite(start)||!Number.isFinite(end)||end<start||end>Date.now())throw new HubError('Invalid or future holdout period');
  const improved=input.direction==='LOWER'?Number(input.result)<Number(input.baseline):Number(input.result)>Number(input.baseline);
  const passed=improved&&input.riskPassed===true&&input.noLeakage===true&&input.costsIncluded===true;
  await hubWrite(env,'agent_improvement_tests',[
    env.DB.prepare('INSERT INTO agent_improvement_tests(id,proposal_id,at,recorded_by,methodology,baseline,result,sample_size,metric,direction,holdout_start,holdout_end,artifact,risk_result,passed) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(crypto.randomUUID(),id,nowIso(),actor,clean(env,String(input.methodology),1500),input.baseline,input.result,input.sampleSize,clean(env,String(input.metric),200),input.direction,new Date(start).toISOString(),new Date(end).toISOString(),clean(env,String(input.artifact),1500),clean(env,String(input.riskResult),1500),passed?1:0),
    env.DB.prepare('UPDATE agent_improvement_proposals SET status=?,updated_at=?,post_results=? WHERE id=?').bind(proposal.status==='MONITORING'?'MONITORING':passed?'VALIDATED':'TESTING',nowIso(),proposal.status==='MONITORING'?(passed?'Recorded monitoring test improved the baseline; human-attested.':'Monitoring did not pass. Investigate deterioration and consider human-controlled rollback.') : null,id),
    env.DB.prepare('INSERT INTO agent_performance_scores(id,agent,at,source,metrics_json) VALUES(?,?,?,?,?)')
      .bind(crypto.randomUUID(),proposal.proposing_agent,nowIso(),'proposal_test:'+id+':'+crypto.randomUUID(),JSON.stringify({metric:input.metric,baseline:input.baseline,result:input.result,sampleSize:input.sampleSize,passed,provenance:'human-attested test, not independently run by chat'})),
    audit(env,actor,'TEST_RECORDED',proposal.conversation_id,'Human-attested result, not independently executed by the Hub'),
  ]);await notify(env,proposal.conversation_id);
}
export async function decideProposal(env:Env,id:string,actor:string,action:string,note:string) {
  const proposal=await env.DB.prepare('SELECT * FROM agent_improvement_proposals WHERE id=?').bind(id).first<Proposal>();
  if(!proposal)throw new HubError('Proposal not found');
  if(!note.trim()||note.length>1500)throw new HubError('A reason and evidence reference are required');
  const allowed:Record<string,string[]>={test:['PROPOSED','TESTING'],approve:['VALIDATED'],reject:['PROPOSED','TESTING','VALIDATED','APPROVED_FOR_IMPLEMENTATION'],monitor:['APPROVED_FOR_IMPLEMENTATION'],rollback:['MONITORING']};
  if(!allowed[action]?.includes(proposal.status))throw new HubError('Invalid proposal transition');
  if(action==='approve') {
    const test=await env.DB.prepare('SELECT passed FROM agent_improvement_tests WHERE proposal_id=? ORDER BY at DESC,id DESC LIMIT 1').bind(id).first<{passed:number}>();
    if(!test?.passed)throw new HubError('The latest recorded holdout test must pass before approval');
  }
  const status:Record<string,string>={test:'TESTING',approve:'APPROVED_FOR_IMPLEMENTATION',reject:'REJECTED',monitor:'MONITORING',rollback:'ROLLED_BACK'};
  const statements=[env.DB.prepare("UPDATE agent_improvement_proposals SET status=?,updated_at=?,implementation_status=?,post_results=? WHERE id=? AND status=? AND (?!='approve' OR (SELECT passed FROM agent_improvement_tests WHERE proposal_id=? ORDER BY at DESC,id DESC LIMIT 1)=1)")
    .bind(status[action],nowIso(),action==='monitor'?'HUMAN_REPORTED_IMPLEMENTED':action==='rollback'?'HUMAN_REPORTED_ROLLBACK':'NOT_IMPLEMENTED',clean(env,note,1500),id,proposal.status,action,id),audit(env,actor,'PROPOSAL_'+action.toUpperCase(),proposal.conversation_id,note)];
  if(action==='approve')for(const agent of [proposal.proposing_agent,'shared'])statements.push(env.DB.prepare("INSERT OR IGNORE INTO agent_learning_memory(id,agent,proposal_id,at,lesson,verification) SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM agent_improvement_proposals WHERE id=? AND status='APPROVED_FOR_IMPLEMENTATION')")
    .bind(crypto.randomUUID(),agent,id,nowIso(),clean(env,proposal.problem+' Proposed solution: '+proposal.solution,1600),'Human-approved research after human-attested holdout results; not authority to change production or proof of deployment/live improvement.',id));
  const results=await hubWrite(env,'agent_improvement_proposals',statements);
  if(!results[0].meta.changes)throw new HubError('Proposal or test results changed; refresh before deciding');
  await notify(env,proposal.conversation_id);
}
