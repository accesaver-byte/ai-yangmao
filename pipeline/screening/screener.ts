import { parseModelJson } from '../llm';
import { callScreeningModel, type ModelRun } from './model';
import { buildScreeningContext, contextHash, type ScreeningSubject } from './context';
import { buildScreeningPrompt, SCREENING_PROMPT_VERSION } from './prompt';
import { validateVerdict } from '../../src/shared/screening/validate';
import type { MemorySnapshot, ScreeningVerdict } from '../../src/shared/screening/types';

export { SCREENING_PROMPT_VERSION } from './prompt';
export type { ScreeningSubject } from './context';

function unsure(subject: ScreeningSubject): ScreeningVerdict {
  return { verdict: 'unsure', matchId: null, ruleId: null, reasonCategory: null, occurrenceCheck: null, confidence: 0, evidenceQuote: '', explanation: '', urgency: subject.deterministicUrgency };
}

export async function screenSubject(subject: ScreeningSubject, memory: MemorySnapshot, o: { purpose: 'urgent' | 'normal' | 'backfill'; deadlineAt: number; run?: ModelRun; retryOf?: string }): Promise<{ verdict: ScreeningVerdict; model: string; routed: boolean; calibrated: boolean; contextHash: string; downgradeReasons: string[] }> {
  const context = buildScreeningContext(subject, memory);
  const hash = contextHash(context, subject, SCREENING_PROMPT_VERSION);
  const prompt = buildScreeningPrompt(context, subject);
  function check(text: string) {
    let raw: unknown;
    try { raw = parseModelJson(text); } catch {
      return { verdict: unsure(subject), downgradeReasons: ['model_output_invalid'], note: '\n上一次输出无法解析：model_output_invalid' };
    }
    const checked = validateVerdict(raw, {
      subjectText: `${subject.title}\n${subject.text}`,
      supplied: new Map([...context.records, ...context.crossPlatform, ...context.precedents].map(record => [record.ref, record])),
      crossPlatformRefs: new Set(context.crossPlatform.map(record => record.ref)),
      subjectPlatformIds: subject.platformIds,
      activeRuleIds: new Set(context.rules.map(rule => rule.id)),
      subjectDates: { claimStart: typeof subject.extracted?.claimStart === 'string' ? subject.extracted.claimStart : null, claimEnd: typeof subject.extracted?.claimEnd === 'string' ? subject.extracted.claimEnd : null },
      deterministicUrgency: subject.deterministicUrgency,
    });
    const invalid = checked.downgradeReasons.some(reason => reason !== 'urgency_quote_missing');
    return { ...checked, note: invalid ? '\n上一次输出未通过校验：' + checked.downgradeReasons.join(',') : '' };
  }
  const { text, model, calibrated, routed } = await callScreeningModel({
    ...prompt, ...o, calibrations: memory.calibrations, retryNote: text => check(text).note,
  });
  const checked = check(text);
  if (model === 'unavailable') checked.downgradeReasons.push('model_unavailable');
  return { model, calibrated, routed, contextHash: hash, verdict: checked.note ? unsure(subject) : checked.verdict,
    downgradeReasons: checked.note ? [...new Set(['model_output_invalid', ...checked.downgradeReasons])] : checked.downgradeReasons };
}
