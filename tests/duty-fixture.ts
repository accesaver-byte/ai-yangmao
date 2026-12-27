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
  async function seed(id: string, state = 'identity', patch = {}) {
    const text = id + ' Campaign lifecycle grants 10 USD.';
    const c = await f.candidate(
      id,
      await f.observation(id, text),
      text,
      state === 'identity' ? unknownIdentityTerms() : auditTerms(id),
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
    return r;
  }
  return { ...f, call, seed, service };
}
