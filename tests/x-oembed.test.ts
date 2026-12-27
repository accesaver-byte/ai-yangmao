import {afterEach,describe,expect,it,vi} from 'vitest';
import {fetchPage,oembedPost} from '../pipeline/lib';
import {fetchedSource} from '../pipeline/fetch-evidence';
import {aihot,type Source} from '../pipeline/collectors';
import {verifyFetchProvenance} from '../src/worker/identity/fetch-provenance';
const url='https://x.com/thsottiaux/status/2134162240869916889';
// Real publish.x.com response, 2026-12-26.
const payload={url,author_name:'Tibo',author_url:'https://x.com/thsottiaux',html:'<blockquote class="twitter-tweet" data-dnt="true"><p lang="en" dir="ltr">OK fine. Reset landing tomorrow by 4pm PST. Merry GPT-6.3 Astra. <a href="https://t.co/iOBNi47gWr">https://t.co/iOBNi47gWr</a></p>&mdash; Tibo (@thsottiaux) <a href="https://x.com/thsottiaux/status/2134162240869916889?ref_src=twsrc%5Etfw">December 19, 2026</a></blockquote>\n\n'};
const loginWall=`Title: Post\n\nURL Source: ${url}\n\nMarkdown Content:\n## Log in or sign up for X\n\nSee what’s happening`;
const host=(input:unknown)=>new URL(String(input)).hostname;
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();});

describe('X oEmbed reader',()=>{
 it('reads the post in the syndication layout, with the time from the post ID',()=>{
  expect(oembedPost(url,payload)).toEqual({text:'@thsottiaux\n2026-12-19T05:41:43.000Z\nOK fine. Reset landing tomorrow by 4pm PST. Merry GPT-6.3 Astra. https://t.co/iOBNi47gWr',shortLinks:['https://t.co/iOBNi47gWr'],truncated:false});
 });
 it('rejects another post, author or date, and flags cut text',()=>{
  const html=(from:string,to:string)=>({...payload,html:payload.html.replace(from,to)});
  for(const wrong of [{...payload,url:url.replace(/\d$/,'8')},{...payload,author_url:'https://x.com/imposter'},{...payload,author_url:'https://evil.example/thsottiaux'},html('2134162240869916889','2134162240869916888'),html('December 19, 2026','December 1, 2026'),html('December 19, 2026','today'),{...payload,html:''},{error:'Forbidden.'},null])expect(oembedPost(url,wrong)).toBeNull();
  expect(oembedPost(url,html('Merry GPT-6.3 Astra.','Merry…'))?.truncated).toBe(true);
 });
 it('falls back when syndication is forbidden, and the Worker accepts only the matching reader URL',async()=>{
  vi.stubGlobal('fetch',vi.fn(async(input:unknown)=>host(input)==='publish.x.com'?new Response(JSON.stringify(payload)):host(input)==='t.co'?new Response(null,{status:301,headers:{location:'https://openai.com/codex'}}):new Response('{"error":"Forbidden."}',{status:403})));
  const page=await fetchPage(url,{tries:1});
  expect(page).toMatchObject({fetchMethod:'first_party_embed',sourceVerified:true,truncated:false,finalUrl:url,outboundLinks:[{url:'https://openai.com/codex'}]});
  const {sourceText,sourceFetch}=fetchedSource(page),verify=(fetchedUrl:string)=>verifyFetchProvenance({...sourceFetch!,fetchedUrl},url,url,sourceText!);
  expect(await verify(page.fetchedUrl!)).toEqual({valid:true,direct:true});
  for(const bad of ['https://publish.x.com:444/oembed?url='+encodeURIComponent(url),'https://publish.x.com.evil.example/oembed?url='+encodeURIComponent(url),'https://publish.x.com/other?url='+encodeURIComponent(url),'https://publish.x.com/oembed?url='+encodeURIComponent(url.replace(/\d$/,'8')),'https://publish.x.com/oembed'])expect((await verify(bad)).direct).toBe(false);
 });
 it('reports a login page as an unreadable post, not a wrong author',async()=>{
  vi.stubGlobal('fetch',vi.fn(async(input:unknown)=>host(input)==='r.jina.ai'?new Response(loginWall):new Response('no',{status:403})));
  await expect(fetchPage(url,{tries:1})).rejects.toThrow('X 原帖读不到');
 });
});

describe('AIHOT 5xx',()=>{
 const src={id:'aihot-resets',kind:'aihot',url:'https://aihot.news/api/v1/codex-resets'} as Source;
 const run=async(statuses:number[])=>{
  vi.useFakeTimers();let n=0;const fetch=vi.fn(async()=>{const status=statuses[Math.min(n++,statuses.length-1)];return new Response(status===200?'{"events":[{"id":"old","createdAt":"2025-01-01T00:00:00Z","posts":[]}]}':'down',{status});});vi.stubGlobal('fetch',fetch);
  const result=aihot(src).then(()=>'ok',e=>(e as Error).message);await vi.runAllTimersAsync();return {result:await result,calls:fetch.mock.calls.length};
 };
 it('recovers from intermittent 522s',async()=>expect(await run([522,522,200])).toEqual({result:'ok',calls:3}));
 it('still fails when the outage lasts',async()=>expect(await run([522])).toEqual({result:'HTTP 522（已重试 4 次）',calls:5}));
 it('never retries a rate limit',async()=>expect(await run([429])).toEqual({result:'HTTP 429',calls:1}));
});
