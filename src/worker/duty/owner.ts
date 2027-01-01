import { voteCheckCounts } from '../votes';
import { ASPECTS } from '../../shared/duty';
import { IdentityService } from '../identity/service';
import { IdentityError } from '../identity/store';
import { reopenLeadClosure } from '../identity/lead-closure';
import { entityOfferVersion } from '../identity/canonical';
import { MutationBuilder, commitIdentityMutation } from '../identity/commit';
import { stableJson, sha256 } from '../../shared/identity/normalize';
import { actor, entity, type Detail } from './decide';
import type { Stage } from './stage';
type Decision = {
  run_id: string;
  outcome_at: string | null;
  id: string;
  ref: string;
  state: string;
  verdict: string;
  line_zh: string;
  offer_id: string | null;
  task_id: string | null;
  task_revision: number;
  decision_id: string | null;
  outcome: string | null;
  created_at: string;
  detail_json: string;
};
function wordingChanges({ lowRiskKind, previous, fields }: Detail) {
  if (!lowRiskKind || !previous || !fields) return [];
  const text = (v: unknown) => Array.from((Array.isArray(v) ? v.join('、') : String(v ?? '')).replace(/\s+/g, ' '));
  const labels = { title: '标题', valueText: '权益', creditValidity: '有效期', steps: '步骤' };
  return (Object.keys(labels) as (keyof typeof labels)[]).flatMap(key => {
    if (!(key in fields)) return [];
    const before = text(previous[key]), after = text(fields[key]);
    let at = 0;
    while (at < before.length && before[at] === after[at]) at++;
    const start = Math.max(0, at - 3);
    const excerpt = (chars: string[]) => chars.length
      ? (start ? '…' : '') + chars.slice(start, start + 10).join('') + (chars.length > start + 10 ? '…' : '')
      : '无';
    return [labels[key] + ' ' + excerpt(before) + ' → ' + excerpt(after)];
  });
}
function decisionLine(row: Decision, d: Detail) {
  if (d.problems?.includes('delist')) return row.line_zh + '｜建议下架';
  if (row.verdict === 'ended') return row.line_zh + '｜已结束';
  if (row.verdict !== 'update') return row.line_zh;
  const labels = { amount: '额度', models: '模型', audience: '对象', claim: '领取', deadline: '截止', available: '状态' };
  const terms = ASPECTS.flatMap((key) => {
    const aspect = d.answer?.aspects[key];
    if (aspect?.state !== 'changed') return [];
    if (d.lowRiskKind && !(key === 'models' && d.fields?.models) && !(key === 'deadline' && d.fields?.claimEnd)) return [];
    const value =
      key === 'models' && Array.isArray(d.fields?.models) && d.target
        ? d.target.terms.models.length + ' 个 → ' + d.fields.models.length + ' 个'
        : aspect.now;
    return [labels[key] + ' ' + value];
  });
  const changes = [...wordingChanges(d), ...terms]
    .join('；')
    .replace(/[\r\n]+/g, ' ');
  return row.line_zh + (d.zoneUnconfirmed ? '｜时区未确认' : '') + (changes ? '｜' + Array.from(changes).slice(0, 60).join('') : '');
}
// Both queries order newest first, with insertion order breaking timestamp ties.
// Keep the full history for settlement and outcome counts.
function latestPending<T extends Decision>(rows: T[]) {
  const seen = new Set<string>();
  return rows.filter((r) => {
    if (!r.offer_id || !['waiting', 'asked'].includes(r.state)) return true;
    if (seen.has(r.offer_id)) return false;
    seen.add(r.offer_id);
    return true;
  });
}
export async function listDuty(db: D1Database, days: number) {
  const rows = await db
    .prepare(
      "select * from duty_decisions where created_at>=? and not (ref like 'offer:%' and verdict='same') order by created_at desc,rowid desc",
    )
    .bind(new Date(Date.now() - days * 86400000).toISOString())
    .all<Decision>();
  return latestPending(rows.results).map((r) => {
    const d: Detail = JSON.parse(r.detail_json),
      a = d.answer;
    return {
      id: r.id,
      line: decisionLine(r, d),
      verdict: r.verdict,
      state: r.state,
      ...(d.original ? { original: d.original } : {}),
      reason: [
        a?.reason,
        ...(a?.explained ?? []).map((x) => x.fact + '：' + x.why),
        ...(d.problems ?? []).filter((p) => p !== 'delist'),
      ]
        .filter(Boolean)
        .join(' · '),
      quotes: [
        ...new Set([
          ...(a?.snippets ?? []),
          ...Object.values(a?.aspects ?? {})
            .map((v) => v.quote)
            .filter(Boolean),
          ...(d.source?.item.quotes ?? []),
        ]),
      ],
      officialUrl: a?.officialUrl ?? null,
      offerId: r.offer_id,
      at: r.created_at,
      outcome: r.outcome,
    };
  });
}
const conflict = () => new IdentityError(409, '条目或审核任务已有变化，请刷新后核对');
const reason = '管理员撤销值班编辑决定，恢复原审核状态';
async function reopenCard(db: D1Database, id: string, who: string) {
  const row = await db
    .prepare(
      `select r.id,coalesce(e.business_revision,c.revision) revision from review_decisions r left join benefit_entities e on e.id=r.entity_id left join intake_candidates c on c.id=r.candidate_id
 where r.actor=? and (r.idempotency_key=? or r.idempotency_key glob ?) and r.action='reject' and not exists(select 1 from review_decisions n where n.supersedes_id=r.id) limit 1`,
    )
    .bind(actor, 'decide:' + id + ':close', 'decide:' + id + ':close:*')
    .first<{ id: string; revision: number }>();
  if (!row) return false;
  await new IdentityService(db).reopenDecision(row.id, {
    actor: who,
    requestId: 'undo:' + id + ':' + row.id,
    expectedRevision: row.revision,
    reason,
    basis: { description: reason },
  });
  return true;
}
async function restoreLead(db: D1Database, row: Decision, d: Detail, who: string) {
  const id = Number(row.ref.slice(5));
  const lead = await db
    .prepare('select status,resolution from leads where id=?')
    .bind(id)
    .first<{ status: string; resolution: string }>();
  if (!lead || JSON.parse(lead.resolution ?? 'null')?.jobId !== row.id) throw conflict();
  if (row.verdict === 'reject' && !d.linked) {
    const c = await db
      .prepare('select c.revision from intake_candidates c join review_decisions r on r.candidate_id=c.id where r.id=?')
      .bind(row.decision_id)
      .first<{ revision: number }>();
    if (!c) throw conflict();
    await reopenLeadClosure(db, {
      leadId: id,
      decisionId: row.decision_id!,
      expectedRevision: c.revision,
      requestId: 'undo:' + row.id,
      actor: who,
    });
  }
  const changed = await db
    .prepare("update leads set status='reviewing',offer_id=null,resolution=? where id=? and status=? and resolution=?")
    .bind(JSON.stringify(d.originalLead), id, lead.status, lead.resolution)
    .run();
  if (!changed.meta.changes) throw conflict();
}
type UndoDetail = Detail & { restoring?: { id: string; revision: number }; restored?: boolean };
async function reverseOffer(db: D1Database, row: Decision, d: UndoDetail, who: string) {
  const service = new IdentityService(db),
    id = row.offer_id!,
    requestId = 'undo:' + row.id;
  if (d.restoring) {
    await service.decideTask(d.restoring.id, {
      action: 'approve',
      actor: who,
      role: 'admin',
      requestId: requestId + ':approve',
      expectedRevision: d.restoring.revision,
      reason,
    });
    return;
  }
  const task = await db
    .prepare(
      `select t.state,t.revision,t.entity_id,r.action,r.id as decision,
 (select id from review_decisions where entity_id=t.entity_id and action='approve' order by rowid desc limit 1) latest
 from review_tasks t left join review_decisions r on r.id=t.decision_id where t.id=?`,
    )
    .bind(row.task_id)
    .first<{
      state: string;
      revision: number;
      entity_id: string;
      action: string;
      decision: string;
      latest: string;
    }>();
  if (!task) throw conflict();
  if (task.action === 'reject' || task.state === 'cancelled') return;
  const e = await entity(db, id);
  if (!e || e.id !== task.entity_id) throw conflict();
  if (task.state === 'manual' || task.state === 'open') {
    if (task.revision !== row.task_revision) throw conflict();
    // A waiting listing remains a pending draft. An update must relinquish its proposal without rejecting the approved facts.
    if (row.verdict === 'new') throw conflict();
    const builder = new MutationBuilder(db, requestId, await sha256(stableJson({ id, reason, who })));
    builder.require("exists(select 1 from review_tasks where id=? and state in ('manual','open'))", [row.task_id]);
    builder.update('review_tasks', { state: 'cancelled', revision: task.revision + 1 }, 'id=?', [row.task_id]);
    builder.remove('offer_proposals', 'offer_id=?', [id]);
    builder.update('benefit_entities', { business_revision: e.business_revision + 1 }, 'id=?', [e.id]);
    const result = await commitIdentityMutation(
      db,
      builder.plan(
        [
          { kind: 'entity', id: e.id, revision: e.business_revision },
          { kind: 'task', id: row.task_id!, revision: task.revision },
        ],
        { ok: true },
      ),
    );
    if (result.status === 'conflict') throw conflict();
    return;
  }
  if (task.action !== 'approve' || task.latest !== task.decision || task.revision !== row.task_revision + 1) throw conflict();
  const expectedOfferVersion = entityOfferVersion(e, e.updated_at);
  if (row.verdict === 'new') {
    await service.setVisibility(id, { actor: who, action: 'unpublish', requestId, expectedOfferVersion, reason });
    return;
  }
  if (!d.previous) throw conflict();
  const edit = await service.editManagedOffer(id, { requestId, actor: who, fields: d.previous, expectedOfferVersion });
  if (edit.taskId) {
    d.restoring = { id: edit.taskId, revision: edit.revision };
    return true;
  }
}
export async function undoDuty(db: D1Database, id: string, who: string) {
  const row = await db.prepare('select * from duty_decisions where id=?').bind(id).first<Decision>();
  if (!row) throw new IdentityError(404, '没有这条值班决定');
  if (row.state === 'undone') return { more: false };
  const d: UndoDetail = JSON.parse(row.detail_json);
  if (row.state === 'waiting' && row.verdict === 'new') {
    // Race the publication guard in one statement. Never leave an undo between two requests with the timer still armed.
    const stopped = await db
      .prepare(
        `update duty_decisions set state='undone',outcome='wrong',outcome_at=?,detail_json=json_set(detail_json,'$.undoneBy',?)
      where id=? and state='waiting' and exists(select 1 from review_tasks t where t.id=duty_decisions.task_id and t.state in ('open','manual') and t.revision=duty_decisions.task_revision)`,
      )
      .bind(new Date().toISOString(), who, id)
      .run();
    if (stopped.meta.changes) return { more: false };
  }
  if (!d.restored && row.task_id && !d.reuse && row.state !== 'parked' && row.state !== 'dropped') {
    const pending = await reverseOffer(db, row, d, who);
    d.restored = !pending;
    await db.prepare('update duty_decisions set detail_json=? where id=?').bind(JSON.stringify(d), id).run();
    return { more: true };
  }
  if (row.state !== 'parked' && (row.state !== 'dropped' || d.sourceDecision || d.linked)) {
    if (row.ref.startsWith('card:') && (await reopenCard(db, id, who))) return { more: true };
    if (row.ref.startsWith('lead:') && (d.linked || row.verdict === 'reject')) await restoreLead(db, row, d, who);
    if (row.ref.startsWith('offer:') && row.verdict === 'same')
      await db
        .prepare("update offer_passages set snippets_json='[]' where offer_id=? and snippets_json=?")
        .bind(row.offer_id, JSON.stringify(d.answer.snippets))
        .run();
  }
  await db
    .prepare(
      "update duty_decisions set state='undone',outcome='wrong',outcome_at=?,detail_json=json_set(detail_json,'$.undoneBy',?) where id=?",
    )
    .bind(new Date().toISOString(), who, id)
    .run();
  return { more: false };
}
const ny = (date: Date) =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(
    date,
  );
