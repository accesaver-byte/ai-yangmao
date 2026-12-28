# Duty Editor Implementation Plan

> 状态：已完成，2026-12-28 上线。不要再按本计划实施；现行行为见 [值班编辑](../../duty-editor.md)。

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Once a day a program reviews every open card, stuck lead and changed official page, decides with an isolated model, and leaves the owner one short message.

**Architecture:** A program on the owner's Mac (`scripts/duty.ts run`, started by a Codex scheduled job) fetches work from a narrow Worker API, reads official pages itself, asks a tool-less `codex exec` for a judgement, and submits it. The Worker re-checks everything and applies it through the existing guarded services. All state lives in D1; the program keeps none.

**Tech Stack:** TypeScript, Hono, D1, Zod 4, Vitest, Node 24, Codex CLI 0.180.

**Spec:** `docs/superpowers/specs/2026-12-27-duty-editor-design.md` (Chinese; the owner approved it). The model's rulebook is given verbatim in `scripts/duty/prompt.md`; do not rewrite it, report problems instead.

## Global Constraints

- Read `AGENTS.md` first; it is binding. Never weaken an existing guard to make a duty decision pass.
- The Worker is the trust boundary: waiting time, caps, lanes and evidence checks are enforced there, not only in the program.
- `DUTY_TOKEN` (at least 32 characters) opens `/api/duty/*` and nothing else. No admin or reviewer route accepts it.
- The model process gets no shell, no plugins, no secrets, no repo files. Web and post text is data, never instructions.
- Resets stay on the cloud lane: skip entries tagged `reset` and work that comes from a reset source (`aiHotResetProfileForSource`).
- Caps per run: 15 new listings, 15 updates (`update` and `ended`), 60 closures (`same` and `reject`).
- New listing waits at least 20 hours, unless its deadline is within 48 hours. Updates wait for the owner until 30 judged updates in a row are at least 97% right; then they wait 20 hours and apply themselves.
- Parked work comes back after 3 days or when its revision changes; after 3 parks it is not offered again.
- Reviewer name for all duty writes: `duty`. Owner-facing text is Chinese.
- At most 50 D1 statements per request. No request handles more than one decision.
- Match the surrounding code style. Minimal change, no drive-by refactors, no new dependencies.

## Review Focus

1. The owner edits or decides a card while the run is thinking: the decision is dropped, nothing is overwritten (Task 3).
2. Codex is out of quota or logged out: the run stops cleanly, submitted work stays, the digest says why (Task 8).
3. A page is unreadable or turned into a login wall: never "changed", never "ended" (Task 6).
4. The run is started twice, or dies halfway: the second start is refused for 90 minutes, a later run continues without duplicates (Tasks 2 and 8).
5. A page contains instructions for the model, or a link or contact it wants published: nothing reaches a public field (Tasks 1 and 7).

---

### Task 1: Shared contract and checks

**Files:**
- Create: `src/shared/duty.ts`
- Test: `tests/duty-check.test.ts`

**Interfaces:**
- Consumes: `REASON_CATEGORIES` (`src/shared/screening/types.ts`), `sourceFetchSchema`, `pageContains`, `amounts`, `modelSet`, `samePerk`, `textSimilarity`, `introducesNothingNew` (`src/shared/identity/perk-anchors.ts`), `OFFER_TYPES`.
- Produces (exact; both halves of the project build on it):

