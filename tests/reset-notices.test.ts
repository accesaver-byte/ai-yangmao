import {beforeEach,afterEach,it,expect,vi} from 'vitest';
import {identityDb} from './fixtures/identity/db';
import {buildNotice,claimNotice,ackDelivery} from '../src/worker/admin';
import worker from '../src/worker/index';
let f:ReturnType<typeof identityDb>;
const env=()=>({DB:f.db,ASSETS:{} as Fetcher,INGEST_TOKEN:'test-ingest-token-123',ADMIN_TOKEN:'test-admin-token-123',IDENTITY_MODE:'enforce'} as const);
const event={product:'claude',eventId:'card',kind:'reset_credit',titleZh:'卡',announcedAt:'2026-12-22T07:00Z',useBefore:'2026-12-25T15:59+08:00',scope:'Pro、Max、Ultra、Team',officialUrl:'https://x.com/example',termsUrl:null,lane:'held',reason:'待确认',offerId:null};
const ingest=(...events:unknown[])=>worker.fetch(new Request('https://local.test/api/ingest/reset-events',{method:'POST',headers:{Authorization:'Bearer '+env().INGEST_TOKEN},body:JSON.stringify({product:(events[0] as any)?.product??'claude',events})}),env(),{} as any);
const preview=()=>buildNotice(env(),'reset','telegram');
const claim=()=>claimNotice(env(),'reset','telegram');
const at=(day:number,hour=8)=>vi.setSystemTime(Date.UTC(2026,11,day,hour));
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});at(22);f=identityDb();});
afterEach(()=>{vi.useRealTimers();f.sqlite.close();});
it('sends a held card once and warns again even beyond the announcement window',async()=>{
 expect(await (await ingest({})).json()).toMatchObject({count:0});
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
 expect(n.resetAlerts.map(x=>x.line).join()).toContain('已上架 https://ai-yangmao.com/offer/one');
 await ackDelivery(env(),n.deliveryId!,'unknown');
 expect((await preview()).resetAlerts).toEqual([]);
 expect(f.sqlite.prepare('SELECT count(announced_notice_at) n FROM reset_events').get()).toEqual({n:0});
});
it('retries a definite failure, updates a newly known deadline once and respects product selection',async()=>{
 await ingest({...event,useBefore:null});
 expect((await buildNotice({...env(),RESET_NOTICE_PRODUCTS:'codex'},'reset','telegram')).resetAlerts).toEqual([]);
 const first=await claim();expect(first.resetAlerts[0].line).toContain('无截止说明');
 await ackDelivery(env(),first.deliveryId!,'failed');
 const retry=await claim();expect(retry.resetAlerts).toHaveLength(1);
 await ackDelivery(env(),retry.deliveryId!,'sent');await ingest(event);
 const update=await claim();expect(update.resetAlerts[0].line).toContain('截止更新');
 await ackDelivery(env(),update.deliveryId!,'sent');expect((await preview()).resetAlerts).toEqual([]);
});
it('alarms start, repeat after 24h, then recover once',async()=>{
 const claim=()=>claimNotice({...env(),RESET_NOTICE_PRODUCTS:'claude'},'urgent','telegram');
 const preview=()=>buildNotice({...env(),RESET_NOTICE_PRODUCTS:'claude'},'urgent','telegram');
 await ingest({...event,lane:'failed'});at(22,10);
 const first=await claim();expect(first.alarmAlerts.some(x=>x.key==='reset_lane')).toBe(true);
 await ackDelivery(env(),first.deliveryId!,'sent');
 at(23,9);await ingest({...event,lane:'failed'});expect((await preview()).alarmAlerts.some(x=>x.key==='reset_lane')).toBe(false);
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
 expect((await claimNotice(env(),'reset','telegram',snapshot)).deliveryId).toBeUndefined();
 const update=await claim();expect(update.resetAlerts[0].line).toContain('截止更新');
 await ackDelivery(env(),update.deliveryId!,'sent');
 at(25,13);expect((await preview()).resetAlerts[0].line).toContain('还剩约 23 小时');
 at(26,12);expect((await preview()).resetAlerts).toEqual([]);
});
it('announces a published direct reset once without requiring a deadline',async()=>{
 const published={...event,kind:'direct_reset',product:'grok',lane:'published',useBefore:null,offerId:'grok-1'};
 await ingest(published,{...published,eventId:'old',announcedAt:'2026-12-19T07:59:59Z'});
 const first=await claim();
 expect(first.resetAlerts.map(x=>x.line)).toEqual(['🚨 Grok Bot 额度重置：无截止说明｜Pro、Max、Ultra、Team｜https://x.com/example｜已上架 https://ai-yangmao.com/offer/grok-1']);
 await ackDelivery(env(),first.deliveryId!,'sent');
 await ingest(published);
 expect((await preview()).resetAlerts).toEqual([]);
});
it.each([['pending',16],['unknown',121]] as const)('reclaims %s on Telegram only and rejects late ack',async(status,minutes)=>{
 await ingest(event);
 const first=await claim();
 expect(Object.keys(JSON.parse(String(f.sqlite.prepare('SELECT payload FROM deliveries').get()?.payload)))).toEqual(['resetAlerts']);
 if(status==='unknown')await ackDelivery(env(),first.deliveryId!,'unknown');
 f.sqlite.prepare("INSERT INTO deliveries(id,fingerprint,kind,channel,status,payload,created_at,updated_at) VALUES('f','f','digest','feishu',?,'{}',?,?)").run(status,new Date().toISOString(),new Date().toISOString());
 vi.setSystemTime(Date.now()+minutes*60000);
 const retry=await claim();
 expect(retry.deliveryId).toBeTruthy();expect(retry.deliveryId).not.toBe(first.deliveryId);
 expect((await ackDelivery(env(),first.deliveryId!,'sent')).code).toBe(409);
 expect(f.sqlite.prepare('SELECT announced_notice_at FROM reset_events').get()?.announced_notice_at).toBeNull();
 expect(f.sqlite.prepare("SELECT status FROM deliveries WHERE id='f'").get()?.status).toBe(status);
 await ackDelivery(env(),retry.deliveryId!,'sent');
});
it('starts the grace period on first check and withholds heartbeats on partial rejection',async()=>{
 const alarm=async()=> (await buildNotice({...env(),RESET_NOTICE_PRODUCTS:'claude'},'urgent','telegram')).alarmAlerts.find(a=>a.key==='reset_lane');
 expect(await alarm()).toBeUndefined();
 at(22,11);expect(await alarm()).toBeUndefined();
 at(22,12);expect((await alarm())?.textZh).toContain('Claude');
 await ingest();expect(await alarm()).toBeUndefined();
 const heartbeat=()=>f.sqlite.prepare("SELECT ok_at,last_error FROM reset_heartbeats WHERE product='claude'").get()!;
 const ok=heartbeat().ok_at;
 at(22,16);
 expect(await (await ingest(event,{...event,eventId:'bad',useBefore:'invalid'})).json()).toMatchObject({count:1,rejected:['bad']});
 expect(heartbeat().ok_at).toEqual(ok);expect(heartbeat().last_error).toContain('bad');
 expect((await alarm())?.textZh).toContain('bad');
 expect((await preview()).resetAlerts).toHaveLength(1);
});
it('keeps five-day-old live cards, waits six hours and isolates urgent',async()=>{
 await ingest({...event,announcedAt:'2026-12-17T08:00:00Z',useBefore:'2026-12-23T07:00:00Z'},{...event,eventId:'old',announcedAt:'2026-12-17T08:00:00Z',useBefore:null});
 const n=await claim();expect(n.resetAlerts).toHaveLength(1);
 await ackDelivery(env(),n.deliveryId!,'sent');
 at(22,13);expect((await preview()).resetAlerts).toHaveLength(0);
 at(22,14);expect((await preview()).resetAlerts[0].expiry).toBe(true);
 expect((await buildNotice(env(),'urgent','telegram')).resetAlerts??[]).toEqual([]);
});
it('delivers quiet digests and alarms only after 26 hours without confirmation',async()=>{
 f.sqlite.exec("UPDATE leads SET status='linked'");
 const alarm=async()=> (await buildNotice(env(),'urgent','telegram')).alarmAlerts.map(a=>a.key);
 expect(await alarm()).toContain('digest_missing');
 const digest=await claimNotice(env(),'digest','telegram');expect(digest.deliveryId).toBeTruthy();
 await ackDelivery(env(),digest.deliveryId!,'sent');
 expect((await claimNotice(env(),'digest','telegram')).alreadySent).toBe(true);
 at(23,10);expect(await alarm()).not.toContain('digest_missing');
 at(23,11);expect(await alarm()).toContain('digest_missing');
 expect((await alarm()).some(k=>k.startsWith('health_'))).toBe(false);
});
it('uses configured D1 rows and reports sweep failures in the digest only',async()=>{
 const configured={...env(),CF_ANALYTICS_TOKEN:'fixture',D1_DAILY_READ_LIMIT:'200000000'};
 vi.stubGlobal('fetch',vi.fn(async()=>Response.json({data:{viewer:{accounts:[{d1AnalyticsAdaptiveGroups:[{sum:{rowsRead:127000000,rowsWritten:0}}]}]}}})));
 try{
  f.sqlite.exec("INSERT INTO runs(kind,ok) VALUES('sweep',0)");
  const n=await buildNotice(configured,'digest','telegram');
  expect(n.d1Alert).toBeNull();expect(n.healthSummary).toContain('快速研判');
  expect((await buildNotice({...configured,D1_DAILY_READ_LIMIT:'150000000'},'digest','telegram')).d1Alert).toMatchObject({limit:150000000,custom:true});
  expect((await buildNotice(env(),'urgent','telegram')).alarmAlerts.some(x=>x.key==='health_sweep')).toBe(false);
 }finally{vi.unstubAllGlobals();}
});
it('rejects reset on Feishu and preserves every mark beyond the digest display cap',async()=>{
 const response=await worker.fetch(new Request('https://local.test/api/admin/notify/claim',{method:'POST',headers:{Authorization:'Bearer '+env().ADMIN_TOKEN},body:JSON.stringify({channel:'feishu',kind:'reset'})}),env(),{} as any);
 expect(response.status).toBe(400);
 const {displayOffer}=await import('./fixtures/identity/offer');
 for(let i=0;i<12;i++)f.sqlite.prepare(`INSERT INTO offers(id,platform_id,title,type,modalities,claim_method,requirements,audience,value_text,end_kind,source_tz,review_state,evidence,steps)
 VALUES(?,'vendor','Trial','new','["code"]','signup','["none"]','all','10 USD','unknown','UTC','approved',?,'[]')`).run('o'+i,JSON.stringify(displayOffer().evidence));
 const n=await claimNotice(env(),'digest','telegram');
 expect(n.marks).toHaveLength(12);
 await ackDelivery(env(),n.deliveryId!,'sent');
 expect(f.sqlite.prepare('SELECT count(*) n FROM notifications').get()?.n).toBe(12);
});
it('recovers once when a failed event drops out of reports for 25 hours despite healthy heartbeats',async()=>{
 const selected={...env(),RESET_NOTICE_PRODUCTS:'claude'};
 const urgent=()=>claimNotice(selected,'urgent','telegram');
 await ingest({...event,lane:'failed'});at(22,10);
 const first=await urgent();
 expect(first.alarmAlerts.find(a=>a.key==='reset_lane')?.active).toBe(1);
 await ackDelivery(env(),first.deliveryId!,'sent');
 at(23,9);await ingest(); // Refresh the heartbeat only. The failed event was last seen yesterday at 08:00.
 const recovery=await urgent();
 expect(recovery.alarmAlerts.filter(a=>a.key==='reset_lane')).toEqual([expect.objectContaining({active:0,textZh:expect.stringContaining('已恢复')})]);
 await ackDelivery(env(),recovery.deliveryId!,'sent');
 expect((await urgent()).alarmAlerts.filter(a=>a.key==='reset_lane')).toEqual([]);
});
it('ignores recently failed events outside the selected products',async()=>{
 await ingest({...event,product:'grok',lane:'failed'});at(22,10);
 const n=await buildNotice({...env(),RESET_NOTICE_PRODUCTS:'claude'},'urgent','telegram');
 expect(n.alarmAlerts.filter(a=>a.key==='reset_lane')).toEqual([]);
});

