import { dutyDeadline } from '../../shared/duty';
import { IdentityService } from '../identity/service';
import { IdentityError } from '../identity/store';
import { refreshOutcomes } from './stage';
import { z } from 'zod';
/** A single guarded approval can consume most of the D1 request budget. */
export async function settle(db: D1Database, runId: string, only?: string) {
  const rows = await db
    .prepare(
      `select d.id,d.task_id,d.task_revision,t.revision,t.state,d.verdict,
 coalesce(json_extract(d.detail_json,'$.answer.fields.claimEnd'),o.claim_end) deadline,o.source_tz
 from duty_decisions d left join review_tasks t on t.id=d.task_id left join offers o on o.id=d.offer_id
 where d.state='waiting' and d.due_at<=? and json_extract(d.detail_json,'$.step') is null and (? is null or d.id=?)
 and exists(select 1 from duty_runs where id=? and finished_at is null and started_at>?) order by d.due_at,d.id limit 2`,
    )
    .bind(new Date().toISOString(), only ?? null, only ?? null, runId, new Date(Date.now() - 5400000).toISOString())
    .all<{
      id: string;
      task_id: string;
      task_revision: number;
      revision: number;
      state: string;
      verdict: string;
      deadline: string | null;
      source_tz: string | null;
    }>();
  const [r, next] = rows.results;
  let published = 0,
    dropped = 0;
  if (r) {
    const end = r.verdict === 'new' ? dutyDeadline(r.deadline, r.source_tz ?? 'UTC') : null;
    const expired = !!end && +end < Date.now();
    let decision: string | null = null,
      problem = 'task_changed';
    if (r.revision === r.task_revision && ['manual', 'open'].includes(r.state)) {
      try {
        decision = (
          await new IdentityService(db).decideTask(
            r.task_id,
            {
              requestId: 'settle:' + r.id,
              actor: 'policy:duty-v1',
              role: 'reviewer',
              expectedRevision: r.task_revision,
              action: expired ? 'reject' : 'approve',
              ...(expired ? { reasonCode: 'expired' as const } : {}),
              reason: expired ? '等待期内已结束' : '值班编辑等待期已满，依据与条款未变',
            },
            {
              sql: "exists(select 1 from duty_decisions where id=? and state='waiting' and due_at<=?)",
              args: [r.id, new Date().toISOString()],
            },
          )
        ).decisionId;
      } catch (e) {
        if (!(e instanceof IdentityError || e instanceof z.ZodError)) throw e;
        problem = 'approval_guard';
      }
    }
    if (decision && expired) {
      await db
        .prepare(
          `update duty_decisions set state='dropped',decision_id=?,detail_json=json_set(detail_json,'$.problems',json_array('等待期内已结束')) where id=? and state='waiting'`,
        )
        .bind(decision, r.id)
        .run();
      dropped++;
    } else if (decision) {
      await db
        .prepare("update duty_decisions set state='done',decision_id=? where id=? and state='waiting'")
        .bind(decision, r.id)
        .run();
      published++;
    } else {
      await db
        .prepare(
          "update duty_decisions set state=?,created_at=case when ?='parked' then ? else created_at end,detail_json=json_set(detail_json,'$.problems',json_array(?)) where id=? and state='waiting'",
        )
        .bind(
          problem === 'approval_guard' ? 'parked' : 'dropped',
          problem === 'approval_guard' ? 'parked' : 'dropped',
          new Date().toISOString(),
          problem,
          r.id,
        )
        .run();
      dropped++;
    }
  }
  await refreshOutcomes(db);
  return { published, dropped, more: !!next };
}
