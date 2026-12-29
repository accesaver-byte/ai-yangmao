import { expect, it } from 'vitest';
import { auditFixture } from './fixtures/identity/audit';
import { displayOffer } from './fixtures/identity/offer';
import { captureLocalSnapshot, buildBackfillPlan, applyBackfillPage } from '../scripts/identity/backfill';
import { modelPatch, readCatalog, targets, signature, type Observation } from '../src/shared/free-models';
import { reconcile as observe, finishModels } from '../src/worker/free-models';
import { listAutoTermUpdates } from '../src/worker/identity/auto-update';
import { noticeAlarms } from '../src/worker/notice-alarms';
import { work } from '../src/worker/duty/work';
import type { Env } from '../src/worker';

import { withIdentityQueryBudget } from '../src/worker/identity/budget';
async function reconcile(db: D1Database, obs: Observation, clock: Date) {
  const result = await observe(withIdentityQueryBudget(db), obs, clock);
  return typeof result === 'string' ? result : finishModels(withIdentityQueryBudget(db), result.resume);
}
const at = (hours: number) => new Date(Date.parse('2026-12-28T00:00:00Z') + hours * 3600000);
const feed = (...names: string[]): Observation => ({
  provider: 'opencode',
  rows: names.map((name) => ({
    id: name,
    name,
    cost: { text: { input: { price: 0, cache: { read: 0 } }, output: { price: 0 } } },
  })),
});
const copy = {
  models: ['Beta', 'Gamma', 'Alpha'],
  title: '可用 3 个限时免费模型',
  valueText: '3 个模型：Alpha、Beta、Gamma。每天 3 次，3 月截止。',
};
const context = {
  environment: 'synthetic' as const,
  sourceDatabaseId: 'models',
  sourceCodeSha: 'd'.repeat(40),
  approvedBy: 'fixture-admin',
};
async function setup(valueText = copy.valueText, provider: 'opencode' | 'vercel' = 'opencode') {
  const f = auditFixture();
  f.sqlite
    .exec(`INSERT INTO platforms(id,name,type,status,site) VALUES('${provider}','Test','lab','approved','https://vendor.example');
    UPDATE sources SET platform_id='${provider}' WHERE id='vendor-source'`);
  const offer = {
    ...displayOffer(),
    ...copy,
    valueText,
    id: targets.opencode,
    platformId: provider,
    type: 'standing',
    endKind: 'standing',
  };
  const r = await f.call('ingest/offers', [offer], false, { IDENTITY_MODE: 'off' });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  f.sqlite.exec("UPDATE offers SET review_state='approved'");
  const plan = await buildBackfillPlan(await captureLocalSnapshot(f.db, context));
  await applyBackfillPage(f.db, plan, {
    environment: 'synthetic',
    approvedPlanHash: plan.planHash,
    actor: 'fixture-admin',
  });
  return { ...f, read: () => f.sqlite.prepare('select * from offers').get()! };
}
it('uses explicit price fields including nested cache prices, never name suffixes', () => {
  expect(
    readCatalog({
      provider: 'opencode',
      rows: [
        ...feed('Big Pickle').rows!,
        { id: 'x', name: 'X Free', cost: { input: 0, output: 0, cache: { read: 1 } } },
        { id: 'y', name: 'Y Free', cost: {} },
      ],
    }).models,
  ).toEqual(['Big Pickle']);
  const rows = ['~v/a:free', 'kilo-auto/free', 'openrouter/free', 'v/glm:free', 'v/x'].map((id, i) => ({
    id,
    name: i === 3 ? 'Z.ai: GLM 5.3 (free)' : 'Model ' + i,
    isFree: true,
  }));
  expect(readCatalog({ provider: 'openrouter', rows }).models).toEqual(['GLM-5.3']);
  expect(readCatalog({ provider: 'kilo', rows }).models).toEqual(['GLM-5.3', 'Model 4']);
  expect(signature(['Flint v1.1 Free', 'Flint 1.1', 'GLM 5.3'])).toBe(signature(['GLM-5.3', 'Flint 1.1']));
});
it('handles additions, removals and renames without rewriting quotas, dates or ambiguous lists', () => {
  const entry = { ...copy, id: 'a', platformId: 'kilo' };
  expect(modelPatch(entry, ['Gamma', 'Alpha', 'Beta']).fields).toEqual({});
  expect(modelPatch(entry, ['Alpha', 'Beta', 'Delta'])).toMatchObject({ added: ['Delta'], removed: ['Gamma'] });
  expect(modelPatch(entry, ['Alpha', 'Beta']).fields).toEqual({
    models: ['Alpha', 'Beta'],
    title: '可用 2 个限时免费模型',
    valueText: '2 个模型：Alpha、Beta。每天 3 次，3 月截止。',
  });
  expect(modelPatch({ ...entry, valueText: 'Alpha、Beta 等' }, ['Alpha', 'Beta'])).toMatchObject({
    rewrite: true,
    fields: { models: ['Alpha', 'Beta'] },
  });
});
it('publishes only after five hours, audits atomically, supports undo and respects it', async () => {
  const f = await setup();
  try {
    const original = f.read(),
      obs = feed(...copy.models, 'Delta');
    expect(await reconcile(f.db, obs, at(0))).toBe('pending');
    expect(await reconcile(f.db, obs, at(4))).toBe('pending');
    expect(f.read()).toEqual(original);
    expect(await reconcile(f.db, feed('Delta', ...copy.models), at(5))).toBe('applied');
    expect(f.read()).toEqual({
      ...original,
      models: '["Alpha","Beta","Delta","Gamma"]',
      title: '可用 4 个限时免费模型',
      value_text: '4 个模型：Alpha、Beta、Delta、Gamma。每天 3 次，3 月截止。',
      updated_at: expect.any(String),
    });
    const [row] = await listAutoTermUpdates(f.db);
    expect(row.kinds).toEqual(['free_models']);
    expect(
      f.sqlite
        .prepare("select actor from review_decisions where action='approve' order by created_at desc limit 1")
        .get()?.actor,
    ).toBe('policy:free-model-sync-v1');
    const url = 'admin/screening/spot-check/updates/' + row.id + '/undo';
    expect((await f.call(url, {}, true)).body).toHaveProperty('resume');
    expect((await f.call(url, {}, true)).body).toEqual({ undone: true });
    expect(f.read()).toEqual({ ...original, updated_at: expect.any(String) });
    await reconcile(f.db, obs, at(11));
    expect(await reconcile(f.db, obs, at(17))).toBe('blocked');
    expect(f.read().models).toEqual(original.models);
    const changed = feed('Alpha', 'Beta', 'Other');
    await reconcile(f.db, changed, at(23));
    expect(await reconcile(f.db, changed, at(29))).toBe('applied');
  } finally {
    f.sqlite.close();
  }
});
it('interrupts confirmation on errors, empty lists and a 50% drop, alerts only after 48 hours', async () => {
  const f = await setup();
  try {
    const obs = feed(...copy.models, 'Delta'),
      original = f.read();
    await reconcile(f.db, obs, at(0));
    expect(await reconcile(f.db, feed('Alpha', 'Beta'), at(6))).toBe('pending');
    expect(await reconcile(f.db, feed(), at(12))).toContain('为空');
    expect(await reconcile(f.db, { provider: 'opencode', rows: null }, at(18))).toContain('错误');
    const alarms = async (h: number) => (await noticeAlarms({ DB: f.db } as Env, at(h))).alarms.map((a) => a.key);
    expect(await alarms(59)).not.toContain('free_models_opencode');
    expect(await alarms(60)).toContain('free_models_opencode');
    expect(await reconcile(f.db, obs, at(61))).toBe('pending');
    expect(await alarms(62)).not.toContain('free_models_opencode');
    expect(f.read()).toEqual(original);
  } finally {
    f.sqlite.close();
  }
});
it('routes unmatched prose to duty and never overwrites a subsequent manual list change', async () => {
  const f = await setup('3 个模型：Alpha、Beta 等');
  try {
    const obs = feed('Alpha', 'Beta');
    await reconcile(f.db, obs, at(0));
    expect(await reconcile(f.db, obs, at(6))).toBe('applied');
    expect(f.read()).toMatchObject({
      models: '["Alpha","Beta"]',
      title: copy.title,
      value_text: '3 个模型：Alpha、Beta 等',
    });
    expect((await work(f.db, 'offer'))[0].item.modelReview).toContain('重写');
    f.sqlite.exec(`update offers set models='["Manual"]'`);
    await reconcile(f.db, obs, at(12));
    expect(await reconcile(f.db, obs, at(18))).toBe('blocked');
  } finally {
    f.sqlite.close();
  }
});
it('abandons a stale business revision', async () => {
  const f = await setup();
  try {
    const obs = feed('Alpha', 'Beta'),
      before = f.read();
    await reconcile(f.db, obs, at(0));
    f.inject((sql) => {
      if (sql.includes('INSERT INTO free_model_sync'))
        f.sqlite.exec('UPDATE benefit_entities SET business_revision=business_revision+1');
    });
    expect(await reconcile(f.db, obs, at(6))).toBe('conflict');
    expect(f.read()).toEqual(before);
  } finally {
    f.sqlite.close();
  }
});
it('Vercel sends explicit price increases to duty and creates only one manual lead per new model', async () => {
  const f = await setup('现行免费模型', 'vercel');
  try {
    const obs: Observation = {
      provider: 'vercel',
      rows: [
        { id: 'v/alpha', name: 'Alpha', pricing: { input: '0', output: '1' } },
        { id: 'v/beta', name: 'Beta', pricing: { input: '0' } },
        { id: 'v/delta', name: 'Delta', pricing: { input: '0', output: 0 } },
      ],
    };
    const before = f.read();
    for (const h of [0, 6, 12]) await reconcile(f.db, obs, at(h));
    expect(f.read()).toEqual(before);
    expect((await work(f.db, 'offer'))[0].item.modelReview).toContain('收费');
    expect((await work(f.db, 'lead')).map((x) => x.item.sourceUrl)).toEqual([
      'https://vercel.com/ai-gateway/models/v/delta',
    ]);
  } finally {
    f.sqlite.close();
  }
});
it('keeps the catalog and approval phases within the production query budget and checks the switch', async () => {
  const f = await setup();
  try {
    const obs = feed('Alpha', 'Gamma'),
      path = 'ingest/free-models';
    expect((await f.call(path, obs, false, { FREE_MODEL_SYNC: 'off' })).body.status).toBe('disabled');
    expect((await f.call(path, obs)).body.status).toBe('pending');
    f.sqlite.exec("update free_model_sync set first_seen='2020-01-01T00:00:00Z'");
    const {
      body: { resume },
    } = await f.call(path, obs);
    expect(resume).toBeTruthy();
    expect((await f.call(path + '/' + resume, {}, false, { FREE_MODEL_SYNC: 'off' })).body.status).toBe('disabled');
    expect((await f.call(path + '/' + resume, {})).body.status).toBe('applied');
    expect(f.read().models).toBe('["Alpha","Gamma"]');
  } finally {
    f.sqlite.close();
  }
});
it('refuses an intervening revision between staging and approval', async () => {
  const f = await setup();
  try {
    const obs = feed('Alpha', 'Gamma'),
      before = f.read();
    await observe(f.db, obs, at(0));
    const result = await observe(f.db, obs, at(6));
    if (typeof result === 'string') throw Error(result);
    f.sqlite.exec('update benefit_entities set business_revision=business_revision+1');
    await expect(finishModels(f.db, result.resume)).rejects.toThrow();
    expect(f.read()).toEqual(before);
    expect(await listAutoTermUpdates(f.db)).toEqual([]);
  } finally {
    f.sqlite.close();
  }
});

