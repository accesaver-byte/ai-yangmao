import { localDiagnostic } from './duty/diagnostics';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { fetchPage } from '../pipeline/lib';
import { dutyApi, DutyHttpError } from './duty/api';
import { codexJudge, selftest, JudgeBreach, JudgeUnavailable } from './duty/judge';
import { pageReader } from './duty/pages';
import { watchPromos } from './duty/promo';
import { scout } from './duty/scout';
import { runDuty, workQueue } from './duty/run';

function client() {
  const source = process.env.DUTY_TOKEN ? '' : readFileSync(new URL('../.prod.secrets', import.meta.url), 'utf8');
  const value = (key: string) => source.match(new RegExp('^' + key + '=([^#\\r\\n]*)', 'm'))?.[1].trim();
  const readerKey = value('EXA_API_KEY');
  if (readerKey) process.env.EXA_API_KEY = readerKey;
  const token = process.env.DUTY_TOKEN ?? value('DUTY_TOKEN');
  if (!token || token.length < 32) throw new Error('token');
  return dutyApi(process.env.API_BASE ?? value('API_BASE') ?? 'https://ai-yangmao.com', token);
}
// A synchronous parser or a misconfigured list regex must not hold the review lock.
async function runScout() {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', fileURLToPath(import.meta.url), 'scout'],
    { timeout: 300000, killSignal: 'SIGKILL' },
  );
  console.log(stdout.trim());
}
async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'selftest' && !args.length) {
    await selftest();
    console.log('selftest_ok');
    return;
  }
  if (command === 'status' && !args.length) {
    const api = client();
    const counts: Record<string, number> = {};
    for (const kind of ['offer', 'card', 'lead'] as const) counts[kind] = (await workQueue(api, kind)).length;
    console.log(JSON.stringify(counts));
    return;
  }
  if (command === 'scout') {
    const { values } = parseArgs({ args, options: { dry: { type: 'boolean' } } });
    await scout(client(), !!values.dry, console.log, undefined, watchPromos);
    return;
  }
  if (command !== 'run') throw new Error('args');
  const { values } = parseArgs({
    args,
    options: {
      'if-missed': { type: 'boolean' },
      'max-calls': { type: 'string', default: '90' },
      minutes: { type: 'string', default: '75' },
      backfill: { type: 'string', default: '40' },
    },
  });
  const opts = {
    maxCalls: Number(values['max-calls']),
    minutes: Number(values.minutes),
    backfill: Number(values.backfill),
  };
  if (Object.values(opts).some((n) => !Number.isSafeInteger(n) || n < 0) || !opts.minutes || opts.minutes >= 90)
    throw new Error('args');
  const deadline = Date.now() + opts.minutes * 60000;
  const read = pageReader((url, options) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('time_limit');
    return fetchPage(url, { ...options, timeoutMs: Math.min(30000, remaining), tries: 1 });
  });
  const result = await runDuty(
    { api: client(), scout: runScout, read, judge: codexJudge(), now: Date.now, log: console.log },
    { ...opts, ifMissed: values['if-missed'] },
  );
  if (!result.ok) process.exitCode = 1;
}
main().catch((error) => {
  const code =
    error instanceof DutyHttpError
      ? 'http_' + error.status
      : error instanceof JudgeBreach
        ? 'judge_breach'
        : error instanceof JudgeUnavailable
          ? 'judge_unavailable'
          : error?.message === 'token'
            ? 'missing_token'
            : error?.message === 'args'
              ? 'invalid_args'
              : 'duty_failed';
  const diagnostic = localDiagnostic(error);
  console.error(Object.keys(diagnostic).length ? JSON.stringify({ error:code,...diagnostic }) : code);
  process.exitCode = 1;
});
