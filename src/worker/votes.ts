import { Hono } from 'hono';
import { z } from 'zod';
import { isClaimable, liveStatus, type OfferTiming } from '../shared/lifecycle';
import { communityBodyLimit, communityGuard, currentUser, networkKey, rate } from './community';
import { canonicalOfferPredicate, resolveCanonicalOffer } from './identity/canonical';
import { IdentityError } from './identity/store';
import type { Env } from './index';

const day = 86400_000;
const input = z.strictObject({ vote: z.enum(['ok', 'bad']).nullable() });
const reason = '2 位访客反映已失效，请重点核对现在还能不能领';
const timing = `offers.type, offers.claim_start claimStart, offers.claim_end claimEnd, offers.end_kind endKind,
  offers.source_tz sourceTz, offers.withdrawn_at withdrawnAt, offers.review_state reviewState,
  coalesce(json_extract(offers.evidence,'$.landsBy'),json_extract(offers.evidence,'$.upcoming.by')) comingBy,
  json_extract(offers.evidence,'$.upcoming.announcedAt') announcedAt`;
type Timing = OfferTiming & { comingBy: string | null; announcedAt: string | null };
function canVote(row: Timing) {
  // Same announcement window as statusOf in the site, including undated previews.
  const by = row.comingBy ? Date.parse(row.comingBy) : Date.parse(row.announcedAt ?? '') + 14 * day;
  return !(by > Date.now()) && isClaimable(liveStatus(row));
}
const visible = `offers.review_state='approved' AND p.status='approved' AND ${canonicalOfferPredicate}`;
const decided = "state IN ('done','asked','waiting')";
const cutoff = () => new Date(Date.now() - 30 * day).toISOString();

async function target(db: D1Database, ref: string) {
  try {
    const { offerId } = await resolveCanonicalOffer(db, ref);
    const row = await db
      .prepare(
        `SELECT offers.id,offers.updated_at,${timing} FROM offers JOIN platforms p ON p.id=offers.platform_id
      WHERE offers.id=? AND ${visible}`,
      )
      .bind(offerId)
      .first<Timing & { id: string; updated_at: string }>();
    return row && canVote(row) ? row : null;
  } catch (error) {
    if (error instanceof IdentityError && error.status === 404) return null;
    throw error;
  }
}

// One indexed lookup of the last completed judgment per offer. A reservation, deferral or undo
// cannot erase visitor reports. Keep the review status visible even if all votes have aged out.
async function totals(db: D1Database, id?: string, user?: number) {
  const ids = id
    ? 'SELECT ?2'
    : `SELECT offer_id FROM offer_votes INDEXED BY votes_recent WHERE cast_at>?1
    UNION SELECT offer_id FROM duty_checks WHERE kind='votes' AND requested_at>?1`;
  const sql = `WITH ids(id) AS (${ids})
    SELECT offers.id, ${timing}, count(CASE WHEN v.vote='ok' THEN 1 END) ok,
      count(CASE WHEN v.vote='bad' THEN 1 END) bad,
      ${id ? 'max(CASE WHEN v.anonymous_id=?3 THEN v.vote END) vote,' : ''}
      c.requested_at>coalesce(d.created_at,'') pending,
      CASE WHEN d.verdict='same' AND d.created_at>=c.requested_at AND d.created_at>?1 THEN d.created_at END checkedAt
    FROM ids JOIN offers ON offers.id=ids.id JOIN platforms p ON p.id=offers.platform_id
    LEFT JOIN duty_checks c ON c.offer_id=ids.id AND c.kind='votes'
    LEFT JOIN duty_decisions d ON d.rowid=(SELECT rowid FROM duty_decisions
      WHERE ref='offer:'||ids.id AND ${decided} ORDER BY created_at DESC,rowid DESC LIMIT 1)
    LEFT JOIN offer_votes v ON v.offer_id=ids.id AND v.cast_at>max(?1,coalesce(d.created_at,''))
    WHERE ${visible} GROUP BY ids.id`;
  const rows = await db
    .prepare(sql)
    .bind(cutoff(), ...(id ? [id, user ?? null] : []))
    .all<
      Timing & {
        id: string;
        ok: number;
        bad: number;
        vote: string | null;
        pending: number;
        checkedAt: string | null;
      }
    >();
  return rows.results.filter(canVote).map((r) => ({
    id: r.id,
    ok: r.ok,
    bad: r.bad,
    pending: !!r.pending,
    checkedAt: r.checkedAt,
    ...(id ? { vote: r.vote } : {}),
  }));
}

