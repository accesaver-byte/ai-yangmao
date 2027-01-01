import { Hono } from 'hono';
import { expect, it, vi } from 'vitest';
import { duty } from '../src/worker/duty/routes';
import type { Env } from '../src/worker/index';
import { dutyAnswer, type DutyAnswer } from '../src/shared/duty';
import { runDuty } from '../scripts/duty/run';
import { pageReader } from '../scripts/duty/pages';
import { parked, type Judge } from '../scripts/duty/judge';
import { dutyApi } from '../scripts/duty/api';
import { fixture, token } from './duty-fixture';
import { auditTerms } from './fixtures/identity/audit';
import { unknownIdentityTerms } from '../src/worker/identity/adapters';
import { displayOffer } from './fixtures/identity/offer';

function localRoutes(f: ReturnType<typeof fixture>) {
  const app = new Hono<{ Bindings: Env }>().route('/api/duty', duty);
  const env = { DB: f.db, DUTY_TOKEN: token, IDENTITY_MODE: 'enforce' } as Env;
  const api = dutyApi('https://local.test', token);
  const rounds = new Map<string, number>();
  const publications: number[] = [];
  vi.stubGlobal('fetch', async (input: URL, init: RequestInit) => {
    if (input.origin !== 'https://local.test') throw new Error('Unexpected network request');
    if (input.pathname === '/api/duty/decisions') {
      const {
        item: { ref },
      } = JSON.parse(String(init.body));
      rounds.set(ref, (rounds.get(ref) ?? 0) + 1);
    }
    const response = await app.request(input.href, init, env);
    if (input.pathname === '/api/duty/settle')
      publications.push(((await response.clone().json()) as { published: number }).published);
    return response;
  });
  return { api, rounds, publications };
}

