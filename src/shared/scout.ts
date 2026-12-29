import { z } from 'zod';

const field = z.string().min(1).max(200);
export const peerConfig = z
  .object({
    fields: z.object({
      title: field,
      url: field,
      vendor: field.optional(),
      start: field.optional(),
      end: field.optional(),
      status: field.optional(),
      category: field.optional(),
    }),
    statuses: z.array(field).optional(),
    categories: z.array(field).optional(),
  })
  .and(
    z.discriminatedUnion('format', [
      z.object({ format: z.literal('json'), path: field.optional() }),
      z.object({ format: z.literal('next'), name: field }),
      z.object({
        format: z.literal('lines'),
        heading: field,
        pattern: z
          .string()
          .min(1)
          .max(2000)
          .refine((value) => {
            try {
              new RegExp(value, 'u');
              return true;
            } catch {
              return false;
            }
          }),
      }),
    ]),
  );
export type PeerConfig = z.infer<typeof peerConfig>;
export function cleanUrl(value: string) {
  if (!URL.canParse(value)) return '';
  const url = new URL(value);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.port) return '';
  url.hash = '';
  for (const key of [...url.searchParams.keys()])
    if (/^(utm_|ref$|ref_src$|src$|fbclid$|gclid$|igshid$|mc_[ce]id$)/i.test(key)) url.searchParams.delete(key);
  url.searchParams.sort();
  return url.href;
}
export const scoutLead = z.object({
  origin: z.enum(['peer', 'promo']),
  sourceId: field,
  platformId: field.optional(),
  vendor: field,
  title: z.string().trim().min(1).max(500),
  url: z.string().max(2048).transform(cleanUrl).pipe(z.url()),
  start: z.iso.date().nullable().default(null),
  end: z.iso.date().nullable().default(null),
  update: z.boolean().default(false),
});
export type ScoutLead = z.infer<typeof scoutLead>;
export const eventKey = (l: Pick<ScoutLead, 'url' | 'end'>) => JSON.stringify([cleanUrl(l.url).replace(/\/$/, ''), l.end]);
