#!/usr/bin/env bash
# 一键迁移：把仓库从 ~/Desktop 移到 ~/BlueLine，绕开 macOS TCC 对 launchd 的拦截，
# 然后重写 plist 绝对路径并安装常驻。
#
# 背景（ 实测）：只要 plist 位于（或指向）~/Desktop，launchctl bootstrap 一律
# `5: Input/output error`——连 WorkingDirectory=/tmp 的探针 plist 放在 Desktop 也复现；
# 把仓库移出 TCC 保护目录是唯一稳妥解（给 node 全盘访问亦可，但 launchd 自身仍可能读不到）。
#
# 用法（在你自己的 Terminal 执行，脚本会移动仓库，不能在 Desktop 旧路径下再操作）：
#   bash deploy/local-launchd/move-out-of-desktop.sh
#
# 迁移后：VS Code / 终端请改开 ~/BlueLine；本脚本最后会 exec install.sh（写入
# ~/Library/LaunchAgents 并启动 server+worker）。
set -euo pipefail

OLD="/Users/qinghongshi/Desktop/Cool/BlueLine"
NEW="/Users/qinghongshi/BlueLine"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"

if [[ "${ROOT}" != "${OLD}" ]]; then
  echo "当前仓库不在 Desktop（${ROOT}）——直接安装 launchd。"
  # 防御：若 plist 里仍是 Desktop 绝对路径（上次迁移中途失败），先改到当前路径再安装。
  sed -i '' "s|${OLD}|${ROOT}|g" "${ROOT}"/deploy/local-launchd/*.plist 2>/dev/null || true
  exec bash "${ROOT}/deploy/local-launchd/install.sh"
fi

if [[ -e "${NEW}" ]]; then
  echo "✗ 目标路径已存在：${NEW} —— 请先改名或删除后重试。" >&2
  exit 1
fi

# 先收掉手动/nohup 服务（install.sh 里也会 pkill，这里先做一次确保文件锁释放）
pkill -f "node server/index.mjs" >/dev/null 2>&1 || true
pkill -f "node server/worker.mjs" >/dev/null 2>&1 || true
sleep 1

# ⚠ 变量一律用 ${} 包裹： 实测 bug——变量后紧跟全角字符时，bash 在 C locale
# 下会把多字节字节当变量名的一部分，`set -u` 直接报 `NEW?: unbound variable`（迁移未执行）。
echo "移动仓库：${OLD} → ${NEW}（同卷 mv，秒级）"
mv "${OLD}" "${NEW}"

cd "${NEW}"
# 重写仅有的绝对路径引用（plist + README + install.sh 注释）；其余文档里的历史路径不影响运行。
sed -i '' "s|${OLD}|${NEW}|g" deploy/local-launchd/*.plist deploy/local-launchd/README.md deploy/local-launchd/install.sh 2>/dev/null || true
echo "已重写 launchd plist 路径 → ${NEW}"
echo "注意：VS Code / 终端 / 其他脚本里的旧绝对路径需自行改到 ${NEW}。"

exec bash "${NEW}/deploy/local-launchd/install.sh"