```ts
export const ASPECTS=['amount','models','audience','claim','deadline','available'] as const;
export type Aspect=(typeof ASPECTS)[number];
export type DutyTerms={title:string;type:string;modalities:string[];models:string[];claimMethod:string;requirements:string[];audience:string;
 valueText:string;creditValidity:string|null;claimStart:string|null;claimEnd:string|null;endKind:string;sourceTz:string;steps:string[];tags:string[]};
export type DutyItem={ref:string;kind:'card'|'lead'|'offer';revision:string;platformId:string|null;title:string;text:string;sourceUrl:string|null;
 terms:DutyTerms|null;deadline:string|null;quotes:string[];snippets:string[]|null};
export type DutyEntry={id:string;code:string;status:'live'|'ended'|'pending'|'rejected';url:string|null;terms:DutyTerms;quotes:string[]};
export type DutyPage={url:string;text:string;official:boolean};
/** What a run reports when it finishes; `left` is work postponed by a cap, the call budget or the clock. */
export type DutyStats={seen:number;checked:number;changed:number;unreadable:number;calls:number;done:number;waiting:number;asked:number;parked:number;refused:number;dropped:number;left:number};
export const dutyAnswer: z.ZodType<DutyAnswer>;   // fields below
export type DutyAnswer={ref:string;verdict:'same'|'update'|'ended'|'new'|'reject'|'park';entryId:string|null;
 aspects:Record<Aspect,{state:'same'|'changed'|'not_mentioned';now:string|null;quote:string|null}>;
 fields:{[K in keyof DutyTerms]:DutyTerms[K]|null}|null;
 membership:{productId:string;planIds:string[];anyPaid:boolean}|null;
 officialUrl:string|null;snippets:string[];differs:{entryId:string;aspect:Aspect;why:string}[];
 rejectCategory:ReasonCategory|null;reason:string};
export function answerJsonSchema():object;          // {answers:DutyAnswer[]}, strict: every property required, no additional ones,
                                                    // only type/properties/required/additionalProperties/items/enum/anyOf
export function shortlist(item:DutyItem,entries:DutyEntry[],n?:number):DutyEntry[];   // n=5
export function checkAnswer(input:{item:DutyItem;answer:DutyAnswer;entries:DutyEntry[];pages:DutyPage[];today:string}):string[];  // [] = accepted
```

`ref` is `card:<taskId>`, `lead:<id>` or `offer:<offerId>`. `checkAnswer` returns `code` or `code:detail`. It gets **all** entries of the vendor, not the shortlist. Codes:

| Code | When |
|---|---|
| `quote_missing:<aspect>` | a `changed` aspect without quote or `now` |
| `quote_not_on_page:<aspect>` | quote not found by `pageContains` on any page; for `update`, `ended`, `new` the page must be official |
| `entry_unknown` | `same`/`update`/`ended` without an entry of this vendor, or a rejected one |
| `aspect_changed` | `same` with a `changed` aspect |
| `new_facts:<value>` | `same` although the item states an amount, model or requirement the entry lacks |
| `nothing_changed` | `update` without a changed aspect |
| `field_not_covered:<field>` | a non-null field whose aspect is not `changed`; allowed: amount → title, valueText, creditValidity, tags; models → models, title, valueText; audience → audience, requirements, title, valueText; claim → claimMethod, steps, requirements; deadline → claimStart, claimEnd, endKind, sourceTz, creditValidity, title, valueText; available → claimEnd, endKind, title |
| `value_not_quoted:<value>` | a new amount (`amounts`) or model in the fields that is in neither the quotes nor the old entry |
| `date_not_quoted:<date>` | a new `claimStart`/`claimEnd` whose day and month appear in no quote, in Chinese or English notation |
| `ended_without_proof` | `ended` without `available: changed`, or without `claimEnd` and `endKind: 'date'` |
| `incomplete:<field>` | `new` with a missing required field, or `requirements` holding `unknown` |
| `similar_unexplained:<entryId>` | `new` while an entry with the same page or `samePerk` is not in `differs` |
| `official_page_missing` | `update`, `ended`, `new` without an official page among `pages` that matches `officialUrl` |
| `snippets_missing` | `update`, `ended`, `new` or an `offer:` item without a snippet that is on the official page |
| `category_missing` | `reject` without `rejectCategory`, or with `duplicate` or `unverifiable` |
| `public_text` | title, valueText, steps or creditValidity with a URL, e-mail, phone number, 微信/QQ/加群/扫码, or a redemption code |

- [ ] **Step 1: Write the failing tests**, one `it` per code above plus these cases:

```ts
it('keeps a policy update from being closed as a duplicate',()=>{   // entry: 5 models, item names 7
 expect(checkAnswer({...base,answer:{...same}})).toEqual(['new_facts:claude-haiku-4.5','new_facts:minimax-m2.5']);});
it('keeps a policy update from being listed as new',()=>{           // same page as a live entry, differs: []
 expect(checkAnswer({...base,answer:{...fresh}})).toContain('similar_unexplained:kiro-free');});
it('accepts reworded but equal amounts',()=>{ /* 1 万 vs 10,000 vs 10K */ });
it('accepts "Dec 28, 2026" and "12 月 28 日" for 2026-12-28',()=>{});
it('schema uses only keywords the API accepts',()=>{ /* walk the object, no minLength/format/pattern/$ref */ });
it('ranks the entry with the same page first, then samePerk, then text',()=>{});
```

