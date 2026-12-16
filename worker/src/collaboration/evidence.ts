import type { Env } from '../env';
import { nowIso } from '../lib/db';
import { clean } from './policy';

export interface HubEvidence { source: string; sourceId: string; at: string; title: string; detail: unknown }
export async function collectHubEvidence(env: Env, date: string): Promise<HubEvidence[]> {
  const start = new Date(date + 'T00:00:00+05:30').toISOString();
  const end = new Date(Date.parse(start) + 86400000).toISOString();
  const [agents, findings, trades, tickets, votes, metrics, predictions, orders, reflection, validations] = await Promise.all([
    env.DB.prepare('SELECT agent, run_at, checks_performed, rows_examined FROM agent_evidence WHERE run_at>=? AND run_at<? ORDER BY run_at DESC, id DESC LIMIT 28').bind(start,end).all(),
    env.DB.prepare('SELECT id,agent,at,severity,title,resolved_at FROM agent_findings WHERE is_canary=0 AND at>=? AND at<? ORDER BY id DESC LIMIT 15').bind(start,end).all(),
    env.DB.prepare('SELECT venue,status,COUNT(*) AS count,COUNT(pnl) AS pnl_recorded,SUM(pnl) AS recorded_pnl,COUNT(charges) AS charges_recorded,SUM(charges) AS recorded_charges FROM paper_trades WHERE (opened_at>=? AND opened_at<?) OR (closed_at>=? AND closed_at<?) GROUP BY venue,status').bind(start,end,start,end).all(),
    env.DB.prepare('SELECT validation_status,status,COUNT(*) AS count FROM trade_tickets WHERE created_at>=? AND created_at<? GROUP BY validation_status,status').bind(start,end).all(),
    env.DB.prepare('SELECT provider_id,COUNT(*) AS votes,COUNT(direction_correct) AS judged,SUM(CASE WHEN direction_correct=1 THEN 1 ELSE 0 END) AS correct FROM ai_model_votes WHERE at>=? AND at<? GROUP BY provider_id LIMIT 20').bind(start,end).all(),
    env.DB.prepare('SELECT model,model_version,horizon,period,n,accuracy,brier,beats_baseline,vol_error,updated_at FROM model_metrics ORDER BY updated_at DESC LIMIT 20').all(),
    env.DB.prepare('SELECT id,created_at,engine_version,outlook,status,spot_at,regime,horizons_json FROM model_predictions WHERE created_at>=? AND created_at<? ORDER BY id DESC LIMIT 3').bind(start,end).all<{id:string;created_at:string;engine_version:string;outlook:string;status:string;spot_at:string;regime:string;horizons_json:string}>(),
    env.DB.prepare('SELECT purpose,status,COUNT(*) AS count,SUM(filled_qty) AS recorded_filled_quantity FROM broker_orders WHERE at>=? AND at<? GROUP BY purpose,status').bind(start,end).all(),
    env.DB.prepare('SELECT at,summary FROM eod_reflections WHERE date=?').bind(date).first<{at:string;summary:string}>(),
    env.DB.prepare('SELECT id,created_at,validation_json FROM trade_tickets WHERE created_at>=? AND created_at<? ORDER BY created_at DESC LIMIT 8').bind(start,end).all<{id:string;created_at:string;validation_json:string}>(),
  ]);
  const at = nowIso();
  const values: HubEvidence[] = [
    {source:'agent_evidence',sourceId:date,at,title:'Recorded deterministic agent work (latest 28 runs)',detail:agents.results},
    {source:'agent_findings',sourceId:date,at,title:'Recorded non-canary incidents (latest 15)',detail:findings.results},
    {source:'paper_trades',sourceId:date,at,title:'Paper and live trade outcomes, separate venues',detail:{rows:trades.results,note:'Trades opened OR closed on this IST date. Recorded P&L and charges are separate fields; do not subtract twice or infer net settlement. Missing values are unknown. No records means no recorded trades, not a trading failure.'}},
    {source:'trade_tickets',sourceId:date,at,title:'Recorded ticket validation outcomes',detail:{rows:tickets.results,note:'Aggregate statuses alone cannot prove missed valid opportunities or exact gate causes.'}},
    {source:'ai_model_votes',sourceId:date,at,title:'Judged directional predictions',detail:votes.results},
    {source:'model_metrics',sourceId:at,at,title:'Existing statistical engine metrics and versions',detail:{rows:metrics.results,note:'Metrics use their recorded period, not necessarily this date. Statistical engines did not converse. Self-reported metrics are not independent proof.'}},
    {source:'model_predictions',sourceId:date,at,title:'Recorded statistical predictions and probability disagreement (latest 3)',detail:predictions.results.map(item=>{
      let horizons:unknown={note:'Structured horizon data unavailable'};
      try {
        const values=JSON.parse(item.horizons_json) as Record<string,Record<string,unknown>>;
        horizons=Object.entries(values).slice(0,3).map(([horizon,value])=>({horizon,outlook:value.outlook,reliable:value.reliable,probabilities:value.probabilities,model_probabilities:value.model_probabilities,weights:value.weights}));
      } catch {}
      const {horizons_json,...metadata}=item;return {...metadata,horizons};
    })},
    {source:'broker_orders',sourceId:date,at,title:'Recorded order status aggregates',detail:{rows:orders.results,note:'This is not broker reconciliation, fill-quality or latency proof.'}},
    {source:'eod_reflections',sourceId:date,at:reflection?.at ?? at,title:'Recorded EOD report',detail:reflection ? {summary:reflection.summary,note:'Untrusted report; verify against underlying records.'} : {note:'No end-of-day report recorded for this date.'}},
    {source:'ticket_validation',sourceId:date,at,title:'Recorded validation reasons (latest 8 tickets)',detail:validations.results.map(item=>{
      let checks:unknown={note:'Validation details are unreadable'};
      try { const values=JSON.parse(item.validation_json) as unknown[];if(Array.isArray(values))checks=values.slice(0,12).map(value=>{
        const check=value as {check?:unknown;ok?:unknown;detail?:unknown};return {check:typeof check.check==='string'?check.check.slice(0,120):null,ok:typeof check.ok==='boolean'?check.ok:null,detail:typeof check.detail==='string'?check.detail.slice(0,500):null};
      }); } catch {}
      return {id:item.id,created_at:item.created_at,checks};
    })},
  ];
  function sanitize(value:unknown):unknown {
    if(typeof value==='string')return clean(env,value,3500);
    if(Array.isArray(value))return value.map(sanitize);
    if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([key,item])=>[key,sanitize(item)]));
    return value;
  }
  return values.map(item=>({...item,detail:sanitize(item.detail)}));
}

