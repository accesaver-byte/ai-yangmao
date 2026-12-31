import {offerUrl,SITE} from '../shared/public-links';
import {AIHOT_RESET_PROFILES,CLOUD_RESET_REASON,resetPacificDay} from '../shared/aihot-reset';
import {officialStatusKey} from '../shared/dedupe';
import type {ResetEventReport} from '../shared/reset-ledger';
import type {Env} from './index';

export const products={claude:'Claude',codex:'Codex',antigravity:'Antigravity',grok:'Grok Bot'};
export function selectedProducts(env:Env){
 const selected=new Set((env.RESET_NOTICE_PRODUCTS??Object.keys(products).join(',')).split(',').map(x=>x.trim()));
 return (Object.keys(products) as (keyof typeof products)[]).filter(p=>selected.has(p));
}
const hour=3600_000;
export async function recordResets(db:D1Database,product:keyof typeof products,events:ResetEventReport[],error:string|null,now=new Date().toISOString()){
 const rows=events.map(e=>({...e,announcedAt:new Date(e.announcedAt).toISOString(),useBefore:e.useBefore&&new Date(e.useBefore).toISOString()}));
 await db.batch([db.prepare(`INSERT INTO reset_events(product,event_id,kind,title_zh,announced_at,use_before,scope,official_url,terms_url,lane,reason,offer_id,first_seen_at,last_seen_at)
 SELECT value->>'product',value->>'eventId',value->>'kind',value->>'titleZh',value->>'announcedAt',value->>'useBefore',
 value->>'scope',value->>'officialUrl',value->>'termsUrl',value->>'lane',value->>'reason',value->>'offerId',?2,?2 FROM json_each(?1) WHERE 1
 ON CONFLICT(product,event_id) DO UPDATE SET last_seen_at=excluded.last_seen_at,kind=excluded.kind,title_zh=excluded.title_zh,
 announced_at=excluded.announced_at,use_before=excluded.use_before,scope=excluded.scope,
 official_url=coalesce(excluded.official_url,official_url),terms_url=excluded.terms_url,
 lane=CASE WHEN lane='published' THEN lane ELSE excluded.lane END,
 reason=CASE WHEN lane='published' THEN reason ELSE excluded.reason END,
 offer_id=coalesce(excluded.offer_id,offer_id)`).bind(JSON.stringify(rows),now),
 db.prepare(`INSERT INTO reset_heartbeats(product,ok_at,last_error) VALUES(?,?,?)
 ON CONFLICT(product) DO UPDATE SET ok_at=coalesce(excluded.ok_at,ok_at),last_error=excluded.last_error`).bind(product,error?null:now,error)]);
 // A manually approved listing may predate the reset lane. Only reconcile this batch.
 const pending=rows.filter(r=>r.lane!=='published');
 if(!pending.length)return;
 // A held reset must not be reinterpreted as a different campaign by general
 // web search. Keep it visible for review while the dedicated lane retries.
 if(product==='codex'){
  const profile=AIHOT_RESET_PROFILES.codex;
  const links=pending.flatMap(r=>r.kind==='direct_reset'&&r.officialUrl&&
   profile.handles.includes(officialStatusKey(r.officialUrl)?.split('/')[1]??'')?[r.officialUrl]:[]);
  if(links.length)await db.prepare(`UPDATE leads SET status='reviewing',resolution=json_object(
   'status','manual','jobId','aihot-codex-hold:'||id,'checkedAt',?,'attempts',0,'inconclusive',0,
   'nextAttemptAt',NULL,'reason',?,'queries',json_array(),'candidates',json_array(),'offerIds',json_array())
   WHERE url IN (SELECT value FROM json_each(?)) AND status='new' AND origin='aihot' AND resolution IS NULL
    AND EXISTS(SELECT 1 FROM sources WHERE id=? AND kind='aihot' AND url=? AND enabled=1 AND auto_publish=1)`)
   .bind(now,CLOUD_RESET_REASON,JSON.stringify(links),profile.source,profile.url).run();
 }
 const unlisted=await db.prepare(`SELECT event_id,official_url,use_before FROM reset_events
 WHERE product=? AND event_id IN (SELECT value FROM json_each(?)) AND lane<>'published' AND official_url IS NOT NULL`)
 .bind(product,JSON.stringify(pending.map(r=>r.eventId))).all<{event_id:string;official_url:string;use_before:string|null}>();
 if(!unlisted.results.length)return;
 const offers=await db.prepare(`SELECT id,claim_end,evidence->>'url' url FROM offers
 WHERE platform_id=? AND review_state='approved' AND evidence->>'url' LIKE '%/status/%'`)
 .bind(AIHOT_RESET_PROFILES[product].platformId).all<{id:string;claim_end:string|null;url:string}>();
 const byPost=new Map<string,typeof offers.results>();
 for(const offer of offers.results){
  const key=officialStatusKey(offer.url);
  if(!key)continue;
  const group=byPost.get(key)??[];
  group.push(offer);byPost.set(key,group);
 }
 const updates:D1PreparedStatement[]=[];
 for(const row of unlisted.results){
  const key=officialStatusKey(row.official_url);
  if(!key)continue;
  const matches=byPost.get(key)??[];
  const day=row.use_before&&resetPacificDay(new Date(row.use_before));
  const eligible=matches.filter(o=>day&&o.claim_end?day===o.claim_end:matches.length===1);
  if(eligible.length!==1)continue;
  updates.push(db.prepare(`UPDATE reset_events SET lane='published',offer_id=?,reason=NULL
   WHERE product=? AND event_id=? AND lane<>'published' AND official_url=? AND use_before IS ?`)
   .bind(eligible[0].id,product,row.event_id,row.official_url,row.use_before));
 }
 if(updates.length)await db.batch(updates);
}

