import {afterEach,beforeEach,expect,it} from 'vitest';
import {identityDb} from './fixtures/identity/db';
import {expireReservations,readBudget,reserveBudget} from '../src/worker/run-budget';

// Frozen reference queries, run against the same rows and bindings as the indexed versions.
const oldExpire=`UPDATE runs SET tokens=0,cost_cny=0,stats=json_set(stats,'$.state','expired') WHERE kind='model' AND json_extract(stats,'$.state')='reserved' AND started_at<?`;
const oldReserve=`INSERT INTO runs (kind,started_at,finished_at,ok,stats,tokens,cost_cny)
    SELECT 'model', ?1, ?1, 0, ?2, ?3, ?4
    WHERE (?6 = 0 OR (SELECT COALESCE(SUM(tokens),0) FROM runs WHERE substr(started_at,1,10)=?5) + ?3 <= ?6)
      AND (?4 = 0 OR (SELECT COALESCE(SUM(cost_cny),0) FROM runs WHERE substr(started_at,1,7)=?7 AND (
        (?9 = 'screening' AND json_extract(stats,'$.line')='screening')
        OR (?9 <> 'screening' AND (json_extract(stats,'$.line') IS NULL OR json_extract(stats,'$.line')='extraction'))
      )) + ?4 <= ?8)
      AND (?9 <> 'screening' OR ?4 = 0 OR (SELECT COALESCE(SUM(cost_cny),0) FROM runs
        WHERE substr(started_at,1,10)=?5 AND json_extract(stats,'$.line')='screening') + ?4 <= ?15)
      AND (?10 IS NULL OR (
        (SELECT COUNT(*) FROM runs WHERE substr(started_at,1,10)=?5 AND json_extract(stats,'$.pool')='openrouter-free') + 1 <= ?11
        AND (?12 = 'urgent' OR (SELECT COUNT(*) FROM runs WHERE substr(started_at,1,10)=?5 AND json_extract(stats,'$.pool')='openrouter-free' AND json_extract(stats,'$.purpose') IN ('normal','backfill')) + 1 <= ?13)
        AND (?12 <> 'backfill' OR (SELECT COUNT(*) FROM runs WHERE substr(started_at,1,10)=?5 AND json_extract(stats,'$.pool')='openrouter-free' AND json_extract(stats,'$.purpose')='backfill') + 1 <= ?14)
      ))
    RETURNING id`;
const oldRead=`SELECT COALESCE(SUM(CASE WHEN substr(started_at,1,10)=?1 THEN tokens END),0) AS tokens_today, COALESCE(SUM(CASE WHEN substr(started_at,1,7)=?2 AND (json_extract(stats,'$.line') IS NULL OR json_extract(stats,'$.line')='extraction') THEN cost_cny END),0) AS cost_month FROM runs`;

let f:ReturnType<typeof identityDb>;
const cutoff='2026-12-31T11:00:00.000Z';
beforeEach(()=>{
 f=identityDb();
 const db=f.sqlite;
 // Insertion order deliberately differs from date order. Include non-model costs and legacy missing lines.
 db.exec(`WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x+1 FROM n WHERE x<7199)
  INSERT INTO runs(kind,started_at,stats,tokens,cost_cny)
  SELECT CASE WHEN x%5=0 THEN 'collect' ELSE 'model' END,
   strftime('%Y-%m-%dT%H:%M:%fZ','2027-01-04','-'||(x%80)||' days','+'||(x%1440)||' minutes'),
   json_object('line',CASE x%3 WHEN 1 THEN 'extraction' WHEN 2 THEN 'screening' END,
    'state','settled','pool',CASE WHEN x%3=2 THEN 'openrouter-free' END,
    'purpose',CASE x%7 WHEN 1 THEN 'urgent' WHEN 2 THEN 'backfill' ELSE 'normal' END),
   x%123, (x%73)*0.00001 FROM n`);
 const add=db.prepare('INSERT INTO runs(kind,started_at,stats,tokens,cost_cny) VALUES (?,?,?,?,?)');
 for(const day of ['2024-02-29','2024-03-01','2026-11-30','2026-12-01','2026-12-31','2027-01-01']){
  for(const time of ['',' 00:00:00','T00:00:00.000Z','T00:01:00+08:00','T23:59:59-07:00','T23:59:59.999999Z']){
   add.run('verify',day+time,'{}',37,0.0123);
   add.run('model',day+time,'{"line":"screening","state":"settled"}',7,0.0004);
  }
 }
 const stats='{"state":"reserved","line":"screening"}';
 for(const stamp of ['2026-11-30T16:00:00Z','2026-12-31T10:59:59.999Z',cutoff,'2026-12-31T11:59:00.000Z'])add.run('model',stamp,stats,10,0.01);
 add.run('collect','2026-11-30T16:00:00Z',stats,11,0.02);
});
afterEach(()=>f.sqlite.close());

