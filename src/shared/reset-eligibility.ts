import type {AiHotResetInput,AiHotResetProduct,AiHotResetProfile} from './aihot-reset';
import type {MembershipCatalog,MembershipRequirement} from './membership';
import type {OfferIn} from './ingest';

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
export async function resetEligibility(profile:AiHotResetProfile,input:AiHotResetInput,offer:OfferIn,scope:string|undefined,peer:boolean,load:()=>Promise<MembershipCatalog>):Promise<
 {outcome:'manual';reason:string}|{outcome:'ok';membership?:undefined}|{outcome:'ok';membership:MembershipRequirement;catalog:MembershipCatalog}>{
 // The recurring policy authorizes only facts that this official announcement states explicitly.
 const rule=PLAN_RULES[profile.product];
 const paid=/\bpaid\s+(?:accounts|users|subscribers|subscriptions)\b/i.test(input.sourceText);
 const plansInTerms=input.terms&&rule&&rule.named(input.terms.sourceText).length;
 if(input.terms&&!plansInTerms&&offer.evidence.url!==input.url&&(scope||input.aihotEvent?.presentation?.scopeLabel))return {outcome:'manual',reason:'官方重置条款未写明适用套餐'};
 const planText=plansInTerms?input.terms!.sourceText:input.sourceText;
 // An explicit universal reset may share a post with a separate model access announcement.
 const universal=peer&&profile.product==='antigravity'&&/\breset(?:ting)?\b[^.!?;\n]*\bfor (?:everyone|all users)\b/i.test(planText);
 const planClauses=planText.split(/[.!?;\n]/)
  .filter(clause=>!universal||/\b(?:reset\w*|quota\w*|limit\w*|only|except|excluding)\b/i.test(clause)||!/\baccess to\b/i.test(clause))
  .filter(clause=>new RegExp(`\\b(?:subscribers?|users?|accounts?|members?|plans?|only|for|${rule?.product??'Google'})\\b`,'i').test(clause)).join('\n');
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
  const catalog=await load(),product=catalog.products.find(p=>p.name===rule.product&&p.status==='verified');
  if(!product)return {outcome:'manual',reason:`付费账号资格尚无已核实的 ${rule.product} 会员目录`};
  const broad=paid&&(!named.length||/\b(?:including|such as)\b/i.test(input.sourceText));
  const plans=catalog.plans.filter(p=>p.productId===product.id&&p.status==='verified'&&p.billing==='paid');
  const prefix=new RegExp(`^${rule.product}\\s*`,'i');
  const match=(wanted:string,p:typeof plans[number])=>[p.name,...p.aliases].some(name=>rule.match(wanted,name.replace(prefix,'').replaceAll(' ','').toLowerCase()));
  if(!broad&&named.some(name=>!plans.some(p=>match(name,p))))return {outcome:'manual',reason:'原帖具体套餐没有已核实的会员目录'};
  const selected=plans.filter(p=>named.some(name=>match(name,p))).map(p=>p.id);
  const membership:MembershipRequirement={schemaVersion:'membership-v1',status:'confirmed',catalogRevision:catalog.revision,anyOf:[{allOf:[{productId:product.id,scope:broad?'any_paid':'plans',planIds:broad?[]:selected,excludePlanIds:[]}]}],evidenceUrls:[plansInTerms?input.terms!.sourceFetch.finalUrl:input.url]};
  return {outcome:'ok',membership,catalog};
 }
 else if(profile.product!=='codex'&&scope)return {outcome:'manual',reason:`AIHOT 记录的适用范围（${scope}）未在原帖中写成可结构化的套餐`};

 return {outcome:'ok'};
}
