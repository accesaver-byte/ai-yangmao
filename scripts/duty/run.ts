import { randomUUID } from 'node:crypto';
import { checkAnswer, shortlist, type DutyStats, type DutyItem, type DutyAnswer } from '../../src/shared/duty';
import { platformMentioned } from '../../src/shared/lead-scope';
import { officialTier } from '../../src/shared/official-review';
import { verifyFetchProvenance } from '../../src/worker/identity/fetch-provenance';
import {
  JudgeBreach,
  JudgeUnavailable,
  parked,
  type Batch,
  type Candidate,
  type Judge,
  type VendorView,
} from './judge';
import { pageForModel, pageState, type ReadPage } from './pages';
import type { dutyApi } from './api';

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
type Decision = { state: 'done' | 'waiting' | 'asked' | 'parked' | 'refused' | 'dropped'; problems: string[] };
type Work = { item: DutyItem; priority: number; vendorId: string | null; candidates?: Candidate[] };
type Source = Extract<ReadPage, { sourceText: string }>;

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
    const key = JSON.stringify([row.priority, row.vendorId ?? row.item.ref]);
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
async function evidence(source: Source, vendor: VendorView | null) {
  const { sourceFetch: proof, sourceText: text, url } = source;
  const official =
    !!vendor &&
    !!officialTier(url, vendor.platform, vendor.sources) &&
    !!officialTier(proof.finalUrl, vendor.platform, vendor.sources) &&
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
          if (state === 'unreadable') stats.unreadable++;
          checks.push({ offerId: item.ref.slice(6), url: item.sourceUrl, state });
        }
      }
      if (checks.length) await api('/pages', { checks });
    }
  }
  async function review(group: Work[]) {
    const id = group[0].vendorId;
    if (id && !vendors.has(id)) vendors.set(id, api<VendorView>('/vendors/' + encodeURIComponent(id)));
    const vendor = id ? await vendors.get(id)! : null;
    const entries = vendor?.entries ?? [];
    const sources = new Map<string, Source[]>();
    async function add(item: DutyItem, url: string | null) {
      const pages = sources.get(item.ref)!;
      if (!url || pages.some((p) => p.url === url)) return;
      const page = await read(url);
      if ('text' in page && pageState(page, null, []) !== 'unreadable') pages.push(page);
    }
    if (expired()) return;
    const items = await Promise.all(
      group.map(async ({ item, candidates }) => {
        sources.set(item.ref, []);
        await add(item, item.sourceUrl);
        const pages = await Promise.all(sources.get(item.ref)!.map((p) => evidence(p, vendor)));
        return {
          item,
          candidates,
          pages: pages.map((p) => ({ ...p, text: pageForModel(p.text, item.snippets ?? item.quotes) })),
          entries: shortlist(item, entries),
        };
      }),
    );
    let batch: Batch = {
      items,
      vendor,
      today,
      search: !items.some((i) => i.pages.some((p) => p.official)),
      remainingMs,
    };
    let retried = false;
    batch.reserveRetry = () => {
      retried = true;
      return reserve();
    };
    async function submit(item: DutyItem, answer: DutyAnswer): Promise<string[]> {
      const pages = sources.get(item.ref)!;
      await add(item, answer.officialUrl);
      if (expired()) return [];
      const views = await Promise.all(pages.map((p) => evidence(p, vendor)));
      // Even a parked offer must cite a passage. Never use it to establish a baseline.
      if (item.kind === 'offer' && answer.verdict === 'park' && !answer.snippets.length) {
        const page = views.find((p) => p.official);
        if (page) answer = { ...answer, officialUrl: page.url, snippets: [page.text.slice(0, 200)] };
      }
      const problems = checkAnswer({ item, answer, entries, pages: views, today });
      if (
        ['same', 'reject'].includes(answer.verdict) &&
        !views.some((p) => p.official && (!answer.officialUrl || p.url === answer.officialUrl))
      )
        problems.push('official_page_missing');
      if (problems.length) {
        stats.refused++;
        return problems;
      }
      const { ref, revision } = item;
      const response = await api<Decision>('/decisions', {
        runId,
        item: { ref, revision },
        answer,
        pages: pages.map(({ sourceText, sourceFetch }) => ({ sourceText, sourceFetch })),
      });
      stats[response.state]++;
      if (response.state !== 'refused') {
        stats.left--;
        return [];
      }
      return response.problems.some((p) => p.startsWith('cap:')) ? [] : response.problems;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!reserve()) return;
      let answers: DutyAnswer[];
      try {
        answers = await judge(batch);
      } catch (error) {
        if (error instanceof JudgeUnavailable && remainingMs() <= 0) return;
        throw error;
      }
      const problems: Record<string, string[]> = {};
      for (const { item } of batch.items) {
        if (expired()) return;
        const answer = answers.find((a) => a.ref === item.ref) ?? parked(item.ref);
        const errors = await submit(item, answer);
        if (!errors.length) continue;
        if (attempt || retried) await submit(item, parked(item.ref));
        else problems[item.ref] = errors;
      }
      if (!Object.keys(problems).length) return;
      const retryItems = items.filter((i) => problems[i.item.ref]);
      for (const i of retryItems) {
        const pages = await Promise.all(sources.get(i.item.ref)!.map((p) => evidence(p, vendor)));
        i.pages = pages.map((p) => ({ ...p, text: pageForModel(p.text, i.item.snippets ?? i.item.quotes) }));
      }
      batch = {
        ...batch,
        items: retryItems,
        problems,
        search: !retryItems.some((i) => i.pages.some((p) => p.official)),
      };
    }
  }
  await api('/runs', { runId });
  try {
    while (!expired() && (await api<{ more: boolean }>('/settle', { runId })).more) {
      /* settle two at a time */
    }
    await watch();
    const cards = await workQueue(api, 'card'),
      leads = await workQueue(api, 'lead');
    const platforms = leads.some((i) => !i.platformId)
      ? (await api<{ platforms: Candidate[] }>('/vendors')).platforms
      : [];
    stats.seen = cards.length + leads.length;
    for (const item of cards) enqueue(item, 1);
    for (const item of leads)
      enqueue(
        item,
        3,
        item.platformId ? undefined : platforms.filter((p) => platformMentioned(item.title + ' ' + item.text, p)),
      );
    stats.left += work.length;
    const queue = batches(work);
    while (queue.length && !expired() && stats.calls < opts.maxCalls) {
      const wave: Work[][] = [];
      const priority = queue[0][0].priority;
      while (queue[0]?.[0].priority === priority && wave.length < Math.min(4, opts.maxCalls - stats.calls))
        wave.push(queue.shift()!);
      const results = await Promise.allSettled(
        wave.map((group) =>
          review(group).catch((error) => {
            stopped = true;
            throw error;
          }),
        ),
      );
      for (const r of results) if (r.status === 'rejected') throw r.reason;
    }
  } catch (error) {
    result.ok = false;
    result.note =
      error instanceof JudgeBreach
        ? '模型调用了未授权工具，已停止。'
        : error instanceof JudgeUnavailable
          ? '模型不可用，请检查额度、登录和命令行版本。'
          : '值班接口或页面处理失败。';
  } finally {
    await api('/runs/' + runId + '/finish', result);
  }
  log(JSON.stringify({ ok: result.ok, ...stats }));
  return result;
}