it.each(['terms-v1', 'terms-v2'] as const)(
  'runs a day with all-unknown %s cards and publishes a new listing in the next run',
  async (schemaVersion) => {
    const f = fixture();
    try {
      const { api, rounds, publications } = localRoutes(f);
      const url = (slug: string) => 'https://vendor.example/' + slug;
      const evidence = (slug: string) => ({ ...displayOffer().evidence, url: url(slug) });
      // Distinct approved campaigns are the comparison set. Incoming cards have no identity facts.
      async function live(id: string) {
        const text = id + ' Campaign lifecycle grants 10 USD.';
        const c = await f.candidate(
          id,
          await f.observation(id, text),
          text,
          { ...auditTerms(id), benefitPools: [] },
          { id: 'vendor-' + id, evidence: evidence(id) },
        );
        const receipt = await f.service.resolveCandidate(c.candidateId, id);
        await f.service.decideTask(receipt.taskId!, {
          requestId: 'publish-' + id,
          expectedRevision: 0,
          action: 'approve',
          actor: 'owner',
          role: 'admin',
        });
        return receipt;
      }
      const original = await live('original'),
        changed = await live('changed'),
        offline = await live('offline');
      const update = await f.seed('update', 'identity', {
        evidence: evidence('original'),
        models: ['model-v1', 'model-v2'],
        title: '开放新模型',
        valueText: '新账号现已支持两种模型，领取方式保持不变',
      });
      const duplicate = await f.seed('duplicate', 'identity', { evidence: evidence('original') });
      const grant = 'New app accounts get 30 USD. Sign up to claim.';
      const candidate = await f.candidate(
        'fresh',
        await f.observation('fresh', grant),
        grant,
        schemaVersion === 'terms-v1'
          ? unknownIdentityTerms()
          : { ...unknownIdentityTerms(), schemaVersion, membership: { state: 'unknown' } },
        {
          id: 'vendor-fresh',
          evidence: evidence('fresh'),
          title: '应用试用赠额',
          valueText: '移动客户端首次开通可获 30 美元',
          models: [],
        },
      );
      const facts = f.sqlite.prepare('select facts_json from intake_candidates where id=?').get(candidate.candidateId)!;
      expect(JSON.parse(String(facts.facts_json))).toMatchObject({
        schemaVersion,
        issuerProductId: { state: 'unknown' },
        mechanism: { state: 'unknown' },
        occurrenceAnchor: { state: 'unknown' },
        benefitPools: [],
      });
      const fresh = await f.service.resolveCandidate(candidate.candidateId, 'fresh');
      expect(f.sqlite.prepare('select kind from review_tasks where id=?').get(fresh.taskId!)).toEqual({
        kind: 'identity',
      });
      expect(f.sqlite.prepare('select count(*) n from offers').get()).toEqual({ n: 3 });
      const old = 'Campaign signup-2026 grants 10 USD.';
      const expanded = 'Campaign signup-2026 grants 10 USD for model-v1 and model-v2.';
      const revised = 'Campaign signup-2026 grants 20 USD for model-v1.';
      await api('/pages', {
        checks: [
          { offerId: original.canonicalOfferId, url: url('original'), state: 'same', snippets: [old] },
          { offerId: changed.canonicalOfferId, url: url('changed'), state: 'same', snippets: [old] },
        ],
      });
      const read = pageReader(async (address) => {
        if (address === url('offline')) throw new Error('unreadable');
        const text = [
          address === url('changed') ? revised : address === url('fresh') ? grant : old + ' ' + expanded,
          'All new accounts qualify. Sign up to claim.',
          'Official terms. '.repeat(16),
        ].join('\n');
        return {
          text,
          originalUrl: address,
          finalUrl: address,
          fetchedUrl: address,
          via: 'direct',
          sourceVerified: true,
        };
      });
      const judge: Judge = async ({ items, vendor }) =>
        items.map(({ item }) => {
          const a = parked(item.ref);
          a.officialUrl = item.sourceUrl;
          a.reason = '依据厂商公告核对';
          if (item.ref === 'card:' + duplicate.taskId) {
            a.verdict = 'same';
            a.entryId = original.canonicalOfferId!;
          } else if (item.ref === 'card:' + fresh.taskId) {
            a.verdict = 'new';
            a.snippets = [grant];
            a.fields = {
              ...item.terms!,
              title: '应用试用赠额',
              models: [],
              steps: ['注册领取'],
              valueText: '注册赠送 30 美元额度',
            };
            a.differs = vendor!.entries.map((e) => ({ entryId: e.id, aspect: 'claim', why: '本项仅限应用领取，与旧条目的 API 额度独立' }));
          } else {
            const card = item.ref === 'card:' + update.taskId;
            const key = card ? 'models' : 'amount';
            const quote = card ? expanded : revised;
            a.verdict = 'update';
            a.entryId = (card ? original : changed).canonicalOfferId!;
            a.snippets = [quote, 'not on the page'];
            a.aspects[key] = { state: 'changed', now: card ? '新增 model-v2' : '20 美元', quote };
            const fields = Object.fromEntries(Object.keys(item.terms!).map((k) => [k, null])) as NonNullable<
              DutyAnswer['fields']
            >;
            if (card) fields.models = ['model-v1', 'model-v2'];
            else fields.valueText = '注册赠送 20 美元 API 额度';
            a.fields = fields;
          }
          return dutyAnswer.parse(a);
        });
      const result = await runDuty(
        { api, judge, read, now: Date.now, log: () => {} },
        { minutes: 75, maxCalls: 10, backfill: 40 },
      );
      expect(result).toMatchObject({
        ok: true,
        note: null,
        stats: { seen: 3, checked: 3, unreadable: 1, changed: 1, asked: 1, waiting: 2, done: 1, left: 0, refused: 0 },
      });
      const decisions = f.sqlite.prepare('select ref,verdict,state,offer_id from duty_decisions').all();
      expect(decisions).toHaveLength(4);
      expect(rounds.get('card:' + update.taskId)).toBe(2);
      expect(rounds.get('card:' + fresh.taskId)).toBe(3);
      expect(decisions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ref: 'card:' + update.taskId,
            verdict: 'update',
            state: 'waiting',
            offer_id: original.canonicalOfferId,
          }),
          expect.objectContaining({ ref: 'card:' + fresh.taskId, verdict: 'new', state: 'waiting' }),
          expect.objectContaining({
            ref: 'card:' + duplicate.taskId,
            verdict: 'same',
            state: 'done',
            offer_id: original.canonicalOfferId,
          }),
          expect.objectContaining({
            ref: 'offer:' + changed.canonicalOfferId,
            verdict: 'update',
            state: 'asked',
            offer_id: changed.canonicalOfferId,
          }),
        ]),
      );
      expect(
        f.sqlite.prepare('select fails from offer_passages where offer_id=?').get(offline.canonicalOfferId!),
      ).toMatchObject({ fails: 1 });
      expect(
        f.sqlite.prepare("select count(*) n from review_tasks where kind='terms_change' and state='manual'").get(),
      ).toEqual({ n: 2 });
      expect(f.sqlite.prepare('select count(*) n from offers').get()).toEqual({ n: 4 });
      expect(f.sqlite.prepare('select ok from duty_runs where finished_at is not null').get()).toEqual({ ok: 1 });
      const listing = () =>
        f.sqlite
          .prepare(
            "select o.review_state,o.value_text,d.state,d.due_at,d.created_at from duty_decisions d join offers o on o.id=d.offer_id where d.verdict='new'",
          )
          .get()!;
      expect(listing()).toMatchObject({ review_state: 'pending', state: 'waiting' });
      expect(Date.parse(String(listing().due_at)) - Date.parse(String(listing().created_at))).toBeGreaterThanOrEqual(
        20 * 3600000,
      );
      const firstDue = listing().due_at;
      const rerun = await runDuty(
        { api, read, judge, now: Date.now, log: () => {} },
        { minutes: 75, maxCalls: 5, backfill: 0 },
      );
      expect(rerun).toMatchObject({ ok: true, stats: { seen: 0, waiting: 0, asked: 0 } });
      expect(listing().due_at).toBe(firstDue);
      expect(f.sqlite.prepare("select count(*) n from duty_decisions where state='waiting'").get()).toEqual({ n: 2 });
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + 24 * 3600000);
      const later = await runDuty(
        {
          api,
          read: pageReader(async () => {
            throw Error('unreadable');
          }),
          judge,
          now: Date.now,
          log: () => {},
        },
        { minutes: 75, maxCalls: 0, backfill: 0 },
      );
      expect(later.ok).toBe(true);
      expect(publications).toEqual([0, 0, 1, 1]);
      expect(listing()).toMatchObject({ review_state: 'approved', state: 'done', value_text: '注册赠送 30 美元额度' });
      expect(f.sqlite.prepare('select count(*) n from duty_runs where ok=1').get()).toEqual({ n: 3 });
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      f.sqlite.close();
    }
  },
);

