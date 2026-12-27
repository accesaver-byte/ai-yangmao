import {AIHOT_RESET_PROFILES} from '../shared/aihot-reset';

const hour=3600_000;
type Alarm={key:string;since:string;textZh:string};
type Incident={key:string;since:string;text_zh:string;revision:number;active:number;sent_at:string};
export async function noticeAlarms(db:D1Database,now:Date,lastOk:string|null,legacy:Record<string,string>){
 const iso=now.toISOString(),day=new Date(+now-24*hour).toISOString(),cut=new Date(+now-2*hour).toISOString();
 const previous=new Map((await db.prepare('SELECT * FROM notice_incidents').all<Incident>()).results.map(r=>[r.key,r]));
 const alarms:Alarm[]=[];
 function add(key:string,textZh:string,since=iso){
  const old=previous.get(key);
  alarms.push({key,textZh,since:old?.active?old.since:since});
 }
 const sources=Object.values(AIHOT_RESET_PROFILES).map(p=>p.source);
 const failed=await db.prepare(`SELECT id,coalesce(failed_since,last_ok_at,created_at) AS since FROM sources
 WHERE id IN (SELECT value FROM json_each(?1)) AND enabled=1 AND fail_streak>0 AND coalesce(failed_since,last_ok_at,created_at)<=?2
 UNION ALL SELECT product||' / '||event_id,announced_at FROM reset_events WHERE lane='failed' AND announced_at<=?2 ORDER BY since LIMIT 5`)
 .bind(JSON.stringify(sources),cut).all<{id:string;since:string}>();
 if(failed.results.length)add('reset_lane','重置采集或上架失败已达 2 小时：'+failed.results.map(r=>r.id).join('、'),new Date(Date.parse(failed.results[0].since)+2*hour).toISOString());
 const stats=await db.prepare(`SELECT count(*) n,sum(EXISTS(SELECT 1 FROM json_each(downgrade_json) WHERE value='model_output_invalid')) invalid,
 (SELECT count(*) FROM review_tasks WHERE created_at BETWEEN ?1 AND ?2) cards,
 EXISTS(SELECT 1 FROM screening_decisions WHERE applied_at BETWEEN ?1 AND ?2) OR
 EXISTS(SELECT 1 FROM review_decisions WHERE actor GLOB 'policy:*' AND created_at BETWEEN ?1 AND ?2) OR
 EXISTS(SELECT 1 FROM auto_term_updates WHERE state='applied' AND applied_at BETWEEN ?1 AND ?2) AS decisions
 FROM screening_decisions WHERE created_at BETWEEN ?1 AND ?2`).bind(day,iso).first<{n:number;invalid:number;cards:number;decisions:number}>();
 if(stats&&stats.n>=10&&stats.invalid*2>=stats.n)add('screening_invalid',`过去 24 小时筛选输出无效 ${stats.invalid}/${stats.n}，请检查模型`);
 if(stats&&stats.cards>=10&&!stats.decisions)add('no_auto_decisions',`过去 24 小时新增 ${stats.cards} 张审核卡，自动决策为零`);
 if(!lastOk||+now-Date.parse(lastOk)>8*hour)add('collect_stale',lastOk?'完整采集已超过 8 小时未成功':'完整采集从未成功',lastOk?new Date(Date.parse(lastOk)+8*hour).toISOString():iso);
 for(const [key,text] of Object.entries(legacy))if(text)add('health_'+key,text);
 const alarmAlerts=alarms.filter(a=>{
  const old=previous.get(a.key);
  return !old?.active||old.sent_at<=day;
 }).map(a=>({...a,active:1,revision:previous.get(a.key)?.revision??0}));
 for(const old of previous.values())if(old.active&&!alarms.some(a=>a.key===old.key)){
  alarmAlerts.push({key:old.key,since:old.since,textZh:'已恢复｜'+old.text_zh,active:0,revision:old.revision});
 }
 return {alarms,alarmAlerts};
}
