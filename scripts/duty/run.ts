import { randomUUID } from 'node:crypto';
import {
  checkAnswer,
  leadVendor,
  admissionPage,
  type DutyPlatform,
  dutyOfficialTier,
  type DutyEntry,
  page as pageKey,
  shortlist,
  type DutyStats,
  type DutyItem,
  type DutyAnswer,
} from '../../src/shared/duty';
import { platformMentioned } from '../../src/shared/lead-scope';
import { verifyFetchProvenance } from '../../src/worker/identity/fetch-provenance';
import {
  JudgeBreach,
  JudgeFailed,
  JudgeUnavailable,
  parked,
  type Batch,
  type Candidate,
  type Judge,
  type VendorView,
} from './judge';
import { pageForModel, pageState, type ReadPage } from './pages';
import { pageContains } from '../../src/shared/identity/perk-anchors';
import { DutyHttpError, type dutyApi } from './api';

type Api = ReturnType<typeof dutyApi>;
type Dependencies = {
  api: Api;
  read: (url: string) => Promise<ReadPage>;
  judge: Judge;
  now: () => number;
  log: (line: string) => void;
};
type Options = { maxCalls: number; minutes: number; backfill: number };
type Result = { ok: boolean; stats: DutyStats; note: string | null };
type Decision = {
  state: 'done' | 'waiting' | 'asked' | 'parked' | 'refused' | 'dropped';
  problems: string[];
  more?: boolean;
};
type Work = { item: DutyItem; priority: number; vendorId: string | null; candidates?: Candidate[] };
type Source = Extract<ReadPage, { sourceText: string }>;