it('restarts the 48-hour drop window on a different set and adopts a matching manual baseline immediately', async () => {
  const f = await setup();
  try {
    const count = () => f.sqlite.prepare('select last_count from free_model_sync').get()?.last_count;
    const reduced = feed('Alpha', 'Gamma');
    await reconcile(f.db, feed(...copy.models, 'Delta'), at(0));
    expect(await reconcile(f.db, feed('Alpha', 'Beta'), at(6))).toBe('pending');
    expect(await reconcile(f.db, reduced, at(48))).toBe('pending');
    expect(await reconcile(f.db, reduced, at(95))).toBe('pending');
    expect(count()).toBe(4);
    const { alarms } = await noticeAlarms({ DB: f.db } as Env, at(96));
    expect(alarms.map((a) => a.key)).not.toContain('free_models_opencode');
    expect(await reconcile(f.db, feed('Gamma', 'Alpha'), at(96))).toBe('applied');
    expect(count()).toBe(2);
    expect(f.read().models).toBe('["Alpha","Gamma"]');
    expect(await listAutoTermUpdates(f.db)).toHaveLength(1);
    await reconcile(f.db, feed('Alpha'), at(102));
    f.sqlite.exec(`update offers set models='["Alpha"]'`);
    expect(await reconcile(f.db, feed('Alpha'), at(108))).toBe('unchanged');
    expect(count()).toBe(1);
    expect(await listAutoTermUpdates(f.db)).toHaveLength(1);
  } finally {
    f.sqlite.close();
  }
});
