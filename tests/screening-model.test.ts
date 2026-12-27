import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Calibration } from '../src/shared/screening/types';

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.resetModules(); });

const cal = (model: string): Calibration => ({ model, closeThreshold: 0.9, newThreshold: 0.9, sampleSize: 30, closePrecision: 0.99, wrongNewRate: 0, recurringFalseCloses: 0, status: 'active' });
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
const status = (code: number) => new Response('no', { status: code });

describe('screening model client', () => {
  it('falls through models and reports calibration of the model that answered', async () => {
    vi.stubEnv('SCREENING_PACE_MS', '0');
    vi.stubEnv('LLM_MIN_GAP_MS', '0');
    vi.stubEnv('OPENROUTER_API_KEY', 'fake');
    const responses = [status(429), json({ model: 'openrouter/auto-picked:free', choices: [{ message: { content: '{}' } }], usage: { total_tokens: 1, prompt_tokens: 1, completion_tokens: 0 } })];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/model-budget/reserve')) return json({ id: 1 });
      if (String(url).includes('/settle')) return json({ ok: true });
      return responses.shift() ?? status(500);
    }));
    const { callScreeningModel } = await import('../pipeline/screening/model');
    const r = await callScreeningModel({ system: 's', user: 'u', purpose: 'normal', deadlineAt: Date.now() + 6e4, calibrations: [cal('pinned/a:free')] });
    expect(r).toMatchObject({ model: 'openrouter/auto-picked:free', calibrated: false, paid: false });
  });
  it('uses the paid fallback for urgent and normal work, never backfill (Review Focus: quota exhausted with P0 waiting)', async () => {
    vi.stubEnv('SCREENING_PACE_MS', '0');
    vi.stubEnv('LLM_MIN_GAP_MS', '0');
    vi.stubEnv('OPENROUTER_API_KEY', 'fake');
    vi.stubEnv('SCREENING_PAID_MODEL', 'paid/model');
    vi.stubEnv('SCREENING_PAID_PRICE_IN', '1');
    vi.stubEnv('SCREENING_PAID_PRICE_OUT', '2');
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).includes('/model-budget/reserve')) return json({ id: 1 });
      if (String(url).includes('/settle')) return json({ ok: true });
      const model = JSON.parse(String(init?.body ?? '{}')).model;
      return model === 'paid/model' ? json({ model, choices: [{ message: { content: '{}' } }], usage: { total_tokens: 3, prompt_tokens: 1, completion_tokens: 2 } }) : status(429);
    }));
    const { callScreeningModel } = await import('../pipeline/screening/model');
    const { DeferError } = await import('../pipeline/llm');
    const base = { system: 's', user: 'u', deadlineAt: Date.now() + 6e4, calibrations: [cal('pinned/a:free')] };
    expect((await callScreeningModel({ ...base, purpose: 'normal' })).paid).toBe(true);
    await expect(callScreeningModel({ ...base, purpose: 'backfill' })).rejects.toBeInstanceOf(DeferError);
    expect((await callScreeningModel({ ...base, purpose: 'urgent' })).paid).toBe(true);
  });
});

function setup() {
  for (const [key, value] of Object.entries({ OPENROUTER_API_KEY: 'fake', SCREENING_PACE_MS: '0', LLM_MIN_GAP_MS: '0', SCREENING_MODELS: 'pin:free', SCREENING_PAID_MODEL: 'pin', SCREENING_PAID_PRICE_IN: '2.16', SCREENING_PAID_PRICE_OUT: '8.64', GEMINI_API_KEY: 'fake', API_BASE: 'https://mock.local' })) vi.stubEnv(key, value);
  return { system: 's', user: 'u', purpose: 'normal' as const, deadlineAt: Date.now() + 60000, calibrations: [cal('first:free')] };
}
const answer = (model: string, content = '{}') => json({ model, choices: [{ message: { content } }], usage: { total_tokens: 300, prompt_tokens: 200, completion_tokens: 100 } });

it.each([404, 429, 'timeout'])('orders fallbacks on %s', async failure => {
  const input = setup(), calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.includes('model-budget')) return json({ id: 1 });
    calls.push(body.model ?? 'gemini');
    if (body.model === 'openrouter/free') return answer('pin');
    if (failure === 'timeout') throw new DOMException('timeout', 'TimeoutError');
    return status(Number(failure));
  });
  const { callScreeningModel } = await import('../pipeline/screening/model');
  expect((await callScreeningModel(input)).routed).toBe(true);
  expect(calls).toEqual(['first:free', 'pin:free', 'pin', 'gemini', 'openrouter/free']);
});

