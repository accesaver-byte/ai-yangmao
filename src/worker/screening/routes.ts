import { listAutoTermUpdates, confirmAutoTermUpdate, undoAutoTermUpdate } from '../identity/auto-update';
import { amounts } from '../../shared/identity/perk-anchors';
import { IdentityError } from '../identity/store';
import { Hono } from 'hono';
import { z } from 'zod';
import { platformMentioned } from '../../shared/lead-scope';
import { SCREENING_PROMPT_VERSION } from '../../shared/screening/version';
import { platformProfileSchema, screeningMode, screeningVerdictSchema } from '../../shared/screening/types';
import { putProfile } from './profiles';
import { compareQueueOrder, latestUsefulReviewAt, systemDueAt } from '../../shared/screening/urgency';
import { buildMemoryPage, reviewerNames } from './memory';
import { ScreeningStore, retryableScreening } from './store';
import { confirmAutoClosed, listAutoClosed, markWronglyClosed } from './spot-check';
import { listNoisySources, listPageRefusals, undoPageRefusal } from './page-refusals';
import { applyModelDuplicate, applyRecordedModelDuplicates, confirmModelClosedCard, listModelClosedCards, trustedDuplicateModels, trustedModels, isTrustedModel, trustedModelSql, undoModelClosedCard } from './model-duplicate';
import { activeTitleRules, applyRuleToOpenLeads, createIntakeRule, listIntakeRules, retireIntakeRule, RuleError, suggestIntakeRules } from './intake-rules';
import type { Env } from '../index';
import { missingUrgencyPreferences, readUrgentReview, urgentReviewQueue } from './urgent-review';

export const screeningIngestRoutes = new Hono<{ Bindings: Env }>();

screeningIngestRoutes.get('/memory', async c => {
  const limit = Math.min(500, Math.max(1, Number(c.req.query('limit') ?? 500) || 500));
  const cursor = c.req.query('cursor') || null;
  const page = await buildMemoryPage(c.env.DB, cursor, limit, reviewerNames(c.env));
  const first = !cursor;
  const rules = first ? (await c.env.DB.prepare(`SELECT id, kind, scope_kind scopeKind, scope_value scopeValue, category, description, pattern, status FROM screening_rules`).all()).results : [];
  const profiles = first ? (await c.env.DB.prepare(`SELECT profile_json FROM platform_profiles ORDER BY platform_id`).all<{ profile_json: string }>()).results.map(row => JSON.parse(row.profile_json)) : [];
  const calibrations = first ? (await c.env.DB.prepare(`SELECT model, close_threshold closeThreshold, new_threshold newThreshold, sample_size sampleSize, close_precision closePrecision, wrong_new_rate wrongNewRate, recurring_false_closes recurringFalseCloses, status FROM screening_calibrations`).all()).results : [];
  return c.json({ records: page.records, rules, profiles, calibrations, nextCursor: page.nextCursor });
});

const verdictBody = z.object({
  requestId: z.string().min(1), retryOf: z.string().min(1).optional(), routed: z.boolean().optional(),
  itemId: z.string().min(1),
  subject: z.object({
    kind: z.enum(['lead', 'task']), leadId: z.number().optional(), taskId: z.string().optional(), candidateId: z.string().optional(),
    platformId: z.string().nullable().optional(), origin: z.string().nullable().optional(), discoveredAt: z.string(),
  }),
  verdict: screeningVerdictSchema,
  model: z.string(), calibrated: z.boolean(), promptVersion: z.string(), contextHash: z.string(), downgradeReasons: z.array(z.string()).default([]),
});

