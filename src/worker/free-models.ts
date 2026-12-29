import { drizzle } from 'drizzle-orm/d1';
import { and, eq, isNull } from 'drizzle-orm';
import { offers } from '../db/schema';
import { liveStatus } from '../shared/lifecycle';
import { modelPatch, readCatalog, signature, targets, vercelPlan, type Observation } from '../shared/free-models';
import { normUrl } from '../shared/dedupe';
import type { LeadResolution } from '../shared/lead-review';
import { entityOfferVersion } from './identity/canonical';
import { IdentityService, type ModelUpdate } from './identity/service';
import { IdentityError } from './identity/store';

type State = {
  last_target: string | null;
  revision: string;
  last_count: number;
  pending: string | null;
  first_seen: string;
  anomaly_since: string | null;
  local_models: string | null;
  blocked: string;
};
const hour = 3600_000;
const actor = 'policy:free-model-sync-v1';

export async function stageModels(
  db: D1Database,
  offerId: string,
  expectedOfferVersion: string,
  update: ModelUpdate,
  reviewer: string,
  revision?: string,
) {
  const service = new IdentityService(db);
  const requestId = revision ?? 'undo:' + update.id;
  const guard = revision
    ? { sql: 'EXISTS(SELECT 1 FROM free_model_sync WHERE revision=?)', args: [revision] }
    : { sql: "EXISTS(SELECT 1 FROM auto_term_updates WHERE id=? AND state='applied')", args: [update.id] };
  const edit = await service.editManagedOffer(
    offerId,
    { requestId: 'models:' + requestId, expectedOfferVersion, fields: update.fields, actor: reviewer },
    {
      modelUpdate: update,
      source: {
        sql: guard.sql + ' AND NOT EXISTS(SELECT 1 FROM offer_proposals WHERE offer_id=?)',
        args: [...guard.args, offerId],
      },
    },
  );
  if (!edit.taskId) throw new IdentityError(409, '未生成名单更新版本');
  return { resume: requestId };
}

// Never trust a client-supplied task, revision, actor or patch. Only the original edit can be approved.
export async function finishModels(db: D1Database, requestId: string, reviewer = actor) {
  const edit = await db
    .prepare('SELECT * FROM free_model_edits WHERE request_id=? AND reviewer=?')
    .bind('models:' + requestId, reviewer)
    .first<{
      task_id: string;
      task_revision: number;
      business_revision: number;
      offer_updated_at: string;
      update_json: string;
    }>();
  if (!edit) throw new IdentityError(409, '名单更新不存在');
  const update: ModelUpdate = JSON.parse(edit.update_json);
  if (!!update.sync !== (reviewer === actor)) throw new IdentityError(409, '名单更新角色不匹配');
  const guard = {
    sql:
      `EXISTS(SELECT 1 FROM review_tasks t JOIN benefit_entities e ON e.id=t.entity_id
    JOIN offers o ON o.id=e.canonical_offer_id WHERE t.id=? AND e.business_revision=? AND o.updated_at=?
    AND e.current_approved_version_id=t.base_version_id AND o.review_state='approved' AND o.withdrawn_at IS NULL)
    AND ` +
      (update.sync
        ? 'EXISTS(SELECT 1 FROM free_model_sync WHERE revision=?)'
        : "EXISTS(SELECT 1 FROM auto_term_updates WHERE id=? AND state='applied')"),
    args: [edit.task_id, edit.business_revision, edit.offer_updated_at, update.sync ? requestId : update.id],
  };
  await new IdentityService(db).decideTask(
    edit.task_id,
    {
      requestId: 'models:' + requestId,
      expectedRevision: edit.task_revision,
      action: 'approve',
      role: 'admin',
      actor: reviewer,
      reasonCode: 'other',
      reason: update.sync ? '官方免费模型接口连续两次确认' : '管理员撤销免费名单更新',
    },
    guard,
    undefined,
    update,
  );
  return 'applied';
}

function check(db: D1Database, id: string, reason: string, fingerprint: string, now: string) {
  return db
    .prepare(
      `INSERT INTO free_model_checks(offer_id,reason,fingerprint,requested_at) VALUES(?,?,?,?)
    ON CONFLICT(offer_id) DO UPDATE SET reason=excluded.reason,fingerprint=excluded.fingerprint,requested_at=excluded.requested_at
    WHERE fingerprint<>excluded.fingerprint`,
    )
    .bind(id, reason, fingerprint, now);
}

async function routeVercel(db: D1Database, plan: ReturnType<typeof vercelPlan>, now: string) {
  const ids = JSON.stringify(plan.recheck);
  const statements = [
    db
      .prepare(
        "DELETE FROM free_model_checks WHERE fingerprint='paid' AND offer_id NOT IN (SELECT value FROM json_each(?))",
      )
      .bind(ids),
    db
      .prepare(
        `INSERT OR IGNORE INTO free_model_checks(offer_id,reason,fingerprint,requested_at)
      SELECT value,'Vercel 官方目录显示模型已收费，请复核免费条件','paid',? FROM json_each(?)`,
      )
      .bind(now, ids),
  ];
  // Reserve the normalized name and insert its first URL in the same transaction.
  const leads = plan.leads.map(({ key, name, url }) => {
    const resolution: LeadResolution = {
      status: 'manual',
      jobId: crypto.randomUUID(),
      attempts: 0,
      inconclusive: 0,
      checkedAt: now,
      nextAttemptAt: null,
      reason: 'Vercel 官方目录输入输出均为零价，请核实领取条件',
      queries: [],
      candidates: [],
    };
    return { key, name, url, urlKey: normUrl(url), resolution };
  });
  const json = JSON.stringify(leads);
  statements.push(
    db
      .prepare(
        `INSERT OR IGNORE INTO leads(origin,url,url_key,title,raw,status,resolution)
    SELECT 'sweep',value->>'url',value->>'urlKey','Vercel AI Gateway 免费模型 '||(value->>'name'),
      (value->>'name')||'：官方 pricing.input=0, pricing.output=0','reviewing',value->'resolution'
    FROM json_each(?) WHERE NOT EXISTS(SELECT 1 FROM free_model_leads WHERE model_key=json_extract(value,'$.key'))`,
      )
      .bind(json),
    db
      .prepare("INSERT OR IGNORE INTO free_model_leads SELECT value->>'key',value->>'url' FROM json_each(?)")
      .bind(json),
  );
  await db.batch(statements);
}