const post='https://x.com/ClaudeDevs/status/2119868704544711108';
const march={...event,eventId:'banked-2119868704544711108-1-1',officialUrl:post,useBefore:'2027-03-09T15:59+08:00'};
const november={...march,eventId:'banked-2119868704544711108-2-1',useBefore:'2026-11-17T15:59+08:00'};
function listing(id:string,end:string|null,platform='anthropic',state='approved',url='https://twitter.com/claudedevs/status/2119868704544711108?s=20'){
 f.sqlite.exec("INSERT OR IGNORE INTO platforms(id,name,type,status,site) VALUES('anthropic','Anthropic','lab','approved','https://claude.com')");
 f.sqlite.prepare(`INSERT INTO offers(id,platform_id,title,type,modalities,claim_method,requirements,audience,value_text,end_kind,claim_end,evidence,steps,review_state)
 VALUES(?,?,?,'perk','["text"]','auto','["net"]','all','重置','date',?,?,'[]',?)`).run(id,platform,id,end,JSON.stringify({url}),state);
}
const stored=()=>f.sqlite.prepare('SELECT lane,offer_id,reason FROM reset_events ORDER BY event_id').all();
it('links only the matching Pacific deadline on an approved same-platform post',async()=>{
 listing('manual','2027-03-08');listing('wrong','2026-11-16','vendor');listing('draft','2026-11-16','anthropic','pending');
 listing('other','2026-11-16','anthropic','approved',post+'0');
 await ingest(march,november);
 expect(stored()).toEqual([{lane:'published',offer_id:'manual',reason:null},{lane:'held',offer_id:null,reason:'待确认'}]);
 expect((await preview()).resetAlerts[0].line).toContain('已上架 https://ai-yangmao.com/offer/manual');
});
it('uses dates to disambiguate listings and leaves missing or unmatched dates alone',async()=>{
 listing('march','2027-03-08');listing('nov','2026-11-16');
 await ingest({...march,lane:'failed'},november,{...march,eventId:'missing',useBefore:null},{...march,eventId:'unmatched',useBefore:event.useBefore});
 expect(stored().map(r=>r.offer_id)).toEqual(['march','nov',null,null]);
});
it('allows a sole listing with one missing date, without changing older batches or published rows',async()=>{
 await ingest(november);
 listing('manual',null);
 await ingest(march,{...march,eventId:'existing',lane:'published',offerId:'existing'});
 expect(stored().map(r=>r.offer_id)).toEqual(['manual',null,'existing']);
});
it('skips the offer lookup for fully published batches',async()=>{
 const queries:string[]=[];f.inject(sql=>queries.push(sql));
 await ingest({...march,lane:'published',offerId:'listed'});
 expect(queries.some(q=>/\boffers\b/i.test(q))).toBe(false);
});

