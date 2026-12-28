import {readFileSync} from 'node:fs';
import {expect,it} from 'vitest';
import {auditFixture} from './fixtures/identity/audit';
import {displayOffer} from './fixtures/identity/offer';
import {unknownIdentityTerms} from '../src/worker/identity/adapters';
import {IdentityService} from '../src/worker/identity/service';
import {hashTerms,sha256} from '../src/shared/identity/normalize';

const migration=readFileSync(new URL('../migrations/0056_merge_huawei.sql',import.meta.url),'utf8');
const sourceId='huawei-xiaoyi-add-my6uu65w';
const url='https://consumer.huawei.com/cn/support/content/zh-cn16124803/';
const aliases=['华为','HUAWEI','华为云','Huawei Cloud','ModelArts','码道','CodeArts','果办','OfficeAce','小艺','华为小艺','小艺 Work','Celia'];

it('keeps one Huawei after all migrations on an empty database, rerun and seed',()=>{
 const {sqlite}=auditFixture();
 try{
  sqlite.exec(migration);
  const seed=readFileSync(new URL('../seed/seed.sql',import.meta.url),'utf8');
  sqlite.exec(seed);
  sqlite.exec(seed);
  expect(sqlite.prepare("SELECT id,name,aliases FROM platforms WHERE id IN ('huaweicloud','huawei-xiaoyi')").all())
   .toEqual([{id:'huaweicloud',name:'HUAWEI 华为',aliases:JSON.stringify(aliases)}]);
  expect(sqlite.prepare('SELECT platform_id,url FROM sources WHERE id=?').get(sourceId)).toEqual({platform_id:'huaweicloud',url});
  expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
 }finally{sqlite.close();}
});

