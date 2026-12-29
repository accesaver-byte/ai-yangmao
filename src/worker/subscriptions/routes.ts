import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../index';
import { communityGuard, communityBodyLimit, networkKey, rate } from '../community';
import { sha256 } from '../../shared/identity/normalize';
import { keys, management, provider, randomId, send } from './hooks';

export const subscriptions = new Hono<{ Bindings: Env }>();
const preferences = z.object({
  vendors: z.array(z.string().min(1).max(100)).max(500),
  topics: z
    .array(z.enum(['reset', 'new', 'ending']))
    .min(1)
    .max(3),
});
const create = preferences.extend({ address: z.string().trim().max(512) }).strict();
const change = preferences.extend({ paused: z.boolean() }).strict();
export type Preferences = z.infer<typeof preferences>;
export type Subscription = {
  id: string;
  provider: string;
  suffix: string;
  vendors: string;
  topics: string;
  paused: number;
  revision: number;
  cursor: number;
  failures: number;
  encrypted: string;
  token_hash: string;
};
function view(s: Subscription) {
  return {
    provider: s.provider,
    suffix: s.suffix,
    vendors: JSON.parse(s.vendors),
    topics: JSON.parse(s.topics),
    paused: !!s.paused,
  };
}
const pack = (values: string[]) => JSON.stringify([...new Set(values)].sort());
async function approved(db: D1Database, ids: string[]) {
  if (!ids.length) return true;
  const n = await db
    .prepare("select count(*) n from platforms where status='approved' and id in (select value from json_each(?))")
    .bind(pack(ids))
    .first<number>('n');
  return n === new Set(ids).size;
}
subscriptions.use('*', async (c, next) => {
  c.header('Cache-Control', 'no-store');
  if (!c.env.SUBSCRIPTION_KEY || c.env.SUBSCRIPTION_KEY.length < 32) return c.json({ error: '群机器人订阅暂未开放' }, 503);
  if (c.req.method === 'GET') return next();
  return communityGuard(c, next);
});
subscriptions.use('*', communityBodyLimit);
subscriptions.get('/', (c) => c.json({ enabled: true }));
subscriptions.post('/', async (c) => {
  const body = create.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json({ error: '请填写机器人地址，并至少选一种提醒。' }, 400);
  const { address, vendors, topics } = body.data;
  const kind = provider(address);
  if (!kind) return c.json({ error: '机器人地址格式不正确，请从支持的平台复制完整地址。' }, 400);
  const db = c.env.DB,
    box = await keys(c.env.SUBSCRIPTION_KEY!);
  const hash = await box.fingerprint(address);
  const duplicate = '这个机器人已订阅，请使用群消息中的管理链接修改。';
  if (!(await approved(db, vendors))) return c.json({ error: '厂商列表已变化，请刷新。' }, 400);
  const existing = await db
    .prepare('select id,token_hash from subscriptions where webhook_hash=?')
    .bind(hash)
    .first<{ id: string; token_hash: string }>();
  if (existing) {
    const token = c.req.header('Authorization')?.match(/^Bearer ([0-9a-f]{32})$/)?.[1];
    if (!token || (await sha256(token)) !== existing.token_hash) return c.json({ error: duplicate }, 409);
    await db
      .prepare('update subscriptions set vendors=?,topics=?,revision=revision+1 where id=?')
      .bind(pack(vendors), pack(topics), existing.id)
      .run();
    return c.json({ ok: true });
  }
  const now = Date.now();
  const limited = await rate(c, 'subscription:' + (await networkKey(c)) + ':' + Math.floor(now / 86400000), 5, 86400000);
  if (limited) return limited;
  const expires = now + 60000;
  await db.prepare('delete from subscription_claims where expires<=?').bind(now).run();
  const claim = await db
    .prepare(
      `insert or ignore into subscription_claims(webhook_hash,expires)
   select ?,? where (select count(*) from subscriptions)+(select count(*) from subscription_claims)<2000
   and not exists(select 1 from subscriptions where webhook_hash=?)`,
    )
    .bind(hash, expires, hash)
    .run();
  if (!claim.meta.changes) return c.json({ error: '订阅正在处理或名额已满，请稍后再试。' }, 409);
  try {
    const id = randomId(),
      token = await box.token(id);
    const result = await send(address, token);
    if (result !== 'ok')
      return c.json(
        {
          error:
            result === 'invalid'
              ? '机器人不存在或无权发送，请检查地址和权限。'
              : result === 'keyword'
                ? '机器人拒收消息，请把关键词设为“羊毛”。'
                : '测试消息未获确认，请检查机器人地址、关键词或网络。',
        },
        422,
      );
    const stamp = Date.now();
    const saved = await db
      .prepare(
        `insert or ignore into subscriptions(id,token_hash,webhook_hash,encrypted,provider,suffix,vendors,topics,cursor,next_at)
     select ?,?,?,?,?,?,?,?,?,? where exists(select 1 from subscription_claims where webhook_hash=? and expires=?)`,
      )
      .bind(
        id,
        await sha256(token),
        hash,
        await box.seal(id, address),
        kind,
        address.slice(-4),
        pack(vendors),
        pack(topics),
        stamp,
        stamp,
        hash,
        expires,
      )
      .run();
    if (!saved.meta.changes) return c.json({ error: duplicate }, 409);
    return c.json({ link: management(token), suffix: address.slice(-4) }, 201);
  } finally {
    await db.prepare('delete from subscription_claims where webhook_hash=? and expires=?').bind(hash, expires).run();
  }
});
subscriptions.on(['GET', 'PUT', 'DELETE'], '/manage', async (c) => {
  const token = c.req.header('Authorization')?.match(/^Bearer ([0-9a-f]{32})$/)?.[1];
  const db = c.env.DB;
  const s = token
    ? await db
        .prepare('select * from subscriptions where token_hash=?')
        .bind(await sha256(token))
        .first<Subscription>()
    : null;
  if (!s) return c.json({ error: '管理链接无效或订阅已删除。' }, 401);
  if (c.req.method === 'GET') return c.json(view(s));
  if (c.req.method === 'DELETE') {
    await db.prepare('delete from subscriptions where id=?').bind(s.id).run();
    return c.json({ deleted: true });
  }
  const body = change.safeParse(await c.req.json().catch(() => null));
  if (!body.success || !(await approved(db, body.data.vendors)))
    return c.json({ error: '请核对厂商并至少选择一种提醒。' }, 400);
  const { vendors, topics, paused } = body.data,
    now = Date.now();
  const resume = s.paused && !paused;
  const r = await db
    .prepare(
      `update subscriptions set vendors=?,topics=?,paused=?,cursor=?,next_at=?,
   failures=case when ? then 0 else failures end,revision=revision+1 where id=? and revision=?`,
    )
    .bind(
      pack(vendors),
      pack(topics),
      +paused,
      resume ? Math.max(s.cursor, now - 48 * 3600000) : s.cursor,
      now,
      Number(resume),
      s.id,
      s.revision,
    )
    .run();
  return r.meta.changes ? c.json({ ok: true }) : c.json({ error: '订阅已变化，请重新打开管理链接。' }, 409);
});