it.each(['headers','body'])('keeps health and digest complete within four seconds when analytics stalls at %s',async phase=>{
 const read=async(path:string,token?:string)=>{
  const response=await worker.fetch(new Request('https://local.test/api/admin/'+path,{headers:{Authorization:'Bearer '+env().ADMIN_TOKEN}}),
   {...env(),CF_ANALYTICS_TOKEN:token},{} as any);
  expect(response.status).toBe(200);
  return response.json() as Promise<Record<string,unknown>>;
 };
 const digest='notify?kind=digest&channel=telegram';
 const health=await read('health'),notice=await read(digest);
 const token='private-analytics-fixture';
 const stalled=vi.fn((_url:string,_init:RequestInit)=>{
  const pending=new Promise<Response>(()=>{});
  return phase==='headers'?pending:{json:()=>pending};
 });
 vi.stubGlobal('fetch',stalled);
 try{
  const start=performance.now();
  const [report,summary]=await Promise.all([read('health',token),read(digest,token)]);
  expect(performance.now()-start).toBeLessThan(4000);
  expect(stalled).toHaveBeenCalledTimes(2);
  for(const [,init] of stalled.mock.calls) expect(init.signal?.aborted).toBe(true);
  expect(report).toEqual({...health,d1Usage:{configured:true,limits:expect.any(Object),error:'D1 analytics timeout'}});
  expect(summary).toEqual(notice);
  expect(JSON.stringify([report,summary])).not.toContain(token);
 }finally{vi.unstubAllGlobals();}
},5000);