it('suppresses an owner-refused update and publishes different terms after one owner approval', async () => {
  const f = fixture();
  try {
    const { api } = localRoutes(f);
    const old = await f.seed('old', 'live');
    const id = old.canonicalOfferId!,
      url = displayOffer().evidence.url;
    await api('/pages', { checks: [{ offerId: id, url, state: 'same', snippets: ['Free models: model-v1 only.'] }] });
    vi.useFakeTimers({ toFake: ['Date'] });
    const published = () =>
      JSON.parse(String(f.sqlite.prepare('select models from offers where id=?').get(id)!.models));
    const pending = () =>
      f.sqlite.prepare("select id,revision from review_tasks where kind='terms_change' and state='manual'").all();
    async function day(extra: string) {
      const quote = 'Free models: model-v1, ' + extra + '.';
      const read = pageReader(async (address) => ({
        text: quote + ' Official plan conditions.'.repeat(10),
        via: 'direct',
        originalUrl: address,
        finalUrl: address,
        fetchedUrl: address,
        sourceVerified: true,
      }));
      const judge: Judge = async ({ items }) =>
        items.map(({ item }) => {
          const a = parked(item.ref);
          a.verdict = 'update';
          a.entryId = id;
          a.officialUrl = url;
          a.reason = '免费模型清单有变化';
          a.aspects.models = { state: 'changed', now: extra, quote };
          a.snippets = [quote];
          a.fields = Object.fromEntries(
            Object.keys(item.terms!).map((k) => [k, k === 'models' ? ['model-v1', extra] : null]),
          ) as DutyAnswer['fields'];
          return dutyAnswer.parse(a);
        });
      const result = await runDuty(
        { api, read, judge, now: Date.now, log: () => {} },
        { minutes: 75, maxCalls: 5, backfill: 0 },
      );
      expect(result).toMatchObject({ ok: true, note: null, stats: { left: 0, refused: 0 } });
      return result.stats;
    }
    async function decide(action: 'approve' | 'reject') {
      const rows = pending();
      expect(rows).toHaveLength(1);
      await f.service.decideTask(String(rows[0].id), {
        requestId: 'owner-' + action,
        expectedRevision: Number(rows[0].revision),
        action,
        reason: '人工核对模型',
        actor: 'owner',
        role: 'admin',
      });
    }
    expect(await day('model-v2')).toMatchObject({ waiting: 1 });
    await decide('reject');
    expect(published()).toEqual(['model-v1']);
    vi.setSystemTime(Date.now() + 86400000);
    expect(await day('model-v2')).toMatchObject({ asked: 0, parked: 1 });
    expect(pending()).toHaveLength(0);
    // Parked offers of the same revision are not fetched again for three days.
    vi.setSystemTime(Date.now() + 3 * 86400000 + 1000);
    expect(await day('model-v3')).toMatchObject({ waiting: 1 });
    expect(published()).toEqual(['model-v1']);
    await decide('approve');
    expect(published()).toEqual(['model-v1', 'model-v3']);
    expect(pending()).toHaveLength(0);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    f.sqlite.close();
  }
});