it.each(['', '0', 'cap'])('continues after disabled or exhausted paid step %s', async value => {
  const input = setup();
  if (value !== 'cap') vi.stubEnv('SCREENING_PAID_PRICE_OUT', value);
  let reserved = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.includes('reserve') && body.costCny) {
      reserved++;
      expect(body.dailyCny).toBe(2);
      return Response.json({ quota: 'cost_exhausted' }, { status: 429 });
    }
    if (url.includes('model-budget')) return json({ id: 1 });
    expect(body.model).not.toBe('pin');
    return body.model ? status(404) : json({ candidates: [] });
  });
  const { callScreeningModel } = await import('../pipeline/screening/model');
  expect((await callScreeningModel(input)).model).toContain('gemini');
  expect(reserved).toBe(value === 'cap' ? 1 : 0);
});

it('retries invalid replies locally and breaks after three failed subjects', async () => {
  setup();
  const { screenSubject } = await import('../pipeline/screening/screener');
  const { snapshot, rec } = await import('./fixtures/screening');
  const { createModelRun } = await import('../pipeline/screening/model');
  const run = createModelRun(), calls: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.includes('model-budget')) return json({ id: 1 });
    const { model, messages } = JSON.parse(String(init.body));
    calls.push(model);
    if (model === 'down:free') return status(404);
    if (model === 'pin:free') return answer(model, messages[1].content.includes('上一次输出') ? '{}' : 'bad');
    expect(messages[1].content).not.toContain('上一次输出');
    return answer(model, JSON.stringify({ verdict: 'new_candidate', confidence: 0.9, evidenceQuote: '免费试用' }));
  });
  const memory = snapshot(Array.from({ length: 60 }, (_, i) => rec('offer:' + i, { platformId: 'vendor', title: 'AI 免费试用', valueText: '新用户可领取 100 积分' })), { calibrations: [cal('down:free')] });
  for (let i = 0; i < 4; i++) {
    const result = await screenSubject({ kind: 'lead', itemId: 'lead:' + i, origin: null, title: '免费试用', text: '新用户免费试用', platformIds: ['vendor'], url: '', truncated: false, discoveredAt: '2026-12-01', deterministicUrgency: { tier: 'P3', deadline: null, quote: null, signals: [] } }, memory, { purpose: 'normal', deadlineAt: Date.now() + 60000, run });
    expect(result.verdict.verdict).toBe('new_candidate');
  }
  expect(calls.filter(m => m === 'pin:free')).toHaveLength(6);
  expect(run.byModel['pin:free'].invalid).toBe(6);
  expect(run.byModel['down:free'].unavailable).toBe(3);
  expect(run.byModel.pin.ok).toBe(4);
  expect(run.byModel.pin.paidCny).toBeCloseTo(4 * 0.001296, 7);
});

it('books the ceiling on a paid timeout and continues to Gemini', async () => {
  const input = setup();
  let reserved = 0, settled = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.includes('reserve')) { reserved += body.costCny; return json({ id: 1 }); }
    if (url.includes('settle')) { settled += body.costCny; return json({ ok: true }); }
    if (body.model === 'pin') throw new DOMException('timeout', 'TimeoutError');
    return body.model ? status(404) : json({ candidates: [] });
  });
  const { callScreeningModel } = await import('../pipeline/screening/model');
  expect((await callScreeningModel(input)).model).toContain('gemini');
  expect(reserved).toBeGreaterThan(0);
  expect(settled).toBe(reserved);
});

it('posts a single retry for an exhausted chain and preserves random-route provenance', async () => {
  setup();
  vi.stubEnv('SCREENING_MODE', 'shadow');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('SCREENING_PAID_PRICE_IN', '');
  const { snapshot } = await import('./fixtures/screening');
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (String(url).includes('/memory')) return json({ ...snapshot([]), nextCursor: null });
    if (url.includes('/queue')) return json({ items: [{ retryOf: 'prior', itemId: 'lead:7', tier: 'P2', discoveredAt: '2026-12-01', subject: { kind: 'lead', leadId: 7, title: 't' } }] });
    if (url.includes('/verdicts')) posts.push(JSON.parse(String(init.body)));
    if (url.includes('openrouter.ai')) return answer('pin', 'bad');
    return json({ id: 1 });
  });
  const { runScreening } = await import('../pipeline/screening/run');
  const stats = await runScreening({ dry: false, deadlineAt: Date.now() + 60000 });
  expect(stats.byModel['openrouter/free'].invalid).toBe(2);
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ retryOf: 'prior', requestId: 'retry:prior', routed: true, model: 'pin', downgradeReasons: ['model_output_invalid'], verdict: { verdict: 'unsure' } });
});

