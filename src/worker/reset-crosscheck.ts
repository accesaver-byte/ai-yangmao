import {AIHOT_RESET_PROFILES} from '../shared/aihot-reset';
import {compareResets,fetchPeer,hour,type ResetEvent,type Listing} from '../shared/reset-crosscheck';
import {oembedPost} from '../shared/x-embed';
import {sha256} from '../shared/identity/normalize';
import {canonicalOfferPredicate} from './identity/canonical';
import {prepareAiHotReset,advanceAiHotReset} from './aihot-resets';
import type {Env} from './index';

type Cache={events?:ResetEvent[];failedAt?:number};
async function sources(db:D1Database){
 const rows=await db.prepare("SELECT id,url,config FROM sources WHERE kind='reset_peer' AND tier='lead' AND enabled=1 ORDER BY id")
  .all<{id:string;url:string;config:string}>();
 return rows.results.map(r=>({...r,config:JSON.parse(r.config) as Cache}));
}
async function compare(db:D1Database,feeds:ResetEvent[][],now:number){
 const rows=await db.prepare(`SELECT id,platform_id platformId,published_at publishedAt,evidence->>'url' url
  FROM offers WHERE review_state='approved' AND withdrawn_at IS NULL AND tags LIKE '%"reset"%'
  AND platform_id IN (SELECT id FROM platforms WHERE status='approved') AND ${canonicalOfferPredicate}`)
  .all<Omit<Listing,'evidence'|'tags'>&{url:string}>();
 return compareResets(feeds,rows.results.map(r=>({...r,tags:['reset'],evidence:{url:r.url}})),now);
}
async function repair(env:Env,event:ResetEvent,now:Date){
 const url=event.url!;
 const fetchedUrl='https://publish.x.com/oembed?'+new URLSearchParams({url,omit_script:'1',dnt:'true'});
 const res=await fetch(fetchedUrl,{redirect:'error',signal:AbortSignal.timeout(15000)});
 if(!res.ok)return;
 const post=oembedPost(url,await res.json());
 if(!post||post.truncated)return;
 const contentHash=await sha256(post.text);
 let result=await prepareAiHotReset(env,{product:event.product,url,sourceText:post.text,capturedAt:now.toISOString(),
  sourceFetch:{originalUrl:url,finalUrl:url,fetchedUrl,method:'first_party_embed',sourceVerified:true,truncated:false,contentHash,originalContentHash:contentHash}},event);
 for(let i=0;i<12&&result.candidateId&&!['published','manual'].includes(result.outcome);i++)
  result=await advanceAiHotReset(env,result.candidateId);
}

// Retain normalized facts through outages and short feed windows. Never persist a feed body or a fetch error.
export async function crosscheckResets(env:Env,now:Date){
 const rows=await sources(env.DB);
 if(!rows.length)return;
 await Promise.all(rows.map(async row=>{
  const config=row.config;
  try{
   const incoming=await fetchPeer(row);
   const events=config.events??=[];
   for(const e of incoming){
    if(+now-e.at>72*hour||e.at>+now)continue;
    const old=events.find(x=>x.product===e.product&&(x.at===e.at||e.url&&x.url===e.url));
    if(!old)events.push(e);
    else if(e.url)old.url=e.url;
   }
   config.events=events.filter(e=>+now-e.at<=72*hour);
   delete config.failedAt;
  }catch{config.failedAt??=+now;}
 }));
 const matches=await compare(env.DB,rows.map(r=>r.config.events??[]),+now);
 const missing=matches.filter(r=>!r.offerId);
 // Latch detections before repair so an immediate success still reaches the next urgent delivery.
 for(const {event} of missing){
  for(const row of rows)for(const e of row.config.events??[])
   if(e.product===event.product&&e.at===event.at)e.detected=true;
 }
 await env.DB.batch(rows.map(({id,config})=>env.DB.prepare(`UPDATE sources SET config=json_set(config,'$.events',json(?),'$.failedAt',?),
  last_ok_at=coalesce(?,last_ok_at) WHERE id=? AND enabled=1 AND kind='reset_peer'`)
  .bind(JSON.stringify(config.events??[]),config.failedAt??null,config.failedAt==null?now.toISOString():null,id)));
 for(const {event} of missing){
  if(!event.url)continue;
  try{await repair(env,event,now);}catch{console.warn('重置补录未通过，保留告警',event.product,event.at);}
 }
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
 for(const {event,offerId} of await compare(db,rows.map(r=>r.config.events??[]),+now)){
  const keys=[event.at,...event.alsoAt??[]].map(at=>'reset_mismatch:'+event.product+':'+at);
  const key=keys.find(k=>previous.has(k))??keys[0];
  if(offerId&&(!event.detected||previous.has(key))){resolved.add(key);continue;}
  const p=Object.fromEntries(eastern.formatToParts(event.at).map(v=>[v.type,v.value]));
  const detail=event.url?'，官方帖 '+event.url:'，缺少官方帖';
  const status=offerId?'已自动补上':event.url?'正在尝试自动补录，未通过请人工核实':'请人工核实';
  alarms.push({key,textZh:`重置可能漏收：${AIHOT_RESET_PROFILES[event.product].label}，${p.month}-${p.day} ${p.hour}:${p.minute}（美东）${detail}。${status}`});
 }
 return {alarms,resolved};
}
