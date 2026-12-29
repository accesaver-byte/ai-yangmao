import {AIHOT_RESET_PROFILES} from '../shared/aihot-reset';
import {compareResets,fetchPeer,hour,enrichPage,refreshEvents,links,type ResetEvent,type Listing} from '../shared/reset-crosscheck';
import {resetEvidence} from '../shared/reset-evidence';
import {canonicalOfferPredicate} from './identity/canonical';
import {prepareAiHotReset} from './aihot-resets';
import type {Env} from './index';

type Cache={events?:ResetEvent[];failedAt?:number};
async function sources(db:D1Database){
 const rows=await db.prepare("SELECT id,url,config FROM sources WHERE kind='reset_peer' AND tier='lead' AND enabled=1 ORDER BY id")
  .all<{id:string;url:string;config:string}>();
 return rows.results.map(r=>({...r,config:JSON.parse(r.config) as Cache}));
}
async function listings(db:D1Database){
 const rows=await db.prepare(`SELECT id,platform_id platformId,published_at publishedAt,claim_start claimStart,evidence->>'url' url
  FROM offers WHERE review_state='approved' AND withdrawn_at IS NULL AND tags LIKE '%"reset"%'
  AND platform_id IN (SELECT id FROM platforms WHERE status='approved') AND ${canonicalOfferPredicate}`)
  .all<Omit<Listing,'evidence'|'tags'>&{url:string}>();
 return rows.results.map(r=>({...r,tags:['reset'],evidence:{url:r.url}}));
}
// Materialize the alert before handing off one candidate. Fast collection resumes each
// durable step in a separate request, even if its upstream discovery is unavailable.
export async function crosscheckResets(env:Env,now:Date){
 const rows=await sources(env.DB);
 if(!rows.length)return false;
 await Promise.all(rows.map(async row=>{
  const config=row.config;
  try{
   const {events,earliest}=await fetchPeer(row);
   config.events=refreshEvents(config.events??[],events,earliest,+now);
   delete config.failedAt;
  }catch{config.failedAt??=+now;}
 }));
 const offers=await listings(env.DB);
 const feeds=rows.map(r=>({url:r.url,events:r.config.events??[]}));
 const missing=()=>compareResets(feeds.map(f=>f.events),offers,+now).filter(r=>!r.offerId).map(r=>r.event);
 const initial=missing();
 if(initial.length)await enrichPage(feeds,initial);
 const events=initial.length?missing():[];
 let chosen:{event:ResetEvent;input:Parameters<typeof prepareAiHotReset>[1]}|undefined;
 for(const event of events.sort((a,b)=>(a.attempted??0)-(b.attempted??0)||b.at-a.at)){
  if(!chosen&&links(event).length){
   const evidence=await resetEvidence(event,now);
   if('input' in evidence)chosen={event,input:evidence.input};
  }
  for(const feed of feeds)for(const e of feed.events){
   if(e.product!==event.product||e.credit!==event.credit||!(e.at===event.at||event.alsoAt?.includes(e.at)))continue;
   e.detected=true;e.incidentAt=event.incidentAt??event.at;
   if(chosen?.event===event)e.attempted=+now;
  }
 }
 await env.DB.batch(rows.map(({id,config})=>env.DB.prepare(`UPDATE sources SET config=json_set(config,'$.events',json(?),'$.failedAt',?),
  last_ok_at=coalesce(?,last_ok_at) WHERE id=? AND enabled=1 AND kind='reset_peer'`)
  .bind(JSON.stringify(config.events??[]),config.failedAt??null,config.failedAt==null?now.toISOString():null,id)));
 if(!chosen)return false;
 try{await prepareAiHotReset(env,chosen.input,chosen.event);}
 catch{console.warn('重置补录未通过，保留告警',chosen.event.product,chosen.event.at);}
 return true;
}

const eastern=new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
export async function peerAlarms(db:D1Database,now:Date,previous:Map<string,{active:number}>){
 const rows=await sources(db);
 const alarms:{key:string;textZh:string}[]=[];
 const resolved=new Set<string>();
 if(!rows.length)return {alarms,resolved};
 for(const row of rows){
  if(row.config.failedAt!=null&&+now-row.config.failedAt>=48*hour)
   alarms.push({key:'reset_peer:'+row.id,textZh:'对账来源读不到：外部重置记录 '+row.id});
 }
 // Re-evaluate the grace period at delivery time, including records younger than one hour at the last poll.
 for(const {event,offerId} of compareResets(rows.map(r=>r.config.events??[]),await listings(db),+now)){
  const keys=[event.incidentAt??event.at,event.at,...event.alsoAt??[]].map(at=>'reset_mismatch:'+event.product+':'+at);
  const key=keys.find(k=>previous.has(k))??keys[0];
  if(offerId&&(!event.detected||previous.has(key))){resolved.add(key);continue;}
  const p=Object.fromEntries(eastern.formatToParts(event.at).map(v=>[v.type,v.value]));
  const url=links(event)[0];
  const detail=url?'，官方帖 '+url:'，缺少官方帖';
  const status=offerId?'已自动补上':url?'正在尝试自动补录，未通过请人工核实':'请人工核实';
  alarms.push({key,textZh:`重置可能漏收：${AIHOT_RESET_PROFILES[event.product].label}，${p.month}-${p.day} ${p.hour}:${p.minute}（美东）${detail}。${status}`});
 }
 return {alarms,resolved};
}