export async function reconcile(db: D1Database, obs: Observation, clock = new Date()) {
  const { provider } = obs,
    now = clock.toISOString(),
    revision = crypto.randomUUID();
  const state = await db.prepare('SELECT * FROM free_model_sync WHERE provider=?').bind(provider).first<State>();
  const current = (
    await drizzle(db)
      .select()
      .from(offers)
      .where(
        and(
          eq(offers.platformId, provider),
          eq(offers.reviewState, 'approved'),
          isNull(offers.withdrawnAt),
          provider === 'vercel' ? undefined : eq(offers.id, targets[provider]),
        ),
      )
  ).filter((o) => liveStatus(o, clock) !== 'ended');
  const entry = provider === 'vercel' ? undefined : current[0];
  const entity =
    entry &&
    (await db
      .prepare(
        `SELECT id,business_revision,current_approved_version_id FROM benefit_entities
    WHERE canonical_offer_id=? AND platform_id=? AND state='active'`,
      )
      .bind(entry.id, provider)
      .first<{ id: string; business_revision: number; current_approved_version_id: string }>());
  let data;
  try {
    data = readCatalog(obs);
  } catch {
    obs = { provider, rows: null };
    data = readCatalog(obs);
  }
  const { models } = data,
    count = models.length,
    target = signature(models);
  const baseline = state?.last_count || (entry?.models.length ?? 0);
  const anomaly = !obs.rows
    ? '接口错误'
    : !count
      ? '免费名单为空'
      : count > 80
        ? '名单超过字段上限'
        : null;
  const plan = provider === 'vercel' ? vercelPlan(current, data) : null;
  const local = entry ? signature(entry.models) : null;
  const blocked: string[] = JSON.parse(state?.blocked ?? '[]');
  // The approval transaction records its own resulting set. Any later external change wins.
  if (state?.local_models && local && state.local_models !== local && !anomaly) {
    const previousTarget = state.last_target ?? target;
    if (!blocked.includes(previousTarget)) blocked.push(previousTarget);
  }
  const pending = anomaly
    ? null
    : JSON.stringify([target, local, entity?.current_approved_version_id, plan?.recheck.sort()]);
  const first = state && pending && pending === state.pending ? state.first_seen : now;
  // A large drop must stay stable against the pre-drop count for the whole window.
  // A matching live entry (including a manual correction) establishes the baseline immediately.
  const largeDrop = target !== local && count * 2 <= baseline;
  const waiting = +clock - Date.parse(first) < (largeDrop ? 48 : 5) * hour;
  const saved = await db
    .prepare(
      `INSERT INTO free_model_sync
    (provider,revision,last_count,pending,first_seen,anomaly_since,anomaly,local_models,blocked,last_target)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(provider) DO UPDATE SET revision=excluded.revision,
    last_count=excluded.last_count,pending=excluded.pending,first_seen=excluded.first_seen,
    anomaly_since=excluded.anomaly_since,anomaly=excluded.anomaly,local_models=excluded.local_models,
    blocked=excluded.blocked,last_target=excluded.last_target WHERE revision=?`,
    )
    .bind(
      provider,
      revision,
      anomaly || (largeDrop && waiting) ? baseline : count,
      pending,
      first,
      anomaly ? (state?.anomaly_since ?? now) : null,
      anomaly,
      anomaly ? (state?.local_models ?? local) : local,
      JSON.stringify(blocked),
      anomaly ? (state?.last_target ?? null) : target,
      state?.revision ?? null,
    )
    .run();
  if (!saved.meta.changes) return 'conflict';
  if (anomaly) {
    if (entry && obs.rows && !count) await check(db, entry.id, '免费名单为空，请复核，不自动下架', 'empty', now).run();
    return anomaly;
  }
  if (entry && state?.anomaly_since)
    await db.prepare("DELETE FROM free_model_checks WHERE offer_id=? AND fingerprint='empty'").bind(entry.id).run();
  if (target === local) return 'unchanged';
  if (waiting) return 'pending';
  if (plan) {
    await routeVercel(db, plan, now);
    return 'review';
  }
  if (!entry || !entity?.current_approved_version_id) return 'unchanged';
  if (blocked.includes(target)) return 'blocked';
  const undone = await db
    .prepare(
      `SELECT fields_json FROM auto_term_updates
    WHERE entity_id=? AND state='undone' AND candidate_id IS NULL`,
    )
    .bind(entity.id)
    .all<{ fields_json: string }>();
  if (undone.results.some((row) => signature(JSON.parse(row.fields_json).models) === target)) return 'blocked';
  const patch = modelPatch(entry, models);
  try {
    return await stageModels(
      db,
      entry.id,
      entityOfferVersion(entity, entry.updatedAt),
      {
        id: crypto.randomUUID(),
        fields: patch.fields,
        sync: { provider, signature: target, rewrite: patch.rewrite },
      },
      actor,
      revision,
    );
  } catch (e) {
    if (e instanceof IdentityError) return 'conflict';
    throw e;
  }
}