screeningIngestRoutes.post('/verdicts', async c => {
  const body = verdictBody.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'invalid verdict' }, 400);
  if (body.data.subject.kind === 'lead' && await c.env.DB.prepare("SELECT 1 FROM leads WHERE id=? AND origin in ('peer','promo')").bind(Number(body.data.subject.leadId ?? body.data.itemId.slice(5))).first())
    return c.json({ error: 'duty only' }, 409);
  const verdict = body.data.verdict;
  const model = body.data.routed ? 'routed:' + body.data.model : body.data.model;
  const retryOf = body.data.retryOf;
  if (retryOf && body.data.itemId !== (body.data.subject.kind === 'lead' ? 'lead:' + body.data.subject.leadId : 'task:' + body.data.subject.taskId)) return c.json({ error: 'subject mismatch' }, 400);
  if (verdict.matchId) {
    const [kind, id] = verdict.matchId.split(':');
    const row = kind === 'offer'
      ? await c.env.DB.prepare('SELECT id FROM offers WHERE id=?').bind(id).first()
      : kind === 'lead' ? await c.env.DB.prepare('SELECT id FROM leads WHERE id=?').bind(Number(id)).first() : null;
    if (!row) return c.json({ error: 'unknown match' }, 400);
  }
  if (verdict.ruleId && !await c.env.DB.prepare(`SELECT id FROM screening_rules WHERE id=? AND status='active'`).bind(verdict.ruleId).first()) return c.json({ error: 'inactive rule' }, 400);
  const mode = screeningMode(c.env);
  const store = new ScreeningStore(c.env.DB);
  const existing = await store.getItem(body.data.itemId);
  const ownerTier = existing?.tierBy === 'owner';
  const tier = ownerTier ? existing!.tier : verdict.urgency.tier;
  const discoveredAt = existing?.discoveredAt ?? body.data.subject.discoveredAt;
  if (!retryOf) await store.upsertItem({
    subjectKind: body.data.subject.kind, subjectId: body.data.subject.kind === 'lead' ? String(body.data.subject.leadId ?? body.data.itemId.slice(5)) : String(body.data.subject.taskId ?? body.data.itemId.slice(5)),
    platformId: body.data.subject.platformId ?? null, origin: body.data.subject.origin ?? null,
    state: existing?.state ?? 'awaiting_screen', tier, deadline: ownerTier ? existing!.deadline : verdict.urgency.deadline,
    signals: verdict.urgency.signals, urgencyQuote: verdict.urgency.quote, tierBy: ownerTier ? 'owner' : 'screener',
    discoveredAt, dueAt: systemDueAt(tier, discoveredAt),
  });
  const decision = await store.recordDecision({
    requestId: retryOf ? 'retry:' + retryOf : body.data.requestId, itemId: body.data.itemId, verdict: verdict.verdict, matchRef: verdict.matchId, ruleId: verdict.ruleId,
    reasonCategory: verdict.reasonCategory, occurrenceCheck: verdict.occurrenceCheck, confidence: verdict.confidence, evidenceQuote: verdict.evidenceQuote,
    explanation: verdict.explanation, urgency: verdict.urgency, model, calibrated: body.data.calibrated, promptVersion: body.data.promptVersion,
    contextHash: body.data.contextHash, downgrade: body.data.downgradeReasons, mode: mode === 'off' ? 'shadow' : mode,
  }, retryOf);
  if (decision.duplicate) return c.json({ decisionId: decision.id, mode, applied: false, duplicate: true });
  const applied = model === 'gate0' && c.env.SCREENING_GATE0_MODE === 'auto' && body.data.subject.kind === 'lead'
    ? await applyGate0(c.env.DB, Number(body.data.subject.leadId ?? body.data.itemId.slice(5)), verdict)
    : body.data.subject.kind === 'task' && isTrustedModel(trustedDuplicateModels(c.env), model)
      ? await applyModelDuplicate(c.env.DB, String(body.data.subject.taskId ?? body.data.itemId.slice(5)), verdict, { decisionId: decision.id, model: body.data.model })
      : body.data.subject.kind === 'lead' && isTrustedModel(trustedLeadModels(c.env), model)
        ? await applyModelLead(c.env.DB, Number(body.data.subject.leadId ?? body.data.itemId.slice(5)), verdict, body.data.model) : null;
  if (applied) await store.markApplied(decision.id, applied);
  return c.json({ decisionId: decision.id, mode, applied: !!applied });
});

/**
 * Stage 2 (2026-10-21): gate0's deterministic verdicts take effect on their own — 142/142 against the owner's final
 * outcomes once self-matches were excluded. A repost of a lead the owner rejected is closed; a lead matching a listed
 * perk is linked. Never for recurring/reset perks (a new reset round looks like the last one) or leads already in review.
 */
/** Amounts both sides state, with none in common: a different perk. */
function anchorsConflict(a: string, b: string): boolean { const x = amounts(a), y = amounts(b); return x.size > 0 && y.size > 0 && ![...x].some(v => y.has(v)); }
const RECURRING = /每月|每日|每周|monthly|daily|weekly|重置|reset/i;
async function applyGate0(db: D1Database, leadId: number, verdict: { verdict: string; matchId: string | null; reasonCategory: string | null; explanation: string }): Promise<'closed' | 'linked' | null> {
  if (!Number.isInteger(leadId) || !verdict.matchId) return null;
  const lead = await db.prepare(`SELECT id, title, resolution FROM leads WHERE id=? AND origin not in ('peer','promo') AND status IN ('new','reviewing')`).bind(leadId).first<{ id: number; title: string | null; resolution: string | null }>();
  if (!lead || (lead.resolution && (JSON.parse(lead.resolution) as { identityTaskIds?: string[] }).identityTaskIds?.length) || RECURRING.test(lead.title ?? '')) return null;
  const now = new Date().toISOString();
  if (verdict.verdict === 'duplicate_rejected' && verdict.matchId.startsWith('lead:')) {
    const resolution = { status: 'closed', jobId: `gate0-${leadId}`, attempts: 0, inconclusive: 0, checkedAt: now, nextAttemptAt: null, reason: `入口查重：与已拒绝的线索 #${verdict.matchId.slice(5)} 是同一帖的转发`, queries: [], candidates: [], gate0: true };
    const r = await db.prepare(`UPDATE leads SET status='rejected', resolution=? WHERE id=? AND status IN ('new','reviewing')`).bind(JSON.stringify(resolution), leadId).run();
    return r.meta.changes ? 'closed' : null;
  }
  if (verdict.verdict === 'duplicate_published' && verdict.matchId.startsWith('offer:')) {
    const offerId = verdict.matchId.slice(6);
    const offer = await db.prepare(`SELECT id, title, value_text, tags FROM offers WHERE id=? AND review_state='approved'`).bind(offerId).first<{ id: string; title: string; value_text: string; tags: string }>();
    if (!offer || JSON.parse(offer.tags || '[]').includes('reset') || RECURRING.test(`${offer.title} ${offer.value_text}`)) return null;
    // A genuine new perk can read like a listed one; conflicting amounts or models mean it is not the same perk.
    if (anchorsConflict(lead.title ?? '', `${offer.title} ${offer.value_text}`)) return null;
    const resolution = { status: 'linked', jobId: `gate0-${leadId}`, attempts: 0, inconclusive: 0, checkedAt: now, nextAttemptAt: null, reason: '入口查重：与已上架活动相同', queries: [], candidates: [], offerIds: [offerId], gate0: true };
    const r = await db.prepare(`UPDATE leads SET status='linked', offer_id=?, resolution=? WHERE id=? AND status IN ('new','reviewing')`).bind(offerId, JSON.stringify(resolution), leadId).run();
    return r.meta.changes ? 'linked' : null;
  }
  return null;
}

