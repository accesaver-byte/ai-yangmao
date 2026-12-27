import {z} from 'zod';
/** One AIHOT reset event as the collector last saw it, whatever the publishing lane decided (2026-12-27). */
const product=z.enum(['codex','antigravity','claude','grok']);
export const resetEventReport=z.object({
 product,
 eventId:z.string().min(1).max(200),
 kind:z.enum(['reset_credit','direct_reset','other']),
 titleZh:z.string().max(300),
 announcedAt:z.iso.datetime({offset:true}),
 useBefore:z.iso.datetime({offset:true}).nullable(),
 scope:z.string().max(500).nullable(),
 officialUrl:z.url().nullable(),
 termsUrl:z.url().nullable(),
 lane:z.enum(['published','held','failed']),
 reason:z.string().max(500).nullable(),
 offerId:z.string().max(200).nullable(),
});
export type ResetEventReport=z.infer<typeof resetEventReport>;
export const resetEventReports=z.object({product,events:z.array(resetEventReport).max(100)}).strict();
export const resetEnvelope=resetEventReports.extend({events:z.array(z.unknown()).max(100)});
