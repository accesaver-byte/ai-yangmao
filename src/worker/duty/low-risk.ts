import { ASPECTS, benefitFacts, type DutyAnswer, type DutyEntry } from '../../shared/duty';
import { modelSet } from '../../shared/identity/perk-anchors';
import { modelIdentityKey, normalizeModelNames } from '../../shared/model-names';
import { onlyAdditions } from './wording';

const kinds = {claimEnd:'deadline', models:'models', title:'wording', valueText:'wording', steps:'steps', creditValidity:'validity'};
export function lowRiskKind(fields: Record<string, unknown>) {
  return [...new Set(Object.entries(kinds).filter(([key]) => key in fields).map(([,kind]) => kind))].join('+');
}

function modelPattern(name: string) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('(?<![a-z0-9_+-])' + escaped.replace(/[\s_-]+/g, '[\\s_-]+') + '(?![a-z0-9_+-]|\\.\\d)', 'i');
}

export function lowRiskUpdate(target: DutyEntry, answer: DutyAnswer, fields: Record<string, unknown>, evidenceText: string) {
  const old = target.terms;
  if (answer.verdict !== 'update' || target.status !== 'live' || target.upcoming || old.tags.includes('reset')) return false;
  if (!lowRiskKind(fields) || Object.keys(fields).some(k => k !== 'evidence' && !Object.hasOwn(kinds, k))) return false;

  // Use the retained page, preserving signs and decimal points.
  const clean = (s: string) => s.normalize('NFKC').replace(/\s+/g, ' ').trim();
  const page = clean(evidenceText);
  const quotes = [...answer.snippets, ...ASPECTS.map(k => answer.aspects[k].quote)].filter((q): q is string => {
    if (!q?.trim()) return false;
    const at = page.indexOf(clean(q)), prefix = page.slice(Math.max(0, at - 10), at);
    return at >= 0 && !/(?:不|未|非|禁止|不得|不需|无需|not|never|without)\s*$/i.test(prefix)
      && !(/^\d/.test(clean(q)) && /[\d.]$/.test(prefix));
  });
  const changed = ASPECTS.filter(k => answer.aspects[k].state === 'changed');
  if (!changed.length || changed.includes('available') || changed.some(k => !quotes.includes(answer.aspects[k].quote!))) return false;
  const end = fields.claimEnd as string | undefined;
  if (end) {
    if (!changed.includes('deadline') || old.endKind !== 'date' || !old.claimEnd || end <= old.claimEnd) return false;
    const dates = benefitFacts(answer.aspects.deadline.quote!, old.models).dates;
    if (!dates.some(d => d.key === end || (!d.year && d.md === end.slice(5)))) return false;
  }
  const before = modelSet(normalizeModelNames(old.models));
  const models = normalizeModelNames((fields.models as string[] | undefined) ?? old.models);
  const added = models.filter(m => !before.has(modelIdentityKey(m)));
  if (fields.models) {
    if (!changed.includes('models') || !added.length || models.length !== before.size + added.length) return false;
    const text = page.replace(/[‐‑‒–—−]/g, '-');
    if (!added.every(name => modelPattern(name).test(text))) return false;
  }

  // Ignore only verified deadline and model edits.
  function copy(text: string, next: boolean) {
    let result = text.normalize('NFKC');
    if (end) {
      const day = next ? end : old.claimEnd!;
      for (const d of benefitFacts(result, models).dates)
        if (d.key === day || (!d.year && d.md === day.slice(5))) result = result.replace(d.raw, '<截止日>');
    }
    if (!added.length) return result;
    result = result.replace(/(?<![\d.,])\d+(?=\s*(?:款(?=\s*(?:$|[、,:。;]))|(?:个|款|种)\s*(?:限时)?(?:免费)?模型|models?\b))/gi,
      n => +n === (next ? models.length : before.size) ? '<模型数>' : n);
    if (next) for (const name of added) {
      if (!/^[a-z][a-z0-9 ._+:/-]*$/i.test(name) || /\b(?:usd|credits?|only|required|paid|months?|days?)\b/i.test(name)) continue;
      result = result.replace(new RegExp('(?:、|和)?' + modelPattern(name).source, 'gi'), '');
    }
    return result;
  }
  return onlyAdditions(old, fields, quotes, copy);
}