/**
 * Shadow phase 2 (admin 2026-10-28): pinned models in SCREENING_LEAD_MODELS act on leads, in two narrow shapes only.
 * Replayed 10-14..10-28 against the owner's outcomes: "not a perk" closes 41/41, "same as a listed perk" links 1/1.
 * Unguarded verdicts were 87.7% and closed four new Codex resets, so everything outside the guards stays shadow.
 * Both land in 「自动关闭抽查」 and can be undone (links carry gate0 so the existing system-link undo applies).
 */
export function trustedLeadModels(env: { SCREENING_LEAD_MODELS?: string }): string[] {
  return trustedModels(env.SCREENING_LEAD_MODELS);
}
const LEAD_PERK_WORDS = /免费|赠送|送|额度|限免|补偿|返还|体验金|代金券|积分|credits?|tokens?|\bfree\b|bonus|giveaway|trial|试用|白嫖|羊毛|\$\d|￥|¥|美元|美刀|刀/i;
/** Launch/news posts often hide a free tier (Flint on OpenRouter, iFlytek X2.6): never closed by a model. */
const LEAD_LAUNCH_WORDS = /发布|上线|推出|开源|登场|登場|launch|release|introduc|unveil|available|now on|攻略|直通/i;
const LEAD_RECURRING = /每月|每日|每周|monthly|daily|weekly|重置|reset|鸡蛋|签到|天天/i;
const AMOUNT = /(\d+(?:\.\d+)?)\s*(亿|万|千|百万|[kmb])?/gi;
const leadAmounts = (text: string) => new Set([...text.matchAll(AMOUNT)].map(m => m[1] + (m[2] ?? '').toLowerCase()));
async function fromOfficialAccount(db: D1Database, url: string): Promise<boolean> {
  let u: URL; try { u = new URL(url); } catch { return true; }
  const host = u.hostname.replace(/^www\./, '');
  const rows = (await db.prepare(`SELECT site, x_handles, staff_handles FROM platforms WHERE status='approved'`).all<{ site: string | null; x_handles: string | null; staff_handles: string | null }>()).results;
  if (host === 'x.com' || host === 'twitter.com') {
    const handle = u.pathname.split('/')[1]?.toLowerCase();
    return rows.some(r => [...JSON.parse(r.x_handles || '[]'), ...JSON.parse(r.staff_handles || '[]')].some((h: string) => h.toLowerCase().replace(/^@/, '') === handle));
  }
  return rows.some(r => { if (!r.site) return false; try { const s = new URL(r.site).hostname.replace(/^www\./, ''); return host === s || host.endsWith('.' + s); } catch { return false; } });
}
export async function applyModelLead(db: D1Database, leadId: number, verdict: { verdict: string; matchId: string | null; confidence: number; explanation: string }, model: string, dryRun = false): Promise<'closed' | 'linked' | null> {
  if (!Number.isInteger(leadId) || verdict.confidence < 0.9) return null;
  const lead = await db.prepare(`SELECT id, title, url, resolution FROM leads WHERE id=? AND origin not in ('peer','promo') AND status IN ('new','reviewing')`).bind(leadId).first<{ id: number; title: string | null; url: string; resolution: string | null }>();
  if (!lead || (lead.resolution && (JSON.parse(lead.resolution) as { identityTaskIds?: string[] }).identityTaskIds?.length)) return null;
  const title = lead.title ?? '';
  if (!title || LEAD_RECURRING.test(title) || LEAD_LAUNCH_WORDS.test(title) || await fromOfficialAccount(db, lead.url)) return null;
  const now = new Date().toISOString(), base = { attempts: 0, inconclusive: 0, checkedAt: now, nextAttemptAt: null, queries: [], candidates: [], screeningModel: model };
  if (verdict.verdict === 'not_a_perk') {
    if (LEAD_PERK_WORDS.test(title)) return null;
    if (dryRun) return 'closed';
    const resolution = { ...base, status: 'closed', jobId: `screen-${leadId}`, reason: `入口筛选：模型判断不是 AI 羊毛（${verdict.explanation.slice(0, 300)}）` };
    const r = await db.prepare(`UPDATE leads SET status='rejected', resolution=? WHERE id=? AND status IN ('new','reviewing')`).bind(JSON.stringify(resolution), leadId).run();
    return r.meta.changes ? 'closed' : null;
  }
  if (verdict.verdict === 'duplicate_published' && verdict.matchId?.startsWith('offer:')) {
    const offerId = verdict.matchId.slice(6);
    const offer = await db.prepare(`SELECT id, title, value_text, tags FROM offers WHERE id=? AND review_state='approved' AND withdrawn_at IS NULL`).bind(offerId).first<{ id: string; title: string; value_text: string; tags: string }>();
    const listed = offer ? `${offer.title} ${offer.value_text}` : '';
    if (!offer || JSON.parse(offer.tags || '[]').includes('reset') || LEAD_RECURRING.test(listed)) return null;
    // Every amount the lead states must already be in the listed perk (iFlytek "送1B" was a new round).
    const listedAmounts = leadAmounts(listed);
    if ([...leadAmounts(title)].some(a => !listedAmounts.has(a))) return null;
    if (dryRun) return 'linked';
    const resolution = { ...base, status: 'linked', jobId: `screen-${leadId}`, reason: '入口筛选：模型判断与已上架活动相同', offerIds: [offerId], gate0: true };
    const r = await db.prepare(`UPDATE leads SET status='linked', offer_id=?, resolution=? WHERE id=? AND status IN ('new','reviewing')`).bind(offerId, JSON.stringify(resolution), leadId).run();
    return r.meta.changes ? 'linked' : null;
  }
  return null;
}

