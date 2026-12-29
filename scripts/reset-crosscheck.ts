import {readFile} from 'node:fs/promises';
import {compareResets,enrichPage,fetchPeer,peerSource} from '../src/shared/reset-crosscheck';
import {resetEvidence} from '../src/shared/reset-evidence';
import {AIHOT_RESET_PROFILES,readAiHotReset} from '../src/shared/aihot-reset';
import {resetEligibility} from '../src/shared/reset-eligibility';
import type {MembershipCatalog} from '../src/shared/membership';
import {z} from 'zod';

try{
 const [, ,flag,path,option,value,...extra]=process.argv;
 const hours=option==='--hours'?Number(value):72;
 if(flag!=='--dry'||!path||option&&option!=='--hours'||extra.length||!Number.isFinite(hours)||hours<=0)throw Error();
 const input=JSON.parse(await readFile(path,'utf8'));
 const sources=z.array(peerSource).nonempty().parse(input.sources??input);
 const unknown=new Set<string>();
 const results=await Promise.allSettled(sources.map(s=>fetchPeer(s,unknown)));
 for(const name of unknown)console.warn('未登记分类',JSON.stringify(name));
 const feeds=results.flatMap((r,i)=>{
  if(r.status==='fulfilled')return [{url:sources[i].url,events:r.value.events}];
  console.error('外部重置记录读不到',i+1);process.exitCode=1;return [];
 });
 if(!feeds.length)throw Error();
 const response=await fetch('https://ai-yangmao.com/api/offers?view=all',{signal:AbortSignal.timeout(20000)});
 const data=await response.json() as any;
 if(!response.ok||data.readOnly||data.degraded||data.dataMode==='approved-snapshot'||!Array.isArray(data.offers))throw Error();
 let catalog:MembershipCatalog|undefined;
 const load=async()=>{
  if(catalog)return catalog;
  const res=await fetch('https://ai-yangmao.com/api/memberships',{signal:AbortSignal.timeout(20000)});
  if(!res.ok)throw Error();
  return catalog=await res.json() as MembershipCatalog;
 };
 const now=new Date();
 const compare=()=>compareResets(feeds.map(f=>f.events),data.offers,+now,hours);
 let rows=compare();
 const missing=rows.filter(r=>!r.offerId).map(r=>r.event);
 if(missing.length){await enrichPage(feeds,missing);rows=compare();}
 for(const {event,offerId} of rows){
  const label=[event.product,new Date(event.at).toISOString()];
  if(offerId)console.log('对上',...label,offerId);
  else{
   const proof=await resetEvidence(event,now);
   let reason='reason' in proof?proof.reason:'';
   if('input' in proof)try{
    const {offer,scope}=readAiHotReset(proof.input,event);
    const guard=await resetEligibility(AIHOT_RESET_PROFILES[event.product],proof.input,offer,scope,true,load);
    if(guard.outcome==='manual')reason=guard.reason;
   }catch{reason='无法核实会员目录';}
   console.log('没对上',...label,reason?'只能提醒：'+reason:'能自动补');
  }
 }
 console.log('对上',rows.filter(r=>r.offerId).length,'没对上',rows.filter(r=>!r.offerId).length);
}catch{
 console.error('对账未完成，请检查配置或公开接口。用法 npx tsx scripts/reset-crosscheck.ts --dry <config.json> [--hours <n>]');process.exitCode=1;
}
