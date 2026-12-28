// 把 seed/platforms.json 生成为幂等的 SQL（重复执行只更新、不重复插入；不会覆盖已审核的准入状态）。
import { readFileSync } from 'node:fs';

interface P { id: string; name: string; type: string; site: string | null; x: string[]; staff?: string[]; wechat?: string; aliases?: string[] }
interface S { id: string; platform: string | null; kind: string; url: string; tier: string; config?: Record<string, unknown>; enabled?: boolean }
const data = JSON.parse(readFileSync(new URL('../seed/platforms.json', import.meta.url), 'utf8')) as { platforms: P[]; sources: S[] };

const q = (v: string | null) => (v == null ? 'NULL' : `'${v.replaceAll("'", "''")}'`);
const out: string[] = ['-- 由 scripts/gen-seed.ts 生成，勿手改'];
for (const p of data.platforms) {
  // wechat：平台官方公众号（mp.weixin.qq.com 文章可作 official 证据）；文件里没写时保留库里已有的值
  out.push(`INSERT INTO platforms (id, name, type, site, x_handles, staff_handles, wechat) VALUES (${q(p.id)}, ${q(p.name)}, ${q(p.type)}, ${q(p.site)}, ${q(JSON.stringify(p.x))}, ${q(JSON.stringify(p.staff ?? []))}, ${q(p.wechat ?? null)})
  ON CONFLICT(id) DO UPDATE SET name=excluded.name, type=excluded.type, site=excluded.site, x_handles=excluded.x_handles, staff_handles=excluded.staff_handles, wechat=COALESCE(excluded.wechat, platforms.wechat), updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now');`);
  if (p.aliases?.length) {
    // 仅补种子声明的别名，保留后台新增的别名。
    out.push(`UPDATE platforms SET aliases=(SELECT json_group_array(value) FROM (SELECT value FROM json_each(platforms.aliases) UNION SELECT value FROM json_each(${q(JSON.stringify(p.aliases))}))) WHERE id=${q(p.id)};`);
  }
}
for (const s of data.sources) {
  const cfg = q(JSON.stringify(s.config ?? {}));
  // config 只在新建时写入，已有信源保留运行中累积的状态（如 deferCount），但合并种子里声明的键
  out.push(`INSERT INTO sources (id, platform_id, kind, url, tier, config, enabled) VALUES (${q(s.id)}, ${q(s.platform)}, ${q(s.kind)}, ${q(s.url)}, ${q(s.tier)}, ${cfg}, ${s.enabled === false ? 0 : 1})
  ON CONFLICT(id) DO UPDATE SET platform_id=excluded.platform_id, kind=excluded.kind, url=excluded.url, tier=excluded.tier, config=json_patch(sources.config, excluded.config);`);
}
console.log(out.join('\n'));
