import type {ResetEventReport} from '../shared/reset-ledger';
import type {Env} from './index';

const products={claude:'Claude',codex:'Codex',antigravity:'Antigravity',grok:'Grok Bot'};
const hour=3600_000;
export async function recordResets(db:D1Database,events:ResetEventReport[],now=new Date().toISOString()){
 const rows=events.map(e=>({...e,announcedAt:new Date(e.announcedAt).toISOString(),useBefore:e.useBefore&&new Date(e.useBefore).toISOString()}));
 await db.prepare(`INSERT INTO reset_events(product,event_id,kind,title_zh,announced_at,use_before,scope,official_url,terms_url,lane,reason,offer_id,first_seen_at,last_seen_at)
 SELECT value->>'product',value->>'eventId',value->>'kind',value->>'titleZh',value->>'announcedAt',value->>'useBefore',
 value->>'scope',value->>'officialUrl',value->>'termsUrl',value->>'lane',value->>'reason',value->>'offerId',?2,?2 FROM json_each(?1) WHERE 1
 ON CONFLICT(product,event_id) DO UPDATE SET last_seen_at=excluded.last_seen_at,kind=excluded.kind,title_zh=excluded.title_zh,
 announced_at=excluded.announced_at,use_before=excluded.use_before,scope=excluded.scope,
 official_url=coalesce(excluded.official_url,official_url),terms_url=excluded.terms_url,
 lane=CASE WHEN lane='published' THEN lane ELSE excluded.lane END,
 reason=CASE WHEN lane='published' THEN reason ELSE excluded.reason END,
 offer_id=coalesce(excluded.offer_id,offer_id)`).bind(JSON.stringify(rows),now).run();
}

const eastern=new Intl.DateTimeFormat('zh-CN',{timeZone:'America/New_York',weekday:'short',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
function deadlineText(value:string|null){
 if(!value)return '无截止说明';
 const p=Object.fromEntries(eastern.formatToParts(new Date(value)).map(x=>[x.type,x.value]));
 return `${p.weekday} ${p.month}/${p.day} ${p.hour}:${p.minute} 前用掉（美东）`;
}
export async function resetNotices(env:Env,now:Date){
 const selected=new Set((env.RESET_NOTICE_PRODUCTS??Object.keys(products).join(',')).split(',').map(x=>x.trim()));
 const rows=await env.DB.prepare(`SELECT * FROM reset_events WHERE announced_notice_at IS NULL AND announced_at BETWEEN ?1 AND ?2 AND (use_before IS NULL OR use_before>?2)
 UNION ALL SELECT * FROM reset_events WHERE announced_notice_at IS NOT NULL AND use_before>?2 AND
 (use_before IS NOT notified_deadline OR (expiry_notice_at IS NULL AND use_before<=?3))
 UNION ALL SELECT * FROM reset_events WHERE announced_notice_at IS NOT NULL AND use_before IS NULL AND notified_deadline IS NOT NULL
 ORDER BY announced_at,event_id`)
 .bind(new Date(+now-72*hour).toISOString(),now.toISOString(),new Date(+now+24*hour).toISOString())
 .all<{product:keyof typeof products;event_id:string;kind:string;use_before:string|null;scope:string|null;official_url:string|null;terms_url:string|null;lane:string;reason:string|null;offer_id:string|null;announced_notice_at:string|null;notified_deadline:string|null;notice_revision:number}>();
 return rows.results.filter(r=>selected.has(r.product)).map(r=>{
  const update=r.announced_notice_at&&r.use_before!==r.notified_deadline;
  const expiry=!!r.announced_notice_at&&!update;
  const label=update?'截止更新｜':expiry?`还剩约 ${Math.ceil((Date.parse(r.use_before!)-+now)/hour)} 小时｜`:'';
  const status=r.lane==='published'?'已上架 https://ai-yangmao.com/'+(r.offer_id?'#offer-'+encodeURIComponent(r.offer_id):''):'待核实 '+(r.reason||'尚未上架').slice(0,100);
  const line=[`🚨 ${products[r.product]} ${r.kind==='reset_credit'?'重置卡':'额度重置'}：${label}${deadlineText(r.use_before)}`,r.scope,r.official_url||r.terms_url||'官方链接待补',status].filter(Boolean).join('｜').replace(/[\r\n]+/g,' ');
  return {product:r.product,eventId:r.event_id,revision:r.notice_revision,deadline:r.use_before,expiry,line};
 });
}