screeningIngestRoutes.get('/queue', async c => {
  const limit = Math.min(50, Math.max(1, Number(c.req.query('limit') ?? 50) || 50));
  const ids = (c.req.query('ids') ?? '').split(',').map(id => id.trim()).filter(Boolean);
  const rows = await c.env.DB.prepare(`SELECT i.id, i.latest_decision_id, i.subject_kind, i.subject_id, i.tier, i.discovered_at, i.deadline, i.origin, i.platform_id,
      l.title AS lead_title, l.url AS lead_url, l.raw AS lead_raw, l.origin AS lead_origin,
      c.id AS candidate_id, c.raw_candidate_json, o.text AS source_text
    FROM screening_items i
    LEFT JOIN leads l ON i.subject_kind='lead' AND l.id=CAST(i.subject_id AS INTEGER)
    LEFT JOIN task_candidates tc ON i.subject_kind='task' AND tc.task_id=i.subject_id
    LEFT JOIN intake_candidates c ON c.id=tc.candidate_id
    LEFT JOIN source_observations o ON o.id=c.observation_id
    WHERE coalesce(l.origin,'') not in ('peer','promo') AND i.state='awaiting_screen' AND (i.latest_decision_id IS NULL OR (${retryableScreening}))`).all<QueueRow>();
  const chosen = new Map<string, QueueRow>();
  for (const row of rows.results) {
    const prev = chosen.get(row.id);
    if (!prev || (row.candidate_id ?? '\uffff') < (prev.candidate_id ?? '\uffff')) chosen.set(row.id, row);
  }
  const platforms = (await c.env.DB.prepare(`SELECT id, name, aliases FROM platforms WHERE status='approved'`).all<{ id: string; name: string; aliases: string }>()).results
    .map(p => ({ id: p.id, name: p.name, aliases: JSON.parse(p.aliases || '[]') as string[] }));
  const items = [...chosen.values()].filter(row => !ids.length || ids.includes(row.id)).map(row => ({
    itemId: row.id, retryOf: row.latest_decision_id ?? undefined, subject: row.subject_kind === 'lead' ? leadSubject(row, platforms) : taskSubject(row), tier: row.tier, discoveredAt: row.discovered_at,
    latestUsefulReviewAt: latestUsefulReviewAt(row.deadline, row.tier),
  })).sort((a, b) => {
    if (a.tier === 'P3' && b.tier === 'P3') {
      const first = a.retryOf && a.latestUsefulReviewAt || '', second = b.retryOf && b.latestUsefulReviewAt || '';
      if (first !== second) return !first ? 1 : !second ? -1 : first.localeCompare(second);
    }
    return compareQueueOrder(a, b);
  }).slice(0, limit).map(({ latestUsefulReviewAt: _review, ...item }) => item);
  return c.json({ items });
});

