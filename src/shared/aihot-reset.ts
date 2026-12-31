import {z} from 'zod';
import {sourceFetchSchema} from './identity/fetch-evidence';
import {officialStatusKey} from './dedupe';
import {xPostTime} from './lead-scope';
import {offerIn,type OfferIn} from './ingest';
import {zonedTime} from './lifecycle';
import type {CanonicalTermsV1} from './identity/types';
export type AiHotResetProduct='codex'|'antigravity'|'claude'|'grok';
/** One AIHOT reset feed the admin authorized for auto-publish: Codex 2026-10-18; Antigravity and Claude 2026-11-22; Grok Bot 2026-11-23. */
export interface AiHotResetProfile {product:AiHotResetProduct;label:string;source:string;url:string;actor:string;extractionVersion:string;platformId:string;handles:readonly string[];authorizedOn:string}
export const AIHOT_RESET_PROFILES:Record<AiHotResetProduct,AiHotResetProfile>={
 codex:{product:'codex',label:'Codex',source:'aihot-resets',url:'https://aihot.news/api/v1/codex-resets',actor:'policy:aihot-codex-reset-v1',extractionVersion:'aihot-codex-reset-v1',platformId:'openai',handles:['thsottiaux'],authorizedOn:'2026-10-18'},
 antigravity:{product:'antigravity',label:'Antigravity',source:'aihot-antigravity-resets',url:'https://aihot.news/api/v1/antigravity-resets',actor:'policy:aihot-antigravity-reset-v1',extractionVersion:'aihot-antigravity-reset-v1',platformId:'google',handles:['_mohansolo'],authorizedOn:'2026-11-22'},
 grok:{product:'grok',label:'Grok Bot',source:'aihot-grok-resets',url:'https://aihot.news/api/v1/grok-bot-resets',actor:'policy:aihot-grok-reset-v1',extractionVersion:'aihot-grok-reset-v1',platformId:'xai',handles:['bot'],authorizedOn:'2026-11-23'},
 claude:{product:'claude',label:'Claude',source:'aihot-claude-resets',url:'https://aihot.news/api/v1/claude-resets',actor:'policy:aihot-claude-reset-v1',extractionVersion:'aihot-claude-reset-v1',platformId:'anthropic',handles:['claudedevs','lydiahallie'],authorizedOn:'2026-11-22'},
};
export const AIHOT_RESET_SOURCE=AIHOT_RESET_PROFILES.codex.source;
export const AIHOT_RESET_URL=AIHOT_RESET_PROFILES.codex.url;
export const AIHOT_RESET_ACTOR=AIHOT_RESET_PROFILES.codex.actor;
const profiles=Object.values(AIHOT_RESET_PROFILES);
export const CLOUD_RESET_REASON='重置由云端处理';
/** Duty routing only. Never grants a source permission to auto-publish. */
export function isCloudReset(platformId?:string|null,tags?:readonly string[]|null,sourceId?:string|null):boolean {
 if(profiles.some(p=>p.source===sourceId))return true;
 return !!tags?.includes('reset')&&(!platformId||profiles.some(p=>p.platformId===platformId));
}
/** The source row must match a profile exactly (id, kind and URL); a lookalike source never inherits the authorization. */
export const aiHotResetProfileForSource=(source:{id:string;kind:string;url:string})=>source.kind==='aihot'?profiles.find(p=>p.source===source.id&&p.url===source.url)??null:null;
export const aiHotResetProfileForVersion=(version:string)=>profiles.find(p=>p.extractionVersion===version)??null;
/** An expected policy handoff, distinct from malformed evidence or a broken template. */
export class AiHotResetReviewRequired extends Error {}
const iso=z.iso.datetime({offset:true}),note=z.string().max(4000).nullish();
/** The part of an AIHOT reset event (all three feeds share the format) the policy reads. Other upstream fields are dropped. */
const optionalText=note.catch(undefined),flag=z.boolean().optional().catch(undefined);
const presentation=z.object({
 redeemBefore:iso.nullish().catch(undefined),termsUrl:z.url({protocol:/^https$/}).nullish().catch(undefined),
 scopeLabel:optionalText,audienceZh:z.string().max(120).nullish().catch(undefined),exceptionsZh:optionalText,productsZh:optionalText,
 kindExplicit:flag,timeInferred:flag,formUnclear:flag,phase:optionalText,status:optionalText,
}).optional().catch(undefined);
export const aiHotEventSchema=z.object({
 presentation,
 id:z.string().min(1).max(200),type:z.string().max(40),status:z.string().max(40),title:z.string().max(300).nullish(),createdAt:iso,confirmedAt:iso.nullish(),scope:z.string().max(200).nullish(),
 schedule:z.object({precision:z.string().max(40).nullish(),from:iso.nullish(),through:iso.nullish()}).nullish(),
 posts:z.array(z.object({id:z.string().max(40),url:z.string().max(300),stage:z.string().max(40).nullish(),action:optionalText,text:note,fullText:note,originalText:note,fullOriginalText:note,
  context:z.array(z.object({id:z.string().max(40).nullish(),author:z.string().max(80).nullish(),relation:z.string().max(20).nullish(),text:note,originalText:note})).max(10).nullish()})).max(30),
});
export type AiHotEvent=z.infer<typeof aiHotEventSchema>;
const page=z.object({sourceText:z.string().min(1).max(250000),sourceFetch:sourceFetchSchema});
const post=page.extend({url:z.url(),sourceText:z.string().min(1).max(20000)});
export const aiHotResetInput=post.extend({leadUrl:z.url().optional(),terms:page.optional(),supportingPosts:z.array(post).max(29).optional(),capturedAt:z.iso.datetime({offset:true}),aihotEvent:aiHotEventSchema.optional(),product:z.enum(['codex','antigravity','claude','grok']).optional()}).strict();
export type AiHotResetInput=z.infer<typeof aiHotResetInput>;
export const resetPacificDay=(date:Date)=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Los_Angeles',year:'numeric',month:'2-digit',day:'2-digit'}).format(date);
// X 的 syndication 接口返回 HTML 实体（Day 23：「iCloud Main &amp; Calendar」），AIHOT 记录的是解码后的「&」；比较前先解码，否则实体里的字母会让原文比对失败。
const entities:Record<string,string>={amp:'&',lt:'<',gt:'>',quot:'"',apos:"'",nbsp:' '};
const decodeEntities=(text:string)=>text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi,(m,e:string)=>e[0]==='#'?String.fromCodePoint(parseInt(e[1]==='x'||e[1]==='X'?e.slice(2):e.slice(1),e[1]==='x'||e[1]==='X'?16:10)):entities[e.toLowerCase()]??m);
const fold=(text:string)=>decodeEntities(text).replace(/https?:\/\/\S+/gi,'').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu,'');
export class PostMismatch extends AiHotResetReviewRequired {}
interface ResetReading {banked:boolean;number:string|null;eventDay:string;landsBy?:string;scope?:string}
const dayAfter=(day:string)=>new Date(Date.parse(day+'T00:00:00Z')+86400000).toISOString().slice(0,10);
const pacificMidnight=(day:string)=>+zonedTime(day,'00:00:00','America/Los_Angeles');
function scheduledDay(event:AiHotEvent){
 const s=event.schedule;
 if(s?.precision!=='date'||!s.from||!s.through)return;
 const day=resetPacificDay(new Date(s.from));
 if(Date.parse(s.from)===pacificMidnight(day)&&Date.parse(s.through)===pacificMidnight(dayAfter(day)))return day;
}

