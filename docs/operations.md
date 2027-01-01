# 运维说明

校对日期：2026-12-28。本文描述现役命令和源码机制；当次线上版本、任务和未完成项见最近的[整理凭证](closeout-2026-12-28.md)。字段与业务口径由[数据合同](data-contract.md)维护，文档职责见[索引](README.md)。

## 身份改造发布状态

第二、第三阶段的七个增量和后续修复已合并并发布；最初的 off 兼容上线只记录于[2026-10-10发布凭证](dedupe-release-2026-10-10.md)。强制身份去重、模型辅助和受控历史合并的后续启用及真实历史回放边界见[身份启用验证](dedupe-activation-2026-10-11.md)。运行开关、迁移台账和生产版本每次发布前实时核对，不能把旧 off 快照当当前状态。

关闭身份写入仍须保留 canonical、通知映射和缓存 generation 读取；保留全部新表和原记录，禁止为回滚删除人工决定或释放 pending/unknown 送达。历史合并只能先输出 planHash 与冲突报告，再按具体授权执行；运行预算不可因文档同步扩大。

## 查询、审核与权限

从项目根目录运行。`scripts/ym.ts`读取忽略的`.prod.secrets`；审核脚本也支持环境变量`ADMIN_TOKEN`。凭据值不进入日志、文档或提交。

```bash
npx tsx scripts/ym.ts queue
npx tsx scripts/ym.ts show <短码>
npx tsx scripts/ym.ts health --verbose
npx tsx scripts/ym.ts digest
npx tsx scripts/ym.ts urgent
npx tsx .claude/skills/yangmao-review/scripts/offer.ts plan <短码> patch.json
```

以上为读取/预览。完整补字段、memo、suggest、approve、reject、retest、unpublish见[审核技能](../.claude/skills/yangmao-review/SKILL.md)。`apply`默认保持待审，`suggest`只写建议，`--approve`须有条目批准授权。`ym edit`不含models、tags、usdMax、steps、完整evidence、publishedAt；`ym add`只补线索，后续研判才形成条目。

| 权限 | 审核员 | 管理员 |
|---|---|---|
| 读取队列/线索/条目，编辑/审批/建议/核验记录/复测 | 可 | 可 |
| 线索忽略/重试/补录，提交信源或平台 | 可 | 可 |
| 下架/撤回、平台准入、启用自动上架 | 不可 | 可 |
| 查看紧急队列 / 调整全局紧急排序 | 仅查看 | 可 |
| 健康/分析、发送通知、处理送达台账 | 不可 | 可 |

条目页「✏️ 在线编辑」（2026-10-18）：本浏览器已用管理员或审核员密钥登录时显示，复用审核卡片的编辑表单，经 `GET/POST /api/admin/offers/:ref(/edit)` 按审核版本保存，会员选择保存时目录过期返回 409，批准按当前目录核对产品与套餐、核实状态、归属和展示文字，保留原版本号；身份管理的条目保存为待发布修改，须在同一面板按新版本点“通过”才公开，审核员同样不能下架或标亲测。以`src/worker/admin.ts`的`REVIEWER_ALLOWED`为准。`REVIEWER_TOKENS`使用name:token列表，令牌至少16字符。2026-12-28 起没有审核员，线上未设置这一项，后台只认 `ADMIN_TOKEN`，以后要加人再设置。角色能力不扩大本次任务授权。平台准入不等于条目批准；`reject`对已上架条目持久保存被拒证据后移除更新提案，误收条目用`unpublish`，官方明确撤回用`withdraw`并保存官方链接及理由。

## GitHub 协作与 Actions 凭据保护

`main` 的 `protect-main` 规则要求 PR、至少 1 个批准、代码所有者审核和 `check` 检查通过；新提交会撤销旧批准，审核讨论必须解决。`.github/CODEOWNERS` 将全部文件（包括它自身及工作流）指定给 `@accesaver-byte`。另设主分支更新限制，仅仓库所有者可通过 PR 合并；协作者不能直接推送或自行合并，部署密钥和 GitHub App 不再豁免。所有者自己发起的 PR 无法自我批准，只能由所有者账号豁免合并；普通协作者没有此权限。

2026-12-28 起管理员长期授权代理使用这项豁免。条件有两个：写代码的代理之外，有一个独立代理审核同意；本地测试和云端 `check` 都通过。命令是 `gh pr merge <编号> --merge --admin --match-head-commit <审过的完整提交号>`。审核后又有新提交的要重审，条件不满足时先问管理员。

采集、纠正归纳、两项真实模型回归及凭据验收共用 `production` Environment：仅允许 `main` 分支，不设置 required reviewers 或等待时间。已审核合入 `main` 的代码可自动取用环境凭据运行，开发分支仍不能取用。敏感凭据仅保存在环境 Secrets，仓库级同名副本必须为空；增加新凭据时也遵循此规则，不能放回仓库级 Secrets。

**定时采集、纠正归纳、模型回归和凭据验收均无需点击 Review deployments；定时任务按调度自动执行，手动补跑也直接运行。** 人工审核保留在代码 PR 合并环节，不对已批准代码的每次运行重复审批。工作流权限调整不改变福利条目的收录、审核或自动上架业务规则。

普通 PR 的 `check` 不使用生产环境或生产凭据。默认 `GITHUB_TOKEN` 仅只读；纠正归纳为创建规则建议 PR 显式申请 contents/pull-requests 写权限。GitHub Actions 创建/批准 PR 的仓库开关保留开启以支持该功能，但机器人不在 CODEOWNERS 或主分支更新豁免名单，不能代替所有者批准或合并。

手动验收运行 `verify-credential-protection.yml`：它只检查 8 项环境 Secrets 是否非空，不调用模型、不写业务数据、不输出凭据。从 `main` 运行应无需人工审批直接成功，运行审批记录为空；从非 `main` 分支运行时应被环境分支策略阻止。

仓库已开启 GitHub Secret scanning 和 Push protection；GitHub 仅对其支持的密钥格式提供原生检测与拦截，不能据此保证识别所有自定义业务令牌。当前个人仓库不支持委派绕过审批：有写权限的贡献者仍可填写理由绕过原生推送拦截，因此须关注绕过告警，不能把推送保护当作不可绕过的门禁。不要提交真实密钥来测试拦截。`.github/workflows/` 的外部 Actions 均固定为官方仓库中核实的完整 40 位提交 SHA（注释保留原主版本），仓库 Actions 策略强制使用完整 SHA；新增或升级 Action 必须先核实官方提交，再通过所有者审核的 PR 更新，不能改回可移动的版本标签。旧开发分支须同步这些工作流后再运行 CI。

## 调度与线索到审核

**自动条款更新（2026-11-24管理员授权）**：同页重读命中已批准条目时，`src/shared/identity/auto-update.ts` 判定延期、提前结束或模型减少并写入 `auto_term_updates` 排队；Worker 每小时（`CRON.leads`）取最多 3 条，经 `editManagedOffer` + `decideTask` 以 `policy:auto-update-v1` 发布。列表与撤销：`GET /api/admin/screening/spot-check/updates`、`POST …/updates/:id/undo`（恢复原条款并停止该条目的自动更新）。

**免费名单对账（2026-12-28 管理员授权）** 每 6 小时全量采集读 OpenRouter（`:free`）、Kilo（`isFree`，两家均排除别名和免费路由）、OpenCode Zen（全部价格为零）与 Vercel AI Gateway（输入输出均为零）。先应用 `0058_free_model_sync.sql`。Worker 在 `/api/ingest/free-models` 连续两次相隔至少 5 小时确认后，仅更新前三家指定总条目的 models 和完全匹配的文字名单、模型数。文字不符、名单消失或 Vercel 转收费交值班编辑，Vercel 新模型建人工线索。数量减少至少一半时保留旧基线，同一名单持续 48 小时才按正常流程处理，名单变化重新计时，条目已匹配时立即更新基线。只有接口错误、空名单、超过字段上限连续 48 小时才告警。值班编辑更新前三条时忽略 models。抽查撤销或手改后跳过同一份名单。编辑和批准分两次请求，采集器与抽查页面自动续办，批准失败留待审。Worker 变量 `FREE_MODEL_SYNC=off` 停止接收、批准和告警，删除变量恢复。只读预览用 `npx tsx pipeline/free-models.ts --dry`。

**AIHOT Codex reset（2026-10-18管理员授权）**：`aihot-resets` 可启用专用自动上架，采集器使用 AIHOT 提供的 X 员工原帖链接作证据，跳过模型研判排队并走既有身份去重与版本化批准；其他线索源仍按原规则。2026-10-22 起是否重置及日期以 AIHOT 事件类型、状态、时间与中文备注判定，原帖只核对作者、ID 与时间。主公告上下文修复、开关、续传及发布凭证见 [专项说明](aihot-reset-auto-publish-2026-10-18.md)。

**AIHOT Antigravity / Claude / Grok Bot reset（2026-11-22/23 管理员授权）**：`aihot-antigravity-resets`、`aihot-claude-resets` 与 `aihot-grok-resets` 按同一流程自动上架，产品配置在 `AIHOT_RESET_PROFILES`，各自用 `sources.auto_publish` 开关；`/api/ingest/aihot-resets` 请求体带 `product`，`/pending?product=` 分产品续传，Codex 请求格式不变。差异见 [专项说明](aihot-reset-antigravity-claude-2026-11-22.md)。

**外部重置记录（2026-12-28 授权）**。管理员分别向 `POST /api/admin/sources` 提交 `{"kind":"reset_peer","tier":"lead","url":"<HTTPS 地址>","config":{"format":"json","product":"codex"}}` 和相同结构的 RSS 配置，分类按实际分类名填写，后者将 `config` 换成 `{"format":"rss","products":{"ChatGPT & Codex":"codex","Google Antigravity":"antigravity","Claude":"claude","<实际分类名>":"grok"}}`。JSON 的 `regular` 为直接重置，其余为重置卡，可用 `creditTypes` 数组限定卡类型。存好返回的 ID，停用时向 `POST /api/admin/sources/:id/enabled` 提交 `{"on":false,"reason":"暂停对账"}`。只读验收用 `npx tsx scripts/reset-crosscheck.ts --dry <config.json> [--hours 72]`，配置文件为上述请求体数组，放在仓库外。

Worker 每小时 :27 各读一次（15 秒超时），缓存最近 72 小时的事件。满 60 分钟按产品和太平洋事件日匹配领取开始日，次选原帖相差 12 小时内且开始日为空或更早的条目，一对一优先配全。同帖不代表同轮。漏收时最多补读一次同主机页面（2 MB），核实登记原帖（提前 36 小时至晚 12 小时），原帖提到重置或两份记录互证才可补录，起止用事件日，Claude 重置卡原帖写明唯一有效使用期限时按该日截止。为守住单次 50 条查询上限，每轮最多创建一个候选，尝试创建时跳过自动条款更新，由随后触发的快速采集续传。:07 加急提醒重查宽限期与上架状态，`reset_mismatch` 按事件提醒一次，补上后恢复。空列表、格式异常或读取失败连续 48 小时才告警。

| 执行方 | 时间基准与调度 | 工作 |
|---|---|---|
| Worker | UTC 每 10 分钟 | 访客群机器人提醒，最多 40 个订阅 |
| Worker | UTC 00:00每日 | 配置了webhook时发飞书日报 |
| Worker | UTC每小时第7分钟 | 飞书48小时临期检查；东京09:00后再补跑本日漏发日报 |
| Worker → GitHub Actions | UTC每6小时第17分钟 | 全量采集 |
| Worker → GitHub Actions | UTC每小时第27分钟 | 快速线索与官方补证 |
| Codex 定时任务（本机） | 纽约时间每日07:30 | [值班编辑](duty-editor.md) |
| Hermes | 调度器时区每日09:00 | 管理员日报 |
| Hermes | 调度器时区每小时第7分钟 | 重置、72 小时临期、故障及恢复提醒，另检查健康接口可达性 |

