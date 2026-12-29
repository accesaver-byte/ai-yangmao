import { zonedTime } from '../../shared/lifecycle';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../index';
import { pages, vendor, vendors, work } from './work';
export const duty = new Hono<{ Bindings: Env }>();
export const caps = { new: 15, update: 15, close: 60 };
export const runId = z.string().min(1).max(100);
duty.use('*', async (c, next) => {
  c.header('Cache-Control', 'private, no-store');
  const key = c.env.DUTY_TOKEN;
  if (
    !key ||
    key.length < 32 ||
    key === c.env.ADMIN_TOKEN ||
    key === c.env.INGEST_TOKEN ||
    c.req.header('Authorization') !== 'Bearer ' + key
  )
    return c.json({ error: 'unauthorized' }, 401);
  try {
    await next();
  } catch (e) {
    if (e instanceof z.ZodError || e instanceof SyntaxError) return c.json({ error: 'invalid' }, 400);
    throw e;
  }
});
duty.post('/runs', async (c) => {
  const { runId: id, ifMissed } = z.object({ runId, ifMissed: z.boolean().optional() }).parse(await c.req.json());
  const now = new Date();
  let midnight: string | null = null;
  if (ifMissed) {
    const zone = 'America/New_York';
    const day = now.toLocaleDateString('sv-SE', { timeZone: zone });
    if (now < zonedTime(day, '08:00', zone)) return c.json({ error: 'not_needed' }, 409);
    midnight = zonedTime(day, '00:00', zone).toISOString();
  }
  // Check the daily limit and the lock in the same write, even if another run just finished.
  const needed = 'select count(*) < 3 and coalesce(max(ok),0)=0 as needed from duty_runs where started_at>=?';
  const result = await c.env.DB.prepare(
    `insert or ignore into duty_runs(id,started_at) select ?,?
     where not exists(select 1 from duty_runs where finished_at is null and started_at>?)
     and (? is null or (${needed}))`,
  )
    .bind(id, now.toISOString(), new Date(+now - 5400000).toISOString(), midnight, midnight)
    .run();
  if (!result.meta.changes) {
    if (midnight && !(await c.env.DB.prepare(needed).bind(midnight).first<number>('needed')))
      return c.json({ error: 'not_needed' }, 409);
    return c.json({ error: 'busy' }, 409);
  }
  await refreshOutcomes(c.env.DB);
  const stage = await dutyStage(c.env.DB);
  await c.env.DB.prepare('update duty_runs set stats_json=? where id=?').bind(JSON.stringify({ stage }), id).run();
  return c.json({ stage, caps });
});
duty.get('/vendors', async (c) => c.json({ platforms: await vendors(c.env.DB) }));
duty.get('/vendors/:id', async (c) => {
  const v = await vendor(c.env.DB, c.req.param('id'), c.req.query('history') === 'all');
  return v ? c.json(v) : c.json({ error: 'missing' }, 404);
});
duty.get('/work', async (c) => {
  const kind = z.enum(['card', 'lead', 'offer']).parse(c.req.query('kind')),
    limit = { card: 20, lead: 50, offer: 100 }[kind];
  const rows = (await work(c.env.DB, kind))
    .map((x) => x.item)
    .filter((i) => i.ref > (c.req.query('cursor') ?? ''))
    .sort((a, b) => (a.ref < b.ref ? -1 : 1));
  return c.json({ items: rows.slice(0, limit), nextCursor: rows.length > limit ? rows[limit - 1].ref : null });
});
duty.post('/pages', async (c) => {
  const { checks } = z
    .object({
      checks: z
        .array(
          z.object({
            offerId: z.string(),
            url: z.url(),
            state: z.enum(['same', 'unreadable']),
            snippets: z.array(z.string().max(2000)).max(10).optional(),
          }),
        )
        .max(50),
    })
    .parse(await c.req.json());
  await pages(c.env.DB, checks);
  return c.json({ ok: true });
});
duty.post('/runs/:id/finish', async (c) => {
  const { ok, stats, note } = z
    .object({
      ok: z.boolean(),
      stats: z.record(
        z.enum([
          'seen',
          'checked',
          'changed',
          'unreadable',
          'calls',
          'done',
          'waiting',
          'asked',
          'parked',
          'refused',
          'dropped',
          'left',
        ]),
        z.int().nonnegative(),
      ),
      note: z.string().max(500).nullable(),
    })
    .parse(await c.req.json());
  const r = await c.env.DB.prepare(
    'update duty_runs set finished_at=?,ok=?,stats_json=json_patch(stats_json,?),note=? where id=? and finished_at is null',
  )
    .bind(new Date().toISOString(), Number(ok), JSON.stringify(stats), note, c.req.param('id'))
    .run();
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: 'missing' }, 409);
});
import { decide, submission } from './decide';
duty.post('/decisions', async (c) => {
  const input = submission.safeParse(await c.req.json());
  return c.json(input.success ? await decide(c.env.DB, input.data) : { state: 'refused', problems: ['invalid_answer'] });
});

import { dutyStage, refreshOutcomes } from './stage';
import { settle } from './settle';
duty.post('/settle', async (c) => c.json(await settle(c.env.DB, z.object({ runId }).parse(await c.req.json()).runId)));

import { updatePromos } from './promo';
import { receiveLeads } from './receive-leads';
import { updateScout, scoutInfo } from './scout';
duty.get('/scout', async (c) => c.json(await scoutInfo(c.env.DB)));
for (const [path, handle] of [
  ['/scout', updateScout],
  ['/scout/promo',updatePromos],
  ['/leads', receiveLeads],
] as const) {
  duty.post(path, async (c) => {
    try {
      return c.json(await handle(c.env.DB, await c.req.json()));
    } catch (e) {
      if (e instanceof z.ZodError || e instanceof SyntaxError) return c.json({ error: 'invalid' }, 400);
      throw e;
    }
  });
}