const eastern=new Intl.DateTimeFormat('zh-CN',{timeZone:'America/New_York',weekday:'short',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
function deadlineText(value:string|null){
 if(!value)return '无截止说明';
 const p=Object.fromEntries(eastern.formatToParts(new Date(value)).map(x=>[x.type,x.value]));
 return `${p.weekday} ${p.month}/${p.day} ${p.hour}:${p.minute} 前用掉（美东）`;
}
export async function resetNotices(env:Env,now:Date){
 const selected=selectedProducts(env);
 const rows=await env.DB.prepare(`SELECT * FROM reset_events WHERE announced_notice_at IS NULL AND announced_at BETWEEN ?1 AND ?2 AND use_before IS NULL
 UNION ALL SELECT * FROM reset_events WHERE announced_notice_at IS NULL AND use_before>?2 AND announced_at<=?2
 UNION ALL SELECT * FROM reset_events WHERE announced_notice_at IS NOT NULL AND use_before>?2 AND
 (use_before IS NOT notified_deadline OR (expiry_notice_at IS NULL AND use_before<=?3 AND announced_notice_at<=?4))
 UNION ALL SELECT * FROM reset_events WHERE announced_notice_at IS NOT NULL AND use_before IS NULL AND notified_deadline IS NOT NULL
 ORDER BY announced_at,event_id`)
 .bind(new Date(+now-72*hour).toISOString(),now.toISOString(),new Date(+now+24*hour).toISOString(),new Date(+now-6*hour).toISOString())
 .all<{product:keyof typeof products;event_id:string;kind:string;use_before:string|null;scope:string|null;official_url:string|null;terms_url:string|null;lane:string;reason:string|null;offer_id:string|null;announced_notice_at:string|null;notified_deadline:string|null;notice_revision:number}>();
 return rows.results.filter(r=>selected.includes(r.product)).map(r=>{
  const update=r.announced_notice_at&&r.use_before!==r.notified_deadline;
  const expiry=!!r.announced_notice_at&&!update;
  const label=update?'截止更新｜':expiry?`还剩约 ${Math.ceil((Date.parse(r.use_before!)-+now)/hour)} 小时｜`:'';
  const status=r.lane==='published'?'已上架 '+(r.offer_id?offerUrl(r.offer_id):SITE+'/'):'待核实 '+(r.reason||'尚未上架').slice(0,100);
  const line=[`🚨 ${products[r.product]} ${r.kind==='reset_credit'?'重置卡':'额度重置'}：${label}${deadlineText(r.use_before)}`,r.scope,r.official_url||r.terms_url||'官方链接待补',status].filter(Boolean).join('｜').replace(/[\r\n]+/g,' ');
  return {product:r.product,eventId:r.event_id,revision:r.notice_revision,deadline:r.use_before,expiry,line};
 });
}

export async function resetPreview(env:Env,now:Date){
 const pending=await env.DB.prepare(`SELECT a.value->>'product' product,a.value->>'eventId' eventId
 FROM deliveries d,json_each(d.payload,'$.resetAlerts') a
 WHERE d.channel='telegram' AND d.status IN ('pending','unknown')`).all<{product:string;eventId:string}>();
 const resetAlerts=(await resetNotices(env,now)).filter(r=>!pending.results.some(p=>p.product===r.product&&p.eventId===r.eventId));
 return {resetAlerts,empty:!resetAlerts.length};
}

export async function claimReset(env:Env,notice:Awaited<ReturnType<typeof resetPreview>>,now:string){
 if(!notice.resetAlerts.length)return notice;
 const id=crypto.randomUUID();
 const keys=notice.resetAlerts.map(r=>[r.product,r.eventId,r.revision,r.deadline]);
 const fingerprint='reset:'+JSON.stringify(keys);
 const created=await env.DB.prepare(`INSERT INTO deliveries(id,fingerprint,channel,kind,payload,created_at,updated_at)
 SELECT ?1,?2,'telegram','reset',?3,?4,?4 WHERE NOT EXISTS(
  SELECT 1 FROM json_each(?3,'$.resetAlerts') a WHERE NOT EXISTS(
   SELECT 1 FROM reset_events r WHERE r.product=a.value->>'product' AND r.event_id=a.value->>'eventId'
   AND r.notice_revision=a.value->>'revision' AND r.use_before IS (a.value->>'deadline') AND (r.use_before IS NULL OR r.use_before>?4)))
 AND NOT EXISTS(SELECT 1 FROM deliveries d,json_each(d.payload,'$.resetAlerts') a,json_each(?3,'$.resetAlerts') b
  WHERE d.channel='telegram' AND d.status IN ('pending','unknown')
  AND a.value->>'product'=b.value->>'product' AND a.value->>'eventId'=b.value->>'eventId')
 ON CONFLICT(fingerprint) DO NOTHING RETURNING id`)
 .bind(id,fingerprint,JSON.stringify({resetAlerts:notice.resetAlerts}),now).first();
 if(created)return {...notice,deliveryId:id};
 const sent=await env.DB.prepare("SELECT id FROM deliveries WHERE fingerprint=? AND status='sent'").bind(fingerprint).first();
 return {...notice,empty:true,alreadySent:!!sent,refused:!sent};
}