Worker UTC 00:00对应东京09:00、上海08:00。Hermes未设置独立任务时区时使用调度器时区，不能从脚本“东京时间”注释推断；2026-10-09实际安装为纽约时间09:00，详见整理凭证。安装脚本会重建定时任务，不能作为文档同步命令运行。

**仓库通知机器人（2026-11-26 管理员要求与 Hermes 对话分开）**：Hermes 只负责定时调度。`.prod.secrets` 写入 `YM_TELEGRAM_BOT_TOKEN`（BotFather 新建的机器人）与 `YM_TELEGRAM_CHAT_ID` 后，`ym dispatch` 与接口不可用时的兜底提醒（`ym send`）直接调用 Telegram Bot API 发出，Hermes 定时任务的输出为空、不再转发；任一未配置时沿用 `hermes send`（Hermes 的机器人）。`ym telegram-status` 查看当前通道，`ym telegram-chats` 在给新机器人发过一条消息后列出 chat_id。健康接口不可用时，兜底提醒若发送失败则由 Hermes 转发；脚本异常的失败通知仍走 Hermes。修改 `integrations/hermes/scripts/` 后须把脚本同步到 `~/.hermes/scripts/`（安装脚本会一并重建定时任务）。

**Discord 通道**：进程环境变量 `YM_HERMES_DISCORD_CHANNEL`（17–20 位频道 ID，不从 `.prod.secrets` 读取）存在时，`ym dispatch` 与 `ym send` 改经 `hermes send --to discord:<频道 ID>` 发出，优先于 Telegram 机器人；ID 格式不对则报失败、不发送。由 `scripts/install-hermes.sh` 写入 `~/.hermes/scripts/ai-yangmao-*.sh`，定时任务的投递目标同步设为该频道；重新安装时沿用已装的频道，首次启用或更换用 `YM_HERMES_DISCORD_CHANNEL=<频道 ID> bash scripts/install-hermes.sh`，改回 Telegram 则把它显式设为空。`ym telegram-status` 不反映 Discord 通道。本机现用此通道（2026-12-28 核对）。

两种collect任务共用并发组、不取消正在执行的任务，默认研判最多50条。快速通道采AIHOT与社区feed，之后研判并执行待审官方补证；全量再处理其他官方信源。已批准条目不再因旧证据页定期重抓而转待核验；新发现的明确业务变化仍生成待审更新。初抽最多15分钟，并给后续补证留时间；整轮40分钟工作窗口，Actions45分钟限时。

人工补录优先；调度给自动发现留名额，并保留20%最老积压。排序只决定先后。成功入库后才标linked；部分失败、未知平台、重要福利漏抽等转reviewing，并自动进入受阻线索官方复核。取不到原文时可用备注/摘要形成媒体级稿；失效补录不无限占据new队首。后台支持状态筛选和游标分页，全部受阻线索在待审区有进度与处理入口；可筛选已关联/已结束追溯依据。详见自动官方复核文档的受阻线索环节。

社区稿的固定官方搜索、机制一致性检查、占位、输入版本、退避和恢复由[自动官方复核](official-review-workflow.md)维护。旧采集器的 `/api/ingest/verification-queue` 返回空队列，`/api/ingest/verify` 对已批准条目只返回无需复核、不写记录；Jina正文不能借旧路径升级证据。新提案写入检查读取时版本，旧结果不能覆盖人工修改。approved旧版保持公开，仅有同源官方正文证明条款改变才进入提案；采集器附完整sourceText，纯模型漂移或拒绝过的同版条款不入队，合并后重新校验。新ID查重是独立入口，须同时验收；完整行为见数据合同。

手动补跑会写线索和待审，只在任务授权范围执行：

```bash
gh workflow run collect.yml --ref main -f fast_leads=true -f lead_limit=50
```

`DRY_RUN`不写权益/线索业务状态，真实模型请求仍记预算。`ONLY_SOURCES`限定信源抓取；官方补证由独立队列控制，诊断需要明确跳过时传`official_review_limit=0`。周度distill只提出纠错规则PR，不是发现扫描；邮件接收尚未实现；Discord 公告采集已接入，配置与边界见下节。

## 模型、预算与回归

全局活动的明确周期（分钟/小时/天/周/自然月/自然年及复合周期）由`src/shared/campaign-deadline.ts`执行，采集`toOffer`与服务端`collectedOfferIn`均可补日期；原文周期、日期锚点及精度存入evidence.claimEndDerivation。原文已有明确截止不覆盖，媒体/无锚点/个人领取后有效期不推算。普通存量校验不自动回填已批准基线。修改须同时推送采集代码并部署Worker。

海外网络门槛由`src/shared/network-requirements.ts`统一执行：采集抽取保留/补上国际产品的net，入库共享schema再次执行，none不会与net并存，其他资格与官方identityFacts不改。国内WorkBuddy、火山引擎等保持独立口径；共用平台ID按产品入口/明确版本判定，版本未明且原为none时改为unknown，不能假定国内直领。新增平台准入时须同时登记该模块的国内/国际/混合分类；未登记ID不能凭域名猜厂商归属。修改此规则须推送GitHub采集代码并部署Worker入库校验。

`pipeline/llm.ts`加载通用规则、D1 平台画像及管理员纠正。现行平台事实在 `platform_profiles`；`pipeline/platform-notes.md` 已冻结为历史快照，只在没有画像时回退。抽取优先使用画像里的 pitfalls 与 patterns。GitHub 采集读取远端代码；修改规则后只部署 Worker 不会更新管线，需推送。画像变更写 D1：先 `GET /api/admin/screening/profiles/<平台ID>` 取 `revision`，再 `PUT` 同一地址，正文 `{"profile":{…},"expectedRevision":<revision>}`，版本不符返回 409。

模型链为Gemini免费层、OpenRouter、可选GLM、预算内DeepSeek付费兜底。免费供应商受限会本轮冷却；重要或积压超过2小时的线索可使用既有付费预算。默认`DAILY_TOKEN_CAP=0`、`MONTHLY_COST_CAP_CNY=72`，实际覆盖以部署变量和Actions配置为准。2026-12-28 管理员决定上限先不降，观察实际花费和报错后再定。2026-12-29 管理员决定云端付费兜底继续用 DeepSeek 官方接口。DeepSeek 仅在快速上架第二次语义核对时开启思考，空闲时每百万 token 缓存命中、未命中、输出分别按 ¥0.02、¥1、¥4 结算（`DEEPSEEK_PRICE_HIT`、`DEEPSEEK_PRICE_IN`、`DEEPSEEK_PRICE_OUT`）。按请求开始时的北京时间，周一至周五 9:00–12:00、14:00–18:00 翻倍，不扣除节假日。预算原子预留按高峰全未命中计算，缺命中数据按全未命中结算，用量不明保留预留；RSS单篇失败不阻断后续，FORCE可以重抽。

工作流`extraction-lessons.yml`用合成文本驱动真实模型，`only_cases`以[scripts/eval-extraction-lessons.ts](../scripts/eval-extraction-lessons.ts)的cases为准，留空全部；涵盖套餐/免费额度、账单模式、日期、重置、身份认证、资助与比赛及官方活动错配。禁止付费兜底，不写条目/线索，模型仍记预算，输出保留artifact。通过不等于官网事实全部核验；失败需查具体结果，不能降低验收标准。

## 证据拦截的处置

已批准条目的历史 `evidence_missing` 只作诊断记录，不推进 reviewVersion、不生成重新审批任务，也不撤销已批准条款。新待审材料和真实条款变化仍须核实证据；X/status 第一方嵌入读取须绑定 ID/作者，finalUrl 为验证后的原帖地址，fetchedUrl 记录实际读取地址；失败或身份不符回退普通读取，不将导航或登录页当原帖。普通抓取缺失不能单独判定活动已结束，只有管理员明确亲测过权益才用 tested 级别。

管理员亲测停止领取时，管理接口`POST /api/admin/offers/:ref/withdraw`可传`basis:"tested"`、reason及实测入口evidenceUrl；默认basis为official。withdrawnAt是确认时刻，实际截止未知仍留空。legacy条目结束会清除过时提案、退出可领和自动复核队列，历史approved记录保留；identity管理的活动保留草稿并取消旧任务/租约，显式重开后才可进入新的恢复审核。

## 展示、通知与健康

页眉“最近一次抓取”使用meta.lastCollectedAt：最近已完成collect/sweep中fetchedSources>0（兼容旧stats.ok>0或旧ok=true）的时间。仅全失败批次不更新。抓取成功与抽取/核验/入库完整成功分开，后者仍保留lastSuccessfulCollect用于后台完整性告警；页面覆盖不完整提示取最近完成批次，不因存在部分成功就假报全覆盖。meta/coverage缓存使用partial-fetch-v1版本。

公开 offers/platforms 最多使用 5 分钟边缘缓存；offers 响应要求浏览器每次重验证，评论接口 no-store，后台 no-store。内部 memo、suggestion、officialReview 及完整修订明细不公开；公开简介和步骤只写领取者需要的权益与条件，核验过程写内部记录。后台不定时重画输入表单；编辑延迟挂载并保留草稿，心得持续显示未保存/保存中/已保存/失败。待审链接 `#admin-offer-ID` 登录后定位；提交带 reviewVersion，内容变化或竞争返回 409。更新提案展示公开值与候选值的增删改对比，证据拆项，忽略单纯抓取元数据变化。

### 管理员提醒和故障恢复（2026-12-27）

- Mac 仍在每小时 :07 运行 `ym dispatch urgent` 和 `ym health`。客户端先单独占位并发送 `reset`，再独立处理 `urgent`。任一路失败仍尝试另一路，有内容却占位失败时输出一行并退出 1，已确认的同一内容静默跳过。`ym urgent` 预览两路。只有 `telegram` 支持 `reset`，该通道也包含经 Hermes 转发到 Discord 的管理员消息。占位超时为 60 秒，其他管理请求为 12 秒。飞书临期窗口仍为 48 小时。
- 每次成功读取 AIHOT 重置历史，采集器用采集密钥向 `POST /api/ingest/reset-events` 提交 `{product,events:[…]}`，每批最多 100 条。上游历史缺失或为空按信源失败处理，过滤后无新事件则上报空数组。逐条验证，合格事件落库，拒绝 ID 写入采集错误。全部合格才更新 `reset_heartbeats.ok_at`，否则保留上次时间并记录原因。
- 按产品和事件 ID 区分同帖不同套餐。已公告且尚未到期的事件无论多久都发首次提醒，无截止事件仅限最近 72 小时。待核实和失败事件也通知。按美东显示截止，新增或改变截止时间另报一次。距首次确认至少 6 小时且还剩不超过 24 小时时再提醒一次。已过期不发。绑定条目不重复走普通加急上架提醒。
- `urgent` 只发 72 小时内截止的新上架与待办，以及故障和恢复。Worker 变量 `RESET_NOTICE_PRODUCTS` 默认 `codex,antigravity,claude,grok`，控制重置提醒、心跳和失败事件监测。首次检查按产品开始 3 小时宽限，不伪造成功心跳。`reset_lane` 表示超过 3 小时未收到成功心跳，或所选产品的事件公告满 2 小时、最近 24 小时内仍有上报且状态为 failed。`digest_missing` 表示管理员日报超过 26 小时未确认送达或从未确认。
- `GET /api/admin/health` 的 `alarms` 返回当前告警的 `key`、`since`、`textZh`。`screening_invalid` 表示近 24 小时至少 10 次筛选且至少半数输出无效。`no_auto_decisions` 表示同期新增至少 10 张身份审核卡，且没有已应用筛选、policy: 开头的决策或已应用自动条款更新。管线同页重读和拒绝记忆不计。`collect_stale` 表示从未完整采集成功或已超过 8 小时。全量采集的推迟页面和失败信源合计不超过 5% 仍算成功，系统性错误、跳过抽取和核验失败或推迟仍算失败。五类故障首次提醒，持续时至少间隔 24 小时，恢复报一次。`ym health` 默认仅在接口不可用时输出一行，`--verbose` 展示详情。
- 09:00 日报即使没有变化也发“今天没有新变化”。新上架、3 天内结束、条款变化、已结束各显示最多 8 行及余数，重复项归入临期组。日报过长时优先保留人工决定和告警，缩减普通福利行，确认覆盖全部条目。撤回条目仅可出现在已结束栏。值班编辑未看的线索和卡片只报数量，搁置满三次及重置等人工待办保留提醒。常规审核最多 8 条，未列出的待办保留给下一批。覆盖、复核、线索、快速研判、信源及投递异常合并为“采集状况”。
- `D1_DAILY_READ_LIMIT` 为每日读取行数的预警基准。当前在 wrangler.jsonc 设为 `500000000`（5 亿行），适配付费方案的实际读取量，避免套用免费版 500 万行基准误报。超过 70% 时日报提醒，预警基准不代表停服上限。
- `ym digest`、`ym urgent` 只预览，首次告警检查可登记宽限起点。`ym dispatch digest|urgent` 须发送授权，成功确认才记账。明确失败立即释放。每次管理员通道占位前，pending 超过 15 分钟、unknown 超过 2 小时自动释放，可能重复，迟到确认返回 409。飞书继续人工核对。人工结案用 `ym delivery-delivered <ID> <理由>` 或 `ym delivery-unsent <ID> <理由>`。

