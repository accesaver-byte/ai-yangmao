import { ASPECTS, benefitFacts, type DutyAnswer, type DutyEntry } from '../../shared/duty';
import { foldText, modelSet } from '../../shared/identity/perk-anchors';
import { modelIdentityKey, normalizeModelNames } from '../../shared/model-names';

const allowed = new Set(['claimEnd', 'models', 'title', 'valueText', 'evidence']);

// Compare the rest literally. Numbers alone cannot detect a new audience, unit or condition.
export function lowRiskUpdate(target: DutyEntry, answer: DutyAnswer, fields: Record<string, unknown>) {
  const old = target.terms;
  if (answer.verdict !== 'update' || target.status !== 'live' || target.upcoming || old.tags.includes('reset')) return false;
  if (Object.keys(fields).some((key) => !allowed.has(key))) return false;
  const changed = ASPECTS.filter((key) => answer.aspects[key].state === 'changed');
  if (!changed.length || changed.some((key) => !['deadline', 'models'].includes(key) || !answer.aspects[key].quote))
    return false;
  const end = fields.claimEnd as string | undefined;
  if (!!end !== changed.includes('deadline') || !!fields.models !== changed.includes('models')) return false;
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
    const quote = foldText(answer.aspects.models.quote!);
    if (!added.every((m) => quote.includes(foldText(m)))) return false;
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
          if (!/[a-z]/i.test(name)) continue;
          const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          result = result.replace(new RegExp('(?<![a-z0-9])' + escaped + '(?![a-z0-9]|\\.\\d)', 'gi'), '');
        }
    }
    // Keep digit boundaries: e.g. "1、5 美元" must not become "15 美元".
    return result.replace(/(?<=\d)[\s、,]+(?=\d)/g, '|').replace(/[\s、,]+/g, '');
  }
  return (['title', 'valueText'] as const).every(
    (key) => !(key in fields) || copy(old[key], false) === copy(fields[key] as string, true),
  );
}