it('counts a wholly unavailable retry without escalating a stale item or consuming a retry when the breaker skips it', async () => {
  setup();
  vi.stubEnv('SCREENING_MODE', 'shadow');
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('SCREENING_PAID_MODEL', '');
  const { snapshot } = await import('./fixtures/screening');
  const posts: unknown[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (String(url).includes('/memory')) return json({ ...snapshot([]), nextCursor: null });
    if (url.includes('/queue')) return json({ items: [1, 2, 3, 4].map(id => ({ retryOf: 'prior-' + id, itemId: 'lead:' + id, tier: 'P0', discoveredAt: '2026-12-01', subject: { kind: 'lead', leadId: id, title: 't' } })) });
    if (url.includes('/screening/')) posts.push(JSON.parse(String(init.body)));
    return url.includes('openrouter.ai') ? status(404) : json({ id: 1 });
  });
  const { runScreening } = await import('../pipeline/screening/run');
  const stats = await runScreening({ dry: false, deadlineAt: Date.now() + 60000 });
  expect(posts).toHaveLength(3);
  expect(posts[0]).toMatchObject({ retryOf: 'prior-1', model: 'unavailable', downgradeReasons: ['model_output_invalid', 'model_unavailable'] });
  expect(stats.deferred).toBe(1);
});

it('settles paid 402s at zero and reaches Gemini even after the paid breaker opens', async () => {
  const input = setup();
  const { callScreeningModel, createModelRun } = await import('../pipeline/screening/model');
  const run = createModelRun(), settlements: number[] = [];
  let paidCalls = 0;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    if (url.includes('/reserve')) return json({ id: body.costCny ? 2 : 1 });
    if (url.includes('/settle')) {
      if (url.endsWith('/2/settle')) settlements.push(body.costCny);
      return json({ ok: true });
    }
    if (body.model === 'pin') { paidCalls++; return status(402); }
    return body.model ? status(404) : json({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
  });
  for (let i = 0; i < 4; i++) expect((await callScreeningModel({ ...input, run })).text).toBe('ok');
  expect(paidCalls).toBe(3);
  expect(settlements).toEqual([0, 0, 0]);
  expect(run.byModel.pin).toEqual({ unavailable: 3, paidCny: 0, ok: 0, invalid: 0 });
});

it('disables reasoning for pinned, paid and free-router screening calls', async () => {
  const input = setup(), requests: unknown[] = [];
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.includes('model-budget')) return json({ id: 1 });
    const body = JSON.parse(String(init.body));
    requests.push(body);
    return body.model === 'openrouter/free' ? answer('routed-model') : status(429);
  });
  const { callScreeningModel } = await import('../pipeline/screening/model');
  await callScreeningModel(input);
  expect(requests).toEqual(['first:free', 'pin:free', 'pin', 'openrouter/free'].map(model => ({
    model, temperature: 0.1, max_tokens: 1024, reasoning: { effort: 'none' }, response_format: { type: 'json_object' },
    messages: [{ role: 'system', content: 's' }, { role: 'user', content: 'u' }],
  })));
});

it.each([true, false])('skips parseable length-limited answers immediately, fallback success %s', async succeeds => {
  const input = setup(), calls: string[] = [];
  vi.stubEnv('GEMINI_API_KEY', '');
  vi.stubEnv('SCREENING_PAID_MODEL', '');
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.includes('model-budget')) return json({ id: 1 });
    const { model } = JSON.parse(String(init.body));
    calls.push(model);
    if (succeeds && model === 'pin:free') return answer(model);
    return json({ model, choices: [{ finish_reason: 'length', message: { content: '{"verdict":"new_candidate"}' } }],
      usage: { total_tokens: 1100, prompt_tokens: 76, completion_tokens: 1024 } });
  });
  const { callScreeningModel, createModelRun } = await import('../pipeline/screening/model');
  const run = createModelRun();
  const result = await callScreeningModel({ ...input, run, retryNote: text => JSON.parse(text) && '' });
  expect(calls).toEqual(succeeds ? ['first:free', 'pin:free'] : ['first:free', 'pin:free', 'openrouter/free']);
  expect(run.byModel['first:free']).toMatchObject({ invalid: 1, ok: 0, unavailable: 0 });
  expect(result).toMatchObject(succeeds ? { model: 'pin:free', text: '{}' } : { routed: true, text: '', tokens: 1100 });
});
