import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {identityDb} from './fixtures/identity/db';
import {buildNotice,claimNotice,ackDelivery} from '../src/worker/admin';
import worker from '../src/worker/index';
let f:ReturnType<typeof identityDb>;
const env=()=>({DB:f.db,ASSETS:{} as Fetcher,INGEST_TOKEN:'test-ingest-token-123',ADMIN_TOKEN:'test-admin-token-123',IDENTITY_MODE:'enforce'} as const);
const event={product:'claude',eventId:'card',kind:'reset_credit',titleZh:'卡',announcedAt:'2026-12-22T07:00Z',useBefore:'2026-12-25T15:59+08:00',scope:'Pro、Max、Ultra、Team',officialUrl:'https://x.com/example',termsUrl:null,lane:'held',reason:'待确认',offerId:null};
const ingest=(...events:unknown[])=>worker.fetch(new Request('https://local.test/api/ingest/reset-events',{method:'POST',headers:{Authorization:'Bearer '+env().INGEST_TOKEN},body:JSON.stringify({events})}),env(),{} as any);
const preview=()=>buildNotice(env(),'urgent','telegram');
const claim=()=>claimNotice(env(),'urgent','telegram');
const at=(day:number,hour=8)=>vi.setSystemTime(Date.UTC(2026,11,day,hour));
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});at(22);f=identityDb();});
afterEach(()=>{vi.useRealTimers();f.sqlite.close();});
it('sends a held card once and warns again even beyond the announcement window',async()=>{
 expect((await ingest({})).status).toBe(400);
 expect((await ingest(event)).status).toBe(200);
 const pair=await Promise.all([claim(),claim()]);
 expect(pair.filter(x=>x.deliveryId)).toHaveLength(1);
 const first=pair.find(x=>x.deliveryId)!;
 expect(first.resetAlerts[0].line).toBe('🚨 Claude 重置卡：周五 12/25 02:59 前用掉（美东）｜Pro、Max、Ultra、Team｜https://x.com/example｜待核实 待确认');
 await ackDelivery(env(),first.deliveryId!,'sent');
 expect((await preview()).resetAlerts).toEqual([]);
 at(24);const second=await claim();expect(second.resetAlerts[0].line).toContain('还剩约 24 小时');
 await ackDelivery(env(),second.deliveryId!,'sent');
 expect((await preview()).resetAlerts).toEqual([]);
});
it('preserves publication, distinguishes shared posts and blocks unknown delivery',async()=>{
 await ingest({...event,lane:'published',offerId:'one'}, {...event,eventId:'two'}, {...event,eventId:'expired',useBefore:event.announcedAt});
 await ingest(event);
 const n=await claim();expect(n.resetAlerts).toHaveLength(2);
 expect(n.resetAlerts.map(x=>x.line).join()).toContain('已上架 https://ai-yangmao.com/#offer-one');
 await ackDelivery(env(),n.deliveryId!,'unknown');
 expect((await preview()).resetAlerts).toEqual([]);
 expect(f.sqlite.prepare('SELECT count(announced_notice_at) n FROM reset_events').get()).toEqual({n:0});
});
it('retries a definite failure, updates a newly known deadline once and respects product selection',async()=>{
 await ingest({...event,useBefore:null});
 expect((await buildNotice({...env(),RESET_NOTICE_PRODUCTS:'codex'},'urgent','telegram')).resetAlerts).toEqual([]);
 const first=await claim();expect(first.resetAlerts[0].line).toContain('无截止说明');
 await ackDelivery(env(),first.deliveryId!,'failed');
 const retry=await claim();expect(retry.resetAlerts).toHaveLength(1);
 await ackDelivery(env(),retry.deliveryId!,'sent');await ingest(event);
 const update=await claim();expect(update.resetAlerts[0].line).toContain('截止更新');
 await ackDelivery(env(),update.deliveryId!,'sent');expect((await preview()).resetAlerts).toEqual([]);
});
it('alarms start, repeat after 24h, then recover once',async()=>{
 await ingest({...event,lane:'failed'});at(22,10);
 const first=await claim();expect(first.alarmAlerts.some(x=>x.key==='reset_lane')).toBe(true);
 await ackDelivery(env(),first.deliveryId!,'sent');
 at(23,9);expect((await preview()).alarmAlerts.some(x=>x.key==='reset_lane')).toBe(false);
 at(23,10);const repeat=await claim();expect(repeat.alarmAlerts.some(x=>x.key==='reset_lane')).toBe(true);
 await ackDelivery(env(),repeat.deliveryId!,'sent');await ingest(event);
 const recovery=await claim();expect(recovery.alarmAlerts.find(x=>x.key==='reset_lane')?.textZh).toContain('已恢复');
 await ackDelivery(env(),recovery.deliveryId!,'sent');expect((await preview()).alarmAlerts.some(x=>x.key==='reset_lane')).toBe(false);
});
it('exposes screening and automatic-decision alarms at the exact thresholds',async()=>{
 const now=new Date().toISOString();
 const keys=async()=>{
  const r=await worker.fetch(new Request('https://local.test/api/admin/health',{headers:{Authorization:'Bearer '+env().ADMIN_TOKEN}}),env(),{} as any);
  expect(r.status).toBe(200);
  return ((await r.json()) as {alarms:{key:string}[]}).alarms.map(a=>a.key);
 };
 f.sqlite.prepare("INSERT INTO screening_items(id,subject_kind,subject_id,state,tier,tier_by,discovered_at,due_at,updated_at) VALUES('s','task','t','owner','P2','gate0',?,?,?)").run(now,now,now);
 for(let i=0;i<10;i++){
  f.sqlite.prepare("INSERT INTO review_tasks(id,task_key,kind,created_at) VALUES(?,?,'identity',?)").run('t'+i,'identity:'+i,now);
  f.sqlite.prepare(`INSERT INTO screening_decisions(id,item_id,verdict,confidence,evidence_quote,explanation,urgency_json,model,calibrated,prompt_version,context_hash,downgrade_json,mode,request_id,created_at)
   VALUES(?,'s','unsure',0,'','','{}','test',0,'1','h',?,'shadow',?,?)`).run('d'+i,i<5?'["model_output_invalid"]':'[]','r'+i,now);
  if(i===8)expect((await keys()).filter(k=>['screening_invalid','no_auto_decisions'].includes(k))).toEqual([]);
 }
 expect(await keys()).toEqual(expect.arrayContaining(['screening_invalid','no_auto_decisions','collect_stale']));
 f.sqlite.prepare("UPDATE screening_decisions SET applied_at=?,downgrade_json='[]' WHERE id='d0'").run(now);
 expect((await keys()).filter(k=>['screening_invalid','no_auto_decisions'].includes(k))).toEqual([]);
});
it('published notices survive stale parallel snapshots and a deadline change during delivery',async()=>{
 await ingest({...event,lane:'published',offerId:'offer'});
 const snapshot=await preview(),first=await claim();
 const seen=f.sqlite.prepare('SELECT first_seen_at FROM reset_events').get();
 at(22,11);await ingest({...event,useBefore:'2026-12-26T12:00:00Z'});
 await ackDelivery(env(),first.deliveryId!,'sent');
 expect(f.sqlite.prepare('SELECT first_seen_at FROM reset_events').get()).toEqual(seen);
 expect((await claimNotice(env(),'urgent','telegram',snapshot)).deliveryId).toBeUndefined();
 const update=await claim();expect(update.resetAlerts[0].line).toContain('截止更新');
 await ackDelivery(env(),update.deliveryId!,'sent');
 at(25,13);expect((await preview()).resetAlerts[0].line).toContain('还剩约 23 小时');
 at(26,12);expect((await preview()).resetAlerts).toEqual([]);
});
it('tracks reset source failures from their first failure and clears on success',async()=>{
 f.sqlite.exec("INSERT INTO sources(id,kind,url,tier) VALUES('aihot-resets','aihot','https://example.test','site'); UPDATE sources SET fail_streak=1 WHERE id='aihot-resets'");
 const since=f.sqlite.prepare("SELECT failed_since FROM sources WHERE id='aihot-resets'").get()!.failed_since;
 vi.setSystemTime(Date.parse(String(since))+7199999);
 expect((await preview()).alarmAlerts.some(x=>x.key==='reset_lane')).toBe(false);
 vi.setSystemTime(Date.parse(String(since))+7200000);
 expect((await preview()).alarmAlerts.some(x=>x.key==='reset_lane')).toBe(true);
 f.sqlite.exec("UPDATE sources SET fail_streak=0 WHERE id='aihot-resets'");
 expect((await preview()).alarmAlerts.some(x=>x.key==='reset_lane')).toBe(false);
});
it('announces a published direct reset once without requiring a deadline',async()=>{
 const published={...event,kind:'direct_reset',product:'grok',lane:'published',useBefore:null,offerId:'grok-1'};
 await ingest(published,{...published,eventId:'old',announcedAt:'2026-12-19T07:59:59Z'});
 const first=await claim();
 expect(first.resetAlerts.map(x=>x.line)).toEqual(['🚨 Grok Bot 额度重置：无截止说明｜Pro、Max、Ultra、Team｜https://x.com/example｜已上架 https://ai-yangmao.com/#offer-grok-1']);
 await ackDelivery(env(),first.deliveryId!,'sent');
 await ingest(published);
 expect((await preview()).resetAlerts).toEqual([]);
});