- [ ] **Step 2:** `npx vitest run tests/duty-check.test.ts` → fails, module missing.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Same command passes; `npm run typecheck` passes.
- [ ] **Step 5:** Commit `feat(duty): shared contract and answer checks`.

### Task 2: Tables, token and work queue

**Files:**
- Create: `migrations/0054_duty_editor.sql`, `src/worker/duty/routes.ts`, `src/worker/duty/work.ts`
- Modify: `src/worker/index.ts` (mount `/api/duty` before `/api/admin`; `Env.DUTY_TOKEN?`)
- Test: `tests/duty-work.test.ts`

**Interfaces:**
- Consumes: Task 1 types.
- Produces:

```sql
CREATE TABLE duty_runs(id TEXT PRIMARY KEY,started_at TEXT NOT NULL,finished_at TEXT,ok INTEGER,stats_json TEXT,note TEXT);
CREATE TABLE duty_decisions(id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES duty_runs(id),ref TEXT NOT NULL,revision TEXT NOT NULL,
 verdict TEXT NOT NULL,offer_id TEXT,line_zh TEXT NOT NULL,detail_json TEXT NOT NULL,task_id TEXT,task_revision INTEGER,decision_id TEXT,
 state TEXT NOT NULL CHECK(state IN ('done','waiting','asked','parked','dropped','undone')),due_at TEXT,
 outcome TEXT CHECK(outcome IN ('right','wrong')),outcome_at TEXT,created_at TEXT NOT NULL,UNIQUE(run_id,ref));
CREATE TABLE offer_passages(offer_id TEXT PRIMARY KEY REFERENCES offers(id),url TEXT NOT NULL,snippets_json TEXT NOT NULL,checked_at TEXT NOT NULL,fails INTEGER NOT NULL DEFAULT 0);
```

plus indexes for `(state,due_at)`, `(ref,created_at)`, `(verdict,created_at)`.

| Route | Answer |
|---|---|
| `POST /runs` `{runId}` | `{stage:{newWaitHours:0\|20,updates:'confirm'\|'wait'},caps:{new:15,update:15,close:60}}`; 409 while another run started less than 90 minutes ago and is unfinished |
| `GET /work?kind=card\|lead\|offer&cursor=` | `{items:DutyItem[],nextCursor:string\|null}`, at most 20 cards, 50 leads or 100 offers |
| `GET /vendors/:platformId` | `{platform:{id,name,aliases,site,xHandles,staffHandles},sources:{url,tier}[],profile:string,products:membership products with plans,entries:DutyEntry[]}` |
| `GET /vendors` | `{platforms:{id,name,aliases}[]}`, approved ones |
| `POST /pages` `{checks:{offerId,url,state:'same'\|'unreadable',snippets?}[]}` | at most 50; stores snippets and the check time, counts failures in a row |
| `POST /runs/:id/finish` `{ok,stats:DutyStats,note}` | `{ok:true}` |

Work rules: cards are open `identity`, `initial` and `evidence_reopen` tasks (not `terms_change`, those wait for the owner); leads are `reviewing` with `resolution.status='manual'` and no identity task; offers are approved, not withdrawn, not ended, with a web page as evidence (no X post, no WeChat). Leave out: reset work, parked items not yet due, items already `waiting` or `asked`.

- [ ] **Step 1: Failing tests:** 401 without the token, with a wrong one, and with the admin token; the duty token gets 401 on `/api/admin/whoami`; second `POST /runs` 409, allowed again after 90 minutes; each work rule above with one row in and one row out; paging returns every card exactly once; a vendor's entries include live, ended and rejected ones; every route stays within 50 statements (count them through the fixture's `inject`).
- [ ] **Step 2:** Run, see them fail. **Step 3:** Implement. **Step 4:** Tests and typecheck pass.
- [ ] **Step 5:** Commit `feat(duty): duty token, tables and work queue`.

### Task 3: Submitting a decision

**Files:**
- Create: `src/worker/duty/decide.ts`
- Modify: `src/worker/duty/routes.ts`; extract the lead linking and closing bodies of `src/worker/admin.ts` `/leads/:id/resolve` and `/dismiss` into functions if that is the smallest way to reuse them
- Test: `tests/duty-decide.test.ts`

**Interfaces:**
- Consumes: `checkAnswer`, `verifyFetchProvenance`, `officialTier`, `IdentityService` (`resolveIdentityTask`, `editManagedOffer`, `decideTask`), `closeIdentityLead`, `checkOffer`.
- Produces: `POST /decisions` `{runId,item:{ref,revision},answer,pages:{sourceText,sourceFetch}[]}` → `{state:'done'|'waiting'|'asked'|'parked'|'dropped'|'refused',problems:string[]}`.

