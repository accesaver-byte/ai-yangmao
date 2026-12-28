import {XMLParser,XMLValidator} from 'fast-xml-parser';
import {z} from 'zod';
import {AIHOT_RESET_PROFILES,type AiHotResetProduct} from './aihot-reset';
import {officialStatusKey} from './dedupe';
import {xPostTime} from './lead-scope';

const product=z.enum(['codex','antigravity','claude','grok']);
export const peerConfig=z.discriminatedUnion('format',[
 z.object({format:z.literal('json'),product,creditTypes:z.array(z.string().min(1)).optional()}),
 z.object({format:z.literal('rss'),products:z.record(z.string(),product).refine(p=>Object.keys(p).length>0)}),
]);
export const peerSource=z.object({url:z.url({protocol:/^https$/}).refine(s=>!new URL(s).username&&!new URL(s).password),config:peerConfig});
export const hour=3600000;
export type ResetEvent={product:AiHotResetProduct;at:number;url:string|null;credit:boolean;detected?:boolean;alsoAt?:number[]};
export type Listing={id:string;withdrawnAt?:string|null;platformId:string;publishedAt:string|null;evidence:{url:string};tags:string[]};
const row=z.object({id:z.string().optional(),text:z.string().nullish(),announced_at:z.iso.datetime({offset:true}),reset_type:z.string().min(1),
 source:z.object({type:z.string(),author:z.string().nullish(),url:z.string().nullish()}).nullish()});
const invalid=()=>{throw Error('外部重置记录为空或格式异常');};
export function parsePeer(text:string,config:z.infer<typeof peerConfig>):ResetEvent[]{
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
   const duplicate=events.find(e=>e.at===at||url&&e.url===url);
   if(duplicate){duplicate.url??=url;continue;}
   // A follow-up alone is still a lead. Do not merge independent announcements just by proximity.
   if(/\b(?:in progress|rolling out|propagat\w*|rollout complete|reset (?:has )?landed|reset (?:is )?complete)\b/i.test(r.text??'')
    &&events.some(e=>e.credit===credit&&at-e.at<=12*hour))continue;
   events.push({product:config.product,at,url,credit});
  }
  return events;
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
  if(!Object.hasOwn(config.products,category))continue;
  recognized=true;
  const label=title.slice(title.indexOf(':')+1).trim();
  if(!/^(automatic reset|reset to claim)$/i.test(label)){
   if(/\breset\b/i.test(label))return invalid();
   continue;
  }
  events.push({product:config.products[category],at,url:null,credit:/claim/i.test(label)});
 }
 return recognized?events:invalid();
}
export async function fetchPeer(input:unknown){
 const {url,config}=peerSource.parse(input);
 const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(15000)});
 if(!response.ok)return invalid();
 return parsePeer(await response.text(),config);
}

// Reserve exact post matches first, then consume the closest unused pair globally.
function pair(left:ResetEvent[],right:ResetEvent[],merge=false){
 const edges=left.flatMap((a,i)=>right.flatMap((b,j)=>{
  const distance=a.url&&a.url===b.url? -1:Math.abs(a.at-b.at);
  return a.product===b.product&&(!merge||a.credit===b.credit)&&distance<=12*hour?[{i,j,distance}]:[];
 }));
 const used=new Set<number>(),matches=new Map<number,number>();
 for(const {i,j} of edges.sort((a,b)=>a.distance-b.distance)){
  if(matches.has(i)||used.has(j))continue;
  matches.set(i,j);used.add(j);
 }
 return matches;
}
export function compareResets(feeds:ResetEvent[][],offers:Listing[],now:number){
 const events:ResetEvent[]=[];
 for(const feed of feeds){
  const recent=feed.filter(e=>now-e.at>=hour&&now-e.at<=72*hour);
  const pairs=pair(recent,events,true);
  recent.forEach((event,i)=>{
   const j=pairs.get(i);
   if(j===undefined)events.push({...event});
   else {
    const old=events[j];
    const primary=old.url?old:event;
    events[j]={...primary,alsoAt:[...old.alsoAt??[],primary===old?event.at:old.at],detected:old.detected||event.detected};
   }
  });
 }
 const listings=offers.flatMap(o=>{
  if(o.withdrawnAt)return [];
  const profile=Object.values(AIHOT_RESET_PROFILES).find(p=>p.platformId===o.platformId);
  if(!profile||!o.tags.includes('reset'))return [];
  const key=officialStatusKey(o.evidence.url);
  return [{id:o.id,product:profile.product,url:key?'https://'+key:null,credit:false,
   at:o.publishedAt?Date.parse(o.publishedAt):xPostTime(o.evidence.url)??NaN}];
 });
 const matched=pair(events,listings);
 return events.map((event,i)=>({event,offerId:listings[matched.get(i)??-1]?.id}));
}
