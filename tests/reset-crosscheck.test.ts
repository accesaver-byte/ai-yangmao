import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {identityDb} from './fixtures/identity/db';
import {compareResets,parsePeer,hour,type ResetEvent} from '../src/shared/reset-crosscheck';
import {AIHOT_RESET_PROFILES,type AiHotResetProduct} from '../src/shared/aihot-reset';
import {crosscheckResets} from '../src/worker/reset-crosscheck';
import {noticeAlarms} from '../src/worker/notice-alarms';
import {claimNotice,ackDelivery} from '../src/worker/admin';
import {prepareAiHotReset} from '../src/worker/aihot-resets';
import {withIdentityQueryBudget} from '../src/worker/identity/budget';
import {runScheduled,CRON} from '../src/worker/feishu';
import {enrichPage,refreshEvents,fetchPeer,peerRequest} from '../src/shared/reset-crosscheck';
import {resetEvidence} from '../src/shared/reset-evidence';
import worker from '../src/worker/index';

const at=Date.parse('2026-12-27T07:30:00Z'),now=new Date(at+2*hour);
const id=String((BigInt(at)-1288834974657n)<<22n);
const jsonUrl='https://feed.example/events',rssUrl='https://feed.example/rss';
const products={'ChatGPT & Codex':'codex','Grok Bot':'grok','Claude':'claude','Google Antigravity':'antigravity'} as const;
const rssConfig={format:'rss' as const,products};
const rss=(label='Automatic reset',time=at)=>`<rss><channel><item><category>ChatGPT &amp; Codex</category><title>ChatGPT &amp; Codex: ${label}</title><pubDate>${new Date(time).toUTCString()}</pubDate></item></channel></rss>`;
let f:ReturnType<typeof identityDb>;
const env=()=>({DB:f.db,ASSETS:{} as Fetcher,ADMIN_TOKEN:'test-admin-key-1234',IDENTITY_MODE:'enforce',IDENTITY_CANARY_PLATFORMS:'*'} as const);
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(now);f=identityDb();});
afterEach(()=>{f.sqlite.close();vi.unstubAllGlobals();vi.useRealTimers();});
const add=(url:string,config:object)=>f.sqlite.prepare("INSERT INTO sources(id,url,config,tier,kind) VALUES(?,?,?,'lead','reset_peer')").run(url===rssUrl?'b':'a',url,JSON.stringify(config));
function setup(product:AiHotResetProduct='codex',body='Global reset for everyone!',manual=false){
 const p=AIHOT_RESET_PROFILES[product],author=p.handles[0],url='https://x.com/'+author+'/status/'+id;
 f.sqlite.prepare("INSERT INTO platforms(id,name,type,status,site,staff_handles,x_handles) VALUES(?,?,'lab','approved','https://vendor.example',?,?)")
  .run(p.platformId,p.label,JSON.stringify(['@'+author]),JSON.stringify(['codex','antigravity'].includes(product)?[]:['@'+author]));
 f.sqlite.prepare("INSERT INTO sources(id,kind,url,tier,auto_publish) VALUES(?,'aihot',?,'lead',1)").run(p.source,p.url);
 add(jsonUrl,{format:'json',product});
 const get=vi.fn(async (u:string)=>{
  if(u===rssUrl)return new Response(rss('Automatic reset',at-5*60000));
  if(u===jsonUrl)return Response.json({data:[{id,announced_at:new Date(at).toISOString(),reset_type:manual?'banked':'regular',text:'Untrusted',source:{type:'x_post',url,author}}]});
  return body?Response.json({url,author_url:'https://x.com/'+author,html:`<blockquote class="twitter-tweet"><p>${body}</p><a href="${url}">December 27, 2026</a></blockquote>`}):new Response('',{status:503});
 });
 vi.stubGlobal('fetch',get);
 return get;
}
async function resume(product='codex'){
 const request=async(path:string,method='GET')=>{
  const token='local-ingest-token-123';
  const r=await worker.fetch(new Request('https://local.test/api/ingest/aihot-resets/'+path,
   {method,headers:{Authorization:'Bearer '+token}}),{...env(),INGEST_TOKEN:token},{} as any);
  if(!r.ok)throw Error(await r.text());
  return await r.json() as any;
 };
 const {candidates}=await request('pending?product='+product);
 for(const {candidateId} of candidates){
  for(let i=0;i<12;i++){
   const receipt=await request(candidateId+'/advance','POST');
   if(receipt.outcome==='published')break;
   expect(receipt.outcome).not.toBe('manual');
  }
 }
}
async function collect(product='codex'){
 await crosscheckResets(env(),now);
 await resume(product);
}
const alerts=async(date=now)=>(await noticeAlarms(env(),date)).alarmAlerts.filter(a=>/^reset_(mismatch|peer)/.test(a.key));
it.each(['codex','claude','antigravity','grok'] as const)('recovers %s with real identity approval and restores after durable notice',async product=>{
 setup(product);
 await collect(product);
 expect(f.sqlite.prepare('SELECT review_state FROM offers').all()).toEqual([{review_state:'approved'}]);
 const first=await claimNotice(env(),'urgent','telegram');
 expect(first.alarmAlerts?.find(a=>a.key.startsWith('reset_mismatch'))?.textZh).toContain('已自动补上');
 await ackDelivery(env(),first.deliveryId!,'sent');
 await crosscheckResets(env(),now);
 const restored=await claimNotice(env(),'urgent','telegram');
 expect(restored.alarmAlerts?.find(a=>a.key.startsWith('reset_mismatch'))?.active).toBe(0);
 await ackDelivery(env(),restored.deliveryId!,'sent');
 expect(await alerts()).toEqual([]);
 const raw=JSON.parse(String(f.sqlite.prepare('SELECT raw_candidate_json FROM intake_candidates').get()!.raw_candidate_json)).candidate;
 const {sourceFetch,sourceText}=raw;
 const postId=sourceFetch.originalUrl.split('/').at(-1);
 const late=await prepareAiHotReset(env(),{url:sourceFetch.originalUrl,sourceFetch,sourceText,product,capturedAt:now.toISOString(),
  aihotEvent:{id:'late',type:'direct_reset',status:'confirmed',title:'额度重置',createdAt:new Date(at).toISOString(),posts:[{id:postId,url:sourceFetch.originalUrl,originalText:'Global reset for everyone!'}]}});
 expect(late.outcome).toBe('published');
 expect(f.sqlite.prepare('SELECT count(*) n FROM offers').get()?.n).toBe(1);
});
it('joins the linkless record to the official post even with different publication minutes',async()=>{
 const get=setup();add(rssUrl,rssConfig);
 await collect();
 expect(get).toHaveBeenCalledTimes(3);
 expect(await alerts()).toHaveLength(1);
 expect(f.sqlite.prepare('SELECT count(*) n FROM offers').get()?.n).toBe(1);
});
it.each(['','2x usage','No global reset today','Reset your password','We cancelled this reset','The reset has been delayed'])('only alerts for unavailable or inconclusive original %s',async body=>{
 setup('codex',body);
 await crosscheckResets(env(),now);
 expect(f.sqlite.prepare('SELECT count(*) n FROM intake_candidates').get()?.n).toBe(0);
 const first=await claimNotice(env(),'urgent','telegram');
 expect(first.alarmAlerts?.filter(a=>a.key.startsWith('reset_mismatch'))).toHaveLength(1);
 await ackDelivery(env(),first.deliveryId!,'sent');
 expect(await alerts(new Date(+now+25*hour))).toEqual([]);
});
it('keeps two independent rounds separate and consumes the closest published post once',()=>{
 const event:ResetEvent={product:'codex',at,credit:false,url:null};
 const offer=(t:number)=>({platformId:'openai',tags:['reset'],publishedAt:new Date(t).toISOString(),evidence:{url:''},id:String(t)});
 const t=at+25*hour;
 const second={...event,at:at+23*hour};
 const rows=compareResets([[event,second]],[offer(at+12*hour)],t);
 expect(rows.map(x=>!!x.offerId)).toEqual([false,true]);
 expect(compareResets([[event,second]],[offer(at),offer(second.at)],t).every(x=>x.offerId)).toBe(true);
 expect(compareResets([[event]],[offer(at-hour),offer(at),offer(at+hour)],t)).toEqual([{event,offerId:String(at)}]);
 expect(compareResets([[event]],[],at+hour-1)).toEqual([]);
 expect(compareResets([[event]],[],at+72*hour+1)).toEqual([]);
 expect(parsePeer(rss('2x usage'),rssConfig)).toEqual([]);
 expect(parsePeer(rss('Reset to claim'),rssConfig)[0].credit).toBe(true);
});
it('keeps a missing event through empty or broken responses and warns after 48h only',async()=>{
 add(rssUrl,rssConfig);
 const get=vi.fn().mockResolvedValueOnce(new Response(rss())).mockResolvedValueOnce(new Response('<rss><channel/></rss>')).mockImplementation(async()=>new Response('bad'));
 vi.stubGlobal('fetch',get);
 const run=async(h:number)=>{const date=new Date(at+h*hour);await crosscheckResets(env(),date);return alerts(date);};
 expect(await run(0)).toHaveLength(0);
 expect(await alerts(new Date(at+hour))).toHaveLength(1);
 expect(await run(1)).toHaveLength(1);
 expect(await run(48)).toHaveLength(1);
 expect(await run(49)).toHaveLength(2);
 get.mockResolvedValueOnce(new Response(rss()));
 expect(await run(50)).toHaveLength(1);
 expect(()=>parsePeer('{"data":[]}',{format:'json',product:'codex'})).toThrow();
});
it('restricts configuration to admins and excludes peers from coverage and ingestion',async()=>{
 const request=(path:string,token:string,body?:object)=>worker.fetch(new Request('https://local.test/api/'+path,{method:body?'POST':'GET',headers:{Authorization:'Bearer '+token},body:JSON.stringify(body)}),
 {...env(),REVIEWER_TOKENS:'editor:review-key-test-123',INGEST_TOKEN:'test-ingest-key-123'},{} as any);
 const data={kind:'reset_peer',url:rssUrl,config:rssConfig};
 expect((await request('admin/sources','review-key-test-123',data)).status).toBe(403);
 expect((await request('admin/sources',env().ADMIN_TOKEN,{...data,tier:'official'})).status).toBe(400);
 expect((await request('admin/sources',env().ADMIN_TOKEN,data)).status).toBe(201);
 for(const path of ['coverage','ingest/sources']){
  const response=await request(path,'test-ingest-key-123');
  expect(response.status).toBe(200);expect(await response.text()).not.toMatch(/feed\.example|reset_peer/);
 }
});
it('does not warn for a matched round when an announcement has two progress posts',async()=>{
 const data=['Day 5/ Global reset','Reset in progress','Reset has landed'].map((text,i)=>({text,reset_type:'regular',announced_at:new Date(at+i*60000).toISOString()}));
 const feed=parsePeer(JSON.stringify({data}),{format:'json',product:'codex'});
 expect(feed).toHaveLength(1);
 expect(compareResets([feed],[{platformId:'openai',id:'published',publishedAt:new Date(at+hour).toISOString(),tags:['reset'],evidence:{url:''}}],+now)[0].offerId).toBe('published');
});
it('sends only one incident when the second record supplies the link later',async()=>{
 add(rssUrl,rssConfig);
 vi.stubGlobal('fetch',async()=>new Response(rss('Automatic reset',at-5*60000)));
 await crosscheckResets(env(),now);
 const first=await claimNotice(env(),'urgent','telegram');
 expect(first.alarmAlerts?.filter(a=>a.key==='reset_mismatch')).toHaveLength(1);
 await ackDelivery(env(),first.deliveryId!,'sent');
 setup();
 await collect();
 expect(await alerts()).toEqual([expect.objectContaining({key:'reset_mismatch',active:0})]);
});
it('rejects mismatched original IDs and refuses disabled peer retries',async()=>{
 const get=setup();
 get.mockImplementation(async u=>u===jsonUrl?Response.json({data:[{reset_type:'regular',announced_at:new Date(at).toISOString(),source:{type:'x_post',url:'https://x.com/thsottiaux/status/'+id}}]}):Response.json({url:'https://x.com/thsottiaux/status/123'}));
 await crosscheckResets(env(),now);
 expect(await alerts()).toHaveLength(1);
 f.sqlite.exec("UPDATE sources SET enabled=0 WHERE kind='reset_peer'");
 await crosscheckResets(env(),now);
 expect(get).toHaveBeenCalledTimes(2);
 expect(f.sqlite.prepare('SELECT count(*) n FROM offers').get()?.n).toBe(0);
});
it('does not send another source failure after 24 hours and restores on a valid response',async()=>{
 add(rssUrl,rssConfig);vi.stubGlobal('fetch',async()=>new Response('broken'));
 await crosscheckResets(env(),new Date(+now-48*hour));
 await crosscheckResets(env(),now);
 const first=await claimNotice(env(),'urgent','telegram');
 expect(first.alarmAlerts?.filter(a=>a.textZh.includes('对账来源读不到'))).toHaveLength(1);
 await ackDelivery(env(),first.deliveryId!,'sent');
 expect(await alerts(new Date(+now+25*hour))).toEqual([]);
 vi.stubGlobal('fetch',async()=>new Response(rss('2x usage')));
 await crosscheckResets(env(),now);
 expect(await alerts()).toEqual([expect.objectContaining({active:0})]);
});
it('keeps credit templates and holds a later announcement across Pacific midnight',async()=>{
 setup('codex','Giving everyone a banked reset!',true);
 await collect();
 expect(f.sqlite.prepare('SELECT title FROM offers').get()?.title).toContain('重置卡');
 const later=at+hour;
 const url='https://x.com/thsottiaux/status/'+String((BigInt(later)-1288834974657n)<<22n);
 const sourceText='@thsottiaux\n'+new Date(later).toISOString()+'\nGlobal reset for everyone!';
 const {sha256}=await import('../src/shared/identity/normalize');
 const contentHash=await sha256(sourceText);
 f.sqlite.prepare("INSERT INTO leads(origin,url) VALUES('aihot',?)").run(url);
 const late=await prepareAiHotReset(env(),{url,sourceText,capturedAt:now.toISOString(),sourceFetch:{originalUrl:url,finalUrl:url,
  fetchedUrl:'https://publish.x.com/oembed?url='+encodeURIComponent(url),sourceVerified:true,method:'first_party_embed',contentHash,truncated:false}});
 expect(late.outcome).toBe('manual');
 expect(f.sqlite.prepare('SELECT count(*) n FROM offers').get()?.n).toBe(1);
});
it('never treats the same post announcing a later day as a match and ignores withdrawn listings',()=>{
 const url='https://x.com/thsottiaux/status/'+id;
 const event:ResetEvent={product:'codex',at,credit:false,url};
 const offer={id:'approved',claimStart:'2026-12-27',platformId:'openai',tags:['reset'],evidence:{url:url+'?ref=other'},publishedAt:new Date(at+15*hour).toISOString()};
 const rows=compareResets([[event,{...event,at:at+15*hour,url:null}]],[offer],at+17*hour);
 expect(rows.map(x=>x.offerId)).toEqual([undefined,'approved']);
 expect(compareResets([[event]],[{...offer,claimStart:'2026-12-26',withdrawnAt:now.toISOString()}],+now)[0].offerId).toBeUndefined();
});
it('stays silent when an approved reset already exists and flags only the absent product',async()=>{
 setup();
 await collect();
 f.sqlite.exec("UPDATE sources SET config=json_remove(config,'$.events') WHERE kind='reset_peer'");
 await crosscheckResets(env(),now);
 expect(await alerts()).toEqual([]);
 add(rssUrl,rssConfig);
 vi.stubGlobal('fetch',async (url:string)=>url===rssUrl?new Response(rss().replaceAll('ChatGPT &amp; Codex','Claude')):new Response('unavailable',{status:503}));
 await crosscheckResets(env(),now);
 const missing=await alerts();
 expect(missing).toHaveLength(1);expect(missing[0].textZh).toContain('Claude');
});
it.each([1,2])('prepares one candidate within the scheduled budget for %i feeds and resumes via the pending API',async n=>{
 const get=setup();
 if(n===2)add(rssUrl,rssConfig);
 const read=get.getMockImplementation()!;
 get.mockImplementation(async u=>u.startsWith('https://api.github.com/')?new Response(null,{status:204}):read(u));
 let count=0;
 f.inject(()=>{count++;});
 await runScheduled(CRON.leads,{...env(),GH_DISPATCH_TOKEN:'local-test',DB:withIdentityQueryBudget(f.db,50)},now);
 f.inject();
 expect(count).toBe(36+n);
 expect(count).toBeLessThanOrEqual(50);
 expect(f.sqlite.prepare('SELECT state FROM intake_candidates').all()).toEqual([{state:'deferred'}]);
 expect(f.sqlite.prepare('SELECT count(*) n FROM offers').get()?.n).toBe(0);
 await resume();
 expect(f.sqlite.prepare('SELECT review_state FROM offers').get()?.review_state).toBe('approved');
});
const event=(time:number):ResetEvent=>({at:time,product:'codex',url:null,credit:false});
const listing=(time:number,claimStart:string|null=null)=>({id:String(time),platformId:'openai',publishedAt:new Date(time).toISOString(),claimStart,tags:['reset'],evidence:{url:''}});
it('moves a nearer assignment to maximize coverage and minimizes total distance among full matches',()=>{
 const events=[event(at),event(at+11*hour)],early=listing(at-10*hour),middle=listing(at+hour);
 const compare=(offers:ReturnType<typeof listing>[])=>compareResets([events],offers,at+13*hour).map(r=>r.offerId);
 expect(compare([middle,early])).toEqual([early.id,middle.id]);
 const late=listing(at+10*hour);
 expect(compare([late,middle,early])).toEqual([middle.id,late.id]);
 const preview=listing(at-23*hour,'2026-12-26');
 expect(compare([middle,preview])).toEqual([preview.id,middle.id]);
 expect(compare([listing(at,'2026-12-27')])[0]).toBeUndefined();
});
it('merges only close or same-day shared posts in a feed, and pairs feeds one to one',()=>{
 const url='https://x.com/thsottiaux/status/'+id;
 const rows=(...feeds:ResetEvent[][])=>compareResets(feeds,[],at+30*hour);
 expect(rows([event(at),event(at+120000)])).toHaveLength(1);
 expect(rows([event(at),event(at+120001)])).toHaveLength(2);
 expect(rows([{...event(at),url},{...event(at+hour),url}])).toHaveLength(2);
 expect(rows([{...event(at-hour),url},{...event(at),url}])).toHaveLength(1);
 expect(rows([event(at),event(at+6*hour)],[event(at+5*hour)]).map(r=>!!r.event.both)).toEqual([false,true]);
 expect(rows([event(at)],[{...event(at),credit:true}])).toHaveLength(2);
});
it('replaces covered cache including withdrawals, preserves earlier history and a corrected incident',()=>{
 const old=[event(at-hour),{...event(at),detected:true},event(at+hour)];
 const refreshed=refreshEvents(old,[event(at+60000)],at,+now);
 expect(refreshed).toHaveLength(2);
 expect(refreshed[1]).toMatchObject({detected:true,incidentAt:at,at:at+60000});
 const unknown=new Set<string>();
 parsePeer(rss().replace('</channel>','<item><category>Example product</category><title>Other</title><pubDate>'+now.toUTCString()+'</pubDate></item></channel>'),rssConfig,unknown);
 expect([...unknown]).toEqual(['Example product']);
});
it('only reads one same-host page and limits official links to the exact section',async()=>{
 const url='https://feed.example/log',post='https://x.com/thsottiaux/status/'+id;
 const a={...event(at),link:url+'#test-2026-12-01'},b={...event(at+hour),link:url+'#test-2026-12-02-1'};
 const get=vi.fn(async()=>new Response(`<div id="test-2026-12-01">${post} https://x.com/bot/status/7</div><div id="test-2026-12-02-1">${post}1</div><div id="test-2026-12-03">${post}2</div>`));
 vi.stubGlobal('fetch',get);
 await enrichPage([{url:rssUrl,events:[a,b]}],[a,b]);
 expect(get).toHaveBeenCalledTimes(1);
 expect(a.urls).toEqual([post]);expect(b.urls).toEqual([post+'1']);
 const wrong={...a,link:'https://other.example/log#test-2026-12-01'};
 await enrichPage([{url:rssUrl,events:[wrong]}],[wrong]);
 expect(get).toHaveBeenCalledTimes(1);
 get.mockImplementation(async()=>new Response('x'.repeat(2*1024*1024+1)));
 const large={...a,urls:undefined};
 await enrichPage([{url:rssUrl,events:[large]}],[large]);
 expect(large.urls).toBeUndefined();
});
it.each(['Everything is at full capacity again.','The queue cleared and it went through.','Finished!'])('accepts a verified completion only with corroboration: %s',async body=>{
 setup('codex',body);
 add(rssUrl,rssConfig);
 await collect();
 expect(f.sqlite.prepare('SELECT review_state FROM offers').get()?.review_state).toBe('approved');
});
it.each(['A reset went live without extra cost. Catch you tomorrow!','Only joking! This is our reset day.','Reset delivered. Another reset will arrive tomorrow.'])('keeps a current reset despite incidental language: %s',async body=>{
 setup('codex',body);await collect();
 expect(f.sqlite.prepare('SELECT claim_start FROM offers').get()?.claim_start).toBe('2026-12-26');
});
it('publishes from an RSS section, preserving post time and using the event day',async()=>{
 setup('grok');
 f.sqlite.exec("DELETE FROM sources WHERE kind='reset_peer'");
 add(rssUrl,rssConfig);
 const page='https://feed.example/calendar',url='https://x.com/bot/status/'+id;
 const get=vi.fn(async (u:string)=>{
  if(u===rssUrl)return new Response(rss('Automatic reset',at+23*hour).replaceAll('ChatGPT &amp; Codex','Grok Bot').replace('<item>',`<item><link>${page}#example-2026-12-02</link>`));
  if(u===page)return new Response(`<article id="example-2026-12-02"><a href="${url}">post</a></article>`);
  return Response.json({url,author_url:'https://x.com/bot',html:`<blockquote class="twitter-tweet"><p>Our reset starts tomorrow.</p><a href="${url}">December 27, 2026</a></blockquote>`});
 });
 vi.stubGlobal('fetch',get);
 const later=new Date(at+25*hour);vi.setSystemTime(later);
 await crosscheckResets(env(),later);
 await resume('grok');
 expect(f.sqlite.prepare('SELECT claim_start,claim_end,published_at FROM offers').get()).toEqual({claim_start:'2026-12-27',claim_end:'2026-12-27',published_at:new Date(at).toISOString()});
});
it('prefers the current explicit reset and rejects posts outside the evidence window',async()=>{
 const post=(t:number)=>'https://x.com/thsottiaux/status/'+String((BigInt(t)-1288834974657n)<<22n);
 const get=vi.fn(async (u:string)=>{
  const url=new URL(u).searchParams.get('url')!;
  return Response.json({url,author_url:'https://x.com/thsottiaux',html:`<blockquote class="twitter-tweet"><p>${url===post(at)?'All set!':'Reset delivered today.'}</p><a href="${url}">December 27, 2026</a></blockquote>`});
 });
 vi.stubGlobal('fetch',get);
 const result=await resetEvidence({...event(at),both:true,urls:[post(at),post(at-hour),post(at-37*hour),post(at+13*hour)]},now);
 expect(get).toHaveBeenCalledTimes(2);expect(result).toMatchObject({input:{url:post(at-hour)}});
});
it('distinguishes a separate model access perk from restrictions on the reset itself',async()=>{
 setup('antigravity','We reset quotas for all users! Pro subscribers get access to new models.');
 await collect('antigravity');
 expect(f.sqlite.prepare('SELECT review_state FROM offers').get()?.review_state).toBe('approved');
});
it('rotates two missing rounds, never preparing both in the same run',async()=>{
 const get=setup();
 const records=[at,at-25*hour].map(t=>{
  const id=String((BigInt(t)-1288834974657n)<<22n);
  return {id,announced_at:new Date(t).toISOString(),reset_type:'regular',source:{type:'x_post',url:'https://x.com/thsottiaux/status/'+id}};
 });
 get.mockImplementation(async u=>{
  if(u===jsonUrl)return Response.json({data:records});
  const url=new URL(u).searchParams.get('url')!;
  return Response.json({url,author_url:'https://x.com/thsottiaux',html:`<blockquote class="twitter-tweet"><p>Our reset is complete.</p><a href="${url}">December 27, 2026</a></blockquote>`});
 });
 await crosscheckResets(env(),now);
 expect(f.sqlite.prepare('SELECT count(*) n FROM intake_candidates').get()?.n).toBe(1);
 expect(await alerts()).toHaveLength(2);
 await crosscheckResets(env(),new Date(+now+hour));
 expect(f.sqlite.prepare('SELECT count(*) n FROM intake_candidates').get()?.n).toBe(2);
});
it('holds a reset explicitly limited to unmapped paid tiers',async()=>{
 setup('antigravity','Usage reset for Pro users only.');await collect('antigravity');
 expect(f.sqlite.prepare('SELECT count(*) n FROM offers').get()?.n).toBe(0);
 expect(await alerts()).toHaveLength(1);
});

