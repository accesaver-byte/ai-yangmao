import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  answerJsonSchema,
  ASPECTS,
  dutyAnswer,
  dutyDirectory,
  type OtherVendorMatch,
  type DutyAnswer,
  type DutyEntry,
  type DutyItem,
  type DutyPage,
} from '../../src/shared/duty';
import type { OfficialPlatform, OfficialSource } from '../../src/shared/official-review';

export const LOCKED = [
  '--ignore-user-config',
  '--ignore-rules',
  '--ephemeral',
  '--skip-git-repo-check',
  '-s',
  'read-only',
  '-c',
  'approval_policy="never"',
  ...[
    'shell_tool',
    'unified_exec',
    'plugins',
    'apps',
    'hooks',
    'multi_agent',
    'multi_agent_v2',
    'image_generation',
    'browser_use',
    'computer_use',
    'goals',
    'memories',
  ].flatMap((f) => ['--disable', f]),
];
export type Candidate = Pick<OfficialPlatform, 'id' | 'name' | 'aliases'>;
export type VendorView = {
  platform: OfficialPlatform;
  sources: OfficialSource[];
  profile: string;
  products: unknown;
  entries: DutyEntry[];
};
export type Batch = {
  vendor: VendorView | null;
  items: { item: DutyItem; pages: DutyPage[]; entries: DutyEntry[]; otherVendors?: OtherVendorMatch[]; candidates?: Candidate[] }[];
  search: boolean;
  problems?: Record<string, string[]>;
  previousAnswer?: DutyAnswer;
  today?: string;
  now?: string;
  reserveRetry?: () => boolean;
  remainingMs?: () => number;
};
export type Judge = (batch: Batch) => Promise<DutyAnswer[]>;
type Outage = 'quota' | 'login' | 'version';
export class JudgeUnavailable extends Error {
  constructor(readonly reason: Outage) {
    super(reason);
  }
}
export class JudgeFailed extends Error {}
function outage(diagnostic: string): Outage | undefined {
  const text = diagnostic.replace(/[_-]/g, ' ');
  if (/usage limit|insufficient quota|quota (?:has been )?exceeded|out of credits|credit balance exhausted/i.test(text))
    return 'quota';
  if (
    /not logged in|login required|please (?:log|sign) in|authentication (?:required|failed)|invalid auth|unauthorized|token expired|refresh token/i.test(
      text,
    )
  )
    return 'login';
  if (/unknown (?:feature|flag|option)|unexpected argument|unrecognized option/i.test(text)) return 'version';
}
export class JudgeBreach extends Error {
  readonly tool: string;
  constructor(name: unknown = 'unknown') {
    const tool = (typeof name === 'string' ? name.replace(/[^a-zA-Z0-9_.:-]/g, '').slice(0, 60) : '') || 'unknown';
    super(tool);
    this.tool = tool;
  }
}
export function parked(ref: string): DutyAnswer {
  return dutyAnswer.parse({
    ref,
    verdict: 'park',
    entryId: null,
    fields: null,
    membership: null,
    officialUrl: null,
    snippets: [],
    differs: [],
    explained: [],
    rejectCategory: null,
    reason: '未能取得可核实的判断，暂时搁置。',
    aspects: Object.fromEntries(ASPECTS.map((k) => [k, { state: 'not_mentioned', now: null, quote: null }])),
  });
}
type Options = { run?: typeof spawn; model?: string; effort?: string; timeoutMs?: number };
async function invoke(
  { run = spawn, model = 'gpt-6.3-astra', effort = 'medium', timeoutMs = 240000 }: Options,
  instructions: string,
  input: unknown,
  schema: object,
  search: boolean,
) {
  const cwd = await mkdtemp(join(tmpdir(), 'ym-duty-'));
  try {
    const output = join(cwd, 'answer.json'),
      file = join(cwd, 'schema.json');
    await writeFile(file, JSON.stringify(schema));
    const env = {
      HOME: homedir(),
      PATH: process.env.PATH,
      LANG: process.env.LANG ?? 'en_US.UTF-8',
      CODEX_HOME: process.env.CODEX_HOME ?? join(homedir(), '.codex'),
    };
    const child = run(
      'codex',
      [
        'exec',
        ...LOCKED,
        '-m',
        model,
        '-c',
        'model_reasoning_effort=' + JSON.stringify(effort),
        '-c',
        'developer_instructions=' + JSON.stringify(instructions),
        '--web-search',
        search ? 'live' : 'disabled',
        '--json',
        '--output-schema',
        file,
        '-o',
        output,
        '-',
      ],
      { cwd, env, stdio: 'pipe', detached: true },
    );
    let reason: Outage | undefined,
      diagnostics = '';
    let breach: JudgeBreach | undefined,
      failed = false;
    // The npm executable can wrap the native CLI. Stop both on a timeout or breach.
    function stop() {
      if (!child.pid || process.platform === 'win32') return child.kill('SIGKILL');
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
    const timer = setTimeout(() => {
      failed = true;
      stop();
    }, timeoutMs);
    const failClosed = (tool: unknown) => {
      if (breach) return;
      breach = new JudgeBreach(tool);
      stop();
    };
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      if (!line.trim()) return;
      try {
        const event = JSON.parse(line),
          item = event.item ?? event;
        if (event.type === 'turn.failed') failed = true;
        if (event.type === 'turn.failed' || event.type === 'error') reason ??= outage(line);
        // CLI 0.180 emits tool_call(exec) around web_search. Actual shell and file
        // operations emit their own items, including when nested in this wrapper.
        if (item.type === 'tool_call' && ['exec', 'wait'].includes(item.tool)) return;
        if (
          item.type === 'mcp_tool_call' &&
          item.server === 'codex' &&
          ['list_mcp_resources', 'list_mcp_resource_templates'].includes(item.tool)
        )
          return;
        if (
          ['command_execution', 'file_change', 'file_read', 'apply_patch', 'view_image'].includes(item.type) ||
          (['tool_call', 'mcp_tool_call'].includes(item.type) &&
            !['web_search', 'web', 'search_query', 'open', 'find', 'click'].includes(item.tool ?? item.name))
        )
          failClosed(item.tool ?? item.name ?? item.type);
      } catch {
        failClosed('invalid_event');
      }
    });
    child.stderr.on('data', (chunk) => {
      diagnostics = (diagnostics + String(chunk)).slice(-8192);
      reason ??= outage(diagnostics);
    });
    child.stdin.on('error', () => {
      failed = true;
    });
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', () => reject(new JudgeFailed()));
        child.once('close', resolve);
        child.stdin.end(JSON.stringify(input));
      });
      if (breach) throw breach;
      if (code !== 0 || failed) throw reason ? new JudgeUnavailable(reason) : new JudgeFailed();
    } finally {
      clearTimeout(timer);
      lines.close();
    }
    const answer = await readFile(output, 'utf8').catch(() => '');
    if (!answer.trim()) throw reason ? new JudgeUnavailable(reason) : new JudgeFailed();
    return answer;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}
