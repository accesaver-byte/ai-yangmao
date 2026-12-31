import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {identityDb} from './fixtures/identity/db';
import {withIdentityQueryBudget} from '../src/worker/identity/budget';
import {prepareAiHotReset,advanceAiHotReset} from '../src/worker/aihot-resets';
import {aiHotEventSchema,buildAiHotReset,type AiHotResetInput} from '../src/shared/aihot-reset';
import {liveStatus} from '../src/shared/lifecycle';
import {sha256} from '../src/shared/identity/normalize';
import {recordResets} from '../src/worker/reset-notices';
import {publishAiHotResets} from '../pipeline/aihot-resets';
import {api,fetchPage} from '../pipeline/lib';
import type {Source} from '../pipeline/collectors';
vi.mock('../pipeline/lib',async original=>({...await original<any>(),api:vi.fn(),fetchPage:vi.fn()}));

// Synthetic event. The complete second announcement is the only quotable evidence.
const id=(at:string)=>String((BigInt(Date.parse(at))-1288834974657n)<<22n);
const mainAt='2026-12-31T04:10:00.000Z', replyAt='2026-12-31T05:35:00.000Z';
const url=(at:string)=>'https://x.com/thsottiaux/status/'+id(at);
const prefix='The December launch has been busy. Thanks to everyone who has been testing all the changes we shipped. Here is what we have planned for the last day of the year.';
const full=prefix+' We already scheduled another reset. See you tomorrow.';
const quote='Tomorrow = Reset',through='2027-01-01T08:00:00.000Z';
const page=async(at:string,body:string,truncated=false)=>{
 const link=url(at),sourceText='@thsottiaux\n'+at+'\n'+body;
 return {url:link,sourceText,sourceFetch:{originalUrl:link,finalUrl:link,
  fetchedUrl:'https://publish.x.com/oembed?'+new URLSearchParams({url:link,omit_script:'1',dnt:'true'}),
  method:'first_party_embed' as const,sourceVerified:true,truncated,contentHash:await sha256(sourceText)}};
};
const fixture=async():Promise<AiHotResetInput>=>({
 ...await page(replyAt,quote),capturedAt:'2026-12-31T06:00:00.000Z',leadUrl:url(mainAt),
 supportingPosts:[await page(mainAt,prefix+'…',true)],
 aihotEvent:aiHotEventSchema.parse({
  id:'reset-'+id(mainAt)+'-1-1',type:'direct_reset',status:'announced',title:'预告将重置额度',createdAt:mainAt,
  presentation:{kindExplicit:true,timeInferred:false,formUnclear:false},
  schedule:{precision:'date',from:'2026-12-31T08:00:00.000Z',through},
  posts:[
   {id:id(replyAt),url:url(replyAt),stage:'预告',action:'announce',fullOriginalText:'@reader '+quote,originalText:'@reader '+quote,
    fullText:'@reader 明天 = 重置',context:[{author:'reader',relation:'reply',id:id('2026-12-31T04:30:00Z')},
     {author:'thsottiaux',id:id(mainAt),relation:'reply',originalText:full,text:'明天重置'}]},
   {id:id(mainAt),url:url(mainAt),stage:'预告',action:'announce',originalText:'We already scheduled another reset. See you tomorrow.',fullOriginalText:full,fullText:'已安排另一次重置，明天见。'},
  ]}),
});
let f:ReturnType<typeof identityDb>;
const env=()=>({DB:withIdentityQueryBudget(f.db),IDENTITY_MODE:'enforce',IDENTITY_CANARY_PLATFORMS:'openai'} as any);
beforeEach(()=>{
 f=identityDb();
 f.sqlite.exec(`INSERT INTO platforms(id,name,type,status,site,staff_handles) VALUES('openai','OpenAI','lab','approved','https://openai.com','["@thsottiaux"]');
 INSERT INTO sources(id,kind,url,tier,enabled,auto_publish) VALUES('aihot-resets','aihot','https://aihot.news/api/v1/codex-resets','lead',1,1);
 UPDATE leads SET origin='aihot',url='${url(mainAt)}',status='new' WHERE id=1;`);
});
afterEach(()=>{vi.resetAllMocks();f.sqlite.close();});
async function publish(p:AiHotResetInput){
 let r=await prepareAiHotReset(env(),p);
 for(let i=0;i<12&&r.candidateId&&r.outcome!=='published'&&r.outcome!=='manual';i++)r=await advanceAiHotReset(env(),r.candidateId);
 expect(r.outcome).toBe('published');
 return r.offerId!;
}
it('binds a complete same-thread announcement to the original timestamp without quoting truncated content',async()=>{
 const p=await fixture(),offer=buildAiHotReset(p);
 expect(offer).toMatchObject({claimStart:'2026-12-31',claimEnd:'2026-12-31',publishedAt:mainAt,
  evidence:{url:p.url,landsBy:through,excerpts:{benefit:quote}},requirements:['net'],audience:'unclear'});
 expect(liveStatus({...offer,reviewState:'approved',lastVerifiedAt:null},new Date('2026-12-31T12:00:00Z'))).toBe('upcoming');
 expect(liveStatus({...offer,reviewState:'approved',lastVerifiedAt:null},new Date(through))).toBe('ended');
 const key=await publish(p);
 expect(await publish(p)).toBe(key);
 expect(f.sqlite.prepare('SELECT status,offer_id FROM leads WHERE id=1').get()).toEqual({status:'linked',offer_id:key});
 expect(f.sqlite.prepare('SELECT count(*) n FROM offers').get()).toEqual({n:1});
});
it('uses the collector and persists both first-party reads when the reset sentence is past the oEmbed cut',async()=>{
 const p=await fixture();
 const src={id:'aihot-resets',kind:'aihot',url:'https://aihot.news/api/v1/codex-resets',autoPublish:true} as Source;
 vi.mocked(fetchPage).mockImplementation(async link=>{
  const found=[p,...p.supportingPosts!].find(s=>s.url===link)!;
  const proof=found.sourceFetch;
  return {text:found.sourceText,via:'direct',originalUrl:link,finalUrl:link,fetchedUrl:proof.fetchedUrl,fetchMethod:proof.method,sourceVerified:true,truncated:proof.truncated};
 });
 vi.mocked(api).mockImplementation(async(path,body)=>{
  if(path.endsWith('/pending'))return {candidates:[]};
  if(path==='/aihot-resets')return prepareAiHotReset(env(),body as AiHotResetInput);
  return advanceAiHotReset(env(),path.split('/')[2]);
 });
 const r=await publishAiHotResets(src,[{origin:'aihot',url:p.leadUrl!,aihotEvent:p.aihotEvent}],{dry:false,log:()=>{}});
 expect(r).toMatchObject({published:1,failed:0,manual:0,events:[{officialUrl:p.url,lane:'published'}]});
 expect(f.sqlite.prepare("SELECT published_at, evidence->>'$.excerpts.benefit' quote FROM offers").get()).toEqual({published_at:mainAt,quote});
});
it('rejects missing, tampered, cross-thread, uncertain, ineligible and misdated evidence',async()=>{
 const original=await fixture();
 for(const change of [
  (p:AiHotResetInput)=>{delete p.supportingPosts;},(p:AiHotResetInput)=>{delete p.leadUrl;},
  (p:AiHotResetInput)=>{p.supportingPosts![0].sourceText+='changed';},
  (p:AiHotResetInput)=>{p.supportingPosts![0].sourceFetch.contentHash='0'.repeat(64);},
  (p:AiHotResetInput)=>{p.supportingPosts![0].sourceFetch.fetchedUrl='https://example.org/oembed';},
  (p:AiHotResetInput)=>{p.aihotEvent!.posts[0].context![0].author='someone_else';},
  (p:AiHotResetInput)=>{p.aihotEvent!.posts[0].context![1].id='1';},
  (p:AiHotResetInput)=>{p.aihotEvent!.posts[0].stage='进展';},
  (p:AiHotResetInput)=>{p.aihotEvent!.posts[1].fullOriginalText=full+' Reset cancelled.';},
  (p:AiHotResetInput)=>{p.aihotEvent!.posts[1].fullOriginalText=full+' For Pro subscribers only.';},
  (p:AiHotResetInput)=>{p.aihotEvent!.posts[0].fullText='可能会重置';},
  (p:AiHotResetInput)=>{p.aihotEvent!.posts[0].fullText='仅限受影响团队，明天重置';},
  (p:AiHotResetInput)=>{p.aihotEvent!.confirmedAt='2026-12-25T09:00:00Z';},
  (p:AiHotResetInput)=>{p.aihotEvent!.posts[1].fullOriginalText=p.aihotEvent!.posts[0].context![1].originalText=full+' Free users will not get it.';},
  (p:AiHotResetInput)=>{p.aihotEvent!.posts[1].fullOriginalText=p.aihotEvent!.posts[0].context![1].originalText=full+' Limited to invited teams.';},
  (p:AiHotResetInput)=>{p.aihotEvent!.presentation!.timeInferred=true;},
  (p:AiHotResetInput)=>{p.aihotEvent!.schedule!.from='2026-12-30T08:00:00Z';},
  (p:AiHotResetInput)=>{p.aihotEvent!.schedule!.through='2027-01-02T08:00:00Z';},
  (p:AiHotResetInput)=>{p.aihotEvent!.type='reset_credit';},
  (p:AiHotResetInput)=>{p.aihotEvent!.scope='Pro';},
  (p:AiHotResetInput)=>{p.aihotEvent!.posts[0].fullOriginalText='@reader Tomorrow = Reset?';},
 ]){
  const p=structuredClone(original);change(p);
  await expect(prepareAiHotReset(env(),p),String(change)).rejects.toThrow();
 }
 expect(f.sqlite.prepare('SELECT count(*) n FROM intake_candidates').get()).toEqual({n:0});
});
it('removes only the live announcement marker on matching confirmation and refreshes public views once',async()=>{
 const p=await fixture(),key=await publish(p);
 const record=()=>f.sqlite.prepare("SELECT * FROM offers WHERE id=?").get(key)!;
 const generation=()=>Number(f.sqlite.prepare("SELECT generation FROM identity_public_state").get()!.generation);
 const before=record(),g=generation();
 const confirmed=structuredClone(p);
 confirmed.aihotEvent!.status='confirmed';
 confirmed.aihotEvent!.confirmedAt='2026-12-31T23:00:00Z';
 expect(await publish(confirmed)).toBe(key);
 const after=record();
 const {landsBy,...same}=JSON.parse(String(before.evidence));
 expect(landsBy).toBe(through);
 expect(JSON.parse(String(after.evidence))).toEqual(same);
 expect(after).toEqual({...before,evidence:after.evidence,updated_at:after.updated_at});
 expect(generation()).toBe(g+1);
 expect(await publish(confirmed)).toBe(key);
 expect(await publish(p)).toBe(key);
 expect(generation()).toBe(g+1);
 expect(record()).toEqual(after);
 expect(f.sqlite.prepare('SELECT count(*) n FROM offer_revisions').get()).toEqual({n:1});
 expect(f.sqlite.prepare("SELECT count(*) n FROM review_decisions WHERE action='approve'").get()).toEqual({n:1});
});
it('preserves manual edits and does not apply a different event’s confirmation',async()=>{
 const p=await fixture(),key=await publish(p);
 const before=()=>f.sqlite.prepare("SELECT evidence->>'$.landsBy' marker FROM offers WHERE id=?").get(key)?.marker;
 const other=structuredClone(p);other.aihotEvent!.status='confirmed';other.aihotEvent!.id+='-different';
 await publish(other);
 expect(before()).toBe(through);
 f.sqlite.prepare("INSERT INTO offer_revisions(offer_id,author,diff) VALUES(?,'admin','[]')").run(key);
 p.aihotEvent!.status='confirmed';
 await publish(p);
 expect(before()).toBe(through);
});
it('requires a verified same-event progress post when the initial explicit announcement is itself a reply',async()=>{
 const p=await fixture(),event=p.aihotEvent!,original=event.posts[0];
 const updateAt='2026-12-31T23:00:00Z',body='We will reset again tomorrow',progress='This one will be propagated by 5pm PST.';
 const root=await page(mainAt,body);
 delete p.leadUrl;
 Object.assign(p,root);
 p.supportingPosts=[await page(updateAt,progress)];
 event.posts=[
  {id:id(updateAt),url:url(updateAt),action:'progress',stage:'进展',fullOriginalText:progress,text:'将在五点前送达。'},
  {...original,id:id(mainAt),url:url(mainAt),originalText:body,fullOriginalText:'@reader '+body,context:[{relation:'reply',author:'reader'}]},
 ];
 event.schedule={precision:'deadline',from:'2027-01-01T01:00:00Z',through:'2027-01-01T01:00:00Z'};
 expect(()=>buildAiHotReset(p)).toThrow();
 event.status='confirmed';
 expect(()=>buildAiHotReset({...p,supportingPosts:[]})).toThrow();
 const no=structuredClone(p);no.aihotEvent!.posts[0].fullOriginalText='Reset cancelled.';
 expect(()=>buildAiHotReset(no)).toThrow();
 for(const message of ['Will the reset be propagated?','The reset is not rolling out.','The reset will never be propagated.']){
  const bad=structuredClone(p);bad.aihotEvent!.posts[0].fullOriginalText=message;
  bad.supportingPosts=[await page(updateAt,message)];
  expect(()=>buildAiHotReset(bad)).toThrow();
 }
 const progressPost=await page(updateAt,'The reset is rolling out.');
 const progressOnly={...p,...progressPost,leadUrl:p.url,aihotEvent:structuredClone(event)};
 progressOnly.aihotEvent.posts[0].fullOriginalText='The reset is rolling out.';
 expect(()=>buildAiHotReset(progressOnly)).toThrow(/进度帖/);
 expect(buildAiHotReset(p)).toMatchObject({claimStart:'2026-12-31',publishedAt:mainAt,evidence:{excerpts:{benefit:body}}});
 expect(await publish(p)).toBeTruthy();
});
it('holds a new unproven Codex lead out of generic search until the official announcement can be verified',async()=>{
 const {work}=await import('../src/worker/duty/work');
 const p=await fixture(),e=p.aihotEvent!;
 const r={product:'codex' as const,eventId:e.id,kind:'direct_reset' as const,titleZh:'重置预告',announcedAt:mainAt,
  useBefore:null,scope:null,officialUrl:p.leadUrl!,termsUrl:null,lane:'held' as const,reason:'截断',offerId:null};
 f.sqlite.exec("INSERT INTO leads(origin,url,status) VALUES ('aihot','https://x.com/thsottiaux/status/2000000000000000000','new')");
 await recordResets(f.db,'codex',[r],null);
 expect(f.sqlite.prepare("SELECT status,resolution->>'$.status' stage FROM leads WHERE id=1").get()).toEqual({status:'reviewing',stage:'manual'});
 expect(f.sqlite.prepare("SELECT status FROM leads WHERE id=2").get()?.status).toBe('new');
 expect(await work(f.db,'lead','lead:1')).toEqual([]);
 const key=await publish(p);
 await recordResets(f.db,'codex',[r],null);
 expect(f.sqlite.prepare('SELECT status,offer_id FROM leads WHERE id=1').get()).toEqual({status:'linked',offer_id:key});
});
it('leaves disabled sources and previous human decisions untouched',async()=>{
 const p=await fixture(),e=p.aihotEvent!;
 const r={product:'codex' as const,eventId:e.id,kind:'direct_reset' as const,titleZh:'重置预告',announcedAt:mainAt,
  useBefore:null,scope:null,officialUrl:p.leadUrl!,termsUrl:null,lane:'held' as const,reason:'截断',offerId:null};
 f.sqlite.exec("UPDATE sources SET auto_publish=0 WHERE id='aihot-resets'");
 await recordResets(f.db,'codex',[r],null);
 expect(f.sqlite.prepare("SELECT status FROM leads WHERE id=1").get()?.status).toBe('new');
 f.sqlite.exec("UPDATE sources SET auto_publish=1 WHERE id='aihot-resets'; UPDATE leads SET status='rejected' WHERE id=1");
 await recordResets(f.db,'codex',[r],null);
 await expect(publish(p)).rejects.toThrow(/拒绝/);
 expect(f.sqlite.prepare("SELECT status FROM leads WHERE id=1").get()?.status).toBe('rejected');
});
it('keeps another manual card intact without consuming a continuation slot again',async()=>{
 const {pendingAiHotResets}=await import('../src/worker/aihot-resets');
 const key=await publish(await fixture());
 f.sqlite.prepare("UPDATE leads SET status='reviewing',resolution=json_set(resolution,'$.identityTaskIds',json_array('other')) WHERE id=1").run();
 expect((await pendingAiHotResets(env())).candidates).toEqual([]);
 expect(f.sqlite.prepare("SELECT status,offer_id FROM leads WHERE id=1").get()).toEqual({status:'reviewing',offer_id:key});
 f.sqlite.exec('UPDATE leads SET offer_id=NULL WHERE id=1');
 expect((await pendingAiHotResets(env())).candidates).toHaveLength(1);
});
it('shows the approved announcement in all offers and its public page, excluding claimable lists',async()=>{
 const {default:worker}=await import('../src/worker/index');
 vi.useFakeTimers({toFake:['Date']});
 try{
  vi.setSystemTime(new Date('2026-12-31T11:00:00Z'));
  const key=await publish(await fixture());
  const read=(path:string)=>worker.fetch(new Request('https://local.test'+path),env(),{} as ExecutionContext);
  const all=await (await read('/api/offers?view=all&platform=openai')).json() as any;
  expect(all.offers).toMatchObject([{id:key,status:'upcoming'}]);
  const active=await (await read('/api/offers?view=claimable&platform=openai')).json() as any;
  expect(active.offers).toEqual([]);
  const share=await (await read('/offer/'+key)).text();
  expect(share).toContain('即将开始');
  expect(share).toContain('预计重置日');
  expect(share).not.toContain('截止日期');
  expect(await (await read('/vendor/openai')).text()).toContain('当前有 0 条可领福利');
 }finally{vi.useRealTimers();}
});
it('never counts down to a past midnight or calls an announced reset already live in interactive details',async()=>{
 const {fixture,publicOffer}=await import('./fixtures/frontend');
 vi.useFakeTimers({toFake:['Date']});
 try{
  vi.setSystemTime(new Date('2026-12-31T17:30:00Z'));
  const page=fixture(()=>({}),'#offer-public-offer');
  const day=page.run('dayIdx(new Date(2026,11,31))');
  publicOffer(page.run,{ty:'perk',ek:'date',s:day,e:day,pub:day,tz:'America/Los_Angeles',tags:['reset'],evidence:{tier:'staff',landsBy:through,excerpts:{benefit:quote}}});
  page.run("pOffer('public-offer')");
  const text=(selector:string)=>page.document.querySelector(selector)!.textContent!;
  expect(text('.ring-big')).toContain('美西 12月31日，时刻待定');
  expect(text('.ring-big')).not.toMatch(/已结束|距离开始/);
  expect(page.document.querySelector('.ring-big [data-end]')).toBeNull();
  expect(text('.facts')).not.toMatch(/23:59|领取截止/);
  expect(text('.tl')).toContain('官方发布重置预告');
  expect(text('.tl')).not.toContain('活动开始');
  expect(page.run('leftText(OFFERS[0])')).toMatch(/时刻待定/);
  page.run("OFFERS[0].evidence.landsBy='2026-12-31T23:00:00Z';pOffer('public-offer')");
  expect(text('.ring-big')).toContain('前落地');
  expect(text('.ring-big')).not.toMatch(/已结束|距离开始|时刻待定/);
  page.run("delete OFFERS[0].evidence.landsBy;pOffer('public-offer')");
  expect(text('.ring-big')).toContain('距离领取截止');
  expect(text('.tl')).not.toContain('官方发布重置预告');
  page.run("OFFERS[0].s=2;OFFERS[0].e=3;pOffer('public-offer')");
  expect(text('.ring-big')).toContain('距离开始');
 }finally{vi.useRealTimers();}
});
