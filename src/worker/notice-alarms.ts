import {peerAlarms} from './reset-crosscheck';
import {products,selectedProducts} from './reset-notices';
import type {Env} from './index';

const hour=3600_000;
type Alarm={key:string;since:string;textZh:string};
type Incident={key:string;since:string;text_zh:string;revision:number;active:number;sent_at:string};
export async function noticeAlarms(env:Env,now:Date){
 const db=env.DB;
 const iso=now.toISOString(),day=new Date(+now-24*hour).toISOString(),cut=new Date(+now-2*hour).toISOString();
 const previous=new Map((await db.prepare('SELECT * FROM notice_incidents').all<Incident>()).results.map(r=>[r.key,r]));
 const alarms:Alarm[]=[];
 function add(key:string,textZh:string,since=iso){
  const old=previous.get(key);
  alarms.push({key,textZh,since:old?.active?old.since:since});
 }
 const peers=await peerAlarms(db,now,previous);
 for(const a of peers.alarms)add(a.key,a.textZh);
 const selected=JSON.stringify(selectedProducts(env));
 // A first alarm check starts grace without inventing a successful heartbeat.
 await db.prepare('INSERT OR IGNORE INTO reset_monitor_start(product,checked_at) SELECT value,?2 FROM json_each(?1)').bind(selected,iso).run();
 const failed=await db.prepare(`SELECT m.product,coalesce(h.ok_at,m.checked_at) since,coalesce(h.last_error,'超过 3 小时无心跳') reason,3 hours
 FROM reset_monitor_start m LEFT JOIN reset_heartbeats h USING(product)
 WHERE m.product IN (SELECT value FROM json_each(?1)) AND coalesce(h.ok_at,m.checked_at)<?2
 UNION ALL SELECT product,announced_at,coalesce(reason,'事件上架失败')||' ('||event_id||')',2
 FROM reset_events WHERE lane='failed' AND announced_at<=?3 AND last_seen_at BETWEEN ?4 AND ?5
 AND product IN (SELECT value FROM json_each(?1)) ORDER BY since`)
 .bind(selected,new Date(+now-3*hour).toISOString(),cut,day,iso).all<{product:keyof typeof products;since:string;reason:string;hours:number}>();
 if(failed.results.length){
  const reasons=new Map<string,string>();
  for(const r of failed.results)if(!reasons.has(r.product+':'+r.hours))reasons.set(r.product+':'+r.hours,products[r.product]+' '+r.reason.slice(0,120));
  add('reset_lane','重置异常：'+[...reasons.values()].join('；'),new Date(Math.min(...failed.results.map(r=>Date.parse(r.since)+r.hours*hour))).toISOString());
 }
 const recent=await db.prepare(`SELECT
 (SELECT coalesce(max(CASE WHEN ok=1 THEN finished_at END),min(finished_at)) FROM duty_runs) duty,
 (SELECT finished_at FROM runs WHERE kind='collect' AND ok=1 ORDER BY finished_at DESC LIMIT 1) lastOk,
 (SELECT updated_at FROM deliveries WHERE channel='telegram' AND kind='digest' AND status='sent' ORDER BY updated_at DESC LIMIT 1) digest`).first<{duty:string|null;lastOk:string|null;digest:string|null}>();
 if(recent?.duty&&+now-Date.parse(recent.duty)>26*hour)add('duty_missing','值班编辑超过 26 小时未成功完成',new Date(Date.parse(recent.duty)+26*hour).toISOString());
 const lastOk=recent?.lastOk,digest=recent?.digest;
 if(!digest||+now-Date.parse(digest)>26*hour)add('digest_missing','管理员日报超过 26 小时未确认送达',digest?new Date(Date.parse(digest)+26*hour).toISOString():iso);
 const stats=await db.prepare(`SELECT count(*) n,sum(EXISTS(SELECT 1 FROM json_each(downgrade_json) WHERE value='model_output_invalid')) invalid,
 (SELECT count(*) FROM review_tasks WHERE created_at BETWEEN ?1 AND ?2) cards,
 EXISTS(SELECT 1 FROM screening_decisions WHERE applied_at BETWEEN ?1 AND ?2) OR
 EXISTS(SELECT 1 FROM review_decisions WHERE actor GLOB 'policy:*' AND created_at BETWEEN ?1 AND ?2) OR
 EXISTS(SELECT 1 FROM auto_term_updates WHERE state='applied' AND applied_at BETWEEN ?1 AND ?2) AS decisions
 FROM screening_decisions WHERE created_at BETWEEN ?1 AND ?2`).bind(day,iso).first<{n:number;invalid:number;cards:number;decisions:number}>();
 if(stats&&stats.n>=10&&stats.invalid*2>=stats.n)add('screening_invalid',`过去 24 小时筛选输出无效 ${stats.invalid}/${stats.n}，请检查模型`);
 if(stats&&stats.cards>=10&&!stats.decisions)add('no_auto_decisions',`过去 24 小时新增 ${stats.cards} 张审核卡，自动决策为零`);
 if(!lastOk||+now-Date.parse(lastOk)>8*hour)add('collect_stale',lastOk?'完整采集已超过 8 小时未成功':'完整采集从未成功',lastOk?new Date(Date.parse(lastOk)+8*hour).toISOString():iso);
 if(env.FREE_MODEL_SYNC!=='off'){
  const anomalies=await db.prepare('SELECT provider,anomaly,anomaly_since FROM free_model_sync WHERE anomaly_since<=?')
    .bind(new Date(+now-48*hour).toISOString()).all<{provider:string;anomaly:string;anomaly_since:string}>();
  for(const r of anomalies.results)add('free_models_'+r.provider,r.provider+' 免费模型对账连续异常至少 48 小时：'+r.anomaly,r.anomaly_since);
 }
 const alarmAlerts=alarms.filter(a=>{
  const old=previous.get(a.key);
  if(a.key.startsWith('reset_mismatch:'))return !old;
  if(a.key.startsWith('reset_peer:'))return !old?.active;
  return !old?.active||old.sent_at<=day;
 }).map(a=>({...a,active:1,revision:previous.get(a.key)?.revision??0}));
 for(const old of previous.values())if(!old.key.startsWith('health_')&&old.active&&!alarms.some(a=>a.key===old.key)){
  if(old.key.startsWith('reset_mismatch:')&&!peers.resolved.has(old.key))continue;
  alarmAlerts.push({key:old.key,since:old.since,textZh:'已恢复｜'+old.text_zh,active:0,revision:old.revision});
 }
 // Expose the alarm category while claiming and acknowledging each event independently.
 const category=<T extends Alarm>(a:T):T&{incidentKey?:string}=>a.key.startsWith('reset_mismatch:')
  ?{...a,key:'reset_mismatch',incidentKey:a.key}:a;
 return {alarms:alarms.map(category),alarmAlerts:alarmAlerts.map(category)};
}