screeningIngestRoutes.get('/items/:id', async c => {
  const row = await c.env.DB.prepare(`SELECT verdict, urgency_json FROM screening_decisions WHERE item_id=? ORDER BY created_at DESC LIMIT 1`).bind(c.req.param('id')).first<{ verdict: string; urgency_json: string }>();
  return c.json({ decision: row ?? null });
});

screeningIngestRoutes.post('/items/:id/escalate', async c => {
  const body = z.object({ requestId: z.string().min(1), suggestion: z.enum(['screening_unavailable', 'unverified', 'new_platform']), note: z.string().default('') }).safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: 'invalid escalation' }, 400);
  const prior = await c.env.DB.prepare('SELECT id FROM screening_decisions WHERE request_id=?').bind(body.data.requestId).first();
  if (prior) return c.json({ ok: true, duplicate: true });
  const store = new ScreeningStore(c.env.DB);
  const item = await store.getItem(c.req.param('id'));
  if (!item) return c.json({ error: 'missing item' }, 404);
  const moved = await store.setItemState(item.id, item.revision, { state: 'owner', suggestion: body.data.suggestion });
  if (!moved) return c.json({ error: 'stale item' }, 409);
  await store.recordDecision({
    requestId: body.data.requestId, itemId: item.id, verdict: 'unsure', confidence: 0, evidenceQuote: item.urgencyQuote ?? '', explanation: body.data.note || body.data.suggestion,
    urgency: { tier: item.tier, deadline: item.deadline, signals: item.signals, quote: item.urgencyQuote }, model: 'escalate', calibrated: false, promptVersion: SCREENING_PROMPT_VERSION, contextHash: 'escalate', mode: 'shadow',
  });
  return c.json({ ok: true, duplicate: false });
});

const TEXT_LIMIT = 12000;

type QueueRow = {
  latest_decision_id: string | null;
  id: string; subject_kind: 'lead' | 'task'; subject_id: string; tier: 'P0' | 'P1' | 'P2' | 'P3'; discovered_at: string; deadline: string | null;
  origin: string | null; platform_id: string | null; lead_title: string | null; lead_url: string | null; lead_raw: string | null; lead_origin: string | null;
  candidate_id: string | null; raw_candidate_json: string | null; source_text: string | null;
};

function clipText(value: string, stripReview: boolean): { text: string; truncated: boolean } {
  const body = (stripReview ? value.split('[研判]')[0] : value).trim();
  return { text: body.slice(0, TEXT_LIMIT), truncated: body.length > TEXT_LIMIT };
}

function leadSubject(row: QueueRow, platforms: { id: string; name: string; aliases?: string[] }[]) {
  const clipped = clipText(row.lead_raw ?? '', true);
  const title = row.lead_title ?? '';
  const platformIds = platforms.filter(platform => platformMentioned(`${title}\n${clipped.text}`, platform)).map(platform => platform.id);
  return { kind: 'lead' as const, id: row.subject_id, leadId: Number(row.subject_id), title, url: row.lead_url ?? '', origin: row.lead_origin ?? row.origin, platformIds, ...clipped };
}

function taskSubject(row: QueueRow) {
  let title = '', url = '', platformId = row.platform_id;
  try {
    const parsed = JSON.parse(row.raw_candidate_json ?? '{}') as { title?: unknown; platformId?: unknown; evidence?: { url?: unknown } };
    if (typeof parsed.title === 'string') title = parsed.title;
    if (typeof parsed.evidence?.url === 'string') url = parsed.evidence.url;
    if (typeof parsed.platformId === 'string') platformId = parsed.platformId;
  } catch { /* a broken candidate payload still leaves the queue; the screener sees empty fields */ }
  return {
    kind: 'task' as const, id: row.subject_id, taskId: row.subject_id, candidateId: row.candidate_id, title, url, platformId,
    platformIds: platformId ? [platformId] : [], ...clipText(row.source_text ?? '', false),
  };
}

export const screeningAdminRoutes = new Hono<{ Bindings: Env; Variables: { role: 'admin' | 'reviewer'; who: string } }>();

screeningAdminRoutes.get('/urgent', async c => c.json(await urgentReviewQueue(c.env.DB)));
/** Shadow phase 2 backfill (admin 2026-10-29): leads opened before SCREENING_LEAD_MODELS took effect still carry their
 * recorded verdicts. Apply the latest trusted verdict under the same guards; dry run by default, 20 leads per call. */
