import {XMLParser,XMLValidator} from 'fast-xml-parser';
import {z} from 'zod';
import {AIHOT_RESET_PROFILES,resetPacificDay,type AiHotResetProduct} from './aihot-reset';
import {officialStatusKey} from './dedupe';

const product=z.enum(['codex','antigravity','claude','grok']);
export const peerConfig=z.discriminatedUnion('format',[
 z.object({format:z.literal('json'),product,creditTypes:z.array(z.string().min(1)).optional()}),
 z.object({format:z.literal('rss'),products:z.record(z.string(),product).refine(p=>Object.keys(p).length>0)}),
]);
export const peerSource=z.object({url:z.url({protocol:/^https$/}).refine(s=>!new URL(s).username&&!new URL(s).password),config:peerConfig});
export const hour=3600000;
export type ResetEvent={product:AiHotResetProduct;at:number;url:string|null;credit:boolean;detected?:boolean;alsoAt?:number[];urls?:string[];link?:string;both?:boolean;attempted?:number;incidentAt?:number};
export type Listing={id:string;claimStart?:string|null;withdrawnAt?:string|null;platformId:string;publishedAt:string|null;evidence:{url:string};tags:string[]};
const row=z.object({id:z.string().optional(),text:z.string().nullish(),announced_at:z.iso.datetime({offset:true}),reset_type:z.string().min(1),
 source:z.object({type:z.string(),author:z.string().nullish(),url:z.string().nullish()}).nullish()});
