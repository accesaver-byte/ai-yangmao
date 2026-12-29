import { expect, it } from 'vitest';
import { offerIn, collectedOfferIn } from '../src/shared/ingest';
import { liveStatus } from '../src/shared/lifecycle';
import { auditFixture } from './fixtures/identity/audit';
import { displayOffer } from './fixtures/identity/offer';

const dated = { ...displayOffer(), type: 'perk' as const, tags: ['reset' as const], claimEnd: '2026-11-23' };
it('uses explicit deadlines at collection and stored validation without changing standing or application rules', () => {
  for (const schema of [offerIn, collectedOfferIn]) {
    const result = schema.parse(dated);
    expect(result.endKind).toBe('date');
    expect(
      liveStatus({ ...result, reviewState: 'approved', lastVerifiedAt: null }, new Date('2026-11-24T12:00:00Z')),
    ).toBe('ended');
    expect(schema.parse(displayOffer()).endKind).toBe('unknown');
    for (const type of ['standing', 'apply']) {
      expect(schema.parse({ ...dated, type, endKind: 'standing' }).endKind).toBe('standing');
      expect(schema.safeParse({ ...dated, type }).success).toBe(false);
    }
  }
});
it('persists the corrected mode on intake, edits and approval of a legacy pending row', async () => {
  const f = auditFixture();
  try {
    const body = { ...displayOffer(), claimEnd: '2099-11-23' };
    const read = () => f.sqlite.prepare('select claim_end,end_kind,review_state from offers').get();
    expect((await f.call('ingest/offers', [body], false, { IDENTITY_MODE: 'off' })).status).toBe(200);
    expect(read()).toMatchObject({ end_kind: 'date', claim_end: body.claimEnd });
    f.sqlite.exec("update offers set end_kind='unknown',claim_end=null");
    const url = 'admin/offers/' + body.id;
    const edit = await f.call(url + '/edit', { fields: { claimEnd: '2099-12-25' } }, true);
    expect(edit.status, JSON.stringify(edit.body)).toBe(200);
    expect(read()).toMatchObject({ end_kind: 'date', claim_end: '2099-12-25' });
    f.sqlite.exec("update offers set end_kind='unknown'");
    const approved = await f.call(url + '/approve', {}, true);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(read()).toMatchObject({ end_kind: 'date', review_state: 'approved' });
  } finally {
    f.sqlite.close();
  }
});
