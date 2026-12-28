import {Hono} from 'hono';
import {aiHotEventSchema,aiHotResetInput,type PeerReading,readAiHotReset,aiHotResetProfileForVersion,AIHOT_RESET_PROFILES,type AiHotResetInput,type AiHotResetProduct,type AiHotResetProfile} from '../shared/aihot-reset';
import {urlKey} from '../shared/screening/gate0';
import {officialTier} from '../shared/official-review';
import {officialStatusKey} from '../shared/dedupe';
import {withMembershipFacts} from '../shared/identity/membership';
import {formatMembership,type MembershipRequirement} from '../shared/membership';
import {sha256,stableJson} from '../shared/identity/normalize';
import type {Env} from './index';
import {IdentityStore,IdentityError} from './identity/store';
import {IdentityService} from './identity/service';
import {verifyFetchProvenance} from './identity/fetch-provenance';
import {IdentityQueryBudgetError} from './identity/budget';
import {aggregateIdentityLead} from './identity/leads';
import {readMembershipCatalog} from './membership';
interface Result {outcome:string;candidateId?:string;offerId?:string;reason?:string}
async function requirePolicy(env:Env,profile:AiHotResetProfile){
 const source=await env.DB.prepare('SELECT kind,url,enabled,auto_publish FROM sources WHERE id=?').bind(profile.source).first<{kind:string;url:string;enabled:number;auto_publish:number}>();
 if(!source?.enabled||!source.auto_publish||source.kind!=='aihot'||source.url!==profile.url)throw new IdentityError(409,`AIHOT ${profile.label} reset 自动上架未启用`);
 if(env.IDENTITY_MODE!=='enforce'||!(env.IDENTITY_CANARY_PLATFORMS??'').split(',').some(p=>['*',profile.platformId].includes(p.trim())))throw new IdentityError(409,`${profile.platformId} 身份去重未启用`);
}
// A stored candidate is resumable only while the administrator still enables its evidence lane.
const peerGuard=`EXISTS(SELECT 1 FROM sources s,json_each(s.config,'$.events') j
 WHERE s.kind='reset_peer' AND s.tier='lead' AND s.enabled=1 AND j.value->>'url'=? AND j.value->>'product'=?
 AND j.value->>'at'=? AND j.value->>'credit'=?)`;