type PostInput=z.infer<typeof post>&Pick<AiHotResetInput,'leadUrl'|'supportingPosts'>;
/** Use the same supporting post in the collector and on replay. */
export function codexExecutionPost(event:AiHotEvent,url:string){
 const at=xPostTime(url);
 if(at==null||event.status!=='confirmed'||event.type!=='direct_reset')return;
 const tomorrow=dayAfter(resetPacificDay(new Date(at)));
 return event.posts.find(post=>{
  if(!['progress','confirm'].includes(post.action??'')||post.url===url||
     officialStatusKey(post.url)!=='x.com/thsottiaux/status/'+post.id||
     resetPacificDay(new Date(xPostTime(post.url)??0))!==tomorrow)return false;
  const text=post.fullOriginalText??'';
  return /\b(?:propagated|rolling out|has landed|is live)\b/i.test(text)&&
   !/[?？]|\b(?:no|not|never|won['’]t|can['’]t|cannot|isn['’]t|hasn['’]t|would|whether|may|if|should|could)\b/i.test(text)&&
   !/并非|还没|尚未|不会|没有|未能|未开始|未完成|[?？]/.test(post.fullText||post.text||'');
 });
}

function conflictingCodexTerms(event:AiHotEvent){
 const limited=/\b(?:only|paid|selected|eligible|except|excluding|subscribers?|plans?|plus|pro|enterprise|banked|free users?|limited to|restricted to|not available to|affected (?:teams?|accounts?|users?)|for (?:some|certain)|(?:accounts?|users?|teams?) (?:will not|won['’]t|cannot|can['’]t))\b/i;
 const uncertain=/[?？]|\b(?:cancel(?:l?ed)?|postpone[ds]?|delay(?:ed)?|might|maybe|perhaps)\b/i;
 const restrictedZh=/仅(?:限|向|供|面向|针对|对|给)|只(?:限|向|供|面向|针对|对|给)|不含|除外|不适用|不包括|不享受|受影响的?(?:团队|用户|账户|账号)|[?？]/;
 if(restrictedZh.test(event.title??''))return true;
 return event.posts.some(post=>{
  const text=post.fullOriginalText||post.originalText||'';
  return deniesReset(text)||limited.test(text)||uncertain.test(text)||restrictedZh.test(post.fullText||post.text||'');
 });
}
/** X oEmbed omits reply recipients. A reply can corroborate a specific announcement,
 * never start a round on its own. Keep the full reply as evidence, the root as the clock. */
