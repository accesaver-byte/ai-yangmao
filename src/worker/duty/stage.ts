export type Stage = { newWaitHours: 0 | 20; updates: 'confirm' | 'wait' };
/** Replay in judgment order. A first error after promotion does not revoke the stage. */
export async function dutyStage(db: D1Database): Promise<Stage> {
  const rows = await db
    .prepare(
      `select verdict,outcome from duty_decisions where verdict in ('update','ended','new') and outcome is not null and coalesce(json_extract(detail_json,'$.reuse'),0)=0 order by outcome_at,rowid`,
    )
    .all<{ verdict: string; outcome: string }>();
  function earned(listing: boolean) {
    const window: boolean[] = [];
    let enabled = false;
    for (const r of rows.results) {
      if ((r.verdict === 'new') !== listing) continue;
      window.push(r.outcome === 'right');
      if (window.length > 50) window.shift();
      const n = listing ? 50 : 30;
      if (window.filter((x) => !x).length >= 2) enabled = false;
      else if (window.length >= n && window.slice(-n).every(Boolean)) enabled = true;
    }
    return enabled;
  }
  return { newWaitHours: earned(true) ? 0 : 20, updates: earned(false) ? 'wait' : 'confirm' };
}
export async function refreshOutcomes(db: D1Database, now = new Date()) {
  await db
    .prepare(
      `with results as materialized (
 select d.id,
 case when d.state='undone' then 'undone'
 when r.action='approve' then 'done'
 when r.action='reject' or t.state='cancelled' then 'dropped'
 else d.state end next_state,
 case when d.state='undone' or (r.action='reject' and not (r.actor='policy:duty-v1' and r.reason_code='expired')) or (r.action='approve' and (o.withdrawn_at is not null or o.review_state!='approved' or t.revision!=d.task_revision+1)) then 'wrong'
 when r.action='approve' and (r.actor!='policy:duty-v1' or r.created_at<=?1) then 'right'
 when d.state='done' and d.verdict in ('same','reject') and d.created_at<=?1 then 'right'
 else d.outcome end result,r.id decision
 from duty_decisions d left join review_tasks t on t.id=d.task_id left join review_decisions r on r.id=t.decision_id left join offers o on o.id=d.offer_id
 where d.state!='parked' and d.outcome is not 'wrong' and json_extract(d.detail_json,'$.step') is null)
 update duty_decisions as d set state=x.next_state,outcome=x.result,outcome_at=case when d.outcome is not x.result then ?2 else d.outcome_at end,decision_id=coalesce(x.decision,d.decision_id)
 from results x where d.id=x.id and (d.state!=x.next_state or d.outcome is not x.result)`,
    )
    .bind(new Date(+now - 7 * 86400000).toISOString(), now.toISOString())
    .run();
}
