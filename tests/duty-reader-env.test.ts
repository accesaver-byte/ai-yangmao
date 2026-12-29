import { expect, it, vi, afterEach } from 'vitest';

// Exercise CLI setup with an in-memory config. Never open a local credentials file or a real endpoint.
const testRun = vi.hoisted(() => ({ run: vi.fn(), config: '' }));
vi.mock('node:fs', () => ({ readFileSync: () => testRun.config }));
vi.mock('../scripts/duty/run', () => ({ runDuty: testRun.run }));
vi.mock('../scripts/duty/api', () => ({ dutyApi: () => vi.fn(), DutyHttpError: class extends Error {} }));
vi.mock('../scripts/duty/pages', () => ({ pageReader: () => vi.fn() }));
vi.mock('../scripts/duty/judge', () => ({ codexJudge: () => vi.fn() }));
vi.mock('../pipeline/lib', () => ({ fetchPage: vi.fn() }));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
  testRun.run.mockReset();
});
it.each([true, false])('sets the optional reader credential only when configured (%s)', async (present) => {
  vi.stubEnv('EXA_API_KEY', undefined);
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const original = process.argv;
  try {
    process.argv = ['node', 'duty', 'run'];
    testRun.config = 'DUTY_TOKEN=' + 't'.repeat(36) + (present ? '\nEXA_API_KEY=synthetic-reader-only' : '');
    testRun.run.mockImplementation(async () => ({ ok: true }));
    await import('../scripts/duty');
    expect(testRun.run).toHaveBeenCalledOnce();
    expect(testRun.run.mock.calls[0][1].maxCalls).toBe(90);
    expect(process.env.EXA_API_KEY).toBe(present ? 'synthetic-reader-only' : undefined);
    expect(log).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  } finally {
    process.argv = original;
  }
});
