import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const sha = 'a'.repeat(40);
function run(mode: string, args = ['发布 测试', '1:' + sha], locale = 'C') {
  const dir = mkdtempSync(join(tmpdir(), 'release-'));
  try {
    mkdirSync(join(dir, 'scripts'));
    mkdirSync(join(dir, '.git'));
    const script = join(dir, 'scripts/release.sh');
    copyFileSync('scripts/release.sh', script);
    symlinkSync(process.execPath, join(dir, 'node'));
    for (const tool of ['dirname', 'mktemp', 'grep', 'head', 'awk']) {
      symlinkSync('/usr/bin/' + tool, join(dir, tool));
    }
    writeFileSync(join(dir, 'calls'), '');
    const fake = (name: string, code: string) => writeFileSync(join(dir, name),
      '#!/bin/bash\necho "' + name + ' $*" >> "$TMPDIR/calls"\n' + code, { mode: 0o755 });
    fake('sleep', 'exit 0');
    fake('ps', 'if [[ $MODE == busy ]]; then echo "node /example/scripts/duty.ts private-value"; elif [[ $MODE == psError ]]; then exit 1; fi');
    fake('git', `
      if [[ $1 == --no-optional-locks ]]; then shift; fi
      case "$1" in
        branch) if [[ $MODE == branch ]]; then echo topic; else echo main; fi ;;
        status) if [[ $MODE == dirty ]]; then echo "?? file"; elif [[ $MODE == error ]]; then exit 1; fi ;;
        remote) echo https://github.com/example/project.git ;;
        fetch) ;;
        merge) [[ $MODE != conflict || $2 == --abort ]] ;;
        diff) [[ $MODE != drift ]] ;;
        rev-parse) echo bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb ;;
        *) exit 2 ;;
      esac`);
    fake('gh', `
      if [[ $2 == merge ]]; then echo done > "$TMPDIR/merged"; exit 0; fi
      state=OPEN; hash=$SHA; ci=SUCCESS; base=main
      case "$MODE:$3" in
        mismatch:* ) hash=wrong ;;
        closed:* ) state=CLOSED ;;
        pending:* ) ci=null ;;
        wrongBase:* ) base=topic ;;
        batch:2 ) ci=FAILURE ;;
        merged:* ) state=MERGED ;;
      esac
      if [[ -f $TMPDIR/merged ]]; then state=MERGED; fi
      echo '{"state":"'"$state"'","headRefOid":"'"$hash"'","baseRefName":"'"$base"'","mergeable":"MERGEABLE","statusCheckRollup":[{"name":"check","conclusion":"'"$ci"'"}]}'`);
    fake('npx', `
      [[ $MODE != merged ]] || exit 3
      case "$2" in
        deployments) echo '[{"created_on":"2026-01-01","versions":[{"version_id":"previous"}]}]' ;;
        d1) echo bookmark ;;
        rollback) exit 0 ;;
        *) exit 2 ;;
      esac`);
    fake('curl', `
      case "$*" in
        *echarts*) echo 600000 ;;
        *api/offers*) echo '${JSON.stringify({ offers: Array(201).fill({ id: 'example' }) })}' > "$6" ;;
        *app.js*) echo 'pSubscribe /api/votes' > "$6" ;;
        *subscriptions*) echo '{"enabled":true}' > "$6" ;;
        *calendar*) echo BEGIN:VCALENDAR > "$6" ;;
        *rss.xml*) if [[ $MODE == rollback ]]; then exit 28; fi; echo 200 ;;
        *) echo 200 ;;
      esac`);
    fake('npm', 'exit 0');
    const result = spawnSync('/bin/bash', [script, ...args], {
      encoding: 'utf8', env: { LC_ALL: locale, PATH: dir, TMPDIR: dir, MODE: mode, SHA: sha },
    });
    expect(result.status, result.stderr).toBe(mode === 'success' ? 0 : 1);
    expect(result.stdout + result.stderr).not.toContain('private-value');
    return readFileSync(join(dir, 'calls'), 'utf8');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

it.each(['branch', 'dirty', 'busy', 'psError', 'error'])('stops locally on %s', mode => {
  expect(run(mode)).not.toMatch(/gh |git (fetch|merge)|npm |npx /);
});
it.each(['mismatch', 'closed', 'pending', 'wrongBase', 'batch'])('checks the entire batch on %s', mode => {
  const log = run(mode, ['发布', '1:' + sha, '2:' + sha]);
  expect(log).toContain('gh pr view ' + (mode === 'batch' ? 2 : 1));
  expect(log).not.toMatch(/gh pr merge|git fetch|npm |npx /);
});
it('rejects abbreviated SHA', () => expect(run('', ['发布', '1:abc'])).not.toContain('gh '));
it('aborts a conflicting merge', () => expect(run('conflict')).toContain('git merge --abort'));
it('blocks unrelated local changes', () => {
  const log = run('drift');
  expect(log).toContain('git diff');
  expect(log).not.toMatch(/npm |npx /);
});
it('installs before reading rollback point and stops on failure', () => {
  const log = run('merged');
  expect(log).not.toMatch(/gh pr merge|migrations|npm run deploy/);
  expect(log).toMatch(/npm ci[\s\S]*npx wrangler deployments list/);
});

it('braces shell variables immediately before non-ASCII text', () => {
  expect(readFileSync('scripts/release.sh', 'utf8')).not.toMatch(/\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7f]/);
});

// The isolated environment omits the caller's locale. Exercise both explicitly on macOS Bash 3.2.
const utf8 = process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8';
it.each([
  ['success', 'C'], ['rollback', 'C'],
  ['success', utf8], ['rollback', utf8],
])('simulates deployment and self-checks: %s (LC_ALL=%s)', (mode, locale) => {
  const log = run(mode, undefined, locale);
  expect(log).toContain('--match-head-commit ' + sha);
  expect(log).toContain('npm ci');
  expect(log).toContain('npx wrangler d1 migrations apply ai-yangmao --remote');
  expect(log).toContain('npm run deploy -- --tag bbbbbbbbbbbb --message 发布 测试');
  expect(log).toContain('/rss.xml');
  expect(log.includes('npx wrangler rollback previous')).toBe(mode === 'rollback');
}, 20000);