it('keeps parked offers watched and asks again only when a verified passage changes', async () => {
  const f = fixture();
  try {
    const { api } = localRoutes(f);
    await f.seed('watched', 'live');
    const calls: string[] = [];
    let passage = 'Vendor trial for registered users.';
    async function run() {
      const read = pageReader(async (url) => ({
        text: passage + ' Official terms of service.'.repeat(12),
        originalUrl: url,
        finalUrl: url,
        fetchedUrl: url,
        via: 'direct',
        sourceVerified: true,
      }));
      const judge: Judge = async ({ items }) =>
        items.map(({ item }) => {
          calls.push(item.ref);
          return { ...parked(item.ref), officialUrl: item.sourceUrl, snippets: [passage, 'never on the page'] };
        });
      const result = await runDuty(
        { api, judge, read, now: Date.now, log: () => {} },
        { minutes: 75, maxCalls: 5, backfill: 5 },
      );
      expect(result.ok).toBe(true);
      expect(result.stats.checked).toBe(1);
    }
    await run();
    expect(calls).toHaveLength(1);
    expect(f.sqlite.prepare('select snippets_json from offer_passages').get()).toEqual({
      snippets_json: JSON.stringify([passage]),
    });
    await run();
    expect(calls).toHaveLength(1);
    for (let i = 0; i < 4; i++) {
      passage = 'Updated benefit number ' + i + '.';
      await run();
    }
    expect(calls).toHaveLength(5);
  } finally {
    vi.unstubAllGlobals();
    f.sqlite.close();
  }
});
it.each([
  ['same', 'https://vendor.example/rewards'],
  ['park', 'https://vendor.example/rewards'],
  ['same', 'https://x.com/vendor/status/2124905610386780451'],
  ['same', 'https://twitter.com/vendor/status/2124905610386780451'],
  ['same', 'https://mp.weixin.qq.com/s/example'],
] as const)(
  'follows verified moved %s pages from %s until the owner changes evidence',
  async (verdict, original) => {
    const f = fixture();
    try {
      const { api } = localRoutes(f);
      const old = await f.seed('moved', 'live');
      const moved = original.includes('twitter.com') ? original : 'https://vendor.example/new-help',
        replacement = 'https://vendor.example/owner-help';
      f.sqlite.prepare("update offers set evidence=json_set(evidence,'$.url',?)").run(original);
      const calls: string[] = [],
        reads: string[] = [];
      const passage = 'Campaign signup-2026 grants 10 USD.';
      async function run() {
        const read = pageReader(async (url) => {
          reads.push(url);
          return {
            text: url === original && !url.includes('vendor.example') ? passage : (url === moved ? passage : 'Unrelated changelog') + ' New documentation.'.repeat(15),
            originalUrl: url,
            finalUrl: url,
            fetchedUrl: url,
            via: 'direct',
            sourceVerified: true,
          };
        });
        const judge: Judge = async (batch) =>
          batch.items.map(({ item }) => {
            expect(batch.search).toBe(true);
            calls.push(item.ref);
            return {
              ...parked(item.ref),
              verdict,
              entryId: old.canonicalOfferId!,
              officialUrl: moved,
              snippets: [passage],
            };
          });
        const r = await runDuty(
          { api, judge, read, now: Date.now, log: () => {} },
          { minutes: 75, maxCalls: 5, backfill: 5 },
        );
        expect(r.ok).toBe(true);
        expect(r.stats.refused).toBe(0);
      }
      await run();
      expect(reads).toEqual([...new Set([original, moved])]);
      expect(f.sqlite.prepare('select url,snippets_json from offer_passages').get()).toEqual({
        url: moved,
        snippets_json: JSON.stringify([passage]),
      });
      expect(f.sqlite.prepare("select json_extract(evidence,'$.url') url from offers").get()).toEqual({
        url: original,
      });
      await run();
      expect(reads.at(-1)).toBe(moved);
      expect(calls).toHaveLength(verdict === 'park' ? 2 : 1);
      f.sqlite.prepare("update offers set evidence=json_set(evidence,'$.url',?)").run(replacement);
      expect(f.sqlite.prepare('select count(*) n from offer_passages').get()).toEqual({ n: 0 });
      const list = await api<{ items: any[] }>('/work?kind=offer');
      expect(list.items[0]).toMatchObject({ sourceUrl: replacement, snippets: null });
    } finally {
      vi.unstubAllGlobals();
      f.sqlite.close();
    }
  },
);
it('tries search on a second unreadable day, never on the first day', async () => {
  const f = fixture();
  try {
    const { api } = localRoutes(f);
    await f.seed('broken', 'live');
    const calls: boolean[] = [];
    const run = () =>
      runDuty(
        {
          api,
          read: async (url) => ({ url, error: 'failed' }),
          judge: async (batch) => {
            calls.push(batch.search);
            return batch.items.map((x) => parked(x.item.ref));
          },
          now: Date.now,
          log: () => {},
        },
        { minutes: 75, maxCalls: 5, backfill: 1 },
      );
    await run();
    await run();
    expect(calls).toEqual([]);
    f.sqlite.exec("update offer_passages set checked_at='2020-01-01T00:00:00Z'");
    await run();
    expect(calls).toEqual([true]);
  } finally {
    vi.unstubAllGlobals();
    f.sqlite.close();
  }
});