**发布顺序**（须另获生产授权）

1. 先检查待执行迁移，按序执行 `npx wrangler d1 migrations apply ai-yangmao --remote`，确认 `0053_reset_events.sql` 成功且回填完成。
2. 在两次调度之间先将 Mac 实际运行目录的 `scripts/ym.ts`、`scripts/notice-client.ts` 和 `scripts/admin-http.ts` 一起更新到本版，避免旧客户端看不到新字段却确认已送达。核对重置产品列表和付费账号的 D1 读取阈值。
3. 部署配套 Worker（`npm run deploy -- --tag <Git短SHA> --message "<说明>"`），再启用发送报告的采集版本。不要让旧客户端跨版本运行。
4. 核对首轮采集入账、`ym urgent` 预览和 `ym health --verbose`，等授权定时任务投递后检查 deliveries、reset_heartbeats、reset_events 和 notice_incidents。预览不会确认发送。

飞书日报选常驻5、新星3、末班车3，跨榜去重。新星为近14天未通知，末班车为3天内截止；不含待审、独立变更或已结束榜。webhook未配置或未验证时不能声称送达。

公开 Agent 接入源在 `integrations/agent/`，与本机 Hermes 管理技能分开。官网 `#agent` 提供安装说明，`/ai-yangmao-public/SKILL.md` 与安装脚本由 `npm run build:web` 打包；`/llms.txt` 指向服务端能力说明。匿名只读 HTTP：`GET /api/agent`、`GET|POST /api/agent/search`、`GET /api/agent/offers/:id`、`GET /api/agent/catalog`、`GET /api/agent/daily`；可选 `format=markdown`。个人条件使用查询 POST，只在当前请求计算，不保存个人档案。远程 MCP `/api/mcp` 使用无会话 Streamable HTTP，工具为 `yangmao_search_offers`、`yangmao_get_offer`、`yangmao_get_daily`、`yangmao_get_catalog`，不提供管理员操作。

发布前须应用 `0039_public_daily_digest.sql`。原飞书每日调度会生成单例固定日报，即使未配置 webhook 也生成；飞书发送与公开读取使用同一份条目和卡片。公开读取不会生成、翻译、占位或发消息。只返回最新一期，无历史查询；尚无日报明确返回 unavailable，当天尚未生成则标记最近一期日期。推送卡片与公开日报 Markdown 只展示标题、额度、简要条件、截止时间、额度有效期、信源和详情链接；官方原文、领取步骤、牧场心得和核验时间留在详情与结构化数据中。生产迁移、正式部署与飞书发送仍按该次授权分别执行，不能用查询触发或用本地演示声称线上完成。

首次上线可由管理员 `POST /api/admin/feishu/digest/prepare`，JSON `{"refreshUnsent":false}` 准备公开版，**不发消息**；若当天已有确认送达的飞书日报，优先沿用该次条目，并避免重发。冻结后身份版本失效会返回明确冲突；管理员可用 `{"refreshUnsent":true}` 重建确认未送达的版本，修订号公开展示。存在 sent/pending/unknown 记录时禁止重建，不释放待核对消息。新生成日报保存各条 lastVerifiedAt；旧发送快照未保存的时间保持未知。

飞书日报仍于东京09:00生成/发送；若只读保护或临时故障跳过，每小时第7分钟在东京09:00之后补跑本期。已确认送达跳过，pending/unknown 保持待核对，不能自动释放重发；先完成加急检查，再补跑日报，补跑挂起或失败不阻断本轮加急。东京09:00前不生成次日日报。若冻结的新星榜/末班车条目后来已由加急确认送达，补跑仅重建本期确认未发送的版本并递增修订号，避免重复推送；已发送或 pending/unknown 的日报仍禁止改写。常驻榜作为每日栏目保留。

发送占位同时核对固定日报的 day/revision；若管理员修订先完成，发送方重新读取最新版本（最多一次）；若发送先占位，修订被拒绝。部署后可运行 `node scripts/smoke-public-agent.mjs https://ai-yangmao.com` 做公开只读验收，安装器验收使用临时 --dir，不更改本机管理技能。安装中断遗留锁时先核对锁内 PID，确认进程已退出后再人工清理；安装器不自动争抢/清除现存锁。

Agent 数据缓存按公开 generation 失效，同实例冷并发合并读取；边缘缓存故障可回退数据库，额度失败使用网站共用熔断，后续跳过 D1。搜索只输出有体积预算的摘要与详情地址，groups 引用 ID，客户端按 nextOffset 翻页。会员非空清单默认不完整，只有显式 subscriptionsComplete 才作闭合匹配。安装器校验全部独立文件、使用互斥锁，最终替换失败时恢复原技能。

健康页展示最近全量尝试与coverageDegraded、快速任务、重要线索积压，以及官方补证的待处理/退避/耗尽/超时。抓取成功不等于核验成功，sweep不冒充完整collect成功。D1用量依赖`CF_ANALYTICS_TOKEN`；当前预警基准读 5 亿、写 10 万行/UTC 日，读取阈值由 D1_DAILY_READ_LIMIT 设置，超过70%按日去重提醒。未配置/读取失败不报零，实际配额以账户为准。

本机管理HTTP凭据经curl stdin传入；只重试尚未发出HTTP的DNS、连接、TLS握手失败。写请求超时或空响应不能盲目重试，须读回业务状态或投递台账。

## 发布与故障排查

### 从主目录发布