function codexReplyTime(input:PostInput,event:AiHotEvent,id:string,body:string,timestamp:number){
 const own=event.posts.find(p=>p.id===id),p=event.presentation,s=event.schedule;
 const match=/^@(\w{1,15})\s+(.+)$/s.exec(own?.fullOriginalText??'');
 if(!match||!own||own.action!=='announce'||own.stage!=='预告'||event.type!=='direct_reset'||
    !p?.kindExplicit||p.timeInferred!==false||p.formUnclear!==false||event.scope?.trim()||
    p.scopeLabel||p.audienceZh||p.exceptionsZh||input.sourceFetch.truncated||
    input.sourceFetch.method!=='first_party_embed'||!input.sourceFetch.sourceVerified)return;
 const endpoint=new URL(input.sourceFetch.fetchedUrl);
 const recipient=own.context?.[0];
 if(endpoint.origin!=='https://publish.x.com'||endpoint.pathname!=='/oembed'||
    officialStatusKey(endpoint.searchParams.get('url')??'')!==officialStatusKey(input.url)||
    recipient?.relation!=='reply'||recipient.author?.replace(/^@/,'').toLowerCase()!==match[1].toLowerCase()||
    match[2].trim()!==body||!/^(?:tomorrow\s*=\s*reset|we will reset(?: again)? tomorrow)[.!]?$/i.test(body))return;
 const tomorrow=dayAfter(resetPacificDay(new Date(timestamp)));
 const scheduled=s?.precision==='deadline'&&s.through?resetPacificDay(new Date(Date.parse(s.through)-1000)):scheduledDay(event);
 const confirmed=event.status==='confirmed'&&event.confirmedAt?resetPacificDay(new Date(event.confirmedAt)):undefined;
 if((confirmed??scheduled)!==tomorrow||scheduled&&scheduled!==tomorrow)return;
 if(conflictingCodexTerms(event))return;
 // If this is itself the initial post, require AIHOT confirmation with a distinct
 // first-party update in the same event. A future plan or a progress post alone is never enough.
 if(!input.leadUrl){
  if(event.status!=='confirmed'||Math.abs(Date.parse(event.createdAt)-timestamp)>60000)return;
  const update=codexExecutionPost(event,input.url);
  const proof=input.supportingPosts?.find(x=>x.url===update?.url);
  if(!update||!proof||proof.sourceFetch.truncated||!update.fullOriginalText||
    proof.sourceText.split('\n').slice(2).join('\n').replace(/\s*https:\/\/t\.co\/\w+\s*$/,'').trim()!==update.fullOriginalText.trim())return;
  checkPostHeader(proof,AIHOT_RESET_PROFILES.codex);
  return timestamp;
 }
 const root=event.posts.find(x=>x.url===input.leadUrl);
 const proof=input.supportingPosts?.find(x=>x.url===input.leadUrl);
 if(!root||!proof||root.action!=='announce'||root.stage!=='预告'||!root.fullOriginalText||
    !own.context?.some(x=>x.relation==='reply'&&x.id===root.id&&x.author?.replace(/^@/,'').toLowerCase()==='thsottiaux'&&x.originalText===root.fullOriginalText))return;
 const header=checkPostHeader(proof,AIHOT_RESET_PROFILES.codex);
 const prefix=fold(header.body.replace(/(?:…|\.\.\.)$/,''));
 const source=new URL(proof.sourceFetch.fetchedUrl);
 if(source.origin!=='https://publish.x.com'||source.pathname!=='/oembed'||!proof.sourceFetch.sourceVerified||
    proof.sourceFetch.method!=='first_party_embed'||officialStatusKey(source.searchParams.get('url')??'')!==officialStatusKey(root.url)||
    header.id!==root.id||header.timestamp>=timestamp||Math.abs(Date.parse(event.createdAt)-header.timestamp)>60000||
    resetPacificDay(new Date(header.timestamp))!==resetPacificDay(new Date(timestamp))||
    !proof.sourceFetch.truncated||!/(?:…|\.\.\.)$/.test(header.body)||prefix.length<80||
    !fold(root.fullOriginalText).startsWith(prefix)||!mentionsReset(root.fullOriginalText))return;
 return header.timestamp;
}
/**
 * AIHOT's own reading of the event decides (admin rule 2026-10-22): employee English is too loose and figurative for
 * patterns ("but no, it's reset day" read as a denial on Day 17). The type, status and time come from AIHOT, the
 * Chinese note must state a reset, and the fetched post must be the one AIHOT describes. Anything else is reviewed.
 */
