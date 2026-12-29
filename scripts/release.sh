#!/bin/bash
# 全部函数在同步 main 前读入，最后一行启动发布。
set -euo pipefail

fail() { echo "停止发布：$*" >&2; exit 1; }

preflight() {
  local branch changes busy
  [[ -d .git ]] || fail '请使用主仓库目录'
  branch=$(git branch --show-current) || fail '无法读取分支'
  [[ $branch == main ]] || fail '当前分支必须是 main'
  changes=$(git --no-optional-locks status --porcelain --untracked-files=all) || fail '无法读取工作区'
  [[ -z $changes ]] || fail '工作区不干净'
  # 不输出命令行，也不把命令行写入日志。
  busy=$(ps -Aww -o command= | awk '/(^|[[:space:]\/])scripts\/duty\.ts([[:space:]]|$)/ { found=1 } END { print found+0 }') ||
    fail '无法检查值班进程'
  [[ $busy == 0 ]] || fail '值班正在运行'
}

check_pr() {
  local n=${1%:*} hash=${1#*:}
  gh pr view "$n" --repo "$repo" --json state,headRefOid,baseRefName,mergeable,statusCheckRollup |
    node -e '
      const pr = JSON.parse(require("fs").readFileSync(0, "utf8"));
      if (pr.baseRefName !== "main" || pr.headRefOid !== process.argv[1]) process.exit(1);
      if (pr.state === "MERGED") console.log("MERGED");
      else {
        const ci = pr.statusCheckRollup;
        if (pr.state !== "OPEN" || pr.mergeable !== "MERGEABLE" ||
            !ci.some(c => c.name === "check") || !ci.every(c => c.conclusion === "SUCCESS")) process.exit(1);
        console.log("OPEN");
      }' "$hash"
}

check_url() {
  local status
  status=$(curl -s -m 25 -o /dev/null -w '%{http_code}' "$site$1") && [[ $status == 200 ]]
}

download() { curl -fs -m 25 "$site$1" -o "$logs/$2"; }

smoke() {
  local offers size
  check_url "/?v=$tag" || fail '首页'
  download "/api/offers?view=claimable&fresh=$tag" offers || fail '在领接口'
  offers=$(node -e '
    const {offers} = JSON.parse(require("fs").readFileSync(process.argv[1]));
    if (!Array.isArray(offers) || offers.length <= 200 || !offers[0].id) process.exit(1);
    console.log(offers.length, encodeURIComponent(offers[0].id))' "$logs/offers") || fail '在领条目不足或格式异常'
  echo "在领条目 ${offers%% *} 条"
  size=$(curl -fs -m 25 -o /dev/null -w '%{size_download}' "$site/lib/echarts.min.js") &&
    [[ $size -gt 500000 ]] || fail '图表文件'
  check_url "/offer/${offers#* }" || fail '福利页'
  check_url /vendor/openai || fail '厂商页'
  download "/app.js?v=$tag" app && grep -q pSubscribe "$logs/app" &&
    grep -q /api/votes "$logs/app" || fail '前端投票和订阅'
  check_url /api/votes || fail '投票接口'
  download /api/subscriptions subscriptions && grep -q '"enabled":true' "$logs/subscriptions" || fail '订阅接口'
  download /calendar.ics calendar && head -1 "$logs/calendar" | grep -q 'BEGIN:VCALENDAR' || fail '日历'
  check_url /rss.xml || fail 'RSS'
}

release() {
  [[ $# -ge 2 && $1 =~ [^[:space:]] ]] || fail '用法：scripts/release.sh "部署说明" PR号:完整提交号 [...]'
  local message=$1 pair n state remote repo logs tag sha old site=https://ai-yangmao.com
  shift
  cd "$(dirname "$0")/.."
  preflight
  remote=$(git remote get-url origin)
  [[ $remote =~ ^(https://github\.com/|git@github\.com:)([a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+)$ ]] || fail '无法识别 origin'
  repo=${BASH_REMATCH[2]%.git}
  for pair in "$@"; do
    [[ $pair =~ ^[1-9][0-9]*:[a-f0-9]{40}$ ]] || fail '需要 PR 号和完整提交号'
    check_pr "$pair" >/dev/null || fail "#${pair%:*} 状态、目标分支、提交号或 CI 不符"
  done
  for pair in "$@"; do
    n=${pair%:*}
    state=$(check_pr "$pair") || fail "#$n 复核失败"
    if [[ $state == OPEN ]]; then
      preflight
      gh pr merge "$n" --repo "$repo" --merge --admin --match-head-commit "${pair#*:}" || fail "#$n 合并失败"
      sleep 6
      state=$(check_pr "$pair") || fail "#$n 无法确认合并结果"
    fi
    [[ $state == MERGED ]] || fail "#$n 尚未合并"
    echo "#$n 已合并"
  done

  preflight
  git fetch -q origin main
  sha=$(git rev-parse origin/main)
  tag=${sha:0:12}
  if ! git merge --no-edit "$sha"; then
    git merge --abort || fail '合并失败，请检查本地主线状态'
    fail '已中止本地合并'
  fi
  preflight
  git diff --quiet "$sha" HEAD -- . ':(top,exclude)package.json' ':(top,exclude)package-lock.json' ||
    fail '本地主线与远端存在依赖文件之外的差异'
  umask 077
  logs=$(mktemp -d)
  echo "主线 ${tag}，日志 $logs"
  npm ci --no-audit --no-fund >"$logs/install.log" 2>&1 || fail '安装依赖失败'
  preflight
  npx wrangler deployments list --json </dev/null >"$logs/versions.json" 2>"$logs/versions.err" || fail '读取版本失败'
  old=$(node -e '
    const s = require("fs").readFileSync(process.argv[1], "utf8");
    const latest = JSON.parse(s.slice(s.indexOf("["))).sort((a,b) => Date.parse(b.created_on)-Date.parse(a.created_on))[0];
    const id = latest.versions[0].version_id;
    if (typeof id !== "string" || !id) process.exit(1);
    console.log(id)' "$logs/versions.json") || fail '无法确定回滚点'
  echo "回滚点 $old"
  npx wrangler d1 time-travel info ai-yangmao </dev/null >"$logs/bookmark.log" 2>&1 &&
    grep -im1 bookmark "$logs/bookmark.log" || fail '无法读取 D1 书签'
  npx wrangler d1 migrations apply ai-yangmao --remote </dev/null >"$logs/migrate.log" 2>&1 || fail '迁移失败'
  npm run deploy -- --tag "$tag" --message "$message" >"$logs/deploy.log" 2>&1 || fail '部署失败'
  grep -o 'Version ID: .*' "$logs/deploy.log" || echo '已部署'
  sleep 12
  if ! (smoke); then
    echo "自检失败，回滚到 $old" >&2
    npx wrangler rollback "$old" --message '自检不过' --yes >"$logs/rollback.log" 2>&1 || fail 'Worker 回滚失败'
    fail 'Worker 已回滚，D1 迁移仍保留'
  fi
  echo '自检通过，发布完成'
}

release "$@"