const problemNames: Record<string, string> = {
  entry_unknown: '目标条目不存在或状态不符',
  new_facts: '原条目未包含的事实',
  aspect_changed: '条款有变化，不能按重复关闭',
  quote_missing: '缺少变更内容或引文',
  quote_not_on_page: '官网找不到变更引文',
  nothing_changed: '没有可保存的变更',
  value_not_quoted: '原文未证明该数值或模型',
  date_not_quoted: '原文未证明该日期',
  ended_without_proof: '缺少结束依据',
  incomplete: '缺少必填字段',
  similar_unexplained: '未说明与相似条目的区别',
  official_page_missing: '未找到官方页面',
  official_page_unreadable: '已登记的官方页面读不到',
  page_added: '已补读官方页面',
  vendor_guess_wrong: '按标题推测的厂商有误',
  vendor_is: '官方页面指向其他厂商',
  snippets_missing: '缺少可核实的原文',
  category_missing: '缺少有效的拒绝类别',
  public_text: '公开文案含不允许的链接或联系方式',
  membership: '会员资格不符合当前目录',
  invalid_fields: '字段格式不符合要求',
  identity_guard: '身份审核未通过',
  invalid_hash: '页面内容与摘要不符',
  block: '上架检查未通过',
  reset: '重置由云端处理',
  invalid_answer: '判断格式不符合要求',
};
const fieldNames: Record<string, string> = {
  amount: '额度',
  models: '模型',
  audience: '对象',
  claim: '领取',
  deadline: '截止',
  available: '状态',
  title: '标题',
  type: '类型',
  modalities: '模态',
  valueText: '权益描述',
  claimMethod: '领取方式',
  requirements: '门槛',
  steps: '步骤',
  claimEnd: '截止日期',
  claimStart: '开始日期',
  endKind: '截止类型',
  tags: '标签',
};
function problemText(code: string) {
  const [key, ...rest] = code.split(':'),
    detail = rest.join(':');
  if (!Object.hasOwn(problemNames, key)) return code;
  return (
    problemNames[key] +
    (detail ? '（' + (Object.hasOwn(fieldNames, detail) ? fieldNames[detail] : detail) + '）' : '')
  );
}
class IncompleteDecision extends Error {}
function failure(error: unknown) {
  if (error instanceof JudgeUnavailable)
    return {
      code: 'JudgeUnavailable',
      note: { quota: '额度用完', login: '没有登录', version: '命令行版本不支持' }[error.reason],
    };
  if (error instanceof JudgeBreach) return { code: 'JudgeBreach', note: '模型调用了未授权工具' };
  if (error instanceof JudgeFailed) return { code: 'JudgeFailed', note: '模型回答失败或超时' };
  if (error instanceof DutyHttpError)
    return { code: 'DutyHttpError_' + error.status, note: '接口返回 ' + error.status };
  if (error instanceof IncompleteDecision) return { code: 'IncompleteDecision', note: '提交三次仍未完成' };
  if (error instanceof TypeError) return { code: 'TypeError', note: '连接或数据处理失败' };
  if (error instanceof Error && error.name === 'TimeoutError')
    return { code: 'TimeoutError', note: '请求超时' };
  return { code: 'Error', note: '请求或数据处理失败' };
}
export async function workQueue(api: Api, kind: DutyItem['kind']) {
  const items: DutyItem[] = [];
  let cursor: string | null = '';
  do {
    const page: { items: DutyItem[]; nextCursor: string | null } = await api(
      '/work?kind=' + kind + '&cursor=' + encodeURIComponent(cursor),
    );
    items.push(...page.items.filter((i) => !i.terms?.tags.includes('reset')));
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

function batches(work: Work[]) {
  const groups = new Map<string, Work[]>();
  for (const row of work.sort((a, b) => a.priority - b.priority)) {
    const key = JSON.stringify([row.priority, row.vendorId ?? row.item.ref, row.item.ownDraftId]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(row);
  }
  const result: Work[][] = [];
  for (const group of groups.values()) {
    while (group.length) {
      const batch: Work[] = [];
      while (batch.length < 3 && group.length) {
        const url = group[0].item.sourceUrl;
        const matching = url ? group.filter((w) => w.item.sourceUrl === url) : [group[0]];
        if (batch.length + matching.length > 3 && batch.length) break;
        for (const row of matching.slice(0, 3)) {
          batch.push(row);
          group.splice(group.indexOf(row), 1);
        }
      }
      result.push(batch);
    }
  }
  return result;
}
async function evidence(source: Source, vendor: VendorView | null, approved?: DutyEntry) {
  const { sourceFetch: proof, sourceText: text, url } = source;
  const official =
    !!vendor &&
    !!dutyOfficialTier(url, vendor, approved) &&
    !!dutyOfficialTier(proof.finalUrl, vendor, approved) &&
    (await verifyFetchProvenance(proof, url, proof.finalUrl, text)).direct;
  return { url, text, official };
}
export async function runDuty({ api, read, judge, now, log }: Dependencies, opts: Options): Promise<Result> {
  const stats: DutyStats = {
    seen: 0,
    checked: 0,
    changed: 0,
    unreadable: 0,
    calls: 0,
    done: 0,
    waiting: 0,
    asked: 0,
    parked: 0,
    refused: 0,
    dropped: 0,
    left: 0,
  };
  const result: Result = { ok: true, stats, note: null };
  const runId = randomUUID(),
    start = now(),
    end = start + opts.minutes * 60000;
  const today = new Date(start).toLocaleDateString('sv-SE', { timeZone: 'America/New_York' });
  const work: Work[] = [];
  let stopped = false;
  const vendors = new Map<string, Promise<VendorView>>();
  const remainingMs = () => end - now();
  const expired = () => stopped || remainingMs() <= 0;
  const reserve = () => {
    if (expired() || stats.calls >= opts.maxCalls) return false;
    stats.calls++;
    return true;
  };
  function enqueue(item: DutyItem, priority: number, candidates?: Candidate[]) {
    const due = Date.parse(item.deadline ?? '');
    const urgent = !!item.deadline && item.deadline.slice(0, 10) >= today && due <= start + 72 * 3600000;
    work.push({
      item,
      priority: urgent ? 0 : priority,
      vendorId: item.platformId ?? (candidates?.length === 1 ? candidates[0].id : null),
      candidates: candidates && candidates.length > 1 ? candidates : undefined,
    });
  }
  async function watch() {
    const offers = await workQueue(api, 'offer');
    let backfilled = 0;
    for (let offset = 0; offset < offers.length; offset += 50) {
      if (expired()) {
        stats.left += offers.length - offset;
        break;
      }
      const rows = await Promise.all(
        offers.slice(offset, offset + 50).map(async (item) => {
          const page = item.sourceUrl ? await read(item.sourceUrl) : { url: '', error: 'missing' };
          if (expired()) return { item, state: 'deferred' as const };
          return { item, state: pageState(page, item.snippets, item.quotes) };
        }),
      );
      const checks = [];
      for (const { item, state } of rows) {
        if (state === 'deferred') {
          stats.left++;
          continue;
        }
        stats.checked++;
        if (state === 'changed') {
          stats.changed++;
          enqueue(item, 2);
        } else if (state === 'no_baseline') {
          if (backfilled++ < opts.backfill) enqueue(item, 4);
          else stats.left++;
        } else {
          if (state === 'unreadable') {
            stats.unreadable++;
            if (item.previouslyUnreadable) {
              if (backfilled++ < opts.backfill) enqueue(item, 4);
              else stats.left++;
            }
          }
          checks.push({ offerId: item.ref.slice(6), url: item.sourceUrl, state });
        }
      }
      if (checks.length) await api('/pages', { checks });
    }
  }
  let platforms: DutyPlatform[] = [];
  const added = new Set<string>(),
    cleared = new Set<string>(),
    switched = new Set<string>();
  async function review(
    group: Work[],
    attempt = 0,
    issues?: Record<string, string[]>,
    sources = new Map<string, Source[]>(),
  ): Promise<void> {
    if (expired() || stats.calls >= opts.maxCalls) return;
    const id = group[0].vendorId;
    if (id && !vendors.has(id))
      vendors.set(
        id,
        api<VendorView>('/vendors/' + encodeURIComponent(id)).catch((error) => {
          vendors.delete(id);
          throw error;
        }),
      );
    const vendor = id ? await vendors.get(id)! : null;
    const ownDrafts = new Set(group.map((w) => w.item.ownDraftId));
    const entries = (vendor?.entries ?? []).filter((e) => !ownDrafts.has(e.id));

    const approved = (item: DutyItem, answer?: DutyAnswer) =>
      item.kind === 'offer'
        ? entries.find((e) => 'offer:' + e.id === item.ref)
        : answer && ['same', 'update', 'ended'].includes(answer.verdict)
          ? entries.find((e) => e.id === answer.entryId)
          : undefined;
    async function add(item: DutyItem, url: string | null) {
      const pages = sources.get(item.ref)!;
      if (!url || pages.some((p) => p.url === url)) return;
      const page = await read(url);
      if ('text' in page && pageState(page, null, []) !== 'unreadable') pages.push(page);
    }
    if (expired()) return;
    const items = await Promise.all(
      group.map(async ({ item, candidates }) => {
        if (!sources.has(item.ref)) sources.set(item.ref, []);
        await add(item, item.sourceUrl);
        const pages = await Promise.all(
          sources.get(item.ref)!.map((p) => evidence(p, vendor, approved(item))),
        );
        return {
          item,
          candidates,
          pages: pages.map((p) => ({
            ...p,
            text: pageForModel(p.text, [...(item.snippets ?? []), ...item.quotes]),
          })),
          entries: shortlist(item, entries),
        };
      }),
    );
    function needsSearch({ item, pages }: Batch['items'][number]) {
      const official = pages.filter((p) => p.official);
      if (!official.length) return true;
      const anchors = [...(item.snippets ?? []), ...item.quotes];
      return item.kind === 'offer' && !anchors.some((q) => official.some((p) => pageContains(p.text, q)));
    }
    const batch: Batch = {
      problems: issues,
      items,
      vendor,
      today,
      search: items.some(needsSearch),
      remainingMs,
    };
    batch.reserveRetry = reserve;
    async function submit(item: DutyItem, answer: DutyAnswer, canRetry = false): Promise<string[]> {
      const pages = sources.get(item.ref)!;
      if (item.kind === 'lead' && answer.verdict === 'reject' && answer.rejectCategory === 'wrong_platform')
        return ['vendor_guess_wrong'];
      if (answer.verdict === 'park' && item.kind === 'offer' && !answer.officialUrl)
        answer = { ...answer, officialUrl: item.sourceUrl };
      const notShown = !pages.some((p) => pageKey(p.url) === pageKey(answer.officialUrl));
      await add(item, answer.officialUrl);
      if (expired()) return [];
      let admission = false;
      if (item.kind === 'lead' && answer.officialUrl) {
        const selected =
          leadVendor(item, answer.officialUrl, id, platforms) ??
          (vendor && dutyOfficialTier(answer.officialUrl, vendor) ? id : null);
        if (selected && selected !== id) return ['vendor_is:' + selected];
        admission = !selected && answer.verdict === 'new';
      }
      const views = await Promise.all(
        pages.map(async (p) => {
          if (admission && pageKey(p.url) === pageKey(answer.officialUrl)) {
            const proof = await verifyFetchProvenance(
              p.sourceFetch,
              p.url,
              p.sourceFetch.finalUrl,
              p.sourceText,
            );
            return {
              url: p.url,
              text: p.sourceText,
              official: proof.direct && admissionPage(p.url, p.sourceFetch.finalUrl),
            };
          }
          return evidence(p, vendor, approved(item, answer));
        }),
      );
      const official = views.find((p) => p.official && pageKey(p.url) === pageKey(answer.officialUrl));
      if (
        canRetry &&
        item.kind !== 'offer' &&
        answer.verdict === 'park' &&
        official &&
        notShown &&
        !added.has(item.ref)
      ) {
        added.add(item.ref);
        return ['page_added:' + official.url];
      }
      answer = {
        ...answer,
        snippets: answer.snippets.filter((s) => official && pageContains(official.text, s)),
      };
      const problems = checkAnswer({
        item,
        answer,
        entries: admission ? [] : entries,
        pages: views,
        today:
          answer.verdict === 'ended'
            ? new Date(now()).toLocaleDateString('sv-SE', {
                timeZone: entries.find((e) => e.id === answer.entryId)?.terms.sourceTz || 'UTC',
              })
            : today,
        site: admission ? answer.officialUrl : vendor?.platform.site,
        vendor: admission ? null : vendor,
      });
      if (problems.length) {
        stats.refused++;
        return problems;
      }
      const { ref, revision } = item;
      const body = {
        runId,
        item: { ref, revision },
        ...(item.kind === 'lead' ? { vendorId: id } : {}),
        answer,
        pages: pages.map(({ sourceText, sourceFetch }) => ({ sourceText, sourceFetch })),
      };
      let response: Decision;
      for (let round = 1; ; round++) {
        response = await api<Decision>('/decisions', body);
        if (!response.more) break;
        if (round === 3) throw new IncompleteDecision();
        if (expired()) return [];
      }
      stats[response.state]++;
      if (response.state !== 'refused') {
        stats.left--;
        return [];
      }
      return response.problems.some((p) => p.startsWith('cap:')) ? [] : response.problems;
    }
    if (!reserve()) return;
    const answers = await judge(batch);
    // Corrections can split a mixed batch. Carry the fetched pages forward but rebuild each vendor's shortlist.
    const retries = new Map<string | null, { rows: Work[]; problems: Record<string, string[]> }>();
    for (const row of group) {
      if (expired()) return;
      const { item } = row,
        ref = item.ref;
      const answer = answers.find((a) => a.ref === ref) ?? parked(ref);
      const errors = await submit(item, answer, attempt < 2);
      if (!errors.length) continue;
      const wrong = errors[0] === 'vendor_guess_wrong',
        switchTo = errors[0].startsWith('vendor_is:') ? errors[0].slice(10) : null;
      if (attempt === 2 || (wrong && cleared.has(ref)) || (switchTo && switched.has(ref))) {
        log(JSON.stringify({ ref, refused: errors }));
        await submit(item, { ...parked(ref), reason: '核对未通过：' + errors.map(problemText).join('；') });
        continue;
      }
      if (wrong) cleared.add(ref);
      if (switchTo) switched.add(ref);
      const next = wrong ? null : (switchTo ?? id);
      if (!retries.has(next)) retries.set(next, { rows: [], problems: {} });
      const retry = retries.get(next)!;
      retry.rows.push(
        wrong || switchTo
          ? { ...row, item: { ...item, platformId: next }, vendorId: next, candidates: undefined }
          : row,
      );
      retry.problems[ref] = errors;
    }
    for (const retry of retries.values()) await review(retry.rows, attempt + 1, retry.problems, sources);
  }
  await api('/runs', { runId });
  try {
    while (!expired() && (await api<{ more: boolean }>('/settle', { runId })).more) {
      /* settle two at a time */
    }
    await watch();
    const cards = await workQueue(api, 'card'),
      leads = await workQueue(api, 'lead');
    platforms = leads.length ? (await api<{ platforms: DutyPlatform[] }>('/vendors')).platforms : [];
    stats.seen = cards.length + leads.length;
    for (const item of cards) enqueue(item, 1);
    for (const item of leads)
      enqueue(
        item,
        3,
        item.platformId
          ? undefined
          : platforms
              .filter((p) => platformMentioned(item.title + ' ' + item.text, p))
              .map(({ id, name, aliases }) => ({ id, name, aliases })),
      );
    stats.left += work.length;
    const queue = batches(work);
    let consecutive = 0;
    while (queue.length && !expired() && stats.calls < opts.maxCalls) {
      const wave: Work[][] = [];
      const priority = queue[0][0].priority;
      while (queue[0]?.[0].priority === priority && wave.length < Math.min(4, opts.maxCalls - stats.calls))
        wave.push(queue.shift()!);
      const results = await Promise.allSettled(
        wave.map((group) =>
          review(group).catch((error) => {
            if (error instanceof JudgeBreach || error instanceof JudgeUnavailable) stopped = true;
            const { code } = failure(error);
            const refs = group.map(({ item }) =>
              /^(?:card|lead|offer):[a-z0-9_.:-]{1,100}$/i.test(item.ref) ? item.ref : item.kind,
            );
            log(JSON.stringify({ refs, error: code }));
            throw error;
          }),
        ),
      );
      // Count in dispatch order, independent of network completion order.
      for (const r of results) {
        if (r.status === 'fulfilled') {
          consecutive = 0;
          continue;
        }
        if (r.reason instanceof JudgeBreach || r.reason instanceof JudgeUnavailable) throw r.reason;
        if (!stopped) {
          result.note = failure(r.reason).note;
          if (++consecutive === 3) {
            result.ok = false;
            result.note = '连续三组失败，' + result.note;
            stopped = true;
          }
        }
      }
    }
  } catch (error) {
    result.ok = false;
    const { code, note } = failure(error);
    result.note = note;
    log(JSON.stringify({ phase: 'run', error: code }));
  } finally {
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await api('/runs/' + runId + '/finish', result);
        break;
      } catch (error) {
        const { code, note } = failure(error);
        log(JSON.stringify({ phase: 'finish', attempt, error: code }));
        if (attempt === 2 && result.ok) {
          result.ok = false;
          result.note ??= '收尾失败，' + note;
        }
      }
    }
  }
  log(JSON.stringify({ ok: result.ok, ...stats }));
  return result;
}
