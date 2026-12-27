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
import { terms } from './fixtures/identity/terms';
import { displayOffer } from './fixtures/identity/offer';

it('runs one day through duty routes and identityDb with three cards and three watched offers', async () => {
  const f = fixture();
  try {
    const app = new Hono<{ Bindings: Env }>().route('/api/duty', duty);
    const env = { DB: f.db, DUTY_TOKEN: token, IDENTITY_MODE: 'enforce' } as Env;
    const api = dutyApi('https://local.test', token);
    const rounds = new Map<string, number>();
    vi.stubGlobal('fetch', async (input: URL, init: RequestInit) => {
      if (input.origin !== 'https://local.test') throw new Error('Unexpected network request');
      if (input.pathname === '/api/duty/decisions') {
        const {
          item: { ref },
        } = JSON.parse(String(init.body));
        rounds.set(ref, (rounds.get(ref) ?? 0) + 1);
      }
      return app.request(input.href, init, env);
    });
    const url = (slug: string) => 'https://vendor.example/' + slug;
    const evidence = (slug: string) => ({ ...displayOffer().evidence, url: url(slug) });
    const original = await f.seed('original', 'live', { evidence: evidence('original') });
    const changed = await f.seed('changed', 'live', { evidence: evidence('changed') });
    const offline = await f.seed('offline', 'live', { evidence: evidence('offline') });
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
      { ...terms(), benefitPools: [] },
      {
        id: 'vendor-fresh',
        evidence: evidence('fresh'),
        title: '应用试用赠额',
        valueText: '移动客户端首次开通可获 30 美元',
        models: [],
      },
    );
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
          a.differs = vendor!.entries.map((e) => ({ entryId: e.id, aspect: 'claim', why: '应用与 API 的额度独立' }));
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
      stats: { seen: 3, checked: 3, unreadable: 1, changed: 1, asked: 2, waiting: 1, done: 1, left: 0, refused: 0 },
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
          state: 'asked',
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
  } finally {
    vi.unstubAllGlobals();
    f.sqlite.close();
  }
});