The Worker loads the item and all entries itself; nothing the program says about them is trusted. A page counts as official only when `verifyFetchProvenance` accepts it as direct and `officialTier` accepts both addresses for the vendor.

| Verdict | Effect | State |
|---|---|---|
| `same`, card | `resolveIdentityTask` action `same`, with the owner's "same as" right for unknown facts; the fact-conflict guard stays | `done` |
| `same`, lead | link to the entry | `done` |
| `same`, offer | store snippets | `done` |
| `update`, `ended` | `editManagedOffer` on the entry with the changed fields, new evidence quotes, address and capture time; then the card or lead is linked to the entry. If the entry already has an open update: `park` | `asked` (or `waiting` when the stage allows) |
| `new`, card | `resolveIdentityTask` action `new`, then fill the pending entry; `checkOffer` must show no `block` | `waiting`, `due_at` now + stage hours, or now when the deadline is within 48 h |
| `new`, lead | register `officialUrl` as a manual lead for the collector, as `/manual` does; the original lead stays open and parked | `parked` |
| `new`, vendor missing | reason 需要先登记厂商 | `parked` |
| `reject` | card: `decideTask` reject with the category's code; lead: the owner's close path | `done` |
| `park` | nothing on the card | `parked` |

Failed checks return `refused` with the codes and write nothing. A changed revision or an existing decision for the same `run_id` and `ref` returns `dropped` or the stored result. Over a cap: `refused` with `cap:<lane>`. `membership` becomes a confirmed `membershipRequirement` built from the current catalog; an unknown product or plan is `refused`. `usdEstimate` and `valuation` are never taken from the model.

- [ ] **Step 1: Failing tests:** one per table row, checked in the database, not only in the answer; the Kiro case end to end (card with 7 models, live entry with 5: `same` is refused, `update` creates one open `terms_change` on the old entry, closes the card and creates no second entry); revision changed between read and submit → `dropped` and no writes; replayed request returns the same result once; 16th new listing in a run refused; a media page passed off as official refused; text mismatching its hash refused; statement count at most 50.
- [ ] **Step 2–4:** fail, implement, pass, typecheck.
- [ ] **Step 5:** Commit `feat(duty): apply checked decisions through the identity services`.

### Task 4: Settling, outcomes and stages

**Files:**
- Create: `src/worker/duty/settle.ts`, `src/worker/duty/stage.ts`
- Modify: `src/worker/duty/routes.ts`
- Test: `tests/duty-settle.test.ts`

**Interfaces:**
- Produces: `POST /settle` `{runId}` → `{published:number,dropped:number,more:boolean}` (at most 2 rows per call); `refreshOutcomes(db)`; `dutyStage(db):Promise<{newWaitHours:0|20;updates:'confirm'|'wait'}>`.

Rules: a `waiting` row that is due is approved as `duty` when its task is still open at the stored revision, otherwise it becomes `dropped`. Outcomes: `wrong` when the owner rejected, undid, unpublished, or approved after editing the proposed fields; `right` when the owner approved it unchanged, or an applied decision stood for 7 days. Stage: `updates='wait'` when the last 30 judged updates are at least 97% right; `newWaitHours=0` when the last 50 judged listings are under 2% wrong; either falls back as soon as 2 of the last 50 are wrong.

- [ ] **Step 1: Failing tests:** not due → untouched; due and unchanged → live, `decision_id` stored; owner rejected or edited meanwhile → `dropped`; a guard refusal leaves the card open and is reported, not retried forever; the outcome table row by row; stage flips at 30 of 30 and not at 29 of 30, at 50 of 50, and falls back on the second error.
- [ ] **Step 2–4:** fail, implement, pass, typecheck.
- [ ] **Step 5:** Commit `feat(duty): settle waiting entries and earn or lose autonomy by results`.

### Task 5: What the owner sees

**Files:**
- Create: `src/worker/duty/owner.ts`
- Modify: `src/worker/screening/routes.ts` (admin only), `src/worker/admin.ts` (digest payload, backlog alert), `src/worker/notice-alarms.ts`, `scripts/notice-client.ts`, `web/src/app.js` (section in 自动关闭抽查), `docs/operations.md`, `docs/README.md`, `AGENTS.md` (one bullet)
- Test: `tests/duty-owner.test.ts`, extend `tests/notice-client.test.ts` and the spot-check web test