const peerArgs=(url:string,profile:AiHotResetProfile,peer:PeerReading)=>[url,profile.product,peer.at,Number(peer.credit)];
const productOf=(value:unknown):AiHotResetProduct=>{const product=String(value??'codex');if(!(product in AIHOT_RESET_PROFILES))throw new IdentityError(400,'未知的 AIHOT 重置产品');return product as AiHotResetProduct;};
async function peers(env:Env,profile:AiHotResetProfile,url:string,eventDay:string,exclude=''){
 const rows=await env.DB.prepare("SELECT id,review_state,evidence FROM offers WHERE platform_id=? AND tags LIKE '%reset%' AND id<>? AND (claim_start=? OR json_extract(evidence,'$.url')=?) LIMIT 41").bind(profile.platformId,exclude,eventDay,url).all<{id:string;review_state:string;evidence:string}>();
 const key=officialStatusKey(url);
 const exact=rows.results.find(p=>key?officialStatusKey(JSON.parse(p.evidence).url)===key:JSON.parse(p.evidence).url===url);
 return {exact,ambiguous:rows.results.length>0};
}
/** Plan names each product's posts use, and how they map onto the verified membership catalog. Antigravity has none. */
const PLAN_RULES:Partial<Record<AiHotResetProduct,{product:string;named:(clauses:string)=>string[];match:(wanted:string,key:string)=>boolean}>>={
 codex:{product:'ChatGPT',
  named:planClauses=>[...planClauses.matchAll(/\b(?:ChatGPT\s+)?(Plus|Pro(?:\s?(?:100|200|500))?|Go|Business(?:\s+Premium)?|Enterprise|Edu)\b/gi)].filter(m=>m[1].toLowerCase()!=='go'||/^ChatGPT\s+Go/i.test(m[0])||/^\s+(?:users?|subscribers?|accounts?|members?|plans?)\b/i.test(planClauses.slice(m.index!+m[0].length))||/\b(?:for|only|on)\s*$/i.test(planClauses.slice(Math.max(0,m.index!-20),m.index))).map(m=>m[1].replaceAll(' ','').toLowerCase()),
  match:(wanted,key)=>key===wanted||wanted==='pro'&&/^pro(?:100|200|500)?$/.test(key)},
 // Max and Team each cover both catalog tiers. Seat-based Enterprise maps to Claude Enterprise.
 claude:{product:'Claude',
  named:planClauses=>[...planClauses.matchAll(/\b(?:Claude\s+)?(Pro|Max(?:\s?(?:5x|20x))?|Team(?:\s+(?:Standard|Premium))?|Enterprise|Ultra)\b/gi)].map(m=>m[1].replaceAll(' ','').toLowerCase()),
  match:(wanted,key)=>key===wanted||wanted==='max'&&/^max(?:5x|20x)$/.test(key)||wanted==='team'&&/^team(?:standard|premium)$/.test(key)},
};
async function termsSource(env:Env,profile:AiHotResetProfile,input:AiHotResetInput):Promise<{id?:string}|null>{
 const url=input.aihotEvent?.presentation?.termsUrl;
 if(!input.terms||!url||profile.product!=='claude'||input.aihotEvent?.type!=='reset_credit'||!input.aihotEvent.presentation?.redeemBefore)return null;
 const {sourceText,sourceFetch}=input.terms,final=sourceFetch.finalUrl;
 const article=(u:string)=>new URL(u).pathname.match(/^\/en\/articles\/(\d+)(?:-|\/|$)/)?.[1];
 if(url!==final&&(!article(url)||article(url)!==article(final)||new URL(url).origin!==new URL(final).origin))return null;
 const proof=await verifyFetchProvenance(sourceFetch,url,final,sourceText);
 if(!proof.valid||!proof.direct||!['direct','readability','jina'].includes(sourceFetch.method))throw new IdentityError(400,'官方条款抓取证明无效');
 const platform=await env.DB.prepare('SELECT id,name,site,x_handles,staff_handles FROM platforms WHERE id=?').bind(profile.platformId).first<{id:string;name:string;site:string;x_handles:string;staff_handles:string}>();
 if(!platform)return null;
 const issuer={...platform,xHandles:JSON.parse(platform.x_handles),staffHandles:JSON.parse(platform.staff_handles)};
 if([input,...input.supportingPosts??[]].some(post=>!officialTier(post.url,issuer,[])))return null;
 const sources=await env.DB.prepare('SELECT id,url,tier FROM sources WHERE platform_id=?').bind(profile.platformId).all<{id:string;url:string;tier:string}>();
 const trusted=(sources:{url:string;tier:string}[])=>[url,final].every(u=>officialTier(u,issuer,sources));
 return trusted([])?{}:sources.results.find(source=>trusted([source]))??null;
}
export async function prepareAiHotReset(env:Env,raw:AiHotResetInput,peer?:PeerReading):Promise<Result>{
 const profile=AIHOT_RESET_PROFILES[productOf(raw?.product)];
 await requirePolicy(env,profile);const input=aiHotResetInput.parse(raw),{offer,scope}=readAiHotReset(input,peer);
 for(const post of [input,...input.supportingPosts??[]]){
  const fetch=post===input&&offer.evidence.url===input.url?offer.sourceFetch!:post.sourceFetch;
  const proof=await verifyFetchProvenance(fetch,post.url,post.url,post.sourceText);
  if(!proof.valid||!proof.direct||post.sourceFetch.method!=='first_party_embed')throw new IdentityError(400,'官方原帖抓取证明无效');
 }
 const terms=input.terms?await termsSource(env,profile,input):null;
 if(input.terms&&!terms)return {outcome:'manual',reason:'官方条款地址未登记或跳转到其他文章'};
 if(input.leadUrl&&!input.aihotEvent?.posts.some(p=>p.url===input.leadUrl))throw new IdentityError(400,'原线索不属于同一事件');
 if(peer){
  // Keep only the verified official URL in the existing reset lane. Never reopen a refused lead.
  await env.DB.prepare(`INSERT OR IGNORE INTO leads(origin,url,title,status,url_key)
   SELECT 'aihot',?,?,'reviewing',? WHERE ${peerGuard} AND NOT EXISTS(SELECT 1 FROM leads WHERE url_key=?)`)
   .bind(input.url,offer.title,urlKey(input.url),...peerArgs(input.url,profile,peer),urlKey(input.url)).run();
 }
 const lead=await env.DB.prepare("SELECT id,status,resolution FROM leads WHERE url=? AND origin='aihot'").bind(input.leadUrl??input.url).first<{id:number;status:string;resolution:string|null}>();
 if(!lead||lead.status==='rejected')throw new IdentityError(409,'没有可处理的 AIHOT 线索，或线索已有拒绝决定');
 const existing=await env.DB.prepare("SELECT c.id,o.id offerId,o.review_state FROM intake_candidates c LEFT JOIN benefit_entities e ON e.id=c.entity_id LEFT JOIN offers o ON o.id=e.canonical_offer_id WHERE c.extraction_version=? AND json_extract(c.raw_candidate_json,'$.candidate.id')=? AND json_extract(c.raw_candidate_json,'$.candidate.sourceId')=? LIMIT 1").bind(profile.extractionVersion,offer.id,profile.source).first<{id:string;offerId:string|null;review_state:string|null}>();
 if(existing){if(existing.review_state==='approved'&&lead.status!=='linked')await aggregateIdentityLead(env.DB,lead.id,false,{preserveRejected:true});return {outcome:existing.review_state==='approved'?'published':'resume',candidateId:existing.id,...(existing.offerId?{offerId:existing.offerId}:{})};}
 // A late report can use a different progress post across Pacific midnight.
 if(!peer){
  const recovered=await env.DB.prepare(`SELECT o.id FROM intake_candidates c JOIN benefit_entities e ON e.id=c.entity_id
   JOIN offers o ON o.id=e.canonical_offer_id WHERE c.extraction_version=? AND o.review_state='approved'
   AND o.withdrawn_at IS NULL AND e.state='active' AND abs((c.raw_candidate_json->>'$.candidate._resetPeer.at')-?)<=43200000 LIMIT 1`)
   .bind(profile.extractionVersion,Date.parse(offer.publishedAt!)).first<{id:string}>();
  if(recovered)return {outcome:'manual',reason:'附近已有外部重置记录补录，需核对轮次'};
 }
 const prior=await peers(env,profile,offer.evidence.url,offer.claimStart!);
 if(prior.exact){
  if(prior.exact.review_state==='approved'){
   // An exact official URL is sufficient to associate this new discovery without changing reviewed fields.
   const old=lead.resolution?JSON.parse(lead.resolution):null;
   if(old?.identityTaskIds?.length)return {outcome:'manual',reason:'线索仍有独立身份任务，不能整体覆盖'};
   if(lead.status!=='linked'){const resolution={status:'linked',jobId:'aihot-reset-known:'+lead.id,attempts:0,inconclusive:0,checkedAt:input.capturedAt,nextAttemptAt:null,reason:`AIHOT ${profile.label} 原帖与已上架重置证据相同`,queries:[],candidates:[],offerIds:[prior.exact.id],originOfferIds:[prior.exact.id]};await env.DB.prepare("UPDATE leads SET status='linked',offer_id=?,resolution=? WHERE id=? AND status=? AND coalesce(resolution,'')=coalesce(?, '')").bind(prior.exact.id,JSON.stringify(resolution),lead.id,lead.status,lead.resolution).run();}
   return {outcome:'published',offerId:prior.exact.id};
  }
  return {outcome:'manual',reason:'同原帖已有未批准记录，沿用既有审核决定'};
 }
 if(prior.ambiguous)return {outcome:'manual',reason:'同日已有重置，需区分同轮次进度与独立发放'};
 // The recurring policy authorizes only facts that this official announcement states explicitly.
 const rule=PLAN_RULES[profile.product];
 const paid=/\bpaid\s+(?:accounts|users|subscribers|subscriptions)\b/i.test(input.sourceText);
 const plansInTerms=input.terms&&rule&&rule.named(input.terms.sourceText).length;
 if(input.terms&&!plansInTerms&&offer.evidence.url!==input.url&&(scope||input.aihotEvent?.presentation?.scopeLabel))return {outcome:'manual',reason:'官方重置条款未写明适用套餐'};
 const planText=plansInTerms?input.terms!.sourceText:input.sourceText;
 const planClauses=planText.split(/[.!?;\n]/).filter(clause=>new RegExp(`\\b(?:subscribers?|users?|accounts?|members?|plans?|only|for|${rule?.product??'Google'})\\b`,'i').test(clause)).join('\n');
 const named=rule?rule.named(planClauses):/\bSuperGrok\b|\bX\s+Premium\b|\bPremium\+?\s+(?:users?|subscribers?)\b|\b(?:Google\s+)?AI\s+(?:Plus|Pro|Ultra)\b|\b(?:Plus|Pro|Ultra)\s+(?:users?|subscribers?|members?|plans?|tiers?)\b/i.test(planClauses)?['unmapped']:[];
 const label=input.aihotEvent?.presentation?.scopeLabel;
 if(profile.product==='claude'&&input.aihotEvent?.type==='reset_credit'&&label&&rule){
  const expected=new Set(rule.named(label)),actual=new Set(named);
  if(expected.size!==actual.size||named.some(name=>!expected.has(name)))return {outcome:'manual',reason:'AIHOT 与官方条款的套餐不一致'};
 }
 // "Only" restricts eligibility when its clause names who is eligible; "it only takes 15 mins" (Day 17) does not.
 const onlyAudience=/\bonly\b[^.!?;\n]*\b(?:users?|subscribers?|accounts?|members?|plans?|tiers?)\b|\b(?:users?|subscribers?|accounts?|members?|plans?|tiers?)\b[^.!?;\n]*\bonly\b/i.test(input.sourceText);
 if(/(?:selected|some|certain|eligible)\s+(?:accounts|users|subscribers)|(?:accounts|users|reset).{0,35}(?:except|excluding)/i.test(input.sourceText)||onlyAudience&&!paid&&!named.length)return {outcome:'manual',reason:'原帖含尚未结构化的资格限制'};
 // Feeds added 2026-11-22 also hold back "everyone affected" (Claude 2026-06-19) and any scope AIHOT recorded that the post leaves unstructured.
 if(profile.product!=='codex'&&/\baffected\b/i.test(input.sourceText))return {outcome:'manual',reason:'原帖只面向受影响的账号，保留常规审核'};
 if(paid||named.length){
  if(!rule)return {outcome:'manual',reason:`原帖含付费套餐资格，${profile.label} 没有已核实的会员映射`};
  const catalog=await readMembershipCatalog(env.DB),product=catalog.products.find(p=>p.name===rule.product&&p.status==='verified');
  if(!product)return {outcome:'manual',reason:`付费账号资格尚无已核实的 ${rule.product} 会员目录`};
  const broad=paid&&(!named.length||/\b(?:including|such as)\b/i.test(input.sourceText));
  const plans=catalog.plans.filter(p=>p.productId===product.id&&p.status==='verified'&&p.billing==='paid');
  const prefix=new RegExp(`^${rule.product}\\s*`,'i');
  const match=(wanted:string,p:typeof plans[number])=>[p.name,...p.aliases].some(name=>rule.match(wanted,name.replace(prefix,'').replaceAll(' ','').toLowerCase()));
  if(!broad&&named.some(name=>!plans.some(p=>match(name,p))))return {outcome:'manual',reason:'原帖具体套餐没有已核实的会员目录'};
  const selected=plans.filter(p=>named.some(name=>match(name,p))).map(p=>p.id);
  const membership:MembershipRequirement={schemaVersion:'membership-v1',status:'confirmed',catalogRevision:catalog.revision,anyOf:[{allOf:[{productId:product.id,scope:broad?'any_paid':'plans',planIds:broad?[]:selected,excludePlanIds:[]}]}],evidenceUrls:[plansInTerms?input.terms!.sourceFetch.finalUrl:input.url]};
  offer.membershipRequirement=membership;offer.requirements.push('member:'+formatMembership(membership,catalog));offer.identityFacts=withMembershipFacts(offer.identityFacts!,membership,['benefit']);
 }
 else if(profile.product!=='codex'&&scope)return {outcome:'manual',reason:`AIHOT 记录的适用范围（${scope}）未在原帖中写成可结构化的套餐`};

 const store=new IdentityStore(env.DB),request='aihot-reset:'+await sha256(stableJson(input));
 const useTerms=offer.evidence.url!==input.url;
 const obs=await store.recordObservation({requestId:request,originalUrl:offer.sourceFetch!.originalUrl,finalUrl:offer.evidence.url,text:offer.sourceText!,fetchKind:'direct',issuerProductId:profile.platformId,observedAt:input.capturedAt,truncated:false,fetchEvidence:offer.sourceFetch!,...(useTerms&&terms?.id?{sourceId:terms.id}:{})});
 const trust=await env.DB.prepare('SELECT trust_json FROM source_observations WHERE id=?').bind(obs.observationId).first<{trust_json:string}>();
 if(!trust||JSON.parse(trust.trust_json).sourceVerified!==true||JSON.parse(trust.trust_json).productId!==profile.platformId)throw new IdentityError(400,`原帖不是 ${profile.platformId} 已登记的官方或员工来源`);
 const quote=offer.evidence.excerpts.benefit!,start=offer.sourceText!.indexOf(quote);
 if(start<0)throw new IdentityError(400,'原文摘录未绑定');
 offer.leadId=lead.id;
 const publication=input.sourceText.split('\n')[1],offset=input.sourceText.indexOf(publication);
 const quotes=[{id:'benefit',start,end:start+quote.length,quote}];
 if(!useTerms)quotes.push({id:'publication',start:offset,end:offset+publication.length,quote:publication});
 const receipts=await store.recordCandidates({requestId:request+':candidate',observationId:obs.observationId,sourceFetchId:obs.fetchId,extractionVersion:profile.extractionVersion,extractionComplete:true,leadIds:[lead.id],candidates:[{inputId:offer.id,span:{start,end:start+quote.length,quote},quotes,facts:offer.identityFacts!,rawCandidate:{...offer,...(peer?{_resetPeer:{at:peer.at,credit:peer.credit}}:{}),...(input.terms||input.supportingPosts||input.sourceFetch.truncated?{_aihotInput:input}:{}),...(input.aihotEvent?{_aihotEvent:input.aihotEvent}:{})}}]});
 return {outcome:'received',candidateId:receipts[0].candidateId};
}
export async function advanceAiHotReset(env:Env,candidateId:string):Promise<Result>{
 const manual=async(reason:string):Promise<Result>=>{await env.DB.prepare('UPDATE intake_candidates SET last_error=? WHERE id=?').bind('aihot-policy-manual:'+reason,candidateId).run();return {outcome:'manual',candidateId,reason};};
 const row=await env.DB.prepare("SELECT c.*,o.text,o.final_url,coalesce(f.provenance_json,o.fetch_provenance_json) provenance FROM intake_candidates c JOIN source_observations o ON o.id=c.observation_id LEFT JOIN source_observation_fetches f ON f.id=c.source_fetch_id WHERE c.id=? AND c.extraction_version IN ('aihot-codex-reset-v1','aihot-antigravity-reset-v1','aihot-claude-reset-v1','aihot-grok-reset-v1')").bind(candidateId).first<any>();
 const profile=row&&aiHotResetProfileForVersion(row.extraction_version);
 if(!row||!profile)throw new IdentityError(404,'没有此 AIHOT 重置候选');
 await requirePolicy(env,profile);
 const display=JSON.parse(row.raw_candidate_json).candidate;
 // The AIHOT event the candidate was admitted with is stored beside it, so resumption re-checks the same reading.
 const aihotEvent=display._aihotEvent===undefined?undefined:aiHotEventSchema.parse(display._aihotEvent);
 const saved=display._aihotInput?aiHotResetInput.parse(display._aihotInput):undefined;
 if(saved?.terms&&!await termsSource(env,profile,saved))return manual('官方条款地址未登记');
 const expected=readAiHotReset(saved?{...saved,aihotEvent}:{url:row.final_url,sourceText:row.text,sourceFetch:display.sourceFetch,capturedAt:display.evidence.capturedAt,aihotEvent,...(profile.product==='codex'?{}:{product:profile.product})},display._resetPeer).offer;
 const peer=display._resetPeer as PeerReading|undefined;
 if(peer&&!await env.DB.prepare('SELECT 1 WHERE '+peerGuard).bind(...peerArgs(row.final_url,profile,peer)).first())
  return manual('外部重置记录已停用或不再匹配');
 const basis=display._resetPeer?'外部重置记录与官方原帖的类型、作者、时间和原文核对通过':aihotEvent?'AIHOT 事件类型、状态、时间与中文备注判定为独立重置，官方原帖已绑定作者与时间':'员工原帖判定为独立重置';
 if(expected.claimEnd!==display.claimEnd||expected.claimStart!==display.claimStart||expected.evidence.url!==row.final_url||expected.sourceText!==row.text||display.id!==expected.id||display.sourceId!==profile.source||JSON.parse(row.provenance).sourceVerified!==true||JSON.parse(row.provenance).productId!==profile.platformId)throw new IdentityError(409,'候选不属于授权自动上架范围');
 const lead=await env.DB.prepare("SELECT id,status,resolution FROM leads WHERE id=? AND origin='aihot'").bind(display.leadId??0).first<{id:number;status:string;resolution:string|null}>();
 if(!lead||lead.status==='rejected')return manual('原线索已由管理员关闭');
 const service=new IdentityService(env.DB);
 const offer=row.entity_id?await env.DB.prepare('SELECT o.id,o.review_state,o.withdrawn_at,e.publication_revision FROM benefit_entities e JOIN offers o ON o.id=e.canonical_offer_id WHERE e.id=?').bind(row.entity_id).first<any>():null;
 if(offer?.review_state==='approved'&&!offer.withdrawn_at){
  if(display.leadId)await aggregateIdentityLead(env.DB,display.leadId,false,{preserveRejected:true});
  return {outcome:'published',candidateId,offerId:offer.id};
 }
 if(offer?.publication_revision||row.state==='resolved_rejected')return manual('已有人工作出的历史或可见性决定');
 const task=row.task_id?await env.DB.prepare('SELECT * FROM review_tasks WHERE id=?').bind(row.task_id).first<any>():null;
 if(task&&task.kind==='identity'&&['open','manual'].includes(task.state)){
  if(task.material_revision!==1)return manual('身份卡已有多来源或人工变更');
  const other=await peers(env,profile,expected.evidence.url,expected.claimStart!,offer?.id);
  if(other.ambiguous)return manual('同日已有重置记录，保留身份核对');
  const receipt=await service.resolveIdentityTask(task.id,{requestId:`aihot-reset-new:${candidateId}:${task.revision}`,expectedRevision:task.revision,action:'new',candidateId,facts:JSON.parse(row.facts_json),reason:`管理员授权 AIHOT ${profile.label} reset 自动发布：${basis}；同日无其他重置，保留既有拒绝与人工决定。`,actor:profile.actor});
  return {outcome:receipt.outcome==='created_pending'?'pending_initial':receipt.outcome,candidateId,offerId:receipt.canonicalOfferId??undefined};
 }
 if(task?.kind==='initial'&&offer&&['open','manual'].includes(task.state)){
  if((await peers(env,profile,expected.evidence.url,expected.claimStart!,offer.id)).ambiguous)return manual('出现同日重置，需核对轮次');
  const edit=await env.DB.prepare("SELECT 1 FROM offer_revisions WHERE offer_id=? AND author='admin' LIMIT 1").bind(offer.id).first();
  if(edit||task.material_revision!==1)return manual('审核草稿已有人工修改');
  const grant=display._resetPeer?'按管理员2026-12-28授权':profile.product==='codex'?'按管理员2026-10-18授权（2026-10-22 起以 AIHOT 判定）':`按管理员${profile.authorizedOn}授权（与 Codex 同一规则）`;
  await service.decideTask(task.id,{requestId:`aihot-reset-approve:${candidateId}:${task.revision}`,expectedRevision:task.revision,action:'approve',actor:profile.actor,role:'admin',reason:`${grant}自动上架 AIHOT ${profile.label} 独立重置事件；${basis}，身份、字段和历史拒绝守卫通过。`},{sql:"EXISTS(SELECT 1 FROM leads WHERE id=? AND status=? AND coalesce(resolution,'')=coalesce(?,'')) AND EXISTS(SELECT 1 FROM sources WHERE id=? AND enabled=1 AND auto_publish=1)"+(peer?' AND '+peerGuard:''),args:[lead.id,lead.status,lead.resolution,profile.source,...(peer?peerArgs(row.final_url,profile,peer):[])]});
  return {outcome:'approved',candidateId,offerId:offer.id};
 }
 if(task&&['resolved','cancelled'].includes(task.state))return manual('审核已有结案决定');
 const receipt=await service.resolveCandidate(candidateId,'aihot-reset-resolve:'+candidateId);
 return {outcome:receipt.outcome==='created_pending'?'pending_initial':receipt.outcome,candidateId,offerId:receipt.canonicalOfferId??undefined};
}
export async function pendingAiHotResets(env:Env,product:AiHotResetProduct='codex'){
 const profile=AIHOT_RESET_PROFILES[product];
 await requirePolicy(env,profile);
 const candidates=await env.DB.prepare("SELECT c.id candidateId FROM intake_candidates c JOIN leads l ON l.id=json_extract(c.raw_candidate_json,'$.candidate.leadId') LEFT JOIN review_tasks t ON t.id=c.task_id LEFT JOIN benefit_entities e ON e.id=c.entity_id LEFT JOIN offers o ON o.id=e.canonical_offer_id WHERE c.extraction_version=? AND l.status<>'rejected' AND c.state IN ('received','deferred','pending_identity','pending_initial') AND coalesce(c.last_error,'') NOT LIKE 'aihot-policy-manual:%' AND ((o.review_state='approved' AND (l.status<>'linked' OR l.offer_id IS NOT o.id)) OR (coalesce(o.review_state,'')<>'approved' AND (t.id IS NULL OR t.state IN ('open','manual')))) ORDER BY c.rowid LIMIT 4").bind(profile.extractionVersion).all<{candidateId:string}>();
 return {candidates:candidates.results};
}
export const aiHotResetRoutes=new Hono<{Bindings:Env}>();
aiHotResetRoutes.onError((e,c)=>e instanceof IdentityQueryBudgetError?c.json({outcome:'retry',reason:'按请求预算续传'},202):e instanceof IdentityError?c.json({error:e.message},e.status):c.json({error:e.message},400));
aiHotResetRoutes.get('/pending',async c=>c.json(await pendingAiHotResets(c.env,productOf(c.req.query('product')))));
aiHotResetRoutes.post('/',async c=>c.json(await prepareAiHotReset(c.env,aiHotResetInput.parse(await c.req.json()))));
aiHotResetRoutes.post('/:candidateId/advance',async c=>c.json(await advanceAiHotReset(c.env,c.req.param('candidateId'))));