it('keeps the exact daily token and monthly extraction sums at calendar boundaries',()=>{
 for(const day of ['2024-02-29','2024-03-01','2026-11-30','2026-12-01','2026-12-31','2027-01-01','2028-01-01']){
  const args=[day,day.slice(0,7)];
  expect(f.sqlite.prepare(readBudget).get(...args)).toEqual(f.sqlite.prepare(oldRead).get(...args));
 }
});
it('expires exactly the same reservations, excluding the cutoff and other kinds',()=>{
 const db=f.sqlite;
 const rows=()=>db.prepare("SELECT id,stats,tokens,cost_cny FROM runs WHERE json_extract(stats,'$.state') IN ('reserved','expired') ORDER BY id").all();
 db.exec('SAVEPOINT original');
 expect(db.prepare(oldExpire).run(cutoff).changes).toBe(2);
 const expected=rows();
 db.exec('ROLLBACK TO original; RELEASE original');
 expect(db.prepare(expireReservations).run(cutoff).changes).toBe(2);
 expect(rows()).toEqual(expected);
 expect(db.prepare(expireReservations).run(cutoff).changes).toBe(0);
});
const today='2026-12-31';
const args=[today+'T12:00:00.000Z','{"state":"reserved","line":"screening"}',10,0.01,today,1000000,'2026-12',72,
 'screening','openrouter-free',1000,'backfill',800,400,1];
it('makes identical allow/deny decisions for both lines and every quota at its limit',()=>{
 const db=f.sqlite;
 const totals=db.prepare(`SELECT sum(tokens) tokens,
  sum(cost_cny) FILTER(WHERE stats->>'line'='screening') cost,
  count(*) FILTER(WHERE stats->>'pool'='openrouter-free') pool,
  count(*) FILTER(WHERE stats->>'pool'='openrouter-free' AND stats->>'purpose' IN ('normal','backfill')) normal,
  count(*) FILTER(WHERE stats->>'pool'='openrouter-free' AND stats->>'purpose'='backfill') backfill
  FROM runs WHERE substr(started_at,1,10)=?`).get(today)!;
 const screening=db.prepare("SELECT sum(cost_cny) cost FROM runs WHERE substr(started_at,1,7)='2026-12' AND stats->>'line'='screening'").get()!;
 const extraction=db.prepare(oldRead).get(today,'2026-12')!;
 const attempts=(sql:string,params:(string|number)[])=>{
  db.exec('SAVEPOINT attempt');
  const row=db.prepare(sql).get(...params);
  db.exec('ROLLBACK TO attempt; RELEASE attempt');
  return row;
 };
 for(const [position,cap,line] of [
  [6,Number(totals.tokens)+10,'screening'],[8,Number(screening.cost)+0.01,'screening'],
  [8,Number(extraction.cost_month)+0.01,'extraction'],[15,Number(totals.cost)+0.01,'screening'],
  [11,Number(totals.pool)+1,'screening'],[13,Number(totals.normal)+1,'screening'],[14,Number(totals.backfill)+1,'screening'],
 ] as const){
  for(const delta of [0,-0.000001]){
   const params=[...args];params[position-1]=cap+delta;params[8]=line;
   const old=attempts(oldReserve,params);
   expect(!!old).toBe(delta===0);
   expect(attempts(reserveBudget,params)).toEqual(old);
  }
 }
 // The first INSERT consumes the remaining tokens before the second can reserve.
 const params=[...args];params[5]=Number(totals.tokens)+10;
 expect(db.prepare(reserveBudget).get(...params)).toBeDefined();
 expect(db.prepare(reserveBudget).get(...params)).toBeUndefined();
});
it('uses the partial index for expiration and timestamp range searches for every aggregate',()=>{
 for(const [sql,params,index,count] of [
  [expireReservations,[cutoff],'runs_model_reserved',1],
  [readBudget,[today,'2026-12'],'runs_recent',1],
  [reserveBudget,args,'runs_recent',4],
 ] as const){
  const plan=f.sqlite.prepare('EXPLAIN QUERY PLAN '+sql).all(...params).map(r=>String(r.detail));
  expect(plan.join('\n')).not.toMatch(/SCAN runs\b/i);
  expect(plan.filter(detail=>detail.includes('SEARCH runs USING INDEX '+index)&&detail.includes('started_at'))).toHaveLength(count);
 }
});