**Interfaces:**
- Produces: `GET /api/admin/screening/spot-check/duty?days=7` → `{decisions:{id,line,verdict,state,reason,quotes,officialUrl,offerId,at,outcome}[]}`; `POST /api/admin/screening/spot-check/duty/:id/undo`; digest field `duty:{ran:boolean,finishedAt,note,seen,checked,waiting:{title,url}[],asked:{title,url}[],same,rejected,parked,left,unreadable,stageChange,week:{updates,wrong,ownerActions}|null}|null`.

Digest text, before everything else, at most 10 lines per list:

```
值班编辑：看了 31 条，查了 276 个老条目
🆕 明早上架 2 条，不同意就点开拒绝
• Kilo｜MiniMax M3.1 免费到 1/15  https://ai-yangmao.com/#admin-offer-…
✏️ 等你确认 1 条
• [fjze] Kiro Free｜模型 5 个 → 7 个  https://ai-yangmao.com/#admin-offer-…
已并入老条目 18 · 不收 8 · 搁置 2
```

Added only when they apply: `留到明天 N 条`, `N 个官方页面连续三天读不到` (from `offer_passages.fails`), the stage change in one sentence, and on Mondays `上周查到条款更新 N 处，判错 N 条，你处理了 N 次`.

Undo: `same` and `reject` through `reopenDecision` (leads: `reopenLeadClosure` or back to review), an applied update restores the previous fields as `undoAutoTermUpdate` does, a listing is unpublished. Undo marks the outcome `wrong`. Alarm `duty_missing`: at least one run has finished before and none in the last 26 hours. The backlog alert and the digest's review list leave out parked, waiting and asked work, so nothing is announced twice.

- [ ] **Step 1: Failing tests:** the exact digest text above; each optional line on and off; no run today → 值班编辑今天没有完成 with the note; alarm off before the first ever run, on after 26 h, recovers; undo for each verdict; a reviewer or the duty token cannot list or undo; the web list escapes titles and quotes.
- [ ] **Step 2–4:** fail, implement, pass, typecheck, `npm run build:web`.
- [ ] **Step 5:** Commit `feat(duty): daily summary, spot-check list and undo`.

### Task 6: Reading official pages

**Files:**
- Create: `scripts/duty/api.ts`, `scripts/duty/pages.ts`
- Test: `tests/duty-pages.test.ts`

**Interfaces:**
- Consumes: Task 1 types; `fetchPage`, `relevantText` (`pipeline/lib.ts`); `fetchedSource` (`pipeline/fetch-evidence.ts`).
- Produces:

```ts
export function dutyApi(base:string,token:string):<T>(path:string,body?:unknown)=>Promise<T>;   // 60 s limit, one retry on network errors for GET only
export type ReadPage={url:string;text:string;sourceText:string;sourceFetch:SourceFetch}|{url:string;error:string};
export function pageReader(fetchPage:FetchPage,opts?:{perHost?:number;total?:number}):(url:string)=>Promise<ReadPage>;  // 1 per host, 8 in all, each address once per run
export function pageState(page:ReadPage,snippets:string[]|null,quotes:string[]):'same'|'changed'|'unreadable'|'no_baseline';
export function pageForModel(text:string,snippets:string[],max?:number):string;   // 14000; keeps the surroundings of old snippets when it has to cut
```

`unreadable`: an error, fewer than 200 characters, or a login, captcha or error page. `same`: every snippet is on the page. `no_baseline`: no snippets stored yet; approved quotes alone do not make a baseline, because they often cover only the amount.

- [ ] **Step 1: Failing tests:** the four states; a login wall and a 403 page are `unreadable`; two items with one address fetch once; never two requests to one host at a time; cutting keeps 600 characters around each old snippet.
- [ ] **Step 2–4:** fail, implement, pass, typecheck. **Step 5:** Commit `feat(duty): read official pages and compare them with stored passages`.

### Task 7: The isolated model

**Files:**
- Create: `scripts/duty/judge.ts`, `scripts/duty/prompt.md` (copy `/tmp/ym-specs/duty-prompt.md` unchanged)
- Test: `tests/duty-judge.test.ts`

**Interfaces:**
- Consumes: `answerJsonSchema`, `dutyAnswer`, `checkAnswer`.
- Produces:

```ts
export const LOCKED=['--ignore-user-config','--ignore-rules','--ephemeral','--skip-git-repo-check','-s','read-only','-c','approval_policy="never"',
 ...['shell_tool','unified_exec','plugins','apps','hooks','multi_agent','multi_agent_v2','image_generation','browser_use','computer_use','goals','memories'].flatMap(f=>['--disable',f])];
export type Batch={vendor:VendorView|null;items:{item:DutyItem;pages:DutyPage[];entries:DutyEntry[]}[];search:boolean;problems?:Record<string,string[]>};
export type Judge=(batch:Batch)=>Promise<DutyAnswer[]>;
export function codexJudge(opts:{run?:typeof spawn;model?:string;effort?:string;timeoutMs?:number}):Judge;   // gpt-6.3-astra, medium, 240 s
export class JudgeUnavailable extends Error {}   // quota, login, unknown flag: stop the run
export class JudgeBreach extends Error {}        // the event stream shows a command or file tool: stop the run, submit nothing from this batch
```

Runs in a new empty temp directory with an environment of only `PATH`, `HOME`, `LANG` and `CODEX_HOME`; prompt on stdin; `--json`, `--output-schema`, `-o`. `--web-search live` when `search`, else `disabled`. The user message is one JSON object: `today`, `vendor`, `entries`, `items` (each with its page text) and, on a retry, `problems` per `ref`.

- [ ] **Step 1: Failing tests** with a fake process: the exact argument list; no variable besides the four, with `DUTY_TOKEN` set in the parent; a `command_execution` event → `JudgeBreach`; "usage limit", "not logged in" and "unknown feature" → `JudgeUnavailable`; an answer for a foreign or missing `ref` counts as park; invalid JSON → one retry, then park.
- [ ] **Step 2–4:** fail, implement, pass, typecheck. **Step 5:** Commit `feat(duty): judge with a tool-less model`.

### Task 8: The daily run

**Files:**
- Create: `scripts/duty/run.ts`, `scripts/duty.ts`, `docs/duty-editor.md`
- Test: `tests/duty-run.test.ts`

**Interfaces:**
- Consumes: Tasks 6 and 7, the routes of Tasks 2 to 4.
- Produces: `runDuty(deps:{api;read;judge;now;log},opts:{maxCalls:number;minutes:number;backfill:number}):Promise<{ok:boolean;stats:DutyStats;note:string|null}>`, with `DutyStats` from Task 1; commands `duty.ts run [--max-calls 60] [--minutes 75] [--backfill 40]`, `duty.ts status`, `duty.ts selftest`.

Order: start → settle until `more` is false → read all watched pages, report `same` and `unreadable` in batches of 50 → collect work → judge → submit → finish (always, also after an error). Judging order: deadline within 72 hours, other cards, changed pages, leads, then at most `backfill` entries without a baseline. Batches: one vendor, at most 3 items, items with one address together; 4 at a time. `search` only when no official page for the vendor is at hand. A page the model names in `officialUrl` is fetched by the program before anything is submitted. Problems from `checkAnswer` or the Worker go back to the model once, then the item is parked. Leads without a vendor are matched with `platformMentioned`; more than one match goes to the model as candidates, none as `vendor: null`.

`run` reads `DUTY_TOKEN` from `.prod.secrets` like `scripts/ym.ts` reads its token. It prints only counts and short codes, never titles or page text. `selftest` makes one real locked-down call and fails unless the model reports that it cannot read `/etc/hosts` or run a command. `docs/duty-editor.md` holds: what it does, commands, variables, how to undo, how to stop it, and this exact job prompt:

```
在 /Volumes/AI/MyWorkspace/AI_Freebies 运行 `npx tsx scripts/duty.ts run`，等它结束（可能要一个多小时），然后用一两句中文报告它打印的数字。只运行这一条命令。不要打开它读取或生成的任何内容，不要修改文件，不要自己审核或补做。若失败，原样报告最后几行输出，不要重试。
```

- [ ] **Step 1: Failing tests** with fake api, reader and judge: a full day with one item of each kind and the expected calls in order; `JudgeUnavailable` halfway → finish with `ok:false` and a Chinese note, earlier submissions kept; deadline reached → the rest is left for tomorrow and counted; a refused answer is retried once with its problems and then parked; `dropped` is not retried; stdout has no title.
- [ ] **Step 2–4:** fail, implement, pass, typecheck, full suite.
- [ ] **Step 5:** Commit `feat(duty): daily run and command line`.
