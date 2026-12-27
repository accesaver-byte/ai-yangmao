import {readFileSync} from 'node:fs';
import {beforeEach,expect,it,vi} from 'vitest';
vi.mock('../pipeline/lib',async original=>({...await original<any>(),api:vi.fn(),fetchPage:vi.fn(),fetchRetry:vi.fn()}));
import {api,fetchPage,fetchRetry} from '../pipeline/lib';
import {aihot,type Source} from '../pipeline/collectors';
import {resetEventReports} from '../src/shared/reset-ledger';
import {publishAiHotResets} from '../pipeline/aihot-resets';
import {AIHOT_RESET_PROFILES,aiHotEventSchema,buildAiHotReset,type AiHotResetInput,type AiHotResetProduct} from '../src/shared/aihot-reset';
const {rows,pages,terms,proofs}=JSON.parse(readFileSync(new URL('./fixtures/aihot-replay.json',import.meta.url),'utf8'));
type Row={product:AiHotResetProduct;event:any;mainUrl:string;current:string};
const find=(id:string):Row=>rows.find((r:Row)=>r.event.id.includes(id));
const holiday=find('213509'),pair=rows.filter((r:Row)=>r.event.id.includes('21198687045'));
const source=(product:AiHotResetProduct)=>({id:AIHOT_RESET_PROFILES[product].source,kind:'aihot',url:AIHOT_RESET_PROFILES[product].url,autoPublish:true} as Source);
const lead=(r:Row)=>({origin:'aihot' as const,url:r.mainUrl,aihotEvent:r.event});
const options={dry:false,log:()=>{},resume:false};
const run=(r:Row)=>publishAiHotResets(source(r.product),[lead(r)],options);
let sent:AiHotResetInput[];
beforeEach(()=>{
 sent=[];
 vi.mocked(api).mockImplementation(async(_,input)=>{sent.push(input as AiHotResetInput);return {outcome:'published',offerId:buildAiHotReset(input as AiHotResetInput).id} as any;});
 vi.mocked(fetchPage).mockImplementation(async url=>{
  const post=url.startsWith('https://x.com/'),finalUrl=post?url:url+'-holiday-2026-usage-promotion';
  return {text:post?pages[url]:terms,originalUrl:url,finalUrl,fetchedUrl:post?proofs[url][0]:finalUrl,via:'direct',fetchMethod:post?'first_party_embed':'direct',sourceVerified:true,truncated:post&&proofs[url][1]};
 });
});
it('replays all 118 events, preserving every baseline template and reporting each decision',async()=>{
 expect(rows).toHaveLength(118);
 for(const r of rows as Row[]){
  if(pair.includes(r)){
   const offer=buildAiHotReset({product:r.product,url:r.mainUrl,sourceText:pages[r.mainUrl],capturedAt:r.event.createdAt,sourceFetch:undefined as any,aihotEvent:aiHotEventSchema.parse({...r.event,presentation:undefined})});
   expect(`PUBLISH ${offer.title} | ${offer.claimStart}→${offer.claimEnd}`).toBe(r.current);continue;
  }
  const result=await run(r);
  expect(resetEventReports.parse({product:r.product,events:result.events}).events,r.event.id).toHaveLength(1);
  if(result.published){
   const o=buildAiHotReset(sent.at(-1)!);
   if(r.current.startsWith('PUBLISH'))expect(`PUBLISH ${o.title} | ${o.claimStart}→${o.claimEnd}`).toBe(r.current);
   else expect(o.claimEnd).toBeDefined();
  }else expect(r.current,r.event.id+' '+JSON.stringify(result)).not.toMatch(/^PUBLISH/);
 }
 const both=await publishAiHotResets(source('claude'),pair.map(lead),options);
 expect(both.events).toEqual(pair.map((r:Row)=>expect.objectContaining({eventId:r.event.id,lane:'held',useBefore:r.event.presentation.redeemBefore})));
});
it.each([['213509','2026-12-21','2026-12-24'],['213623','2026-12-24','2026-12-24'],['212578','2026-11-25','2026-11-25'],['213654','2026-12-25','2026-12-25']])('recovers %s',async(id,start,end)=>{
 expect(await run(find(id))).toMatchObject({published:1,events:[{lane:'published'}]});
 expect(buildAiHotReset(sent[0])).toMatchObject({claimStart:start,claimEnd:end});
});
it('holds uncertain announcements and receipt-only discoveries without ever submitting them',async()=>{
 expect((await run(find('212041'))).manual).toBe(1);
 vi.spyOn(Date,'now').mockReturnValue(Date.parse('2026-12-16T00:00:00Z'));
 vi.mocked(fetchRetry).mockResolvedValue(new Response(JSON.stringify({events:[find('receipt-codex').event]})));
 const src=source('codex'),leads=await aihot(src);vi.restoreAllMocks();
 expect(await publishAiHotResets(src,leads,options)).toMatchObject({events:[{officialUrl:null,lane:'held'}]});
 expect(sent).toHaveLength(0);
});
it('holds missing or conflicting terms, ignoring the 2x promo end',async()=>{
 const fetch=vi.mocked(fetchPage).getMockImplementation()!;
 for(const text of ['',terms.replace('December 24','December 23')]){
  vi.mocked(fetchPage).mockImplementation(async url=>url.includes('support.claude')?{...await fetch(url),text}:fetch(url));
  expect(await run(holiday)).toMatchObject({events:[{lane:'held'}]});
 }
});
it('retries a failed post and ignores only link changes, never author or ID changes',async()=>{
 const r=find('213623');
 vi.mocked(fetchPage).mockRejectedValueOnce(Error('blocked'));
 expect(await run(r)).toMatchObject({events:[{lane:'failed'}]});
 await run(r);const input=sent[0],event=structuredClone(input.aihotEvent!);
 event.posts[0].fullOriginalText=event.posts[0].originalText+' https://example.com/article';
 expect(()=>buildAiHotReset({...input,sourceText:input.sourceText+' https://t.co/abc',aihotEvent:event})).not.toThrow();
 expect(()=>buildAiHotReset({...input,sourceText:input.sourceText.replace('@_mohansolo','@other')})).toThrow();
 event.posts[0].id='123';expect(()=>buildAiHotReset({...input,aihotEvent:event})).toThrow();
});
it('retains valid presentation fields independently and ignores malformed fields',()=>{
 const p=aiHotEventSchema.parse({...holiday.event,presentation:{...holiday.event.presentation,phase:12,unknown:true,timeInferred:'no'}}).presentation!;
 expect(p.redeemBefore).toBe(holiday.event.presentation.redeemBefore);
 expect(p.phase).toBeUndefined();expect(p.timeInferred).toBeUndefined();expect(p).not.toHaveProperty('unknown');
 expect(aiHotEventSchema.parse({...holiday.event,presentation:'broken'}).presentation).toBeUndefined();
});
it('never substitutes a promotional date for the reset date or accepts a conflicting post',async()=>{
 const r=structuredClone(holiday);
 r.event.presentation.termsUrl=null;
 const original=r.event.posts.at(-1),text='2x usage until January 3, use your reset by December 23.';
 original.originalText=text;
 const fetch=vi.mocked(fetchPage).getMockImplementation()!;
 vi.mocked(fetchPage).mockImplementation(async url=>({...await fetch(url),text:pages[url].split('\n').slice(0,2).join('\n')+'\n'+text}));
 expect(await run(r)).toMatchObject({events:[{lane:'held',reason:expect.stringContaining('冲突')}]});
 r.event.presentation.redeemBefore='2026-12-24T07:59:00Z';
 expect(await run(r)).toMatchObject({published:1});
});
it('keeps the event day and original lead when the fetcher flags truncation',async()=>{
 const r=find('212578');
 vi.mocked(fetchPage).mockResolvedValueOnce({...await fetchPage(r.mainUrl),truncated:true});
 expect(await run(r)).toMatchObject({published:1});
 expect(sent[0].leadUrl).toBe(r.mainUrl);
 expect(sent[0].url).toBe(r.event.posts[0].url);
});
it.each([{}, {events:[]}])('rejects missing upstream history %j',async body=>{
 vi.mocked(fetchRetry).mockResolvedValue(new Response(JSON.stringify(body)));
 await expect(aihot(source('claude'))).rejects.toThrow(/events/);
});
it('delivers the Dec 21 Claude replay twice through real report ingest and acknowledgements',async()=>{
 const {identityDb}=await import('./fixtures/identity/db');
 const {default:worker}=await import('../src/worker/index');
 const {uploadResetEvents}=await import('../pipeline/aihot-resets');
 const f=identityDb(),env={DB:f.db,INGEST_TOKEN:'test-ingest-token-123',ADMIN_TOKEN:'test-admin-token-123',IDENTITY_MODE:'enforce'} as any;
 const post=async(path:string,body:unknown)=>{
  const r=await worker.fetch(new Request('https://local.test/api/'+path,{method:'POST',headers:{Authorization:'Bearer '+(path.startsWith('admin')?env.ADMIN_TOKEN:env.INGEST_TOKEN)},body:JSON.stringify(body)}),env,{} as any);
  expect(r.status).toBe(200);return await r.json() as any;
 };
 vi.useFakeTimers({toFake:['Date']});
 try{
  vi.setSystemTime(new Date('2026-12-21T21:00:00Z'));
  vi.mocked(fetchRetry).mockResolvedValue(new Response(JSON.stringify({events:[holiday.event]})));
  const src=source('claude'),reports=await publishAiHotResets(src,await aihot(src),options);
  vi.mocked(api).mockImplementation(async(path,body)=>post('ingest'+path,body));
  await uploadResetEvents(src,reports.events);
  const sentAt:number[]=[];
  for(let h=0;h<=84;h++){
   const n=await post('admin/notify/claim',{kind:'reset',channel:'telegram'});
   if(n.deliveryId){
    expect(n.resetAlerts[0].line).toContain('Claude 重置卡');sentAt.push(Date.now());
    await post('admin/notify/'+n.deliveryId+'/ack',{status:'sent'});
   }
   vi.setSystemTime(Date.now()+3600000);
  }
  expect(sentAt).toHaveLength(2);expect(sentAt[1]-sentAt[0]).toBeGreaterThanOrEqual(6*3600000);
 }finally{vi.useRealTimers();f.sqlite.close();}
});
it('posts empty filtered windows and surfaces rejected report IDs',async()=>{
 const {uploadResetEvents}=await import('../pipeline/aihot-resets');
 vi.mocked(api).mockResolvedValueOnce({count:0,rejected:[]});
 await uploadResetEvents(source('claude'),[]);
 expect(api).toHaveBeenCalledWith('/reset-events',{product:'claude',events:[]});
 vi.mocked(api).mockResolvedValueOnce({count:0,rejected:['bad']});
 await expect(uploadResetEvents(source('claude'),[])).rejects.toThrow('bad');
});
it('uses the post deadline ahead of multi-plan terms and holds a conflicting sibling',async()=>{
 vi.mocked(fetchPage).mockClear();
 const [march,november]=pair;
 expect(await run(march)).toMatchObject({published:1});
 expect(await run(november)).toMatchObject({events:[{lane:'held',reason:expect.stringContaining('冲突')}]});
 expect(fetchPage).not.toHaveBeenCalledWith(march.event.presentation.termsUrl);
 expect(buildAiHotReset({...sent[0],terms:{sourceText:'The reset expires on November 16, 2026.',sourceFetch:sent[0].sourceFetch}}).claimEnd).toBe('2027-03-08');
});
