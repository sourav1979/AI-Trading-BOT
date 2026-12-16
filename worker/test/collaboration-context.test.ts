import { describe, expect, it } from 'vitest';
import { buildDiscussionContext, type DiscussionEvidence } from '../src/collaboration/context';
import { AGENTS, LIMITS, parseReply } from '../src/collaboration/policy';

const evidence:DiscussionEvidence[]=Array.from({length:12},(_,index)=>({id:'E'+index,title:'Recorded source '+index,source:'ticket_validation',source_id:String(index),observed_at:'2026-10-27T12:00:00Z',detail_json:JSON.stringify({rows:Array.from({length:30},()=>({rule:'Quote freshness',detail:'recorded '.repeat(1000),ok:false}))})}));
const messages=Array.from({length:16},(_,index)=>({id:'M'+index,sender:index===0?'human':'data_pipeline',sender_type:index===0?'human':'agent',status:'MODEL_ASSISTED',content:index===0?'Why were trades skipped?':'Recorded contribution '.repeat(170),evidence_json:'["E0"]'}));
const input={metadata:{speaker:'coordination_manager',topic:'Investigate recorded failures'},evidence,messages,memory:[],related:[],proposals:[],turn:0};

describe('bounded discussion context',()=>{
  it('accepts all existing authorized group recipients and canonical registered names, never new agents',()=>{
    const reply={message:'Please compare your actual recorded findings.',evidenceIds:['E0'],recipients:AGENTS.map(agent=>agent.id),conclusion:'CONTINUE'};
    expect(parseReply(JSON.stringify(reply),['E0'],AGENTS.map(agent=>agent.id),true).recipients).toHaveLength(14);
    expect(parseReply(JSON.stringify({...reply,recipients:['@SecurityAgent','System Health']}),['E0'],['security','system_health'],true).recipients).toEqual(['security','system_health']);
    expect(()=>parseReply(JSON.stringify({...reply,recipients:['imaginary_trader']}),['E0'],AGENTS.map(agent=>agent.id),true)).toThrow('Unknown or unpermitted');
  });
  it('packs oversized real-shaped evidence and transcript without changing stored input',()=>{
    const original=evidence[0].detail_json,context=buildDiscussionContext(input),payload=JSON.parse(context);
    expect(context.length).toBeLessThanOrEqual(LIMITS.contextChars);expect(payload.evidence.length).toBeGreaterThan(0);expect(payload.evidenceCatalogue).toHaveLength(12);
    expect(payload.contextPolicy.omissions).toContain('explicitly counted');expect(payload.transcript.find((item:{id:string})=>item.id==='M0').text).toBe('Why were trades skipped?');expect(evidence[0].detail_json).toBe(original);
  });
  it('prioritizes a requested source and advances its explicitly labelled raw page',()=>{
    const first=JSON.parse(buildDiscussionContext({...input,requestedIds:['E11']}));
    const second=JSON.parse(buildDiscussionContext({...input,requestedIds:['E11'],requestedPages:{E11:1}}));
    expect(first.evidence[0].id).toBe('E11');expect(first.evidence[0].requestedPage.page).toBe(1);expect(second.evidence[0].requestedPage.page).toBe(2);expect(second.evidence[0].requestedPage.text).not.toBe(first.evidence[0].requestedPage.text);expect(second.evidence[0].requestedPage.omittedCharacters).toBeGreaterThan(0);
  });
  it('accepts only existing bounded read-only requests, never arbitrary tools',()=>{
    const reply={message:'Please retrieve the validation record before inferring a cause.',evidenceIds:['E0'],recipients:['data_pipeline'],conclusion:'CONTINUE',requestEvidenceIds:['E0']};
    expect(parseReply(JSON.stringify(reply),['E0'],['data_pipeline'],true).requestEvidenceIds).toEqual(['E0']);
    expect(()=>parseReply(JSON.stringify({...reply,requestEvidenceIds:['unknown']}),['E0'],['data_pipeline'],true)).toThrow();
    expect(()=>parseReply(JSON.stringify({...reply,tool:'place_order'}),['E0'],['data_pipeline'],true)).toThrow();
  });
});