it('reads a newly suggested WorkBuddy page and rejudges once before any submission', async () => {
  const f = fixture();
  try {
    const { api, rounds } = localRoutes(f);
    f.sqlite.exec("update platforms set site='https://www.workbuddy.cn' where id='vendor'");
    const r = await f.seed('teacher', 'identity');
    const address = 'https://www.workbuddy.cn/events/teacher-benefit/',
      benefit = '教师认证后免费使用 WorkBuddy 智能助手';
    const read = pageReader(async (url) => ({
      text: (url === address ? benefit : '新闻报道') + ' Official information.'.repeat(15),
      originalUrl: url,
      finalUrl: url,
      fetchedUrl: url,
      via: 'direct',
      sourceVerified: true,
    }));
    let calls = 0;
    const judge: Judge = async (b) => {
      const { item, pages } = b.items[0];
      calls++;
      const a = parked(item.ref);
      a.officialUrl = address;
      if (calls === 1) {
        expect(pages.some((p) => p.url === address)).toBe(false);
        return [a];
      }
      expect(b.problems?.[item.ref]).toEqual(['page_added:' + address, 'search_enabled']);
      expect(b.search).toBe(true);
      expect(pages.some((p) => p.official && p.text.includes(benefit))).toBe(true);
      expect(rounds.size).toBe(0);
      return [
        dutyAnswer.parse({
          ...a,
          verdict: 'new',
          snippets: [benefit],
          fields: { title: '教师认证福利', type: 'gift', valueText: benefit },
        }),
      ];
    };
    const result = await runDuty(
      { api, read, judge, now: Date.now, log: () => {} },
      { minutes: 75, maxCalls: 2, backfill: 5 },
    );
    expect(result).toMatchObject({ ok: true, stats: { calls: 2, waiting: 1, parked: 0 } });
    expect(rounds.get('card:' + r.taskId)).toBeGreaterThan(0);
  } finally {
    vi.unstubAllGlobals();
    f.sqlite.close();
  }
});

function leadRehearsal(f: ReturnType<typeof fixture>, title: string, judge: Judge) {
  const { api } = localRoutes(f);
  f.sqlite.exec(
    `insert into platforms(id,name,type,status,site) values('deepseek','DeepSeek','lab','approved','https://deepseek.com');`,
  );
  f.sqlite.prepare('update leads set title=?,resolution=? where id=1').run(title, JSON.stringify({ status: 'manual' }));
  const read = pageReader(async (url) => ({
    text: 'Nimbora AI Research offers N-Vela 2.5 API for free. OpenCode free access. ' + ' General conditions.'.repeat(16),
    originalUrl: url,
    finalUrl: url,
    fetchedUrl: url,
    sourceVerified: true,
    via: 'direct',
  }));
  return runDuty({ api, read, judge, now: Date.now, log: () => {} }, { minutes: 75, maxCalls: 4, backfill: 0 });
}
it('keeps a comparison to DeepSeek as a hint and preserves the Nimbora new-vendor proposal', async () => {
  const f = fixture();
  try {
    const asked: unknown[] = [];
    const result = await leadRehearsal(f, 'Nimbora AI 研究院免费开放 N-Vela 2.5 模型 API，对比 DeepSeek', async (b) => {
      const { item, entries } = b.items[0],
        a = parked(item.ref);
      asked.push(b.vendor?.platform.id ?? null);
      if (asked.length === 1) return [{ ...a, verdict: 'reject', rejectCategory: 'wrong_platform' }];
      expect(b.problems?.[item.ref]).toEqual(['vendor_guess_wrong']);
      expect(entries).toEqual([]);
      expect(b.vendor).toBeNull();
      return [
        dutyAnswer.parse({
          ...a,
          verdict: 'new',
          officialUrl: 'https://nimbora.example/api',
          reason: '官方免费开放',
          snippets: ['Nimbora AI Research offers N-Vela 2.5 API for free.'],
          fields: {
            title: 'Nimbora N-Vela API 免费',
            type: 'free',
            valueText: '免费使用 N-Vela 2.5 API',
            models: ['N-Vela 2.5'],
          },
        }),
      ];
    });
    expect(asked).toEqual([null, null]);
    expect(result.stats).toMatchObject({ parked: 1, done: 0 });
    const detail = JSON.parse(
      String(f.sqlite.prepare("select detail_json from duty_decisions where ref='lead:1'").get()?.detail_json),
    );
    expect(detail.problems).toEqual(['new_vendor']);
    expect(detail.answer.fields.title).toBe('Nimbora N-Vela API 免费');
    expect(detail.answer.reason).toBe('新厂商，等你决定收不收。官方免费开放');
    expect(f.sqlite.prepare('select status from leads where id=1').get()).toEqual({ status: 'reviewing' });
    expect(f.sqlite.prepare('select count(*) n from offers').get()).toEqual({ n: 0 });
  } finally {
    vi.unstubAllGlobals();
    f.sqlite.close();
  }
});
it('switches an ambiguous OpenCode/DeepSeek lead to its official vendor and shortlist', async () => {
  const f = fixture();
  try {
    const old = await f.seed('live', 'live');
    f.sqlite.exec("update platforms set name='OpenCode',site='https://opencode.ai' where id='vendor'");
    const asked: unknown[] = [];
    await leadRehearsal(f, '最新消息，Opencode 的 DeepSeek 限免了', async (b) => {
      const { item, entries } = b.items[0];
      const a = parked(item.ref);
      asked.push(b.vendor?.platform.id ?? null);
      a.officialUrl = 'https://opencode.ai/docs/console/models/';
      if (asked.length === 1) return [{ ...a, verdict: 'new' }];
      expect(b.problems?.[item.ref]).toEqual(['vendor_is:vendor']);
      expect(entries.map((e) => e.id)).toContain(old.canonicalOfferId);
      return [{ ...a, verdict: 'same', entryId: old.canonicalOfferId }];
    });
    expect(asked).toEqual([null, 'vendor']);
    expect(f.sqlite.prepare('select status,offer_id from leads where id=1').get()).toEqual({
      status: 'linked',
      offer_id: old.canonicalOfferId,
    });
  } finally {
    vi.unstubAllGlobals();
    f.sqlite.close();
  }
});
it('switches only once if the model alternates official vendors', async () => {
  const f = fixture();
  try {
    const asked: string[] = [];
    const result = await leadRehearsal(f, 'Vendor 免费体验', async (b) => {
      const a = parked(b.items[0].item.ref);
      asked.push(b.vendor?.platform.id ?? '');
      a.officialUrl = asked.length === 1 ? 'https://deepseek.com/free' : 'https://vendor.example/free';
      return [a];
    });
    expect(asked).toEqual(['vendor', 'deepseek']);
    expect(result.stats).toMatchObject({ parked: 1, done: 0 });
  } finally {
    vi.unstubAllGlobals();
    f.sqlite.close();
  }
});

