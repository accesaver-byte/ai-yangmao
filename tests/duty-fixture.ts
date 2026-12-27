import { expect } from 'vitest';
import { auditFixture, auditTerms } from './fixtures/identity/audit';
import { IdentityService } from '../src/worker/identity/service';
import { unknownIdentityTerms } from '../src/worker/identity/adapters';
import worker from '../src/worker/index';
export const token = 'd'.repeat(40),
  admin = 'a'.repeat(40),
  reviewer = 'r'.repeat(40);
export function fixture() {
  const f = auditFixture(),
    service = new IdentityService(f.db);
  async function call(path: string, body?: unknown, key = token) {
    let count = 0;
    f.inject(() => count++);
    const r = await worker.fetch(
      new Request('https://local.test/api/' + (path.startsWith('admin/') ? '' : 'duty/') + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      { DB: f.db, DUTY_TOKEN: token, ADMIN_TOKEN: admin, REVIEWER_TOKENS: 'rev:' + reviewer, IDENTITY_MODE: 'enforce' } as any,
      {} as any,
    );
    f.inject();
    expect(count).toBeLessThanOrEqual(50);
    return { status: r.status, body: (await r.json()) as any, count };
  }
  async function seed(id: string, state = 'identity', patch = {}, shape: 'v1' | 'v2' | 'legacy' = 'v1') {
    const text = id + ' Campaign lifecycle grants 10 USD.';
    const unknown = unknownIdentityTerms();
    const known = auditTerms(id);
    const c = await f.candidate(
      id,
      await f.observation(id, text),
      text,
      state === 'identity'
        ? shape === 'v2'
          ? { ...unknown, schemaVersion: 'terms-v2', membership: { state: 'unknown' } }
          : unknown
        : { ...unknown, issuerProductId: known.issuerProductId, mechanism: known.mechanism },
      { id: 'vendor-' + id, ...patch },
    );
    const r = await service.resolveCandidate(c.candidateId, id);
    if (state === 'live' || state === 'rejected')
      await service.decideTask(r.taskId!, {
        requestId: 'publish-' + id,
        expectedRevision: 0,
        action: state === 'live' ? 'approve' : 'reject',
        reason: '测试数据',
        reasonCode: 'other',
        actor: 'owner',
        role: 'admin',
      });
    if (state === 'live' && shape === 'legacy')
      f.sqlite
        .prepare('update benefit_versions set facts_json=?,terms_hash=? where id=?')
        .run(JSON.stringify(unknown), await hashTerms(unknown), r.versionId!);
    return r;
  }
  return { ...f, call, seed, service };
}
import { ASPECTS } from '../src/shared/duty';
import { hashTerms, sha256 } from '../src/shared/identity/normalize';
export const url = 'https://vendor.example/rewards',
  quote = 'Campaign grants 10 USD, model-v1 Alpha Beta Gamma Delta Claude Haiku MiniMax-M2.5 for new accounts.';
export async function request(f: ReturnType<typeof fixture>, kind = 'card', patch: any = {}, address = url) {
  const item = (await f.call('work?kind=' + kind)).body.items[0];
  const aspects = Object.fromEntries(ASPECTS.map((k) => [k, { state: 'same', now: null, quote: null }]));
  const answer = {
    ref: item.ref,
    verdict: 'park',
    entryId: null,
    aspects,
    fields: null,
    membership: null,
    officialUrl: address,
    snippets: [quote, 'fabricated text'],
    differs: [],
    explained: [],
    rejectCategory: null,
    reason: '核实官方条款',
    ...patch,
  };
  return {
    runId: 'run',
    item: { ref: item.ref, revision: item.revision },
    answer,
    pages: [
      {
        sourceText: quote,
        sourceFetch: {
          originalUrl: address,
          finalUrl: address,
          fetchedUrl: address,
          method: 'direct',
          sourceVerified: true,
          truncated: false,
          contentHash: await sha256(quote),
        },
      },
    ],
  };
}
export async function submit(f: ReturnType<typeof fixture>, input: unknown) {
  for (let i = 0; i < 3; i++) {
    const r = await f.call('decisions', input);
    if (!r.body.more) return r.body;
  }
  throw Error('too many rounds');
}
export const models = ['model-v1', 'Alpha', 'Beta', 'Gamma', 'Delta', 'Claude Haiku', 'MiniMax-M2.5'];
export async function kiro(f: ReturnType<typeof fixture>, kind = 'card') {
  const old = await f.seed('live', 'live', { models: models.slice(0, 5) });
  if (kind === 'card') await f.seed('candidate', 'identity', { models });
  const r = await request(f, kind, { entryId: old.canonicalOfferId, verdict: 'update' });
  r.answer.aspects.models = { state: 'changed', now: '7', quote };
  r.answer.fields = Object.fromEntries(
    Object.keys((await f.call('vendors/vendor')).body.entries[0].terms).map((k) => [k, k === 'models' ? models : null]),
  );
  return r;
}
export async function listing(f: ReturnType<typeof fixture>) {
  await f.seed('draft', 'initial');
  return request(f, 'card', { verdict: 'new', fields: (await f.call('work?kind=card')).body.items[0].terms });
}
