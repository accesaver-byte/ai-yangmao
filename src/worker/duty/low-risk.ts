import { ASPECTS, benefitFacts, type DutyAnswer, type DutyEntry } from '../../shared/duty';
import { modelSet } from '../../shared/identity/perk-anchors';
import { modelIdentityKey, normalizeModelNames } from '../../shared/model-names';
import { canMaskModelName, sameStepFacts, sameWordingFacts } from './wording';

const allowed = new Set(['claimEnd', 'models', 'title', 'valueText', 'steps', 'evidence']);

export function lowRiskKind(fields: Record<string, unknown>) {
  return [
    fields.claimEnd && 'deadline',
    fields.models && 'models',
    (fields.title || fields.valueText) && 'wording',
    fields.steps && 'steps',
  ]
    .filter(Boolean)
    .join('+');
}

function modelPattern(name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // The page can use an API ID in place of its display name. Keep version and variant boundaries.
  return new RegExp('(?<![a-z0-9_+-])' + escaped.replace(/[\s_-]+/g, '[\\s_-]+') + '(?![a-z0-9_+-]|\\.\\d)', 'i');
}

export function lowRiskUpdate(target: DutyEntry, answer: DutyAnswer, fields: Record<string, unknown>, evidenceText: string) {
  const old = target.terms;
  if (answer.verdict !== 'update' || target.status !== 'live' || target.upcoming || old.tags.includes('reset')) return false;
  if (!lowRiskKind(fields) || Object.keys(fields).some((key) => !allowed.has(key))) return false;
  const changed = ASPECTS.filter((key) => answer.aspects[key].state === 'changed');
  if (!changed.length || changed.some((key) => !answer.aspects[key].quote)) return false;
  // An explicit eligibility or availability change cannot be proven harmless from copy alone.
  if (changed.includes('audience') || changed.includes('available')) return false;
  if (fields.steps && (!changed.includes('claim') || !sameStepFacts(old.steps, fields.steps as string[]))) return false;
  const end = fields.claimEnd as string | undefined;
  // Unchanged fields have already been dropped, even if the judge flagged their aspects.
  if ((end && !changed.includes('deadline')) || (fields.models && !changed.includes('models'))) return false;
  if (end) {
    if (old.endKind !== 'date' || !old.claimEnd || end <= old.claimEnd) return false;
    const dates = benefitFacts(answer.aspects.deadline.quote!, old.models).dates;
    if (!dates.some((d) => d.key === end || (!d.year && d.md === end.slice(5)))) return false;
  }
  const before = modelSet(normalizeModelNames(old.models));
  const models = normalizeModelNames((fields.models as string[] | undefined) ?? old.models);
  const added = models.filter((m) => !before.has(modelIdentityKey(m)));
  if (fields.models) {
    if (!added.length || models.length !== before.size + added.length) return false;
    const page = evidenceText.normalize('NFKC').replace(/[‐‑‒–—−]/g, '-');
    if (!added.every((name) => modelPattern(name).test(page))) return false;
  }
  function copy(text: string, next: boolean) {
    let result = text.normalize('NFKC');
    if (end) {
      const day = next ? end : old.claimEnd!;
      for (const d of benefitFacts(result, models).dates)
        if (d.key === day || (!d.year && d.md === day.slice(5))) result = result.replace(d.raw, '<截止日>');
    }
    if (added.length) {
      result = result.replace(
        /(?<![\d.,])\d+(?=\s*(?:款(?=\s*(?:$|[、,:。;]))|(?:个|款|种)\s*(?:限时)?(?:免费)?模型|models?\b))/gi,
        (n) => (+n === (next ? models.length : before.size) ? '<模型数>' : n),
      );
      if (next)
        for (const name of added) {
          if (!canMaskModelName(name)) continue;
          const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          result = result.replace(new RegExp('(?<![a-z0-9])' + escaped + '(?![a-z0-9]|\\.\\d)', 'gi'), '');
        }
    }
    return result;
  }
  return (['title', 'valueText'] as const).every(
    (key) => !(key in fields) || sameWordingFacts(copy(old[key], false), copy(fields[key] as string, true)),
  );
}