function stageChange(before?: Stage, after?: Stage) {
  if (!before || !after) return null;
  const notes = [];
  if (before.updates !== after.updates)
    notes.push(after.updates === 'wait' ? '条款更新改为等待 20 小时后自动应用' : '条款更新恢复逐条确认');
  if (before.newWaitHours !== after.newWaitHours)
    notes.push(after.newWaitHours ? '新福利恢复等待 20 小时' : '新福利改为当天上架');
  return notes.join('，') || null;
}
export async function dutyDigest(db: D1Database, now: Date, heldVotes?: string[]) {
  const runs = await db
    .prepare(
      `select id,started_at,finished_at,ok,stats_json,note,(select count(*) from offer_passages where fails>=3) unreadable from duty_runs order by started_at desc limit 2`,
    )
    .all<{
      id: string;
      started_at: string;
      finished_at: string | null;
      ok: number;
      stats_json: string;
      note: string | null;
      unreadable: number;
    }>();
  const [r, last] = runs.results;
  if (!r) return null;
  heldVotes ??= (await voteCheckCounts(db)).held;
  const today = ny(now),
    ran = !!r.ok && !!r.finished_at && ny(new Date(r.finished_at)) === today;
  const stats = JSON.parse(r.stats_json ?? '{}'),
    previous = JSON.parse(last?.stats_json ?? '{}');
  const rows = await db
    .prepare(
      `select d.*,p.name vendor,t.state task_state,r.actor from duty_decisions d left join offers o on o.id=d.offer_id left join platforms p on p.id=o.platform_id left join review_tasks t on t.id=d.task_id left join review_decisions r on r.id=t.decision_id
 where d.run_id=? or d.state in ('waiting','asked') or d.created_at>=? or d.outcome_at>=? order by d.created_at desc,d.rowid desc`,
    )
    .bind(r.id, new Date(+now - 8 * 86400000).toISOString(), new Date(+now - 8 * 86400000).toISOString())
    .all<Decision & { vendor: string; task_state: string; actor: string }>();
  const active = rows.results.filter((x) => !JSON.parse(x.detail_json).reuse);
  const pending = latestPending(rows.results.filter((x) => ['open', 'manual', 'checking'].includes(x.task_state)));
  const list = (state: string, listing = false) =>
    pending
      .filter((x) => x.state === state && (x.verdict === 'new') === listing)
      .map((x) => {
        const detail: Detail = JSON.parse(x.detail_json);
        return {
          title:
            x.verdict === 'new'
              ? [x.vendor, detail.fields?.title ?? x.line_zh].filter(Boolean).join('｜')
              : decisionLine(x, detail),
          url: 'https://ai-yangmao.com/#admin-offer-' + encodeURIComponent(x.offer_id!),
        };
      });
  const current = rows.results.filter((x) => x.run_id === r.id && ny(new Date(r.started_at)) === today);
  // Deduplicate by the normalized evidence address over all runs, including those before this week's window.
  const newVendors: { title: string; url: string; reason: string }[] = [];
  if (
    current.some((x) => x.state === 'parked' && x.verdict === 'new' && (x.ref.startsWith('lead:') || x.ref.startsWith('card:')))
  ) {
    const first = await db
      .prepare(
        `select id from duty_decisions where run_id=? and rowid in (
      select min(rowid) from duty_decisions where verdict='new' and json_extract(detail_json,'$.newVendorKey') is not null
      group by json_extract(detail_json,'$.newVendorKey'))`,
      )
      .bind(r.id)
      .all<{ id: string }>();
    const ids = new Set(first.results.map((x) => x.id));
    for (const row of current) {
      if (!ids.has(row.id) || row.state !== 'parked') continue;
      const { answer }: Detail = JSON.parse(row.detail_json);
      if (answer.officialUrl && answer.fields?.title) newVendors.push({
        title: answer.fields.title, url: answer.officialUrl,
        reason: answer.reason.replace(/^新厂商，等你决定收不收。/, '').split(/(?<=[。！？]|[.!?](?=\s))|\n/)[0].trim(),
      });
    }
  }
  const weekStart = new Date(Date.parse(today) - 7 * 86400000).toISOString().slice(0, 10);
  const inWeek = (s: string | null) => !!s && ny(new Date(s)) >= weekStart && ny(new Date(s)) < today;
  const week =
    new Date(today).getUTCDay() === 1
      ? {
          updates: active.filter((x) => inWeek(x.created_at) && ['update', 'ended'].includes(x.verdict) && x.task_id).length,
          wrong: active.filter((x) => inWeek(x.outcome_at) && x.outcome === 'wrong').length,
          ownerActions: active.filter((x) => inWeek(x.outcome_at) && (x.state === 'undone' || (x.actor && x.actor !== actor)))
            .length,
        }
      : null;
  return {
    ran,
    finishedAt: r.finished_at,
    note: ny(new Date(r.started_at)) === today ? r.note : null,
    seen: ny(new Date(r.started_at)) === today ? (stats.seen ?? 0) : 0,
    checked: ny(new Date(r.started_at)) === today ? (stats.checked ?? 0) : 0,
    waiting: list('waiting', true),
    updating: list('waiting'),
    asked: list('asked'),
    newVendors,
    delist: current.flatMap((x) => {
      if (x.state !== 'parked' || x.verdict !== 'reject' || !x.offer_id) return [];
      const detail: Detail = JSON.parse(x.detail_json);
      if (!detail.problems?.includes('delist')) return [];
      return [
        {
          title: x.line_zh,
          reason: Array.from(detail.answer.reason).slice(0, 60).join(''),
          url: 'https://ai-yangmao.com/#admin-offer-' + encodeURIComponent(x.offer_id),
        },
      ];
    }),
    same: current.filter((x) => x.state === 'done' && x.verdict === 'same' && !x.ref.startsWith('offer:')).length,
    rejected: current.filter((x) => x.state === 'done' && x.verdict === 'reject').length,
    parked: new Set([...heldVotes, ...current.filter((x) => x.state === 'parked').map(x => x.ref)]).size,
    left: ny(new Date(r.started_at)) === today ? (stats.left ?? 0) : 0,
    unreadable: r.unreadable,
    unreadableDirectories:(await db.prepare("select host from duty_promo_sites where matched is not null and fails>=3 order by host").all<{host:string}>()).results.map(s=>s.host),
    unreadablePeers: (await db.prepare(`select source_id from duty_scout_reads join sources on sources.id=source_id
      where kind='peer' and enabled=1 and fails>=3 order by source_id`).all<{source_id:string}>()).results.map(x=>x.source_id),
    stageChange: ny(new Date(r.started_at)) === today ? stageChange(previous.stage, stats.stage) : null,
    week,
  };
}