it('checks a retained passage on a truncated 250k page after an official cross-host redirect', async () => {
  const f = fixture();
  try {
    const { api } = localRoutes(f);
    const old = await f.seed('long', 'live');
    const address = 'https://docs.lovable.dev/plans',
      finalUrl = 'https://krea.ai/docs/changelog';
    f.sqlite.prepare("update offers set evidence=json_set(evidence,'$.url',?,'$.tier','docs')").run(address);
    f.sqlite
      .prepare("insert into sources(id,platform_id,kind,url,tier) values('docs','vendor','manual',?,'docs')")
      .run(finalUrl);
    const quote = 'Campaign signup-2026 grants 10 USD.';
    const read = pageReader(async (url) => ({
      text: quote.padEnd(250000, 'x'),
      via: 'direct',
      originalUrl: url,
      finalUrl,
      fetchedUrl: finalUrl,
      sourceVerified: true,
      truncated: true,
    }));
    const verified: boolean[] = [];
    const judge: Judge = async (b) =>
      b.items.map(({ item, pages }) => {
        verified.push(pages[0]?.official);
        return {
          ...parked(item.ref),
          entryId: old.canonicalOfferId!,
          verdict: 'same',
          officialUrl: address,
          snippets: [quote],
        };
      });
    const result = await runDuty(
      { api, judge, read, now: Date.now, log: () => {} },
      { backfill: 3, maxCalls: 3, minutes: 5 },
    );
    expect(verified).toEqual([true]);
    expect(result.stats.done).toBe(1);
    expect(f.sqlite.prepare('select snippets_json from offer_passages').get()).toEqual({
      snippets_json: JSON.stringify([quote]),
    });
  } finally {
    vi.unstubAllGlobals();
    f.sqlite.close();
  }
});

it('opens search when the watched discussion is not eligible to support an update', async () => {
  const f = fixture();
  try {
    const { api } = localRoutes(f);
    const old = await f.seed('github', 'live'),
      address = 'https://github.com/orgs/community/discussions/189268';
    const quote = 'Campaign signup-2026 grants 10 USD.';
    f.sqlite
      .prepare("insert into sources(id,platform_id,kind,url,tier) values('gh-staff','vendor','manual',?,'staff')")
      .run(address);
    f.sqlite.prepare("update offers set evidence=json_set(evidence,'$.url',?, '$.tier','staff')").run(address);
    const read = pageReader(async (url) => ({
      text: quote + ' Community discussion details.'.repeat(12),
      originalUrl: url,
      finalUrl: url,
      fetchedUrl: url,
      sourceVerified: true,
      via: 'direct',
    }));
    const calls: { search: boolean; codes: string[] }[] = [];
    const judge: Judge = async (b) => {
      const { item } = b.items[0],
        a = parked(item.ref);
      calls.push({ search: b.search, codes: b.problems?.[item.ref] ?? [] });
      a.entryId = old.canonicalOfferId!;
      a.officialUrl = address;
      a.snippets = [quote];
      if (calls.length === 1) {
        a.verdict = 'update';
        a.aspects.amount = { state: 'changed', now: '10 USD', quote };
        a.fields = Object.fromEntries(
          Object.keys(item.terms!).map((k) => [k, k === 'valueText' ? '10 美元' : null]),
        ) as DutyAnswer['fields'];
      } else a.verdict = 'same';
      return [a];
    };
    const result = await runDuty(
      { api, judge, read, now: Date.now, log: () => {} },
      { backfill: 2, minutes: 5, maxCalls: 3 },
    );
    expect(result.stats).toMatchObject({ done: 1, refused: 1 });
    expect(calls[1].codes).toContain('official_page_missing:github.com');
    expect(calls[1].search).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    f.sqlite.close();
  }
});