it('keeps the approved Xiaoyi offer, recognizes an official reread and approves a managed edit',async()=>{
 const f=auditFixture(),{sqlite}=f,service=new IdentityService(f.db);
 try{
  sqlite.exec(`UPDATE platforms SET name='华为云',status='approved',aliases='[]' WHERE id='huaweicloud';
   INSERT INTO platforms(id,name,type,status,site) VALUES('huawei-xiaoyi','华为小艺','tool','approved','https://consumer.huawei.com');
   INSERT INTO sources(id,platform_id,kind,url,tier) VALUES('${sourceId}','huawei-xiaoyi','web_list','${url}','docs');`);
  const offer={...displayOffer('小艺 AI 会员体验版每月 200 积分'),id:'huawei-xiaoyi-ft-test',title:'小艺 AI 会员体验版',sourceId,
   type:'free',claimMethod:'app',audience:'all',models:[],evidence:{...displayOffer().evidence,url,tier:'docs',excerpts:{benefit:'小艺 AI 会员体验版每月免费 200 积分。'}}};
  async function collect(platformId:string,id:string){
   const sourceText=offer.evidence.excerpts.benefit;
   const identityFacts={...unknownIdentityTerms(),issuerProductId:{state:'known',value:platformId,evidenceRefs:['benefit']},
    mechanism:{state:'known',value:'temporary_free_access',evidenceRefs:['benefit']}};
   const sourceFetch={originalUrl:url,finalUrl:url,fetchedUrl:url,method:'direct',sourceVerified:true,truncated:false,contentHash:await sha256(sourceText)};
   const r=await f.call('ingest/offers',[{...offer,id,platformId,identityRequestId:id,identityFacts:platformId==='huawei-xiaoyi'?identityFacts:undefined,sourceText,sourceFetch}],false,{IDENTITY_CANARY_PLATFORMS:platformId});
   expect(r.status,JSON.stringify(r.body)).toBe(200);
   expect(r.body.results[0].identityReceipt,JSON.stringify(r.body)).toBeTruthy();
   const receipt=r.body.results[0].identityReceipt;
   return receipt.outcome==='deferred'?service.resolveCandidate(receipt.candidateId,'retry-'+id):receipt;
  }
  const first=await collect('huawei-xiaoyi',offer.id);
  const approve=(taskId:string,requestId:string)=>service.decideTask(taskId,{requestId,expectedRevision:0,action:'approve',actor:'admin',role:'admin'});
  await approve(first.taskId,'approve-first');
  sqlite.exec(`INSERT INTO fast_track_jobs(id,platform_id,url,benefit,basis,state,offer_id,actor,created_at,updated_at)
   VALUES('job','huawei-xiaoyi','${url}','每月积分','official','published','${first.canonicalOfferId}','admin','now','now');
   INSERT INTO identity_aliases(id,namespace,alias_key,scope_key,entity_id,basis_json) VALUES('manual','manual','test','huawei-xiaoyi','${first.entityId}','{}');
   INSERT INTO identity_blocks VALUES ('huaweicloud:other',8),('huawei-xiaoyi:other',2),('huaweicloud:signup_grant',1),('huawei-xiaoyi:signup_grant',5);`);
  const history=()=>['source_observations','source_observation_fetches','intake_extractions','identity_commands'].map(t=>sqlite.prepare('SELECT * FROM '+t).all());
  // Unknown candidate and version hashes must each roll back the entire batch.
  for(const [table,column] of [['intake_candidates','facts_hash'],['benefit_versions','terms_hash']]){
   sqlite.exec('BEGIN');
   sqlite.exec(`UPDATE ${table} SET ${column}='unmapped'`);
   expect(()=>sqlite.exec(migration)).toThrow(/huawei_hash_0056.replacement/);
   expect(sqlite.prepare("SELECT name FROM platforms WHERE id='huaweicloud'").get()).toEqual({name:'华为云'});
   expect(sqlite.prepare(`SELECT 1 FROM ${table} WHERE ${column}='unmapped'`).get()).toBeUndefined();
   expect(sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='huawei_hash_0056'").get()).toBeUndefined();
  }
  const before=history();
  sqlite.exec(migration);
  sqlite.exec(migration);
  expect(history()).toEqual(before);
  for(const t of ['offers','sources','benefit_entities','fast_track_jobs','identity_search','screening_items','platform_profiles','platform_profile_events']){
   expect(sqlite.prepare(`SELECT 1 FROM ${t} WHERE platform_id='huawei-xiaoyi'`).get()).toBeUndefined();
  }
  expect(sqlite.prepare("SELECT scope_key FROM identity_aliases WHERE id='manual'").get()).toEqual({scope_key:'huaweicloud'});
  expect(sqlite.prepare("SELECT 1 FROM identity_blocks WHERE block_key GLOB 'huawei-xiaoyi:*'").get()).toBeUndefined();
  expect(sqlite.prepare("SELECT revision FROM identity_blocks WHERE block_key IN ('huaweicloud:other','huaweicloud:signup_grant') ORDER BY block_key").all()).toEqual([{revision:8},{revision:5}]);
  const approved=()=>sqlite.prepare(`SELECT o.id,o.updated_at,o.value_text FROM offers o JOIN benefit_entities e ON e.canonical_offer_id=o.id
   JOIN benefit_versions v ON v.id=e.current_approved_version_id AND v.entity_id=e.id WHERE o.platform_id='huaweicloud' AND o.review_state='approved'
   AND e.platform_id=o.platform_id AND v.state='approved' AND json_extract(v.facts_json,'$.issuerProductId.value')=o.platform_id
   AND json_extract(v.display_candidate_json,'$.platformId')=o.platform_id`).get();
  expect(approved()?.id).toBe(first.canonicalOfferId);
  for(const row of sqlite.prepare(`SELECT facts_json,terms_hash hash,display_candidate_json display FROM benefit_versions UNION ALL
   SELECT facts_json,facts_hash,raw_candidate_json->'$.candidate' FROM intake_candidates`).all()){
   const facts=JSON.parse(String(row.facts_json));
   expect(facts.issuerProductId.value).toBe('huaweicloud');
   expect(row.hash).toBe(await hashTerms(facts));
   expect(JSON.parse(String(row.display))).toMatchObject({platformId:'huaweicloud',id:offer.id});
  }
  expect(await collect('huaweicloud','fresh-extraction')).toMatchObject({outcome:'duplicate_approved',canonicalOfferId:first.canonicalOfferId,entityId:first.entityId});
  expect(sqlite.prepare('SELECT count(*) n FROM benefit_entities').get()).toEqual({n:1});
  const valueText='小艺 AI 会员体验版每月免费 200 积分，当月有效';
  const edit=await service.editManagedOffer(first.canonicalOfferId,{requestId:'edit',expectedOfferVersion:String(approved()?.updated_at),fields:{valueText},actor:'admin'});
  await approve(edit.taskId!,'approve-edit');
  expect(approved()?.value_text).toBe(valueText);
  expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
 }finally{sqlite.close();}
});

it('combines both platform profiles and deduplicates membership associations without changing names',()=>{
 const {sqlite}=auditFixture();
 try{
  sqlite.exec("INSERT INTO platforms(id,name,type) VALUES('huawei-xiaoyi','华为小艺','tool')");
  for(const platformId of ['huawei-xiaoyi','huaweicloud']){
   const profile={platformId,patterns:[{text:platformId,since:null}],channels:[],cadence:[],pitfalls:[],fieldEditRates:{},quicklyExhausted:false,revision:1};
   sqlite.prepare("INSERT INTO platform_profiles(platform_id,profile_json,revision,updated_at) VALUES(?,?,1,'now')").run(platformId,JSON.stringify(profile));
  }
  sqlite.exec(`UPDATE membership_catalog SET data_json='{"products":[{"name":"华为云","platformIds":["huawei-xiaoyi","huaweicloud"]}],"plans":[{"platformIds":["huawei-xiaoyi"]}]}'`);
  sqlite.exec(migration);
  sqlite.exec(migration);
  const profile=JSON.parse(String(sqlite.prepare("SELECT profile_json FROM platform_profiles WHERE platform_id='huaweicloud'").get()?.profile_json));
  expect(profile).toMatchObject({platformId:'huaweicloud',revision:2,quicklyExhausted:false});
  expect(profile.patterns.map((p:{text:string})=>p.text).sort()).toEqual(['huawei-xiaoyi','huaweicloud']);
  const row=sqlite.prepare('SELECT revision,data_json FROM membership_catalog').get();
  expect(row?.revision).toBe(1);
  expect(JSON.parse(String(row?.data_json))).toEqual({products:[{name:'华为云',platformIds:['huaweicloud']}],plans:[{platformIds:['huaweicloud']}]});
 }finally{sqlite.close();}
});

it('moves the approved display-salted version separately from the original version with identical facts',()=>{
 const {sqlite}=auditFixture();
 try{
  sqlite.exec(`INSERT INTO platforms(id,name,type) VALUES('huawei-xiaoyi','华为小艺','tool');
   INSERT INTO benefit_entities(id,platform_id) VALUES('xiaoyi','huawei-xiaoyi');`);
  const facts={...unknownIdentityTerms(),issuerProductId:{state:'known',value:'huawei-xiaoyi',evidenceRefs:['benefit']},
   mechanism:{state:'known',value:'temporary_free_access',evidenceRefs:['benefit']}};
  const insert=sqlite.prepare(`INSERT INTO benefit_versions(id,entity_id,terms_schema,terms_hash,facts_json,display_candidate_json,state,base_version_id)
   VALUES(?,'xiaoyi','terms-v1',?,?,?,'approved',?)`);
  const display={...displayOffer(),platformId:'huawei-xiaoyi'};
  insert.run('original','14651016c46aed2a0948412cbc936d678ea25d53db19340a5c1bb1872756212a',JSON.stringify(facts),JSON.stringify(display),null);
  // Fingerprint pair verified against the complete edit through validateStoredOffer (source_id NULL).
  insert.run('edited','64c923a5cda1f13e5b1bada9f45a60350bbbb34253f6ff005007639762dd8467',JSON.stringify(facts),JSON.stringify({...display,id:'identity-xiaoyi'}),'original');
  sqlite.exec("UPDATE benefit_entities SET current_approved_version_id='edited' WHERE id='xiaoyi'");
  sqlite.exec(migration);
  expect(sqlite.prepare(`SELECT v.terms_hash,v.base_version_id,json_extract(v.display_candidate_json,'$.platformId') platform
   FROM benefit_entities e JOIN benefit_versions v ON v.id=e.current_approved_version_id WHERE e.id='xiaoyi'`).get())
   .toEqual({terms_hash:'7dc267afa6bbbb564d6fd0560e75c84dec0e837fc5035a1d820e2a46065ba8cb',base_version_id:'original',platform:'huaweicloud'});
 }finally{sqlite.close();}
});
