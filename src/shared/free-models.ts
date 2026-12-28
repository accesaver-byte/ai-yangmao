import { z } from 'zod';
import { canonicalModelName, modelIdentityKey, normalizeModelNames } from './model-names';

export const providers = ['openrouter', 'kilo', 'opencode', 'vercel'] as const;
export type Provider = (typeof providers)[number];
export const endpoints = {
  openrouter: 'https://openrouter.ai/api/v1/models',
  kilo: 'https://api.kilo.ai/api/openrouter/models',
  opencode: 'https://opencode.ai/zen/v1/models',
  vercel: 'https://ai-gateway.vercel.sh/v1/models',
};
export const targets = {
  openrouter: 'openrouter-openrouter-free-tier',
  kilo: 'identity-ae2e23ba-34a6-4f0f-b04f-d98f6f3778b5',
  opencode: 'opencode-opencode-free-models-limited-time',
};
const row = z.object({
  id: z.string().min(1).max(200),
  name: z.string().trim().min(1).max(200),
  isFree: z.boolean().nullish(),
  cost: z.unknown().optional(),
  pricing: z.object({ input: z.unknown().optional(), output: z.unknown().optional() }).nullish(),
});
export const catalog = z.array(row).max(3000);
export const observation = z.object({ provider: z.enum(providers), rows: catalog.nullable() });
export type Observation = z.infer<typeof observation>;
export type Entry = { id: string; platformId: string; title: string; valueText: string; models: string[] };
const zero = (v: unknown) => v === 0 || (typeof v === 'string' && /^0(?:\.0+)?$/.test(v));
function allZero(v: unknown, depth = 0): boolean {
  if (!v || typeof v !== 'object') return zero(v);
  const prices = Object.values(v);
  return depth < 10 && prices.length > 0 && prices.every((p) => allZero(p, depth + 1));
}
export function readCatalog({ provider, rows }: Observation) {
  const free = new Map<string, { name: string; id: string }>(),
    paid = new Set<string>();
  for (const { id, name, cost, pricing, isFree } of rows ?? []) {
    const owner = id.split('/')[0] + '/';
    const bare = name.toLowerCase().startsWith(owner.toLowerCase()) ? name.slice(owner.length) : name;
    const label = canonicalModelName(bare.replace(/^[^:]+:\s+/, ''));
    if (!label) continue;
    const key = modelIdentityKey(label);
    const eligible =
      provider === 'openrouter'
        ? !id.startsWith('~') && id !== 'openrouter/free' && id.endsWith(':free')
        : provider === 'kilo'
          ? isFree === true && !id.startsWith('~') && !['kilo-auto/free', 'openrouter/free'].includes(id)
          : provider === 'opencode'
            ? !!cost && typeof cost === 'object' && allZero(cost)
            : zero(pricing?.input) && zero(pricing?.output);
    if (eligible) {
      if (label.length > 80 || /[\r\n<>]/.test(name)) throw Error('invalid model name');
      if (provider === 'vercel' && !/^[\w-]+\/[\w-][\w.-]*$/.test(id)) throw Error('invalid model URL');
      free.set(key, { name: label, id });
    } else if (
      provider === 'vercel' &&
      [pricing?.input, pricing?.output].some(
        (p) => (typeof p === 'string' || typeof p === 'number') && Number.isFinite(+p) && +p > 0,
      )
    )
      paid.add(key);
  }
  for (const key of free.keys()) paid.delete(key);
  return { free, paid, models: [...free.values()].map((x) => x.name).sort() };
}
export const signature = (models: string[]) =>
  JSON.stringify([...new Set(models.map(modelIdentityKey).filter(Boolean))].sort());
const difference = (a: string[], b: string[]) =>
  a.filter((x) => !b.some((y) => modelIdentityKey(x) === modelIdentityKey(y)));

export function modelPatch(entry: Entry, models: string[]) {
  const old = normalizeModelNames(entry.models);
  const added = difference(models, old),
    removed = difference(old, models);
  const fields: Partial<Pick<Entry, 'models' | 'title' | 'valueText'>> = {};
  const result = { added, removed, fields, rewrite: false };
  if (!models.length || !(added.length || removed.length)) return result;
  fields.models = models;
  // Only replace a whole, delimited enumeration. A partial list or an ambiguous count needs editorial review.
  let lists = 0,
    unsafe = false;
  function replace(text: string) {
    const changed = text.replace(/[^：:；;。！？（）()\n]+/gu, (segment) => {
      const list = segment.trim().replace(/^.*?(?:包括|包含|支持|可用|分别是|分别为)\s*/, '');
      const parts = list.split(/\s*(?:[、，,]|\s\/\s)\s*/);
      if (!old.length || parts.length !== old.length || signature(parts) !== signature(old)) {
        if (old.some((m) => segment.toLowerCase().includes(m.toLowerCase()))) unsafe = true;
        return segment;
      }
      lists++;
      return (
        segment.slice(0, segment.lastIndexOf(list)) +
        models.join(list.match(/(?:[、，,]|\s\/\s)\s*/)?.[0] ?? '、') +
        segment.slice(segment.trimEnd().length)
      );
    });
    return changed.replace(/(?<![\d.,])\d+(?=\s*(?:个|款|种)\s*(?:限时)?(?:免费)?模型)/gu, (n) => {
      if (+n !== old.length) unsafe = true;
      return String(models.length);
    });
  }
  const title = replace(entry.title),
    valueText = replace(entry.valueText);
  if (!lists || unsafe || title.length > 120 || valueText.length > 200) result.rewrite = true;
  else {
    if (title !== entry.title) fields.title = title;
    if (valueText !== entry.valueText) fields.valueText = valueText;
  }
  return result;
}

export function vercelPlan(entries: Entry[], { free, paid }: ReturnType<typeof readCatalog>) {
  const recheck = entries.filter((o) => o.models.some((m) => paid.has(modelIdentityKey(m)))).map((o) => o.id);
  const leads = [...free]
    .filter(
      ([key, { name }]) =>
        !entries.some(
          (o) =>
            o.models.some((m) => modelIdentityKey(m) === key) ||
            [o.title, o.valueText].some((s) => s.toLowerCase().includes(name.toLowerCase())),
        ),
    )
    .map(([key, { name, id }]) => ({ key, name, url: 'https://vercel.com/ai-gateway/models/' + id }));
  return { recheck, leads };
}
