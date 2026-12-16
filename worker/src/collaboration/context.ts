import { LIMITS } from './policy';

export interface DiscussionEvidence { id:string; title:string; source:string; source_id:string; observed_at:string; detail_json:string }
interface ContextMessage { id:string; sender:string; sender_type:string; status:string; content:string; evidence_json:string }
interface ContextInput {
  metadata:Record<string,unknown>;
  evidence:DiscussionEvidence[];
  messages:ContextMessage[];
  requestedIds?:string[];
  requestedPages?:Record<string,number>;
  memory:unknown[];
  related:unknown[];
  proposals:unknown[];
  turn:number;
}

function excerpt(value:unknown,depth:number,textLimit:number):unknown {
  if(typeof value==='string')return value.length>textLimit?{excerpt:value.slice(0,textLimit),omittedCharacters:value.length-textLimit}:value;
  if(value===null||typeof value!=='object')return value;
  if(depth===0)return {omittedStructure:true,type:Array.isArray(value)?'array':'object',entries:Object.keys(value).length};
  if(Array.isArray(value))return {items:value.slice(0,4).map(item=>excerpt(item,depth-1,textLimit)),totalItems:value.length,omittedItems:Math.max(0,value.length-4)};
  const entries=Object.entries(value);
  return {fields:Object.fromEntries(entries.slice(0,14).map(([key,item])=>[key,excerpt(item,depth-1,textLimit)])),omittedFields:Math.max(0,entries.length-14)};
}

export function buildDiscussionContext(input:ContextInput):string {
  const catalogue=input.evidence.map(item=>({id:item.id,title:item.title,source:item.source,observedAt:item.observed_at,storedCharacters:item.detail_json.length}));
  const lastHuman=input.messages.filter(item=>item.sender_type==='human').at(-1);
  const recent=input.messages.slice(-2);
  const retained=new Set([...recent.map(item=>item.id),...(lastHuman?[lastHuman.id]:[])]);
  const requested=new Set(input.requestedIds??[]);
  const ordered=[...input.evidence].sort((first,second)=>Number(requested.has(second.id))-Number(requested.has(first.id)));
  const offset=ordered.length?input.turn%ordered.length:0;
  const rotated=[...ordered.slice(offset),...ordered.slice(0,offset)];
  const prioritized=[...ordered.filter(item=>requested.has(item.id)),...rotated.filter(item=>!requested.has(item.id))];
  const envelope={...input.metadata,
    contextPolicy:{kind:'deterministic excerpts, not an AI summary',fullRecords:'Persisted unchanged in the thread evidence/history. Expand them in the UI.',omissions:'All omitted structures, messages and text are explicitly counted. Do not infer what omitted records contain.',retrieval:'Set requestEvidenceIds to up to two catalogue IDs and CONTINUE to request their next bounded page. Catalogue entries alone do not substantiate claims.'},
    evidenceCatalogue:catalogue,
    transcript:input.messages.map(item=>({id:item.id,sender:item.sender,type:item.sender_type,status:item.status,text:retained.has(item.id)?item.content:excerpt(item.content,1,160),evidence:JSON.parse(item.evidence_json)})),
    historyCoverage:{loadedMessages:input.messages.length,olderMessages:'Earlier messages may exist in persistent history; this is not a complete transcript.',fullRecentMessageIds:[...retained]},
    memory:excerpt(input.memory,3,220),relatedInvestigations:excerpt(input.related,3,220),previousProposals:excerpt(input.proposals,3,220),
    evidence:[] as Record<string,unknown>[],
  };
  for(const item of prioritized) {
    let detail:unknown;
    try { detail=JSON.parse(item.detail_json); } catch { detail={unreadable:true}; }
    const pageSize=4000,pageCount=Math.max(1,Math.ceil(item.detail_json.length/pageSize));
    const page=(input.requestedPages?.[item.id]??0)%pageCount;
    const candidate={id:item.id,source:item.source,observed_at:item.observed_at,
      detail:excerpt(detail,3,220),
      ...(requested.has(item.id)?{requestedPage:{page:page+1,totalPages:pageCount,format:'raw stored JSON excerpt; may start or end mid-structure',text:item.detail_json.slice(page*pageSize,(page+1)*pageSize),omittedCharacters:Math.max(0,item.detail_json.length-pageSize)}}:{}),
      coverage:'Bounded structural excerpt; not the complete source. Missing fields are unknown, not absent.'};
    envelope.evidence.push(candidate);
    if(JSON.stringify(envelope).length>LIMITS.contextChars-500)envelope.evidence.pop();
  }
  let context=JSON.stringify({...envelope,evidenceCoverage:{included:envelope.evidence.map(item=>item.id),omitted:input.evidence.filter(item=>!envelope.evidence.some(included=>included.id===item.id)).map(item=>item.id)}});
  if(context.length>LIMITS.contextChars) {
    const minimal={...input.metadata,contextPolicy:envelope.contextPolicy,evidenceCatalogue:catalogue,
      transcript:envelope.transcript.filter(item=>retained.has(item.id)),historyCoverage:{omittedMessages:input.messages.length-retained.size},
      evidence:envelope.evidence.slice(0,1),evidenceCoverage:{note:'Reduced context; full records and history remain persisted.'}};
    context=JSON.stringify(minimal);
  }
  if(context.length>LIMITS.contextChars)throw new Error('Discussion metadata exceeds context budget');
  return context;
}
