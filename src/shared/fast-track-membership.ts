import {z} from 'zod';
import {membershipSchema,type MembershipCatalog} from './membership';
type Fields=Record<string,unknown>;
const normal=(v:string)=>v.normalize('NFKC').toLowerCase().replace(/[\s（）()]/g,'');
const mentions=(p:{name:string;aliases:string[]},text:string)=>[p.name,...p.aliases].some(n=>normal(n).length>=3&&normal(text).includes(normal(n)));
/** Only verified choices reach the model. Pending or retired entries are data gaps, not selectable IDs. */
export function fastTrackCatalogChoices(c:MembershipCatalog):MembershipCatalog{
 const products=c.products.filter(p=>p.status==='verified');
 return {...c,products,plans:c.plans.filter(p=>p.status==='verified'&&products.some(x=>x.id===p.productId))};
}
// A draft awaiting repair can contain valid product references but lack other required fields.
const productReferences=z.object({anyOf:z.array(z.object({allOf:z.array(z.object({productId:z.string()}))}))});
const promptProductLimit=12;

/** Reserve slots for explicit choices even when one vendor owns more than twelve products. */
export function relevantFastTrackCatalog(c:MembershipCatalog,job:{
 platformId:string; benefit:string; note:string|null; ownerFields?:Fields; previousFields?:Fields;
},pageText:string):MembershipCatalog{
 const {products,plans}=fastTrackCatalogChoices(c);
 const selected=new Set<string>();
 for(const fields of [job.ownerFields,job.previousFields]){
  const requirement=productReferences.safeParse(fields?.membershipRequirement);
  if(requirement.success)for(const group of requirement.data.anyOf)for(const clause of group.allOf)selected.add(clause.productId);
 }
 const byId=new Map(products.map(p=>[p.id,p]));
 const referenced=[...selected].filter(id=>byId.has(id)).slice(0,promptProductLimit);
 const vendor=products.filter(p=>p.platformIds?.includes(job.platformId)).map(p=>p.id);
 const included=new Set([...new Set([...referenced,...vendor])].slice(0,promptProductLimit));
 const ordered=new Set([...vendor,...referenced].filter(id=>included.has(id)));
 for(const text of [[job.benefit,job.note,job.ownerFields?.title].join('\n'),pageText]){
  const source=normal(text);
  for(const p of products){
   if(ordered.size>=promptProductLimit)break;
   if([p.name,...p.aliases].map(normal).some(name=>name&&source.includes(name)))ordered.add(p.id);
  }
 }
 return {revision:c.revision,products:[...ordered].map(id=>byId.get(id)!),plans:plans.filter(p=>ordered.has(p.productId))};
}
/** Prompt-only projection: grouping removes repeated ownership and audit fields, never identities. */
export function fastTrackCatalogPrompt(c:MembershipCatalog){
 const choices=fastTrackCatalogChoices(c);
 return {revision:choices.revision,products:choices.products.map(p=>({
  id:p.id,name:p.name,
  ...(p.aliases?.length?{aliases:p.aliases}:{}),
  ...(p.platformIds?.length?{platformIds:p.platformIds}:{}),
  ...(p.legacy===true?{legacy:true}:{}),
  plans:choices.plans.filter(plan=>plan.productId===p.id).map(plan=>({
   id:plan.id,name:plan.name,...(plan.aliases?.length?{aliases:plan.aliases}:{}),billing:plan.billing,...(plan.legacy===true?{legacy:true}:{}),
  })),
 }))};
}
export interface CatalogBlock {catalogRevision:number;reason:string;entries:{id:string;name:string;kind:'product'|'plan';status:string;sourceUrl:string}[]}
/** A changed directory can resolve the pause; another model call cannot verify pending directory facts. */
export function fastTrackCatalogBlock(fields:Fields,c:MembershipCatalog,benefit:string):CatalogBlock|null{
 const memberTexts=Array.isArray(fields.requirements)?fields.requirements.filter((r):r is string=>typeof r==='string'&&r.startsWith('member:')):[];
 const parsed=membershipSchema.safeParse(fields.membershipRequirement);
 if(!memberTexts.length&&(!parsed.success||parsed.data.status==='not_required'))return null;
 const text=benefit+' '+memberTexts.join(' '),choices=fastTrackCatalogChoices(c);
 const alternatives=choices.products.filter(p=>mentions(p,text)&&choices.plans.some(t=>t.productId===p.id));
 const entries:CatalogBlock['entries']=[];
 if(parsed.success)for(const {allOf} of parsed.data.anyOf)for(const clause of allOf){
  const p=c.products.find(p=>p.id===clause.productId);
  if(p&&p.status!=='verified'&&!alternatives.length)entries.push({...p,kind:'product'});
  for(const id of [...clause.planIds,...clause.excludePlanIds]){
   const t=c.plans.find(p=>p.id===id);
   if(t&&t.status!=='verified')entries.push({...t,kind:'plan'});
  }
 }
 if(!parsed.success&&!alternatives.length)for(const p of c.products)if(p.status!=='verified'&&mentions(p,text))entries.push({...p,kind:'product'});
 if(!entries.length&&memberTexts.length&&!alternatives.length&&parsed.success&&parsed.data.status==='needs_review'&&!parsed.data.anyOf.length&&parsed.data.catalogRevision===c.revision)
  return {catalogRevision:c.revision,reason:'会员目录待核实：'+memberTexts.join('、'),entries:[]};
 if(!entries.length)return null;
 const unique=[...new Map(entries.map(e=>[e.id,e])).values()].map(({id,name,kind,status,sourceUrl})=>({id,name,kind,status,sourceUrl}));
 return {catalogRevision:c.revision,reason:'会员目录待核实：'+unique.map(e=>`${e.name}（${e.status==='retired'?'已停用':'资料待核实'}）`).join('、'),entries:unique};
}