export async function voteCheckCounts(db: D1Database) {
  const rows = await db
    .prepare(
      `SELECT ${timing}, c.offer_id,c.parks FROM vote_check_queue c
    JOIN offers ON offers.id=c.offer_id JOIN platforms p ON p.id=offers.platform_id
    WHERE ${visible}`,
    )
    .all<Timing & { offer_id: string; parks: number }>();
  const current = rows.results.filter(canVote);
  const held = current.filter((r) => r.parks >= 3).map((r) => 'offer:' + r.offer_id);
  return { queued: current.length - held.length, held };
}

export const voteRoutes = new Hono<{ Bindings: Env }>();
voteRoutes.get('/votes', async (c) => {
  const rows = await totals(c.env.DB);
  c.header('Cache-Control', 'public, max-age=60, s-maxage=60');
  return c.json({
    votes: Object.fromEntries(
      rows.filter((r) => r.ok || r.bad || r.pending || r.checkedAt).map(({ id, ...v }) => [id, v]),
    ),
  });
});
voteRoutes.get('/offers/:ref/vote', async (c) => {
  c.header('Cache-Control', 'no-store');
  const offer = await target(c.env.DB, c.req.param('ref'));
  if (!offer) return c.json({ error: '当前不可投票' }, 404);
  const user = await currentUser(c);
  const [result] = await totals(c.env.DB, offer.id, user?.id);
  return result ? c.json(result) : c.json({ error: '当前不可投票' }, 409);
});
voteRoutes.post('/offers/:ref/vote', communityGuard, communityBodyLimit, async (c) => {
  const body = input.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: '投票选项无效' }, 400);
  const user = await currentUser(c);
  if (!user) return c.json({ error: '请刷新后再投票' }, 401);
  const db = c.env.DB,
    offer = await target(db, c.req.param('ref'));
  if (!offer) return c.json({ error: '当前不可投票' }, 404);
  const ip = await networkKey(c);
  const limited = (await rate(c, 'vote-user:' + user.id, 30, day)) ?? (await rate(c, 'vote-network:' + ip, 60, day));
  if (limited) return limited;
  const { id } = offer,
    { vote } = body.data,
    now = new Date().toISOString();
  const guard = `SELECT offers.id FROM offers JOIN platforms p ON p.id=offers.platform_id
    WHERE offers.id=?1 AND offers.updated_at=?2 AND ${visible}`;
  const write =
    vote === null
      ? db
          .prepare(`DELETE FROM offer_votes WHERE offer_id=?1 AND anonymous_id=?3 AND EXISTS(${guard})`)
          .bind(id, offer.updated_at, user.id)
      : db
          .prepare(
            `INSERT INTO offer_votes(offer_id,anonymous_id,vote,network_hash,cast_at)
        SELECT ?1,?3,?4,?5,?6 WHERE EXISTS(${guard})
        ON CONFLICT(offer_id,anonymous_id) DO UPDATE SET vote=excluded.vote,network_hash=excluded.network_hash,cast_at=excluded.cast_at`,
          )
          .bind(id, offer.updated_at, user.id, vote, ip, now);
  const statements = [write];
  // Serialize the threshold check with the upsert. Further reports do not move the queue timestamp.
  if (vote === 'bad')
    statements.push(
      db
        .prepare(
          `INSERT INTO duty_checks(offer_id,kind,reason,requested_at,fingerprint)
    SELECT ?1,'votes',?4,?5,'votes' WHERE EXISTS(${guard}) AND
      (SELECT count(*) FROM (SELECT DISTINCT network_hash FROM offer_votes WHERE offer_id=?1 AND vote='bad'
        AND cast_at>max(?3,coalesce((SELECT max(created_at) FROM duty_decisions WHERE ref='offer:'||?1 AND ${decided}),'')) LIMIT 2))=2
    ON CONFLICT(offer_id,kind) DO UPDATE SET requested_at=excluded.requested_at
    WHERE NOT EXISTS(SELECT 1 FROM pending_duty_checks WHERE offer_id=?1 AND kind='votes')`,
        )
        .bind(id, offer.updated_at, cutoff(), reason, now),
    );
  const [saved] = await db.batch(statements);
  if (vote !== null && !saved.meta.changes) return c.json({ error: '条目已变化，请刷新' }, 409);
  const [result] = await totals(db, id, user.id);
  return result ? c.json(result) : c.json({ error: '当前不可投票' }, 409);
});
