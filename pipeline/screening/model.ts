import { BudgetExhaustedError, reserveModel, settleModel, type ModelPrice } from '../budget';
import { DeferError, pace, providerCall } from '../llm';
import type { Calibration } from '../../src/shared/screening/types';

let nextScreeningCall = 0;
async function screeningPace() {
  const gap = Number(process.env.SCREENING_PACE_MS ?? 4000);
  const start = Math.max(Date.now(), nextScreeningCall);
  nextScreeningCall = start + Math.max(0, gap);
  const wait = start - Date.now();
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
  await pace();
}

function retryable(error: unknown): boolean {
  const status = (error as { httpStatus?: number }).httpStatus;
  // 404/400 from one model is that model's provider (e.g. 2026-10-21 Nvidia "Function not found"): try the next model
  // instead of aborting the whole fallback chain. Auth (401/403) still stops.
  return (error instanceof Error && ['TimeoutError', 'AbortError', 'TypeError', 'SyntaxError'].includes(error.name)) || status === 429 || status === 404 || status === 400 || status === 402 || status === 408 || (status != null && status >= 500);
}

function reserveOptions(model: string, purpose: 'urgent' | 'normal' | 'backfill') {
  if (model === 'openrouter/free' || model.endsWith(':free')) return { line: 'screening' as const, pool: 'openrouter-free' as const, purpose };
  return { line: 'screening' as const, purpose };
}

type Attempt = { text: string; truncated?: boolean; model: string; tokens: number; prompt: number; completion: number; usageKnown: boolean; costCny: number };

