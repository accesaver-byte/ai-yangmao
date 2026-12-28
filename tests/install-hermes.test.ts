import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

// 临时 HOME 与假 hermes：不触碰真实定时任务。
let home: string;
const A = '123456789012345678', B = '876543210987654321';
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'install-hermes-'));
  mkdirSync(join(home, 'bin'));
  writeFileSync(join(home, 'bin/hermes'), '#!/bin/sh\necho "$@" >> "$HOME/calls"\n');
  chmodSync(join(home, 'bin/hermes'), 0o755);
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

function install(channel?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}` };
  delete env.YM_HERMES_DISCORD_CHANNEL;
  if (channel !== undefined) env.YM_HERMES_DISCORD_CHANNEL = channel;
  rmSync(join(home, 'calls'), { force: true });
  const run = spawnSync('bash', ['scripts/install-hermes.sh'], { env, encoding: 'utf8' });
  const calls = existsSync(join(home, 'calls')) ? readFileSync(join(home, 'calls'), 'utf8') : '';
  return { status: run.status, stderr: run.stderr, targets: [...calls.matchAll(/--deliver (\S+)/g)].map(m => m[1]) };
}
const scripts = () => ['watch', 'digest'].map(n => join(home, `.hermes/scripts/ai-yangmao-${n}.sh`));
const exported = () => scripts().map(f => readFileSync(f, 'utf8').match(/^export YM_HERMES_DISCORD_CHANNEL=(.*)$/m)?.[1]);

it('defaults to Telegram, then keeps a chosen Discord channel until it is changed or cleared', () => {
  expect(install()).toMatchObject({ status: 0, targets: ['telegram', 'telegram'] });
  expect(exported()).toEqual([undefined, undefined]);
  for (const [channel, want] of [[A, A], [undefined, A], [B, B], [undefined, B]] as const) {
    expect(install(channel)).toMatchObject({ status: 0, targets: [`discord:${want}`, `discord:${want}`] });
    expect(exported()).toEqual([want, want]);
  }
  for (const f of scripts()) {
    expect(spawnSync('bash', ['-n', f]).status).toBe(0);
    expect(readFileSync(f, 'utf8')).toContain(`AI_YANGMAO_DIR="\${AI_YANGMAO_DIR:-${process.cwd()}}"`);
  }
  expect(install('')).toMatchObject({ status: 0, targets: ['telegram', 'telegram'] });
  expect(exported()).toEqual([undefined, undefined]);
});

it('rejects a malformed channel before changing anything', () => {
  expect(install('oops')).toMatchObject({ status: 2, targets: [] });
  expect(existsSync(join(home, '.hermes'))).toBe(false);
});

it('isolates the hourly catch-up from notification output and exit status', async () => {
  const bin = join(home, 'node_modules/.bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'tsx'), `#!/bin/sh
if [ "$1" = scripts/duty.ts ]; then
  echo "$* $PATH"
  echo isolated >&2
  exit 1
fi
if [ "$2" = health ]; then echo reminder; fi
exit 1
`, { mode: 0o755 });
  const result = spawnSync('bash', ['integrations/hermes/scripts/ai-yangmao-watch.sh'], {
    env: { HOME: home, AI_YANGMAO_DIR: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8',
  });
  expect(result).toMatchObject({ status: 0, stdout: 'reminder', stderr: '' });
  const log = join(home, '.hermes/logs/ai-yangmao-duty.log');
  await expect.poll(() => existsSync(log) ? readFileSync(log, 'utf8') : '').toBe(
    'scripts/duty.ts run --if-missed /opt/homebrew/bin:/usr/bin:/bin\nisolated\n',
  );
});