it.each(['lead', 'card'])(
  'rereads unregistered issuer pages for a %s and keeps the full proposal for admission only',
  async (kind) => {
    const f = fixture();
    try {
      const { api } = localRoutes(f);
      if (kind === 'lead')
        f.sqlite.exec(`update leads set title='Morph 学生福利',resolution='{"status":"manual"}' where id=1`);
      else await f.seed('reassigned');
      const address = 'https://www.morphllm.com/students',
        alternate = 'https://www.morphllm.com/education';
      const text = 'Students receive free access to Morph Pro.';
      const read = pageReader(async (url) => ({
        text: text + ' Program terms apply.'.repeat(16),
        originalUrl: url,
        finalUrl: url,
        fetchedUrl: url,
        via: 'direct',
        sourceVerified: true,
      }));
      let calls = 0;
      const judge: Judge = async (b) => {
        const { item, pages } = b.items[0],
          a = parked(item.ref);
        calls++;
        if (kind === 'card' && calls === 1) return [{ ...a, verdict: 'reject', rejectCategory: 'wrong_platform' }];
        if (!b.problems?.[item.ref]?.some((code) => code.startsWith('page_added:')))
          return [{ ...a, officialUrl: address, pagesToRead: [alternate] }];
        expect(b.problems[item.ref]).toContain('page_added:' + address + '、' + alternate);
        expect(pages.filter((p) => [address, alternate].includes(p.url)).map((p) => p.official)).toEqual([
          false,
          false,
        ]);
        return [
          dutyAnswer.parse({
            ...a,
            verdict: 'new',
            officialUrl: address,
            fields: {
              title: 'Morph 学生福利',
              type: 'gift',
              requirements: ['student'],
              valueText: '学生免费使用 Morph Pro',
            },
            snippets: [text],
          }),
        ];
      };
      const result = await runDuty(
        { api, judge, read, now: Date.now, log: () => {} },
        { maxCalls: 3, minutes: 5, backfill: 0 },
      );
      expect(calls).toBe(kind === 'lead' ? 2 : 3);
      expect(result.stats).toMatchObject({ parked: 1, done: 0, waiting: 0, left: 0 });
      const stored = f.sqlite.prepare('select state,detail_json from duty_decisions').get() as any;
      expect(stored.state).toBe('parked');
      expect(JSON.parse(stored.detail_json)).toMatchObject({
        problems: ['new_vendor'],
        newVendorKey: address,
        answer: {
          fields: {
            title: 'Morph 学生福利',
            type: 'gift',
            valueText: '学生免费使用 Morph Pro',
            requirements: ['student'],
            steps: [],
            models: [],
          },
          snippets: [text],
        },
      });
      expect(f.sqlite.prepare('select count(*) n from offers').get()).toEqual({ n: 0 });
      expect(f.sqlite.prepare("select count(*) n from leads where origin='telegram'").get()).toEqual({ n: 0 });
    } finally {
      vi.unstubAllGlobals();
      f.sqlite.close();
    }
  },
);

it.each([2, 3, 4])('keeps one pending listing for %i cards sharing an official page across batches', async (count) => {
  const f = fixture();
  try {
    const { api } = localRoutes(f);
    for (const id of ['alpha', 'beta', 'gamma', 'delta'].slice(0, count))
      await f.seed(id, 'identity', {
        title: id,
        valueText: id,
        models: [],
        evidence: { ...displayOffer().evidence, url: 'https://vendor.example/' + id },
      });
    const url = 'https://vendor.example/bonus';
    const text = 'Campaign lifecycle grants 10 USD. All new accounts qualify. Sign up to claim. '.repeat(6);
    const read = pageReader(async (address) => ({
      text,
      originalUrl: address,
      finalUrl: address,
      fetchedUrl: address,
      via: 'direct',
      sourceVerified: true,
    }));
    const batches: number[] = [];
    const judge: Judge = async ({ items, problems }) => {
      if (!problems) batches.push(items.length);
      return items.map(({ item, entries }) => {
        const a = parked(item.ref);
        a.officialUrl = url;
        a.snippets = ['Campaign lifecycle grants 10 USD.'];
        const draft = entries.find((e) => e.status === 'pending');
        if (draft) {
          a.verdict = 'same';
          a.entryId = draft.id;
        } else {
          a.verdict = 'new';
          a.fields = { ...item.terms!, title: '注册赠额', valueText: '注册赠送 10 美元 API 额度' };
        }
        return a;
      });
    };
    const result = await runDuty(
      { api, judge, read, now: Date.now, log: () => {} },
      { minutes: 75, maxCalls: 10, backfill: 0 },
    );
    expect(batches.sort()).toEqual(count === 4 ? [1, 3] : [count]);
    expect(result.stats).toMatchObject({ waiting: 1, done: count - 1, parked: 0, left: 0 });
    expect(f.sqlite.prepare('select id from offers').all()).toHaveLength(1);
    expect(f.sqlite.prepare("select ref from duty_decisions where verdict='same' and state='done'").all()).toHaveLength(
      count - 1,
    );
  } finally {
    vi.unstubAllGlobals();
    f.sqlite.close();
  }
});

