import type { Context, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie } from 'hono/cookie';
import { sha256 } from '../shared/identity/normalize';
import type { Env } from './index';

type Bindings = { Bindings: Env };
type C = Context<Bindings> | Context<{ Bindings: Env; Variables: { role: 'admin' | 'reviewer'; who: string } }>;
type User = { id: number; public_id: number };
const COOKIE = 'ym_anon';
const YEAR = 365 * 86400;
export const communityGuard: MiddlewareHandler<Bindings> = async (c, next) => {
  c.header('Cache-Control', 'no-store');
  const origin = c.req.header('Origin');
  if ((origin && origin !== new URL(c.req.url).origin) || c.req.header('Sec-Fetch-Site') === 'cross-site')
    return c.json({ error: '请在牧场页面内提交' }, 403);
  if (!/^application\/json(?:\s*;|$)/i.test(c.req.header('Content-Type') ?? ''))
    return c.json({ error: '请使用 JSON 提交' }, 415);
  await next();
};
export const communityBodyLimit = bodyLimit({ maxSize: 4096, onError: (c) => c.json({ error: '提交内容过长' }, 413) });

export async function currentUser(c: C): Promise<User | null> {
  const token = getCookie(c, COOKIE);
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  return c.env.DB.prepare('SELECT id,public_id FROM anonymous_comment_users WHERE token_hash=? AND expires_at>?')
    .bind(await sha256(token), Date.now())
    .first<User>();
}
export async function networkKey(c: C) {
  // Cloudflare supplies the address; only a keyed hash is stored, never a raw IP.
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(c.env.ADMIN_TOKEN),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const bytes = await crypto.subtle.sign(
    'HMAC',
    key,
    new TextEncoder().encode('ranch-comments:' + (c.req.header('CF-Connecting-IP') ?? 'local')),
  );
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}
export async function rate(c: C, key: string, maximum: number, windowMs: number) {
  const now = Date.now();
  const reserved = await c.env.DB.prepare(
    `INSERT INTO comment_rate_limits(key,used,expires_at) VALUES(?1,1,?2)
    ON CONFLICT(key) DO UPDATE SET used=CASE WHEN expires_at<=?3 THEN 1 ELSE used+1 END,
    expires_at=CASE WHEN expires_at<=?3 THEN excluded.expires_at ELSE expires_at END
    WHERE expires_at<=?3 OR used<?4 RETURNING key`,
  )
    .bind(key, now + windowMs, now, maximum)
    .first();
  if (reserved) return null;
  const existing = await c.env.DB.prepare('SELECT expires_at FROM comment_rate_limits WHERE key=?')
    .bind(key)
    .first<{ expires_at: number }>();
  c.header('Retry-After', String(Math.max(1, Math.ceil(((existing?.expires_at ?? now + windowMs) - now) / 1000))));
  return c.json({ error: '提交太频繁，请稍后再试' }, 429);
}
export async function communitySession(c: C) {
  const existing = await currentUser(c);
  if (existing) return c.json({ name: `羊毛党${existing.public_id}` });
  const limited = await rate(c, 'session:' + (await networkKey(c)), 30, 3600e3);
  if (limited) return limited;
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, '0')).join('');
  let user: User | null = null;
  const tokenHash = await sha256(token);
  for (let attempt = 0; attempt < 8 && !user; attempt++) {
    const publicId = 100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000);
    user = await c.env.DB.prepare(
      'INSERT INTO anonymous_comment_users(public_id,token_hash,created_at,expires_at) VALUES(?,?,?,?) ON CONFLICT(public_id) DO NOTHING RETURNING id,public_id',
    )
      .bind(publicId, tokenHash, new Date().toISOString(), Date.now() + YEAR * 1000)
      .first<User>();
  }
  if (!user) throw new Error('anonymous identity allocation failed');
  setCookie(c, COOKIE, token, {
    path: '/',
    httpOnly: true,
    secure: new URL(c.req.url).protocol === 'https:',
    sameSite: 'Strict',
    maxAge: YEAR,
  });
  await c.env.DB.prepare(
    'DELETE FROM comment_rate_limits WHERE key IN (SELECT key FROM comment_rate_limits WHERE expires_at<? LIMIT 100)',
  )
    .bind(Date.now())
    .run();
  return c.json({ name: `羊毛党${user.public_id}` });
}
