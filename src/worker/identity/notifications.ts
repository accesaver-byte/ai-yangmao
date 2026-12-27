import {zonedTime} from '../../shared/lifecycle';
import {z} from 'zod';
export interface NoticeIdentity {id:string;canonical_offer_id:string;routing_generation:number;publication_revision:number;current_approved_version_id:string|null}
export async function noticeIdentities(db:D1Database,offerIds:string[]):Promise<Map<string,NoticeIdentity>> {
 if(!offerIds.length)return new Map();
 const rows=await db.prepare("SELECT id,canonical_offer_id,routing_generation,publication_revision,current_approved_version_id FROM benefit_entities WHERE canonical_offer_id IN (SELECT value FROM json_each(?)) AND state='active'").bind(JSON.stringify(offerIds)).all<NoticeIdentity>();return new Map(rows.results.map(r=>[r.canonical_offer_id,r]));
}
const publicationPayload=z.object({entityId:z.string(),versionId:z.string(),publicationRevision:z.number().int().positive(),decisionId:z.string(),channel:z.enum(['telegram','feishu'])});
export async function pendingIdentityNotices(db:D1Database,channel:string,eligibleOfferIds:string[],inheritedNewOfferIds:string[]=[],inheritedChangedOfferIds:string[]=[]) {
 if(!eligibleOfferIds.length)return [];
 const events=await db.prepare(`SELECT ev.id,ev.event_key,ev.kind,ev.payload_json,ev.entity_id,ev.version_id FROM identity_events ev JOIN benefit_entities e ON e.id=ev.entity_id JOIN offers o ON o.id=e.canonical_offer_id JOIN platforms p ON p.id=o.platform_id WHERE o.id IN (SELECT value FROM json_each(?2)) AND ((ev.kind='changed' AND o.id NOT IN (SELECT value FROM json_each(?4))) OR (ev.kind='new' AND o.id NOT IN (SELECT value FROM json_each(?3)) AND NOT EXISTS(SELECT 1 FROM notifications n WHERE n.offer_id=o.id AND n.channel=?1 AND n.stage IN ('new','urgent') AND n.status='sent'))) AND ev.status='pending' AND ev.kind IN ('new','changed') AND e.state='active' AND o.review_state='approved' AND o.withdrawn_at IS NULL AND p.status='approved' AND ev.version_id=e.current_approved_version_id AND json_extract(ev.payload_json,'$.publicationRevision')=e.publication_revision AND json_extract(ev.payload_json,'$.channel')=?1 ORDER BY ev.created_at,ev.id`).bind(channel,JSON.stringify(eligibleOfferIds),JSON.stringify(inheritedNewOfferIds),JSON.stringify(inheritedChangedOfferIds)).all<{id:string;event_key:string;kind:'new'|'changed';payload_json:string;entity_id:string;version_id:string}>();
 return events.results.map(e=>({...e,payload:publicationPayload.parse(JSON.parse(e.payload_json))}));
}
/** Internal SQL fragments only: unknown sends stay blocking across new review IDs. */
export function reviewAlertOverlap(oldValue:string,newTask:string):string {
 return `EXISTS(SELECT 1 FROM review_tasks current_task JOIN benefit_entities current_entity ON current_entity.id=current_task.entity_id WHERE current_task.id=${newTask} AND (
 EXISTS(SELECT 1 FROM review_tasks old_task LEFT JOIN benefit_entities old_entity ON old_entity.id=old_task.entity_id WHERE old_task.id=json_extract(${oldValue},'$.taskId') AND (coalesce(old_entity.merged_into,old_entity.id)=coalesce(current_entity.merged_into,current_entity.id) OR EXISTS(SELECT 1 FROM task_candidates tc JOIN intake_candidates c ON c.id=tc.candidate_id JOIN benefit_entities linked ON linked.id=c.entity_id WHERE tc.task_id=old_task.id AND coalesce(linked.merged_into,linked.id)=coalesce(current_entity.merged_into,current_entity.id))))
 OR json_extract(${oldValue},'$.url') IN (SELECT 'https://ai-yangmao.com/#admin-offer-'||member.canonical_offer_id FROM benefit_entities member WHERE coalesce(member.merged_into,member.id)=coalesce(current_entity.merged_into,current_entity.id))))`;
}
export function reviewDeadline(candidate:{claimEnd?:unknown;sourceTz?:unknown}){
 const date=candidate.claimEnd;
 if(typeof date!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(date))return null;
 try{return zonedTime(date,'23:59:59',String(candidate.sourceTz||'UTC')).toISOString();}catch{return null;}
}
export async function identityReviewAlerts(db:D1Database,announcedKeys:string[]=[]) {
 const rows=await db.prepare(`SELECT ev.id,ev.event_key,t.id task_id,t.material_revision,t.kind,e.canonical_offer_id,coalesce(json_extract(c.raw_candidate_json,'$.candidate'),c.raw_candidate_json,v.display_candidate_json,'{}') candidate,p.name vendor,json_extract(v.display_candidate_json,'$.title') fallback,si.deadline FROM identity_events ev JOIN review_tasks t ON t.id=ev.task_id LEFT JOIN benefit_entities e ON e.id=t.entity_id LEFT JOIN benefit_versions v ON v.id=t.version_id
 LEFT JOIN intake_candidates c ON c.id=(SELECT tc.candidate_id FROM task_candidates tc JOIN intake_candidates ic ON ic.id=tc.candidate_id
 WHERE tc.task_id=t.id ORDER BY nullif(coalesce(json_extract(ic.raw_candidate_json,'$.candidate.title'),json_extract(ic.raw_candidate_json,'$.title')),'') IS NULL, nullif(coalesce(json_extract(ic.raw_candidate_json,'$.candidate.claimEnd'),json_extract(ic.raw_candidate_json,'$.claimEnd')),'') IS NULL,coalesce(json_extract(ic.raw_candidate_json,'$.candidate.claimEnd'),json_extract(ic.raw_candidate_json,'$.claimEnd')),tc.candidate_id LIMIT 1)
 LEFT JOIN platforms p ON p.id=coalesce(coalesce(json_extract(c.raw_candidate_json,'$.candidate.platformId'),json_extract(c.raw_candidate_json,'$.platformId')),e.platform_id)
 LEFT JOIN screening_items si ON si.subject_kind='task' AND si.subject_id=t.id
 WHERE ev.event_key NOT IN (SELECT value FROM json_each(?)) AND ev.status='pending' AND ev.kind='review' AND t.state IN ('open','checking','manual') AND (e.id IS NULL OR e.state='active') AND json_extract(ev.payload_json,'$.materialRevision')=t.material_revision AND NOT EXISTS(SELECT 1 FROM deliveries d,json_each(d.payload,'$.reviewAlerts') old_alert WHERE d.channel='telegram' AND d.status IN ('pending','unknown') AND ${reviewAlertOverlap('old_alert.value','t.id')}) ORDER BY ev.created_at,ev.id`).bind(JSON.stringify(announcedKeys)).all<{id:string;event_key:string;task_id:string;material_revision:number;kind:string;canonical_offer_id:string|null;candidate:string;vendor:string|null;fallback:string|null;deadline:string|null}>();
 return rows.results.map(r=>{
 const c=JSON.parse(r.candidate)??{};
 const title=[r.vendor||c.platformId,(typeof c.title==='string'&&c.title.trim())||r.fallback||'待确认活动',c.claimEnd?'截止 '+String(c.claimEnd).slice(5,10).replace('-','/'):null].filter(Boolean).join('｜');
 return {key:r.event_key,eventId:r.id,taskId:r.task_id,materialRevision:r.material_revision,title,deadline:reviewDeadline(c)??r.deadline,state:({initial:'新活动待审',terms_change:'条款变更待审',evidence_reopen:'补足证据待审'} as Record<string,string>)[r.kind]??'活动身份待确认',priority:2,url:r.canonical_offer_id?'https://ai-yangmao.com/#admin-offer-'+encodeURIComponent(r.canonical_offer_id):'https://ai-yangmao.com/#admin'};});
}
// Serialized in the immutable delivery payload; claim compares again inside INSERT.
export function identityGuard(e:NoticeIdentity){return {entityId:e.id,generation:e.routing_generation,publicationRevision:e.publication_revision,versionId:e.current_approved_version_id};}
export const deliveryIdentityGuard=`NOT EXISTS(SELECT 1 FROM json_each(?5,'$.identityGuards') g WHERE NOT EXISTS(SELECT 1 FROM benefit_entities e JOIN offers o ON o.id=e.canonical_offer_id JOIN platforms p ON p.id=o.platform_id WHERE e.id=json_extract(g.value,'$.entityId') AND e.state='active' AND e.routing_generation=json_extract(g.value,'$.generation') AND e.publication_revision=json_extract(g.value,'$.publicationRevision') AND e.current_approved_version_id IS json_extract(g.value,'$.versionId') AND o.review_state='approved' AND (o.withdrawn_at IS NULL OR (
 EXISTS(SELECT 1 FROM json_each(?5,'$.items.ended') ended WHERE ended.value->>'id'=o.id)
 AND NOT EXISTS(SELECT 1 FROM json_each(?5,'$.items') section,json_each(section.value) item WHERE section.key<>'ended' AND item.value->>'id'=o.id)
 )) AND p.status='approved')) AND NOT EXISTS(SELECT 1 FROM json_each(?5,'$.reviewAlerts') a WHERE json_extract(a.value,'$.taskId') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM review_tasks t WHERE t.id=json_extract(a.value,'$.taskId') AND t.material_revision=json_extract(a.value,'$.materialRevision') AND t.state IN ('open','checking','manual')))`;