it('compares a WorkBuddy lead under its registered alias and parks unsupported news instead of proposing a vendor', async () => {
  const f = fixture();
  try {
    f.sqlite.exec(`update platforms set aliases='["WorkBuddy"]' where id='vendor'`);
    const seen: string[] = [];
    const result = await leadRehearsal(f, 'WorkBuddy：WorkBuddy Offers Free Daily Quota for Hunyuan Hy4.1 Flash', async (batch) => {
      seen.push(batch.vendor?.platform.id ?? 'none');
      const { item } = batch.items[0];
      return [
        dutyAnswer.parse({
          ...parked(item.ref),
          verdict: 'new',
          officialUrl: 'https://news.qq.com/rain/a/example',
          fields: { title: 'WorkBuddy 新用户赠额', type: 'new', valueText: '注册即送积分' },
          snippets: ['OpenCode free access.'],
        }),
      ];
    });
    expect(new Set(seen)).toEqual(new Set(['vendor']));
    expect(result.stats.parked).toBe(1);
    const row = f.sqlite.prepare("select state,detail_json from duty_decisions where ref='lead:1'").get()!;
    expect(row.state).toBe('parked');
    expect(row.detail_json).not.toContain('new_vendor');
  } finally {
    vi.unstubAllGlobals();
    f.sqlite.close();
  }
});

it('settles an urgent new identity card before the same run ends, using one judgment and four bounded requests',async()=>{
 const f=fixture();
 vi.useFakeTimers({toFake:['Date']});
 vi.setSystemTime(new Date('2026-12-31T12:00:00Z'));
 try {
  const {api,rounds}=localRoutes(f);
  const grant='New accounts get 10 USD of free API credits through Dec 31, 2026. Sign up to claim.';
  const fresh=await f.seed('urgent','identity',{models:[],claimEnd:'2026-12-31',endKind:'date'});
  const read=pageReader(async address=>({
   text:grant+' All new accounts qualify. '+'Official terms. '.repeat(16),
   originalUrl:address,finalUrl:address,fetchedUrl:address,via:'direct',sourceVerified:true,
  }));
  const judge:Judge=async ({items})=>items.map(({item})=>dutyAnswer.parse({
   ...parked(item.ref),verdict:'new',officialUrl:item.sourceUrl,snippets:[grant],
   fields:{...item.terms!,steps:['注册领取'],models:[],claimEnd:'2026-12-31',endKind:'date'},reason:'核实为独立的限时注册赠额',
  }));
  const log:string[]=[];
  const result=await runDuty({api,judge,read,now:Date.now,log:line=>log.push(line)}, {minutes:75,maxCalls:3,backfill:0});
  expect({rounds:rounds.get('card:'+fresh.taskId),log:log.filter(x=>x.includes('error'))}).toEqual({rounds:4,log:[]});
  expect(result).toMatchObject({ok:true,note:null,stats:{seen:1,calls:1,done:1,waiting:0,left:0}});
  expect(f.sqlite.prepare('select o.review_state,d.state from offers o join duty_decisions d on d.offer_id=o.id').all())
   .toEqual([{review_state:'approved',state:'done'}]);
  expect(f.sqlite.prepare("select count(*) n from review_decisions where action='approve' and actor='policy:duty-v1'").get()).toEqual({n:1});
 } finally {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  f.sqlite.close();
 }
});

it.each(['direct', 'jina'] as const)('checks the other channel for a one-day change first read by %s', async via => {
  const f = fixture();
  try {
    const { api } = localRoutes(f);
    const old = await f.seed('old','live', {claimEnd:'2031-11-01',endKind:'date'});
    const url = displayOffer().evidence.url;
    const reads: (string|undefined)[] = [];
    const quote = 'Redeem by November 2, 2031.';
    const read = pageReader(async (address, options) => {
      reads.push(options?.reading);
      const method = options?.reading === 'direct' ? 'direct' : options?.reading === 'reader' ? 'jina' : via;
      return {
        text: (reads.length === 1 ? quote : 'Redeem by November 1, 2031.') + ' More official terms.'.repeat(12),
        via: method, originalUrl: address, finalUrl: address, sourceVerified: true,
        fetchedUrl: method === 'direct' ? address : 'https://r.jina.ai/' + address,
      };
    });
    const judge: Judge = async ({items}) => items.map(({item}) => {
      const a = parked(item.ref);
      a.verdict = 'update';
      a.entryId = old.canonicalOfferId!;
      a.officialUrl = url;
      a.snippets = [quote];
      a.aspects.deadline = {state:'changed', quote, now:'2031-11-02'};
      a.fields = {...item.terms!, claimEnd:'2031-11-02'};
      return a;
    });
    const result = await runDuty({api, read, judge, now:Date.now, log:()=>{}}, {minutes:75,maxCalls:3,backfill:1});
    expect(reads).toEqual([undefined, via === 'direct' ? 'reader' : 'direct']);
    expect(result.stats).toMatchObject({done:1, asked:0, waiting:0});
    expect(f.sqlite.prepare('select verdict from duty_decisions').get()).toEqual({verdict:'same'});
  } finally {
    vi.unstubAllGlobals();
    f.sqlite.close();
  }
});
