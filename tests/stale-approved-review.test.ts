import {it,expect} from 'vitest';
import {auditFixture} from './fixtures/identity/audit';
import {displayOffer} from './fixtures/identity/offer';
import {captureLocalSnapshot,buildBackfillPlan,applyBackfillPage} from '../scripts/identity/backfill';

it('a previously approved offer with an old quote mismatch keeps its approval without a verification task',async()=>{
 const f=auditFixture();try{
  const offer=displayOffer();
  expect((await f.call('ingest/offers',[offer],false,{IDENTITY_MODE:'off'})).status).toBe(200);
  expect((await f.call('admin/offers/'+offer.id+'/approve',{},true)).status).toBe(200);
  f.sqlite.prepare("UPDATE offers SET verify_result='evidence_missing' WHERE id=?").run(offer.id);
  const queue=(await f.call('admin/queue',undefined,true)).body;
  expect(queue.pending.some((item:any)=>item.id===offer.id)).toBe(false);
  expect(queue.needsVerification).toEqual([]);
  expect((await f.call('offers/'+offer.id)).body.offer).toMatchObject({reviewState:'approved',status:'active'});
 }finally{f.sqlite.close();}
});
it('a managed approved offer can stage an optional corrected quote while keeping its approved baseline',async()=>{
 const f=auditFixture();try{
  const offer=displayOffer();await f.call('ingest/offers',[offer],false,{IDENTITY_MODE:'off'});
  expect((await f.call('admin/offers/'+offer.id+'/approve',{},true)).status).toBe(200);
  const plan=await buildBackfillPlan(await captureLocalSnapshot(f.db,{environment:'synthetic',sourceDatabaseId:'stale-review',sourceCodeSha:'a'.repeat(40),approvedBy:'test'}));
  await applyBackfillPage(f.db,plan,{environment:'synthetic',approvedPlanHash:plan.planHash,actor:'test'});
  f.sqlite.prepare("UPDATE offers SET verify_result='evidence_missing' WHERE id=?").run(offer.id);
  const before=(await f.call('admin/offers/'+offer.id,undefined,true)).body.offer;
  expect(before.reviewVersion).toMatch(/^entity:/);
  const corrected={...offer.evidence,excerpts:{...offer.evidence.excerpts,benefit:'Current official page confirms the same 10 USD signup grant.'}};
  const staged=await f.call('admin/offers/'+offer.id+'/edit',{fields:{evidence:corrected},approve:false,expectedReviewVersion:before.reviewVersion,reason:'官方页面改写原句，保留已批准的权益条件'},true);
  expect(staged.status,JSON.stringify(staged.body)).toBe(200);expect(staged.body.pendingUpdate).toBe(true);
  const after=(await f.call('admin/queue',undefined,true)).body;
  expect(after.pending.some((item:any)=>item.id===offer.id&&item.pendingUpdate)).toBe(true);
  expect(after.needsVerification.some((item:any)=>item.id===offer.id)).toBe(false);
  const publicOffer=(await f.call('offers/'+offer.id)).body.offer;
  expect(publicOffer.reviewState).toBe('approved');expect(publicOffer.evidence.excerpts.benefit).toBe(offer.evidence.excerpts.benefit);
 }finally{f.sqlite.close();}
});

it.each(['approve','edit'])('accepts newer evidence via legacy proposal %s',async action=>{
 const f=auditFixture();try{
  const offer=displayOffer(), route='admin/offers/'+offer.id+'/';
  await f.call('ingest/offers',[offer],false,{IDENTITY_MODE:'off'});
  expect((await f.call(route+'approve',{},true)).status).toBe(200);
  f.sqlite.exec("UPDATE offers SET verify_result='evidence_missing',last_verified_at='2026-10-15T00:00:00Z'");
  const evidence={...offer.evidence,capturedAt:'2026-10-16T00:00:00Z',excerpts:{benefit:'All new accounts receive 10 USD on signup.'}};
  f.sqlite.prepare("INSERT INTO offer_proposals(offer_id,candidate,diff) VALUES(?,?,?)")
    .run(offer.id,JSON.stringify({...offer,evidence}),JSON.stringify([{field:'evidence',from:offer.evidence,to:evidence}]));
  const result=await f.call(route+action,action==='approve'?{}:{approve:true,fields:{title:'新用户注册赠额'}},true);
  expect(result.status,JSON.stringify(result.body)).toBe(200);
  expect(f.sqlite.prepare("SELECT verify_result,json_extract(evidence,'$.capturedAt') captured FROM offers").get())
    .toEqual({verify_result:'审核员确认官方证据',captured:evidence.capturedAt});
 }finally{f.sqlite.close();}
});

it('blocks a legacy proposal with unchanged evidence and a missing evidence flag',async()=>{
 const f=auditFixture();try{
  const offer=displayOffer(), route='admin/offers/'+offer.id+'/approve';
  await f.call('ingest/offers',[offer],false,{IDENTITY_MODE:'off'});
  expect((await f.call(route,{},true)).status).toBe(200);
  f.sqlite.exec("UPDATE offers SET verify_result='evidence_missing',last_verified_at='2026-10-01T00:00:00Z'");
  const title='新用户注册赠额';
  f.sqlite.prepare("INSERT INTO offer_proposals(offer_id,candidate,diff) VALUES(?,?,?)")
    .run(offer.id,JSON.stringify({...offer,title}),JSON.stringify([{field:'title',from:offer.title,to:title}]));
  const result=await f.call(route,{},true);
  expect(result.status).toBe(400);
  expect(result.body.error).toContain('当前官方页面未能再次确认原条款');
 }finally{f.sqlite.close();}
});