先按[协作规则](#github-协作与-actions-凭据保护)取得独立审核同意，确认本地测试通过。在主仓库根目录使用 Node.js 24 和已登录的 gh、Wrangler 执行。每个 PR 填入审核通过的完整 40 位提交号，可一次传多个。

```bash
scripts/release.sh "<部署说明>" <PR号>:<完整提交号> [...]
```

脚本要求主仓库位于干净的 `main`，没有运行中的 `scripts/duty.ts`。发布期间请勿启动值班或同时改动目录。脚本先核对整批 PR 的目标分支、状态和提交号，待合并项须可合并、含 `check` 且所有检查成功。逐个复核后用管理员权限合并，已合并项按相同提交号跳过。中途停止不会撤销已合并的 PR，处理原因后可用原参数重试。

脚本拉取并合入 `origin/main`，冲突时中止本地合并。允许本地有未推送提交，但合并后仅根目录的 `package.json` 和 `package-lock.json` 可与远端不同。执行 `npm ci` 后记录 Worker 版本和 D1 时间旅行书签，应用远端迁移，再以远端提交号前 12 位为标签运行 `npm run deploy`。临时日志在脚本打印的独立目录中，请勿公开。

自检覆盖首页、在领条目数量（须超过 200）、图表、福利页、厂商页、前端投票与订阅、投票和订阅接口、日历及 RSS。任一自检失败自动回滚 Worker 并返回非零。D1 迁移保留，需按书签另行评估恢复。其他步骤失败立即停止，按日志核实实际状态。

### 公开匿名牧场心得

新环境发布前先应用 `0040_offer_comments.sql`，再部署 Worker 和前端，不重复执行已登记的迁移。2026-10-12 公开留言路由已在线返回 200；本次知识整理没有读取生产迁移台账或执行生产数据库操作，详见[整理凭证](closeout-2026-10-12.md)。迁移新增匿名身份、共同留言、限频三张表，并把已有非空管理员心得复制为同列表的 `admin` 留言；不改变条目条款及审核状态。新环境发布前导出 `offers` 中的旧心得和迁移台账，核对台账仅缺本次迁移，备份当前 Worker 版本。原 `adminNote` 编辑入口事务同步对应留言；详情页只有一个共同留言框。访客体验不进入通知、审核证据或 `tested` 标记。

- `POST /api/community/session`：分配/恢复匿名身份。Cookie 为 HttpOnly、SameSite=Strict，HTTPS 下 Secure；有效期一年。服务端检查六位 ID 唯一性，数据库只保存随机会话令牌的 SHA-256。
- 访客投票上线前应用 `0061_offer_votes.sql`，将原 `free_model_checks` 记录迁至 `duty_checks` 后紧接着发布 Worker。`GET /api/votes` 返回近 30 天汇总并缓存 60 秒，`GET /api/offers/:id/vote` 私读自己的票，`POST` 同路径提交 `{"vote":"ok"}`、`bad` 或 `null`（取消），沿用留言会话与网络哈希，每人每天 30 次、每网络每天 60 次。
- `GET /api/offers/:id/comments?before=<id>`：倒序分页，每页 20 条，返回公开姓名、文字、时间和留言编号，不返回会话令牌、IP、内部作者编号。`Cache-Control: no-store`，可点“刷新留言”读回。
- `POST /api/offers/:id/comments`：提交 `{content, requestId}`；1–500 字，requestId 为 UUID，重试幂等。JSON 限 4 KiB，校验同源。单访客每分钟 1 条、每天 20 条；同 IP 每 10 分钟 10 条、每天 100 条；新身份同 IP 每小时最多 30 个。网络标识使用管理密钥派生的 HMAC，不保存原 IP。限频原子更新并返回 429 / Retry-After；共享网络可能共同触发限额。
- `POST /api/admin/offers/:id/comments`：同一列表中新增署名 `admin` 的留言，仅管理员可用。`POST /api/admin/comments/:id/delete`：软删除，前端有删除确认；审核员令牌无此权限。删除迁入的旧心得同时清空兼容字段，避免旧推送继续引用。

立即公开的匿名留言仍可能包含广告或不实体验，需管理员日常移除；清 Cookie 可获得新身份，网络限频用于限制这种刷屏。数据库额度降级时浏览原有羊毛快照，留言明确显示暂不可用，不返回空列表冒充“没人留言”。留言使用独立表；Worker 回滚保留这些表及已发表内容。过期限频记录在分配身份时每次最多清理 100 条。

发布前核对local、remote、当前生产版本及回滚边界：

```bash
git status --short
git log origin/main..HEAD --oneline
git ls-remote origin refs/heads/main
npm run typecheck
npm test
npm run build:web
npx wrangler deployments list
```

按授权范围先处理必要迁移，再部署Worker、推送管线。文档同步不自动批准、发送、迁移或部署。生产seed不能用于刷新全部已有记录；新厂商使用定向新增并读回准入、信源和活动状态。

部署用`npm run deploy -- --tag <Git短SHA> --message "<说明>"`标记，凭证区分推送、部署及线上读回。旧部署缺marker时不能只凭时间认定代码对应。Worker回滚不回滚D1迁移，需单独恢复方案；回滚后核对页面/API/后台/台账。

`verification-queue`500先查Worker/D1查询，不重复调用所有模型。已修复逐ID绑定超过100参数的问题；历史根因和迁移台账修复见[采集事故](incident-2026-10-07-collect.md)。迁移字段若已存在但台账漏记，先验证完整效果，仅补缺失台账，不重复ALTER。

OpenRouter默认备用为`openrouter/free`；404须检查模型可用性，不能把付费模型当免费兜底。登录墙、页面不可读、额度不明、未准入平台和人工字段保护会保留待审/人工处理，具体事实须核实后裁决。

拒绝记忆迁移为0013_rejected_offer_updates.sql；首次启用须迁移后部署Worker，再推送采集器完整正文协议。文档同步本身无需重新部署。回归同时覆盖旧ID改字段、新ID重复插入、拒绝后重放、人工候选保留及真实新轮次不误合并。

`ym leads`同时输出reviewVersion；`ym dismiss <线索ID> --version <reviewVersion>`使用查看时版本，避免旧指令覆盖已完成结果。线索页面的关联/结束/重试也检查版本。

## 线索筛选（影子模式）

待审页紧急区及核实队列的排序偏好使用 `0051_review_urgency_preferences.sql`（PR #90 原 0049 已重编号，避免与主线迁移冲突）。发布负责人须先核对目标环境迁移台账、备份相关数据，应用迁移后再部署。未应用时队列仍可读，只有偏好写入明确返回 503；其他数据库错误仍上报。偏好只随权益内容或材料版本变化失效，领取核实租约不会清除；管理员调整时清理已结束且超过 30 天的旧偏好，保留活跃对象。回滚 Worker 不需要删除此独立表，不能由回滚代码推断数据库已回滚。2026-10-28 生产已登记并应用 0051（同时补登已生效未记账的 0050），随 PR #140 部署。

里程碑 1（2026-10-13 上线）在身份系统之前为每条新线索记录筛选判定与紧急度（P0–P3），**不关闭、不关联、不重排、不发布**（管理员批准的入口过滤规则除外，见下）。开关为 Worker 与 GitHub 变量 `SCREENING_MODE=off|shadow|suggest|auto`（现为 `shadow`）；`SCREENING_MODELS` 为固定的 OpenRouter `:free` 模型（逗号分隔，校准前按顺序兜底）。每次调用经预算台账预留/结算：筛选单独记账（`SCREENING_MONTHLY_CAP_CNY`，默认 72），免费池每日 1000 次（P0/P1 预留 200、非紧急 ≤800、回填 ≤400）。后续阶段与门槛见[实施计划](superpowers/plans/2026-10-12-lead-screening-redesign.md)。

### 筛选模型兜底与预算

先部署 Worker，再启用 GitHub Actions 变量。沿用现有 GitHub Secrets `OPENROUTER_API_KEY` 和可选的 `GEMINI_API_KEY`。多个固定免费模型用逗号分隔，填入 `SCREENING_MODELS`。自 2026-12-28 起，以下两份结案名单均留空。筛选模型只提供建议，由每日值班编辑决定查重卡结案及线索关闭或关联。确定性 gate0 规则不变。

| 位置 | 名称 | 建议值 |
|---|---|---|
| GitHub Variables 和 Worker | `SCREENING_MODE` | `shadow` |
| GitHub Variables | `SCREENING_MODELS` | `nvidia/nemotron-3-ultra-550b-a55b:free` |
| GitHub Variables | `SCREENING_PAID_MODEL` | `nvidia/nemotron-3-ultra-550b-a55b` |
| GitHub Variables | `SCREENING_PAID_PRICE_IN` | `2.16` |
| GitHub Variables | `SCREENING_PAID_PRICE_OUT` | `8.64` |
| GitHub Variables | `SCREENING_PAID_DAILY_CNY` | `0.2` |
| Worker Secret | `SCREENING_MONTHLY_CAP_CNY` | `72` |
| Worker Secret | `SCREENING_DUPLICATE_MODELS` | 留空（影子模式） |
| Worker Secret | `SCREENING_LEAD_MODELS` | 留空（影子模式） |

- 按校准精度降序的免费模型 → 固定免费模型 → 付费备用（仅 urgent）→ Gemini → `openrouter/free`。免费名单只填 `:free`，去重后调用。任一单价缺失、非正或日限额为 0 时停用付费。单价均为**人民币元/百万 token**，按输入 $0.30、输出 $1.20、假设汇率 7.20 换算，价格或汇率变化时同步调整。
- 每次付费尝试（含纠错）在 Worker 同一条 SQL 中检查 UTC 日限额和筛选月限额并预留，余额不足则继续下一个模型。按实际用量结算，付费超时或缺用量时保守按预留额结算。筛选默认每日上限 ¥0.2，每月上限 ¥72。抽取和筛选分别记账，管理页显示两项合计，默认月上限合计 ¥144。
- OpenRouter 筛选调用统一设置 `reasoning.effort=none`。收到 `finish_reason=length` 时，即使 JSON 能解析也计入 `invalid`，直接换下一个模型。其他解析或校验失败时带原因重试一次，仍失败则换模型。连续 3 条失败后本轮跳过。查看 `stats.screening.byModel` 每个请求端点的成功、无效、不可用次数和费用（`ok`、`invalid`、`unavailable`、`paidCny`）。随机路由记在 `openrouter/free`，判定以 `routed:` 标注实际返回名，永不参与自动结案。固定模型按返回名精确匹配，仅允许末尾的 `:free` 和版本日期 `-YYYYMMDD` 或 `-YYYY-MM-DD`（日期在 `:free` 前），其他后缀均不认可。既有置信度和业务守卫照旧。
- 全链无有效答案才将无效输出记作 `unsure / model_output_invalid`。后续轮次共用每轮 50 条限额，按紧急度、临近截止时间、发现时间排序，最多再筛两次。人工处理或已结案的对象跳过，写入时再次检查。全链未实际调用不消耗次数。首次全不可用仍按原策略推迟或升级 P0。

### 里程碑 2：gate0 自动生效（2026-10-21）

Worker 变量 `SCREENING_GATE0_MODE=auto`（与 `SCREENING_MODE` 分开，模型判断仍为 `shadow`）：gate0 的确定性判断直接作用于线索——与管理员已拒绝线索相同的转帖关闭（`resolution.gate0=true`），与已上架活动相同的线索关联。按最终结果核对 142/142（排除自我匹配后）。不处理：标题或活动含每日/每周/每月/重置等周期词的线索与活动、已关联查重卡的线索。回滚：把该变量改成 `shadow`。防误判：线索与已上架活动的金额都写明但无一相同时不自动关联；系统自动关联的线索进入「🔍 自动关闭抽查」（标“系统判为重复并关联”），点「↩ 不是重复，放回队列」即解除关联、回到线索队列。模型判断不在此列，2026-12-28 起只提供建议，名单见上文[筛选模型兜底与预算](#筛选模型兜底与预算)。

### 估值补算与价格目录（2026-10-28）

- AIHOT 通道的直接重置（“today is a reset”）按授权的 Plus 月价四分之一计 $5；此前只认“额外一次重置”句式，Day 13 之后的重置均未估值，已用 `scripts/revalue-offers.ts --apply` 补齐 Day 15–21。
- 快速上架模型有时把因子多包一层 `{usdEstimate,usdMax,valuationFactors}`，`normalizeFactors` 解开一层；人民币/卢比价格缺 `fx` 或误引来源 ID `valuation-fx` 时，取同轮抓取的 ECB 事实（`fx_reference_bound_to_fetched_ecb`）。
- 目录新增 Kimi Code（$19/$39/$99 月付）、JetBrains AI Pro（1 credit = $1）、GLM-5.3 / GLM-5.3-Flash 单价，均 2026-10-28 核对。Perplexity 官网拒绝阅读器，未收。
- 目录价格有效期 30 天：2026-10-11 核对的条目 2026-11-10 起失效，须在此前重新核对，否则相关估值回落为未估值。
- 补算脚本：`REVALUE_REASON='<授权说明>' npx tsx scripts/revalue-offers.ts <ID…> [--apply]`；对已批准条目写入须有当次管理员授权。

### 里程碑 2 复核：线索模型窄放行（2026-10-28，2026-12-28 起停用）

10-21 至 10-28 线索级模型判断按最终结果核对：关闭精确率 107/122（87.7%），按 gate0 排除周期/重置并要求置信度 ≥0.9 后为 91.5%；4 条 Codex reset 线索被判“与已上架重复”。未达 97% 与“周期/重置零误关”门槛，整体仍为影子。按 10-14 起数据回放，以下两类达标并由管理员放行（Worker 变量 `SCREENING_LEAD_MODELS`，逗号分隔的固定模型；为空即全部影子）：

- **不是羊毛**：标题无福利词（免费/送/额度/积分/credits/token/试用/$ 等）、不是发布/上线/开源/launch 类新闻、来源不是已登记厂商官网或官方/员工 X 账号 → 关闭。回放 41/41；漏判全部是发布新闻（Flint 在 OpenRouter 免费、讯飞 X2.6）及官方账号帖（Kimi 补偿、Baseten），已排除。
- **与已上架相同**：匹配条目已批准、未撤下、非重置/周期，且线索标题所写金额都在该条目中 → 关联（带 `gate0` 标记，沿用系统关联撤销）。回放 1/1；讯飞“送 1B”新轮次因金额不在条目中而保留。
- 共同条件：线索仍为 new/reviewing、未挂查重卡、标题不含每日/每周/每月/重置/鸡蛋/签到。结果写 `resolution.screeningModel`，进入「自动关闭抽查」。回滚：清空该变量。

### 旧新闻文章过滤（2026-10-29）

官方新闻列表重读会带回多年前的文章，无截止日的旧促销（xAI 2024-12-12 “currently … $25 free credits”、DeepSeek 2024 R1-Lite 预览）绕过月初过期规则进入查重卡。`staleArticle`（`src/shared/collection-window.ts`）：仅对文章页（/news、/blog、/index、/press 等；不含价格/文档页、X 帖与重置），类型为 free/new/trial、无截止日、文章日期（候选 `publishedAt`，否则页首日期）早于一年的候选不再提交，计入 `stats.staleArticleSkipped`。文章页上模型把抓取日当开始日时改用文章日期。

回放 2026-09-29 至 10-29 的 158 个文章页候选：只跳过 1 条（xAI $25，已被拒），无已批准权益受影响。曾评估 90 天阈值：会误丢 ChatGPT for Clinicians、Tinker 资助、Manus、Trae 试用等仍有效的长期计划，因此改为一年且只限限时类。页面完全没有日期的旧文章（R1-Lite）仍需人工判断。

### 线索入口收紧（2026-10-29）

非 AI 线索（农行返现、库库ai 网盘会员、Apple 软件更新等）漏入人工队列的三个缺口与对应处理：

- **未准入厂商的模型结案（2026-12-28 起停用）**：采集器以“白名单外的平台”保留线索时，Worker 先查该线索最近一次 `SCREENING_LEAD_MODELS` 判定；若为“不是 AI 羊毛”（≥0.9），按线索模型窄放行的同一守卫结案（周期/签到、发布新闻、官方账号、标题福利词仍保留）。
- **存量回填**：`POST /api/admin/screening/lead-verdicts/apply`（仅管理员）对仍开放的线索套用最近一次受信判定，默认演练，`{"dryRun":false}` 才写入，每请求 20 条，按 `nextCursor` 续传。
- **综合信源的“免费”**：IT之家/媒体 RSS、HN、Reddit 改用 `isStrictLead`，单独的“免费”须与额度、token、积分、试用、调用、会员、次/天/月等词相邻才算线索。按 2026-09-29 至 10-29 回放少收 53 条（52 条后来被拒、1 条为已上架），无新福利损失。AIHOT 保持原规则（严格版在 AIHOT 上会丢 5 条真实新福利）。

### 查重卡：页面记忆、阅读器页面与模型结案（2026-10-22）

起因：10-12 起每天新开 24–64 张查重卡，10-15 以来 253 张全部人工结案，其中 75% 是已上架权益的重复；约七成来自每 6 小时的官方页面重抓，而不是线索。gate0（仅线索、仅精确转帖）不处理查重卡。同页重读几乎不生效：已批准条目的证据地址常是兄弟页面（`/zh/pricing` 对 `/pricing`、x.ai/news 列表对文章页），管理员的“与 X 相同”不被记住，下一轮重抓又开新卡（Tripo 8 天 13 张）。

- **页面记忆**（`findSameSourceReread`）：管理员（非 `policy:` 署名）确认过“与 X 相同”的候选所在页面，视同 X 的页面；当时确认的原文仍在页面上即可作为锚，其余条件不变（官方登记页面、未截断、候选无新金额/模型/门槛、恰好一条符合）。只作用于确认时的那一个页面。
- **阅读器页面**：仅能经 Jina 读取（`fetch_kind=indirect`）的已登记官方页面可用于同页重读；最终地址须仍是同一页面（跨站跳转不算），原文锚与“无新内容”守卫不变。
- **模型结案（2026-12-28 起停用）**（`src/worker/screening/model-duplicate.ts`）：Worker 变量 `SCREENING_DUPLICATE_MODELS`（逗号分隔，填 `SCREENING_MODELS` 中的固定模型）中的模型对查重卡给出 `duplicate_published`、置信度 ≥0.9 时，经守卫后按 `duplicate` 拒绝结案，署名 `policy:screening-duplicate-v1`，理由写明已上架 X。守卫：卡片仍开放、X 已批准且未撤下、同平台、候选金额/模型/门槛都在 X 的批准条款中、非重置、定期活动（有截止日期且含每日/每周/每月）不处理、候选日期不超出 X 的窗口、管理员未曾对该来源撤销过模型结案。`openrouter/free` 兜底模型不在名单内，永不结案。当前变量留空，模型只提供建议。
- **抽查与撤销**：「自动关闭抽查」顶部「🤖 系统查重结案」列出未确认的模型结案；「✅ 关得对」记为确认，「↩ 不是重复，放回队列」按原拒绝 `reopenDecision` 重开查重卡（保留拒绝历史，不自动批准）。接口（仅管理员）：`GET /api/admin/screening/spot-check/cards`、`POST .../cards/:id/confirm`、`POST .../cards/:id/undo`。
- **存量卡**：上线前已有模型判定的卡不会再筛选。`POST /api/admin/screening/model-duplicates/apply` 默认演练，只报告“would close / keep: 原因”；`{"dryRun":false}` 才结案，每请求 2 张，按 `nextCursor` 续传。
- 卡片级模型筛选只在官方页面抽取路径运行（`pipeline/run.ts` 的 `screenCandidateReceipts`）；线索经旧适配器（`legacy-adapter-v1`）产生的查重卡没有卡片级判定，模型结案暂不覆盖，线索级判定只在抽查与校准中使用。

### 拒绝记忆与噪声信源（2026-10-22）

页面记忆只记住“与 X 相同”，管理员的拒绝不被记住，同一页面的同一段内容每轮重抓都回到查重（10-12 起在已有拒绝的页面上又拒了 117 次）。现由 `findSameSourceRefusal`（`src/worker/identity/reviewed-legacy.ts`）补上：管理员本人（非 `policy:` 署名）90 天内、仍有效且不是证据不足的拒绝；被拒原文仍在同一页面上；新候选引用同一段原文（折叠后包含或文本相似度 ≥0.8）；且没有被拒候选缺少的金额、模型或门槛。满足时沿用该拒绝结案（`identity_refusal_applications`，`identity_basis_json.reason=same_page_refusal`，原因码同名），重置标签不处理。与页面记忆共用一次管理员决定读取，单请求查询数不变。按 10-12 起数据回放，117 次中 61 次会自动结案。

「自动关闭抽查 → 🧠 沿用你的拒绝自动结案」按被沿用的拒绝列出最近 7 天的结案次数；「↩ 不该沿用，恢复审核」对原拒绝执行 `reopenDecision`，内容回到查重队列，此后不再沿用。初筛页「噪声信源」列出 30 天内被重读至少 5 次却没有新上架福利的信源，可写明理由停用。接口（仅管理员）：`GET /api/admin/screening/spot-check/refusals`、`POST .../refusals/:id/undo`、`GET /api/admin/screening/noisy-sources`、`POST /api/admin/sources/:id/enabled`（`{on,reason}`，记录在 `config.enabledChange`）。

### 即将开始：官方预告（2026-10-23）

Codex 重置预告只公布美西日期时，整天保留在「即将开始」，直至同一事件确认或该日结束。看到「原文与原帖不一致」时，先核对 X oEmbed 是否截断正文或省略回复收件人，见[预告与确认](aihot-reset-auto-publish-2026-10-18.md#2026-12-31-预告与确认)。

首页「即将开始」除写明未来开始日的限时活动外，还收官方已预告、尚未开放的福利：抽取输出 `notYetLive` 与可选 `liveBy`，`toOffer` 写入 `evidence.upcoming = {announcedAt, by?}`；AIHOT 已预告未确认的重置写 `evidence.landsBy`。首页在 `by`/`landsBy` 之前显示为即将开始（标注预计开放或落地时间）；没写时间的预告只在公布后 14 天内显示，之后列入初筛页「预告待确认」（`GET /api/admin/screening/coming-soon-review`），由管理员在线编辑去掉预告或撤下。常驻类福利的预告同样显示。

### 无法定位的重读与线索卡筛选（2026-10-23）

身份 enforce 模式下，Worker 只接收至少有一段摘录逐字出现在提交原文中的候选；模型复用已批准条目 ID、摘录又不在页面上（或被 `toOffer` 清空）时，每轮都报 `identity extraction incomplete`，6 小时全量采集几乎轮轮标红。现在 `pipeline/run.ts` 提交前先做同样的检查：官方页面候选跳过并计入 `stats.unanchoredSkipped`，线索候选计为字段不合规、线索保持待人工处理。线索抽取与受阻线索复核产生的查重卡现在也调用 `screenCandidateReceipts` 做卡片级筛选，模型结案曾因此覆盖线索卡。2026-12-28 起 `SCREENING_DUPLICATE_MODELS` 留空，线索卡也只记录建议。

### 查重守卫、就绪检查与详情字段（2026-10-24 至 10-26）

- 回填就绪检查 `requireIdentityReady`（`src/worker/identity/adapters.ts`）不再把规则结案（`resolution.ruleId`）和 gate0 结案的线索当作未完成身份接入；此前一条规则结案的线索（#7907）会阻塞所有平台的身份接入。
- “没有新内容”守卫 `introducesNothingNew`（`src/shared/identity/perk-anchors.ts`）忽略 `net` 展示门槛（`DISPLAY_REQUIREMENTS`）以及 `benefitText` 中的时长与倍数，避免同一权益因展示口径被判为有新门槛或新金额。
- 详情页新增「使用前注意」`evidence.cautions[]` 与「在编程 Agent 里使用」`evidence.apiAccess = {baseUrl, format, modelIds}`，均为证据字段、无需迁移；抽取（`pipeline/offer-draft.ts`）只保留原文中出现的 URL 与模型 ID。卡片与详情显示门槛标签（零门槛 / 需验证 / 需付费），由 `requirements` 推导。
- 管理员编辑证据时 Worker 以已存证据合并客户端发送的键（`src/worker/admin.ts`），审核脚本 `offer.ts` 的 `mergePatch` 同样逐键合并，客户端未发送的证据键不再被清空。

### 只收现行权益（2026-10-22）

管理员决定自动采集只收现行、即将开始或本月内结束的权益，取代 2026-10-01“过期活动进历史”。`src/shared/collection-window.ts` 的 `endedBeforeThisMonth` 以来源时区判断：`claimEnd` 早于本月 1 日即不提交。作用于官方页面抽取与线索抽取（`pipeline/run.ts`，计入 `stats.endedSkipped`；线索的候选全部已结束时直接关闭并写明截止日）及受阻线索复核（`pipeline/lead-review.ts`，以官方原文为证结案）。没有写明结束、仍在进行的旧帖照常收录，不按发布时间判过期；`standing` 与 `reset` 标签不受影响，Codex reset 专用流程、管理员手动与快速上架、官方补证更新已有待审稿也不经过这道门。审核侧同口径见仓库审核技能。

### 入口过滤规则（2026-10-16）

模型筛选仍是影子模式，但**管理员批准的标题规则例外**：线索写入时（`POST /api/ingest/leads`）按 `screening_rules` 中启用的 `title_pattern` 匹配标题，命中即关闭线索（`status=rejected`，经身份系统留拒绝记录），不再研判、搜索或进审核；`SCREENING_MODE=off` 时不生效。后台一级「初筛」页的「入口关键词规则」：

- 建议：从管理员在线索阶段的拒绝（`decision_labels`，owner）中挖掘同一类别累计 ≥3 条的共同标题词；只学 `non_ai`（含优惠券、购物券）、`ordinary_discount`、`relay_station`、`account_pool`、`personal_giveaway`。`duplicate`、`unverifiable`、`expired` 不说明“这类线索不该收”，不参与。
- 创建前校验：规则命中任何已批准条目或已关联线索的标题即拒绝（409，列出冲突标题）；可勾选“同时关闭现有未处理的同类线索”。“不再建议”记为 `declined`。停用后立即不再拦截；`hits` 记录拦截数。
- 接口（仅管理员）：`GET /api/admin/screening/rules`（规则与建议）、`POST /api/admin/screening/rules`、`POST /api/admin/screening/rules/:id/retire`。

### 查重减负（2026-10-16）

一周 283 张查重卡全部由人（管理员或代理）决定，其中 70% 是已上架权益的重复报道。改为：

- **同页重读自动确认**（`findSameSourceReread`）：按同平台 + 同一官方页面（规范化 URL）匹配已批准条目，不再要求模型生成相同的条目 ID；已批准的权益原文须仍在页面上（`pageContains` 折叠换行、全半角、标点、千分位），候选的金额、模型、门槛须都已在批准条款里（`introducesNothingNew`）。同页多条已批准条目时须恰好一条符合，否则人工。命中后默认沿用批准条款；页面写明的延期、提前结束或模型减少按上文「自动条款更新」自动应用。
- **同一权益合并一张卡**（`identity/perk-group.ts`）：同平台、金额/模型一致且文字相近（或文字高度相近）的未决候选并入 21 天内已开的同类卡（每卡最多 10 条），金额或模型冲突一律不并。卡片上的“关联/新建”作用于所选来源，其余来源随后按 `duplicate` 一并结案；拒绝整组拒绝。2026-11-24 起同一官方页面（规范化 URL）且标题相近（≥0.5）、金额/模型不冲突的也并卡，即使只有一条写了金额。存量卡用 `POST /api/admin/identity/regroup`（默认演练，`dryRun:false` 执行）合并。
- **积压提醒**：管理员提醒每日至多一次，查重卡超过 20 张或最久超过 48 小时即加入日报队列（`IDENTITY_BACKLOG_MAX`）。
- **真实分工统计**：`GET /api/admin/review-stats?days=7`，后台「准确率」页显示。查重决定按请求 ID 区分：`ui-` 为网页点击、`fast-track-` 为快速上架、其余管理员请求为代理/脚本；线索区分系统、入口规则、人工。

### 查重卡“系统核查中”死锁（2026-10-16 修复）

症状：卡片长期停在“官方原文尚未核实 / 系统核查中”，管理员看不到决定按钮，系统也不处理；一周内身份自动处理 `resolved` 次次为 0，错误被吞成 `deferred`。原因与修复：

- **原文核实失败会循环**：系统重抓官方页后，若页面上找不到候选摘录（脚本渲染页、页面已改、原文来自媒体）或只能经 Jina 读取，`scanIdentityTask` 抛 400 且不记录，卡片保持 `needs_source`（按钮只在 `ready` 时显示），下一轮再试。现记为 `source_unverifiable`：卡片交给管理员（可决定、附同厂商活动列表以便“关联同一活动”、或 ⚡ 快速上架/拒绝），3 天后再自动复查；常规重扫不再把它锁回。
- **遗留线索耦合的候选永远 409**：候选创建时绑定原线索的处理状态；线索之后被关联/关闭/重排，提交前置条件再也不成立，每轮 `identity revisions changed`，且不计尝试次数、永远排在重试队首。现在原线索已变化时解除耦合，候选独立判定。
- **审计补充（同日）**：关联了查重卡的线索在线索队列与提醒中隐藏、自身操作被拒，卡片决定后却无人重算线索，27 条自 10-04 卡住；采集每轮调用 `POST /api/ingest/lead-sweep`，对关联卡已全部结案的线索重算（关联/关闭，或回到线索队列交人工），自动复核超过 24 小时仍 `checking` 的线索转人工并写明原因。`history_unusable` 的查重卡同样交管理员决定（原先既被排除出系统队列又隐藏按钮）。
- **身份流程不再吞错**：采集日志 `identity.errors` 按原因计数，`identity.handedToOwner` 记录交给管理员的卡数。

### 查重模型辅助下线（2026-10-17）

Worker 的规则比较器在入库时已自动结案约 95% 候选（重复已拒/已上架）；剩下的才开查重卡。GitHub 采集原先再领取这些卡、重跑同一比较器后调用免费模型，但结果只能是“仍需人工”：10-11 至 10-17 约 246 次，0 次自动决定，存下的 128 个结果全是 `retrieval_incomplete`（同产品历史超过 8 条或产品未知，根本没调用模型）。现采集只做重试、原文核实和历史扫描，不再领取 `/api/ingest/identity-tasks`，也不读 `IDENTITY_MODEL_ASSIST`（GitHub/Worker 的该变量可删除）。查重卡由每日[值班编辑](#值班编辑)先判，未决的由管理员按“系统建议”与同厂商历史列表决定。

### 自动关闭抽查（2026-10-16）

面板另有「🔄 自动条款更新」（2026-11-24），列出系统按官方页面自动应用的延期、提前结束、模型减少及未能应用而留待审的条目，可确认或撤销，机制见上文「自动条款更新」。

后台一级「初筛」页的「自动关闭抽查」列出最近 7 天系统自己关闭（自动研判或入口规则）、管理员尚未看过的线索，建议每周看一次。标题提到已知厂商或含“免费、额度、赠送、credits”等词的排在“可能误关”组。每条可：选类别后「✅ 本组其余都关得对」（写 owner 标签，即里程碑 2 的校准样本；每次最多 15 条）、「✗ 误关」（`resolution.spotCheck.verdict=wrong`；入口规则的 `overrides+1`，命中 ≥10 且误关率 >10% 自动停用）、「⚡ 上架」（快速上架并把该线索改为 linked）。接口（仅管理员）：`GET /api/admin/screening/spot-check?days=7`、`POST .../spot-check/confirm`、`POST .../spot-check/:id/wrong`。

线索阶段的内容类拒绝（同上类别及 `paid_bundle`、`model_news_only`）同时进入 `/api/ingest/corrections`，研判与抽取提示词即时可见；每周 distill 把它们归纳成“研判时直接不收”的规则。

身份任务：管理员对“没有已知事实”的候选确认“与已上架 X 相同”时，只要 X 已批准且同平台即可关联（`owner_confirmed_same`）；有已知事实冲突的候选仍走原有守卫。若旧会员迁移留下部分已知事实、发放平台或机制仍未知，管理员同平台关联还允许候选与目标已批准版本的完整规范事实完全一致（忽略证据引用编号）；新增事实、不同会员资格、已有拒绝决定和非管理员操作不会通过此路径。关联复用已批准版本，不改写条款或再次发布。

公众号证据：`mp.weixin.qq.com` 文章仅当其 `__biz` 在平台 `wechat` 字段中，或该篇文章网址本身已登记为官方信源时才算官方；其他无 `__biz` 的短链、未登记账号不算。管理员通过以公众号文章为证据的条目时自动追加该 `__biz`。

## ⚡ 快速上架（管理员）

会员复选框只指定适用套餐，提交带 `membershipSelectionOnly=true`。模型负责补齐原文中的计费周期、地区、席位、订阅日期及试用限制；仅在模型输出的产品/套餐集合与勾选一致时沿用完整资格。受阻任务重新勾选后自动排队补字段，不能把没有限制控件误解为没有资格限制。已有脚本提交完整 `membershipRequirement` 且不带该标记时，仍按明确的完整资格修正处理。

后台一级「⚡ 快速上架」页提供唯一表单；线索、查重与初筛抽查中的按钮只携带上下文跳转到这张表单。快速上架仅管理员可用（审核员 403）。管理员担保“官方发布”或“我亲测可领”，填厂商（已有厂商或新厂商名称；厂商 ID 由系统生成，不用填）、官方链接、主要权益即可，跳过筛查、官方核验与审核闸门。迁移 `0042_fast_track.sql`：`fast_track_jobs` 任务表，`offers.fast_tracked_at`。

- 链接即登记为厂商官方地址：公众号链接一律接受：带 `__biz` 或能从正文读出 `__biz` 时登记该公众号，读不到（分享短链、微信验证页）时只把这一篇文章登记为官方信源（`tier=official`、不抓取）；X 链接追加账号（已登记的员工账号 `staff_handles` 不升级为官方账号，条目证据为 staff）；已在白名单的不重复登记；平台无官网时写入 `site`；否则新增 `tier=site`、`auto_publish=0` 的信源（id `<平台>-ft-*`）。新厂商直接以 `approved` 建档。
- 提交后触发一次快速采集；`runPipeline` 最先处理快速上架队列：读链接正文，用专用提示词（管理员已担保，只补字段、不判断收录）补字段，取与主要权益最相近的候选。免费模型缺字段或核对未通过时，带具体错误再免费抽取一次。仍未通过或免费模型不可用时，由 DeepSeek 兜底，共用 `MONTHLY_COST_CAP_CNY` 月度上限。付费模型预留返回 `quota=cost_exhausted` 后，本轮停用该供应商，继续使用其余可用模型。没有可用模型时将当前条目推迟到下一轮。主要权益原文即条目额度文案，管理员填的标题/日期优先。
- 基础字段（标题、类型、领取方式、额度、模态、门槛≠unknown、截止方式、date 时的截止日）齐了立即上架；格式错误先规范化（如 UTC+8），使用完整入库 schema 预检；缺字段或校验失败携带已有字段、管理员输入与具体错误交回模型修正。两档都失败时在本轮内隔 30 秒重试（不另起采集：采集串行，新运行会排在本轮之后），共 3 次后交管理员（可点“让模型重新读取”）；两档都只补到部分字段时，送最完整的一份并在本轮重试；三次仍失败才显示「自动补全未完成」，保留错误和可选人工修正。
- **发布前字段语义核对**（2026-10-19）：抽取完成后必须另调一次模型核对分类、实际输出模态和新老用户范围；不能把全局限免写成个人首次试用，不能把付费会员等同老用户，也不能把 UI、截图、图片输入当作免费生图。判断保留来源/管理员描述中的连续原句，缺少原句的判断交回模型修正（同档最多两次，免费优先，付费兜底继续共用预算）。网络由共享版别口径补全，预检及 Worker 使用真实平台 ID。服务器校验核对记录与最终字段一致后才发布，缺记录/摘录失真或仍冲突则自动重读，不把“模型说通过”当依据。模型初稿、核对事实、纠正前后字段和模型名保存在任务 `fields_json.semanticReview`，不进入公开字段。
- **会员门槛**（2026-10-19）：管理员授权快速上架时，模型只收到最多 12 个相关已核实产品及其全部已核实套餐，优先按厂商、已选和草稿引用、管理员描述和标题及备注、页面正文匹配，校验仍用完整目录，自行补 `membershipRequirement` 的产品、套餐、或/且及限制；服务端验证目录版本、所属关系和资格结构，再经受控草稿编辑发布。管理员可选勾套餐；带 `membershipSelectionOnly=true` 时只指定身份，未核实状态也须交由模型补全完整限制，不能直接覆盖模型结果。脚本不带该标记提交完整资格时仍以明确修正为准。无法映射或目录变化时把错误交回模型，不能伪造目录 ID、删除实际门槛或直接确认普通采集结果。付费兜底的判断包含会员结构与完整 schema，不再只检查基础字段是否存在。
- **目录阻塞与进度位置**（2026-10-19）：模型只收到已核实的会员产品和套餐；选中待核实或停用目录项时立即暂停为 `membershipCatalog`，保留目录修订、问题项和来源，不浪费三轮模型重试。管理员在一级「⚡ 快速上架」页查看所有未完成任务、原因和目录入口；「补录」只处理普通线索补录。目录更新且阻塞已解除时，队列或后台同步会自动归零尝试次数、让模型重新补齐资格，不手工修改旧模型结果；管理员已明确选定资格的任务不会被静默替换。已完成记录折叠为纵向卡片网格。
- **外部决定同步**：已暂停任务若对应条目已被人工批准，或原线索已明确关联同平台已批准条目/已拒绝，自动同步到已上架/已拒绝；保留 `resolution_json` 原因。后台以独立 reconcile 请求同步，采集队列每次也同步最多 3 个。不同平台的错误 lead 关联不会被接受。`rejected` 为终态，不再重试。
- 上架走身份系统：建候选 →（如有身份任务）以管理员身份确认为新活动 → 以管理员身份通过初审。单个请求受 50 次 D1 查询预算限制，任务按步保存进度（`publishing`），流水线或后台调用 `advance` 续传，通常 4 个请求完成；同一步在新请求里仍无进展则转「需要你补充」。已批准的重复活动视为已上架；此前被拒的同一活动不自动重开。
- 关联线索标为 `linked`；从「权益活动查重」卡片发起的，上架后该查重任务按“与新条目重复”（duplicate）自动结案（迁移 `0048`，`fast_track_jobs.identity_task_id`）。快速上架 24 小时内不进入即时（临期）推送，次日飞书日报照常带上。

## 线索写入批量

`POST /api/ingest/leads` 在 enforce 模式下受每请求 50 次 D1 查询预算约束（约 3 次 + 每条新线索 3 次，命中筛选规则时约 6 次）。中继与流水线按 `LEAD_POST_CHUNK = 5` 分批发送；Worker 每条 INSERT 最多 16 行（6 个绑定列，D1 单语句上限 100 个参数）。2026-10-13 起 linux.do 连续失败即因批量过大（PR #41）。

## 线索关键词与综合福利版块

线索关键词（`pipeline/lib.ts` 的 LEAD）覆盖服务故障补偿/消耗返还和只写“全局重置/Day N Reset”的员工公告，也识别 `Day 13/ Le limit reset` 这种带简短修饰词的写法。AIHOT 动态按标题与摘要一起判断；重置接口每个事件只出一条线索，用最早的主公告并附全部回帖与事件时间。若主公告只在 `posts[].context`，仅补同作者、ID/网址一致、含福利语义的 `reply` 上文，规范化 `/i/status/` 为作者地址；不将 `quote` 旧事件或其他作者上下文选作本轮主帖。正文优先 `fullOriginalText/fullText`，同一推文去重；上下文仍只是线索，官方证据须单独读取（2026-10-18 Day 13 回归修复，发布状态见[排查凭证](codex-reset-missed-2026-10-18.md)）。社区 feed 的 `config.filter`：`all` 整版收录，`ai` 只收标题涉及 AI 产品/模型且不是中转站、号池、倍率推广的帖子（综合福利版块用），缺省按 LEAD。中继信源的代码由 Mac 主检出运行，合并并拉取后再切换配置。

Reddit 匿名 RSS 返回 404。Mac 每 6 小时读取 `relay=mac` 的 Reddit 新帖。配置了 `REDDIT_CLIENT_ID` 和 `REDDIT_CLIENT_SECRET` 时优先用官方 API，否则通过本机 OpenCLI 的 Chrome 扩展（实测 CLI 2.2.0）后台读取。保留 Chrome 的 Reddit 登录，运行 `opencli doctor` 确认扩展已连接。

- 主列表按最新排序，只读 25 帖。滚动凑够 50 帖时页面可能已卸载最新的 25 帖。每次主列表读取成功后都在同版补搜过去 24 小时的福利关键词，按帖子 ID 去重，用 `isStrictLead` 筛标题。帖子只作线索。格式、版块或链接不符的行直接跳过，整批不合格或主列表为空时报错。
- 只用主列表中有效的 `created_utc`（Unix 秒）计算最新帖年龄。2026-12-29 各抽取最近 25 帖，ClaudeAI、LocalLLaMA、singularity 相邻帖最长间隔约 0.35、1.11、1.86 小时。为冷清时段预留至少三倍间隔，分别超过 2、4、6 小时才报过旧，其他版块默认 6 小时。缺失、非正数或未来时间不参与计算，主列表没有可用时间时记失败。补搜不收时间无效或超过 24 小时的帖子。
- 主列表不足 25 帖且补搜失败时，记录实际读取数并记失败。满 25 帖时补搜失败只告警。新鲜度或覆盖不足时仍提交有效线索，快照记失败，进程以非零状态退出。

运行 `npx tsx pipeline/reddit-relay.ts --check-reddit` 可对种子配置的三个版块做 Chrome 只读验收，不读生产密钥、不写入网站。检查每版主列表数量、最新帖年龄、合并去重数和命中数，读取成功但零命中正常。正式任务日志在 `~/Library/Logs/ai-yangmao-reddit-relay.log`。

官方出处搜索：配置了 Actions secret `EXA_API_KEY`（2026-10-15 已配置）时调用 Exa REST `POST https://api.exa.ai/search`（`type:auto` + `objective`，不取正文，只要结果网址），调用方以 `site:` 写的登记官方站点与 X 账号转成 `includeDomains`；未配置密钥时用 Exa 匿名 MCP 端点。两者限流或出错时改用 OpenRouter 联网搜索插件（免费模型，约 $0.007/次），按次预留并入账到同一月度付费上限，每轮最多 `OPENROUTER_SEARCH_PER_RUN`（默认 6）次。线索研判只附线索提到的平台的已有条目；`MODEL_OUTPUT_LIMIT` 为 8192，给推理型模型留出输出余量。

微信公众号文章：云端直读不足时先试 Exa，再试 Jina。值班编辑直读和 Jina 都失败、正文不足或遇到微信验证页时再试 Exa（其他网页同样兜底，X 帖子除外）。验证页和空正文不算证据，Exa 仍按间接来源处理。只有公众号原文的线索立即转人工（`manualNow`），结论附可读到的原文，管理员审核提醒置顶为「⚡ 公众号福利：点开一键快速上架」，后台线索卡的快速上架表单预填链接、标题与备注。诊断某个网址能否被生产读取器读到：`gh workflow run collect.yml -f probe_urls=<网址,…>`（只读取并打印方式、长度与正文开头，不运行采集，不输出密钥；排队时会取代同组尚在等待的定时任务）。

已收录内容不反复交给模型：官方页面只有出现上次快照里没有的羊毛相关句子时才重新抽取（删句、换序、空白变化只更新快照，计 `unchangedPages`）；已批准条目被重读且全部原文摘录仍在页面上时不再提交（`rereadUnchanged`），身份侧同一官方页面重读按 `same_source_reread` 沿用已批准版本；线索自身网址就是某条已批准条目的证据原文（同一网址或同一条 X 帖子）时直接关联、不调用模型（`leadsLinkedByUrl`）。自动受阻复核只处理 3 天内的线索，管理员补录和管理员手动重试不受限，更早的线索留在后台列表。

线索关联已有重置条目时按事件日期硬性校验（流水线三条路径及 Worker 复核结果），不同轮次降为人工处理。运行统计中复核/身份队列的等待与重试记入 `backlogDeferred`，不再使整轮 `coverageDegraded`；信源未抓、研判未执行、异常和核验失败仍算覆盖不完整。

## Discord 官方公告采集

2026-10-10接入：自建服务器关注厂商官方公告，再由读取Bot通过Discord REST API读取自己的接收文字频道，不访问其他服务器的消息API。Discord follow只同步厂商选择发布的公告，不等于完整时间线。

当前接收频道：official-announcements（1558646770689384560），自建服务器1558646769938735136。GitHub Secret为DISCORD_BOT_TOKEN，Variables为DISCORD_CHANNEL_ID及DISCORD_GUILD_ID；本机配置在忽略的.codex/discord.env，Token不得进文档、日志或提交。

信源discord-official-announcements加入每小时快速通道和每6小时全量通道。只接收IS_CROSSPOST且原始guild/channel匹配sources.config.publishers的公告；系统提示、普通成员发言、测试消息、原文已删除公告不产线索。当前已核实Midjourney guild662267976984297473 / announcements952771221915840552，依据为Midjourney官方文档直链。新增厂商需先核实官方入口与原始频道，再定向扩展映射；不能只凭Webhook名称、头像或正文自称官方。

来自未登记服务器/频道的转发会被跳过（不产线索、不再让整个信源失败），其消息链接记入当轮统计 `discordUnmapped`，并列在后台 补录 → 补信源 的「Discord 频道」卡中，选平台即可一键登记。正文、embed字段及附件链接保留，原始Discord消息URL用于去重。文本命中福利关键词或附有待核实附件的官方公告先产线索，沿现有研判/官方补证进入待审；身份可靠不等于活动批准，autoPublish保持false。

检查点为snapshots.hash的discord:<最后接收消息ID>，沿新到旧分页完整补回，先成功写线索才更新检查点。限流、权限错误、未知来源、正文不可读、超过分页上限或入库失败均保留原检查点并进入信源健康失败。默认20页（2,000消息），maxPages最大100；初次读取同样分页，适合本次新建接收频道。重放由原始消息URL去重；本版本不自动重抽旧消息的后续编辑，条款变更可人工补录/重新核验。

只读验证可运行python3 .codex/discord-probe.py .codex/discord.env；只输出身份、频道和计数，不输出Token或消息全文。频道暂无官方公告时，仅证明读取链路可用，不能声称真实福利已入库。

诊断补跑用collect.yml的only_sources=discord-official-announcements、fast_leads=true、lead_limit=0、lead_review_limit=0、official_review_limit=0，跳过模型与其他业务队列；正常定时运行沿既有预算和审核规则执行。


## 选择式会员资格运维

`GET /api/memberships`返回已确认、历史及资料未确认的目录项；访客都可以选，选择器不显示统一的“待核实”尾标。目录项只记录名称、所属产品、收费属性和来源，不等于福利资格匹配成功。`GET /api/admin/memberships`返回完整目录供审核。管理员通过POST同路径创建pending产品/套餐，公开选择器随目录更新自动出现新项；`/:id/impact?kind=product|plan`预览引用影响，`/:id/verify`只确认上述目录资料，不重新审批已上架福利。新待审活动或真实资格变更按仓库yangmao-review技能确认结构化条件；已批准旧活动仅因目录映射缺失时保留原批准与原文，不生成重复活动审核。目录缺项不准按品牌或档位相似度猜测。

2026-10-11迁移报告中的85条 `needs_review` 包含非公开记录，不是85条待重新审批的上线福利。2026-10-12公开API只读快照为32条已批准旧会员条目尚无结构化匹配，其中14条当前进行中或临期；它们仍在公开目录，个人“只看确定符合的”暂不计入。这个数字随活动结束或历史合并变化，查询前实时核对。

0036新增会员目录、目录审计与offers.membership_requirement；0037以保留行的方式扩展benefit_versions到terms-v2并增加版本迁移映射。发布前备份所涉表与当前版本；D1有FTS虚拟表时整库export不支持，使用明确的`--table`导出相关表并保存只读JSON快照。

`scripts/membership-backfill.ts --snapshot <snapshot.json> --out <plan.json>`仅生成本地预演。快照包含offers、当前approvedVersions和proposals；与`--sql-out`同用时必须提供`--expected-catalog`，可用`--rollback-out`生成保护性兼容回滚。快照与生成SQL含内部数据，保存在权限受限目录，不提交Git。整批原子执行SQL，任何目录/行/身份版本不匹配停止；不拆批绕过断言。迁移仅为确定等价条目创建新V2基线，其余保留needs_review；原V1不可变。

先在备份副本验证DDL迁移、数据迁移、FK完整性及回滚，再在生产迁移、部署、推送并读回公开目录/API/后台与浏览器筛选。新响应schema=membership-v1，更新identity_public_state.generation失效公开缓存。代码回滚必须先用兼容回滚恢复V1公开指针并核查所有新V2变更；保留新增字段、目录和不可变V2历史，禁止直接回到不识别V2的旧Worker处理新写入。


## 公开网页与搜索收录

福利和厂商分别使用 `/offer/<条目编号>`、`/vendor/<平台编号>`，旧编号跳转到现行编号，站点地图为 `/sitemap.xml`，`/robots.txt` 允许读取网页并排除 API。2026-12-29 经管理员批准已打开搜索收录（`wrangler.jsonc` 中 `vars.SEARCH_INDEXING` 为 `on`）。首页、福利页和厂商页使用 `https://ai-yangmao.com` 下的对应规范地址。后台和订阅管理使用首页片段，进入时添加 `noindex`，管理令牌仅放在 `#` 后。API、RSS、日历和不存在或已撤回的条目保留 `noindex`。

如需关闭，将 `vars.SEARCH_INDEXING` 改为 `off`，运行 `npm run build:web` 并重新部署静态首页和 Worker。核对首页、福利页和厂商页均恢复 `X-Robots-Tag: noindex` 和 robots 元标签。

## D1配额熔断与公开快照

部署统一使用 `npm run deploy -- --tag <Git短SHA> --message "<说明>"`。命令先构建页面，再用 `scripts/refresh-public-snapshot.ts` 从线上公开接口刷新 `public/public-snapshot.json`，确认文件有效且不超过 24 小时后才调用 Wrangler 并保留变量。任何一步失败都会停止，禁止上传原始数据库备份。`D1_PUBLIC_SNAPSHOT_UNTIL`设置未来时间时，公开启动接口走快照，后台和采集返回只读503，定时任务暂停；期限后重试数据库。明确的D1额度错误也会触发快照退路。

`D1_REPAIR_RELATED_INDEXES=1`使恢复后的调度先幂等创建reviews(offer_id)、leads(offer_id)索引，再执行原任务；0038迁移登记相同索引。不得为节省读取消除身份回填的快照并发保护。判断额度异常先用Cloudflare分析接口取得日/小时/查询热点，避免继续消耗D1；不同adaptive数据集不能算精确占比。当前应急部署与尚待验证事项见[D1恢复凭证](d1-quota-recovery-2026-10-11.md)。

### 官方短帖补证与误关恢复

OpenRouter 官方上线公告的 Try it 短链、展开链接与卡片按 [专项规则](openrouter-evidence-recovery-2026-10-18.md)处理。X 原文与导航元数据分开，落地页证据绑定其自身 URL。仅缺额度描述或模型空输出不能关闭该官方线索。

后台“自动关闭抽查”的“误关”按钮会恢复审核；旧 wrong 但未恢复的线索同样列出。`POST /api/admin/screening/spot-check/:id/wrong` 接收列表的 `expectedVersion`；返回 `more=true` 时用返回的新版本继续，`recovery.state=completed` 才表示恢复完成，不能把恢复当上架。已关闭拒绝记录仍在，恢复决定取代旧拒绝，负面学习不再使用已纠正/已被取代的记录。该操作仅管理员可用，仍保留版本和每请求查询预算。

身份查重历史选项显示已上架、已拒绝或待审状态。对于身份未能证明且所选旧记录没有已批准版本的关联请求，接口明确提示改选已上架主条，或按重复拒绝并记录原对象；不自动批准或重开旧拒绝条。

误关恢复区分原始线索与已抽取候选：`lead-closure-v1` 的 observation-only 拒绝快照只作历史凭证；恢复时写取代旧拒绝的 reopen 决定，并将线索置为 retry、清空活动任务、立即进入正文研判和官方补证，不把整页快照生成待核对权益。聚合忽略已移交重研判的旧快照；普通完整候选仍按原身份任务恢复。中断后可继续恢复，不重复写决定。Linux.do 帖子读取优先 post/cooked 正文，Jina 文本按帖子边界去除导航、相关推荐和页脚，保留回复、图片及证据链接；无法识别时保留原文供人工核对。

快速上架补字段按实际发布内容生成请求修订号：历史回填检查失败已占用旧请求时，管理员纠正字段后以新修订恢复，保留旧凭证，仍经权益身份去重，不删除或覆盖旧请求。管理员可在needs_owner任务的complete请求中指定basis=official或tested，以明确亲测证据；审核员不能访问该接口。

## 快通字段真实模型重放验证

`gh workflow run collect.yml --ref main -f fast_track_review_job=<已有任务ID>`：读取该任务保存的真实模型初稿和当时正文，调用生产相同的独立字段核对函数与语义校验器，检查会员结构与目录；调用完成后才读取已批准主条目进行比对，主条目不会作为答案传给模型。此模式不重新发布或修改权益、任务和审批，只将模型用量计入既有预算，输出 `fast-track-semantic-verification` 凭证。用于重放真实错例，不能用成功的空队列运行替代。该输入与 `probe_urls` 不应同时使用。

另加 `-f fast_track_rebuild=true` 可只读重建：仅从该任务原始厂商、链接、权益描述和备注及当前完整会员目录运行生产补字段链路，不传管理员补丁、保存草稿或批准答案；模型完成后才比较基线，凭证含完整字段、会员、校验、目录版本、模型和用量，业务写入恒为 0。

### 线索复核受阻上限与阅读器核验（2026-10-28 管理员确认）

- 线索复核的技术性受阻（正文抓取失败、模型输出无效等 `retry`）不计入 `inconclusive`；同一线索连续受阻达到 `LEAD_TECHNICAL_RETRY_LIMIT`（4 次）即转人工，理由前缀“自动复核连续 N 次受阻”。因模型额度耗尽推迟的轮次由采集器标 `deferred`，不计次。
- 模型给出的线索判断摘录不在原文中时，不再抛错重试，而是降为 `unresolved`（无结论），按三次无结论规则交人工。
- 阅读器（Jina）读取、声明地址与最终地址都是原页面的已登记官方页面，视同直读：可核实新候选的发放产品与查重卡的重新核验。跨页跳转、阅读器未确认来源、截断正文仍不算；是否为登记地址仍由 `officialTier` 判定。

**省模型预算（2026-11-23 管理员批准）**：官方页面新增句子没有金额、额度、免费、赠送等福利信号时不重读；信源页面本身只有曾产出过条目才允许 DeepSeek 兜底（新文章不受限）。linux.do 线索新增三条经历史回测的标题规则（中转/倍率/号池、个人送码/抽奖、无福利词的上线新闻），在 `screening_rules` 中可停用，命中即按规则结案并进入抽查。

## 值班编辑

值班编辑已核实的草稿和更新提案在等待上架或确认且对应审核任务尚未结束时，官方复核跳过补证，过期占位仍照常回收。

本机无需配置 `EXA_API_KEY`。如已配置，读正文优先用 Exa `/contents`，密钥不传给判断模型。无密钥或读取失败时改用匿名 MCP `web_fetch_exa`，进程内串行请求，至少间隔 3 秒，限流后本进程停用匿名正文读取。

先按顺序应用迁移至 `0057_duty_rescore.sql`（保留历史评分时间，下轮重评有任务的已完成错例，可能立即升档），再发布 Worker。用 Worker Secret 设置独立的 `DUTY_TOKEN`（至少 32 个字符，不能与管理、审核或采集令牌共用）。只向本机值班程序提供这个令牌。未设置时专用接口返回 401。撤销令牌可阻止后续提交和兑现，已有待审草稿保留给管理员。程序操作见 [值班编辑](duty-editor.md)。

- `POST /api/duty/runs` 领取 90 分钟运行窗口。Hermes 每小时后台执行 `run --if-missed`，日志写入 `~/.hermes/logs/ai-yangmao-duty.log`。带 `ifMissed: true` 时，纽约时间早于 08:00、当日已有成功或已启动三轮均返回 409 `not_needed`，补跑遇到 409 静默退出。每天先调用 `/settle` 直到 `more` 为假。单次只批准一项，任务版本变化即放弃本次决定。批准守卫拒绝后搁置三天，同一草稿连续搁置三次后交回人工。
- `/work` 按卡片、线索、老条目分页。X 和公众号首次开搜索，无截止日的限时条目每 30 天复查，与首次补查共用 `--backfill`。`/vendors` 和 `/vendors/:platformId` 提供官方渠道和同厂商历史，`/pages` 每批最多 50 条。OpenAI、Google、Anthropic、xAI 专用通道的重置留给云端，其他厂商的重置和加赠由值班编辑判断。因重置搁置的卡片和线索保留管理员提醒。
- 更新漏掉官网仍有的词、数字或日期时，程序用 `fact_lost` 提醒一次，不拦截。提醒计入调用上限，不占普通重试次数；没有剩余额度就采用已通过核对的答案。
- `/decisions` 每次提交一条，返回 `more: true` 时原样重交，不能更换判断。重复拒绝只作为策略决定，名称为 `policy:duty-v1`。新上架、更新、关闭每轮上限分别为 15、15、60。新条目通常等待至少 20 小时，48 小时内截止可立即兑现。复杂结构化事实留给管理员。完成或中断均调用 `/runs/:id/finish`，只提交计数及简短原因。
- 服务端在核对引文、事实、已拒决定和未结任务后，将合格更新标记为 `detail_json.lowRisk=true`。`lowRiskKind` 按最终字段记录 `deadline`（延期）、`models`（增补模型）、`wording`（标题或权益描述）、`steps`（领取步骤）、`validity`（个人有效期），多项用 `+` 连接。新增条件、数字、限额和日期逐条对照最终证据页上核实的引文，不能覆盖、删去或否定旧条款。结构化门槛和估值等字段有变时交人工。日报和抽查显示改动片段。等待 20 小时后由下一轮 `/settle` 按原批准规则兑现，与其他自动更新共用每轮 15 条上限。各类共用最近 50 个已评分的低风险结果，错两次就转人工，人工判定继续计分，窗口内错误少于两次自动恢复。曾撤销值班更新或自动条款更新的条目仍交人工。
- 核对截止日、标题、权益说明和有效期时，同一时刻不算变化。缺时区且相差一天时，对照同页直读和阅读器，任一份有旧日期就保留原日期，两份均见新日期才确认。无法确认时，日报与抽查标明「时区未确认」，须人工确认。
- 其他条款变化默认人工确认，最近 30 次全对后改为等待 20 小时。新上架最近 50 次全对后改为立即生效。任一类最近 50 次有两次错误则单独降级。每次运行开始核对已完成结果，管理员修改后批准仅对已提交事实的纠正计错，补证、润色或清空失去依据的美元估值不扣分。拒绝、下架、失去批准状态或撤销计错，自动批准满七天未被纠正计对。
- 每天查看管理员日报开头。标为免费却仅随付费套餐附送的老条目以 `paid_bundle` 搁置，保留监测原文。日报最多显示本轮八条建议下架，抽查可查理由，须人工下架。开始运行后超过 26 小时未成功完成时，检查 `duty_missing`、本机定时任务和模型登录情况。检查 `duty_runs` 的开始、结束、状态和备注，避免把网页或模型原文写入故障通知。
- 管理后台「自动关闭抽查 → 值班编辑」查看近七天的依据并撤销。撤销关闭会重开原审核，撤销已上架条目会下架，撤销更新会取消待审提案或恢复原批准字段。等待中的新条目交还人工审核。遇到更新的审核版本时先人工核对，禁止覆盖。

## 按厂商订阅

先应用 `0062_subscriptions.sql`。用密码管理器生成独立的 32 字节随机密钥，安全保存后通过 `npx wrangler secret put SUBSCRIPTION_KEY` 交互写入。不要放进仓库或命令行参数。部署保留密钥。未配置或不足 32 个字符时，群订阅接口返回 503，页面只展示日历和 RSS。

访客在 `#subscribe` 选厂商，空选表示全部。日历和 RSS 在公开条目缓存上筛选，不创建订阅记录。机器人地址用 AES-GCM 加密，另存 HMAC 查重。随机订阅编号经独立用途的 HMAC 生成 128 位管理令牌，库中只存令牌的 SHA-256。每个群成员都能使用消息里的链接修改、暂停或删除此订阅。每个网络每 UTC 日最多发起 5 次新建测试，全站最多 2,000 个订阅。测试失败不留订阅。

`*/10 * * * *` 按下次处理时间取最多 40 个订阅。发送时以首次批准时间为准，无审核记录时用发现时间，活动还未开始则等可领后提醒。每轮只处理到触发前 60 秒，避免漏掉尚未提交的批准。额度重置按发放方时区在事件日结束后 72 小时内仍可补推。申请制也推上架和临期提醒。截止前 72 小时或改期后已进入该窗口时推送，同一条优先报重置，其次报快截止，再报新上架。没有匹配或平台确认成功才推进游标。超时、网络错误、429 或服务端故障留到后续轮次。401、403、404、410 或机器人明确不存在连续三次就暂停。通过管理链接恢复，最多回看 48 小时。D1 只读期间跳过发送。网络超时或平台收件后数据库写入失败可能造成重复。

紧急停发可移除该定时触发器并部署。要同时关闭群机器人接口，安全备份原密钥后用 `npx wrangler secret delete SUBSCRIPTION_KEY` 移除。恢复时必须使用原值，换钥前需要迁移已有密文和管理凭据。要关闭包括日历和 RSS 筛选在内的整个功能，回滚到上线前的 Worker、静态资源和触发器配置，保留订阅表。