it('uses manual redirects supported by the Workers runtime',()=>{
 expect(peerRequest().redirect).toBe('manual');
});
function redirectWithBody(body:string){
 const get=vi.fn(async()=>new Response(body,{status:302,headers:{Location:'https://redirect.example/elsewhere'}}));
 vi.stubGlobal('fetch',get);
 return get;
}
it('rejects a redirected feed even if its body parses',async()=>{
 const get=redirectWithBody(rss());
 await expect(fetchPeer({url:rssUrl,config:rssConfig})).rejects.toThrow();
 expect(get).toHaveBeenCalledExactlyOnceWith(rssUrl,expect.objectContaining({redirect:'manual'}));
});
it('does not take official links from a redirected supplementary page',async()=>{
 const page='https://feed.example/calendar';
 const e:ResetEvent={...event(at),link:page+'#sample-2026-12-01'};
 const get=redirectWithBody(`<div id="sample-2026-12-01">https://x.com/thsottiaux/status/${id}</div>`);
 await enrichPage([{url:rssUrl,events:[e]}],[e]);
 expect(e.urls).toBeUndefined();
 expect(get).toHaveBeenCalledExactlyOnceWith(page,expect.objectContaining({redirect:'manual'}));
});
it('does not accept even a matching embed returned with a redirect',async()=>{
 const url='https://x.com/thsottiaux/status/'+id;
 const get=redirectWithBody(JSON.stringify({url,author_url:'https://x.com/thsottiaux',html:`<blockquote class="twitter-tweet"><p>Quota reset is complete.</p><a href="${url}">December 27, 2026</a></blockquote>`}));
 expect(await resetEvidence({...event(at),url},now)).toHaveProperty('reason');
 expect(get).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('https://publish.x.com/oembed?'),expect.objectContaining({redirect:'manual'}));
});
it.each([
 ['Use it by January 8.','2027-01-08','1 月 8 日前使用'],
 ['Apply it by January 8. Use it before Jan 8.','2027-01-08','1 月 8 日前使用'],
 ['','2026-12-26','12 月 26 日'],
 ['Use it by January 5. Apply it by January 8.','2026-12-26','12 月 26 日'],
])('uses only a unique official deadline for a recovered Claude card: %s',async (terms,end,label)=>{
 setup('claude','Your free reset is available. '+terms,true);
 await collect('claude');
 expect(f.sqlite.prepare('SELECT title,claim_start,claim_end,review_state FROM offers').get()).toEqual({
  title:`Claude 免费重置卡发放（${label}）`,claim_start:'2026-12-26',claim_end:end,review_state:'approved',
 });
});