screeningAdminRoutes.post('/lead-verdicts/apply', async c => {
  if (c.get('role') !== 'admin') return c.json({ error: 'administrator required' }, 403);
  const models = trustedLeadModels(c.env);
  if (!models.length) return c.json({ error: 'SCREENING_LEAD_MODELS 未设置，线索判断仍为影子模式' }, 409);
  const input = z.object({ dryRun: z.boolean().default(true), cursor: z.coerce.number().int().nonnegative().default(0) }).parse(await c.req.json().catch(() => ({})));
  const rows = (await c.env.DB.prepare(`SELECT l.id, d.verdict, d.match_ref, d.confidence, d.explanation, d.model FROM leads l
    JOIN screening_decisions d ON d.id=(SELECT d2.id FROM screening_decisions d2 WHERE d2.item_id='lead:'||l.id AND ${trustedModelSql('d2.model')} ORDER BY d2.created_at DESC LIMIT 1)
    WHERE l.status IN ('new','reviewing') AND l.id>? ORDER BY l.id LIMIT 21`).bind(JSON.stringify(models), input.cursor).all<{ id: number; verdict: string; match_ref: string | null; confidence: number; explanation: string; model: string }>()).results;
  const results = [];
  for (const r of rows.slice(0, 20)) {
    const action = await applyModelLead(c.env.DB, r.id, { verdict: r.verdict, matchId: r.match_ref, confidence: r.confidence, explanation: r.explanation ?? '' }, r.model, input.dryRun);
    results.push({ leadId: r.id, verdict: r.verdict, confidence: r.confidence, action: action ?? 'keep' });
  }
  return c.json({ dryRun: input.dryRun, results, nextCursor: rows.length > 20 ? rows[19].id : null });
});
screeningAdminRoutes.post('/urgency', async c => {
  if (c.get('role') !== 'admin') return c.json({ error: '仅管理员可调整全局排序' }, 403);
  const input = z.object({ key: z.string().max(300).regex(/^(?:(?:offer|task):.+|lead:\d+)$/), expectedVersion: z.string().length(64), suppressed: z.boolean() }).safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: '需要当前卡片版本和排序选择' }, 400);
  const row = await readUrgentReview(c.env.DB, input.data.key);
  if (!row || row.expired || row.version !== input.data.expectedVersion) return c.json({ error: '任务已处理、截止或内容变化，请刷新后重试' }, 409);
  // 偏好绑定此版本；并发产生的新版本不受旧请求影响。
  try {
  // 已结束对象的偏好保留 30 天供追溯，之后在管理员调整排序时顺带清理。
  await c.env.DB.prepare(`DELETE FROM review_urgency_preferences WHERE updated_at<?
    AND NOT EXISTS(SELECT 1 FROM offers WHERE 'offer:'||id=subject_key AND (review_state='pending' OR EXISTS(SELECT 1 FROM offer_proposals WHERE offer_id=offers.id)))
    AND NOT EXISTS(SELECT 1 FROM review_tasks WHERE 'task:'||id=subject_key AND state IN ('open','checking','manual'))
    AND NOT EXISTS(SELECT 1 FROM leads WHERE 'lead:'||id=subject_key AND status IN ('new','reviewing'))`)
    .bind(new Date(Date.now() - 30 * 86400_000).toISOString()).run();
  await c.env.DB.prepare(`INSERT INTO review_urgency_preferences(subject_key,subject_version,suppressed,actor,updated_at)
    VALUES(?,?,?,?,?) ON CONFLICT(subject_key) DO UPDATE SET subject_version=excluded.subject_version,
    suppressed=excluded.suppressed,actor=excluded.actor,updated_at=excluded.updated_at`).bind(row.key, row.version, Number(input.data.suppressed), c.get('who'), new Date().toISOString()).run();
  } catch (error) {
    if (!missingUrgencyPreferences(error)) throw error;
    return c.json({ error: '排序偏好暂不可用，请先应用紧急审核迁移；其他审核操作仍可使用' }, 503);
  }
  return c.json({ ok: true });
});

screeningAdminRoutes.get('/profiles/:platformId', async c => {
  const row = await c.env.DB.prepare('SELECT profile_json FROM platform_profiles WHERE platform_id=?').bind(c.req.param('platformId')).first<{ profile_json: string }>();
  if (!row) return c.json({ error: '没有这个平台画像' }, 404);
  return c.json({ profile: platformProfileSchema.parse(JSON.parse(row.profile_json)) });
});

screeningAdminRoutes.put('/profiles/:platformId', async c => {
  const body = z.object({ profile: platformProfileSchema, expectedRevision: z.number().int().nonnegative() }).safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: '平台画像格式不正确' }, 400);
  const saved = await putProfile(c.env.DB, c.req.param('platformId'), { ...body.data.profile, platformId: c.req.param('platformId') }, body.data.expectedRevision, c.get('who'));
  if (!saved) return c.json({ error: '平台画像已更新，请刷新后再保存' }, 409);
  return c.json({ ok: true, revision: body.data.expectedRevision + 1 });
});

