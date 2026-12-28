import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/d1';
import { leads } from '../../db/schema';
import { withMembershipFacts } from '../../shared/identity/membership';
import type { SourceFetch } from '../../shared/identity/fetch-evidence';
import { leadReviewVersion } from '../../shared/lead-review';
import type { OfferIn } from '../../shared/ingest';
import { terms } from '../fast-track';
import { IdentityError, IdentityStore } from '../identity/store';
import { requireIdentityReady } from '../identity/adapters';

export async function recordLead(
  db: D1Database,
  requestId: string,
  leadId: number,
  offer: OfferIn,
  text: string,
  proof: SourceFetch,
) {
  const quotes = Object.entries(offer.evidence.excerpts).flatMap(([id, quote]) => {
    if (!quote) return [];
    const start = text.indexOf(quote);
    return start < 0 ? [] : [{ id, start, end: start + quote.length, quote }];
  });
  const benefit = quotes.find((q) => q.id === 'benefit');
  if (!benefit || proof.truncated) throw new IdentityError(400, 'missing benefit span');
  await requireIdentityReady(db, offer.platformId);
  const store = new IdentityStore(db);
  const observation = await store.recordObservation({
    requestId,
    originalUrl: proof.originalUrl,
    finalUrl: proof.finalUrl,
    text,
    fetchEvidence: proof,
    issuerProductId: offer.platformId,
    observedAt: offer.evidence.capturedAt,
    fetchKind: 'direct',
  });
  const base = terms(offer.platformId, offer.type);
  const facts = offer.membershipRequirement ? withMembershipFacts(base, offer.membershipRequirement, ['benefit']) : base;
  const { start, end, quote } = benefit;
  const [receipt] = await store.recordCandidates({
    requestId,
    observationId: observation.observationId,
    sourceFetchId: observation.fetchId,
    extractionVersion: 'duty-lead-v1',
    extractionComplete: true,
    leadIds: [leadId],
    candidates: [
      { inputId: offer.id, span: { start, end, quote }, quotes, facts, rawCandidate: JSON.parse(JSON.stringify(offer)) },
    ],
  });
  if (!receipt || receipt.reasonCodes.some((c) => c !== 'shadow_pending_resolution'))
    throw new IdentityError(409, 'candidate conflict');
  return receipt.candidateId;
}

export async function checkListingLead(db: D1Database, leadId: number, revision: string, jobId: string) {
  const l = await drizzle(db).select().from(leads).where(eq(leads.id, leadId)).get();
  if (l?.status === 'linked' && l.resolution?.jobId === jobId) return l;
  if (!l || l.status !== 'reviewing' || leadReviewVersion(l) !== revision) throw new IdentityError(409, 'lead changed');
  return l;
}
export async function linkListing(db: D1Database, l: typeof leads.$inferSelect, jobId: string, offerId: string) {
  if (l.status === 'linked' && l.offerId === offerId) return;
  const resolution = {
    ...l.resolution,
    status: 'linked',
    jobId,
    reason: '值班编辑已核实新福利',
    checkedAt: new Date().toISOString(),
    offerIds: [offerId],
    originOfferIds: [offerId],
  };
  const linked = await db
    .prepare(
      `update leads set status='linked',offer_id=?,resolution=? where id=? and status='reviewing'
    and json(resolution)=json(?) and title is ? and raw is ? and url=?`,
    )
    .bind(offerId, JSON.stringify(resolution), l.id, JSON.stringify(l.resolution), l.title, l.raw, l.url)
    .run();
  if (!linked.meta.changes) throw new IdentityError(409, 'lead changed');
}
