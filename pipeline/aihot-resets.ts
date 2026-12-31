import type {ResetEventReport} from '../src/shared/reset-ledger';
import {officialStatusKey} from '../src/shared/dedupe';
import {api,fetchPage} from './lib';
import {fetchedSource} from './fetch-evidence';
import type {AiHotLead,Source} from './collectors';
import {aiHotResetProfileForSource,aiHotEventSchema,buildAiHotReset,useByDays,PostMismatch,AiHotResetReviewRequired,codexExecutionPost,type AiHotResetInput} from '../src/shared/aihot-reset';
interface ResetReceipt {outcome:string;candidateId?:string;offerId?:string;reason?:string}
/** Run immediately after discoveries persist; independent of model budgets and ordinary lead queue size. */
export async function publishAiHotResets(source:Source,leads:AiHotLead[],options:{dry:boolean;log:(...args:unknown[])=>void;canContinue?:()=>boolean;resume?:boolean}){
 const stats={events:[] as ResetEventReport[],published:0,manual:0,failed:0,manualReasons:[] as {subject:string;reason:string}[],errors:[] as string[]};
 const profile=aiHotResetProfileForSource(source);
 if(!profile)return stats;
 // Codex requests keep their original shape; the feeds added 2026-11-22 name their product.
 const product=profile.product==='codex'?{}:{product:profile.product},query=profile.product==='codex'?'':'?product='+profile.product;
 if(options.dry)options.log(`AIHOT ${profile.label} reset 自动发布演练：不写入`,leads.length);
 const manual=(subject:string,reason:string)=>{stats.manual++;stats.manualReasons.push({subject,reason});options.log('重置保留常规审核',subject,reason);};
 const finish=async(initial:ResetReceipt,input?:AiHotResetInput)=>{
  let result=initial;const saved=initial.candidateId;
  for(let step=0;step<12;step++){
   const candidate=result.candidateId??saved;
   result=candidate?await api<ResetReceipt>(`/aihot-resets/${encodeURIComponent(candidate)}/advance`,{}):await api<ResetReceipt>('/aihot-resets',input);
   if(result.outcome==='published'){stats.published++;options.log(`AIHOT ${profile.label} reset 已上架`,result.offerId);return result;}
   if(result.outcome==='manual'){manual(input?.url??candidate??'续传候选',result.reason??'自动通道需要人工核对');return result;}
   if(options.canContinue&&!options.canContinue())break;
  }
  throw Error('自动发布已保存进度，等待下轮续传');
 };
 // Durable candidates resume even if AIHOT removes the event or its seven-day discovery window expires.
 if(source.autoPublish&&!options.dry&&options.resume!==false)try{
  const pending=await api<{candidates:{candidateId:string}[]}>('/aihot-resets/pending'+query);
  for(const candidate of pending.candidates){
   if(options.canContinue&&!options.canContinue())break;
   try{await finish({outcome:'resume',candidateId:candidate.candidateId});}catch(error){stats.failed++;stats.errors.push(`${candidate.candidateId}: ${(error as Error).message}`);}
  }
 }catch(error){stats.failed++;stats.errors.push('重置续传队列：'+(error as Error).message);}
 // One post anchoring several AIHOT events is a multi-round schedule; the round cannot be told from the post.
 const events=new Map<string,number>();for(const lead of leads)events.set(lead.url,(events.get(lead.url)??0)+1);
 const seen=new Set<string>();
 for(const lead of leads){
  const event=aiHotEventSchema.safeParse(lead.aihotEvent),data=event.data,p=data?.presentation;
  const raw=lead.aihotEvent as {id?:unknown}|undefined;
  const report:ResetEventReport={product:profile.product,eventId:(typeof raw?.id==='string'&&raw.id||lead.url||'unknown').slice(0,200),kind:data?.type==='direct_reset'||data?.type==='reset_credit'?data.type:'other',
   titleZh:(data?.title??lead.title??'').slice(0,300),announcedAt:data?.createdAt??new Date().toISOString(),useBefore:p?.redeemBefore??null,scope:(p?.scopeLabel||data?.scope||'').slice(0,500)||null,
   officialUrl:officialStatusKey(lead.url)?lead.url:null,termsUrl:p?.termsUrl??null,lane:'held',reason:null,offerId:null};
  stats.events.push(report);
  const hold=(reason:string)=>{report.reason=reason.slice(0,500);manual(lead.url||report.eventId,reason);};
  try{
   if(options.dry||!source.autoPublish){report.reason=options.dry?'演练不写入':'自动上架未启用';continue;}
   if(!report.officialUrl||data&&!data.posts.length){hold('AIHOT 事件没有可用原帖');continue;}
   if(events.get(lead.url)!>1){
    report.reason='AIHOT 同一原帖对应多次重置，保留常规审核';
    if(!seen.has(lead.url))hold(report.reason);seen.add(lead.url);continue;
   }
   if(options.canContinue&&!options.canContinue())throw Error('运行窗口已结束，重置线索保留待续传');
   if(lead.aihotEvent!==undefined&&!event.success)options.log('AIHOT 重置事件格式无法识别，改读员工原帖',lead.url);
   const load=async(url:string)=>{
    const {sourceFetch,sourceText}=fetchedSource(await fetchPage(url));
    if(!sourceText||!sourceFetch||!sourceFetch.sourceVerified)throw Error('官方原帖未读到完整正文');
    return {url,sourceFetch,sourceText};
   };
   const input:AiHotResetInput={...await load(lead.url),capturedAt:new Date().toISOString(),...(data?{aihotEvent:data}:{}),...product};
   const others=data?.posts.filter(post=>post.url!==lead.url&&profile.handles.includes(officialStatusKey(post.url)?.split('/')[1]??''))??[];
   if(profile.product==='codex'&&data?.status==='confirmed'&&data.type==='direct_reset'&&
      data.posts.some(p=>p.url===lead.url&&p.action==='announce'&&p.fullOriginalText?.startsWith('@'))){
    const update=codexExecutionPost(data,lead.url);
    if(update)input.supportingPosts=[await load(update.url)];
   }
   if(profile.product==='claude'&&data?.type==='reset_credit'&&p?.redeemBefore){
    for(const other of others){
     if(!useByDays(other.fullOriginalText||other.originalText||'',data.createdAt.slice(0,10)).length)continue;
     (input.supportingPosts??=[]).push(await load(other.url));
    }
    const hasPostDate=[input,...input.supportingPosts??[]].some(post=>useByDays(post.sourceText,data.createdAt.slice(0,10)).length>0);
    if(!hasPostDate&&p.termsUrl&&/^https:\/\/(?:[\w-]+\.)*(?:claude|anthropic)\.com\//i.test(p.termsUrl)){
     try{const {sourceText,sourceFetch}=await load(p.termsUrl);if(!sourceFetch.truncated)input.terms={sourceText,sourceFetch};}
     catch{options.log('Claude 官方条款未读到',p.termsUrl);}
    }
   }
   try{
    buildAiHotReset(input);
   }catch(error){
    if(!(error instanceof PostMismatch)||!others.length)throw error;
    let found=false,unavailable:unknown;
    // Prefer the earliest matching announcement to later progress updates.
    for(const other of [...others].reverse()){
     if(profile.product==='codex'&&(other.action==='progress'||other.stage==='进展'))continue;
     if(!/\breset(?:s|ting)?\b/i.test(other.fullOriginalText||other.originalText||''))continue;
     try{
      const alternate={...input,...await load(other.url),leadUrl:lead.url};
      if(profile.product==='codex'&&input.sourceFetch.truncated&&other.fullOriginalText?.startsWith('@')){
       alternate.supportingPosts=[{url:input.url,sourceFetch:input.sourceFetch,sourceText:input.sourceText}];
      }
      buildAiHotReset(alternate);
      Object.assign(input,alternate);found=true;break;
     }catch(e){if(!(e instanceof AiHotResetReviewRequired))unavailable=e;}
    }
    if(!found)throw unavailable??error;
   }
   report.officialUrl=input.url;
   const receipt=await finish({outcome:'retry'},input);
   report.lane=receipt.outcome==='published'?'published':'held';report.offerId=receipt.offerId??null;report.reason=report.lane==='held'?(receipt.reason??'自动通道需要人工核对').slice(0,500):null;
  }catch(error){
   if(error instanceof AiHotResetReviewRequired){hold(error.message);continue;}
   report.lane='failed';report.reason=(error as Error).message.slice(0,500);
   stats.failed++;stats.errors.push(`${lead.url}: ${report.reason}`);options.log(`${profile.label} reset 自动发布未完成，线索仍保留`,stats.errors.at(-1));
  }
 }
 return stats;
}

/** An empty discovery window still proves that the upstream history was readable. */
export async function uploadResetEvents(source:Source,events:ResetEventReport[]){
 const profile=aiHotResetProfileForSource(source);
 if(!profile)return;
 const result=await api<{rejected:string[];count:number}>('/reset-events',{product:profile.product,events});
 if(result.rejected?.length||result.count!==events.length)throw Error('重置事件被拒绝：'+(result.rejected?.join('、')||'回执数量不符'));
}
