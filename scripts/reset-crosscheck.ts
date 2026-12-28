import {readFile} from 'node:fs/promises';
import {compareResets,fetchPeer} from '../src/shared/reset-crosscheck';
import {z} from 'zod';

try{
 const [, ,flag,path]=process.argv;
 if(flag!=='--dry'||!path)throw Error();
 const input=JSON.parse(await readFile(path,'utf8'));
 const sources=z.array(z.unknown()).nonempty().parse(input.sources??input);
 const results=await Promise.allSettled(sources.map(fetchPeer));
 const feeds=results.flatMap((r,i)=>{
  if(r.status==='fulfilled')return [r.value];
  console.error('外部重置记录读不到',i+1);process.exitCode=1;return [];
 });
 if(!feeds.length)throw Error();
 const response=await fetch('https://ai-yangmao.com/api/offers?view=all',{signal:AbortSignal.timeout(20000)});
 const data=await response.json() as any;
 if(!response.ok||data.readOnly||data.degraded||data.dataMode==='approved-snapshot'||!Array.isArray(data.offers))throw Error();
 const rows=compareResets(feeds,data.offers,Date.now());
 for(const {event,offerId} of rows)console.log(offerId?'对上':'没对上',event.product,new Date(event.at).toISOString(),event.url??'',offerId??'');
 console.log('对上',rows.filter(r=>r.offerId).length,'没对上',rows.filter(r=>!r.offerId).length);
}catch{
 console.error('对账未完成，请检查配置或公开接口。用法 npx tsx scripts/reset-crosscheck.ts --dry <config.json>');process.exitCode=1;
}