/** Intake filter: owner-approved title rules that close junk leads on arrival (admin only; reviewers are not allow-listed). */
screeningAdminRoutes.get('/rules', async c => c.json({ rules: await listIntakeRules(c.env.DB), suggestions: await suggestIntakeRules(c.env.DB) }));
screeningAdminRoutes.post('/rules', async c => {
  const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
  try {
    const rule = await createIntakeRule(c.env.DB, body, c.get('who'));
    const swept = rule.status === 'active' && body.applyToOpen === true ? await applyRuleToOpenLeads(c.env.DB, rule) : { closed: 0, more: false };
    return c.json({ rule, ...swept });
  } catch (error) {
    if (error instanceof RuleError) return c.json({ error: error.message, conflicts: error.conflicts }, error.status);
    throw error;
  }
});
screeningAdminRoutes.post('/rules/:id/apply', async c => {
  const rule = (await activeTitleRules(c.env.DB)).find(r => r.id === c.req.param('id'));
  if (!rule) return c.json({ error: '没有这条启用中的规则' }, 404);
  return c.json(await applyRuleToOpenLeads(c.env.DB, rule));
});
screeningAdminRoutes.post('/rules/:id/retire', async c => {
  const body = await c.req.json().catch(() => ({})) as { reason?: string };
  try { await retireIntakeRule(c.env.DB, c.req.param('id'), body.reason || '管理员停用', c.get('who')); return c.json({ ok: true }); }
  catch (error) { if (error instanceof RuleError) return c.json({ error: error.message }, error.status); throw error; }
});

/** Dedupe cards the screening model closed as duplicates of a listed perk: confirm, or undo back into the queue (admin only). */
screeningAdminRoutes.get('/spot-check/cards', async c => c.json({ cards: await listModelClosedCards(c.env.DB, Math.min(30, Math.max(1, Number(c.req.query('days') ?? 7) || 7))) }));
screeningAdminRoutes.post('/spot-check/cards/:id/confirm', async c => {
  try { return c.json(await confirmModelClosedCard(c.env.DB, c.req.param('id'), c.get('who'))); }
  catch (error) { if (error instanceof IdentityError) return c.json({ error: error.message }, error.status); throw error; }
});
screeningAdminRoutes.post('/spot-check/cards/:id/undo', async c => {
  try { return c.json(await undoModelClosedCard(c.env.DB, c.req.param('id'), c.get('who'))); }
  catch (error) { if (error instanceof IdentityError) return c.json({ error: error.message }, error.status); throw error; }
});
/** Re-reads closed by the owner's own refusal of the same passage on the same page; undo reopens that refusal (admin only). */
screeningAdminRoutes.get('/spot-check/refusals', async c => c.json({ refusals: await listPageRefusals(c.env.DB, Math.min(30, Math.max(1, Number(c.req.query('days') ?? 7) || 7))) }));
screeningAdminRoutes.post('/spot-check/refusals/:id/undo', async c => {
  try { return c.json(await undoPageRefusal(c.env.DB, c.req.param('id'), c.get('who'))); }
  catch (error) { if (error instanceof IdentityError) return c.json({ error: error.message }, error.status); throw error; }
});
/** Approved perks whose terms the system updated from their own official page (2026-11-24); undo restores the old terms (admin only). */
screeningAdminRoutes.get('/spot-check/updates', async c => c.json({ updates: await listAutoTermUpdates(c.env.DB, Math.min(30, Math.max(1, Number(c.req.query('days') ?? 7) || 7))) }));
screeningAdminRoutes.post('/spot-check/updates/:id/confirm', async c => c.json(await confirmAutoTermUpdate(c.env.DB, c.req.param('id'), c.get('who'))));
screeningAdminRoutes.post('/spot-check/updates/:id/undo', async c => {
  try { return c.json(await undoAutoTermUpdate(c.env.DB, c.req.param('id'), c.get('who'))); }
  catch (error) { if (error instanceof IdentityError) return c.json({ error: error.message }, error.status); throw error; }
});
/** Announcements with no stated time that are still unconfirmed 14 days on: the owner confirms or withdraws them (admin only). */
screeningAdminRoutes.get('/coming-soon-review', async c => {
  const before = new Date(Date.now() - 14 * 86400_000).toISOString();
  const rows = await c.env.DB.prepare(`SELECT id, title, platform_id platformId, json_extract(evidence,'$.upcoming.announcedAt') announcedAt, json_extract(evidence,'$.url') url FROM offers
    WHERE review_state='approved' AND withdrawn_at IS NULL AND json_extract(evidence,'$.upcoming') IS NOT NULL AND json_extract(evidence,'$.upcoming.by') IS NULL
      AND json_extract(evidence,'$.upcoming.announcedAt')<? ORDER BY announcedAt LIMIT 100`).bind(before).all();
  return c.json({ offers: rows.results });
});
/** Sources re-read often without a new perk, for the owner to blacklist (admin only). */
/** 每周准确率（2026-11-23 管理员批准）：自动结案量、被管理员撤销的比例、模型花费与每条上架成本。只读，不发送消息。 */
screeningAdminRoutes.get('/weekly-metrics', async c => {
  const db = c.env.DB, since = new Date(Date.now() - 7 * 86400_000).toISOString();
  const auto = "(actor LIKE 'policy:%' OR actor LIKE 'pipeline%' OR actor LIKE 'system%')";
  const decisions = await db.prepare(`SELECT CASE WHEN ${auto} THEN 'auto' ELSE 'admin' END who, action, count(*) n FROM review_decisions WHERE created_at>=? GROUP BY 1,2`).bind(since).all<{ who: string; action: string; n: number }>();
  const spot = await db.prepare(`SELECT count(*) n FROM leads WHERE json_extract(resolution,'$.spotCheck.verdict')='wrong' AND coalesce(json_extract(resolution,'$.spotCheck.at'),json_extract(resolution,'$.spotCheck.checkedAt'),'')>=?`).bind(since).first<{ n: number }>();
  const cost = await db.prepare(`SELECT coalesce(json_extract(stats,'$.provider'),'?') provider, count(*) calls, round(sum(cost_cny),2) cny FROM runs WHERE kind='model' AND started_at>=? GROUP BY 1`).bind(since).all<{ provider: string; calls: number; cny: number }>();
  const published = await db.prepare(`SELECT count(*) n FROM offers WHERE review_state='approved' AND created_at>=?`).bind(since).first<{ n: number }>();
  const n = (who: string, action: string) => decisions.results.find(r => r.who === who && r.action === action)?.n ?? 0;
  const paid = cost.results.reduce((sum, r) => sum + (r.cny ?? 0), 0);
  return c.json({ since, autoApproved: n('auto', 'approve'), autoRejected: n('auto', 'reject'), adminApproved: n('admin', 'approve'), adminRejected: n('admin', 'reject'), autoCloseReversed: spot?.n ?? 0,
    published: published?.n ?? 0, modelCost: cost.results, costPerPublished: published?.n ? Math.round(paid / published.n * 100) / 100 : null });
});
screeningAdminRoutes.get('/noisy-sources', async c => c.json({ sources: await listNoisySources(c.env.DB, Math.min(90, Math.max(7, Number(c.req.query('days') ?? 30) || 30))) }));
/** One-off: apply recorded trusted verdicts to cards opened before the switch. Dry run unless dryRun=false. */
screeningAdminRoutes.post('/model-duplicates/apply', async c => {
  const body = z.object({ dryRun: z.boolean().default(true), cursor: z.string().max(200).nullish() }).safeParse(await c.req.json().catch(() => ({})));
  if (!body.success) return c.json({ error: '格式不正确' }, 400);
  try { return c.json(await applyRecordedModelDuplicates(c.env.DB, c.env, body.data)); }
  catch (error) { if (error instanceof IdentityError) return c.json({ error: error.message }, error.status); throw error; }
});

