import {aiHotResetInput,deniesReset,mentionsReset,readAiHotReset,resetPacificDay,type AiHotResetInput} from './aihot-reset';
import {links,hour,peerRequest,type ResetEvent} from './reset-crosscheck';
import {xPostTime} from './lead-scope';
import {oembedPost} from './x-embed';
import {sha256} from './identity/normalize';

export async function resetEvidence(event:ResetEvent,now:Date):Promise<{input:AiHotResetInput}|{reason:string}>{
 const urls=links(event);
 if(!urls.length)return {reason:'没有登记账号的官方帖'};
 const candidates:{input:AiHotResetInput;rank:number;gap:number}[]=[];
 let reason='原帖时间超出窗口';
 for(const url of urls){
  const at=xPostTime(url);
  if(!at||at<event.at-36*hour||at>event.at+12*hour)continue;
  const fetchedUrl='https://publish.x.com/oembed?'+new URLSearchParams({url,omit_script:'1',dnt:'true'});
  reason='官方原帖读不到或身份不符';
  try{
   const res=await fetch(fetchedUrl,peerRequest());
   if(!res.ok)continue;
   const post=oembedPost(url,await res.json());
   if(!post)continue;
   const body=post.text.split('\n').slice(2).join('\n');
   if(deniesReset(body))return {reason:'原帖明确否认、取消或推迟本次重置'};
   const reset=mentionsReset(body);
   if(!reset&&!event.both){reason='只有一份记录且原帖未写明重置';continue;}
   const contentHash=await sha256(post.text);
   const input=aiHotResetInput.parse({product:event.product,url,sourceText:post.text,capturedAt:now.toISOString(),
    sourceFetch:{originalUrl:url,finalUrl:url,fetchedUrl,method:'first_party_embed',sourceVerified:true,truncated:post.truncated,contentHash,originalContentHash:contentHash}});
   reason='原帖不符合重置模板或正文不完整';
   readAiHotReset(input,event);
   const sameDay=resetPacificDay(new Date(at))===resetPacificDay(new Date(event.at));
   const upcoming=/\b(?:second|next|another) reset\b|\breset\b[^.!?\n]*\btomorrow\b/i.test(body);
   candidates.push({input,rank:(reset?0:4)+(sameDay?0:1)+(upcoming&&sameDay?2:0),gap:Math.abs(event.at-at)});
  }catch{continue;}
 }
 candidates.sort((a,b)=>a.rank-b.rank||a.gap-b.gap);
 return candidates[0]??{reason};
}