async function openRouter(model: string, system: string, user: string, timeoutMs: number): Promise<Attempt> {
  const response = await fetch('https://openrouter.ai/api/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.OPENROUTER_API_KEY ?? ''}` },
    body: JSON.stringify({ model, temperature: 0.1, max_tokens: 1024, reasoning: { effort: 'none' }, response_format: { type: 'json_object' }, messages: [{ role: 'system', content: system }, { role: 'user', content: user }] }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw Object.assign(new Error(`openrouter ${response.status}`), { httpStatus: response.status });
  const body = await response.json() as { model?: string; choices?: { finish_reason?: string; message?: { content?: string } }[]; usage?: { total_tokens?: number; prompt_tokens?: number; completion_tokens?: number } };
  const usage = body.usage;
  return {
    truncated: body.choices?.[0]?.finish_reason === 'length',
    text: body.choices?.[0]?.message?.content ?? '', model: typeof body.model === 'string' && body.model && !['gate0', 'derived', 'escalate'].includes(body.model) ? body.model : 'unknown', tokens: usage?.total_tokens ?? 0, prompt: usage?.prompt_tokens ?? 0, completion: usage?.completion_tokens ?? 0, costCny: 0,
    usageKnown: Number.isFinite(usage?.total_tokens) && Number.isFinite(usage?.prompt_tokens) && Number.isFinite(usage?.completion_tokens),
  };
}

async function attempt(provider: string, model: string, system: string, user: string, purpose: 'urgent' | 'normal' | 'backfill', price: ModelPrice | undefined, dailyCny: number | undefined, counts: Counts, call: () => Promise<Attempt>): Promise<Attempt | null | undefined> {
  let reservation;
  try {
    reservation = await reserveModel(provider, system, user, price, { ...reserveOptions(model, purpose), dailyCny });
  } catch (error) {
    if (error instanceof BudgetExhaustedError && /pool_exhausted|cost_exhausted/.test(error.message)) return undefined;
    throw error;
  }
  try {
    const result = await call();
    if (!result.usageKnown) {
      if (price) {
        await settleModel(reservation, provider, reservation.tokens, reservation.costCny);
        counts.paidCny += reservation.costCny;
      }
      return { ...result, tokens: reservation.tokens, costCny: reservation.costCny };
    }
    const costCny = price ? (result.prompt * price.in + result.completion * price.out) / 1e6 : 0;
    await settleModel(reservation, provider, result.tokens, costCny);
    counts.paidCny += costCny;
    return { ...result, costCny };
  } catch (error) {
    const status = (error as { httpStatus?: number }).httpStatus;
    if (status) await settleModel(reservation, provider, 0, 0);
    if (!retryable(error)) throw error;
    // A timeout can still be billed. Don't let the Worker's stale-reservation sweep release it later.
    if (!status && price) {
      await settleModel(reservation, provider, reservation.tokens, reservation.costCny);
      counts.paidCny += reservation.costCny;
    }
    return null;
  }
}

type Counts = { ok: number; invalid: number; unavailable: number; paidCny: number };
export function createModelRun() {
  return { byModel: Object.create(null) as Record<string, Counts>, failures: new Map<string, number>() };
}
export type ModelRun = ReturnType<typeof createModelRun>;
type ResponseModel = { text: string; model: string; calibrated: boolean; paid: boolean; tokens: number; costCny: number; routed: boolean };

export async function callScreeningModel(i: {
  system: string; user: string; purpose: 'urgent' | 'normal' | 'backfill'; deadlineAt: number;
  calibrations: Calibration[]; run?: ModelRun; retryOf?: string; retryNote?: (text: string) => string;
}): Promise<ResponseModel> {
  const run = i.run ?? createModelRun();
  const active = i.calibrations.filter(item => item.status === 'active').sort((a, b) => b.closePrecision - a.closePrecision);
  const pinned = (process.env.SCREENING_MODELS ?? '').split(',').map(item => item.trim());
  const free = [...new Set([...active.map(item => item.model), ...pinned])].filter(model => model.endsWith(':free'));
  const chain: { model: string; price?: ModelPrice; dailyCny?: number; gemini?: boolean }[] = free.map(model => ({ model }));
  const paid = process.env.SCREENING_PAID_MODEL?.trim();
  const price = { in: Number(process.env.SCREENING_PAID_PRICE_IN), out: Number(process.env.SCREENING_PAID_PRICE_OUT) };
  const dailyCny = Number(process.env.SCREENING_PAID_DAILY_CNY?.trim() || 2);
  if (i.purpose !== 'backfill' && paid && !paid.endsWith(':free') && paid !== 'openrouter/free'
      && [price.in, price.out, dailyCny].every(n => Number.isFinite(n) && n > 0)) chain.push({ model: paid, price, dailyCny });
  if (process.env.GEMINI_API_KEY) chain.push({ model: process.env.GEMINI_MODEL || 'gemini-flash-lite-latest', gemini: true });
  chain.push({ model: 'openrouter/free' });

  let unavailable = false;
  let lastInvalid: ResponseModel | undefined;
  for (const step of chain) {
    const { model, gemini } = step;
    if (!gemini && !process.env.OPENROUTER_API_KEY?.trim()) continue;
    const failures = run.failures.get(model) ?? 0;
    if (failures >= 3) continue;
    const counts = run.byModel[model] ??= { ok: 0, invalid: 0, unavailable: 0, paidCny: 0 };
    let note = '', failed = false;
    for (let n = 0; n < 2; n++) {
      await screeningPace();
      const timeout = Math.max(1000, Math.min(90_000, i.deadlineAt - Date.now()));
      const user = i.user + note;
      const result = await attempt(gemini ? 'gemini' : 'openrouter', model, i.system, user, i.purpose, step.price, step.dailyCny, counts, async () => {
        if (!gemini) return openRouter(model, i.system, user, timeout);
        const called = await providerCall('gemini', i.system, user, timeout);
        return { text: called.text, model, tokens: called.tokens, prompt: 0, completion: 0, usageKnown: called.usageKnown, costCny: 0 };
      });
      if (result === undefined) break; // Ledger refused the reservation; no provider failure.
      if (!result) { counts.unavailable++; unavailable = failed = true; break; }
      const routed = model === 'openrouter/free';
      const response = { text: result.text, model: result.model, calibrated: !routed && active.some(item => item.model === result.model),
        paid: !!step.price, tokens: result.tokens, costCny: result.costCny, routed };
      // A length-limited answer may still parse. Never return its verdict if the chain runs out.
      if (result.truncated) {
        counts.invalid++;
        failed = true;
        lastInvalid = { ...response, text: '' };
        break;
      }
      note = i.retryNote?.(result.text) ?? '';
      if (!note) {
        counts.ok++;
        run.failures.delete(model);
        return response;
      }
      counts.invalid++;
      failed = true;
      lastInvalid = response;
    }
    if (failed) run.failures.set(model, failures + 1);
  }
  if (lastInvalid) return lastInvalid;
  // Count actual attempts against a previously invalid verdict. A skipped chain consumes no retry.
  if (i.retryOf && unavailable) return { text: '', model: 'unavailable', calibrated: false, paid: false, tokens: 0, costCny: 0, routed: false };
  throw new DeferError('screening model unavailable');
}
