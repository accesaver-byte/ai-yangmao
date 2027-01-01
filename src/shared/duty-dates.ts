import { benefitFacts, dutyDeadline, type DutyAnswer, type DutyEntry } from './duty';
import { zonedTime } from './lifecycle';
import type { SourceFetch } from './identity/fetch-evidence';

export type Reading = 'direct' | 'reader';
export function reading(method: SourceFetch['method']): Reading | undefined {
  if (method === 'jina' || method === 'exa') return 'reader';
  if (method === 'direct' || method === 'readability') return 'direct';
}

const dayMs = 86400000;
const clock =
  /^(?:T|,?\s*(?:at\s+)?)(\d{1,2}):([0-5]\d)(?::([0-5]\d)(\.\d+)?)?\s*(am|pm)?\s*\(?((?:UTC|GMT)?[+-]\d{1,2}(?::?\d\d)?|UTC|GMT|Z|[A-Za-z_]+\/[A-Za-z_]+)\b\)?/i;

// Preserve the span, including its clock and offset, when restoring only one fact in mixed copy.
function spans(text: string) {
  const seen = new Map<string, number>();
  const normalized = text.replace(/[！-～　]/gu, (c) => c.normalize('NFKC'));
  return benefitFacts(normalized, [])
    .dates.flatMap((d) => {
      const raw = d.raw.trimEnd();
      const at = normalized.indexOf(raw, seen.get(raw) ?? 0);
      if (at < 0) return [];
      seen.set(raw, at + raw.length);
      const m = d.year && clock.exec(normalized.slice(at + raw.length));
      let time: number | undefined;
      if (m) {
        const h = m[5] ? (+m[1] % 12) + (/pm/i.test(m[5]) ? 12 : 0) : +m[1];
        const local = String(h).padStart(2, '0') + ':' + m[2] + ':' + (m[3] ?? '00') + (m[4] ?? '');
        const zone =
          m[6]
            .replace(/^(UTC|GMT)/i, '')
            .replace(
              /^([+-])(\d{1,2})(?::?(\d\d))?$/,
              (_, sign, hour, minute) => sign + hour.padStart(2, '0') + ':' + (minute ?? '00'),
            ) || 'Z';
        try {
          time = zone.includes('/') ? +zonedTime(d.key, local, zone) : Date.parse(d.key + 'T' + local + zone);
        } catch {
          /* An unknown zone still requires two readings. */
        }
      }
      const span = text.slice(at, at + raw.length + (m ? m[0].length : 0));
      return [{ ...d, at, raw: span, time: Number.isFinite(time) ? time : undefined }];
    })
    .sort((a, b) => a.at - b.at);
}

type Span = ReturnType<typeof spans>[number];
type Field = 'claimEnd' | 'title' | 'valueText' | 'creditValidity';
type Shift = { field: Field; from: Span; to: Span; sameInstant: boolean };
function adjacent(a: Span, b: Span) {
  if (a.year && b.year) return Math.abs(Date.parse(a.key) - Date.parse(b.key)) === dayMs;
  const y = +(a.year || b.year || 2000);
  return [y - 1, y, y + 1].some(
    (other) =>
      Math.abs(Date.parse((a.year || other) + '-' + a.md) - Date.parse((b.year || (a.year ? other : y)) + '-' + b.md)) ===
      dayMs,
  );
}

export function dateShifts(entry: DutyEntry, answer: DutyAnswer, validity?: string) {
  const shifts: Shift[] = [];
  const old = entry.terms,
    fields = answer.fields;
  if (answer.verdict !== 'update' || !fields || old.tags.includes('reset')) return shifts;
  for (const field of ['claimEnd', 'title', 'valueText', 'creditValidity'] as const) {
    const before = old[field],
      after = fields[field];
    if (!before || !after || before === after) continue;
    const prior = spans(before),
      next = spans(after);
    // Match by position, including repeated dates. Skip unchanged anchors around insertions.
    if (prior.length !== next.length) {
      for (let i = next.length - 1; i >= 0; i--) {
        const index = prior.findIndex((from) => from.raw === next[i].raw);
        if (index < 0) continue;
        prior.splice(index, 1);
        next.splice(i, 1);
      }
    }
    for (const [i, to] of next.entries()) {
      const from = prior.length === next.length ? prior[i] : prior.find((d) => adjacent(d, to) || d.key === to.key);
      if (!from || from.raw === to.raw) continue;
      if (field === 'claimEnd') {
        // Only the validity excerpt can override the stored issuer-local end of day.
        const exact = spans(validity ?? '').find((d) => d.key === from.key && d.time != null);
        if (to.time != null) from.time = exact?.time ?? dutyDeadline(before, old.sourceTz)?.getTime();
        else if (exact) {
          from.time = exact.time;
          to.time = spans(answer.aspects.deadline.quote ?? '').find((d) => d.key === to.key)?.time;
        }
      }
      if (from.time != null && to.time != null) {
        if (from.time === to.time) shifts.push({ field, from, to, sameInstant: true });
      } else if (adjacent(from, to)) shifts.push({ field, from, to, sameInstant: false });
    }
  }
  return shifts;
}

// Only the server applies the comparison, after the normal quote and fact checks.
export function reconcileDates(
  entry: DutyEntry,
  answer: DutyAnswer,
  pages: { text: string; proof: SourceFetch }[],
  validity?: string,
) {
  const shifts = dateShifts(entry, answer, validity);
  const readings = shifts.some((s) => !s.sameInstant)
    ? pages.map((p) => ({
        via: reading(p.proof.method),
        dates: benefitFacts(p.text, []).dates,
      }))
    : [];
  let unconfirmed = false;
  const ignored = new Set<string>();
  for (const { field, from, to, sameInstant } of shifts.reverse()) {
    const shows = (s: Span) =>
      readings.filter((r) => r.dates.some((d) => d.md === s.md && (!s.year || !d.year || d.year === s.year)));
    if (!sameInstant && !shows(from).length) {
      const channels = new Set(shows(to).map((r) => r.via));
      if (!channels.has('direct') || !channels.has('reader')) unconfirmed = true;
      continue;
    }
    ignored.add(to.key);
    const fields = answer.fields!,
      value = fields[field]!;
    fields[field] = value.slice(0, to.at) + from.raw + value.slice(to.at + to.raw.length);
    if (field === 'claimEnd') fields.sourceTz = null;
  }
  if (ignored.size) {
    const fields = answer.fields!;
    const dates = (text: string) =>
      spans(text)
        .map((d) => d.key)
        .join(',');
    const changed =
      (['claimEnd', 'claimStart', 'endKind', 'sourceTz', 'creditValidity'] as const).some(
        (k) => fields[k] != null && fields[k] !== entry.terms[k],
      ) || (['title', 'valueText'] as const).some((k) => fields[k] && dates(fields[k]) !== dates(entry.terms[k]));
    if (!changed && !unconfirmed) answer.aspects.deadline = { state: 'same', quote: null, now: null };
  }
  return { unconfirmed, ignored };
}
