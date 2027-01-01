import { dutyFactsChanged } from '../../shared/duty';

export type Stage = { newWaitHours: 0 | 20; updates: 'confirm' | 'wait'; lowRiskBrake: boolean };
/** Replay in judgment order. A first error after promotion does not revoke the stage. */
export async function dutyStage(db: D1Database): Promise<Stage> {
  const rows = await db
    .prepare(
      `select verdict,outcome,json_extract(detail_json,'$.lowRisk') lowRisk from duty_decisions where verdict in ('update','ended','new') and outcome is not null and coalesce(json_extract(detail_json,'$.reuse'),0)=0 order by outcome_at,rowid`,
    )
    .all<{ verdict: string; outcome: string; lowRisk: number | null }>();
  function earned(listing: boolean) {
    const window: boolean[] = [];
    let enabled = false;
    for (const r of rows.results) {
      if (r.lowRisk || (r.verdict === 'new') !== listing) continue;
      window.push(r.outcome === 'right');
      if (window.length > 50) window.shift();
      const n = listing ? 50 : 30;
      if (window.filter((x) => !x).length >= 2) enabled = false;
      else if (window.length >= n && window.slice(-n).every(Boolean)) enabled = true;
    }
    return enabled;
  }
  // Owner decisions during a pause advance the same window as automatic approvals.
  const recent = rows.results.filter(r => r.lowRisk).slice(-50);
  const lowRiskBrake = recent.filter(r => r.outcome === 'wrong').length >= 2;
  return { newWaitHours: earned(true) ? 0 : 20, updates: earned(false) ? 'wait' : 'confirm', lowRiskBrake };
}
export async function refreshOutcomes(db: D1Database, now = new Date()) {
  // Compare only unscored edits. Match the decision again in the write in case approval raced this read.
  const edits = await db
    .prepare(
      `
    select d.id,d.verdict,r.id decision,json_extract(d.detail_json,'$.fields') fields,v.display_candidate_json approved
    from duty_decisions d join review_tasks t on t.id=d.task_id
    join review_decisions r on r.id=t.decision_id join benefit_versions v on v.id=t.version_id
    where d.outcome is null and d.state not in ('parked','undone') and r.action='approve' and r.actor!='policy:duty-v1'
      and t.revision!=d.task_revision+1 and json_extract(d.detail_json,'$.step') is null`,
    )
    .all<{ id: string; verdict: string; decision: string; fields: string | null; approved: string }>();
  const scores = edits.results.map((row) => [
    row.id,
    row.decision,
    dutyFactsChanged(row.verdict, JSON.parse(row.fields ?? '{}'), JSON.parse(row.approved)) ? 'wrong' : 'right',
  ]);
  await db
    .prepare(
      `with results as materialized (
 select d.id,
 case when d.state='undone' then 'undone'
 when r.action='approve' then 'done'
 when r.action='reject' or t.state='cancelled' then 'dropped'
 else d.state end next_state,
 case when d.state='undone' or (r.action='reject' and not (r.actor='policy:duty-v1' and r.reason_code='expired')) or (r.action='approve' and (o.withdrawn_at is not null or o.review_state is not 'approved')) then 'wrong'
 when r.action='approve' and r.actor!='policy:duty-v1' and t.revision!=d.task_revision+1 and d.outcome is null then
   (select json_extract(value,'$[2]') from json_each(?3) where json_extract(value,'$[0]')=d.id and json_extract(value,'$[1]')=r.id)
 when r.action='approve' and (r.actor!='policy:duty-v1' or r.created_at<=?1) then 'right'
 when d.state='done' and d.verdict in ('same','reject') and d.created_at<=?1 then 'right'
 else d.outcome end result,r.id decision
 from duty_decisions d left join review_tasks t on t.id=d.task_id left join review_decisions r on r.id=t.decision_id left join offers o on o.id=d.offer_id
 where d.state!='parked' and d.outcome is not 'wrong' and json_extract(d.detail_json,'$.step') is null)
 update duty_decisions as d set state=x.next_state,outcome=x.result,outcome_at=case
   when d.outcome is x.result then d.outcome_at
   when d.outcome is null then coalesce(d.outcome_at,?2)
   else ?2 end,decision_id=coalesce(x.decision,d.decision_id)
 from results x where d.id=x.id and (d.state!=x.next_state or d.outcome is not x.result)`,
    )
    .bind(new Date(+now - 7 * 86400000).toISOString(), now.toISOString(), JSON.stringify(scores))
    .run();
}