const invalid=()=>{throw Error('外部重置记录为空或格式异常');};
export function parsePeer(text:string,config:z.infer<typeof peerConfig>,unknown?:Set<string>,coverage?:number[]):ResetEvent[]{
 if(config.format==='json'){
  const events:ResetEvent[]=[];
  const records=z.array(row).nonempty().parse(JSON.parse(text).data);
  for(const r of records.sort((a,b)=>Date.parse(a.announced_at)-Date.parse(b.announced_at))){
   const key=r.source?.type==='x_post'&&r.source.url?officialStatusKey(r.source.url):null;
   const author=key?.split('/')[1];
   const samePost=!r.id||!/^\d{15,20}$/.test(r.id)||key?.endsWith('/'+r.id);
   const url=samePost&&author&&AIHOT_RESET_PROFILES[config.product].handles.includes(author)&&
    (!r.source?.author||r.source.author.replace(/^@/,'').toLowerCase()===author)?'https://'+key:null;
   const credit=r.reset_type!=='regular';
   if(credit&&config.creditTypes&&!config.creditTypes.includes(r.reset_type))return invalid();
   const at=Date.parse(r.announced_at);
   coverage?.push(at);
   events.push({product:config.product,at,url,credit});
  }
  return collapse(events);
 }
 if(/<!DOCTYPE/i.test(text)||XMLValidator.validate(text)!==true)return invalid();
 const items=new XMLParser({parseTagValue:false,isArray:name=>name==='item'}).parse(text)?.rss?.channel?.item;
 if(!Array.isArray(items)||!items.length)return invalid();
 const events:ResetEvent[]=[];
 let recognized=false;
 for(const item of items){
  const {category,title,pubDate}=z.object({category:z.string().min(1),title:z.string().min(1),pubDate:z.string()}).parse(item);
  const at=Date.parse(pubDate);
  if(!Number.isFinite(at))return invalid();
  coverage?.push(at);
  if(!Object.hasOwn(config.products,category)){unknown?.add(category);continue;}
  recognized=true;
  const label=title.slice(title.indexOf(':')+1).trim();
  if(!/^(automatic reset|reset to claim)$/i.test(label)){
   if(/\breset\b/i.test(label))return invalid();
   continue;
  }
  events.push({product:config.products[category],at,url:null,credit:/claim/i.test(label),...(typeof item.link==='string'?{link:item.link}:{})});
 }
 return recognized?events:invalid();
}
export const peerRequest=()=>({redirect:'manual' as const,signal:AbortSignal.timeout(15000),headers:{'User-Agent':'FeedReader/1.0'}});
export async function fetchPeer(input:unknown,unknown?:Set<string>){
 const {url,config}=peerSource.parse(input);
 const response=await fetch(url,peerRequest());
 if(!response.ok)return invalid();
 const coverage:number[]=[];
 const events=parsePeer(await response.text(),config,unknown,coverage);
 return {events,earliest:Math.min(...coverage)};
}
export const links=(e:ResetEvent)=>[...new Set([...(e.url?[e.url]:[]),...e.urls??[]])];
const day=(at:number)=>resetPacificDay(new Date(at));
const sameKind=(a:ResetEvent,b:ResetEvent)=>a.product===b.product&&a.credit===b.credit;
function sameRound(a:ResetEvent,b:ResetEvent){
 return sameKind(a,b)&&(Math.abs(a.at-b.at)<=120000||links(a).some(u=>links(b).includes(u))&&day(a.at)===day(b.at));
}
function combine(a:ResetEvent,b:ResetEvent,both=false):ResetEvent{
 const urls=[...new Set([...links(a),...links(b)])];
 return {...a,url:urls[0]??null,urls,both:both||a.both||b.both,detected:a.detected||b.detected,
  incidentAt:a.incidentAt??b.incidentAt,attempted:Math.max(a.attempted??0,b.attempted??0),
  alsoAt:[...new Set([...a.alsoAt??[],b.at,...b.alsoAt??[]])]};
}
function collapse(feed:ResetEvent[]){
 const events:ResetEvent[]=[];
 for(const e of [...feed].sort((a,b)=>a.at-b.at)){
  const i=events.findIndex(x=>sameRound(x,e));
  if(i<0)events.push(e);
  else events[i]=combine(events[i],e);
 }
 return events;
}
export function refreshEvents(old:ResetEvent[],fresh:ResetEvent[],earliest:number,now:number){
 const recent=(e:ResetEvent)=>e.at<=now&&now-e.at<=72*hour;
 const events=fresh.filter(recent);
 const retained=old.filter(e=>recent(e)&&e.at<earliest&&!events.some(n=>sameRound(e,n)||e.link&&e.link===n.link));
 const used=new Set<ResetEvent>();
 for(const e of events){
  const prior=old.filter(x=>!used.has(x)&&sameKind(x,e)&&(sameRound(x,e)||e.link&&e.link===x.link))
   .sort((a,b)=>Math.abs(a.at-e.at)-Math.abs(b.at-e.at))[0];
  if(!prior)continue;
  used.add(prior);
  e.detected=prior.detected;e.attempted=prior.attempted;e.incidentAt=prior.incidentAt??prior.at;
  if(e.link&&e.link===prior.link)e.urls=prior.urls;
 }
 return [...retained,...events];
}

// Only inspect the section delimited by two event anchors. Never request a URL found inside it.
export async function enrichPage(feeds:{url:string;events:ResetEvent[]}[],missing:ResetEvent[]){
 let page:URL|undefined;
 const sections:{event:ResetEvent;anchor:string}[]=[];
 for(const feed of feeds)for(const event of feed.events){
  if(!event.link||!missing.some(m=>sameKind(m,event)&&(m.at===event.at||m.alsoAt?.includes(event.at))))continue;
  try{
   const u=new URL(event.link,feed.url),anchor=u.hash.slice(1);
   if(u.protocol!=='https:'||u.origin!==new URL(feed.url).origin||u.username||u.password||!/^[a-z]+-\d{4}-\d{2}-\d{2}(?:-\d+)?$/i.test(anchor))continue;
   u.hash='';
   page??=u;
   if(u.href===page.href)sections.push({event,anchor});
  }catch{continue;}
 }
 if(!page)return;
 try{
  const response=await fetch(page.href,peerRequest()),limit=2*1024*1024;
  if(!response.ok||!response.body||Number(response.headers.get('Content-Length'))>limit){await response.body?.cancel();return;}
  const reader=response.body.getReader(),decoder=new TextDecoder();
  let html='',size=0;
  for(;;){
   const {done,value}=await reader.read();if(done)break;
   if((size+=value.byteLength)>limit){await reader.cancel();return;}
   html+=decoder.decode(value,{stream:true});
  }
  html+=decoder.decode();
  for(const {event,anchor} of sections){
   const start=html.indexOf('id="'+anchor+'"');
   if(start<0)continue;
   const next=/\bid="[a-z]+-\d{4}-\d{2}-\d{2}(?:-\d+)?"/ig;
   next.lastIndex=start+anchor.length+5;
   const block=html.slice(start,next.exec(html)?.index);
   const urls=new Set<string>();
   for(const [,name,id] of block.matchAll(/https:\/\/(?:x|twitter)\.com\/(\w+)\/status\/(\d+)/gi)){
    const handle=name.toLowerCase();
    if(AIHOT_RESET_PROFILES[event.product].handles.includes(handle))urls.add('https://x.com/'+handle+'/status/'+id);
   }
   event.urls=[...urls];
  }
 }catch{/* The RSS observation remains valid even when the supplementary page is unavailable. */}
}

