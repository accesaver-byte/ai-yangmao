import { pathToFileURL } from 'node:url';
import {
  catalog,
  endpoints,
  providers,
  targets,
  modelPatch,
  readCatalog,
  vercelPlan,
  type Entry,
  type Provider,
  type Observation,
} from '../src/shared/free-models';
import { api } from './lib';

async function get<T>(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000), redirect: 'error' });
  if (!response.ok) throw Error('HTTP ' + response.status);
  return response.json() as Promise<T>;
}
async function collect(provider: Provider): Promise<Observation> {
  try {
    // Strip descriptions, endpoints and other unrelated metadata before upload.
    return { provider, rows: catalog.parse((await get<{ data: unknown }>(endpoints[provider])).data) };
  } catch (error) {
    console.warn(provider, '模型接口读取失败', error instanceof Error ? error.message.slice(0, 150) : '');
    return { provider, rows: null };
  }
}
export async function syncFreeModels() {
  await Promise.all(
    providers.map(async (provider) => {
      try {
        const result = await api<{ resume?: string }>('/free-models', await collect(provider));
        console.log(provider, result.resume ? await api('/free-models/' + result.resume, {}) : result);
      } catch {
        console.warn(provider, '免费模型对账提交失败');
      }
    }),
  );
}
async function dry() {
  const { offers }: { offers: (Entry & { status: string })[] } = await get(
    'https://ai-yangmao.com/api/offers?view=all',
  );
  for (const obs of await Promise.all(providers.map(collect))) {
    const p = obs.provider,
      data = readCatalog(obs);
    const entries = offers.filter((o) => o.platformId === p && o.status !== 'ended');
    const entry = p === 'vercel' ? undefined : entries.find((o) => o.id === targets[p]);
    const preview = !data.models.length
      ? '异常，保持原样'
      : p === 'vercel'
        ? vercelPlan(entries, data)
        : entry
          ? modelPatch(entry, data.models)
          : '未找到现行总条目';
    console.log(p, JSON.stringify({ models: data.models, preview }));
    if (!obs.rows) process.exitCode = 1;
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== '--dry') throw Error('仅支持 --dry');
  await dry();
}
