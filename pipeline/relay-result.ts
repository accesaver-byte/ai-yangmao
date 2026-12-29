import type { LeadIn } from '../src/shared/ingest';
import { api, LEAD_POST_CHUNK } from './lib';

export interface RelayResult { leads: LeadIn[]; error?: string }

// Coverage failures still yield useful leads. Report health only after all writes succeed.
export async function recordRelay(src: { id: string; url: string }, result: RelayResult, write = api) {
  let created = 0;
  const { leads, error } = result;
  const snapshot = { sourceId: src.id, url: src.url };
  for (let i = 0; i < leads.length; i += LEAD_POST_CHUNK) {
    created += (await write<{ created: number }>('/leads', leads.slice(i, i + LEAD_POST_CHUNK))).created;
  }
  await write('/snapshots', error ? { ...snapshot, ok: false, error } : { ...snapshot, ok: true });
  return created;
}