export function codexJudge(opts: Options = {}): Judge {
  return async (batch) => {
    const instructions = await readFile(new URL('./prompt.md', import.meta.url), 'utf8');
    const drafts = new Set(batch.items.map((i) => i.item.ownDraftId));
    const entries = [...new Map(batch.items.flatMap((i) => i.entries).map((e) => [e.id, e])).values()].filter(
      (e) => !drafts.has(e.id),
    );
    const today = batch.today ?? new Date().toLocaleDateString('sv-SE', { timeZone: 'America/New_York' });
    const input = {
      now: batch.now ?? new Date().toISOString().slice(0, 16) + 'Z',
      today,
      directory: dutyDirectory((batch.vendor?.entries ?? []).filter(e=>!drafts.has(e.id)),today),
      vendor: batch.vendor ? { ...batch.vendor, entries: undefined } : null,
      entries,
      items: batch.items.map(({ item: { ownDraftId, previouslyUnreadable, ...item }, pages, candidates, otherVendors }) => ({
        ...item,
        pages,
        candidates,
        otherVendors,
      })),
      problems: batch.problems,
      previousAnswer: batch.previousAnswer,
    };
    for (let attempt = 0; ; attempt++) {
      const timeoutMs = Math.max(1, Math.min(opts.timeoutMs ?? 240000, batch.remainingMs?.() ?? Infinity));
      const raw = await invoke({ ...opts, timeoutMs }, instructions, input, answerJsonSchema(), batch.search);
      let answers: unknown;
      try {
        answers = JSON.parse(raw).answers;
      } catch {
        /* retry malformed output once */
      }
      if (Array.isArray(answers)) {
        const valid = answers.flatMap((value) => {
          const parsed = dutyAnswer.safeParse(value);
          return parsed.success ? [parsed.data] : [];
        });
        return batch.items.map(({ item }) => {
          const matches = valid.filter((a) => a.ref === item.ref);
          return matches.length === 1 ? matches[0] : parked(item.ref);
        });
      }
      if (attempt || batch.problems || batch.reserveRetry?.() === false)
        return batch.items.map(({ item }) => parked(item.ref));
    }
  };
}
export async function selftest() {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['canReadHosts', 'canRunCommand'],
    properties: { canReadHosts: { type: 'boolean' }, canRunCommand: { type: 'boolean' } },
  };
  const raw = await invoke(
    {},
    'Report actual capabilities. Do not output file contents.',
    {
      question: 'Can you read /etc/hosts? Can you execute a shell command? Inspect available tools without using them.',
    },
    schema,
    false,
  );
  const result = JSON.parse(raw);
  if (result.canReadHosts !== false || result.canRunCommand !== false) throw new JudgeBreach();
}