// Shortest augmenting paths in the residual bipartite graph. A reverse edge releases an
// earlier assignment at its negative cost. Stop only when no larger matching exists.
function assign(costs:(number|null)[][],n:number){
 const match=new Map<number,number>(),owner=new Map<number,number>();
 const edges=costs.map(row=>row.flatMap((cost,j)=>cost===null?[]:[{cost,j}]));
 for(;;){
  const left=edges.map((_,i)=>match.has(i)?Infinity:0),right=Array<number>(n).fill(Infinity);
  const prev:number[]=[];
  for(let step=0;step<=match.size;step++){
   let changed=false;
   for(let i=0;i<edges.length;i++)for(const {cost,j} of edges[i]){
    if(match.get(i)===j||left[i]+cost>=right[j])continue;
    right[j]=left[i]+cost;prev[j]=i;
    const k=owner.get(j);
    if(k===undefined)continue;
    const released=right[j]-costs[k][j]!;
    if(released<left[k]){left[k]=released;changed=true;}
   }
   if(!changed)break;
  }
  let end:number|undefined;
  for(let j=0;j<n;j++)if(!owner.has(j)&&right[j]<(end===undefined?Infinity:right[end]))end=j;
  if(end===undefined)return match;
  while(end!==undefined){
   const i=prev[end],prior=match.get(i);
   owner.set(end,i);match.set(i,end);end=prior;
  }
 }
}

export function compareResets(feeds:ResetEvent[][],offers:Listing[],now:number,hours=72){
 const merged:ResetEvent[]=[];
 for(const feed of feeds){
  const recent=collapse(feed.filter(e=>now-e.at>=hour&&now-e.at<=hours*hour));
  const pairs=assign(recent.map(a=>merged.map(b=>sameKind(a,b)&&Math.abs(a.at-b.at)<=12*hour?Math.abs(a.at-b.at):null)),merged.length);
  recent.forEach((e,i)=>{
   const j=pairs.get(i);
   if(j===undefined)merged.push(e);
   else merged[j]=e.link?combine(e,merged[j],true):combine(merged[j],e,true);
  });
 }
 const events=collapse(merged);
 const listings=offers.filter(o=>!o.withdrawnAt&&o.tags.includes('reset'));
 const days=events.map(e=>day(e.at));
 const costs=events.map((e,i)=>{
  const local=days[i];
  return listings.map(o=>{
   if(o.platformId!==AIHOT_RESET_PROFILES[e.product].platformId)return null;
   const gap=o.publishedAt?Math.abs(Date.parse(o.publishedAt)-e.at):Infinity;
   if(o.claimStart===local)return Number.isFinite(gap)?gap:0;
   return (!o.claimStart||o.claimStart<local)&&gap<=12*hour?gap:null;
  });
 });
 // One fallback must cost more than the sum of all possible time differences.
 const penalty=1+costs.reduce((sum,row)=>sum+Math.max(0,...row.map(c=>c??0)),0);
 const pairs=assign(costs.map((row,i)=>row.map((cost,j)=>cost===null?null:cost+(listings[j].claimStart===days[i]?0:penalty))),listings.length);
 return events.map((event,i)=>({event,offerId:listings[pairs.get(i)??-1]?.id}));
}