function readAiHotEvent(event:AiHotEvent,postId:string,body:string,profile:AiHotResetProfile,author:string,corroborated=false):ResetReading {
 const banked=event.type==='reset_credit';
 if(event.type!=='direct_reset'&&!banked)throw new AiHotResetReviewRequired(`AIHOT 事件类型 ${event.type} 不在自动范围，保留常规审核`);
 if(!['announced','confirmed'].includes(event.status))throw new AiHotResetReviewRequired(`AIHOT 事件状态 ${event.status} 不在自动范围，保留常规审核`);
 if(profile.product==='codex'&&event.status==='announced'&&event.confirmedAt)throw new AiHotResetReviewRequired('AIHOT 预告状态与确认时刻冲突，保留常规审核');
 const handle=(url:string)=>officialStatusKey(url)?.split('/')[1]??'',registered=(name:string)=>profile.handles.includes(name.replace(/^@/,'').toLowerCase());
 if(event.posts.some(p=>!registered(handle(p.url))))throw new AiHotResetReviewRequired('AIHOT 事件含非登记员工的帖子，保留常规审核');
 // Same-author reply parents are the announcement itself (Day 13); quoted posts may be an older round and stay out.
 const parents=event.posts.flatMap(p=>(p.context??[]).filter(c=>c.relation==='reply'&&!!c.author&&registered(c.author)));
 const own=event.posts.find(p=>p.id===postId),parent=parents.find(c=>c.id===postId);
 if(profile.product==='codex'&&(own?.action==='progress'||own?.stage==='进展'))throw new AiHotResetReviewRequired('进度帖不能作为独立的 Codex 重置公告');
 const original=own?own.fullOriginalText||own.originalText:parent?.originalText;
 if(own?handle(own.url)!==author||officialStatusKey(own.url)?.split('/').at(-1)!==postId:parent?.author?.replace(/^@/,'').toLowerCase()!==author)throw new AiHotResetReviewRequired('AIHOT 事件不包含这条原帖，保留常规审核');
 if(/\b(?:was going to reset|no (?:banked |global )?reset (?:today|this time)|won['’]t (?:be )?reset(?:ting)?|reset (?:is |was )?(?:cancelled|canceled|postponed)|reset(?:s)? (?:every (?:day|week|month)|daily|weekly)(?! (?:usage |rate )?limits))\b/i.test(body))throw new AiHotResetReviewRequired('原帖不是确定的独立重置');
 if(!corroborated&&(!original||!fold(original)||!fold(body).includes(fold(original))))throw new PostMismatch('AIHOT 记录的原文与原帖不一致，保留常规审核');
 const mention=/^@(\w+)/.exec(body)?.[1];
 if(mention&&!registered(mention))throw new AiHotResetReviewRequired('员工回复他人的帖子，不是独立公告，保留常规审核');
 // AIHOT's Chinese title and notes together are its reading; a figurative post ("piggy bank") still says 重置 there.
 const notes=[event.title??'',...event.posts.map(p=>p.fullText||p.text||''),...parents.map(c=>c.text??'')].filter(Boolean).join('\n');
 if(!/重置/.test(notes))throw new AiHotResetReviewRequired('AIHOT 中文备注未写明重置，保留常规审核');
 if(/取消|推迟|延期|延后|暂停|改期|撤回|搁置|不确定|尚未确定|还没定|可能会|也许|或许/.test(notes))throw new AiHotResetReviewRequired('AIHOT 中文备注含取消、推迟或不确定，保留常规审核');
 if(/(?:不会|不再|没有|没|未|无法|不)(?:进行|再)?(?:重置|发卡)/.test(notes))throw new AiHotResetReviewRequired('AIHOT 中文备注否定了重置，保留常规审核');
 const p=event.presentation;
 if([p?.phase,p?.status].some(v=>/cancel|postpon|delay|uncertain/i.test(v??''))||/\b(?:perhaps|maybe|might|may)\b[^.!?\n]{0,70}\b(?:a |the |banked )?reset\b|\b(?:cancelled|canceled|postponed)\b[^.!?\n]*\breset\b/i.test(body))throw new AiHotResetReviewRequired('重置取消、推迟或不确定，保留常规审核');
 // Only a positive announcement can override incidental references to earlier/later rounds.
 const explicit=p?.kindExplicit===true&&p.formUnclear===false&&p.timeInferred===false
  &&/\b(?:reset(?:s)? (?:is online|lands?|landing|will land|has landed|is live)|resetting (?:\w+ ){0,3}quota[s]?|(?:giving|adding|issuing|granting) [^.!?\n]{0,50}reset)\b/i.test(body)
  &&!/\b(?:previous|last|next|second|another round|yesterday|no|not|never|won['’]t|every day|every week|daily|weekly reset)\b[^.!?\n]*\breset\b|\breset\b[^.!?\n]*\b(?:cancelled|postponed|every|daily|next week|yesterday)\b/i.test(body);
 if(!explicit&&/下周|下次|下一次|以后|将来|改天|过几天/.test(notes))throw new AiHotResetReviewRequired('AIHOT 中文备注指向以后的重置，保留常规审核');
 // Claude names its quotas "5 小时和每周的用量限额"; for the feeds added 2026-11-22 that limit name is not a schedule.
 const schedule=profile.product==='codex'?notes:notes.replace(/每周(?:的)?(?:用量|速率|使用)?(?:限额|限制|额度)/g,'限额');
 if(/(?:每天|每日|每周|每月|每隔)[^。！？\n]{0,12}重置|重置[^。！？\n]{0,12}(?:每天|每日|每周|每月)/.test(schedule))throw new AiHotResetReviewRequired('AIHOT 中文备注是周期安排，保留常规审核');
 if(!explicit&&/(?:昨天|(?<![送加附带])上次|之前|此前|前几天)[^。！？\n]{0,12}重置/.test(notes))throw new AiHotResetReviewRequired('AIHOT 中文备注提及既往重置，需核对是否为同轮次进度');
 // Confirmation time when AIHOT has one; a deadline ("before 10am") counts for the day it closes; otherwise the start.
 const s=event.schedule,at=event.confirmedAt?Date.parse(event.confirmedAt):s?.precision==='deadline'&&s.through?Date.parse(s.through)-1000:Date.parse(s?.from??s?.through??event.createdAt);
 // Tibo numbers his rounds ("Day 15 /"); the other feeds have no such series.
 const number=profile.product!=='codex'?null:/\bday\s*(\d+)\s*\//i.exec(body)?.[1]??/第\s*(\d+)\s*天/.exec(notes)?.[1]??null;
 // Announced but not yet confirmed, with a landing deadline: coming soon until it lands (2026-10-23).
 // Date-only is an exclusive Pacific day boundary, not a prediction of the landing time.
 const dated=profile.product==='codex'&&!banked&&p?.timeInferred===false&&scheduledDay(event);
 const landsBy=event.status==='announced'&&!event.confirmedAt&&(s?.precision==='deadline'||dated)&&s?.through?new Date(Date.parse(s.through)).toISOString():undefined;
 const scope=event.scope?.trim();
 return {banked,number,eventDay:resetPacificDay(new Date(at)),...(landsBy?{landsBy}:{}),...(scope?{scope}:{})};
}
/** Internal only. The ingestion endpoint cannot supply external corroboration. */
export type PeerReading={at:number;credit:boolean;both?:boolean;alsoAt?:number[]};
export const mentionsReset=(text:string)=>/\breset(?:s|ting)?\b/i.test(text.replace(/https?:\/\/\S+|\breset (?:your |a |the )?password\b/gi,''));
export function deniesReset(text:string){
 return text.split(/[.!?;\n]/).some(sentence=>
  !/\b(?:next|second|another|yesterday|previous) reset\b/i.test(sentence)&&
  /\b(?:no (?:more |extra |global |usage |quota |limit |banked |additional )*resets?\b|(?:won['’]t|will not|not going to|cannot|didn['’]t|not) (?:be |do a |doing a |issue a |issuing a )?reset(?:ting)?\b|(?:cancel(?:ling|led|ing|ed)?|postpon\w*|delay\w*) (?:the |this |today['’]s |our )*reset\b|reset(?:s)? (?:is |was |has been |will be |for today |today )*(?:cancelled|canceled|postponed|delayed|not happening|won['’]t happen|will not happen)\b)/i.test(sentence));
}
function readStaffText(body:string,timestamp:number,peer?:PeerReading):ResetReading {
 // Employee announcements can include conversational text and line breaks before the reset.
 const numbered=/\bday\s*(\d+)\s*\/[\s\S]*?\breset\b/i.exec(body);
 const banked=/\b(?:loading|issuing|giving|granting|adding)\b[\s\S]{0,180}\bbanked reset\b/i.test(body);
 if(peer){
  if(timestamp<peer.at-36*3600000||timestamp>peer.at+12*3600000||deniesReset(body)||!peer.both&&!mentionsReset(body))
   throw new AiHotResetReviewRequired('原帖未确认本次重置');
  return {banked:peer.credit,number:numbered?.[1]??null,eventDay:resetPacificDay(new Date(peer.at))};
 }
 if(!numbered&&!banked&&!/\bglobal reset\b/i.test(body))throw new AiHotResetReviewRequired('只有进度、计划或未知重置形式，保留常规审核');
 // Check the whole sentence so admitting longer announcements cannot hide a distant denial.
 const statements=body.replace(/\.{2,}|…+/g,' ').replace(/\s+/g,' ');
 const nearbyUncertain=/\b(?:no|not|never|cancelled|canceled|won['’]t|might|may)\b.{0,40}\breset\b|\breset\b.{0,30}\b(?:every|daily|twice|two times|week|next week)\b|\b(?:every|daily|twice)\b.{0,30}\breset\b/i.test(body);
 if(nearbyUncertain||/\b(?:no|not|never|cancelled|canceled|won['’]t|might|may)\b[^.!?]*\breset\b|\breset\b[^.!?]*\b(?:every|daily|twice|two times|week|next week)\b|\b(?:every|daily|twice)\b[^.!?]*\breset\b/i.test(statements))throw new AiHotResetReviewRequired('非确定单次重置，保留常规审核');
 if(/\breset\b[^.!?]*\b(?:not|never|no|cannot|won['’]t|isn['’]t|cancel\w*|might|may)\b/i.test(statements))throw new AiHotResetReviewRequired('已取消或不确定重置，保留常规审核');
 if(/\b(?:yesterday|previous|last|earlier|prior)\b[^.!?]*\breset\b|\breset\b[^.!?]*\b(?:yesterday|previously|last night)\b/i.test(statements))throw new AiHotResetReviewRequired('提及既往重置，需核对是否为同轮次进度');
 const resetStatements=(statements.match(/[^.!?]+[.!?]?/g)??[]).filter(sentence=>/\breset\b/i.test(sentence));
 if(resetStatements.some(sentence=>sentence.endsWith('?')||/\b(?:any updates?|updates? on|status of|checking on|waiting for|awaiting|propagat\w*|rollout|rolling out|in progress)\b/i.test(sentence)))throw new AiHotResetReviewRequired('只有重置进度或提问，保留常规审核');
 const schedule=body.replace(/\bsee you(?: again)? tomorrow\b/gi,'');
 const tomorrow=/(?:reset|land(?:ing)?|arriv(?:e|ing)|be there|available)[^.!?\n]{0,60}\btomorrow\b|\btomorrow\b[^.!?\n]{0,60}(?:reset|land(?:ing)?|arriv(?:e|ing))/i.test(schedule);
 const date=new Date(timestamp);if(tomorrow)date.setUTCDate(date.getUTCDate()+1);
 return {banked,number:numbered?.[1]??null,eventDay:resetPacificDay(date)};
}
const months=['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
/** "Use it anytime before December 10 at 2:00PM PT" → the last day a banked reset can be used, on or after the issue day. */
export function useByDays(body:string,eventDay:string):string[] {
 const days:string[]=[];
 for(const sentence of body.split(/[!?;\n]|\.(?=\s+[A-Z]|$)/)){
  for(const m of sentence.matchAll(/\b(?:(?:use|apply|redeem)\s+(?:(?:your|a|the|this|free|limit|holiday|fable)\s+)*(?:resets?|it|them)\s+(?:(?:at )?any ?time\s+)?(?:before|by|until|through)|resets?\s+expires?(?: on)?)\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(\d{4}))?/gi)){
   const date=(year:number)=>`${year}-${String(months.indexOf(m[1].toLowerCase())+1).padStart(2,'0')}-${m[2].padStart(2,'0')}`,year=Number(eventDay.slice(0,4));
   const value=m[3]?date(Number(m[3])):date(year)<eventDay?date(year+1):date(year);
   const parsed=new Date(value+'T00:00:00Z');
   if(Number.isFinite(+parsed)&&parsed.toISOString().slice(0,10)===value)days.push(value);
  }
 }
 return days;
}
function checkPostHeader(input:z.infer<typeof post>,profile:AiHotResetProfile){
 const key=officialStatusKey(input.url),id=key?.split('/').at(-1),author=key?.split('/')[1]??'',at=xPostTime(input.url);
 if(!id||!profile.handles.includes(author)||at==null)throw Error(profile.product==='codex'?'不是登记的 Tibo 重置原帖':`不是登记的 ${profile.label} 重置原帖`);
 const lines=input.sourceText.split('\n');
 if(lines[0].toLowerCase()!=='@'+author)throw Error('原帖作者不符');
 const timestamp=Date.parse(lines[1]);
 if(!Number.isFinite(timestamp)||Math.abs(timestamp-at)>60000)throw Error('发布时间与原帖 ID 不符');
 // The fetched post binds author, ID and time; AIHOT's event, when supplied, decides what it announces and when.
 const body=lines.slice(2).join('\n').trim();
 return {id,author,lines,body,timestamp};
}
function readPost(input:PostInput,profile:AiHotResetProfile,event?:AiHotEvent,peer?:PeerReading){
 const {id,author,lines,body,timestamp}=checkPostHeader(input,profile);
 // X oEmbed flags any trailing ellipsis, including an unrelated paragraph after a complete announcement.
 // Require the entire AIHOT reset sentence and still check the card deadline below.
 if(input.sourceFetch?.truncated){
  const fetched=new URL(input.sourceFetch.fetchedUrl),own=event?.posts.find(p=>p.id===id);
  if(input.sourceFetch.method!=='first_party_embed'||fetched.origin!=='https://publish.x.com'||fetched.pathname!=='/oembed'||
   !/(?:…|\.\.\.)(?:\s*https:\/\/t\.co\/\w+)*$/.test(body)||!(peer?peer.both||mentionsReset(body):/\breset(?:s|t?ing)?\b/i.test(own?.fullOriginalText||own?.originalText||'')))
   throw new PostMismatch('官方原帖正文被截断，保留常规审核');
 }
 const originalAt=event&&profile.product==='codex'?codexReplyTime(input,event,id,body,timestamp):undefined;
 const reading=event?readAiHotEvent(event,id,body,profile,author,originalAt!=null):readStaffText(body,timestamp,peer);
 return {reading,id,author,lines,body,timestamp:originalAt??timestamp};
}
const monthDay=(value:string)=>`${Number(value.slice(5,7))} 月 ${Number(value.slice(8,10))} 日`;
/** A deterministic template for independent announcements, never model-generated fields or progress replies. */
export function readAiHotReset(input:AiHotResetInput,peer?:PeerReading):{offer:OfferIn;scope?:string} {
 const profile=AIHOT_RESET_PROFILES[input.product??'codex'],codex=profile.product==='codex';
 if(!input.aihotEvent&&!codex&&!peer)throw new AiHotResetReviewRequired('没有 AIHOT 事件判定，保留常规审核');
 const {reading:{banked,number,eventDay,landsBy,scope},id,author,lines,body,timestamp}=readPost(input,profile,input.aihotEvent,peer);
 const presentation=input.aihotEvent?.presentation;
 // Short confirmations need their verified author and publication time for context.
 let quote=peer&&body.length<12?input.sourceText:body,useBy:string|null=null,termsBenefit=false;
 if(banked&&(profile.product==='antigravity'||profile.product==='grok'))throw new AiHotResetReviewRequired(`${profile.label} 重置卡没有自动模板，保留常规审核`);
 if(banked&&profile.product==='claude'){
  const deadline=presentation?.redeemBefore;
  const dates=useByDays(body,eventDay);
  if(peer){
   const unique=[...new Set(dates)];
   if(unique.length===1&&unique[0]>=eventDay)useBy=unique[0];
  }else if(deadline){
   for(const other of input.supportingPosts??[])dates.push(...useByDays(readPost(other,profile,input.aihotEvent).body,eventDay));
   const terms=dates.length?'':input.terms?.sourceText??'';
   dates.push(...useByDays(terms,eventDay));
   useBy=resetPacificDay(new Date(deadline));
   if(useBy<eventDay||dates.some(d=>d!==useBy))throw new AiHotResetReviewRequired('Claude 重置卡使用期限冲突，保留常规审核');
   if(!/\bresets?\b/i.test(body)){
    const excerpt=terms.match(/[^.!?\n]*\bresets?\b[^.!?\n]*[.!?]?/i)?.[0].trim();
    if(!excerpt)throw new PostMismatch('官方正文未写明重置');
    quote=excerpt;termsBenefit=true;
   }
  }else useBy=dates[0]??null;
  if(!peer&&!dates.length)throw new AiHotResetReviewRequired('Claude 重置卡未写明使用期限，保留常规审核');
 }
 const claimEnd=useBy??eventDay;
 const known=<T>(value:T)=>({state:'known' as const,value,evidenceRefs:['benefit']});
 const unknown={state:'unknown'} as const;
 const facts:CanonicalTermsV1={schemaVersion:'terms-v1',issuerProductId:known(profile.platformId),mechanism:known('extra_reset'),benefitPools:[],eligibility:unknown,geography:unknown,claimChannels:unknown,costs:unknown,
  claimWindow:known({startsAt:eventDay,endsAt:claimEnd,timezone:'America/Los_Angeles'}),occurrenceAnchor:termsBenefit?unknown:{state:'known',value:lines[1],evidenceRefs:['publication']}};
 // This observation is complete for the matched announcement. Preserve the raw oEmbed flag on the saved input.
 const sourceFetch=input.sourceFetch?.truncated?{...input.sourceFetch,truncated:false}:input.sourceFetch;
 const common={platformId:profile.platformId,sourceId:profile.source,firstChannel:'aihot',identityFacts:facts,sourceText:input.sourceText,sourceFetch,
  type:'perk',modalities:['text'],models:[],tags:['reset'],claimMethod:'auto',requirements:['net'],claimStart:eventDay,claimEnd,endKind:'date',sourceTz:'America/Los_Angeles',publishedAt:new Date(timestamp).toISOString(),creditValidity:null,usdEstimate:null,usdMax:null};
 const evidence=(tier:'staff'|'official')=>({url:input.url,tier,capturedAt:input.capturedAt,...(landsBy?{landsBy}:{}),excerpts:{benefit:quote}});
 if(codex){
  // The policy establishes a dated event. The primary quote remains the actual original text.
  const suffix=number?`Day ${number} `:'';
  return {offer:offerIn.parse({id:`openai-aihot-reset-${id}`,...common,
   title:`Tibo ${suffix}Codex ${banked?'重置卡发放':'使用额度重置'}`,audience:'unclear',
   valueText:`Tibo 宣布${suffix}${banked?'发放一次可储存的额度重置卡':'一次 Codex 使用额度重置'}；具体适用账号与恢复后可用量以账号用量页面为准。`,
   steps:['登录 Codex，查看账号用量页面中的本轮重置结果。'],evidence:evidence('staff'),
   valuationFactors:{kind:'plan',price:{catalogId:'chatgpt-plus.amount'},billingPeriod:'month',benchmark:'plan_fraction',referencePlan:'ChatGPT Plus',denominator:{ruleId:'plan_fraction_quarter'},sources:[{id:'benefit',url:input.url,checkedAt:input.capturedAt,excerpt:quote,priceBasis:'管理员授权的单次重置套餐四分之一参照，非官方赠金面额'}]},
  }),...(scope?{scope}:{})};
 }
 // Only Codex has an authorized valuation rule; the other feeds publish without an estimate.
 const audience=/\b(?:everyone|everybody|all (?:users|accounts|plans))\b/i.test(body)?'all':'unclear',offerId=`${profile.platformId}-aihot-${profile.product}-reset-${id}`;
 if(profile.product==='antigravity')return {offer:offerIn.parse({id:offerId,...common,audience,
  title:`Antigravity 使用额度重置（${monthDay(eventDay)}）`,
  valueText:'Varun Mohan 宣布一次 Antigravity 使用额度重置；具体适用账号与恢复后可用量以账号用量页面为准。',
  steps:['打开 Antigravity，在用量页面查看本轮重置后的额度。'],evidence:evidence('staff')}),...(scope?{scope}:{})};
 // @bot is the Grok Bot account (X business label: SpaceX Super Intelligence), registered as an xAI official handle 2026-11-23.
 if(profile.product==='grok')return {offer:offerIn.parse({id:offerId,...common,audience,
  title:`Grok Bot 用量限额重置（${monthDay(eventDay)}）`,
  valueText:'Grok Bot 官方宣布一次用量限额重置；具体适用账号与恢复后可用量以 Grok Bot 用量页面为准。',
  steps:['打开 Grok Bot，查看本轮重置后的用量限额。'],evidence:evidence('official')}),...(scope?{scope}:{})};
 const condition=input.terms&&presentation?.audienceZh?`${presentation.audienceZh}例外见官方条款。`:'';
 if(termsBenefit){
  common.sourceText=input.terms!.sourceText;common.sourceFetch=input.terms!.sourceFetch;
 }
 const undatedPeerCard=peer&&banked&&!useBy;
 const who=termsBenefit?'Claude 官方':author==='claudedevs'?'Claude 官方':'Anthropic 员工 Lydia Hallie';
 return {offer:offerIn.parse({id:offerId,...common,audience,
  title:undatedPeerCard?`Claude 免费重置卡发放（${monthDay(eventDay)}）`:useBy?`Claude 免费重置卡发放（${monthDay(useBy)}前使用）`:`Claude 用量限额重置（${monthDay(eventDay)}）`,
  valueText:undatedPeerCard?`${who}宣布发放用量重置卡，适用账号和使用期限以账号用量页面为准。`:useBy?`${who}宣布发放一次可自选时间使用的用量重置，须在太平洋时间 ${monthDay(useBy)}截止前使用；适用套餐见资格要求，具体以 Claude 用量页面为准。${condition}`:`${who}宣布一次 Claude 用量限额重置；适用账号与恢复后可用量以 Claude 用量页面为准。`,
  steps:undatedPeerCard?['登录 Claude，在 Settings → Usage 查看可用的重置和使用期限。']:useBy?['登录 Claude，在 Settings → Usage 查看可用的重置。',`在太平洋时间 ${monthDay(useBy)}截止前选择使用重置。`]:['登录 Claude，在 Settings → Usage 查看重置后的用量限额。'],
  evidence:termsBenefit?{...evidence('official'),url:input.terms!.sourceFetch.finalUrl}:evidence(author==='claudedevs'?'official':'staff')}),...(scope?{scope}:{})};
}
export const buildAiHotReset=(input:AiHotResetInput):OfferIn=>readAiHotReset(input).offer;
