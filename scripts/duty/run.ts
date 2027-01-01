import { localDiagnostic } from './diagnostics';
import { dateShifts, reading, type Reading } from '../../src/shared/duty-dates';
import { CLOUD_RESET_REASON, isCloudReset } from '../../src/shared/aihot-reset';
import { randomUUID } from 'node:crypto';
import {
  benefitFacts,
  admissionPage,
  appendedRestriction,
  checkAnswer,
  leadVendor,
  mentionedVendors,
  type OtherVendorMatch,
  type DutyPlatform,
  dutyOfficialTier,
  type DutyEntry,
  page as pageKey,
  shortlist,
  type DutyStats,
  type DutyItem,
  type DutyAnswer,
} from '../../src/shared/duty';
import { verifyDutyPage } from '../../src/worker/duty/provenance';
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
  scout?: () => Promise<void>;
  read: (url: string, reading?: Reading) => Promise<ReadPage>;
  judge: Judge;
  now: () => number;
  log: (line: string) => void;
};
type Options = { ifMissed?: boolean; maxCalls: number; minutes: number; backfill: number };
type Result = { ok: boolean; stats: DutyStats; note: string | null };
type Decision = {
  state: 'done' | 'waiting' | 'asked' | 'parked' | 'refused' | 'dropped';
  problems: string[];
  more?: boolean;
  otherVendors?: OtherVendorMatch[];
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
  entry_details: '请先核对完整条款',
  similar_unexplained: '未说明与相似条目的区别',
  official_page_missing: '未找到官方页面',
  official_page_unreadable: '已登记的官方页面读不到',
  page_added: '已补读官方页面',
  vendor_guess_wrong: '厂商归属有误',
  search_enabled: '已开启搜索',
  ended_already: '领取或使用期限已过',
  vendor_is: '官方页面指向其他厂商',
  snippets_missing: '缺少可核实的原文',
  category_missing: '缺少有效的拒绝类别',
  public_text: '公开文案含不允许的链接或联系方式',
  membership: '会员资格不符合当前目录',
  invalid_fields: '字段格式不符合要求',
  identity_guard: '身份审核未通过',
  invalid_hash: '页面内容与摘要不符',
  block: '上架检查未通过',
  reset: CLOUD_RESET_REASON,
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
const safeRef = (item: DutyItem) =>
  /^(?:card|lead|offer):[a-z0-9_.:-]{1,100}$/i.test(item.ref) ? item.ref : item.kind;
class IncompleteDecision extends Error {
  constructor(readonly rounds: number) { super(); }
}
function failure(error: unknown) {
  if (error instanceof JudgeUnavailable)
    return {
      code: 'JudgeUnavailable',
      note: { quota: '额度用完', login: '没有登录', version: '命令行版本不支持' }[error.reason],
    };
  if (error instanceof JudgeBreach)
    return { code: 'JudgeBreach:' + error.tool, note: '模型调用了未授权工具 ' + error.tool };
  if (error instanceof JudgeFailed) return { code: 'JudgeFailed', note: '模型回答失败或超时' };
  if (error instanceof DutyHttpError)
    return { code: 'DutyHttpError_' + error.status, note: '接口返回 ' + error.status };
  if (error instanceof IncompleteDecision) return { code: 'IncompleteDecision', note: `提交 ${error.rounds} 次仍未完成` };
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
    items.push(...page.items.filter((i) => !isCloudReset(i.platformId, i.terms?.tags)));
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

function auditAnswer(answer: DutyAnswer) {
  return {
    verdict: answer.verdict, reason: answer.reason, deadline: answer.fields?.claimEnd ?? null,
    quotes: [...new Set([...answer.snippets,...Object.values(answer.aspects).flatMap(a => a.quote ? [a.quote] : [])])],
  };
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
// Only for suggested, unregistered addresses. The ordinary registered-source and
// publication checks remain independent of this reader-side filter.
const thirdPartyHosts = [
  'linux.do',
  'v2ex.com',
  'reddit.com',
  'zhihu.com',
  'juejin.cn',
  'csdn.net',
  'medium.com',
  'news.ycombinator.com',
  'baijiahao.baidu.com',
  'news.qq.com',
  'cnblogs.com',
  'segmentfault.com',
  'ithome.com',
  '36kr.com',
  'techcrunch.com',
  'theverge.com',
  'thepaper.cn',
  'sohu.com',
  'toutiao.com',
  'weibo.com',
  'bilibili.com',
  'xiaohongshu.com',
  'jiqizhixin.com',
  'qbitai.com',
  'sspai.com',
  'huxiu.com',
  'dropbox.com',
  'drive.google.com',
  'docs.google.com',
  'onedrive.live.com',
  '1drv.ms',
  'aliyundrive.com',
  'alipan.com',
  '123pan.com',
  '115.com',
  'weiyun.com',
  'mega.nz',
  'lanzou.com',
  'wetransfer.com',
  'yun.189.cn',
  'pan.quark.cn',
  'pan.baidu.com',
  'pan.xunlei.com',
];
function admissionReaderUrl(value: string) {
  if (!admissionPage(value, value)) return false;
  const url = new URL(value),
    host = url.hostname.toLowerCase().replace(/\.$/, '');
  return (
    !url.username &&
    !url.password &&
    !/^(?:news|media|pan|drive|disk|yunpan|cloudstorage|bbs|forum|community)\./.test(host) &&
    !thirdPartyHosts.some((domain) => host === domain || host.endsWith('.' + domain))
  );
}
async function evidence(source: Source, vendor: VendorView | null, approved?: DutyEntry, admission = false) {
  const { url, sourceText: text, sourceFetch } = source;
  const { official } = await verifyDutyPage(sourceFetch, url, text, vendor, approved, admission);
  return { url, text, official, truncated: sourceFetch.truncated };
}
const genericWords = new Set(
  'api ai faq url token credit http https www the and for from with of to or in on an is are'.split(' '),
);
function termWords(text: string) {
  const result = new Map<string, string>();
  for (const [word] of text.normalize('NFKC').matchAll(/[a-z]{2,}/gi)) {
    const lower = word.toLowerCase();
    if (genericWords.has(lower)) continue;
    const key = lower.endsWith('ies')
      ? lower.slice(0, -3) + 'y'
      : /(ches|shes|xes|zes|sses)$/.test(lower)
        ? lower.slice(0, -2)
        : lower.replace(/(?<!s)s$/, '');
    if (!genericWords.has(key) && !result.has(key)) result.set(key, word);
  }
  return result;
}
// An omission is a request to reconsider the copy, never a Worker validation failure.
function missingFacts(old: DutyEntry['terms'], fields: DutyAnswer['fields'], page: string) {
  if (
    !fields ||
    ((fields.valueText ?? old.valueText) === old.valueText &&
      (fields.creditValidity ?? old.creditValidity) === old.creditValidity)
  )
    return [];
  const before = [old.valueText, old.creditValidity].join('\n');
  const after = [
    fields.title ?? old.title,
    fields.valueText ?? old.valueText,
    fields.creditValidity ?? old.creditValidity,
    ...(fields.steps ?? old.steps),
  ].join('\n');
  const present = termWords(after),
    official = termWords(page);
  const missing = [...termWords(before)]
    .filter(([key]) => !present.has(key) && official.has(key))
    .map(([, word]) => word);
  const models = [...old.models, ...(fields.models ?? [])];
  const original = benefitFacts(before, models),
    merged = benefitFacts(after, models),
    proof = benefitFacts(page, models);
  for (const n of original.numbers) if (!merged.numbers.has(n) && proof.numbers.has(n)) missing.push(n);
  for (const date of original.dates) {
    const matches = (other: typeof date) =>
      date.md === other.md && (!date.year || !other.year || date.year === other.year);
    if (!merged.dates.some(matches) && proof.dates.some(matches)) missing.push(date.key);
  }
  return [...new Set(missing)];
}
export async function runDuty({ api, scout, read, judge, now, log }: Dependencies, opts: Options): Promise<Result> {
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
  let closeFull = false;
  const vendors = new Map<string, Promise<VendorView>>();
  function loadVendor(id: string) {
    const cached = vendors.get(id);
    if (cached) return cached;
    const history = isCloudReset(id, ['reset']) ? '?history=all' : '';
    const request = api<VendorView>('/vendors/' + encodeURIComponent(id) + history).catch((error) => {
      if (vendors.get(id) === request) vendors.delete(id);
      throw error;
    });
    vendors.set(id, request);
    return request;
  }
  // Keep model calls parallel, but finish all identity rounds before another card can create a draft.
  const writes = new Map<string, Promise<void>>();
  async function serialize(id: string | null, write: () => Promise<string[]>) {
    if (!id) return write();
    const action = (writes.get(id) ?? Promise.resolve()).then(write);
    const tail = action.then(
      () => {},
      () => {},
    );
    writes.set(id, tail);
    try {
      return await action;
    } finally {
      if (writes.get(id) === tail) writes.delete(id);
    }
  }
  const remainingMs = () => end - now();
  const expired = () => stopped || remainingMs() <= 0;
  const reserve = () => {
    if (expired() || stats.calls >= opts.maxCalls) return false;
    stats.calls++;
    return true;
  };
  function enqueue(item: DutyItem, priority: number, candidates?: Candidate[], vendorId = item.platformId) {
    const due = Date.parse(item.deadline ?? '');
    const urgent = !!item.deadline && item.deadline.slice(0, 10) >= today && due <= start + 72 * 3600000;
    work.push({
      item,
      priority: urgent ? 0 : priority,
      vendorId,
      candidates: candidates?.length ? candidates : undefined,
    });
  }
  function firstSocial(item: DutyItem) {
    return item.kind === 'offer' && !item.snippets?.length && !!item.sourceUrl && URL.canParse(item.sourceUrl) &&
      /(^|\.)(x\.com|twitter\.com|weixin\.qq\.com|wechat\.com)$/i.test(new URL(item.sourceUrl).hostname);
  }
  async function watch() {
    const offers = await workQueue(api, 'offer');
    const first = (i: DutyItem) => !i.snippets?.length && i.backfillAt ? Date.parse(i.backfillAt) : Infinity;
    const queued = (i: DutyItem) => i.voteReviewAt ? Date.parse(i.voteReviewAt) : Infinity;
    offers.sort((a,b) => queued(a) - queued(b) || first(a) - first(b));
    const periodic: DutyItem[] = [];
    let backfilled = 0;
    for (let offset = 0; offset < offers.length; offset += 50) {
      if (expired()) {
        stats.left += offers.length - offset;
        break;
      }
      const rows = await Promise.all(
        offers.slice(offset, offset + 50).map(async (item) => {
          if (item.modelReview || firstSocial(item)) return { item, state: 'no_baseline' as const };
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
        if (item.modelReview) enqueue(item, 2);
        else if (state === 'changed') {
          stats.changed++;
          enqueue(item, 2);
        } else if (state === 'no_baseline') {
          if (backfilled++ < opts.backfill) enqueue(item, 4);
          else stats.left++;
        } else {
          if (state === 'unreadable') {
            stats.unreadable++;
            if (item.previouslyUnreadable && !item.recheck) {
              if (backfilled++ < opts.backfill) enqueue(item, 4);
              else stats.left++;
            }
          }
          if (item.recheck && item.snippets?.length) periodic.push(item);
          checks.push({ offerId: item.ref.slice(6), url: item.sourceUrl, state });
        }
      }
      if (checks.length) await api('/pages', { checks });
    }
    for (const item of periodic) {
      if (backfilled++ < opts.backfill) enqueue(item, 5);
      else stats.left++;
    }
  }
  let directory: Promise<DutyPlatform[]> | undefined;
  const loadDirectory = () =>
    (directory ??= api<{ platforms: DutyPlatform[] }>('/vendors')
      .then((r) => r.platforms)
      .catch((error) => {
        directory = undefined;
        throw error;
      }));
  const otherVendors = new Map<string, OtherVendorMatch[]>();
  const expanded = new Map<string, Set<string>>();
  const originalCards = new Map<string, string | null>();
  const breaches: string[] = [];
  const reminded = new Set<string>();
  const searched = new Set<string>();
  const added = new Set<string>(),
    cleared = new Set<string>(),
    switched = new Set<string>();
  async function review(
    group: Work[],
    attempt = 0,
    issues?: Record<string, string[]>,
    sources = new Map<string, Source[]>(),
  ): Promise<'breach' | void> {
    if (expired() || stats.calls >= opts.maxCalls) return;
    if (closeFull) group = group.filter(({item}) => item.kind === 'offer');
    if (!group.length) return;
    const id = group[0].vendorId;
    function named(ref: string) {
      const keys = expanded.get(ref) ?? new Set<string>();
      for (const code of issues?.[ref] ?? []) {
        const match = /^(?:similar_unexplained|entry_details):(.+)$/.exec(code);
        if (match && !otherVendors.get(ref)?.some(e => e.id === match[1])) keys.add(match[1]);
      }
      expanded.set(ref, keys);
      return [...keys];
    }
    let vendor = id ? await loadVendor(id) : null;
    if (
      id &&
      vendor &&
      group.some(({ item }) => named(item.ref).some((key) => !vendor?.entries.some((e) => e.id === key)))
    ) {
      vendors.delete(id);
      vendor = await loadVendor(id);
    }
    const ownDrafts = new Set(group.map((w) => w.item.ownDraftId));
    const entries = (vendor?.entries ?? []).filter((e) => !ownDrafts.has(e.id));

    const approved = (item: DutyItem, answer?: DutyAnswer) =>
      item.kind === 'offer' && (!answer || answer.verdict === 'same' || answer.verdict === 'park' || answer.verdict === 'reject')
        ? entries.find((e) => 'offer:' + e.id === item.ref)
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
        const shown = shortlist(item, entries);
        for (const key of named(item.ref)) {
          const match = entries.find((e) => e.id === key);
          if (match && !shown.includes(match)) shown.push(match);
        }
        return {
          item,
          candidates,
          pages: pages.map((p) => ({
            ...p,
            text: pageForModel(p.text, [...(item.snippets ?? []), ...item.quotes]),
          })),
          entries: shown,
          otherVendors: otherVendors.get(item.ref),
        };
      }),
    );
    function needsSearch({ item, pages }: Batch['items'][number]) {
      if (firstSocial(item) || item.recheck) return true;
      if (issues?.[item.ref]?.some((code) => code === 'search_enabled' || code.startsWith('page_added:')))
        return true;
      if (issues?.[item.ref]?.some((code) => /^official_page_(missing|unreadable)(:|$)/.test(code)))
        return true;
      const official = pages.filter((p) => p.official);
      if (!official.length) return true;
      const anchors = [...(item.snippets ?? []), ...item.quotes];
      return item.kind === 'offer' && !anchors.some((q) => official.some((p) => pageContains(p.text, q)));
    }
    const batch: Batch = {
      problems: issues,
      now: new Date(now()).toISOString().slice(0, 16) + 'Z',
      items,
      vendor,
      today,
      search: items.some(needsSearch),
      remainingMs,
    };
    batch.reserveRetry = reserve;
    async function ask(input: Batch) {
      try {
        const visible = new Set(input.items.flatMap((i) => i.entries.map((e) => e.id)));
        const replies = await judge(input);
        return replies.map((a) => ({
          ...a,
          differs: a.differs.filter((d) => visible.has(d.entryId) ||
            input.items.find(i => i.item.ref === a.ref)?.otherVendors?.some(e => e.id === d.entryId)),
        }));
      } catch (error) {
        if (!(error instanceof JudgeBreach)) throw error;
        const refs = input.items.map(({ item }) => safeRef(item));
        log(JSON.stringify({ refs, error: 'JudgeBreach', tool: error.tool }));
        breaches.push(error.tool);
        if (breaches.length >= 3) {
          stopped = true;
          result.ok = false;
        }
        return undefined;
      }
    }
    async function submit(item: DutyItem, answer: DutyAnswer, canRetry = false, original?: ReturnType<typeof auditAnswer>): Promise<string[]> {
      // A directory row is only a pointer. Re-ask with the full record before acting on the selection.
      if (answer.entryId && answer.verdict !== 'park' &&
          entries.some(e => e.id === answer.entryId) && !items.some(i => i.entries.some(e => e.id === answer.entryId))) {
        return ['entry_details:' + answer.entryId];
      }
      const pages = sources.get(item.ref)!;
      const reassigned = item.kind === 'card' && (cleared.has(item.ref) || switched.has(item.ref));
      if (
        item.kind !== 'offer' &&
        answer.verdict === 'reject' &&
        answer.rejectCategory === 'wrong_platform'
      ) {
        if (item.kind === 'card') await add(item, answer.officialUrl);
        return ['vendor_guess_wrong'];
      }
      if (answer.verdict === 'park' && item.kind === 'offer' && !answer.officialUrl)
        answer = { ...answer, officialUrl: item.sourceUrl };
      const parking = answer.verdict === 'park';
      if (!parking) await add(item, answer.officialUrl);
      if (answer.verdict === 'update' || answer.verdict === 'ended') {
        const original = entries.find((e) => e.id === answer.entryId)?.url;
        if (original && vendor && dutyOfficialTier(original, vendor) && pages.length < 10) await add(item, original);
      }
      if (expired()) return [];
      // Authoritative evidence can correct an assigned card directly. An unrecognized
      // address alone is not a reason to forget the issuer or propose a new vendor.
      if (
        item.kind === 'card' &&
        !reassigned &&
        answer.officialUrl &&
        ['new', 'same', 'update', 'ended'].includes(answer.verdict) &&
        (!vendor || !dutyOfficialTier(answer.officialUrl, vendor))
      ) {
        const selected = leadVendor(item, answer.officialUrl, id, await loadDirectory());
        if (selected && selected !== id) return ['vendor_is:' + selected];
        stats.refused++;
        return [
          URL.canParse(answer.officialUrl)
            ? 'official_page_missing:' + new URL(answer.officialUrl).hostname
            : 'official_page_missing',
        ];
      }
      let admission = false;
      let readForAdmission =
        parking && !answer.officialUrl && !vendor && (item.kind === 'lead' || reassigned);
      const retryCodes: string[] = [];
      let readerVendor = vendor;
      if ((item.kind === 'lead' || reassigned) && answer.officialUrl) {
        const selected =
          leadVendor(
            item,
            answer.officialUrl,
            reassigned ? (originalCards.get(item.ref) ?? null) : id,
            await loadDirectory(),
          ) ?? (vendor && dutyOfficialTier(answer.officialUrl, vendor) ? id : null);
        if (selected && selected !== id) {
          if (!parking) return ['vendor_is:' + selected];
          retryCodes.push('vendor_is:' + selected);
          const issuer = (await loadDirectory()).find((p) => p.id === selected)!;
          readerVendor = {
            platform: issuer,
            sources: issuer.sources,
            entries: [],
            products: [],
            profile: '',
          };
        }
        admission = !selected && answer.verdict === 'new';
        readForAdmission = parking && !selected;
      }
      if (parking) {
        // Only the primary address selects the issuer. Admission candidates may supply
        // text for one retry, but never inherit a registered issuer's publication tier.
        const seen = new Set(pages.map((p) => pageKey(p.url)));
        const requested = [answer.officialUrl, ...(answer.pagesToRead ?? []).slice(0, 3)].filter(
          (url): url is string => {
            if (
              !url ||
              !URL.canParse(url) ||
              !/^https?:$/.test(new URL(url).protocol) ||
              seen.has(pageKey(url))
            )
              return false;
            seen.add(pageKey(url));
            return true;
          },
        );
        const readable = await Promise.all(
          requested.map(async (url) => {
            if (expired()) return null;
            const eligible = readForAdmission
              ? admissionReaderUrl(url)
              : readerVendor && dutyOfficialTier(url, readerVendor, approved(item, answer));
            if (!eligible) return null;
            const p = await read(url);
            if (!('text' in p) || pageState(p, null, []) === 'unreadable') return null;
            if (readForAdmission && !admissionReaderUrl(p.sourceFetch.finalUrl)) return null;
            return (await evidence(p, readerVendor, approved(item, answer), readForAdmission)).official
              ? p
              : null;
          }),
        );
        if (expired()) return [];
        const extra = readable.filter((p): p is Source => p !== null);
        pages.push(...extra);
        if (canRetry && extra.length && !added.has(item.ref)) {
          added.add(item.ref);
          retryCodes.push('page_added:' + extra.map((p) => p.url).join('、'));
        }
        if (canRetry && !batch.search && !searched.has(item.ref)) {
          searched.add(item.ref);
          retryCodes.push('search_enabled');
        }
        if (retryCodes.length) return retryCodes;
      }
      const views = await Promise.all(
        pages.map((p) =>
          evidence(
            p,
            vendor,
            approved(item, answer),
            admission && pageKey(p.url) === pageKey(answer.officialUrl),
          ),
        ),
      );
      const official = views.find((p) => p.official && pageKey(p.url) === pageKey(answer.officialUrl));
      answer = {
        ...answer,
        snippets: answer.snippets.filter((s) => official && pageContains(official.text, s)),
      };
      // A change at a different issuer belongs to the existing offer's daily review.
      const parkChange =
        reassigned && id !== originalCards.get(item.ref) && ['update', 'ended'].includes(answer.verdict);
      const suppliedRequirements = answer.fields?.requirements;
      const problems = parkChange
        ? []
        : checkAnswer({
            item:
              reassigned && answer.verdict === 'new' && id !== originalCards.get(item.ref)
                ? { ...item, terms: null }
                : item,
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
      if (!parkChange && answer.verdict === 'update' && !reminded.has(item.ref)) {
        const old = entries.find((e) => e.id === answer.entryId);
        const batchPages = items.filter((i) => i.item.ref !== item.ref).flatMap((i) => i.pages);
        const text = [...views, ...batchPages]
          .filter((p) => p.official)
          .map((p) => p.text)
          .join('\n');
        const lost = old ? missingFacts(old.terms, answer.fields, text) : [];
        if (lost.length && reserve()) {
          reminded.add(item.ref);
          const current = items.find((i) => i.item.ref === item.ref)!;
          let revision: DutyAnswer | undefined;
          try {
            const replies = await ask({
              ...batch,
              items: [{ ...current, pages: views.map((p) => ({ ...p, text: pageForModel(p.text, lost) })) }],
              now: new Date(now()).toISOString().slice(0, 16) + 'Z',
              previousAnswer: answer,
              problems: { [item.ref]: ['fact_lost:' + lost.join('、')] },
              reserveRetry: () => false,
            });
            revision = replies?.find((a) => a.ref === item.ref);
          } catch (error) {
            if (error instanceof JudgeUnavailable && !expired()) await submit(item, answer, canRetry);
            if (!(error instanceof JudgeFailed)) throw error;
          }
          if (expired()) return [];
          // A missing, parked or invalid revision cannot displace the checked original.
          if (revision?.verdict === 'update' && revision.entryId === answer.entryId) {
            const errors = await submit(item, revision, canRetry);
            if (!errors.length) return [];
          }
        }
      }
      // Preserve the difference between a model-supplied member gate and a client-side draft fallback.
      if (
        answer.verdict === 'new' &&
        answer.fields &&
        !suppliedRequirements?.length &&
        answer.fields.requirements?.some((r) => r.startsWith('member:'))
      )
        answer.fields.requirements = null;
      const { ref, revision } = item;
      const { pagesToRead: _readerOnly, ...decision } = answer;
      // Keep the second capture out of the judge's sources and the normal per-URL cache.
      const captures = [...pages];
      const target = entries.find(e => e.id === answer.entryId);
      if (official && target && captures.length < 10 && dateShifts(target, answer).some(s => !s.sameInstant)) {
        const via = reading(pages[views.indexOf(official)].sourceFetch.method);
        if (via) {
          const other = await read(official.url, via === 'direct' ? 'reader' : 'direct');
          if ('text' in other && pageState(other, null, []) !== 'unreadable') captures.push(other);
        }
      }
      const body = {
        runId,
        item: { ref, revision },
        ...(item.kind === 'lead' || reassigned ? { vendorId: id } : {}),
        answer: decision,
        ...(original ? {original} : {}),
        pages: captures.map(({ sourceText, sourceFetch }) => ({ sourceText, sourceFetch })),
      };
      return serialize(id, async () => {
        if (expired()) return [];
        let response: Decision;
        for (let round = 1; ; round++) {
          response = await api<Decision>('/decisions', body);
          if (!response.more) break;
          // A new identity card reserves, resolves and fills the draft in three
          // requests. Only a due draft with more=true needs a fourth to settle.
          const settleCard = item.kind === 'card' && answer.verdict === 'new' && response.state === 'waiting';
          if (round >= (item.kind === 'lead' ? 5 : settleCard ? 4 : 3)) throw new IncompleteDecision(round);
          if (expired()) return [];
        }
        if (['waiting', 'asked', 'done'].includes(response.state)) {
          if (id) vendors.delete(id);
          const original = originalCards.get(ref);
          if (original) vendors.delete(original);
        }
        stats[response.state]++;
        if (response.state !== 'refused') {
          stats.left--;
          return [];
        }
        if (response.otherVendors?.length) otherVendors.set(ref, response.otherVendors);
        if (response.problems.includes('cap:close')) closeFull = true;
        return response.problems.some((p) => p.startsWith('cap:')) ? [] : response.problems;
      });
    }
    if (!reserve()) return;
    const answers = await ask(batch);
    if (!answers) return 'breach';
    // Corrections can split a mixed batch. Carry the fetched pages forward but rebuild each vendor's shortlist.
    const retries = new Map<string | null, { rows: Work[]; problems: Record<string, string[]> }>();
    for (const row of group) {
      if (expired()) return;
      const { item } = row,
        ref = item.ref;
      const answer = answers.find((a) => a.ref === ref) ?? parked(ref);
      const original = auditAnswer(answer);
      let errors = await submit(item, answer, attempt < 2);
      if (
        attempt === 2 &&
        answer.fields &&
        errors.length &&
        errors.every((p) =>
          /^invalid_fields:(title|valueText|creditValidity|steps) 现有 [0-9]+ [字条]，上限 /.test(p),
        ) &&
        reserve()
      ) {
        const replies = await ask({
          ...batch,
          items: items.filter((i) => i.item.ref === ref),
          previousAnswer: answer,
          problems: { [ref]: ['shorten_only', ...errors] },
          reserveRetry: () => false,
        });
        if (!replies) return 'breach';
        const fix = replies.find(
          (a) => a.ref === ref && a.verdict === answer.verdict && a.entryId === answer.entryId,
        );
        if (fix?.fields) {
          const fields = { ...answer.fields };
          for (const key of ['title', 'valueText', 'creditValidity', 'steps'] as const) {
            if (errors.some((p) => p.startsWith('invalid_fields:' + key + ' ')) && fix.fields[key] != null)
              Object.assign(fields, { [key]: fix.fields[key] });
          }
          const steps = fix.fields.steps;
          const before = fields.steps ?? entries.find((e) => e.id === answer.entryId)?.terms.steps ?? [];
          if (
            answer.verdict === 'update' &&
            fields.valueText !== answer.fields.valueText &&
            appendedRestriction(before, steps, answer.fields.valueText)
          )
            fields.steps = steps;
          errors = await submit(item, { ...answer, fields });
        }
      }
      if (!errors.length) continue;
      const wrong = errors[0] === 'vendor_guess_wrong',
        switchTo = errors[0].startsWith('vendor_is:') ? errors[0].slice(10) : null;
      if (attempt === 2 || (wrong && cleared.has(ref)) || (switchTo && switched.has(ref))) {
        log(JSON.stringify({ ref, refused: errors }));
        await submit(item, { ...parked(ref), reason: '核对未通过：' + errors.map(problemText).join('；') }, false, original);
        continue;
      }
      if (wrong) cleared.add(ref);
      if (switchTo) switched.add(ref);
      const next = wrong ? null : (switchTo ?? id);
      const key = errors.includes('search_enabled') ? 'search:' + ref : next;
      if (!retries.has(key)) retries.set(key, { rows: [], problems: {} });
      const retry = retries.get(key)!;
      retry.rows.push(
        wrong || switchTo
          ? { ...row, item: { ...item, platformId: next }, vendorId: next, candidates: undefined }
          : row,
      );
      retry.problems[ref] = errors;
    }
    let outcome: 'breach' | undefined;
    for (const retry of retries.values())
      if ((await review(retry.rows, attempt + 1, retry.problems, sources)) === 'breach') outcome = 'breach';
    return outcome;
  }
  try {
    await api('/runs', opts.ifMissed ? { runId, ifMissed: true } : { runId });
  } catch (error) {
    if (opts.ifMissed && error instanceof DutyHttpError && error.status === 409) return result;
    throw error;
  }
  try {
    try {
      await scout?.();
    } catch {
      log('scout_failed');
    }
    while (!expired() && (await api<{ more: boolean }>('/settle', { runId })).more) {
      /* settle two at a time */
    }
    await watch();
    const cards = await workQueue(api, 'card'),
      leads = await workQueue(api, 'lead');
    const platforms = leads.length ? await loadDirectory() : [];
    stats.seen = cards.length + leads.length;
    for (const item of cards) {
      originalCards.set(item.ref, item.platformId);
      if (!item.platformId) cleared.add(item.ref);
      enqueue(item, 1);
    }
    for (const item of leads) {
      const issuers = item.platformId ? [] : mentionedVendors(item, platforms, true);
      const vendorId = item.platformId ?? (issuers.length === 1 ? issuers[0].id : null);
      const hints = vendorId
        ? undefined
        : mentionedVendors(item, platforms).map(({ id, name, aliases }) => ({ id, name, aliases }));
      enqueue(item, 3, hints, vendorId);
    }
    stats.left += work.length;
    const queue = batches(work);
    let consecutive = 0;
    while (queue.length && !expired() && stats.calls < opts.maxCalls) {
      const wave: Work[][] = [];
      const priority = queue[0][0].priority;
      while (queue[0]?.[0].priority === priority && wave.length < Math.min(4, opts.maxCalls - stats.calls))
        wave.push(queue.shift()!);
      const results = await Promise.allSettled(
        wave.map((group) => {
          const sources = new Map<string, Source[]>();
          return review(group, 0, undefined, sources).catch((error) => {
            if (error instanceof JudgeUnavailable) stopped = true;
            const { code } = failure(error);
            const refs = group.map(({ item }) => safeRef(item));
            const content = group.flatMap(({ item }) => [
              item.title, item.text, ...item.quotes, ...(sources.get(item.ref) ?? []).map(p => p.sourceText),
            ]);
            log(JSON.stringify({ refs, error: code, ...localDiagnostic(error, content) }));
            throw error;
          });
        }),
      );
      // Count in dispatch order, independent of network completion order.
      for (const r of results) {
        if (r.status === 'fulfilled') {
          if (r.value === 'breach') continue;
          consecutive = 0;
          continue;
        }
        if (r.reason instanceof JudgeUnavailable) throw r.reason;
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
    log(JSON.stringify({ phase: 'run', error: code, ...localDiagnostic(error) }));
  } finally {
    if (breaches.length) {
      const notice =
        '模型调用了未授权工具 ' +
        [...new Set(breaches)].join('、') +
        (breaches.length >= 3 ? '，累计三次，已停止本轮' : '');
      result.note = [result.note, notice].filter(Boolean).join('；');
    }
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await api('/runs/' + runId + '/finish', result);
        break;
      } catch (error) {
        const { code, note } = failure(error);
        log(JSON.stringify({ phase: 'finish', attempt, error: code, ...localDiagnostic(error) }));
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