/** Spot-check of leads the system closed by itself (admin only). */
screeningAdminRoutes.get('/spot-check', async c => c.json(await listAutoClosed(c.env.DB, Math.min(30, Math.max(1, Number(c.req.query('days') ?? 7) || 7)))));
screeningAdminRoutes.post('/spot-check/confirm', async c => {
  try { return c.json(await confirmAutoClosed(c.env.DB, await c.req.json().catch(() => null), c.get('who'))); }
  catch (error) { if (error instanceof z.ZodError) return c.json({ error: '抽查确认格式不正确（每次最多 15 条）' }, 400); if (error instanceof IdentityError) return c.json({ error: error.message }, error.status); throw error; }
});
screeningAdminRoutes.post('/spot-check/:id/wrong', async c => {
  const id = z.coerce.number().int().positive().safeParse(c.req.param('id'));
  if (!id.success) return c.json({ error: '线索编号不正确' }, 400);
  const input = z.object({ expectedVersion: z.string().min(1).optional() }).safeParse(await c.req.json().catch(() => null));
  if (!input.success) return c.json({ error: '抽查恢复格式不正确' }, 400);
  try {
    const result = await markWronglyClosed(c.env.DB, id.data, c.get('who'), input.data.expectedVersion);
    return result.ok ? c.json(result) : c.json({ error: '没有这条已关闭的线索' }, 404);
  } catch (error) {
    if (error instanceof IdentityError) return c.json({ error: error.message }, error.status);
    throw error;
  }
});

import {listDuty,undoDuty} from '../duty/owner';
screeningAdminRoutes.get('/spot-check/duty',async c=>{
 if(c.get('role')!=='admin')return c.json({error:'仅管理员可抽查'},403);
 return c.json({decisions:await listDuty(c.env.DB,Math.min(30,Math.max(1,Number(c.req.query('days'))||7)))});
});
screeningAdminRoutes.post('/spot-check/duty/:id/undo',async c=>{
 if(c.get('role')!=='admin')return c.json({error:'仅管理员可撤销'},403);
 try{return c.json(await undoDuty(c.env.DB,c.req.param('id'),c.get('who')))}
 catch(e){if(e instanceof IdentityError)return c.json({error:e.message},e.status);throw e}
});