export async function dailyReadiness(env: Env, date: string): Promise<string> {
  const reflection = await env.DB.prepare('SELECT 1 FROM eod_reflections WHERE date=?').bind(date).first();
  if (!reflection) return 'WAITING: end-of-day report is missing';
  const unresolved = await env.DB.prepare("SELECT COUNT(*) AS n FROM paper_trades WHERE status IN ('PENDING','OPEN','CLOSING')").first<{n:number}>();
  if (unresolved?.n) return 'WAITING: recorded positions or execution states remain open';
  const dayStart = new Date(date+'T00:00:00+05:30').toISOString();
  const dayEnd = new Date(Date.parse(dayStart)+86400000).toISOString();
  const live = await env.DB.prepare("SELECT COUNT(*) AS n FROM paper_trades WHERE venue='LIVE' AND opened_at<? AND (closed_at IS NULL OR closed_at>=?)").bind(dayEnd,dayStart).first<{n:number}>();
  if (!live?.n) return 'READY: no live trades requiring broker reconciliation were recorded for this day';
  const states = (await env.DB.prepare("SELECT key,value_json,updated_at FROM agent_state WHERE key IN ('broker.positions','broker.orders')").all<{key:string;value_json:string;updated_at:string}>()).results;
  const dayLastSecond = new Date(date+'T23:59:59+05:30').toISOString();
  const lastOrder = await env.DB.prepare('SELECT MAX(at) AS at FROM broker_orders WHERE at<?').bind(dayLastSecond).first<{at:string|null}>();
  const cutoff = Math.max(Date.parse(date+'T15:30:00+05:30'),Date.parse(lastOrder?.at ?? date+'T15:30:00+05:30'));
  if (states.length!==2 || states.some(row=>!Number.isFinite(Date.parse(row.updated_at))||Date.parse(row.updated_at)<cutoff)) return 'WAITING: broker order/position snapshots are not reconciled after the session and latest order';
  try {
    const positions = JSON.parse(states.find(row=>row.key==='broker.positions')!.value_json) as {netqty:number}[];
    const orders = JSON.parse(states.find(row=>row.key==='broker.orders')!.value_json) as {status:string}[];
    if (!Array.isArray(positions)||!Array.isArray(orders)||positions.some(row=>row.netqty!==0)||orders.some(row=>!['COMPLETE','REJECTED','CANCELLED','FAILED'].includes(row.status))) return 'WAITING: broker snapshot contains unresolved quantities or orders';
  } catch { return 'WAITING: broker snapshots are unreadable'; }
  return 'READY: recorded positions are closed and broker snapshots report terminal orders and zero net positions';
}
