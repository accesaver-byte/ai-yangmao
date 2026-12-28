#!/usr/bin/env bash
# 每小时调度。重置、72 小时临期、故障与恢复由 dispatch 占位投递，health 仅在接口不可用时输出。
# AI_YANGMAO_DIR：本机项目克隆的根目录，由 scripts/install-hermes.sh 安装时写入；未设置时静默退出。
# 接口不可用或脚本异常时，优先由 ym send 发出，失败再交 Hermes 转发。
(
  cd "${AI_YANGMAO_DIR:-/nonexistent}" || exit 0
  mkdir -p "$HOME/.hermes/logs" || exit 0
  PATH="/opt/homebrew/bin:$PATH" nohup ./node_modules/.bin/tsx scripts/duty.ts run --if-missed >>"$HOME/.hermes/logs/ai-yangmao-duty.log" 2>&1
) </dev/null >/dev/null 2>&1 &
cd "${AI_YANGMAO_DIR:-/nonexistent}" 2>/dev/null || exit 0
ym() { ./node_modules/.bin/tsx scripts/ym.ts "$@"; }
out="$(ym dispatch urgent 2>&1; ym health 2>&1)"
out="$(printf "%s" "$out" | grep -v "^npm notice" | sed '/^$/d')"
[ -z "$out" ] && exit 0
if ym telegram-status >/dev/null 2>&1; then
  printf "%s" "$out" | ym send >/dev/null 2>&1 && exit 0
fi
printf "%s" "$out"
