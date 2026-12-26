#!/bin/bash
# ==============================================================
# FTS 多账号自动打金脚本 v@@VERSION@@ - 加固版 (Termux / Linux 通用)
# ==============================================================
set -uo pipefail

# 告诉内嵌的 core.js/probe.js "我是被哪个启动器拉起来的"，用于提示文案
export FTS_LAUNCHER=bash

WORK_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$WORK_DIR" || exit 1
ORIG_ARGS=("$@")        # 自动更新后原地重启用
export FTS_APP_VERSION="@@VERSION@@"
mkdir -p logs
# Windows 上用记事本把 json 存成 "UTF-8 带 BOM" 时，JSON.parse 会直接抛错、
# 整份配置被静默忽略。启动时统一把 BOM 去掉，一劳永逸。
strip_bom() {
  [ -f "$1" ] || return 0
  node -e 'const fs=require("fs");const p=process.argv[1];let s=fs.readFileSync(p,"utf8");if(s.charCodeAt(0)===0xFEFF){fs.writeFileSync(p,s.slice(1),"utf8");console.log("已移除 BOM: "+p)}' "$1" 2>/dev/null || true
}
PID_FILE="$WORK_DIR/logs/engine.pid"
STOP_FLAG="$WORK_DIR/logs/.stop"   # --stop 的"可靠信号": 即使 PID 丢失/被复用也能让外壳循环退出

MODE="run"
DO_INIT=0
DO_WIZARD=0
PROBE_ARGS=""
CLEANUP_ARGS=""
MINER_ARGS=""

usage() {
  cat << 'HELP'
用法: bash autofts.sh [模式]

模式(共 12 个):
  --install    仅安装/修复依赖(自动依次尝试多个国内镜像，禁用官方源)，装完退出
  --probe      先探测网页合约，再链上只读探测: 验证合约地址/函数在不在(不需要私钥)
  --init       配置向导(房间/人数/延迟/手续费/账号)，配完即退出；改设置也用它
  --selftest   只读体检: 环境/依赖/RPC/合约/余额/授权 + 交易预演(一分钱不花)
  --dry-run    全流程预演: 走完所有逻辑但交易不上链
  --sweep      日终归集(手动): 把托管工作钱包剩余资产(先代币后 BNB, 预留 gas)转回归集目标账户，完成后退出（--init 向导 [10] 一键转回 同效）
  --cleanup    安全清理不可用生成钱包: 链上确认无矿机/无币/已无法参加游戏后才删除(先 --cleanup --dry-run 预览；向导 [12]→[4] 同效)
  --miners     矿机管理: scan 扫描全部游戏钱包(V9+FStar) / list 列表 / withdraw --select 1,3|all 提前撤仓 / sweep --select 同上转出（向导 [12] 同效）
  --proxy-test 代理体检: 逐代理测试连通、延迟与出口 IP（不打印凭据/换IP地址；向导 [11]→[6] 同效）
  --run        正式运行(默认)
  --update     一键更新到最新版本(原地替换脚本，支持私有仓库)
  --help       查看本帮助

说明:
  · 依赖安装: 只用国内公开镜像( npmmirror / 华为云 / 腾讯云 )，依次自动切换；官方源禁用
  · 自动安装: 缺 Node.js/npm 或系统过旧时，脚本会先更新系统包管理器并自动装好 Node/npm(Linux/Termux)，无需手动装
  · 自动加密: wallets.json(私钥+钱包地址)与 GitHub 更新 Token 由脚本用本目录 secret.key 自动加密，不需要任何密码
  · 停止运行: 直接 Ctrl+C

建议首次使用顺序:
  --probe  ->  --init  ->  --selftest  ->  --dry-run  ->  --run

常用可调项(都在 --init 向导里，也可直接改 config.json):
  ROOMS              参与房间 0=10U 1=50U 2=100U 3=10U主房（默认 ROOMS_AUTO 会按链上 roomCount 自动纳入全部房间）
  SNIPE_MIN_COUNT / SNIPE_MAX_COUNT  抢单人数区间，默认 0/220（尽量不因人数区间错过入场）
  SNIPE_DELAY_MS     抢单延迟(毫秒)，默认 0
  GAS_GWEI           固定 gas 价，默认 0.05；写 null 则改为自动(按链上价 × GAS_MULT)
  CLAIM_INTERVAL_MS  领取返利扫描间隔，默认 20000
  MIN_BNB_GAS        最低 BNB 提醒阈值，默认 0.005
  MINING_CLAIM_MS    矿机产出领取扫描间隔，默认 45000（只要可领就立刻领）
  UPDATE_TOKEN_ENC   向导里设置的 GitHub 只读 token(自动加密保存；公开仓库无需 token)
  AUTO_UPDATE        是否启用自动更新（默认关，需在 --init 的 [6]→[5] 显式开启）
  UPDATE_CHECK_MS    自动更新检查间隔，默认 1200000（20 分钟，仅在空闲窗口替换）
  MINER_ENABLED      是否自动组矿机；MINER_MODE=old/new/both
  外联域名          BSC RPC/WSS、fatris.fans、api.github.com、国内npm镜像(npmmirror/华为云/腾讯云)
HELP
  exit 0
}

ok_msg() { echo -e "\e[32m✅ $*\e[0m"; }
warn_msg() { echo -e "\e[33m⚠️  $*\e[0m"; }
die() { echo -e "\e[31m❌ [FATAL] $*\e[0m"; exit 1; }

# ---- 唤醒锁: 统一登记，任何退出路径都能释放 ----
WAKE_LOCKED=0
release_wake() {
  if [ "$WAKE_LOCKED" = 1 ]; then
    command -v termux-wake-unlock >/dev/null 2>&1 && termux-wake-unlock
    echo "已释放唤醒锁"
    WAKE_LOCKED=0
  fi
}
acquire_wake() {
  if command -v termux-wake-lock >/dev/null 2>&1; then
    termux-wake-lock && WAKE_LOCKED=1 && ok_msg "已获取 CPU 唤醒锁(息屏不断网)"
  else
    warn_msg "未找到 termux-wake-lock。可选: pkg install termux-api"
    warn_msg "建议同时: 系统设置 -> 电池优化 -> 将 Termux 设为不优化，否则息屏后可能被杀"
  fi
}
# 任何退出/中断都先释放唤醒锁，避免手机一直亮屏耗电
on_exit() { release_wake; }
trap on_exit EXIT INT TERM

stop_engine() {
  # 关键: 必须先停"外壳 while 循环"，再停 node。
  # 只停 node 的话，外壳会以为程序崩了，几秒后又把 node 拉起来(--stop 停不下来的根因)。
  local node_pid="" shell_pid="" found=0 p=""
  local _win_core="" _cands="" _pid="" _line="" _ok=0

  # 0) 先落"停止标志"。外壳循环每轮开头都会检查它，
  #    这样即使 PID 文件丢了 / PID 被复用 / 没有 pgrep，也一定能停下来。
  : > "$STOP_FLAG" 2>/dev/null || true

  if [ -f "$PID_FILE" ]; then
    node_pid="$(sed -n 's/^node=//p'  "$PID_FILE" 2>/dev/null | head -1)"
    shell_pid="$(sed -n 's/^shell=//p' "$PID_FILE" 2>/dev/null | head -1)"
  fi

  # PID 复用防护: 手机重启后 PID 会被别的进程占用，直接 kill 会误杀无辜进程
  alive_ours() {
    local q="$1" cmd=""
    [ -n "$q" ] || return 1
    kill -0 "$q" 2>/dev/null || return 1
    cmd="$(ps -p "$q" -o args= 2>/dev/null || echo '')"
    if [ -z "$cmd" ]; then
      # 读不到命令行(ps 不支持 -o / 权限不足)时不要贸然认领这个 PID:
      # PID 被复用时 kill 会误伤无关进程，比"少停一次"严重得多
      warn_msg "无法校验 PID $q 的命令行，跳过(如仍占用请手动结束)"
      return 1
    fi
    case "$cmd" in *autofts.sh*|*core.js*|*probe.js*) return 0 ;; esac
    return 1
  }

  if alive_ours "$shell_pid"; then
    kill -TERM "$shell_pid" 2>/dev/null
    found=1
    echo "已停止外壳守护循环 (PID $shell_pid)"
  fi
  if alive_ours "$node_pid"; then
    kill -TERM "$node_pid" 2>/dev/null
    found=1
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$node_pid" 2>/dev/null || break
      sleep 0.5
    done
    kill -0 "$node_pid" 2>/dev/null && kill -KILL "$node_pid" 2>/dev/null
    echo "已停止引擎 (PID $node_pid)"
  fi
  rm -f "$PID_FILE"

  # 兜底(PID 文件丢失的情况)
  # 注意: MSYS/Git Bash 下 pgrep 看不到原生 node.exe，必须再退回解析 ps；
  # 命令行里的路径可能是 /c/... 也可能是 C:/...，两种都要认。
  _win_core=""
  if command -v cygpath >/dev/null 2>&1; then
    _win_core="$(cygpath -m "$WORK_DIR" 2>/dev/null)/core.js"
  fi
  _cands=""
  if command -v pgrep >/dev/null 2>&1; then
    _cands="$(pgrep -f "core\.js" 2>/dev/null || true)"
  fi
  if [ -z "${_cands// /}" ]; then
    _cands="$(ps -ef 2>/dev/null | grep -i "core\.js" | grep -v grep | awk '{print $2}' || true)"
  fi
  p=""
  for _pid in $_cands; do
    _line="$(ps -ef 2>/dev/null | awk -v q="$_pid" '$2==q' || true)"
    _ok=0
    case "$_line" in *"$WORK_DIR/core.js"*) _ok=1 ;; esac
    if [ "$_ok" = 0 ] && [ -n "$_win_core" ]; then
      case "$_line" in *"$_win_core"*) _ok=1 ;; esac
    fi
    if [ "$_ok" = 0 ] && [ -r "/proc/$_pid/cwd" ]; then
      [ "$(readlink -f "/proc/$_pid/cwd" 2>/dev/null)" = "$WORK_DIR" ] && _ok=1
    fi
    [ "$_ok" = 1 ] && p="$p $_pid"
  done
  if [ -n "${p// /}" ]; then
    # shellcheck disable=SC2086
    kill -TERM $p 2>/dev/null
    sleep 1
    # shellcheck disable=SC2086
    kill -KILL $p 2>/dev/null
    echo "已停止运行中的引擎(PID: $p)"
    found=1
  fi

  if [ "$found" = 0 ]; then
    echo "当前没有运行中的引擎"
    rm -f "$STOP_FLAG"     # 没东西可停就把标志清掉，免得下次 --run 刚启动就被它打断
  fi
  release_wake
  exit 0
}

while [ $# -gt 0 ]; do
  case "$1" in
    --probe)
      MODE="probe"; shift
      PROBE_ARGS="$*"; break ;;
    --cleanup)
      MODE="cleanup"; shift
      CLEANUP_ARGS="$*"; break ;;
    --miners)
      MODE="miners"; shift
      MINER_ARGS="$*"; break ;;
    --proxy-test)
      MODE="proxy-test" ;;
    --install)  MODE="install" ;;
    --selftest) MODE="selftest" ;;
    --dry-run)  MODE="dry-run" ;;
    --sweep)    MODE="sweep" ;;
    --run)      MODE="run" ;;
    --init)     DO_INIT=1 ;;
    --update)   MODE="update" ;;
    -h|--help)  usage ;;
    *) echo "未知参数: $1 (用 --help 查看用法)"; exit 2 ;;
  esac
  shift
done

# ==============================================================
echo -e "\e[33m[1/5] 检查运行环境...\e[0m"
IS_TERMUX=0
case "${PREFIX:-}" in *com.termux*) IS_TERMUX=1 ;; esac
if [ "$IS_TERMUX" = 1 ]; then ok_msg "Termux 环境 ($PREFIX)"; else echo "非 Termux 环境，按通用 Linux 处理"; fi

# --- Node.js / npm 自动检查与安装 (v1.11.0) ---
# 能执行且输出 vX.Y.Z 才算可用。Termux 升级后常见 "CANNOT LINK EXECUTABLE ... cannot locate symbol"，
# 这种情况下 `node -v` 返回非 0，绝不能当成"版本过低"。
node_ok() {
  local out
  out="$(node -v 2>&1)" || return 1
  case "$out" in v[0-9]*) return 0 ;; *) return 1 ;; esac
}
node_major_ok() {
  local m
  m="$(node -v 2>/dev/null | sed 's/^v//' | cut -d. -f1)"
  [ -n "${m:-}" ] && [ "$m" -ge 18 ] 2>/dev/null
}
termux_install_node() {
  local i
  for i in 1 2 3; do
    echo "  正在安装 nodejs-lts（第 $i 次）..."
    # 先刷新索引: 镜像刚同步时 Packages.bz2 大小对不上，刷新一次往往就能过
    pkg update -y >/dev/null 2>&1 || true
    if pkg install -y nodejs-lts; then
      node_ok && return 0
    fi
    sleep 3
  done
  return 1
}
have_cmd() { command -v "$1" >/dev/null 2>&1; }
run_root() {
  if [ "$(id -u 2>/dev/null || echo 1)" = "0" ]; then "$@"; return $?; fi
  if have_cmd sudo; then sudo -n "$@"; return $?; fi
  return 126
}
download_file() { # url dest
  if have_cmd curl; then curl -fL --connect-timeout 15 --retry 2 -o "$2" "$1"; return $?; fi
  if have_cmd wget; then wget -q -T 20 -O "$2" "$1"; return $?; fi
  return 1
}
# 更新系统软件源索引 + 安装基础工具与 Node/npm（尽力而为；失败继续走二进制兜底）
linux_pkg_update_install() {
  # 先刷新包索引/系统(旧系统常见 index 过期导致找不到 nodejs 18+)
  if have_cmd apt-get; then
    run_root apt-get update -y >/dev/null 2>&1 || true
    run_root env DEBIAN_FRONTEND=noninteractive apt-get install -y curl ca-certificates tar nodejs npm >/dev/null 2>&1 || true
  elif have_cmd dnf; then
    run_root dnf install -y curl tar nodejs npm >/dev/null 2>&1 || true
  elif have_cmd yum; then
    run_root yum install -y curl tar nodejs npm >/dev/null 2>&1 || true
  elif have_cmd pacman; then
    run_root pacman -Sy --noconfirm curl tar nodejs npm >/dev/null 2>&1 || true
  elif have_cmd apk; then
    run_root apk add --no-cache curl tar nodejs npm >/dev/null 2>&1 || true
  elif have_cmd zypper; then
    run_root zypper --non-interactive install curl tar nodejs npm >/dev/null 2>&1 || true
  else
    return 127
  fi
  hash -r 2>/dev/null || true
  return 0
}
# 系统过旧/没有 root/没有 npm: 下载官方 Node 二进制(含 npm)到脚本目录 runtime/node
install_node_binary() {
  local os arch ver base tarball url tmpdir
  os="$(uname -s 2>/dev/null | tr 'A-Z' 'a-z')"
  [ "$os" = "linux" ] || return 1
  case "$(uname -m 2>/dev/null)" in
    x86_64|amd64) arch=x64 ;;
    aarch64|arm64) arch=arm64 ;;
    armv7l|armv7) arch=armv7l ;;
    *) return 1 ;;
  esac
  have_cmd curl || have_cmd wget || return 1
  tmpdir="$WORK_DIR/runtime/.node-dl"
  mkdir -p "$tmpdir" "$WORK_DIR/runtime" || return 1
  for ver in v22.14.0 v20.19.0 v18.20.4; do
    for base in "https://npmmirror.com/mirrors/node" "https://mirrors.tuna.tsinghua.edu.cn/nodejs-release" "https://nodejs.org/dist"; do
      tarball="node-${ver}-linux-${arch}.tar.gz"
      url="${base}/${ver}/${tarball}"
      echo "  尝试下载 Node.js ${ver} (linux-${arch}): ${base}"
      if download_file "$url" "$tmpdir/$tarball"; then
        rm -rf "$WORK_DIR/runtime/node"
        mkdir -p "$WORK_DIR/runtime/node"
        if tar -xzf "$tmpdir/$tarball" -C "$WORK_DIR/runtime/node" --strip-components=1 2>/dev/null && [ -x "$WORK_DIR/runtime/node/bin/node" ]; then
          export PATH="$WORK_DIR/runtime/node/bin:$PATH"
          hash -r 2>/dev/null || true
          if node_ok && node_major_ok; then rm -rf "$tmpdir"; return 0; fi
        fi
        echo "  解压或运行失败，换下一个镜像/版本..."
      fi
    done
  done
  rm -rf "$tmpdir"
  return 1
}
ensure_node_npm() {
  if have_cmd node && node_ok && node_major_ok && have_cmd npm && npm -v >/dev/null 2>&1; then return 0; fi
  if have_cmd node && ! node_ok; then
    warn_msg "node 存在但无法运行（Termux 升级后 ABI 不匹配很常见）："
    node -v 2>&1 | head -1 | sed 's/^/    /' || true
  elif have_cmd node && ! node_major_ok; then
    warn_msg "Node 版本过低 ($(node -v 2>&1))，需要 >= 18，尝试自动升级..."
  elif ! have_cmd node; then
    warn_msg "未找到 Node.js，尝试自动安装..."
  else
    warn_msg "npm 不可用（Node 已安装但 npm 缺失/损坏），尝试自动修复..."
  fi
  if [ "$IS_TERMUX" = 1 ] && have_cmd pkg; then
    pkg update -y >/dev/null 2>&1 || true
    pkg upgrade -y >/dev/null 2>&1 || true
    if ! (have_cmd node && node_ok && node_major_ok); then termux_install_node || true; fi
    if have_cmd node && node_ok && node_major_ok && ! npm -v >/dev/null 2>&1; then
      pkg install -y npm >/dev/null 2>&1 || pkg reinstall -y nodejs-lts >/dev/null 2>&1 || true
    fi
    if have_cmd node && node_ok && node_major_ok && have_cmd npm && npm -v >/dev/null 2>&1; then return 0; fi
    echo ""
    echo "  Node.js/npm 自动安装失败。Termux 镜像有时同步不完整（提示"
    echo "  \"File has unexpected size / Mirror sync in progress\"），这不是脚本的问题。手动三步："
    echo "    1) termux-change-repo          # 换一个镜像，如清华 / 北外"
    echo "    2) pkg update && pkg upgrade -y"
    echo "    3) pkg install -y nodejs-lts npm   # 仍报损坏则: pkg reinstall -y nodejs-lts"
    return 1
  fi
  # 通用 Linux: 先更新系统软件源并尝试系统包管理器安装(会顺带修复缺失的 npm / 过旧的 Node)
  linux_pkg_update_install || true
  if have_cmd node && node_ok && node_major_ok && have_cmd npm && npm -v >/dev/null 2>&1; then
    ok_msg "已通过系统包管理器准备好 Node $(node -v) / npm $(npm -v)"
    return 0
  fi
  # 系统源过旧 / 无 root / 没有 npm: 下载官方 Node 二进制(自带 npm)到脚本目录 runtime/node
  warn_msg "系统包管理器未提供可用的 Node 18+/npm，尝试下载 Node.js 官方二进制(国内镜像)..."
  if install_node_binary && have_cmd node && node_ok && node_major_ok && have_cmd npm && npm -v >/dev/null 2>&1; then
    ok_msg "已自动安装 Node $(node -v) / npm $(npm -v) 到脚本目录 runtime/node（无需 root）"
    return 0
  fi
  return 1
}
if ! ensure_node_npm; then
  die "Node.js 18+ / npm 不可用且自动安装失败。Linux 可手动安装 nodejs/npm（或确保 curl/wget 可联网后重试，脚本会把 Node 装到 runtime/node）；Termux 请按上面三步处理"
fi
NODE_MAJOR="$(node -v 2>/dev/null | sed 's/^v//' | cut -d. -f1)"
if [ -z "${NODE_MAJOR:-}" ] || [ "$NODE_MAJOR" -lt 18 ] 2>/dev/null; then
  die "Node 版本过低 ($(node -v 2>&1))，需要 >= 18。Termux: pkg install -y nodejs-lts"
fi
ok_msg "Node $(node -v) / npm $(npm -v 2>/dev/null || echo '?')"

# node 确认可用之后再清 BOM（strip_bom 本身依赖 node）
strip_bom config.json
strip_bom wallets.json

# --- 依赖: 完全自动化安装，只用国内公开镜像(禁用官方站) ---
# 三个镜像均实测可用(2026-11-28: npmmirror / 华为云 / 腾讯云 均能装出 ethers+ws)。
# 依次尝试，任一成功即停；每个镜像可重试 2 次；全部失败才报错。
ETHERS_VERSION="6.15.0"
WS_VERSION="8.18.0"
# 可用 FTS_NPM_REGISTRIES 覆盖(空格分隔)，便于某镜像临时不可用时自定义
if [ -n "${FTS_NPM_REGISTRIES:-}" ]; then
  NPM_REGISTRIES="$FTS_NPM_REGISTRIES"
else
  NPM_REGISTRIES="
https://registry.npmmirror.com
https://mirrors.huaweicloud.com/repository/npm/
https://mirrors.cloud.tencent.com/npm/
"
fi

# 确保 package.json 存在且锁定版本(npm install 不会误删已装的包)。用 shell 直接写，避免引号嵌套。
ensure_package_json() {
  if [ ! -f package.json ]; then
    cat > package.json <<PKG_EOF
{
  "name": "autofts",
  "version": "1.0.0",
  "private": true,
  "dependencies": {
    "ethers": "$ETHERS_VERSION",
    "ws": "$WS_VERSION"
  }
}
PKG_EOF
  fi
}

# 校验: ethers 必须可 require 且版本精确匹配；ws 只需可 require(缺失可降级 HTTP)
deps_ok() {
  node -e "const e=require('ethers');if(e.version!=='$ETHERS_VERSION')process.exit(1)" >/dev/null 2>&1 || return 1
  node -e "require('ws')" >/dev/null 2>&1 || return 1
  return 0
}

install_deps() {
  if deps_ok; then ok_msg "依赖已就绪 (ethers $ETHERS_VERSION / ws $WS_VERSION)"; return 0; fi
  ensure_package_json
  local reg ok=0 i
  for reg in $NPM_REGISTRIES; do
    echo "  尝试镜像: $reg"
    for i in 1 2; do
      # CI=1 + npm_config_yes=true + --yes 三保险: 杜绝任何交互式 y/n 提示卡住自动化
      if CI=1 npm_config_yes=true npm install --yes --registry="$reg" --no-audit --no-fund --ignore-scripts \
          --fetch-retries=1 --fetch-timeout=30000 >/dev/null 2>&1; then
        if deps_ok; then ok=1; break; fi
      fi
      [ "$i" -eq 1 ] && warn_msg "镜像 $reg 第 $i 次未成功，再试一次..."
    done
    [ "$ok" -eq 1 ] && { ok_msg "依赖安装成功 (镜像 $reg)"; return 0; }
    warn_msg "镜像 $reg 不可用，切换下一个"
  done
  die "所有国内镜像均安装失败。可手动执行: bash autofts.sh --install 重试"
}

# --install: 只装依赖，装完退出(不做任何链上操作/不需要钱包)
if [ "$MODE" = "install" ]; then
  echo ""
  echo "===== 依赖安装 (国内镜像，禁用官方源) ====="
  install_deps
  echo ""
  ok_msg "依赖安装流程完成"
  exit 0
fi

install_deps
ok_msg "ethers $(node -e "console.log(require('ethers').version)" 2>/dev/null || echo '?') / ws 已就绪"

# ==============================================================
echo -e "\e[33m[2/5] 写入核心引擎...\e[0m"
cat << 'CORE_EOF' > core.js
@@CORE_JS@@
CORE_EOF
cat << 'PROBE_EOF' > probe.js
@@PROBE_JS@@
PROBE_EOF
node --check core.js || die "core.js 生成异常(语法错误)"
node --check probe.js || die "probe.js 生成异常(语法错误)"
cat << 'UPDATEJS_EOF' > update.js
@@UPDATE_JS@@
UPDATEJS_EOF
node --check update.js || die "update.js 生成异常(语法错误)"
ok_msg "核心引擎 core.js + 只读探针 probe.js + 更新器 update.js 已写入"

# --probe: 开头先探测网页合约(同步地址)，再做链上只读探测。都在"要求输入私钥"之前退出
if [ "$MODE" = "probe" ]; then
  echo ""
  echo "  ---- 先从游戏网页探测最新合约 ----"
  node core.js sync-web 2>&1 | sed 's/^/  /' || warn_msg "网页探测失败，继续链上探测"
  echo ""
  # 防止把 --help 之类的开关当成合约地址传下去
  case "$PROBE_ARGS" in
    -*) warn_msg "probe 只接受 <合约地址> [钱包地址]，不要带 -- 参数"; PROBE_ARGS="" ;;
  esac
  # shellcheck disable=SC2086
  node probe.js $PROBE_ARGS
  exit $?
fi

# --update: 原地替换脚本（私有仓库需在向导里设置 GitHub Token，自动加密保存）
if [ "$MODE" = "update" ]; then
  echo ""
  node update.js --apply --current="@@VERSION@@" --asset=autofts.sh
  exit $?
fi

# ==============================================================
# [3/8] 引导配置页 (v1.11.0 整理: 顶层按类别分组，子菜单只放同类设置)
# ==============================================================
# 设计原则: 只放"日常真的要改"的项；调错就出事的高级参数不进向导，需要时直接改 config.json。
# v1.11.0:
#   · 账号增删改全部经 `node core.js wadmin`，自动加密的 wallets.json 也能正常读写(无需任何密码)
#   · 授权默认无限额度(webpage 回落) / 每日场次 0 就是 0 场 / 验证码只有一个开关
#   · 网站只填 GAME_URL(主域名或域名下任意网页)，子母币合约/市场合约/许可方式自动探测
#   · GitHub Token 只经 wadmin 加密保存(UPDATE_TOKEN_ENC)，界面与配置都不留明文

WIZ_ROOMS="0,1,2,3"; WIZ_MIN="0"; WIZ_MAX="220"; WIZ_DELAY="0"
WIZ_GAS_MODE="fixed"; WIZ_GAS_FIXED="0.05"; WIZ_GAS_MAX="10"; WIZ_GAS_MULT="1.25"
WIZ_CLAIM="20"; WIZ_BNB="0.005"
WIZ_MINER="0"; WIZ_MINER_USD="100"; WIZ_MINER_MODE="old"; WIZ_CLAIM_WIN="1"
# GitHub Token: keep=保持 / set=更新(保存时加密) / clear=清除；WIZ_UPDATE_TOKEN 只在内存暂存新输入
WIZ_TOKEN_ACTION="keep"
WIZ_UPDATE_TOKEN=""
WIZ_LEGACY_UPDATE_TOKEN=""
WIZ_TOKEN_CONFIGURED="0"
WIZ_AUTO_UPDATE="0"
WIZ_FLEX="0"
# FTS 自动买卖(默认关、阈值留空不设默认值)
WIZ_BUY_ON="0"; WIZ_BUY_MAX_PRICE=""; WIZ_BUY_MAX_TOTAL=""
WIZ_SELL_ON="0"; WIZ_SELL_MODE="fixed"; WIZ_SELL_PRICE=""; WIZ_SELL_AMOUNT=""
# 授权额度: infinite(默认: 有无限给无限) / webpage(跟随官网) / rounds(按场数) / usd(按U数)
WIZ_APPROVE_MODE="infinite"; WIZ_APPROVE_ROUNDS="1"; WIZ_APPROVE_USD=""; WIZ_FSTAR_WEB_ROUNDS="10"
# 网页合约同步(默认关)；资金字段写回需显式开启
WIZ_WEB_SYNC="0"; WIZ_WEB_FUNDS="0"
# 每日场次(v1.11.0): ON=1 才是开启限制，此时数值 0 就是 0 场；ON=0 = 关闭限制(不限)
WIZ_DAILY_LIMIT_ON="0"; WIZ_DAILY_LIMIT="0"
WIZ_FSTAR_DAILY_LIMIT_ON="0"; WIZ_FSTAR_DAILY_ENTRY_LIMIT="0"
# 浏览器自动化 / 扩展 (布尔在向导内用 0/1，写入 config.json 统一序列化为 true/false)
WIZ_BROWSER_AUTO="1"
WIZ_BROWSER_AUTO_INSTALL="1"
WIZ_BROWSER_HEADLESS="1"
WIZ_BROWSER_PATH=""
WIZ_BROWSER_PROXY=""
WIZ_BROWSER_ENV_VARY="1"
WIZ_BROWSER_STAGGER_MS="1200"
WIZ_EXTENSION_MODE="auto"
WIZ_EXTENSION_DIR=""
# 验证码(v1.11.0): 只有一个开关；求解器由脚本自动安装/调用，不需要用户设置命令
WIZ_CAPTCHA_AUTO="1"
WIZ_CAPTCHA_MAX_ATTEMPTS="3"
WIZ_CAPTCHA_PAUSE_MS="300000"
# FStar 子币: 与 V9 同时参与；队列/合约/许可 API 由站点地址自动探测，不再手工填
WIZ_FSTAR_ENABLED="1"
WIZ_FSTAR_ROOMS="0,1,2"
# 站点(GAME_URL): 主域名或域名下任意网页；自动探测子母币合约、市场合约与入场许可方式
WIZ_GAME_URL=""
WIZ_SITE_DISCOVERY="1"
# v1.14.0: 代理池 / 换 IP / RPC 地域映射
WIZ_PROXY_CAPACITY_C="6"; WIZ_PROXY_WINDOW_MS="600000"; WIZ_PROXY_COOLDOWN_MS="300000"; WIZ_PROXY_BAN_COOLDOWN_MS="3600000"
WIZ_PROXY_STRICT="0"; WIZ_PROXY_FALLBACK_DIRECT="0"; WIZ_PROXY_HEALTHCHECK="1"; WIZ_PROXY_HEALTH_TIMEOUT_MS="8000"
WIZ_PROXY_ATTRIBUTION="1"; WIZ_PROXY_BAN_MIN_WALLETS="2"; WIZ_PROXY_WALLET_BAN_PROXIES="2"; WIZ_PROXY_ATTRIBUTION_WINDOW_MS="900000"
WIZ_PROXY_BINDINGS_FILE="proxy-bindings.json"; WIZ_CAPACITY_POLICY="warn"; WIZ_CAPACITY_ACK="0"; WIZ_RPC_REGION_MAP="{}"
WIZ_IP_ROTATE_ENABLED="1"; WIZ_IP_ROTATE_MODE="auto"; WIZ_IP_ROTATE_CHECK_URL="https://api.ipify.org?format=json"
WIZ_IP_ROTATE_TIMEOUT_MS="8000"; WIZ_IP_ROTATE_DELAY_MS="1500"; WIZ_IP_ROTATE_MIN_INTERVAL_MS="30000"; WIZ_IP_ROTATE_MAX_ATTEMPTS="2"; WIZ_IP_ROTATE_VERIFY="1"
WIZ_VPN_ROTATE_COMMAND=""; WIZ_VPN_ROTATE_TIMEOUT_MS="30000"
# v1.14.0: 钱包守护 / 矿机 / 次日补转出
WIZ_WALLET_DAILY_LIMIT_MARK="1"; WIZ_WALLET_DAILY_LIMIT_TTL_MS="0"; WIZ_WALLET_RESERVE_COUNT="1000"; WIZ_WALLET_RESERVE_REFILL="1"
WIZ_WALLET_AUTO_DELETE="1"; WIZ_WALLET_CLEANUP_MS="600000"; WIZ_WALLET_CLEANUP_INITIAL_DELAY_MS="60000"
WIZ_SWEEP_IDLE_RETRY="1"; WIZ_SWEEP_RETRY_MS="60000"; WIZ_TRANSFER_BUSY_TIMEOUT_MS="120000"
WIZ_MINER_TRACK="1"; WIZ_MINER_SCAN_MS="900000"; WIZ_MINER_SCAN_CONCURRENCY="4"; WIZ_MINER_RELEASE_DAYS="100"; WIZ_MINER_WITHDRAW_SLIPPAGE_BPS="200"

# ---- 读现有 config.json 作为默认值 ----
wiz_load() {
  local k v
  [ -f config.json ] || return 0
  while IFS='=' read -r k v; do
    [ -n "$v" ] || continue
    case "$k" in
      ROOMS)            WIZ_ROOMS="$v" ;;
      SNIPE_MIN_COUNT)  WIZ_MIN="$v" ;;
      SNIPE_MAX_COUNT)  WIZ_MAX="$v" ;;
      SNIPE_DELAY_MS)   WIZ_DELAY="$v" ;;
      # 注意: $(( v / 1000 )) 遇到 "abc" 会当成变量名，set -u 下直接 unbound，
      # 所以必须先确认是纯数字再算
      CLAIM_INTERVAL_MS)
        if [[ "$v" =~ ^[0-9]+$ ]]; then
          WIZ_CLAIM="$(( v / 1000 ))"
          [ "$WIZ_CLAIM" -lt 10 ] && WIZ_CLAIM=10
        fi ;;
      MIN_BNB_GAS)      WIZ_BNB="$v" ;;
      GAS_MODE)         if [ "$v" = "auto" ]; then WIZ_GAS_MODE="auto"; else WIZ_GAS_MODE="fixed"; fi ;;
      GAS_GWEI)         WIZ_GAS_FIXED="$v"; WIZ_GAS_MODE="fixed" ;;
      GAS_MAX_GWEI)     WIZ_GAS_MAX="$v" ;;
      GAS_MULT)         WIZ_GAS_MULT="$v" ;;
      MINER_ENABLED)    if [ "$v" = "1" ]; then WIZ_MINER="1"; else WIZ_MINER="0"; fi ;;
      MINER_USD)        WIZ_MINER_USD="$v" ;;
      CLAIM_WIN)        if [ "$v" = "0" ]; then WIZ_CLAIM_WIN="0"; else WIZ_CLAIM_WIN="1"; fi ;;
      MINER_MODE)       case "$v" in old|new|both) WIZ_MINER_MODE="$v" ;; esac ;;
      FLEX)             case "$v" in 1) WIZ_FLEX="1" ;; *) WIZ_FLEX="0" ;; esac ;;
      AUTO_UPDATE)      case "$v" in 1|true|on) WIZ_AUTO_UPDATE="1" ;; *) WIZ_AUTO_UPDATE="0" ;; esac ;;
      TRADE_BUY)        case "$v" in 1) WIZ_BUY_ON="1" ;; *) WIZ_BUY_ON="0" ;; esac ;;
      TRADE_BUY_MAX_PRICE) WIZ_BUY_MAX_PRICE="$v" ;;
      TRADE_BUY_MAX_TOTAL) WIZ_BUY_MAX_TOTAL="$v" ;;
      TRADE_SELL)       case "$v" in 1) WIZ_SELL_ON="1" ;; *) WIZ_SELL_ON="0" ;; esac ;;
      TRADE_SELL_MODE)  case "$v" in fixed|spotminus) WIZ_SELL_MODE="$v" ;; esac ;;
      TRADE_SELL_PRICE) WIZ_SELL_PRICE="$v" ;;
      TRADE_SELL_AMOUNT) WIZ_SELL_AMOUNT="$v" ;;
      WEB_SYNC)         case "$v" in 1) WIZ_WEB_SYNC="1" ;; *) WIZ_WEB_SYNC="0" ;; esac ;;
      WEB_FUNDS)        case "$v" in 1) WIZ_WEB_FUNDS="1" ;; *) WIZ_WEB_FUNDS="0" ;; esac ;;
      APPROVE_MODE)     case "$v" in infinite|webpage|rounds|usd) WIZ_APPROVE_MODE="$v" ;; esac ;;
      APPROVE_ROUNDS)   WIZ_APPROVE_ROUNDS="$v" ;;
      APPROVE_USD)      WIZ_APPROVE_USD="$v" ;;
      FSTAR_APPROVE_WEB_ROUNDS) WIZ_FSTAR_WEB_ROUNDS="$v" ;;
      DAILY_LIMIT_ON)   case "$v" in 1) WIZ_DAILY_LIMIT_ON="1" ;; *) WIZ_DAILY_LIMIT_ON="0" ;; esac ;;
      DAILY_ENTRY_LIMIT) WIZ_DAILY_LIMIT="$v" ;;
      FSTAR_DAILY_LIMIT_ON) case "$v" in 1) WIZ_FSTAR_DAILY_LIMIT_ON="1" ;; *) WIZ_FSTAR_DAILY_LIMIT_ON="0" ;; esac ;;
      FSTAR_DAILY_ENTRY_LIMIT) WIZ_FSTAR_DAILY_ENTRY_LIMIT="$v" ;;
      BROWSER_AUTO)          case "${v,,}" in true|1|on) WIZ_BROWSER_AUTO="1" ;; false|0|off) WIZ_BROWSER_AUTO="0" ;; esac ;;
      BROWSER_AUTO_INSTALL)  case "${v,,}" in true|1|on) WIZ_BROWSER_AUTO_INSTALL="1" ;; false|0|off) WIZ_BROWSER_AUTO_INSTALL="0" ;; esac ;;
      BROWSER_HEADLESS)      case "${v,,}" in true|1|on) WIZ_BROWSER_HEADLESS="1" ;; false|0|off) WIZ_BROWSER_HEADLESS="0" ;; esac ;;
      BROWSER_PATH)          WIZ_BROWSER_PATH="$v" ;;
      BROWSER_PROXY)         WIZ_BROWSER_PROXY="$v" ;;
      BROWSER_ENV_VARY)      case "${v,,}" in true|1|on) WIZ_BROWSER_ENV_VARY="1" ;; false|0|off) WIZ_BROWSER_ENV_VARY="0" ;; esac ;;
      BROWSER_STAGGER_MS)    WIZ_BROWSER_STAGGER_MS="$v" ;;
      EXTENSION_MODE)        case "${v,,}" in auto|on|off) WIZ_EXTENSION_MODE="${v,,}" ;; esac ;;
      EXTENSION_DIR)         WIZ_EXTENSION_DIR="$v" ;;
      CAPTCHA_AUTO)          case "$v" in 1) WIZ_CAPTCHA_AUTO="1" ;; *) WIZ_CAPTCHA_AUTO="0" ;; esac ;;
      CAPTCHA_MAX_ATTEMPTS)  WIZ_CAPTCHA_MAX_ATTEMPTS="$v" ;;
      CAPTCHA_PAUSE_MS)      WIZ_CAPTCHA_PAUSE_MS="$v" ;;
      FSTAR_ENABLED)         case "${v,,}" in true|1|on) WIZ_FSTAR_ENABLED="1" ;; false|0|off) WIZ_FSTAR_ENABLED="0" ;; esac ;;
      FSTAR_ROOMS)           WIZ_FSTAR_ROOMS="$v" ;;
      GAME_URL)              WIZ_GAME_URL="$v" ;;
      SITE_DISCOVERY)        case "${v,,}" in true|1|on) WIZ_SITE_DISCOVERY="1" ;; false|0|off) WIZ_SITE_DISCOVERY="0" ;; esac ;;
      PROXY_CAPACITY_C)             WIZ_PROXY_CAPACITY_C="$v" ;;
      PROXY_WINDOW_MS)              WIZ_PROXY_WINDOW_MS="$v" ;;
      PROXY_COOLDOWN_MS)            WIZ_PROXY_COOLDOWN_MS="$v" ;;
      PROXY_BAN_COOLDOWN_MS)        WIZ_PROXY_BAN_COOLDOWN_MS="$v" ;;
      PROXY_STRICT)                 case "${v,,}" in true|1|on) WIZ_PROXY_STRICT="1" ;; *) WIZ_PROXY_STRICT="0" ;; esac ;;
      PROXY_FALLBACK_DIRECT)        case "${v,,}" in true|1|on) WIZ_PROXY_FALLBACK_DIRECT="1" ;; *) WIZ_PROXY_FALLBACK_DIRECT="0" ;; esac ;;
      PROXY_HEALTHCHECK)            case "${v,,}" in true|1|on) WIZ_PROXY_HEALTHCHECK="1" ;; *) WIZ_PROXY_HEALTHCHECK="0" ;; esac ;;
      PROXY_HEALTH_TIMEOUT_MS)      WIZ_PROXY_HEALTH_TIMEOUT_MS="$v" ;;
      PROXY_ATTRIBUTION)            case "${v,,}" in true|1|on) WIZ_PROXY_ATTRIBUTION="1" ;; *) WIZ_PROXY_ATTRIBUTION="0" ;; esac ;;
      PROXY_BAN_MIN_WALLETS)        WIZ_PROXY_BAN_MIN_WALLETS="$v" ;;
      PROXY_WALLET_BAN_PROXIES)     WIZ_PROXY_WALLET_BAN_PROXIES="$v" ;;
      PROXY_ATTRIBUTION_WINDOW_MS)  WIZ_PROXY_ATTRIBUTION_WINDOW_MS="$v" ;;
      PROXY_BINDINGS_FILE)          WIZ_PROXY_BINDINGS_FILE="$v" ;;
      CAPACITY_POLICY)              case "${v,,}" in warn|throttle|block) WIZ_CAPACITY_POLICY="${v,,}" ;; esac ;;
      CAPACITY_ACK)                 case "${v,,}" in true|1|on) WIZ_CAPACITY_ACK="1" ;; *) WIZ_CAPACITY_ACK="0" ;; esac ;;
      RPC_REGION_MAP)               WIZ_RPC_REGION_MAP="$v" ;;
      IP_ROTATE_ENABLED)            case "${v,,}" in true|1|on) WIZ_IP_ROTATE_ENABLED="1" ;; *) WIZ_IP_ROTATE_ENABLED="0" ;; esac ;;
      IP_ROTATE_MODE)               case "${v,,}" in auto|same|switch|vpn) WIZ_IP_ROTATE_MODE="${v,,}" ;; esac ;;
      IP_ROTATE_CHECK_URL)          WIZ_IP_ROTATE_CHECK_URL="$v" ;;
      IP_ROTATE_TIMEOUT_MS)         WIZ_IP_ROTATE_TIMEOUT_MS="$v" ;;
      IP_ROTATE_DELAY_MS)           WIZ_IP_ROTATE_DELAY_MS="$v" ;;
      IP_ROTATE_MIN_INTERVAL_MS)    WIZ_IP_ROTATE_MIN_INTERVAL_MS="$v" ;;
      IP_ROTATE_MAX_ATTEMPTS)       WIZ_IP_ROTATE_MAX_ATTEMPTS="$v" ;;
      IP_ROTATE_VERIFY)             case "${v,,}" in true|1|on) WIZ_IP_ROTATE_VERIFY="1" ;; *) WIZ_IP_ROTATE_VERIFY="0" ;; esac ;;
      VPN_ROTATE_COMMAND)           WIZ_VPN_ROTATE_COMMAND="$v" ;;
      VPN_ROTATE_TIMEOUT_MS)        WIZ_VPN_ROTATE_TIMEOUT_MS="$v" ;;
      WALLET_DAILY_LIMIT_MARK)      case "${v,,}" in true|1|on) WIZ_WALLET_DAILY_LIMIT_MARK="1" ;; *) WIZ_WALLET_DAILY_LIMIT_MARK="0" ;; esac ;;
      WALLET_DAILY_LIMIT_TTL_MS)    WIZ_WALLET_DAILY_LIMIT_TTL_MS="$v" ;;
      WALLET_RESERVE_COUNT)         WIZ_WALLET_RESERVE_COUNT="$v" ;;
      WALLET_RESERVE_REFILL)        case "${v,,}" in true|1|on) WIZ_WALLET_RESERVE_REFILL="1" ;; *) WIZ_WALLET_RESERVE_REFILL="0" ;; esac ;;
      WALLET_AUTO_DELETE)           case "${v,,}" in true|1|on) WIZ_WALLET_AUTO_DELETE="1" ;; *) WIZ_WALLET_AUTO_DELETE="0" ;; esac ;;
      WALLET_CLEANUP_MS)            WIZ_WALLET_CLEANUP_MS="$v" ;;
      WALLET_CLEANUP_INITIAL_DELAY_MS) WIZ_WALLET_CLEANUP_INITIAL_DELAY_MS="$v" ;;
      SWEEP_IDLE_RETRY)             case "${v,,}" in true|1|on) WIZ_SWEEP_IDLE_RETRY="1" ;; *) WIZ_SWEEP_IDLE_RETRY="0" ;; esac ;;
      SWEEP_RETRY_MS)               WIZ_SWEEP_RETRY_MS="$v" ;;
      TRANSFER_BUSY_TIMEOUT_MS)     WIZ_TRANSFER_BUSY_TIMEOUT_MS="$v" ;;
      MINER_TRACK)                  case "${v,,}" in true|1|on) WIZ_MINER_TRACK="1" ;; *) WIZ_MINER_TRACK="0" ;; esac ;;
      MINER_SCAN_MS)                WIZ_MINER_SCAN_MS="$v" ;;
      MINER_SCAN_CONCURRENCY)       WIZ_MINER_SCAN_CONCURRENCY="$v" ;;
      MINER_RELEASE_DAYS)           WIZ_MINER_RELEASE_DAYS="$v" ;;
      MINER_WITHDRAW_SLIPPAGE_BPS)  WIZ_MINER_WITHDRAW_SLIPPAGE_BPS="$v" ;;
    esac
  done < <(node -e '
    const fs=require("fs");
    let c={}; try{c=JSON.parse(fs.readFileSync("config.json","utf8").replace(/^\uFEFF/,""))}catch(e){}
    const put=(k,v)=>{ if(v!==undefined&&v!==null&&v!=="") console.log(k+"="+(Array.isArray(v)?v.join(","):String(v))); };
    const truthy=v=>v===true||v===1||v==="1"||v==="true"||v==="on";
    put("ROOMS",c.ROOMS);
    put("SNIPE_MIN_COUNT",c.SNIPE_MIN_COUNT);
    put("SNIPE_MAX_COUNT",c.SNIPE_MAX_COUNT);
    put("SNIPE_DELAY_MS",c.SNIPE_DELAY_MS);
    put("CLAIM_INTERVAL_MS",c.CLAIM_INTERVAL_MS);
    put("MIN_BNB_GAS",c.MIN_BNB_GAS);
    console.log("GAS_MODE="+(c.GAS_GWEI===null?"auto":"fixed"));
    put("GAS_GWEI",c.GAS_GWEI);
    put("GAS_MAX_GWEI",c.GAS_MAX_GWEI);
    put("GAS_MULT",c.GAS_MULT);
    console.log("MINER_ENABLED="+(truthy(c.MINER_ENABLED)?"1":"0"));
    put("MINER_USD",c.MINER_USD);
    console.log("CLAIM_WIN="+(c.CLAIM_WIN===false||c.CLAIM_WIN===0||c.CLAIM_WIN==="0"||c.CLAIM_WIN==="false"?"0":"1"));
    put("MINER_MODE",c.MINER_MODE);
    console.log("FLEX="+(truthy(c.FLEX_DECISION)?"1":"0"));
    console.log("TRADE_BUY="+(truthy(c.TRADE_BUY_ENABLED)?"1":"0"));
    put("TRADE_BUY_MAX_PRICE",c.TRADE_BUY_MAX_PRICE);
    put("TRADE_BUY_MAX_TOTAL",c.TRADE_BUY_MAX_TOTAL);
    console.log("TRADE_SELL="+(truthy(c.TRADE_SELL_ENABLED)?"1":"0"));
    put("TRADE_SELL_MODE",c.TRADE_SELL_MODE);
    put("TRADE_SELL_PRICE",c.TRADE_SELL_PRICE);
    put("TRADE_SELL_AMOUNT",c.TRADE_SELL_AMOUNT);
    // 授权额度 v1.11.0: 优先 APPROVE_MODE；老配置没有它时按旧字段推断
    const am = String(c.APPROVE_MODE||"").toLowerCase();
    if (["infinite","webpage","rounds","usd"].indexOf(am)>=0) console.log("APPROVE_MODE="+am);
    else if (c.APPROVE_USD!==undefined&&c.APPROVE_USD!==null) console.log("APPROVE_MODE=usd");
    else console.log("APPROVE_MODE=rounds");
    put("APPROVE_USD",c.APPROVE_USD);
    put("APPROVE_ROUNDS",c.APPROVE_ROUNDS);
    put("FSTAR_APPROVE_WEB_ROUNDS",c.FSTAR_APPROVE_WEB_ROUNDS);
    console.log("AUTO_UPDATE="+(truthy(c.AUTO_UPDATE)?"1":"0"));
    // 每日场次 v1.11.0: 有 ENABLED 就按它；老配置没有 ENABLED 时按旧语义(>0 才限制)推断
    put("DAILY_ENTRY_LIMIT",c.DAILY_ENTRY_LIMIT);
    {
      const on = (c.DAILY_ENTRY_LIMIT_ENABLED!==undefined&&c.DAILY_ENTRY_LIMIT_ENABLED!==null&&c.DAILY_ENTRY_LIMIT_ENABLED!=="")
        ? truthy(c.DAILY_ENTRY_LIMIT_ENABLED) : (Number(c.DAILY_ENTRY_LIMIT) > 0);
      console.log("DAILY_LIMIT_ON="+(on?"1":"0"));
    }
    put("FSTAR_DAILY_ENTRY_LIMIT",c.FSTAR_DAILY_ENTRY_LIMIT);
    {
      const on = (c.FSTAR_DAILY_ENTRY_LIMIT_ENABLED!==undefined&&c.FSTAR_DAILY_ENTRY_LIMIT_ENABLED!==null&&c.FSTAR_DAILY_ENTRY_LIMIT_ENABLED!=="")
        ? truthy(c.FSTAR_DAILY_ENTRY_LIMIT_ENABLED) : (Number(c.FSTAR_DAILY_ENTRY_LIMIT) > 0);
      console.log("FSTAR_DAILY_LIMIT_ON="+(on?"1":"0"));
    }
    console.log("WEB_SYNC="+(truthy(c.WEB_AUTO_SYNC)?"1":"0"));
    console.log("WEB_FUNDS="+(truthy(c.WEB_SYNC_ALLOW_FUNDS_KEYS)?"1":"0"));
    put("BROWSER_AUTO",c.BROWSER_AUTO);
    put("BROWSER_AUTO_INSTALL",c.BROWSER_AUTO_INSTALL);
    put("BROWSER_HEADLESS",c.BROWSER_HEADLESS);
    put("BROWSER_PATH",c.BROWSER_PATH);
    put("BROWSER_PROXY",c.BROWSER_PROXY);
    put("BROWSER_ENV_VARY",c.BROWSER_ENV_VARY);
    put("BROWSER_STAGGER_MS",c.BROWSER_STAGGER_MS);
    put("EXTENSION_MODE",c.EXTENSION_MODE);
    put("EXTENSION_DIR",c.EXTENSION_DIR);
    // 验证码: 新字段 CAPTCHA_AUTO_SOLVE；老配置没有它时 CAPTCHA_MODE=disabled → 关，其余 → 开
    if (c.CAPTCHA_AUTO_SOLVE!==undefined&&c.CAPTCHA_AUTO_SOLVE!==null&&c.CAPTCHA_AUTO_SOLVE!=="") console.log("CAPTCHA_AUTO="+(truthy(c.CAPTCHA_AUTO_SOLVE)?"1":"0"));
    else console.log("CAPTCHA_AUTO="+(String(c.CAPTCHA_MODE||"").toLowerCase()==="disabled"?"0":"1"));
    put("CAPTCHA_MAX_ATTEMPTS",c.CAPTCHA_MAX_ATTEMPTS);
    put("CAPTCHA_PAUSE_MS",c.CAPTCHA_PAUSE_MS);
    put("FSTAR_ENABLED",c.FSTAR_ENABLED);
    put("FSTAR_ROOMS",c.FSTAR_ROOMS);
    put("GAME_URL",c.GAME_URL);
    console.log("SITE_DISCOVERY="+(c.SITE_DISCOVERY===undefined||c.SITE_DISCOVERY===null||c.SITE_DISCOVERY===""?(truthy(c.SITE_DISCOVERY)?"1":(c.SITE_DISCOVERY===false?"0":"1")):(truthy(c.SITE_DISCOVERY)?"1":"0")));
    // v1.14.0: 代理池 / 换 IP / 钱包守护 / 矿机
    const bv=(v,d)=>{ if(v===undefined||v===null||v==="") return d; return truthy(v)?"1":"0"; };
    put("PROXY_CAPACITY_C",c.PROXY_CAPACITY_C);
    put("PROXY_WINDOW_MS",c.PROXY_WINDOW_MS);
    put("PROXY_COOLDOWN_MS",c.PROXY_COOLDOWN_MS);
    put("PROXY_BAN_COOLDOWN_MS",c.PROXY_BAN_COOLDOWN_MS);
    console.log("PROXY_STRICT="+bv(c.PROXY_STRICT,"0"));
    console.log("PROXY_FALLBACK_DIRECT="+bv(c.PROXY_FALLBACK_DIRECT,"0"));
    console.log("PROXY_HEALTHCHECK="+bv(c.PROXY_HEALTHCHECK,"1"));
    put("PROXY_HEALTH_TIMEOUT_MS",c.PROXY_HEALTH_TIMEOUT_MS);
    console.log("PROXY_ATTRIBUTION="+bv(c.PROXY_ATTRIBUTION,"1"));
    put("PROXY_BAN_MIN_WALLETS",c.PROXY_BAN_MIN_WALLETS);
    put("PROXY_WALLET_BAN_PROXIES",c.PROXY_WALLET_BAN_PROXIES);
    put("PROXY_ATTRIBUTION_WINDOW_MS",c.PROXY_ATTRIBUTION_WINDOW_MS);
    put("PROXY_BINDINGS_FILE",c.PROXY_BINDINGS_FILE);
    put("CAPACITY_POLICY",c.CAPACITY_POLICY);
    console.log("CAPACITY_ACK="+bv(c.CAPACITY_ACK,"0"));
    if (c.RPC_REGION_MAP && typeof c.RPC_REGION_MAP === "object" && !Array.isArray(c.RPC_REGION_MAP)) console.log("RPC_REGION_MAP="+JSON.stringify(c.RPC_REGION_MAP));
    console.log("IP_ROTATE_ENABLED="+bv(c.IP_ROTATE_ENABLED,"1"));
    put("IP_ROTATE_MODE",c.IP_ROTATE_MODE);
    put("IP_ROTATE_CHECK_URL",c.IP_ROTATE_CHECK_URL);
    put("IP_ROTATE_TIMEOUT_MS",c.IP_ROTATE_TIMEOUT_MS);
    put("IP_ROTATE_DELAY_MS",c.IP_ROTATE_DELAY_MS);
    put("IP_ROTATE_MIN_INTERVAL_MS",c.IP_ROTATE_MIN_INTERVAL_MS);
    put("IP_ROTATE_MAX_ATTEMPTS",c.IP_ROTATE_MAX_ATTEMPTS);
    console.log("IP_ROTATE_VERIFY="+bv(c.IP_ROTATE_VERIFY,"1"));
    put("VPN_ROTATE_COMMAND",c.VPN_ROTATE_COMMAND);
    put("VPN_ROTATE_TIMEOUT_MS",c.VPN_ROTATE_TIMEOUT_MS);
    console.log("WALLET_DAILY_LIMIT_MARK="+bv(c.WALLET_DAILY_LIMIT_MARK,"1"));
    put("WALLET_DAILY_LIMIT_TTL_MS",c.WALLET_DAILY_LIMIT_TTL_MS);
    put("WALLET_RESERVE_COUNT",c.WALLET_RESERVE_COUNT);
    console.log("WALLET_RESERVE_REFILL="+bv(c.WALLET_RESERVE_REFILL,"1"));
    console.log("WALLET_AUTO_DELETE="+bv(c.WALLET_AUTO_DELETE,"1"));
    put("WALLET_CLEANUP_MS",c.WALLET_CLEANUP_MS);
    put("WALLET_CLEANUP_INITIAL_DELAY_MS",c.WALLET_CLEANUP_INITIAL_DELAY_MS);
    console.log("SWEEP_IDLE_RETRY="+bv(c.SWEEP_IDLE_RETRY,"1"));
    put("SWEEP_RETRY_MS",c.SWEEP_RETRY_MS);
    put("TRANSFER_BUSY_TIMEOUT_MS",c.TRANSFER_BUSY_TIMEOUT_MS);
    console.log("MINER_TRACK="+bv(c.MINER_TRACK,"1"));
    put("MINER_SCAN_MS",c.MINER_SCAN_MS);
    put("MINER_SCAN_CONCURRENCY",c.MINER_SCAN_CONCURRENCY);
    put("MINER_RELEASE_DAYS",c.MINER_RELEASE_DAYS);
    put("MINER_WITHDRAW_SLIPPAGE_BPS",c.MINER_WITHDRAW_SLIPPAGE_BPS);
  ' 2>/dev/null)
  # 兼容旧配置里 CLAIM_INTERVAL_MS 直接是毫秒
  [ -n "$WIZ_CLAIM" ] || WIZ_CLAIM=20

  # 手改 config.json 写成 "abc" 时，后面的 [ -ge ] 会报 integer expression expected，
  # 向导的默认值也会变成非法值。这里统一兜一道，非法就回默认。
  _is_num() { [[ "$1" =~ ^[0-9]+([.][0-9]+)?$ ]]; }
  _is_num "$WIZ_MIN"       || WIZ_MIN=0
  _is_num "$WIZ_MAX"       || WIZ_MAX=220
  _is_num "$WIZ_DELAY"     || WIZ_DELAY=0
  _is_num "$WIZ_CLAIM"     || WIZ_CLAIM=20
  _is_num "$WIZ_BNB"       || WIZ_BNB=0.005
  _is_num "$WIZ_GAS_MAX"   || WIZ_GAS_MAX=10
  _is_num "$WIZ_GAS_MULT"  || WIZ_GAS_MULT=1.25
  _is_num "$WIZ_GAS_FIXED" || WIZ_GAS_FIXED=0.05
  _is_num "$WIZ_MINER_USD" || WIZ_MINER_USD=100
  case "$WIZ_MINER" in 0|1) ;; *) WIZ_MINER=0 ;; esac
  case "$WIZ_CLAIM_WIN" in 0|1) ;; *) WIZ_CLAIM_WIN=1 ;; esac
  case "$WIZ_MINER_MODE" in old|new|both) ;; *) WIZ_MINER_MODE=old ;; esac
  case "$WIZ_FLEX" in 0|1) ;; *) WIZ_FLEX=0 ;; esac
  [[ "$WIZ_ROOMS" =~ ^([0-9]|1[0-5])(,([0-9]|1[0-5]))*$ ]] || WIZ_ROOMS="0,1,2,3"
  case "$WIZ_APPROVE_MODE" in infinite|webpage|rounds|usd) ;; *) WIZ_APPROVE_MODE=infinite ;; esac
  if [[ ! "$WIZ_APPROVE_ROUNDS" =~ ^[0-9]{1,3}$ ]] || [ "$WIZ_APPROVE_ROUNDS" -lt 1 ]; then WIZ_APPROVE_ROUNDS=1; fi
  if [ -n "$WIZ_APPROVE_USD" ] && [[ ! "$WIZ_APPROVE_USD" =~ ^[0-9]+([.][0-9]+)?$ ]]; then WIZ_APPROVE_USD=""; fi
  if [[ ! "$WIZ_FSTAR_WEB_ROUNDS" =~ ^[0-9]{1,3}$ ]] || [ "$WIZ_FSTAR_WEB_ROUNDS" -lt 1 ] || [ "$WIZ_FSTAR_WEB_ROUNDS" -gt 100 ]; then WIZ_FSTAR_WEB_ROUNDS=10; fi
  case "$WIZ_DAILY_LIMIT_ON" in 0|1) ;; *) WIZ_DAILY_LIMIT_ON=0 ;; esac
  if [[ ! "$WIZ_DAILY_LIMIT" =~ ^[0-9]{1,9}$ ]]; then WIZ_DAILY_LIMIT=0; fi
  case "$WIZ_FSTAR_DAILY_LIMIT_ON" in 0|1) ;; *) WIZ_FSTAR_DAILY_LIMIT_ON=0 ;; esac
  if [[ ! "$WIZ_FSTAR_DAILY_ENTRY_LIMIT" =~ ^[0-9]{1,9}$ ]]; then WIZ_FSTAR_DAILY_ENTRY_LIMIT=0; fi
  case "$WIZ_BROWSER_AUTO" in 0|1) ;; *) WIZ_BROWSER_AUTO=1 ;; esac
  case "$WIZ_BROWSER_AUTO_INSTALL" in 0|1) ;; *) WIZ_BROWSER_AUTO_INSTALL=1 ;; esac
  case "$WIZ_BROWSER_HEADLESS" in 0|1) ;; *) WIZ_BROWSER_HEADLESS=1 ;; esac
  case "$WIZ_BROWSER_ENV_VARY" in 0|1) ;; *) WIZ_BROWSER_ENV_VARY=1 ;; esac
  case "$WIZ_EXTENSION_MODE" in auto|on|off) ;; *) WIZ_EXTENSION_MODE=auto ;; esac
  case "$WIZ_CAPTCHA_AUTO" in 0|1) ;; *) WIZ_CAPTCHA_AUTO=1 ;; esac
  case "$WIZ_FSTAR_ENABLED" in 0|1) ;; *) WIZ_FSTAR_ENABLED=1 ;; esac
  [[ "$WIZ_FSTAR_ROOMS" =~ ^[0-5](,[0-5])*$ ]] || WIZ_FSTAR_ROOMS="0,1,2"
  case "$WIZ_SITE_DISCOVERY" in 0|1) ;; *) WIZ_SITE_DISCOVERY=1 ;; esac
  if [[ ! "$WIZ_BROWSER_STAGGER_MS" =~ ^[0-9]{1,5}$ ]] || [ "$WIZ_BROWSER_STAGGER_MS" -gt 30000 ]; then WIZ_BROWSER_STAGGER_MS=1200; fi
  if [[ ! "$WIZ_CAPTCHA_MAX_ATTEMPTS" =~ ^[0-9]{1,2}$ ]] || [ "$WIZ_CAPTCHA_MAX_ATTEMPTS" -lt 1 ] || [ "$WIZ_CAPTCHA_MAX_ATTEMPTS" -gt 10 ]; then WIZ_CAPTCHA_MAX_ATTEMPTS=3; fi
  if [[ ! "$WIZ_CAPTCHA_PAUSE_MS" =~ ^[0-9]{1,12}$ ]] || [ "$WIZ_CAPTCHA_PAUSE_MS" -lt 1000 ]; then WIZ_CAPTCHA_PAUSE_MS=300000; fi
  # v1.14.0: 新增配置统一兜底(手改 config.json 写成非法值时不至于让向导崩掉)
  _clamp_int() { local val="$1" def="$2" lo="$3" hi="$4"; if [[ ! "$val" =~ ^[0-9]{1,12}$ ]] || [ "$val" -lt "$lo" ] || [ "$val" -gt "$hi" ]; then echo "$def"; else echo "$val"; fi; }
  _is01() { case "$1" in 0|1) echo "$1" ;; *) echo "$2" ;; esac; }
  WIZ_PROXY_CAPACITY_C=$(_clamp_int "$WIZ_PROXY_CAPACITY_C" 6 1 100)
  WIZ_PROXY_WINDOW_MS=$(_clamp_int "$WIZ_PROXY_WINDOW_MS" 600000 1000 86400000)
  WIZ_PROXY_COOLDOWN_MS=$(_clamp_int "$WIZ_PROXY_COOLDOWN_MS" 300000 0 86400000)
  WIZ_PROXY_BAN_COOLDOWN_MS=$(_clamp_int "$WIZ_PROXY_BAN_COOLDOWN_MS" 3600000 1000 86400000)
  WIZ_PROXY_STRICT=$(_is01 "$WIZ_PROXY_STRICT" 0)
  WIZ_PROXY_FALLBACK_DIRECT=$(_is01 "$WIZ_PROXY_FALLBACK_DIRECT" 0)
  WIZ_PROXY_HEALTHCHECK=$(_is01 "$WIZ_PROXY_HEALTHCHECK" 1)
  WIZ_PROXY_HEALTH_TIMEOUT_MS=$(_clamp_int "$WIZ_PROXY_HEALTH_TIMEOUT_MS" 8000 500 60000)
  WIZ_PROXY_ATTRIBUTION=$(_is01 "$WIZ_PROXY_ATTRIBUTION" 1)
  WIZ_PROXY_BAN_MIN_WALLETS=$(_clamp_int "$WIZ_PROXY_BAN_MIN_WALLETS" 2 2 100)
  WIZ_PROXY_WALLET_BAN_PROXIES=$(_clamp_int "$WIZ_PROXY_WALLET_BAN_PROXIES" 2 2 100)
  WIZ_PROXY_ATTRIBUTION_WINDOW_MS=$(_clamp_int "$WIZ_PROXY_ATTRIBUTION_WINDOW_MS" 900000 1000 86400000)
  [ -n "$WIZ_PROXY_BINDINGS_FILE" ] || WIZ_PROXY_BINDINGS_FILE="proxy-bindings.json"
  case "$WIZ_CAPACITY_POLICY" in warn|throttle|block) ;; *) WIZ_CAPACITY_POLICY="warn" ;; esac
  WIZ_CAPACITY_ACK=$(_is01 "$WIZ_CAPACITY_ACK" 0)
  [[ "$WIZ_RPC_REGION_MAP" =~ ^\{.*\}$ ]] || WIZ_RPC_REGION_MAP="{}"
  WIZ_IP_ROTATE_ENABLED=$(_is01 "$WIZ_IP_ROTATE_ENABLED" 1)
  case "$WIZ_IP_ROTATE_MODE" in auto|same|switch|vpn) ;; *) WIZ_IP_ROTATE_MODE="auto" ;; esac
  [ -n "$WIZ_IP_ROTATE_CHECK_URL" ] || WIZ_IP_ROTATE_CHECK_URL="https://api.ipify.org?format=json"
  WIZ_IP_ROTATE_TIMEOUT_MS=$(_clamp_int "$WIZ_IP_ROTATE_TIMEOUT_MS" 8000 500 60000)
  WIZ_IP_ROTATE_DELAY_MS=$(_clamp_int "$WIZ_IP_ROTATE_DELAY_MS" 1500 0 60000)
  WIZ_IP_ROTATE_MIN_INTERVAL_MS=$(_clamp_int "$WIZ_IP_ROTATE_MIN_INTERVAL_MS" 30000 0 3600000)
  WIZ_IP_ROTATE_MAX_ATTEMPTS=$(_clamp_int "$WIZ_IP_ROTATE_MAX_ATTEMPTS" 2 1 10)
  WIZ_IP_ROTATE_VERIFY=$(_is01 "$WIZ_IP_ROTATE_VERIFY" 1)
  WIZ_VPN_ROTATE_TIMEOUT_MS=$(_clamp_int "$WIZ_VPN_ROTATE_TIMEOUT_MS" 30000 1000 600000)
  WIZ_WALLET_DAILY_LIMIT_MARK=$(_is01 "$WIZ_WALLET_DAILY_LIMIT_MARK" 1)
  WIZ_WALLET_DAILY_LIMIT_TTL_MS=$(_clamp_int "$WIZ_WALLET_DAILY_LIMIT_TTL_MS" 0 0 86400000)
  WIZ_WALLET_RESERVE_COUNT=$(_clamp_int "$WIZ_WALLET_RESERVE_COUNT" 1000 0 5000)
  WIZ_WALLET_RESERVE_REFILL=$(_is01 "$WIZ_WALLET_RESERVE_REFILL" 1)
  WIZ_WALLET_AUTO_DELETE=$(_is01 "$WIZ_WALLET_AUTO_DELETE" 1)
  WIZ_WALLET_CLEANUP_MS=$(_clamp_int "$WIZ_WALLET_CLEANUP_MS" 600000 5000 86400000)
  WIZ_WALLET_CLEANUP_INITIAL_DELAY_MS=$(_clamp_int "$WIZ_WALLET_CLEANUP_INITIAL_DELAY_MS" 60000 0 86400000)
  WIZ_SWEEP_IDLE_RETRY=$(_is01 "$WIZ_SWEEP_IDLE_RETRY" 1)
  WIZ_SWEEP_RETRY_MS=$(_clamp_int "$WIZ_SWEEP_RETRY_MS" 60000 1000 3600000)
  WIZ_TRANSFER_BUSY_TIMEOUT_MS=$(_clamp_int "$WIZ_TRANSFER_BUSY_TIMEOUT_MS" 120000 5000 3600000)
  WIZ_MINER_TRACK=$(_is01 "$WIZ_MINER_TRACK" 1)
  WIZ_MINER_SCAN_MS=$(_clamp_int "$WIZ_MINER_SCAN_MS" 900000 10000 86400000)
  WIZ_MINER_SCAN_CONCURRENCY=$(_clamp_int "$WIZ_MINER_SCAN_CONCURRENCY" 4 1 32)
  WIZ_MINER_RELEASE_DAYS=$(_clamp_int "$WIZ_MINER_RELEASE_DAYS" 100 1 365)
  WIZ_MINER_WITHDRAW_SLIPPAGE_BPS=$(_clamp_int "$WIZ_MINER_WITHDRAW_SLIPPAGE_BPS" 200 0 5000)

  # Token 状态与旧明文迁移(只经 wadmin；界面不回显任何 token 内容)
  WIZ_TOKEN_CONFIGURED="0"; WIZ_LEGACY_UPDATE_TOKEN=""; WIZ_TOKEN_ACTION="keep"; WIZ_UPDATE_TOKEN=""
  local _tok
  _tok=$(node core.js wadmin get-update-token 2>/dev/null) || _tok=""
  if [ -n "$_tok" ]; then WIZ_TOKEN_CONFIGURED="1"; WIZ_LEGACY_UPDATE_TOKEN="$_tok"; fi
  _tok=""
}

# ---- 摘要文本 ----
wiz_onoff() {
  if [ "$1" = "1" ]; then echo "开"; else echo "关"; fi
}

wiz_rooms_text() {
  local out="" i name
  for i in ${WIZ_ROOMS//,/ }; do
    case "$i" in 0) name="10U" ;; 1) name="50U" ;; 2) name="100U" ;; *) name="房间$i" ;; esac
    out="${out:+$out · }${name}"
  done
  echo "${out:-未选择}"
}

wiz_gas_text() {
  if [ "$WIZ_GAS_MODE" = "fixed" ]; then
    echo "固定 ${WIZ_GAS_FIXED} gwei"
  else
    echo "自动(链上价 ×${WIZ_GAS_MULT}，上限 ${WIZ_GAS_MAX} gwei)"
  fi
}

wiz_miner_text() {
  if [ "$WIZ_MINER" != "1" ]; then echo "关"; return; fi
  case "$WIZ_MINER_MODE" in
    new)  echo "开(新版: 按矿机额度实额支付)" ;;
    both) echo "开(新版按额度 + 老系统固定 ${WIZ_MINER_USD} USDT)" ;;
    *)    echo "开(老系统: 固定付 ${WIZ_MINER_USD} USDT)" ;;
  esac
}

wiz_claimwin_text() {
  if [ "$WIZ_CLAIM_WIN" = "1" ]; then
    echo "中奖后自动领取矿机额度"
  else
    echo "中奖后不领取(放弃该奖励)"
  fi
}

wiz_account_count() {
  local n
  n=$(node core.js wadmin count 2>/dev/null)
  if [[ "$n" =~ ^[0-9]+$ ]]; then echo "$n"; else echo 0; fi
}

# 注意: 代理地址可能带 user:pass 凭据，这里只返回状态，绝不返回 $WIZ_BROWSER_PROXY 的内容
wiz_proxy_text() {
  if [ -n "$WIZ_BROWSER_PROXY" ]; then echo "已配置（隐藏）"; else echo "直连"; fi
}

wiz_proxy_count() {
  local n
  n=$(node core.js wadmin proxy-list 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const a=JSON.parse(s);process.stdout.write(String(a.filter(x=>x&&x.valid).length))}catch(e){process.stdout.write("0")}})' 2>/dev/null)
  if [[ "$n" =~ ^[0-9]+$ ]]; then echo "$n"; else echo 0; fi
}

wiz_vpn_text() {
  if [ -n "$WIZ_VPN_ROTATE_COMMAND" ]; then echo "已配置（隐藏）"; else echo "未配置"; fi
}

wiz_ip_rotate_mode_text() {
  case "$WIZ_IP_ROTATE_MODE" in
    same) echo "same(仅同代理换IP)" ;;
    switch) echo "switch(仅切换其他代理)" ;;
    vpn) echo "vpn(仅 VPN/本机重拨)" ;;
    *) echo "auto(同代理换IP→切换代理→VPN重拨)" ;;
  esac
}

wiz_ip_rotate_text() {
  echo "换IP=$(wiz_onoff "$WIZ_IP_ROTATE_ENABLED") · 模式=$(wiz_ip_rotate_mode_text) · 出口校验=$(wiz_onoff "$WIZ_IP_ROTATE_VERIFY") · VPN=$(wiz_vpn_text)"
}

wiz_capacity_policy_text() {
  case "$WIZ_CAPACITY_POLICY" in
    throttle) echo "throttle(放慢排队)" ;;
    block) echo "block(拒绝新绑定)" ;;
    *) echo "warn(只告警继续)" ;;
  esac
}

wiz_rpc_map_text() {
  if [ -z "$WIZ_RPC_REGION_MAP" ] || [ "$WIZ_RPC_REGION_MAP" = "{}" ]; then echo "未设置(按延迟自动)"; return; fi
  if [ "${#WIZ_RPC_REGION_MAP}" -gt 60 ]; then echo "${WIZ_RPC_REGION_MAP:0:57}..."; else echo "$WIZ_RPC_REGION_MAP"; fi
}

wiz_proxy_pool_settings_text() {
  echo "C=${WIZ_PROXY_CAPACITY_C}/${WIZ_PROXY_WINDOW_MS}ms · 冷却=${WIZ_PROXY_COOLDOWN_MS}ms · 封禁冷却=${WIZ_PROXY_BAN_COOLDOWN_MS}ms · 严格=$(wiz_onoff "$WIZ_PROXY_STRICT") · 回退直连=$(wiz_onoff "$WIZ_PROXY_FALLBACK_DIRECT") · 策略=$(wiz_capacity_policy_text)"
}

wiz_guard_text() {
  echo "储备=${WIZ_WALLET_RESERVE_COUNT}(补足 $(wiz_onoff "$WIZ_WALLET_RESERVE_REFILL")) · 每日限制标记=$(wiz_onoff "$WIZ_WALLET_DAILY_LIMIT_MARK") · 安全删除=$(wiz_onoff "$WIZ_WALLET_AUTO_DELETE") · 矿机守护=$(wiz_onoff "$WIZ_MINER_TRACK") · 隔日补转出=$(wiz_onoff "$WIZ_SWEEP_IDLE_RETRY")"
}

wiz_pause() {
  if [ -t 0 ]; then read -r -p "    按回车继续..." _ || true; fi
}

wiz_ask_str() {
  local p="$1" d="${2:-}" v
  read -r -p "    $p${d:+ [$d]}: " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
  if [ -z "$v" ]; then REPLY="$d"; else REPLY="$v"; fi
}

wiz_ask_secret() {
  local p="$1" v
  read -r -s -p "    $p (输入不显示，留空=不设置): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
  echo
  REPLY="$v"
}

wiz_browser_text() {
  local sw="关闭" hd="无头" ins="自动安装" path="自动路径"
  [ "$WIZ_BROWSER_AUTO" = "1" ] && sw="自动"
  [ "$WIZ_BROWSER_HEADLESS" = "1" ] || hd="有界面"
  [ "$WIZ_BROWSER_AUTO_INSTALL" = "1" ] || ins="不自动安装"
  [ -n "$WIZ_BROWSER_PATH" ] && path="自定义路径"
  echo "${sw} · ${hd} · ${ins} / ${path} · 代理=$(wiz_proxy_text)"
}

wiz_extension_text() {
  local dir="自动目录"
  [ -n "$WIZ_EXTENSION_DIR" ] && dir="自定义目录"
  echo "${WIZ_EXTENSION_MODE} · ${dir}"
}

# 把毫秒显示成秒；不是整秒时保留最多 3 位小数（默认 300000 -> 300）
wiz_captcha_pause_seconds() {
  local ms="$WIZ_CAPTCHA_PAUSE_MS" s r frac
  if [[ ! "$ms" =~ ^[0-9]{1,12}$ ]]; then echo "300"; return; fi
  s=$(( ms / 1000 )); r=$(( ms % 1000 ))
  if [ "$r" -eq 0 ]; then echo "$s"; return; fi
  printf -v frac '%03d' "$r"
  frac="${frac%0}"; frac="${frac%0}"; frac="${frac%0}"
  echo "${s}.${frac}"
}

wiz_captcha_text() {
  if [ "$WIZ_CAPTCHA_AUTO" = "1" ]; then
    echo "自动识别=开 · 最多 ${WIZ_CAPTCHA_MAX_ATTEMPTS} 次 · 暂停 $(wiz_captcha_pause_seconds) 秒（求解器自动安装/调用）"
  else
    echo "自动识别=关（遇到验证码暂停该账号并提示）"
  fi
}

wiz_daily_text() {
  if [ "$WIZ_DAILY_LIMIT_ON" != "1" ]; then echo "不限(关闭限制)"; return; fi
  if [ "$WIZ_DAILY_LIMIT" = "0" ]; then echo "开启: 每天 0 场(不允许入场)"; else echo "开启: 每天最多 ${WIZ_DAILY_LIMIT} 场"; fi
}

wiz_fstar_daily_text() {
  if [ "$WIZ_FSTAR_DAILY_LIMIT_ON" != "1" ]; then echo "不限(关闭限制)"; return; fi
  if [ "$WIZ_FSTAR_DAILY_ENTRY_LIMIT" = "0" ]; then echo "开启: 每天 0 场(不允许入场)"; else echo "开启: 每天最多 ${WIZ_FSTAR_DAILY_ENTRY_LIMIT} 场"; fi
}

wiz_fstar_text() {
  if [ "$WIZ_FSTAR_ENABLED" != "1" ]; then echo "关"; return; fi
  echo "开 · 房间 ${WIZ_FSTAR_ROOMS:-0,1,2} · $(wiz_fstar_daily_text)"
}

wiz_approve_text() {
  case "$WIZ_APPROVE_MODE" in
    infinite) echo "无限额度优先（有无限给无限，不可用自动回落官网额度）" ;;
    webpage)  echo "跟随官网（V9 1 场票价；FStar ${WIZ_FSTAR_WEB_ROUNDS:-10} 场票价）" ;;
    usd)      echo "按 U 数: ${WIZ_APPROVE_USD:-1} U" ;;
    *)        echo "按场数: ${WIZ_APPROVE_ROUNDS:-1} 场票价" ;;
  esac
}

wiz_flex_text() {
  if [ "$WIZ_FLEX" = "1" ]; then echo "开启 (USDT / BNB / FTS 可互匀)"; else echo "关闭"; fi
}

wiz_update_text() {
  local sw="关"
  [ "$WIZ_AUTO_UPDATE" = "1" ] && sw="开"
  local tk="未配置"
  if [ "$WIZ_TOKEN_ACTION" = "clear" ]; then tk="保存后清除"
  elif [ "$WIZ_TOKEN_ACTION" = "set" ]; then tk="已输入新 Token（保存时自动加密，不回显）"
  elif [ "$WIZ_TOKEN_CONFIGURED" = "1" ]; then tk="已加密保存（不显示）"; fi
  echo "自动更新=$sw | Token: $tk"
}

wiz_buy_text() {
  if [ "$WIZ_BUY_ON" = "1" ]; then
    echo "开启 (单价≤${WIZ_BUY_MAX_PRICE:-未设}U, 总额≤${WIZ_BUY_MAX_TOTAL:-未设}U)"
  else echo "关闭"; fi
}

wiz_sell_text() {
  if [ "$WIZ_SELL_ON" = "1" ]; then
    if [ "$WIZ_SELL_MODE" = "fixed" ]; then
      echo "开启 (固定价 ${WIZ_SELL_PRICE:-未设}U, 数量 ${WIZ_SELL_AMOUNT:-未设} FTS)"
    else
      echo "开启 (时价减 ${WIZ_SELL_PRICE:-未设}U, 数量 ${WIZ_SELL_AMOUNT:-未设} FTS)"
    fi
  else echo "关闭"; fi
}

wiz_web_text() {
  local a="关" b="关"
  [ "$WIZ_WEB_SYNC" = "1" ] && a="开(启动时后台检测)"
  [ "$WIZ_WEB_FUNDS" = "1" ] && b="开(队列/USDT/市场可写回)"
  echo "自动同步=$a; 资金字段=$b"
}

wiz_site_text() {
  local url="${WIZ_GAME_URL:-https://fatris.fans/dapp/game}"
  echo "站点 $url · 自动探测 $(wiz_onoff "$WIZ_SITE_DISCOVERY")"
}

wiz_header() {
  [ -t 1 ] && clear 2>/dev/null
  echo ""
  echo "  ╔════════════════════════════════════════════════════╗"
  echo "  ║          FTS 自动打金 · 引导配置                   ║"
  echo "  ╚════════════════════════════════════════════════════╝"
  echo "    账号数量 : $(wiz_account_count) 个"
  echo "    站点     : $(wiz_site_text)"
  echo "    参与房间 : V9 $(wiz_rooms_text) | FStar $(wiz_fstar_text)"
  echo "    抢位     : 区间 ${WIZ_MIN}~${WIZ_MAX} 人 · 延迟 ${WIZ_DELAY} ms · 手续费 $(wiz_gas_text)"
  echo "    资金     : 授权 $(wiz_approve_text)"
  echo "               每日 V9 $(wiz_daily_text) / FStar $(wiz_fstar_daily_text)"
  echo "               灵活 $(wiz_flex_text) · 最低BNB ${WIZ_BNB} · 领取间隔 ${WIZ_CLAIM} 秒"
  echo "    奖励     : $(wiz_claimwin_text) · 组矿机 $(wiz_miner_text)"
  echo "    交易     : 买入 $(wiz_buy_text) · 卖出 $(wiz_sell_text)"
  echo "    自动化   : 浏览器 $(wiz_browser_text)"
  echo "               扩展 $(wiz_extension_text) · 验证码 $(wiz_captcha_text)"
  echo "    其它     : 网页同步 $(wiz_web_text)"
  echo "               自动更新 $(wiz_update_text)"
  echo "    代理/换IP: 有效代理 $(wiz_proxy_count) 个 · $(wiz_ip_rotate_text)"
  echo "    守护     : $(wiz_guard_text)"
  echo "  ────────────────────────────────────────────────────"
}

wiz_ask_int() {   # 提示 默认值 最小 最大 -> REPLY
  local p="$1" d="$2" lo="$3" hi="$4" v
  while true; do
    read -r -p "    $p [$d]: " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
    v="${v:-$d}"
    if [[ ! "$v" =~ ^[0-9]+$ ]]; then warn_msg "请输入整数"; continue; fi
    if [ "$v" -lt "$lo" ] || [ "$v" -gt "$hi" ]; then warn_msg "取值范围 ${lo} ~ ${hi}"; continue; fi
    REPLY="$v"; return 0
  done
}

wiz_ask_dec() {   # 提示 默认值 最小 最大 -> REPLY（支持小数）
  local p="$1" d="$2" lo="$3" hi="$4" v
  while true; do
    read -r -p "    $p [$d]: " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
    v="${v:-$d}"
    if [[ ! "$v" =~ ^[0-9]+([.][0-9]+)?$ ]]; then warn_msg "请输入数字"; continue; fi
    if ! awk -v a="$v" -v lo="$lo" -v hi="$hi" 'BEGIN{exit !((a+0)>=(lo+0) && (a+0)<=(hi+0))}'; then
      warn_msg "取值范围 ${lo} ~ ${hi}"; continue
    fi
    REPLY="$v"; return 0
  done
}

wiz_ask_bool() {   # 提示 当前值(0/1) -> REPLY(0/1)；直接回车保持当前，y/n 明确开关
  local p="$1" cur="$2" hint="y/N" a
  [ "$cur" = "1" ] && hint="Y/n"
  while true; do
    read -r -p "    $p [$hint]: " a || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$a" in
      [Yy]*) REPLY="1"; return 0 ;;
      [Nn]*) REPLY="0"; return 0 ;;
      "") REPLY="$cur"; return 0 ;;
      *) warn_msg "请输入 y 或 n" ;;
    esac
  done
}

# ---- 各项设置 ----
wiz_edit_rooms() {
  local v out="" i
  wiz_header
  echo "    ---- V9 参与房间 ----"
  echo "    选择参与的房间(可多选，逗号分隔)"
  echo "      0 = 10U(旧)  1 = 50U  2 = 100U(旧)  3 = 10U 主房(200席)"
  echo "      提示: 默认 ROOMS_AUTO=true 会按链上 roomCount() 自动纳入官方全部房间，这里只是附加清单"
  echo "    当前: ${WIZ_ROOMS}"
  read -r -p "    请输入(如 0,1,2,3): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
  v="${v:-$WIZ_ROOMS}"; v="${v// /}"
  if [[ ! "$v" =~ ^([0-9]|1[0-5])(,([0-9]|1[0-5]))*$ ]]; then warn_msg "只能填 0~15 的房间号，用英文逗号分隔"; sleep 1; return; fi
  for i in 0 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do case ",$v," in *",$i,"*) out="${out:+$out,}$i" ;; esac; done
  WIZ_ROOMS="$out"
}

wiz_edit_range() {
  local lo hi
  wiz_header
  echo "    ---- 抢位人数区间 ----"
  echo "    当前轮排队人数落在这个范围内才入场"
  echo "      太小 -> 还没轮到你名额就满了；太大 -> 中签率低"
  wiz_ask_int "人数下限" "$WIZ_MIN" 0 9999; lo="$REPLY"
  wiz_ask_int "人数上限" "$WIZ_MAX" 1 10000; hi="$REPLY"
  if [ "$lo" -ge "$hi" ]; then warn_msg "下限必须小于上限，本次修改已放弃"; sleep 1; return; fi
  WIZ_MIN="$lo"; WIZ_MAX="$hi"
}

wiz_edit_delay() {
  wiz_header
  echo "    ---- 抢单延迟 ----"
  echo "    轮次开始后等待多少毫秒再入场"
  echo "      0 = 立即入场；适当延迟可避开开轮瞬间的拥堵"
  wiz_ask_int "延迟(毫秒)" "$WIZ_DELAY" 0 60000
  WIZ_DELAY="$REPLY"
}

wiz_edit_gas() {
  local ch
  wiz_header
  echo "    ---- 手续费 / Gas ----"
  echo "      [1] 固定 gas 价(默认 0.05 gwei，每笔都按这个价发)"
  echo "      [2] 自动: 按链上实时价上浮，并设上限保护"
  echo "    当前: $(wiz_gas_text)"
  read -r -p "    请选择 [1/2]: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
  case "$ch" in
    2) wiz_ask_dec "上浮倍数(相对链上实时价)" "$WIZ_GAS_MULT" 1 5
       WIZ_GAS_MULT="$REPLY"
       wiz_ask_dec "gas 上限 (gwei，防止链上拥堵时被扣爆)" "$WIZ_GAS_MAX" 0.5 200
       WIZ_GAS_MAX="$REPLY"; WIZ_GAS_MODE="auto" ;;
    *) wiz_ask_dec "固定 gas 价 (gwei)" "${WIZ_GAS_FIXED:-0.05}" 0.01 200
       WIZ_GAS_FIXED="$REPLY"; WIZ_GAS_MODE="fixed" ;;
  esac
}

wiz_edit_claim() {
  wiz_header
  echo "    ---- 领取间隔 ----"
  echo "    每隔多少秒扫一次可领取的退款/空投/中奖额度(FStar 子币也用这个间隔)"
  echo "      太小浪费节点额度，太大会漏领"
  wiz_ask_int "间隔(秒)" "$WIZ_CLAIM" 10 3600
  WIZ_CLAIM="$REPLY"
}

wiz_edit_bnb() {
  wiz_header
  echo "    ---- 最低 BNB 余额 ----"
  echo "    低于这个值只提醒，不中断运行"
  wiz_ask_dec "最低 BNB" "$WIZ_BNB" 0 1
  WIZ_BNB="$REPLY"
}

wiz_edit_update() {
  local tok
  wiz_header
  echo "    ---- 自动更新开关 / GitHub Token ----"
  echo "      公开仓库无需 token；只有私有仓库才需要 GitHub 只读 token。"
  echo "      Token 由脚本用本目录 secret.key 自动加密保存(UPDATE_TOKEN_ENC)，配置里不留明文，界面不显示。"
  echo "      自动更新开启后仍只在空闲窗口替换，不会打断抢单。"
  echo "    当前: $(wiz_update_text)"
  wiz_ask_bool "启用自动更新?" "$WIZ_AUTO_UPDATE"; WIZ_AUTO_UPDATE="$REPLY"
  echo "      Token 操作: 直接回车=保持；输入 - = 清除；粘贴新 Token = 更新(输入不显示)"
  read -r -s -p "    GitHub Token: " tok || { echo; die "输入已结束(EOF)，配置向导退出"; }
  echo ""
  if [ -z "$tok" ]; then return 0; fi
  if [ "$tok" = "-" ]; then
    WIZ_UPDATE_TOKEN=""; WIZ_TOKEN_ACTION="clear"
    ok_msg "将在保存时清除 Token（不影响自动更新开关）"
    return 0
  fi
  case "$tok" in
    gh[pousr]_*|github_pat_*) ;;
    *) warn_msg "看起来不像 GitHub token，仍按输入保存" ;;
  esac
  WIZ_UPDATE_TOKEN="$tok"; WIZ_TOKEN_ACTION="set"
  ok_msg "已记录新 Token（保存配置时自动加密写入，界面不回显）"
}

wiz_edit_claimwin() {
  local ch
  wiz_header
  echo "    ---- 中奖处理 ----"
  echo "      每轮 100 席抽 2 名中奖者，由链上 VRF 随机决定，脚本无法操控中不中奖。"
  echo "      中奖 = 门票自动换成 FTS + 获得等额矿机额度(需在 48 小时内领取)。"
  echo "    当前: $(wiz_claimwin_text)"
  echo "      [1] 中奖后自动领取额度    [2] 中奖后不领取"
  read -r -p "    请选择 [1/2]: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
  if [ "$ch" = "2" ]; then WIZ_CLAIM_WIN="0"; else WIZ_CLAIM_WIN="1"; fi
}

wiz_edit_miner() {
  local ch
  wiz_header
  echo "    ---- 组矿机 ----"
  echo "      老系统保留 formLP 接口: 老额度 >= 房间阈值(通常 100U) 后，固定支付 100 USDT + 等值 FTS 即可组机。"
  echo "      新版额度按额度实额支付。"
  echo "    当前: $(wiz_miner_text)"
  echo "      [1] 开启组矿机    [2] 关闭"
  read -r -p "    请选择 [1/2]: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
  if [ "$ch" = "1" ]; then
    WIZ_MINER="1"
    echo ""
    echo "    组机模式: 老额度按固定 100U 支付；新版额度按额度实额支付"
    echo "      [1] 只用老额度(固定金额)   [2] 只用新版额度   [3] 两者都组"
    read -r -p "    请选择 [1/2/3]: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$ch" in
      2) WIZ_MINER_MODE="new" ;;
      3) WIZ_MINER_MODE="both" ;;
      *) WIZ_MINER_MODE="old" ;;
    esac
    if [ "$WIZ_MINER_MODE" != "new" ]; then
      wiz_ask_dec "老系统组机固定支付(USDT)" "$WIZ_MINER_USD" 1 10000
      WIZ_MINER_USD="$REPLY"
    fi
  else
    WIZ_MINER="0"
  fi
}

wiz_edit_flex() {
  local ch
  wiz_header
  echo "    ---- 灵活资金决策 ----"
  echo "      开启后: 某账号 USDT / BNB / FTS 不足以入场或组机时，"
  echo "      自动从其余富余账号匀 USDT、匀 BNB、转 FTS 完成本次操作(真实链上转账)。"
  echo "      打子币 FStar 需要 FTS 门票：母币账号的富余 FTS 也会被计入并转给不足的账号。"
  echo "      关闭(默认): 各账号独立，不足即跳过，不互相转钱。"
  echo "    当前: $(wiz_flex_text)"
  echo "      [1] 开启    [2] 关闭"
  read -r -p "    请选择 [1/2]: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
  if [ "$ch" = "1" ]; then WIZ_FLEX="1"; else WIZ_FLEX="0"; fi
}

wiz_edit_buy() {
  local ch v
  wiz_header
  echo "    ---- FTS 自动买入 (默认关闭) ----"
  echo "      监控市场挂单，当单价低于你设定的值时代为吃单；总额不超过上限。"
  echo "      阈值不设默认值，必须自己填。留空=不启用对应限制。"
  echo "    当前: $(wiz_buy_text)"
  echo "      [1] 开启/修改    [2] 关闭"
  read -r -p "    请选择 [1/2]: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
  if [ "$ch" != "1" ]; then WIZ_BUY_ON="0"; return; fi
  WIZ_BUY_ON="1"
  read -r -p "    最高买入单价 (USDT/FTS，如 0.45，留空不设): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
  if [ -n "$v" ]; then
    if [[ "$v" =~ ^[0-9]+([.][0-9]+)?$ ]] && [ "$(echo "$v > 0" | bc 2>/dev/null || echo 1)" = "1" ]; then WIZ_BUY_MAX_PRICE="$v"; else warn_msg "无效数字，保持原值"; fi
  fi
  read -r -p "    买入总额上限 (USDT，留空不设): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
  if [ -n "$v" ]; then
    if [[ "$v" =~ ^[0-9]+([.][0-9]+)?$ ]]; then WIZ_BUY_MAX_TOTAL="$v"; else warn_msg "无效数字，保持原值"; fi
  fi
  sleep 1
}

wiz_edit_sell() {
  local ch v
  wiz_header
  echo "    ---- FTS 自动卖出 (默认关闭) ----"
  echo "      读取 FTS 真实价格(DEX池储备，不读市场挂单价)。达到条件时自动挂单。"
  echo "      阈值不设默认值，必须自己填。"
  echo "    当前: $(wiz_sell_text)"
  echo "      [1] 开启/修改    [2] 关闭"
  read -r -p "    请选择 [1/2]: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
  if [ "$ch" != "1" ]; then WIZ_SELL_ON="0"; return; fi
  WIZ_SELL_ON="1"
  echo "      卖出价模式:"
  echo "        [1] 固定价: 真实价 >= 你设的值时，按该价挂单"
  echo "        [2] 时价减差值: 挂单价 = 真实价 - 你设的差值"
  read -r -p "    请选择 [1/2]: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
  if [ "$ch" = "2" ]; then WIZ_SELL_MODE="spotminus"; else WIZ_SELL_MODE="fixed"; fi
  if [ "$WIZ_SELL_MODE" = "fixed" ]; then
    read -r -p "    固定卖出单价 (USDT/FTS，留空不设): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
  else
    read -r -p "    时价减多少 (USDT/FTS，如 0.02，留空不设): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
  fi
  if [ -n "$v" ]; then
    if [[ "$v" =~ ^[0-9]+([.][0-9]+)?$ ]]; then WIZ_SELL_PRICE="$v"; else warn_msg "无效数字，保持原值"; fi
  fi
  read -r -p "    卖出数量 (FTS，留空不设): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
  if [ -n "$v" ]; then
    if [[ "$v" =~ ^[0-9]+([.][0-9]+)?$ ]]; then WIZ_SELL_AMOUNT="$v"; else warn_msg "无效数字，保持原值"; fi
  fi
  sleep 1
}

wiz_edit_approve() {
  local ch v
  wiz_header
  echo "    ---- 授权额度 (approve 大小) ----"
  echo "      每轮入场前都会检查授权，不足时自动补授权。这里决定补多少："
  echo "        [1] 无限额度优先 (默认): 能授无限(MaxUint256)就授无限，一次授权长期可用；"
  echo "            若代币/合约拒绝无限授权，自动改用官网页面额度"
  echo "        [2] 跟随官网页面: V9 授权恰好 1 场票价；FStar 授权官网默认档位(${WIZ_FSTAR_WEB_ROUNDS:-10} 场票价)"
  echo "        [3] 按场数: 授权 = 房间票价 x 场数 (旧版有限额度)"
  echo "        [4] 按 U 数: 固定金额 (旧版有限额度)"
  echo "      approve 不锁资金，减少的是 spender 可划走的上限，不是资金占用。"
  echo "    当前: $(wiz_approve_text)"
  read -r -p "    请选择 [1/2/3/4，回车保持]: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
  case "$ch" in
    1) WIZ_APPROVE_MODE="infinite" ;;
    2) WIZ_APPROVE_MODE="webpage" ;;
    3) WIZ_APPROVE_MODE="rounds"
       read -r -p "    每次授权多少场的票价 (整数，默认 ${WIZ_APPROVE_ROUNDS:-1}): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
       if [ -n "$v" ]; then
         if [[ "$v" =~ ^[0-9]+$ ]] && [ "$v" -ge 1 ] && [ "$v" -le 100 ]; then WIZ_APPROVE_ROUNDS="$v"; else warn_msg "需为 1~100 的整数，保持原值"; fi
       fi ;;
    4) WIZ_APPROVE_MODE="usd"
       read -r -p "    每次授权多少 U (留空保持，默认 ${WIZ_APPROVE_USD:-1}): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
       if [ -n "$v" ]; then
         if [[ "$v" =~ ^[0-9]+([.][0-9]+)?$ ]]; then WIZ_APPROVE_USD="$v"; else warn_msg "无效数字，保持原值"; fi
       fi
       [ -n "$WIZ_APPROVE_USD" ] || WIZ_APPROVE_USD="1" ;;
    "") ;;
    *) warn_msg "无效选择，保持原值" ;;
  esac
  sleep 1
}

wiz_edit_web() {
  local ch
  wiz_header
  echo "    ---- 网页合约自动同步 ----"
  echo "      游戏网页会换合约。开启后从网页自动读取最新合约地址(含子母币/市场/许可 API)。"
  echo "      默认关闭；开启后仍建议资金字段单独确认。启动时的站点自动探测由 [6] 网站地址与探测 控制。"
  echo "    当前: $(wiz_web_text)"
  echo "      [1] 开启自动同步    [2] 关闭自动同步"
  echo "      [3] 允许资金字段写回 [4] 禁止资金字段写回"
  echo "      [0] 返回"
  read -r -p "    请选择: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
  case "$ch" in
    1) WIZ_WEB_SYNC="1"; echo "  已开启自动同步(下次启动生效)" ;;
    2) WIZ_WEB_SYNC="0"; echo "  已关闭自动同步" ;;
    3) WIZ_WEB_FUNDS="1"; echo "  已允许资金字段写回(网页换队列/USDT/市场合约时会自动更新)" ;;
    4) WIZ_WEB_FUNDS="0"; echo "  已禁止资金字段写回" ;;
  esac
  sleep 1
}

wiz_edit_site() {
  local l ch v
  while true; do
    wiz_header
    echo "    ---- 网站地址与自动探测 ----"
    echo "      只需填站点主域名或域名下的任意网页(如 https://fatris.fans 或 https://fatris.fans/dapp/game)。"
    echo "      脚本会自动从该站点的页面/JS 探测: V9 母币合约、FStar 子币合约、市场合约、"
    echo "      子母币入场许可 API 与入场许可方式(enterQueueWithPermit 参数)，并做链上代码校验与同源校验。"
    echo "      [1] 网站地址 (GAME_URL) : ${WIZ_GAME_URL:-默认 https://fatris.fans/dapp/game}"
    echo "      [2] 启动自动探测        : $(wiz_onoff "$WIZ_SITE_DISCOVERY")（关闭=只用内置/已配置地址）"
    echo "      [0] 返回"
    read -r -p "    请选择: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$ch" in
      1) echo "      留空=恢复官方默认(https://fatris.fans/dapp/game)。"
         read -r -p "    网站地址: " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
         v="${v// /}"
         if [ -z "$v" ]; then WIZ_GAME_URL=""; ok_msg "已恢复默认站点地址"
         elif [[ "$v" =~ ^https?://[^/]+ ]]; then WIZ_GAME_URL="${v%/}"; ok_msg "已设置网站地址: $WIZ_GAME_URL"
         else warn_msg "网址必须以 http:// 或 https:// 开头"; fi
         sleep 1 ;;
      2) wiz_ask_bool "启用启动时站点自动探测?" "$WIZ_SITE_DISCOVERY"; WIZ_SITE_DISCOVERY="$REPLY" ;;
      0) return ;;
    esac
  done
}

wiz_edit_daily() {
  local v
  wiz_header
  echo "    ---- 每日场次限制 (V9 母币) ----"
  echo "      关闭 = 不限场次。开启后输入每天最多入场多少场。"
  echo "      注意: 开启后数值 0 就是 0 场(当天不允许入场)，不是不限；不限请关闭限制。"
  echo "      单账号可在 [1] 账号管理 → [4] 单账号每日场次限制 单独覆盖(off/数字)。"
  echo "      计数按本地日期，存在 entry-counter.json，重启不清零。"
  echo "    当前: $(wiz_daily_text)"
  wiz_ask_bool "开启每日场次限制?" "$WIZ_DAILY_LIMIT_ON"; WIZ_DAILY_LIMIT_ON="$REPLY"
  if [ "$WIZ_DAILY_LIMIT_ON" = "1" ]; then
    wiz_ask_int "每天最多入场场次(0 = 当天 0 场，不允许入场)" "$WIZ_DAILY_LIMIT" 0 100000
    WIZ_DAILY_LIMIT="$REPLY"
  fi
}

wiz_edit_fstar_rooms() {
  local v
  wiz_header
  echo "    ---- FStar 房间 ----"
  echo "      选择参与 FStar 的房间（可多选，英文逗号分隔；范围 0-5）"
  echo "        0 = 3 FTS    1 = 10 FTS    2 = 30 FTS    3/4/5 暂未开放"
  echo "      当前: ${WIZ_FSTAR_ROOMS}"
  read -r -p "    请输入(如 0 或 0,1,2；留空保持): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
  v="${v:-$WIZ_FSTAR_ROOMS}"; v="${v// /}"
  if [[ "$v" =~ ^[0-5](,[0-5])*$ ]]; then WIZ_FSTAR_ROOMS="$v"; else warn_msg "只能填 0~5，用英文逗号分隔，本次修改已放弃"; sleep 1; fi
}

wiz_edit_fstar_daily() {
  wiz_header
  echo "    ---- FStar 每日场次限制 ----"
  echo "      关闭 = 不限场次(与 V9 分开计数)。开启后输入每天最多入场多少场。"
  echo "      注意: 开启后数值 0 就是 0 场(当天不允许入场)，不是不限；不限请关闭限制。"
  echo "    当前: $(wiz_fstar_daily_text)"
  wiz_ask_bool "开启 FStar 每日场次限制?" "$WIZ_FSTAR_DAILY_LIMIT_ON"; WIZ_FSTAR_DAILY_LIMIT_ON="$REPLY"
  if [ "$WIZ_FSTAR_DAILY_LIMIT_ON" = "1" ]; then
    wiz_ask_int "FStar 每天最多入场场次(0 = 当天 0 场，不允许入场)" "$WIZ_FSTAR_DAILY_ENTRY_LIMIT" 0 100000
    WIZ_FSTAR_DAILY_ENTRY_LIMIT="$REPLY"
  fi
}

wiz_edit_browser() {
  local ch v
  while true; do
    wiz_header
    echo "    ---- 浏览器自动化 / 扩展 ----"
    echo "      自动选择浏览器: 已安装的 Chrome/Chromium 可直接用；没有时在 [2] 允许的情况下"
    echo "      自动下载受管 Chromium 到脚本目录 browser-cache；也可以 [4] 指定系统/自定义路径。"
    echo "      [1] 自动浏览器       : $(wiz_onoff "$WIZ_BROWSER_AUTO")（关闭=只用原 HTTP/链上流程）"
    echo "      [2] 自动安装浏览器   : $(wiz_onoff "$WIZ_BROWSER_AUTO_INSTALL")（允许自动下载受管浏览器）"
    echo "      [3] 无头模式         : $(wiz_onoff "$WIZ_BROWSER_HEADLESS")（关闭=有界面，便于调试）"
    echo "      [4] 浏览器路径       : ${WIZ_BROWSER_PATH:-自动（受管下载或系统浏览器）}（留空=自动）"
    echo "      [5] 可选代理         : $(wiz_proxy_text)（留空=直连；代理失败默认降级直连并告警）"
    echo "      [6] 环境差异化       : $(wiz_onoff "$WIZ_BROWSER_ENV_VARY")（各账号使用不同环境/指纹参数）"
    echo "      [7] 许可申请错峰     : ${WIZ_BROWSER_STAGGER_MS} ms（0~30000，多账号许可申请错开）"
    echo "      [8] 扩展模式         : ${WIZ_EXTENSION_MODE}（auto=有扩展就用，加载失败自动降级为无扩展；on/off=强制开/关）"
    echo "      [9] 扩展目录         : ${WIZ_EXTENSION_DIR:-自动}（留空=自动）"
    echo "      [0] 返回"
    echo "      说明: [5] 的代理地址/账号密码只显示“直连/已配置（隐藏）”，输入不回显，也不写进摘要；"
    echo "            Termux 下强制无头 Chromium、扩展强制禁用(pkg install chromium 自动补装，失败不阻塞，改用 Node 最小请求头)；"
    echo "            扩展 auto 不可用时降级到纯 CDP；浏览器不可用时改用 Node 最小请求头(content-type/authorization)，不绕过官方校验。"
    read -r -p "    请选择: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$ch" in
      1) wiz_ask_bool "启用自动浏览器?" "$WIZ_BROWSER_AUTO"; WIZ_BROWSER_AUTO="$REPLY" ;;
      2) wiz_ask_bool "允许自动下载/安装浏览器?" "$WIZ_BROWSER_AUTO_INSTALL"; WIZ_BROWSER_AUTO_INSTALL="$REPLY" ;;
      3) wiz_ask_bool "使用无头模式?" "$WIZ_BROWSER_HEADLESS"; WIZ_BROWSER_HEADLESS="$REPLY" ;;
      4) echo "      填 Chrome/Chromium 可执行文件的完整路径；留空=自动选择/下载。"
         read -r -p "    浏览器路径 (留空=自动): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
         WIZ_BROWSER_PATH="$v"
         if [ -n "$WIZ_BROWSER_PATH" ]; then ok_msg "已设置自定义浏览器路径"; else ok_msg "已清空路径，使用自动选择"; fi ;;
      5) echo "    当前代理: $(wiz_proxy_text)"
         echo "      支持 http://host:port 或 http://用户名:密码@host:port；凭据输入不显示、不回显。"
         echo "      代理不可用时默认降级为直连并告警。留空=清除代理，改为直连。"
         read -r -s -p "    代理地址 (留空=直连，输入不显示): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
         echo ""
         WIZ_BROWSER_PROXY="$v"
         if [ -n "$WIZ_BROWSER_PROXY" ]; then ok_msg "已保存代理（已配置（隐藏），不在摘要/界面显示）"; else ok_msg "已清空代理，改为直连"; fi ;;
      6) wiz_ask_bool "启用环境差异化?" "$WIZ_BROWSER_ENV_VARY"; WIZ_BROWSER_ENV_VARY="$REPLY" ;;
      7) wiz_ask_int "许可申请错峰(毫秒)" "$WIZ_BROWSER_STAGGER_MS" 0 30000; WIZ_BROWSER_STAGGER_MS="$REPLY" ;;
      8) echo "      扩展模式: [1] auto(推荐: 有扩展就用，失败自动降级) [2] on(强制使用扩展) [3] off(不使用扩展)"
         read -r -p "    请选择 [1/2/3，回车保持]: " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
         case "$v" in
           1|auto) WIZ_EXTENSION_MODE="auto" ;;
           2|on)   WIZ_EXTENSION_MODE="on" ;;
           3|off)  WIZ_EXTENSION_MODE="off" ;;
           "") ;;
           *) warn_msg "无效选择，保持原值" ;;
         esac ;;
      9) echo "      留空=自动查找随包/已安装的扩展目录；也可填自定义扩展目录。"
         read -r -p "    扩展目录 (留空=自动): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
         WIZ_EXTENSION_DIR="$v"
         if [ -n "$WIZ_EXTENSION_DIR" ]; then ok_msg "已设置自定义扩展目录"; else ok_msg "已清空扩展目录，自动查找"; fi ;;
      0) return ;;
    esac
  done
}

wiz_edit_captcha() {
  wiz_header
  echo "    ---- 验证码自动识别 ----"
  echo "      开启(默认): 遇到官方验证码时，由脚本自动安装并调用 OCR 求解器识别"
  echo "                  (ddddocr 优先，tesseract.js 兜底；多轮预处理投票提高准确率)，"
  echo "                  答案只交给官方验证码接口；连续失败达上限暂停该账号冷却，不会无限刷。"
  echo "      关闭: 遇到验证码不识别，直接暂停该账号并提示。"
  echo "      不需要也不支持设置任何命令/脚本/环境变量。"
  echo "    当前: $(wiz_captcha_text)"
  wiz_ask_bool "开启验证码自动识别?" "$WIZ_CAPTCHA_AUTO"; WIZ_CAPTCHA_AUTO="$REPLY"
}

# ---- 账号管理(全部经 node core.js wadmin；自动加密的 wallets.json 也能正常增删改) ----
wiz_accounts_list() {
  local out
  if out=$(node core.js wadmin list-text 2>&1); then
    printf '%s\n' "$out"
  else
    echo "    ⚠️  $out"
    echo "    （旧版密码加密的 wallets.json 需迁移一次: 设一次旧密码环境变量 FTS_WALLET_PASSWORD 启动即可自动改为免密码自动加密；"
    echo "      或直接 [3] 清空全部重录。新版加密全程自动，不需要任何密码）"
  fi
}

wiz_add_account() {
  local pk addr ref out rc
  wiz_header
  echo "    ---- 添加账号 ----"
  # read 在 stdin 到 EOF 时返回非 0 且变量为空，不处理会变成死循环刷错误
  while true; do
    read -r -s -p "    私钥 (64位hex，可不带0x，输入不显示): " pk || { echo; die "输入已结束(EOF)，配置向导退出"; }
    echo
    pk="${pk// /}"
    pk="${pk#0x}"; pk="${pk#0X}"
    if [[ "$pk" =~ ^[0-9a-fA-F]{64}$ ]]; then break; fi
    warn_msg "私钥格式错误(必须是 64 位十六进制)"
  done
  while true; do
    read -r -p "    钱包地址 (0x开头): " addr || { echo; die "输入已结束(EOF)，配置向导退出"; }
    addr="${addr// /}"
    if [[ "$addr" =~ ^0x[a-fA-F0-9]{40}$ ]]; then break; fi
    warn_msg "地址格式错误"
  done
  echo "    推荐人地址: 直接回车 = 自动检测(链上绑定 + 官网绑定记录)；确认没有推荐人可填 0x0000000000000000000000000000000000000000"
  while true; do
    read -r -p "    推荐人地址 [自动检测]: " ref || { echo; die "输入已结束(EOF)，配置向导退出"; }
    ref="${ref// /}"
    if [ -z "$ref" ]; then
      echo "    正在链上/官网查询推荐关系..."
      ref=$(node core.js wadmin detect-referrer "$addr" 2>/dev/null | tr -d '\r' | grep -E '^0x[a-fA-F0-9]{40}$' | tail -n 1)
      if [ -n "$ref" ] && [ "${ref,,}" != "0x0000000000000000000000000000000000000000" ]; then
        ok_msg "已自动识别推荐人: $ref"
        break
      fi
      warn_msg "链上和官网绑定记录里都没有该地址的推荐人，将使用零地址（无推荐人）"
      ref="0x0000000000000000000000000000000000000000"
      break
    fi
    if [[ "$ref" =~ ^0x[a-fA-F0-9]{40}$ ]]; then
      # 校验和地址原样保留；全小写等非校验格式统一成校验和
      ref=$(node -e 'try{console.log(require("ethers").getAddress(process.argv[1].toLowerCase()))}catch(e){console.log(process.argv[1])}' "$ref" 2>/dev/null || echo "$ref")
      break
    fi
    warn_msg "地址格式错误（0x + 40 位十六进制），或直接回车自动检测"
  done
  # 私钥/地址/推荐人经 stdin 传给 core.js wadmin add(不放进环境变量/命令行参数)
  # stderr 单独捕获用于提示具体原因(私钥不匹配/重复/旧版加密等)，不再一律显示"写入失败"
  out=$(printf '%s\n%s\n%s\n' "$pk" "$addr" "$ref" | node core.js wadmin add 2>&1 >/dev/null)
  rc=$?
  if [ "$rc" -ne 0 ]; then
    case "$rc" in
      2) warn_msg "添加失败: ${out:-该地址已在列表中}" ;;
      3) warn_msg "添加失败: ${out:-私钥与地址不匹配，未写入}" ;;
      4) warn_msg "添加失败: ${out:-输入格式错误}" ;;
      *) warn_msg "添加失败: ${out:-未知错误(退出码 $rc)}" ;;
    esac
    sleep 2
    return
  fi
  ok_msg "账号 $addr 已添加（已自动加密保存，无需密码）"
  sleep 1
}

wiz_delete_account() {
  local idx a out n
  wiz_header
  echo "    ---- 删除单个账号 ----"
  wiz_accounts_list
  echo ""
  read -r -p "    要删除的账号序号 (如 2；留空取消): " idx || { echo; die "输入已结束(EOF)，配置向导退出"; }
  idx="${idx// /}"
  [ -n "$idx" ] || { echo "    已取消"; sleep 1; return; }
  if ! [[ "$idx" =~ ^[1-9][0-9]*$ ]]; then warn_msg "序号无效"; sleep 1; return; fi
  n=$(wiz_account_count)
  if [ "$idx" -gt "$n" ]; then warn_msg "序号超出范围(共 ${n} 个账号)"; sleep 1; return; fi
  read -r -p "    确认删除第 ${idx} 个账号? 不可恢复 (y/N): " a || { echo; die "输入已结束(EOF)，配置向导退出"; }
  case "$a" in
    [Yy]*)
      if out=$(node core.js wadmin del "$((idx - 1))" 2>&1); then
        ok_msg "已删除账号: ${out:-第 $idx 个}"
      else
        warn_msg "删除失败: ${out:-未知错误}"
      fi ;;
    *) echo "    已取消" ;;
  esac
  sleep 1
}

wiz_clear_accounts() {
  local a out
  wiz_header
  echo "    ---- 清空全部账号 ----"
  read -r -p "    确认清空全部账号? 不可恢复 (y/N): " a || { echo; die "输入已结束(EOF)，配置向导退出"; }
  case "$a" in
    [Yy]*)
      if out=$(node core.js wadmin clear 2>&1); then ok_msg "已清空"; else warn_msg "清空失败: ${out:-未知错误}"; fi ;;
    *) echo "    已取消" ;;
  esac
  sleep 1
}

wiz_edit_account_limit() {
  local v addr cur lines idx
  wiz_header
  echo "    ---- 单账号每日场次限制 ----"
  echo "      为每个账号单独设置每天最多入场多少场(与 V9/FStar 各自全局限制分别生效)。"
  echo "      输入数字 = 开启限制(0 = 当天 0 场，不允许入场)；输入 off = 该账号不限；留空 = 保持不变。"
  echo "      当前全局 V9: $(wiz_daily_text)"
  lines=$(node core.js wadmin list 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let a=[];try{a=JSON.parse(s)}catch(e){};a.forEach(w=>{let t="跟随全局";if(w.dailyLimitEnabled===true)t="开启 "+w.dailyLimit+" 场";else if(w.dailyLimitEnabled===false)t="不限";else if(Number(w.dailyLimit)>0)t="开启 "+w.dailyLimit+" 场";console.log(String(w.address||"")+"|"+t)})})' 2>/dev/null)
  if [ -z "$lines" ]; then echo "    (还没有账号，先添加账号)"; sleep 1; return; fi
  idx=0
  while IFS='|' read -r addr cur <&3; do
    idx=$((idx + 1))
    echo "    [$idx] ${addr}"
    read -r -p "         每日场次上限 [当前:${cur}] (数字=开启; off=不限; 留空=保持): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
    v="${v// /}"
    [ -n "$v" ] || continue
    if [ "$v" = "off" ] || [ "$v" = "unlimited" ] || [ "$v" = "none" ]; then
      node core.js wadmin limit "$((idx - 1))" off >/dev/null 2>&1 || warn_msg "写入失败"
    elif [[ "$v" =~ ^[0-9]{1,6}$ ]]; then
      node core.js wadmin limit "$((idx - 1))" "$v" >/dev/null 2>&1 || warn_msg "写入失败"
    else
      warn_msg "无效输入(数字 / off)，跳过"
    fi
  done 3<<< "$lines"
  ok_msg "单账号场次限制已更新"
  sleep 1
}


# ---------------- v1.14.0 [11] 代理管理（参照账号管理：查看/添加/编辑/删除/清空/体检/设置） ----------------
wiz_proxy_list() {
  local out
  if out=$(node core.js wadmin proxy-list-text 2>&1); then printf '%s\n' "$out"; else warn_msg "${out:-读取代理列表失败}"; fi
}

wiz_proxy_add() {
  local url typ region name rpc timeout tls sni rot rotd json out
  wiz_header
  echo "    ---- 添加代理 ----"
  echo "      支持 http:// https:// socks5:// socks5h://（可带 user:pass@ 凭据，界面不显示、不写日志）"
  echo "      住宅/机房/移动代理均可用；实际钱包数按【有效代理数 × GAME_WALLETS_PER_PROXY】生成，"
  echo "      每代理安全容量由 PROXY_CAPACITY_C 控制，延迟越低越优先，同地域可绑定对应 RPC。"
  while true; do
    read -r -s -p "    代理 URL (如 http://user:pass@host:port，输入不显示): " url || { echo; die "输入已结束(EOF)，配置向导退出"; }
    echo
    url="${url// /}"
    if [[ "$url" =~ ^[a-zA-Z][a-zA-Z0-9+.-]*://[^[:space:]]+$ ]]; then break; fi
    warn_msg "代理 URL 格式不支持(需包含 scheme://host:port)"
  done
  wiz_ask_str "代理类型 residential/datacenter/mobile/unknown" "unknown"; typ="${REPLY,,}"
  case "$typ" in residential|datacenter|mobile) ;; *) typ="unknown" ;; esac
  wiz_ask_str "地域标记(如 jp/us/hk，留空=自动)" ""; region="${REPLY,,}"; region="${region// /}"
  wiz_ask_str "名称(仅展示用，可留空)" ""; name="$REPLY"
  wiz_ask_str "绑定 RPC 节点 URL(逗号分隔，留空=按地域自动)" ""; rpc="$REPLY"
  wiz_ask_str "单请求超时毫秒(留空=默认)" ""; timeout="$REPLY"
  if [ -n "$timeout" ] && [[ ! "$timeout" =~ ^[0-9]{3,7}$ ]]; then warn_msg "超时毫秒无效，已忽略"; timeout=""; fi
  wiz_ask_bool "跳过 TLS 证书校验?(一般选 n)" "0"; [ "$REPLY" = "1" ] && tls="1" || tls=""
  wiz_ask_str "TLS SNI(可留空)" ""; sni="$REPLY"
  echo "    同代理换 IP 接口: 住宅/移动代理常提供 http://.../rotate 链接，调用一次换一次出口 IP。"
  echo "    （可选；不填也能在 IP 被封时自动切换其他代理。输入不显示）"
  wiz_ask_secret "同代理换 IP URL"; rot="$REPLY"
  wiz_ask_str "换 IP 后等待毫秒(留空=默认)" ""; rotd="$REPLY"
  if [ -n "$rotd" ] && [[ ! "$rotd" =~ ^[0-9]{1,6}$ ]]; then warn_msg "等待毫秒无效，已忽略"; rotd=""; fi
  json=$(P_URL="$url" P_TYPE="$typ" P_REGION="$region" P_NAME="$name" P_RPC="$rpc" P_TIMEOUT="$timeout" P_TLS="$tls" P_SNI="$sni" P_ROT="$rot" P_ROTD="$rotd" node -e '
    const e=process.env, o={url:e.P_URL, type:e.P_TYPE||"unknown"};
    if(e.P_REGION) o.region=e.P_REGION;
    if(e.P_NAME) o.name=String(e.P_NAME).slice(0,40);
    if(e.P_RPC) o.rpcNodes=String(e.P_RPC).split(",").map(s=>s.trim()).filter(Boolean);
    if(e.P_TIMEOUT && Number.isFinite(Number(e.P_TIMEOUT))) o.timeoutMs=Math.floor(Number(e.P_TIMEOUT));
    if(e.P_TLS==="1") o.tlsInsecure=true;
    if(e.P_SNI) o.sni=e.P_SNI;
    if(e.P_ROT) o.rotateUrl=e.P_ROT;
    if(e.P_ROTD && Number.isFinite(Number(e.P_ROTD))) o.rotateDelayMs=Math.floor(Number(e.P_ROTD));
    process.stdout.write(JSON.stringify(o));
  ' 2>/dev/null)
  if [ -z "$json" ]; then warn_msg "代理配置构造失败，未写入"; sleep 1; return; fi
  if out=$(printf '%s' "$json" | node core.js wadmin proxy-add 2>&1); then
    ok_msg "${out:-已添加代理}"
  else
    warn_msg "添加失败: ${out:-未知错误}"
  fi
  sleep 1
}

wiz_proxy_edit() {
  local idx ch val field out
  wiz_header
  echo "    ---- 编辑代理 ----"
  wiz_proxy_list
  wiz_ask_str "要编辑的代理序号(留空取消)" ""; idx="${REPLY// /}"
  [ -n "$idx" ] || { echo "    已取消"; sleep 1; return; }
  if [[ ! "$idx" =~ ^[1-9][0-9]*$ ]]; then warn_msg "序号无效"; sleep 1; return; fi
  echo "      [1] 类型 type (residential/datacenter/mobile/unknown)"
  echo "      [2] 地域 region (如 jp/us/hk；- 清除)"
  echo "      [3] 名称 name (- 清除)"
  echo "      [4] 同代理换 IP URL rotateUrl (留空保持；- 清除；输入不显示)"
  echo "      [5] 换 IP 后等待毫秒 rotateDelayMs (- 清除)"
  echo "      [6] 超时毫秒 timeoutMs (- 清除)"
  echo "      [7] 绑定 RPC 节点 rpcNodes (逗号分隔；- 清除)"
  echo "      [8] 跳过 TLS 证书校验 tlsInsecure (true/false)"
  echo "      [9] TLS SNI (- 清除)"
  echo "      [0] 取消"
  read -r -p "    请选择要修改的字段: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
  case "$ch" in
    1) field="type"; wiz_ask_str "代理类型" "unknown"; val="$REPLY" ;;
    2) field="region"; wiz_ask_str "地域(留空或 - = 清除)" ""; val="$REPLY"; [ "$val" = "-" ] && val="" ;;
    3) field="name"; wiz_ask_str "名称(留空或 - = 清除)" ""; val="$REPLY"; [ "$val" = "-" ] && val="" ;;
    4) field="rotateUrl"
       read -r -s -p "    新 rotateUrl (输入不显示；留空=保持；输入 - =清除): " val || { echo; die "输入已结束(EOF)，配置向导退出"; }
       echo ""
       if [ "$val" = "-" ]; then val=""; elif [ -z "$val" ]; then echo "    已保持原值"; sleep 1; return; fi ;;
    5) field="rotateDelayMs"; wiz_ask_str "换 IP 后等待毫秒(- 清除)" ""; val="$REPLY"; [ "$val" = "-" ] && val="" ;;
    6) field="timeoutMs"; wiz_ask_str "超时毫秒(- 清除)" ""; val="$REPLY"; [ "$val" = "-" ] && val="" ;;
    7) field="rpcNodes"; wiz_ask_str "RPC 节点 URL(逗号分隔；- 清除)" ""; val="$REPLY"; [ "$val" = "-" ] && val="" ;;
    8) field="tlsInsecure"; wiz_ask_bool "跳过 TLS 证书校验?" "0"; [ "$REPLY" = "1" ] && val="true" || val="false" ;;
    9) field="sni"; wiz_ask_str "TLS SNI(留空或 - = 清除)" ""; val="$REPLY"; [ "$val" = "-" ] && val="" ;;
    0|"") return ;;
    *) warn_msg "无效选择"; sleep 1; return ;;
  esac
  if out=$(node core.js wadmin proxy-edit "$idx" "$field" "$val" 2>&1); then ok_msg "$out"; else warn_msg "修改失败: ${out:-未知错误}"; fi
  sleep 1
}

wiz_proxy_delete() {
  local idx out a
  wiz_header
  echo "    ---- 删除代理 ----"
  wiz_proxy_list
  wiz_ask_str "要删除的代理序号(留空取消)" ""; idx="${REPLY// /}"
  [ -n "$idx" ] || { echo "    已取消"; sleep 1; return; }
  wiz_ask_bool "确认删除第 ${idx} 个代理? 不可恢复" "0"
  [ "$REPLY" = "1" ] || { echo "    已取消"; sleep 1; return; }
  if out=$(node core.js wadmin proxy-del "$idx" 2>&1); then ok_msg "已删除代理: ${out:-第 $idx 个}"; else warn_msg "删除失败: ${out:-未知错误}"; fi
  sleep 1
}

wiz_proxy_clear() {
  local out
  wiz_header
  echo "    ---- 清空代理池 ----"
  wiz_ask_bool "确认清空全部代理? 不可恢复(清空后为直连单出口)" "0"
  if [ "$REPLY" != "1" ]; then echo "    已取消"; sleep 1; return; fi
  if out=$(node core.js wadmin proxy-clear 2>&1); then ok_msg "${out:-已清空代理池}"; else warn_msg "清空失败: ${out:-未知错误}"; fi
  sleep 1
}

wiz_proxy_test() {
  local rc
  wiz_header
  echo "    ---- 代理体检与出口 IP ----"
  echo "      逐代理测试 HTTPS 隧道连通、延迟与出口 IP（用于速度优先排序；不打印凭据/换IP地址）。"
  echo ""
  node core.js proxy-test; rc=$?
  if [ "$rc" -ne 0 ]; then warn_msg "有代理不通或全部不可用(退出码 $rc)，请检查代理 URL/网络/超时设置"; else ok_msg "代理体检完成"; fi
  wiz_pause
}

wiz_edit_proxy_pool_settings() {
  local v
  wiz_header
  echo "    ---- 代理池与调度设置 ----"
  echo "      钱包数量 = 有效代理数 × 每代理钱包数(默认1)，储备钱包另计；延迟越低越优先调度，"
  echo "      同地域可绑定对应 RPC，达到容量后按策略排队/拒绝，避免把单代理打爆或触发风控。"
  echo "      [1] 每代理容量 C · [2] 容量时间窗 · [3] 普通冷却 · [4] 封禁冷却"
  echo "      [5] 严格模式 · [6] 回退直连 · [7] 健康检查 · [8] 健康超时"
  echo "      [9] 封禁归因 · [10] 最少钱包数归因 · [11] 钱包切换代理数 · [12] 归因窗口"
  echo "      [13] 绑定记录文件 · [14] 容量策略 · [15] 容量风险确认"
  echo "      （回车逐项修改；每项都有提示。修改后 [0] 返回代理管理）"
  wiz_ask_int "每代理安全容量 C (1~100，每个时间窗最多同时承载几个钱包)" "$WIZ_PROXY_CAPACITY_C" 1 100; WIZ_PROXY_CAPACITY_C="$REPLY"
  wiz_ask_int "容量统计时间窗毫秒 (1000~86400000，默认600000=10分钟)" "$WIZ_PROXY_WINDOW_MS" 1000 86400000; WIZ_PROXY_WINDOW_MS="$REPLY"
  wiz_ask_int "普通冷却毫秒 (0~86400000，默认300000=5分钟)" "$WIZ_PROXY_COOLDOWN_MS" 0 86400000; WIZ_PROXY_COOLDOWN_MS="$REPLY"
  wiz_ask_int "代理被封冷却毫秒 (1000~86400000，默认3600000=1小时)" "$WIZ_PROXY_BAN_COOLDOWN_MS" 1000 86400000; WIZ_PROXY_BAN_COOLDOWN_MS="$REPLY"
  echo "      严格模式: 开=没有可用代理时停止/等待，绝不回退直连；关=允许按下面规则处理(默认关)。"
  wiz_ask_bool "开启严格代理模式(严禁直连)?" "$WIZ_PROXY_STRICT"; WIZ_PROXY_STRICT="$REPLY"
  echo "      回退直连: 开=代理全部不可用时退回本机直连(会暴露真实 IP，默认关，建议保持关)。"
  wiz_ask_bool "允许代理全部不可用时回退直连?(不建议)" "$WIZ_PROXY_FALLBACK_DIRECT"; WIZ_PROXY_FALLBACK_DIRECT="$REPLY"
  echo "      健康检查: 定期探测代理连通与延迟，用于速度优先调度(默认开)。"
  wiz_ask_bool "开启代理健康检查?" "$WIZ_PROXY_HEALTHCHECK"; WIZ_PROXY_HEALTHCHECK="$REPLY"
  wiz_ask_int "代理健康检查超时毫秒 (500~60000)" "$WIZ_PROXY_HEALTH_TIMEOUT_MS" 500 60000; WIZ_PROXY_HEALTH_TIMEOUT_MS="$REPLY"
  echo "      封禁归因: 多钱包共用同一代理时，若达到阈值则整段代理进入封禁冷却(默认开)。"
  wiz_ask_bool "开启 IP/代理封禁归因?" "$WIZ_PROXY_ATTRIBUTION"; WIZ_PROXY_ATTRIBUTION="$REPLY"
  wiz_ask_int "同一代理至少几个钱包异常才判代理被封 (2~100)" "$WIZ_PROXY_BAN_MIN_WALLETS" 2 100; WIZ_PROXY_BAN_MIN_WALLETS="$REPLY"
  wiz_ask_int "同一钱包在几个代理异常才判钱包被封 (2~100)" "$WIZ_PROXY_WALLET_BAN_PROXIES" 2 100; WIZ_PROXY_WALLET_BAN_PROXIES="$REPLY"
  wiz_ask_int "封禁归因统计窗口毫秒 (1000~86400000)" "$WIZ_PROXY_ATTRIBUTION_WINDOW_MS" 1000 86400000; WIZ_PROXY_ATTRIBUTION_WINDOW_MS="$REPLY"
  wiz_ask_str "代理绑定记录文件(相对脚本目录，默认 proxy-bindings.json)" "$WIZ_PROXY_BINDINGS_FILE"; v="${REPLY// /}"; case "$v" in ""|*..*|/*|*\\*) warn_msg "文件名无效，保持原值";; *) WIZ_PROXY_BINDINGS_FILE="$v";; esac
  echo "      容量策略: warn=只告警继续(默认) / throttle=放慢排队 / block=拒绝新绑定。"
  read -r -p "    容量策略 [1=warn 2=throttle 3=block，回车保持]: " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
  case "$v" in 1|warn) WIZ_CAPACITY_POLICY="warn" ;; 2|throttle) WIZ_CAPACITY_POLICY="throttle" ;; 3|block|4) WIZ_CAPACITY_POLICY="block" ;; "") ;; *) warn_msg "无效选择，保持原值" ;; esac
  echo "      容量风险确认: 设为开表示你已了解每代理容量上限与平台风控限制。"
  wiz_ask_bool "确认已了解容量/风控风险?" "$WIZ_CAPACITY_ACK"; WIZ_CAPACITY_ACK="$REPLY"
  ok_msg "代理池设置已更新(尚未保存)"; sleep 1
}

wiz_edit_ip_rotate() {
  local v
  wiz_header
  echo "    ---- 换 IP 设置（IP 被封立即换） ----"
  echo "      检测到 IP/出口被封(HTTP 403/429/451 或出口 IP 变化)时立即换 IP："
  echo "      1) 同代理换 IP: 调用代理的 rotateUrl；2) 切换到其他可用代理；3) 执行 VPN 重拨命令；"
  echo "      4) 都不可用则停用该出口并提示。钱包被封同样会触发换 IP/切换出口。"
  echo "      [1] 启用换IP · [2] 换IP模式 · [3] 出口IP检测URL · [4] 检测/换IP超时"
  echo "      [5] 换IP后等待 · [6] 最小换IP间隔 · [7] 最大尝试次数 · [8] 换后校验出口变化"
  echo "      [9] VPN重拨命令 · [10] VPN命令超时"
  wiz_ask_bool "开启自动换 IP?" "$WIZ_IP_ROTATE_ENABLED"; WIZ_IP_ROTATE_ENABLED="$REPLY"
  echo "      模式: 1 auto=自动按 同代理换IP→切换代理→VPN 顺序 / 2 same=只用同代理换IP / 3 switch=只切换其他代理 / 4 vpn=只执行 VPN 命令"
  read -r -p "    换 IP 模式 [1/2/3/4，回车保持]: " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
  case "$v" in 1|auto) WIZ_IP_ROTATE_MODE="auto" ;; 2|same) WIZ_IP_ROTATE_MODE="same" ;; 3|switch) WIZ_IP_ROTATE_MODE="switch" ;; 4|vpn) WIZ_IP_ROTATE_MODE="vpn" ;; "") ;; *) warn_msg "无效选择，保持原值" ;; esac
  wiz_ask_str "出口 IP 检测 URL" "$WIZ_IP_ROTATE_CHECK_URL"; v="$REPLY"; if [[ "$v" =~ ^https?:// ]]; then WIZ_IP_ROTATE_CHECK_URL="$v"; else warn_msg "URL 需以 http:// 或 https:// 开头，保持原值"; fi
  wiz_ask_int "IP 检测/换 IP 超时毫秒 (500~60000)" "$WIZ_IP_ROTATE_TIMEOUT_MS" 500 60000; WIZ_IP_ROTATE_TIMEOUT_MS="$REPLY"
  wiz_ask_int "换 IP 后等待毫秒 (0~60000)" "$WIZ_IP_ROTATE_DELAY_MS" 0 60000; WIZ_IP_ROTATE_DELAY_MS="$REPLY"
  wiz_ask_int "两次换 IP 最小间隔毫秒 (0~3600000)" "$WIZ_IP_ROTATE_MIN_INTERVAL_MS" 0 3600000; WIZ_IP_ROTATE_MIN_INTERVAL_MS="$REPLY"
  wiz_ask_int "单次封禁最大换 IP 尝试次数 (1~10)" "$WIZ_IP_ROTATE_MAX_ATTEMPTS" 1 10; WIZ_IP_ROTATE_MAX_ATTEMPTS="$REPLY"
  wiz_ask_bool "换 IP 后校验出口 IP 确实变化(推荐开)?" "$WIZ_IP_ROTATE_VERIFY"; WIZ_IP_ROTATE_VERIFY="$REPLY"
  echo "      VPN 重拨命令: 例如路由器/系统 VPN 的断开重连命令；留空=未配置。当前: $(wiz_vpn_text)"
  echo "      命令可能含密码，输入不显示；留空=保持，输入 - =清除。"
  read -r -s -p "    VPN 重拨命令 (输入不显示): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
  echo ""
  if [ "$v" = "-" ]; then WIZ_VPN_ROTATE_COMMAND=""; elif [ -n "$v" ]; then WIZ_VPN_ROTATE_COMMAND="$v"; fi
  wiz_ask_int "VPN 重拨命令超时毫秒 (1000~600000)" "$WIZ_VPN_ROTATE_TIMEOUT_MS" 1000 600000; WIZ_VPN_ROTATE_TIMEOUT_MS="$REPLY"
  ok_msg "换 IP 设置已更新(尚未保存)"; sleep 1
}

wiz_edit_rpc_region_map() {
  local v norm
  wiz_header
  echo "    ---- RPC 地域映射（RPC 与代理配合提速） ----"
  echo "      把离代理地域近的 RPC 节点标上地域，调度时同地域代理优先走对应 RPC，降低延迟。"
  echo "      格式: URL=region，多个用英文逗号分隔；例: https://bsc-dataseed.binance.org=jp,https://rpc.ankr.com/bsc=us"
  echo "      当前: $(wiz_rpc_map_text)"
  echo "      留空=保持不变；输入 - =清空映射（所有 RPC 按实测延迟自动排序）。"
  wiz_ask_str "RPC 地域映射" ""; v="$REPLY"
  [ -n "$v" ] || { echo "    已保持"; sleep 1; return; }
  if [ "$v" = "-" ]; then WIZ_RPC_REGION_MAP="{}"; ok_msg "已清空 RPC 地域映射(尚未保存)"; sleep 1; return; fi
  norm=$(RPC_RAW="$v" node -e '
    const raw=String(process.env.RPC_RAW||"").trim(), out={};
    for (const part of raw.split(",")) {
      const s=part.trim(); if(!s) continue;
      const i=s.indexOf("="); if(i<=0) process.exit(2);
      const u=s.slice(0,i).trim(), r=s.slice(i+1).trim().toLowerCase();
      if(!/^https?:\/\/\S+/i.test(u) || !/^[a-z0-9_-]{1,20}$/.test(r)) process.exit(2);
      out[u]=r;
    }
    if(!Object.keys(out).length) process.exit(2);
    process.stdout.write(JSON.stringify(out));
  ' 2>/dev/null) || { warn_msg "格式错误：每个条目需为 http(s)://RPC=region，用英文逗号分隔"; sleep 1; return; }
  WIZ_RPC_REGION_MAP="$norm"; ok_msg "已更新 RPC 地域映射(尚未保存)"; sleep 1
}

wiz_menu_proxy() {
  local ch
  while true; do
    wiz_header
    echo "    ---- 代理管理 ----"
    echo "      有效代理: $(wiz_proxy_count) 个 · 换IP: $(wiz_ip_rotate_text)"
    echo "      [1] 查看代理列表     显示类型/地域/绑定RPC/同代理换IP/超时（凭据隐藏）"
    echo "      [2] 添加代理         引导填写 URL、类型、地域、RPC、换IP接口等"
    echo "      [3] 编辑代理         按序号修改单个代理字段"
    echo "      [4] 删除代理         按序号删除"
    echo "      [5] 清空代理池"
    echo "      [6] 代理体检与出口IP 测试连通/延迟/出口IP，结果用于速度优先调度"
    echo "      [7] 代理池设置       $(wiz_proxy_pool_settings_text)"
    echo "      [8] 换 IP 设置       $(wiz_ip_rotate_text)"
    echo "      [9] RPC 地域映射     $(wiz_rpc_map_text)"
    echo "      [0] 返回"
    read -r -p "    请选择: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$ch" in
      1) wiz_header; echo "    ---- 代理列表 ----"; wiz_proxy_list; wiz_pause ;;
      2) wiz_proxy_add ;;
      3) wiz_proxy_edit ;;
      4) wiz_proxy_delete ;;
      5) wiz_proxy_clear ;;
      6) wiz_proxy_test ;;
      7) wiz_edit_proxy_pool_settings ;;
      8) wiz_edit_ip_rotate ;;
      9) wiz_edit_rpc_region_map ;;
      0) return ;;
    esac
  done
}

# ---------------- v1.14.0 [12] 矿机与钱包守护 ----------------
wiz_edit_guard_settings() {
  wiz_header
  echo "    ---- 矿机与钱包守护设置 ----"
  echo "      储备钱包: 自动生成并保持固定数量(默认1000)，暂不调用、不注资；在岗钱包被封/删除时按需启用并补足。"
  echo "      每日限制: 达到官方每日限制(不仅是封号)也标记该钱包一天，次日 UTC+8 自动取消。"
  echo "      安全删除: 仅删除【链上确认无矿机、无任何币、已无法参加游戏】的生成钱包；列表/储备/列表资金账户永不删除。"
  echo "      隔日补转出: 当天未转出的钱包次日空闲时补转出，与转入互斥，避免转入后又立刻被转走。"
  wiz_ask_bool "达到官方每日限制时标记钱包(次日自动取消)?" "$WIZ_WALLET_DAILY_LIMIT_MARK"; WIZ_WALLET_DAILY_LIMIT_MARK="$REPLY"
  wiz_ask_int "每日限制标记最长有效毫秒 (0=到当天 UTC+8 24:00；最大86400000)" "$WIZ_WALLET_DAILY_LIMIT_TTL_MS" 0 86400000; WIZ_WALLET_DAILY_LIMIT_TTL_MS="$REPLY"
  wiz_ask_int "储备钱包数量 (0~5000，默认1000；只储备不调用)" "$WIZ_WALLET_RESERVE_COUNT" 0 5000; WIZ_WALLET_RESERVE_COUNT="$REPLY"
  wiz_ask_bool "储备被消耗后自动补足保持稳定?" "$WIZ_WALLET_RESERVE_REFILL"; WIZ_WALLET_RESERVE_REFILL="$REPLY"
  wiz_ask_bool "自动安全清理不可用钱包?" "$WIZ_WALLET_AUTO_DELETE"; WIZ_WALLET_AUTO_DELETE="$REPLY"
  wiz_ask_int "安全清理周期毫秒 (5000~86400000)" "$WIZ_WALLET_CLEANUP_MS" 5000 86400000; WIZ_WALLET_CLEANUP_MS="$REPLY"
  wiz_ask_int "启动后首次安全清理延迟毫秒 (0~86400000)" "$WIZ_WALLET_CLEANUP_INITIAL_DELAY_MS" 0 86400000; WIZ_WALLET_CLEANUP_INITIAL_DELAY_MS="$REPLY"
  wiz_ask_bool "隔日未转出在空闲时自动补转出?" "$WIZ_SWEEP_IDLE_RETRY"; WIZ_SWEEP_IDLE_RETRY="$REPLY"
  wiz_ask_int "补转出重试间隔毫秒 (1000~3600000)" "$WIZ_SWEEP_RETRY_MS" 1000 3600000; WIZ_SWEEP_RETRY_MS="$REPLY"
  wiz_ask_int "转入/转出互斥等待超时毫秒 (5000~3600000)" "$WIZ_TRANSFER_BUSY_TIMEOUT_MS" 5000 3600000; WIZ_TRANSFER_BUSY_TIMEOUT_MS="$REPLY"
  wiz_ask_bool "开启矿机扫描与保护(子母币矿机都扫描，保护期内严禁删号)?" "$WIZ_MINER_TRACK"; WIZ_MINER_TRACK="$REPLY"
  wiz_ask_int "自动矿机扫描间隔毫秒 (10000~86400000)" "$WIZ_MINER_SCAN_MS" 10000 86400000; WIZ_MINER_SCAN_MS="$REPLY"
  wiz_ask_int "矿机扫描并发数 (1~32)" "$WIZ_MINER_SCAN_CONCURRENCY" 1 32; WIZ_MINER_SCAN_CONCURRENCY="$REPLY"
  wiz_ask_int "矿机释放保护天数 (1~365，默认100)" "$WIZ_MINER_RELEASE_DAYS" 1 365; WIZ_MINER_RELEASE_DAYS="$REPLY"
  wiz_ask_int "撤仓最小成交滑点容忍 bps (0~5000，默认200=2%)" "$WIZ_MINER_WITHDRAW_SLIPPAGE_BPS" 0 5000; WIZ_MINER_WITHDRAW_SLIPPAGE_BPS="$REPLY"
  ok_msg "矿机与钱包守护设置已更新(尚未保存)"; sleep 1
}

wiz_miners_scan() {
  local rc
  wiz_header
  echo "    ---- 扫描全部游戏钱包矿机 ----"
  echo "      同时检查 V9 母币与 FStar 子币的矿机仓位/游戏锁仓/旧版矿机，并写入保护期(结束前严禁删除)。"
  echo ""
  node core.js miners scan; rc=$?
  if [ "$rc" -ne 0 ]; then warn_msg "矿机扫描失败(退出码 $rc)"; else ok_msg "矿机扫描完成"; fi
  wiz_pause
}

wiz_miners_select() {
  local action="$1" sel dry out rc
  local -a cmd
  wiz_header
  if [ "$action" = "withdraw" ]; then
    echo "    ---- 选择账号提前撤仓 ----"
    echo "      提前撤回所选游戏钱包的矿机仓位（V9/FStar 母币子币矿机/游戏锁仓/旧版矿机）。"
    echo "      撤仓后链上仓位关闭；在矿机释放期结束前该账号仍受保护、严禁删除。"
    echo "      列表账号/资金账户只出资、不参与，不会出现在可选列表里。"
  else
    echo "    ---- 选择账号转出 ----"
    echo "      将所选游戏钱包的可用资产转回各自的列表账户(先代币后 BNB，预留 gas)。"
    echo "      转出规则与每日归集一致，且与转入互斥；列表/资金账户永不被转出。"
  fi
  echo "      可多选（如 1,3）、全选（all）或留空取消。"
  echo ""
  node core.js miners list || { warn_msg "读取账号列表失败"; sleep 2; return; }
  echo ""
  read -r -p "    请选择账号编号 (如 1,3 或 all；留空取消): " sel || { echo; die "输入已结束(EOF)，配置向导退出"; }
  sel="${sel// /}"
  [ -n "$sel" ] || { echo "    已取消"; sleep 1; return; }
  if [[ ! "$sel" =~ ^(all|\*|[0-9]+(,[0-9]+)*)$ ]]; then warn_msg "选择格式无效(例: 1,3 或 all)"; sleep 1; return; fi
  cmd=(node core.js miners "$action" --select "$sel")
  if [ "$action" = "withdraw" ]; then
    wiz_ask_bool "只演练不发送交易(dry-run)?" "0"
    [ "$REPLY" = "1" ] && cmd+=("--dry-run") && dry="1" || dry="0"
    if [ "$dry" = "1" ]; then
      wiz_ask_bool "确认执行撤仓演练(不发交易)?" "1"
    else
      wiz_ask_bool "确认对所选账号真实发送提前撤仓交易? 不可撤销" "0"
    fi
  else
    wiz_ask_bool "确认对所选账号执行转出交易? 请先确认没有正在进行的转入" "0"
  fi
  [ "$REPLY" = "1" ] || { echo "    已取消"; sleep 1; return; }
  echo "    正在执行，请稍候..."
  out=$("${cmd[@]}" 2>&1); rc=$?
  [ -n "$out" ] && printf '%s\n' "$out"
  if [ "$rc" -ne 0 ]; then warn_msg "执行未完全成功(退出码 $rc)，请查看上方日志"; else ok_msg "执行完成"; fi
  wiz_pause
}

wiz_cleanup_wallets() {
  local rc
  wiz_header
  echo "    ---- 安全清理不可用生成钱包 ----"
  echo "      每个钱包删除前都会链上核实: 无任何矿机仓位(子母币+旧矿机/游戏锁仓)、无任何代币/BNB 余额、"
  echo "      且已无法参加游戏(隔离/受限/失效)；列表资金账户、储备账号、矿机保护期内账号永不删除。"
  echo "      写入日志 alerts.jsonl 留痕。先执行预览(--dry-run)，不会删除任何账号。"
  echo ""
  node core.js cleanup --dry-run; rc=$?
  if [ "$rc" -ne 0 ]; then warn_msg "预览失败(退出码 $rc)"; wiz_pause; return; fi
  wiz_ask_bool "确认执行真实安全清理?(只删除链上核实通过的不可用钱包)" "0"
  if [ "$REPLY" != "1" ]; then echo "    已取消（未删除任何账号）"; sleep 1; return; fi
  echo "    正在执行安全清理..."
  node core.js cleanup; rc=$?
  if [ "$rc" -ne 0 ]; then warn_msg "安全清理未完全成功(退出码 $rc)，请查看上方日志"; else ok_msg "安全清理完成"; fi
  wiz_pause
}

wiz_menu_miners() {
  local ch
  while true; do
    wiz_header
    echo "    ---- 矿机与钱包守护 ----"
    echo "      当前: $(wiz_guard_text)"
    echo "      说明: 游戏钱包入场；子母币矿机都会扫描，有矿机/保护期内账号严禁删除；可提前撤仓或按账号转出。"
    echo "      [1] 扫描全部游戏钱包矿机   (V9 母币 + FStar 子币，写入保护期)"
    echo "      [2] 选择账号提前撤仓       (可多选/全选，可选择先演练)"
    echo "      [3] 选择账号转出资金       (转回列表账户；与转入互斥)"
    echo "      [4] 安全清理不可用生成钱包 (先预览；链上无矿机/无币/不可参加才删)"
    echo "      [5] 矿机与钱包守护设置     (储备/每日限制/安全删除/补转出/矿机保护)"
    echo "      [0] 返回"
    read -r -p "    请选择: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$ch" in
      1) wiz_miners_scan ;;
      2) wiz_miners_select withdraw ;;
      3) wiz_miners_select sweep ;;
      4) wiz_cleanup_wallets ;;
      5) wiz_edit_guard_settings ;;
      0) return ;;
    esac
  done
}

wiz_defaults() {
  local a
  wiz_header
  read -r -p "    恢复全部设置为默认值? (账号与 Token 不受影响) (y/N): " a || { echo; die "输入已结束(EOF)，配置向导退出"; }
  case "$a" in
    [Yy]*)
      WIZ_ROOMS="0,1,2,3"; WIZ_MIN="0"; WIZ_MAX="220"; WIZ_DELAY="0"
      WIZ_GAS_MODE="fixed"; WIZ_GAS_FIXED="0.05"; WIZ_GAS_MAX="10"; WIZ_GAS_MULT="1.25"
      WIZ_CLAIM="20"; WIZ_BNB="0.005"
      WIZ_MINER="0"; WIZ_MINER_USD="100"; WIZ_MINER_MODE="old"; WIZ_CLAIM_WIN="1"
      WIZ_FLEX="0"
      WIZ_BUY_ON="0"; WIZ_BUY_MAX_PRICE=""; WIZ_BUY_MAX_TOTAL=""
      WIZ_SELL_ON="0"; WIZ_SELL_MODE="fixed"; WIZ_SELL_PRICE=""; WIZ_SELL_AMOUNT=""
      WIZ_APPROVE_MODE="infinite"; WIZ_APPROVE_ROUNDS="1"; WIZ_APPROVE_USD=""; WIZ_FSTAR_WEB_ROUNDS="10"
      WIZ_WEB_SYNC="0"; WIZ_WEB_FUNDS="0"
      WIZ_DAILY_LIMIT_ON="0"; WIZ_DAILY_LIMIT="0"
      WIZ_FSTAR_DAILY_LIMIT_ON="0"; WIZ_FSTAR_DAILY_ENTRY_LIMIT="0"
      WIZ_BROWSER_AUTO="1"; WIZ_BROWSER_AUTO_INSTALL="1"; WIZ_BROWSER_HEADLESS="1"
      WIZ_BROWSER_PATH=""; WIZ_BROWSER_PROXY=""; WIZ_BROWSER_ENV_VARY="1"; WIZ_BROWSER_STAGGER_MS="1200"
      WIZ_EXTENSION_MODE="auto"; WIZ_EXTENSION_DIR=""
      WIZ_CAPTCHA_AUTO="1"; WIZ_CAPTCHA_MAX_ATTEMPTS="3"; WIZ_CAPTCHA_PAUSE_MS="300000"
      WIZ_FSTAR_ENABLED="1"; WIZ_FSTAR_ROOMS="0,1,2"
      WIZ_GAME_URL=""; WIZ_SITE_DISCOVERY="1"
      WIZ_PROXY_CAPACITY_C="6"; WIZ_PROXY_WINDOW_MS="600000"; WIZ_PROXY_COOLDOWN_MS="300000"; WIZ_PROXY_BAN_COOLDOWN_MS="3600000"
      WIZ_PROXY_STRICT="0"; WIZ_PROXY_FALLBACK_DIRECT="0"; WIZ_PROXY_HEALTHCHECK="1"; WIZ_PROXY_HEALTH_TIMEOUT_MS="8000"
      WIZ_PROXY_ATTRIBUTION="1"; WIZ_PROXY_BAN_MIN_WALLETS="2"; WIZ_PROXY_WALLET_BAN_PROXIES="2"; WIZ_PROXY_ATTRIBUTION_WINDOW_MS="900000"
      WIZ_PROXY_BINDINGS_FILE="proxy-bindings.json"; WIZ_CAPACITY_POLICY="warn"; WIZ_CAPACITY_ACK="0"; WIZ_RPC_REGION_MAP="{}"
      WIZ_IP_ROTATE_ENABLED="1"; WIZ_IP_ROTATE_MODE="auto"; WIZ_IP_ROTATE_CHECK_URL="https://api.ipify.org?format=json"
      WIZ_IP_ROTATE_TIMEOUT_MS="8000"; WIZ_IP_ROTATE_DELAY_MS="1500"; WIZ_IP_ROTATE_MIN_INTERVAL_MS="30000"; WIZ_IP_ROTATE_MAX_ATTEMPTS="2"; WIZ_IP_ROTATE_VERIFY="1"
      WIZ_VPN_ROTATE_COMMAND=""; WIZ_VPN_ROTATE_TIMEOUT_MS="30000"
      WIZ_WALLET_DAILY_LIMIT_MARK="1"; WIZ_WALLET_DAILY_LIMIT_TTL_MS="0"; WIZ_WALLET_RESERVE_COUNT="1000"; WIZ_WALLET_RESERVE_REFILL="1"
      WIZ_WALLET_AUTO_DELETE="1"; WIZ_WALLET_CLEANUP_MS="600000"; WIZ_WALLET_CLEANUP_INITIAL_DELAY_MS="60000"
      WIZ_SWEEP_IDLE_RETRY="1"; WIZ_SWEEP_RETRY_MS="60000"; WIZ_TRANSFER_BUSY_TIMEOUT_MS="120000"
      WIZ_MINER_TRACK="1"; WIZ_MINER_SCAN_MS="900000"; WIZ_MINER_SCAN_CONCURRENCY="4"; WIZ_MINER_RELEASE_DAYS="100"; WIZ_MINER_WITHDRAW_SLIPPAGE_BPS="200"
      WIZ_TOKEN_ACTION="keep"; WIZ_UPDATE_TOKEN=""
      ok_msg "已恢复默认(尚未保存)" ;;
    *) echo "    已取消" ;;
  esac
  sleep 1
}

# ---- 保存 ----
wiz_commit() {
  local ov a tok
  if [ -z "$WIZ_ROOMS" ]; then warn_msg "至少要选一个房间"; sleep 1; return 1; fi
  # 配置里手写成 30.5 时 [ -ge ] 会报 integer expression expected，先截断成整数
  if [ "${WIZ_MIN%%.*}" -ge "${WIZ_MAX%%.*}" ]; then warn_msg "抢位下限必须小于上限"; sleep 1; return 1; fi

  WIZ_ROOMS="$WIZ_ROOMS" WIZ_MIN="$WIZ_MIN" WIZ_MAX="$WIZ_MAX" WIZ_DELAY="$WIZ_DELAY" \
  WIZ_GAS_MODE="$WIZ_GAS_MODE" WIZ_GAS_FIXED="$WIZ_GAS_FIXED" WIZ_GAS_MAX="$WIZ_GAS_MAX" \
  WIZ_GAS_MULT="$WIZ_GAS_MULT" WIZ_CLAIM="$WIZ_CLAIM" WIZ_BNB="$WIZ_BNB" \
  WIZ_MINER="$WIZ_MINER" WIZ_MINER_USD="$WIZ_MINER_USD" WIZ_MINER_MODE="$WIZ_MINER_MODE" WIZ_CLAIM_WIN="$WIZ_CLAIM_WIN" \
  WIZ_FLEX="$WIZ_FLEX" \
  WIZ_BUY_ON="$WIZ_BUY_ON" WIZ_BUY_MAX_PRICE="$WIZ_BUY_MAX_PRICE" WIZ_BUY_MAX_TOTAL="$WIZ_BUY_MAX_TOTAL" \
  WIZ_SELL_ON="$WIZ_SELL_ON" WIZ_SELL_MODE="$WIZ_SELL_MODE" WIZ_SELL_PRICE="$WIZ_SELL_PRICE" WIZ_SELL_AMOUNT="$WIZ_SELL_AMOUNT" \
  WIZ_APPROVE_MODE="$WIZ_APPROVE_MODE" WIZ_APPROVE_ROUNDS="$WIZ_APPROVE_ROUNDS" WIZ_APPROVE_USD="$WIZ_APPROVE_USD" \
  WIZ_FSTAR_WEB_ROUNDS="$WIZ_FSTAR_WEB_ROUNDS" \
  WIZ_AUTO_UPDATE="$WIZ_AUTO_UPDATE" \
  WIZ_WEB_SYNC="$WIZ_WEB_SYNC" WIZ_WEB_FUNDS="$WIZ_WEB_FUNDS" \
  WIZ_DAILY_LIMIT_ON="$WIZ_DAILY_LIMIT_ON" WIZ_DAILY_LIMIT="$WIZ_DAILY_LIMIT" \
  WIZ_FSTAR_DAILY_LIMIT_ON="$WIZ_FSTAR_DAILY_LIMIT_ON" WIZ_FSTAR_DAILY_ENTRY_LIMIT="$WIZ_FSTAR_DAILY_ENTRY_LIMIT" \
  WIZ_BROWSER_AUTO="$WIZ_BROWSER_AUTO" WIZ_BROWSER_AUTO_INSTALL="$WIZ_BROWSER_AUTO_INSTALL" \
  WIZ_BROWSER_HEADLESS="$WIZ_BROWSER_HEADLESS" WIZ_BROWSER_PATH="$WIZ_BROWSER_PATH" \
  WIZ_BROWSER_PROXY="$WIZ_BROWSER_PROXY" WIZ_BROWSER_ENV_VARY="$WIZ_BROWSER_ENV_VARY" \
  WIZ_BROWSER_STAGGER_MS="$WIZ_BROWSER_STAGGER_MS" WIZ_EXTENSION_MODE="$WIZ_EXTENSION_MODE" \
  WIZ_EXTENSION_DIR="$WIZ_EXTENSION_DIR" \
  WIZ_CAPTCHA_AUTO="$WIZ_CAPTCHA_AUTO" WIZ_CAPTCHA_MAX_ATTEMPTS="$WIZ_CAPTCHA_MAX_ATTEMPTS" WIZ_CAPTCHA_PAUSE_MS="$WIZ_CAPTCHA_PAUSE_MS" \
  WIZ_FSTAR_ENABLED="$WIZ_FSTAR_ENABLED" WIZ_FSTAR_ROOMS="$WIZ_FSTAR_ROOMS" \
  WIZ_GAME_URL="$WIZ_GAME_URL" WIZ_SITE_DISCOVERY="$WIZ_SITE_DISCOVERY" \
  WIZ_PROXY_CAPACITY_C="$WIZ_PROXY_CAPACITY_C" WIZ_PROXY_WINDOW_MS="$WIZ_PROXY_WINDOW_MS" \
  WIZ_PROXY_COOLDOWN_MS="$WIZ_PROXY_COOLDOWN_MS" WIZ_PROXY_BAN_COOLDOWN_MS="$WIZ_PROXY_BAN_COOLDOWN_MS" \
  WIZ_PROXY_STRICT="$WIZ_PROXY_STRICT" WIZ_PROXY_FALLBACK_DIRECT="$WIZ_PROXY_FALLBACK_DIRECT" \
  WIZ_PROXY_HEALTHCHECK="$WIZ_PROXY_HEALTHCHECK" WIZ_PROXY_HEALTH_TIMEOUT_MS="$WIZ_PROXY_HEALTH_TIMEOUT_MS" \
  WIZ_PROXY_ATTRIBUTION="$WIZ_PROXY_ATTRIBUTION" WIZ_PROXY_BAN_MIN_WALLETS="$WIZ_PROXY_BAN_MIN_WALLETS" \
  WIZ_PROXY_WALLET_BAN_PROXIES="$WIZ_PROXY_WALLET_BAN_PROXIES" WIZ_PROXY_ATTRIBUTION_WINDOW_MS="$WIZ_PROXY_ATTRIBUTION_WINDOW_MS" \
  WIZ_PROXY_BINDINGS_FILE="$WIZ_PROXY_BINDINGS_FILE" WIZ_CAPACITY_POLICY="$WIZ_CAPACITY_POLICY" WIZ_CAPACITY_ACK="$WIZ_CAPACITY_ACK" \
  WIZ_RPC_REGION_MAP="$WIZ_RPC_REGION_MAP" \
  WIZ_IP_ROTATE_ENABLED="$WIZ_IP_ROTATE_ENABLED" WIZ_IP_ROTATE_MODE="$WIZ_IP_ROTATE_MODE" \
  WIZ_IP_ROTATE_CHECK_URL="$WIZ_IP_ROTATE_CHECK_URL" WIZ_IP_ROTATE_TIMEOUT_MS="$WIZ_IP_ROTATE_TIMEOUT_MS" \
  WIZ_IP_ROTATE_DELAY_MS="$WIZ_IP_ROTATE_DELAY_MS" WIZ_IP_ROTATE_MIN_INTERVAL_MS="$WIZ_IP_ROTATE_MIN_INTERVAL_MS" \
  WIZ_IP_ROTATE_MAX_ATTEMPTS="$WIZ_IP_ROTATE_MAX_ATTEMPTS" WIZ_IP_ROTATE_VERIFY="$WIZ_IP_ROTATE_VERIFY" \
  WIZ_VPN_ROTATE_COMMAND="$WIZ_VPN_ROTATE_COMMAND" WIZ_VPN_ROTATE_TIMEOUT_MS="$WIZ_VPN_ROTATE_TIMEOUT_MS" \
  WIZ_WALLET_DAILY_LIMIT_MARK="$WIZ_WALLET_DAILY_LIMIT_MARK" WIZ_WALLET_DAILY_LIMIT_TTL_MS="$WIZ_WALLET_DAILY_LIMIT_TTL_MS" \
  WIZ_WALLET_RESERVE_COUNT="$WIZ_WALLET_RESERVE_COUNT" WIZ_WALLET_RESERVE_REFILL="$WIZ_WALLET_RESERVE_REFILL" \
  WIZ_WALLET_AUTO_DELETE="$WIZ_WALLET_AUTO_DELETE" WIZ_WALLET_CLEANUP_MS="$WIZ_WALLET_CLEANUP_MS" \
  WIZ_WALLET_CLEANUP_INITIAL_DELAY_MS="$WIZ_WALLET_CLEANUP_INITIAL_DELAY_MS" \
  WIZ_SWEEP_IDLE_RETRY="$WIZ_SWEEP_IDLE_RETRY" WIZ_SWEEP_RETRY_MS="$WIZ_SWEEP_RETRY_MS" WIZ_TRANSFER_BUSY_TIMEOUT_MS="$WIZ_TRANSFER_BUSY_TIMEOUT_MS" \
  WIZ_MINER_TRACK="$WIZ_MINER_TRACK" WIZ_MINER_SCAN_MS="$WIZ_MINER_SCAN_MS" WIZ_MINER_SCAN_CONCURRENCY="$WIZ_MINER_SCAN_CONCURRENCY" \
  WIZ_MINER_RELEASE_DAYS="$WIZ_MINER_RELEASE_DAYS" WIZ_MINER_WITHDRAW_SLIPPAGE_BPS="$WIZ_MINER_WITHDRAW_SLIPPAGE_BPS" \
  node -e '
    const fs = require("fs");
    let c = {};
    try { c = JSON.parse(fs.readFileSync("config.json","utf8").replace(/^\uFEFF/,"")); } catch(e) {}
    if (!c || typeof c !== "object" || Array.isArray(c)) c = {};
    const e = process.env;
    const wizInt = (v, d, lo, hi) => {
      const n = Math.floor(Number(v));
      if (!Number.isFinite(n)) return d;
      if (n < lo) return lo;
      if (n > hi) return hi;
      return n;
    };
    c.ROOMS = String(e.WIZ_ROOMS || "0,1,2,3").split(",").map(s=>Number(s.trim())).filter(n=>!isNaN(n));
    c.SNIPE_MIN_COUNT = Number(e.WIZ_MIN);
    c.SNIPE_MAX_COUNT = Number(e.WIZ_MAX);
    c.SNIPE_DELAY_MS  = Number(e.WIZ_DELAY);
    c.CLAIM_INTERVAL_MS = Number(e.WIZ_CLAIM) * 1000;
    c.MIN_BNB_GAS = Number(e.WIZ_BNB);
    c.GAS_MAX_GWEI = Number(e.WIZ_GAS_MAX);
    c.GAS_MULT = Number(e.WIZ_GAS_MULT);
    if (e.WIZ_GAS_MODE === "fixed") c.GAS_GWEI = Number(e.WIZ_GAS_FIXED);
    else c.GAS_GWEI = null;
    c.MINER_ENABLED = String(e.WIZ_MINER) === "1";
    c.MINER_USD = Number(e.WIZ_MINER_USD);
    c.MINER_MODE = String(e.WIZ_MINER_MODE || "old");
    c.CLAIM_WIN = String(e.WIZ_CLAIM_WIN) === "1";
    c.FLEX_DECISION = String(e.WIZ_FLEX) === "1";
    // 界面上只有一个"灵活资金决策"总开关，保存时同步两个子项，避免 config 里旧的 false 把总开关顶掉
    c.FLEX_GAS_POOLING = c.FLEX_DECISION;
    c.FLEX_FUND_AGGREGATION = c.FLEX_DECISION;
    // v1.7.1: 自动更新开关与 token 解绑 —— 公开仓库没有 token 也照样能检查更新
    c.AUTO_UPDATE = String(e.WIZ_AUTO_UPDATE) === "1";
    c.WEB_AUTO_SYNC = String(e.WIZ_WEB_SYNC) === "1";
    c.WEB_SYNC_ALLOW_FUNDS_KEYS = String(e.WIZ_WEB_FUNDS) === "1";
    // FTS 自动买卖: 开关默认关；阈值只在用户填了才写入(不设默认值)
    c.TRADE_BUY_ENABLED = String(e.WIZ_BUY_ON) === "1";
    if (String(e.WIZ_BUY_MAX_PRICE || "").trim() !== "") c.TRADE_BUY_MAX_PRICE = Number(e.WIZ_BUY_MAX_PRICE);
    else delete c.TRADE_BUY_MAX_PRICE;
    if (String(e.WIZ_BUY_MAX_TOTAL || "").trim() !== "") c.TRADE_BUY_MAX_TOTAL = Number(e.WIZ_BUY_MAX_TOTAL);
    else delete c.TRADE_BUY_MAX_TOTAL;
    c.TRADE_SELL_ENABLED = String(e.WIZ_SELL_ON) === "1";
    c.TRADE_SELL_MODE = String(e.WIZ_SELL_MODE || "fixed");
    if (String(e.WIZ_SELL_PRICE || "").trim() !== "") c.TRADE_SELL_PRICE = Number(e.WIZ_SELL_PRICE);
    else delete c.TRADE_SELL_PRICE;
    if (String(e.WIZ_SELL_AMOUNT || "").trim() !== "") c.TRADE_SELL_AMOUNT = Number(e.WIZ_SELL_AMOUNT);
    else delete c.TRADE_SELL_AMOUNT;
    // 授权额度 v1.11.0: infinite(默认, 有无限给无限) / webpage(跟随官网) / rounds / usd(旧版有限额度)
    const am = ["infinite","webpage","rounds","usd"].indexOf(String(e.WIZ_APPROVE_MODE || "").toLowerCase()) >= 0
      ? String(e.WIZ_APPROVE_MODE).toLowerCase() : "infinite";
    c.APPROVE_MODE = am;
    c.FSTAR_APPROVE_WEB_ROUNDS = wizInt(e.WIZ_FSTAR_WEB_ROUNDS, 10, 1, 100);
    if (am === "rounds") {
      c.APPROVE_ROUNDS = wizInt(e.WIZ_APPROVE_ROUNDS, 1, 1, 100);
      delete c.APPROVE_USD;
    } else if (am === "usd") {
      const u = Number(String(e.WIZ_APPROVE_USD || "1").trim() || 1);
      c.APPROVE_USD = (Number.isFinite(u) && u > 0 && u < 1e21) ? u : 1;
      delete c.APPROVE_ROUNDS;
    } else {
      delete c.APPROVE_USD; delete c.APPROVE_ROUNDS;
    }
    // 每日场次 v1.11.0: ENABLED=false 才是不限；ENABLED=true 时数值 0 就合法(就是 0 场)
    c.DAILY_ENTRY_LIMIT_ENABLED = String(e.WIZ_DAILY_LIMIT_ON) === "1";
    c.DAILY_ENTRY_LIMIT = wizInt(e.WIZ_DAILY_LIMIT, 0, 0, 1000000);
    c.FSTAR_DAILY_ENTRY_LIMIT_ENABLED = String(e.WIZ_FSTAR_DAILY_LIMIT_ON) === "1";
    c.FSTAR_DAILY_ENTRY_LIMIT = wizInt(e.WIZ_FSTAR_DAILY_ENTRY_LIMIT, 0, 0, 1000000);
    // 浏览器 / 扩展
    c.BROWSER_AUTO = String(e.WIZ_BROWSER_AUTO) === "1";
    c.BROWSER_AUTO_INSTALL = String(e.WIZ_BROWSER_AUTO_INSTALL) === "1";
    c.BROWSER_HEADLESS = String(e.WIZ_BROWSER_HEADLESS) === "1";
    c.BROWSER_PATH = String(e.WIZ_BROWSER_PATH || "").trim();
    c.BROWSER_PROXY = String(e.WIZ_BROWSER_PROXY || "").trim();
    c.BROWSER_ENV_VARY = String(e.WIZ_BROWSER_ENV_VARY) === "1";
    c.BROWSER_STAGGER_MS = wizInt(e.WIZ_BROWSER_STAGGER_MS, 1200, 0, 30000);
    c.EXTENSION_MODE = ["auto","on","off"].indexOf(String(e.WIZ_EXTENSION_MODE)) >= 0 ? String(e.WIZ_EXTENSION_MODE) : "auto";
    c.EXTENSION_DIR = String(e.WIZ_EXTENSION_DIR || "").trim();
    // 验证码 v1.11.0: 只有一个开关 CAPTCHA_AUTO_SOLVE；求解器由脚本自动安装/调用。清掉旧的手动/命令/外部字段
    c.CAPTCHA_AUTO_SOLVE = String(e.WIZ_CAPTCHA_AUTO) === "1";
    c.CAPTCHA_MAX_ATTEMPTS = wizInt(e.WIZ_CAPTCHA_MAX_ATTEMPTS, 3, 1, 10);
    c.CAPTCHA_PAUSE_MS = wizInt(e.WIZ_CAPTCHA_PAUSE_MS, 300000, 1000, Number.MAX_SAFE_INTEGER);
    for (const k of ["CAPTCHA_MODE","CAPTCHA_COMMAND","CAPTCHA_EXTERNAL_URL","CAPTCHA_EXTERNAL_KEY_ENV","CAPTCHA_MANUAL_TIMEOUT_MS","CAPTCHA_API_KEY"]) delete c[k];
    // 网站 v1.11.0: 只存 GAME_URL(主域名或域名下任意网页)；市场页跟随同源；子母币合约/许可 API 启动时自动探测
    const gameUrl = String(e.WIZ_GAME_URL || "").trim() || "https://fatris.fans/dapp/game";
    c.GAME_URL = gameUrl;
    let origin = "https://fatris.fans";
    try { origin = new URL(gameUrl).origin; } catch (x) {}
    c.MARKET_URL = origin === "https://fatris.fans" ? "https://fatris.fans/dapp/market" : origin + "/dapp/market";
    c.SITE_DISCOVERY = String(e.WIZ_SITE_DISCOVERY) === "1";
    // FStar 子币: 只保留开关/房间/每日上限；队列/API/门户由站点自动探测，清掉旧的手填字段
    c.FSTAR_ENABLED = String(e.WIZ_FSTAR_ENABLED) === "1";
    c.FSTAR_ROOMS = String(e.WIZ_FSTAR_ROOMS || "0,1,2").split(",").map(s=>Number(s.trim())).filter(n=>Number.isInteger(n) && n>=0 && n<=5);
    delete c.FSTAR_QUEUE_ADDR; delete c.FSTAR_API_BASE; delete c.FSTAR_GAME_URL;
    // v1.14.0: 代理池 / 换 IP / 钱包守护 / 矿机 / 每日限制标记(不触碰 PROXY_POOL 本身)
    const boolEnv = k => String(e[k]) === "1";
    c.PROXY_CAPACITY_C = wizInt(e.WIZ_PROXY_CAPACITY_C, 6, 1, 100);
    c.PROXY_WINDOW_MS = wizInt(e.WIZ_PROXY_WINDOW_MS, 600000, 1000, 86400000);
    c.PROXY_COOLDOWN_MS = wizInt(e.WIZ_PROXY_COOLDOWN_MS, 300000, 0, 86400000);
    c.PROXY_BAN_COOLDOWN_MS = wizInt(e.WIZ_PROXY_BAN_COOLDOWN_MS, 3600000, 1000, 86400000);
    c.PROXY_STRICT = boolEnv("WIZ_PROXY_STRICT");
    c.PROXY_FALLBACK_DIRECT = boolEnv("WIZ_PROXY_FALLBACK_DIRECT");
    c.PROXY_HEALTHCHECK = boolEnv("WIZ_PROXY_HEALTHCHECK");
    c.PROXY_HEALTH_TIMEOUT_MS = wizInt(e.WIZ_PROXY_HEALTH_TIMEOUT_MS, 8000, 500, 60000);
    c.PROXY_ATTRIBUTION = boolEnv("WIZ_PROXY_ATTRIBUTION");
    c.PROXY_BAN_MIN_WALLETS = wizInt(e.WIZ_PROXY_BAN_MIN_WALLETS, 2, 2, 100);
    c.PROXY_WALLET_BAN_PROXIES = wizInt(e.WIZ_PROXY_WALLET_BAN_PROXIES, 2, 2, 100);
    c.PROXY_ATTRIBUTION_WINDOW_MS = wizInt(e.WIZ_PROXY_ATTRIBUTION_WINDOW_MS, 900000, 1000, 86400000);
    c.PROXY_BINDINGS_FILE = String(e.WIZ_PROXY_BINDINGS_FILE || "").trim() || "proxy-bindings.json";
    const capPolicy = ["warn","throttle","block"].indexOf(String(e.WIZ_CAPACITY_POLICY || "").toLowerCase()) >= 0 ? String(e.WIZ_CAPACITY_POLICY).toLowerCase() : "warn";
    c.CAPACITY_POLICY = capPolicy;
    c.CAPACITY_ACK = boolEnv("WIZ_CAPACITY_ACK");
    try {
      const m = JSON.parse(String(e.WIZ_RPC_REGION_MAP || "{}"));
      c.RPC_REGION_MAP = (m && typeof m === "object" && !Array.isArray(m)) ? m : {};
    } catch (x) { c.RPC_REGION_MAP = {}; }
    c.IP_ROTATE_ENABLED = boolEnv("WIZ_IP_ROTATE_ENABLED");
    const rotMode = ["auto","same","switch","vpn"].indexOf(String(e.WIZ_IP_ROTATE_MODE || "").toLowerCase()) >= 0 ? String(e.WIZ_IP_ROTATE_MODE).toLowerCase() : "auto";
    c.IP_ROTATE_MODE = rotMode;
    c.IP_ROTATE_CHECK_URL = String(e.WIZ_IP_ROTATE_CHECK_URL || "").trim() || "https://api.ipify.org?format=json";
    c.IP_ROTATE_TIMEOUT_MS = wizInt(e.WIZ_IP_ROTATE_TIMEOUT_MS, 8000, 500, 60000);
    c.IP_ROTATE_DELAY_MS = wizInt(e.WIZ_IP_ROTATE_DELAY_MS, 1500, 0, 60000);
    c.IP_ROTATE_MIN_INTERVAL_MS = wizInt(e.WIZ_IP_ROTATE_MIN_INTERVAL_MS, 30000, 0, 3600000);
    c.IP_ROTATE_MAX_ATTEMPTS = wizInt(e.WIZ_IP_ROTATE_MAX_ATTEMPTS, 2, 1, 10);
    c.IP_ROTATE_VERIFY = boolEnv("WIZ_IP_ROTATE_VERIFY");
    c.VPN_ROTATE_COMMAND = String(e.WIZ_VPN_ROTATE_COMMAND || "").trim();
    c.VPN_ROTATE_TIMEOUT_MS = wizInt(e.WIZ_VPN_ROTATE_TIMEOUT_MS, 30000, 1000, 600000);
    c.WALLET_DAILY_LIMIT_MARK = boolEnv("WIZ_WALLET_DAILY_LIMIT_MARK");
    c.WALLET_DAILY_LIMIT_TTL_MS = wizInt(e.WIZ_WALLET_DAILY_LIMIT_TTL_MS, 0, 0, 86400000);
    c.WALLET_RESERVE_COUNT = wizInt(e.WIZ_WALLET_RESERVE_COUNT, 1000, 0, 5000);
    c.WALLET_RESERVE_REFILL = boolEnv("WIZ_WALLET_RESERVE_REFILL");
    c.WALLET_AUTO_DELETE = boolEnv("WIZ_WALLET_AUTO_DELETE");
    c.WALLET_CLEANUP_MS = wizInt(e.WIZ_WALLET_CLEANUP_MS, 600000, 5000, 86400000);
    c.WALLET_CLEANUP_INITIAL_DELAY_MS = wizInt(e.WIZ_WALLET_CLEANUP_INITIAL_DELAY_MS, 60000, 0, 86400000);
    c.SWEEP_IDLE_RETRY = boolEnv("WIZ_SWEEP_IDLE_RETRY");
    c.SWEEP_RETRY_MS = wizInt(e.WIZ_SWEEP_RETRY_MS, 60000, 1000, 3600000);
    c.TRANSFER_BUSY_TIMEOUT_MS = wizInt(e.WIZ_TRANSFER_BUSY_TIMEOUT_MS, 120000, 5000, 3600000);
    c.MINER_TRACK = boolEnv("WIZ_MINER_TRACK");
    c.MINER_SCAN_MS = wizInt(e.WIZ_MINER_SCAN_MS, 900000, 10000, 86400000);
    c.MINER_SCAN_CONCURRENCY = wizInt(e.WIZ_MINER_SCAN_CONCURRENCY, 4, 1, 32);
    c.MINER_RELEASE_DAYS = wizInt(e.WIZ_MINER_RELEASE_DAYS, 100, 1, 365);
    c.MINER_WITHDRAW_SLIPPAGE_BPS = wizInt(e.WIZ_MINER_WITHDRAW_SLIPPAGE_BPS, 200, 0, 5000);
    // Token 不写明文: 保存后经 wadmin set-update-token 用 secret.key 加密为 UPDATE_TOKEN_ENC
    delete c.UPDATE_TOKEN;
    const tmp = "config.json.tmp";
    fs.writeFileSync(tmp, JSON.stringify(c, null, 2) + "\n");
    // rename 失败时清掉 .tmp，别在目录里留垃圾
    try { fs.renameSync(tmp, "config.json"); }
    finally { if (fs.existsSync(tmp)) { try { fs.unlinkSync(tmp); } catch (e) { } } }
  ' || { warn_msg "写入 config.json 失败"; sleep 1; return 1; }

  # ---- Token 加密保存/清除 (经 wadmin；成功后清掉内存里的明文) ----
  if [ "$WIZ_TOKEN_ACTION" = "set" ]; then
    if printf '%s' "$WIZ_UPDATE_TOKEN" | node core.js wadmin set-update-token 2>/dev/null; then
      WIZ_TOKEN_CONFIGURED="1"; WIZ_LEGACY_UPDATE_TOKEN="$WIZ_UPDATE_TOKEN"
      ok_msg "GitHub Token 已自动加密保存(secret.key，配置里不留明文)"
    else
      warn_msg "Token 加密保存失败(检查 secret.key / 目录权限)，Token 未写入"
    fi
  elif [ "$WIZ_TOKEN_ACTION" = "clear" ]; then
    if printf '' | node core.js wadmin set-update-token 2>/dev/null; then
      WIZ_TOKEN_CONFIGURED="0"; WIZ_LEGACY_UPDATE_TOKEN=""
      ok_msg "已清除 GitHub Token"
    else
      warn_msg "清除 Token 失败"
    fi
  elif [ "$WIZ_TOKEN_CONFIGURED" = "1" ] && [ -n "$WIZ_LEGACY_UPDATE_TOKEN" ]; then
    # 旧版 config 里是明文 UPDATE_TOKEN(或旧加密值)：重新写一遍，迁移为 UPDATE_TOKEN_ENC
    if printf '%s' "$WIZ_LEGACY_UPDATE_TOKEN" | node core.js wadmin set-update-token 2>/dev/null; then
      ok_msg "GitHub Token 已迁移为自动加密保存(不再明文)"
    else
      warn_msg "GitHub Token 加密迁移失败(检查 secret.key / 目录权限)"
    fi
  fi
  WIZ_TOKEN_ACTION="keep"; WIZ_UPDATE_TOKEN=""

  # 老版本会在每个账号里存 SNIPE_MIN/MAX/DELAY，它们会覆盖全局设置 -> 提示统一(经 wadmin 处理加密文件)
  ov=$(node core.js wadmin legacy-snipe-count 2>/dev/null || echo 0)
  if [[ "$ov" =~ ^[0-9]+$ ]] && [ "$ov" -gt 0 ]; then
    echo ""
    warn_msg "有 ${ov} 个账号带独立抢位设置，会覆盖上面的全局值"
    read -r -p "    改为统一使用全局设置? (Y/n): " a || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$a" in
      [Nn]*) echo "    保留账号独立设置(全局值对这些账号不生效)" ;;
      *) if node core.js wadmin legacy-snipe-clear 2>/dev/null; then ok_msg "已统一为全局设置"; else warn_msg "清除账号独立设置失败"; fi ;;
    esac
  fi
  return 0
}

# ---- 菜单(按类别分组) ----
wiz_menu() {
  echo "  ── 设置分类 ────────────────────────────────────────"
  echo "    [1] 账号管理      查看 / 添加 / 删除账号、单账号场次限制"
  echo "    [2] 入场与房间    V9 房间 / 抢位区间 / 延迟 / 每日场次限制"
  echo "    [3] 子币 FStar    FStar 开关 / 房间 / 每日上限"
  echo "    [4] 资金与授权    授权额度 / 灵活资金 / 最低 BNB"
  echo "    [5] 市场与领取    FTS 自动买卖 / 领取间隔 / 中奖处理 / 组矿机"
  echo "    [6] 网站与自动化  网站地址与探测 / 网页同步 / 浏览器·扩展 / 验证码 / 自动更新·Token"
  echo "    [7] 手续费 / Gas"
  echo "    [8] 恢复默认值"
  echo "    [9] 保存并退出"
  echo "    [10] 一键转回    新建游戏钱包 → 列表账户（立即执行归集: 先代币后 BNB，预留 gas）"
  echo "    [11] 代理管理    代理池增删改查 / 体检与出口IP / 代理与换IP设置 / RPC地域映射"
  echo "    [12] 矿机与钱包守护 矿机扫描·选号撤仓·转出 / 安全清理不可用钱包 / 储备与次日补转出设置"
  echo "    [0] 不保存退出"
  echo "  ────────────────────────────────────────────────────"
}

wiz_menu_accounts() {
  local ch
  while true; do
    wiz_header
    echo "    ---- 账号管理 ----"
    wiz_accounts_list
    echo "    ────────────────────────────────────────────────"
    echo "      [1] 添加账号        [2] 删除单个账号"
    echo "      [3] 清空全部重录    [4] 单账号每日场次限制"
    echo "      [0] 返回"
    read -r -p "    请选择: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$ch" in
      1) wiz_add_account ;;
      2) wiz_delete_account ;;
      3) wiz_clear_accounts ;;
      4) wiz_edit_account_limit ;;
      0) return ;;
    esac
  done
}

wiz_menu_entry() {
  local ch
  while true; do
    wiz_header
    echo "    ---- 入场与房间 (V9 母币) ----"
    echo "      [1] 参与房间       : $(wiz_rooms_text)"
    echo "      [2] 抢位人数区间   : ${WIZ_MIN} ~ ${WIZ_MAX} 人"
    echo "      [3] 抢单延迟       : ${WIZ_DELAY} ms"
    echo "      [4] 每日场次限制   : $(wiz_daily_text)"
    echo "      [0] 返回"
    read -r -p "    请选择: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$ch" in
      1) wiz_edit_rooms ;;
      2) wiz_edit_range ;;
      3) wiz_edit_delay ;;
      4) wiz_edit_daily ;;
      0) return ;;
    esac
  done
}

wiz_menu_fstar() {
  local ch
  while true; do
    wiz_header
    echo "    ---- 子币 FStar（星辰计划） ----"
    echo "      与 V9 母币同一份脚本同时参与，共用浏览器/环境/验证码/抢位/领取/灵活资金。"
    echo "      子币网站、队列合约与许可 API 由 [6] 网站地址自动探测，不需要也不能手填。"
    echo "      [1] FStar 同时入场 : $(wiz_onoff "$WIZ_FSTAR_ENABLED")"
    echo "      [2] FStar 房间     : ${WIZ_FSTAR_ROOMS:-0,1,2}（0/1/2: 门票 3/10/30 FTS）"
    echo "      [3] FStar 每日场次 : $(wiz_fstar_daily_text)"
    echo "      [0] 返回"
    read -r -p "    请选择: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$ch" in
      1) wiz_ask_bool "启用 FStar 子币同时入场?" "$WIZ_FSTAR_ENABLED"; WIZ_FSTAR_ENABLED="$REPLY" ;;
      2) wiz_edit_fstar_rooms ;;
      3) wiz_edit_fstar_daily ;;
      0) return ;;
    esac
  done
}

wiz_menu_funds() {
  local ch
  while true; do
    wiz_header
    echo "    ---- 资金与授权 ----"
    echo "      [1] 授权额度     : $(wiz_approve_text)"
    echo "      [2] 灵活资金决策 : $(wiz_flex_text)"
    echo "      [3] 最低 BNB     : ${WIZ_BNB}"
    echo "      [0] 返回"
    read -r -p "    请选择: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$ch" in
      1) wiz_edit_approve ;;
      2) wiz_edit_flex ;;
      3) wiz_edit_bnb ;;
      0) return ;;
    esac
  done
}

wiz_menu_market() {
  local ch
  while true; do
    wiz_header
    echo "    ---- 市场与领取 ----"
    echo "      [1] FTS 自动买入 : $(wiz_buy_text)"
    echo "      [2] FTS 自动卖出 : $(wiz_sell_text)"
    echo "      [3] 领取间隔     : ${WIZ_CLAIM} 秒（退款/空投/中奖额度/FStar 领取）"
    echo "      [4] 中奖处理     : $(wiz_claimwin_text)"
    echo "      [5] 组矿机       : $(wiz_miner_text)"
    echo "      [0] 返回"
    read -r -p "    请选择: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$ch" in
      1) wiz_edit_buy ;;
      2) wiz_edit_sell ;;
      3) wiz_edit_claim ;;
      4) wiz_edit_claimwin ;;
      5) wiz_edit_miner ;;
      0) return ;;
    esac
  done
}

wiz_menu_site() {
  local ch
  while true; do
    wiz_header
    echo "    ---- 网站与自动化 ----"
    echo "      [1] 网站地址与探测 : $(wiz_site_text)"
    echo "      [2] 网页合约同步   : $(wiz_web_text)"
    echo "      [3] 浏览器 / 扩展  : $(wiz_browser_text) · 扩展 $(wiz_extension_text)"
    echo "      [4] 验证码自动识别 : $(wiz_captcha_text)"
    echo "      [5] 自动更新/Token : $(wiz_update_text)"
    echo "      [0] 返回"
    read -r -p "    请选择: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$ch" in
      1) wiz_edit_site ;;
      2) wiz_edit_web ;;
      3) wiz_edit_browser ;;
      4) wiz_edit_captcha ;;
      5) wiz_edit_update ;;
      0) return ;;
    esac
  done
}

# 一键转回: 把脚本新建/托管的游戏钱包剩余资金(先代币后 BNB, 预留 gas)全部转回各自的列表账户(资金账户)；
# 列表账号本身受保护永不被转出；被封禁(quarantined)的游戏钱包资金同样会转回。立即执行 core.js sweep。
wiz_sweep_back() {
  echo ""
  echo "    ---- 一键转回（新建游戏钱包 → 列表账户）----"
  echo "    把脚本新建/托管的所有游戏钱包的剩余资金(先 USDT/FTS/FSTAR 代币，后 BNB，预留 gas)"
  echo "    全部转回各自的列表账户(资金账户；配置了 SWEEP_ACCOUNT 则转回该账户)。"
  echo "    列表账号本身是受保护账户，永不被转出；被封禁(quarantined)的游戏钱包资金同样会被转回。"
  echo "    说明: 使用已保存的 config.json / wallets.json；若刚在本向导改过设置，请先选 [9] 保存再执行。"
  local yn out rc
  read -r -p "    确认现在执行一键转回? [y/N]: " yn || { echo; die "输入已结束(EOF)，配置向导退出"; }
  case "$yn" in
    y|Y|yes|YES|是) ;;
    *) echo "    已取消（未做任何转账）"; return ;;
  esac
  echo "    正在执行归集(可能需要几十秒)..."
  out="$(node "$WORK_DIR/core.js" sweep 2>&1)"; rc=$?
  [ -n "$out" ] && printf '%s\n' "$out"
  if [ "$rc" -ne 0 ]; then
    warn_msg "一键转回未完全成功(退出码 $rc)，请查看上方 [归集] 日志；失败的钱包保持原状态，下次归集/重试会继续"
  elif printf '%s' "$out" | grep -q '工作钱包=0 个'; then
    warn_msg "没有可转回的游戏钱包(当前只有列表账号，或游戏钱包已全部归集为空)"
  else
    ok_msg "一键转回完成: 游戏钱包的资金已转回列表账户"
  fi
  if [ -t 0 ]; then read -r -p "    按回车返回菜单..." _ || true; fi
}

wizard_main() {
  local ch
  wiz_load
  while true; do
    wiz_header
    wiz_menu
    read -r -p "    请选择: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$ch" in
      1) wiz_menu_accounts ;;
      2) wiz_menu_entry ;;
      3) wiz_menu_fstar ;;
      4) wiz_menu_funds ;;
      5) wiz_menu_market ;;
      6) wiz_menu_site ;;
      7) wiz_edit_gas ;;
      8) wiz_defaults ;;
      9) if wiz_commit; then return 0; fi ;;
      10) wiz_sweep_back ;;
      11) wiz_menu_proxy ;;
      12) wiz_menu_miners ;;
      0) echo ""; echo "  已退出，未做任何修改"; return 1 ;;
      *) ;;
    esac
  done
}

# ---- 进入引导页 ----
if [ "$DO_INIT" = 1 ] || [ "$DO_WIZARD" = 1 ] || [ ! -f wallets.json ]; then
  echo -e "\e[33m[3/8] 配置向导...\e[0m"
  if [ ! -t 0 ] && [ "${FTS_ALLOW_PIPE_INIT:-0}" != "1" ]; then
    die "配置向导需要交互式终端。请在终端里直接执行: bash autofts.sh --init"
  fi
  if wizard_main; then
    echo ""
    ok_msg "配置已保存到 config.json（账号在 wallets.json）"
    echo "  当前设置: 房间=$(wiz_rooms_text) 抢位=${WIZ_MIN}~${WIZ_MAX} 延迟=${WIZ_DELAY}ms 手续费=$(wiz_gas_text)"
    # 自动加密: 明文 wallets.json 自动加密(v2, secret.key)；旧版密码加密需设一次 FTS_WALLET_PASSWORD 迁移
    node core.js autoencrypt
    echo ""
    echo "下一步建议(按顺序):"
    echo "  bash autofts.sh --selftest   # 只读体检，一分钱不花"
    echo "  bash autofts.sh --dry-run    # 全流程演练，交易不上链"
    echo "  bash autofts.sh --run        # 确认无误后再正式运行"
  fi
  # 配置向导结束一律退出，绝不自动开始交易
  exit 0
fi

node core.js wadmin check || die "wallets.json 无效/无账号，请执行 --init（旧版密码加密的 wallets.json 可设一次 FTS_WALLET_PASSWORD 启动自动迁移，或在向导里清空重录）"

# ==============================================================
echo -e "\e[33m[4/8] 设备保活...\e[0m"
# 只有真正要长时间运行的模式才拿唤醒锁；selftest/短期任务不拿，避免白耗电
case "$MODE" in
  run|dry-run) acquire_wake ;;
  *) echo "模式 $MODE 不需要长时间挂机，跳过唤醒锁(不耗电)" ;;
esac

# ==============================================================
echo -e "\e[33m[5/8] 启动引擎 (模式: $MODE)...\e[0m"
echo "--------------------------------------------------------"

if [ "$MODE" = "selftest" ]; then
  node core.js selftest
  exit $?
fi

if [ "$MODE" = "sweep" ]; then
  node core.js sweep
  exit $?
fi

if [ "$MODE" = "cleanup" ]; then
  # shellcheck disable=SC2086
  node core.js cleanup $CLEANUP_ARGS
  exit $?
fi

if [ "$MODE" = "miners" ]; then
  # shellcheck disable=SC2086
  node core.js miners $MINER_ARGS
  exit $?
fi

if [ "$MODE" = "proxy-test" ]; then
  node core.js proxy-test
  exit $?
fi

CONSOLE_LOG="logs/console-$(date +%Y%m%d).log"
RUNNING=1
TAIL_PID=""
cleanup() {
  RUNNING=0
  echo ""
  echo "正在退出..."
  rm -f "$PID_FILE" "$STOP_FLAG"
  # Ctrl-C 时 node 通常同进程组会一起收到 SIGINT，但如果它正卡在不响应信号的
  # 调用里、或者 shell 用了 nohup/disown，就会变成孤儿进程继续跑、继续花钱。
  # 所以这里必须显式回收它。
  if [ -n "${NODE_PID:-}" ] && kill -0 "$NODE_PID" 2>/dev/null; then
    kill -TERM "$NODE_PID" 2>/dev/null
    for _ in 1 2 3 4 5 6 7 8 9 10; do
      kill -0 "$NODE_PID" 2>/dev/null || break
      sleep 0.2
    done
    kill -0 "$NODE_PID" 2>/dev/null && kill -KILL "$NODE_PID" 2>/dev/null
  fi
  # 必须回收 tail，否则每次 --stop / Ctrl-C 都会漏一个常驻的 tail -f 进程
  [ -n "${TAIL_PID:-}" ] && kill "$TAIL_PID" 2>/dev/null
  TAIL_PID=""
  release_wake
  exit 0
}
trap cleanup INT TERM

# 清掉上一轮遗留的停止标志，否则 --run 一启动就被它打断
rm -f "$STOP_FLAG"

# 日志清理: 只保留最近 7 天，并限制单个控制台日志体积(手机存储很宝贵)
find logs -maxdepth 1 -name 'console-*.log*' -mtime +7 -delete 2>/dev/null || true
find logs -maxdepth 1 -name 'fts-*.log'        -mtime +7 -delete 2>/dev/null || true
LOG_MAX_MB="${FTS_LOG_MAX_MB:-20}"

RESTARTS=0
RESTART_MAX="${FTS_RESTART_MAX:-50}"
# 稳定运行多久就把崩溃计数清零(默认 300 秒)，避免挂机十小时后因累计次数永久停机
STABLE_RESET_SEC="${FTS_STABLE_RESET:-300}"

while [ "$RUNNING" = 1 ]; do
  # --stop 的可靠信号: 即使 PID 文件丢了，也能在这里退出
  if [ -f "$STOP_FLAG" ]; then
    echo "检测到停止标志，外壳循环退出"
    rm -f "$STOP_FLAG"
    break
  fi

  # 控制台日志滚动，避免单文件无限增长
  if [ -f "$CONSOLE_LOG" ]; then
    SZ="$(wc -c < "$CONSOLE_LOG" 2>/dev/null || echo 0)"
    if [ "${SZ:-0}" -gt $(( LOG_MAX_MB * 1024 * 1024 )) ]; then
      mv -f "$CONSOLE_LOG" "$CONSOLE_LOG.1" 2>/dev/null || true
      echo "控制台日志超过 ${LOG_MAX_MB}MB，已滚动为 $CONSOLE_LOG.1"
    fi
  fi

  START_TS="$(date +%s)"
  # 后台跑 node(这样能拿到它真实的 PID 用于 --stop)，同时 tail -f 实时看日志
  node "$WORK_DIR/core.js" "$MODE" >> "$CONSOLE_LOG" 2>&1 &
  NODE_PID=$!
  # PID 文件用 key=value，避免"少写一行"时把行号当 PID 用
  printf 'shell=%s\nnode=%s\n' "$$" "$NODE_PID" > "$PID_FILE"
  tail -f -n 0 "$CONSOLE_LOG" 2>/dev/null &
  TAIL_PID=$!
  wait "$NODE_PID"
  CODE=$?
  NODE_PID=""   # node 已退出，清掉它；否则 sleep 期间 Ctrl-C 可能 kill 到被复用的 PID
  kill "$TAIL_PID" 2>/dev/null
  TAIL_PID=""
  rm -f "$PID_FILE"
  END_TS="$(date +%s)"
  RAN_SEC=$(( END_TS - START_TS ))
  # 跑够时间说明是稳定的，之前的崩溃计数作废
  if [ "$RAN_SEC" -ge "$STABLE_RESET_SEC" ] && [ "$RESTARTS" -ne 0 ]; then
    echo "已稳定运行 ${RAN_SEC}s(>= ${STABLE_RESET_SEC}s)，崩溃计数重置为 0"
    RESTARTS=0
  fi
  [ "$RUNNING" = 0 ] && break
  [ -f "$STOP_FLAG" ] && { rm -f "$STOP_FLAG"; echo "检测到停止标志，外壳循环退出"; break; }
  case "$CODE" in
    0)
      echo "引擎正常退出"; break ;;
    20)
      die "依赖缺失，请先安装 ethers (npm install ethers@6)" ;;
    21)
      die "没有可用账号，请执行: bash autofts.sh --init" ;;
    22)
      warn_msg "RPC 全部不可用，10 秒后重试..."; sleep 10; RESTARTS=$((RESTARTS+1)) ;;
    90)
      echo ""
      ok_msg "已更新到新版本，正在原地重启(空闲窗口内完成，不影响后续排期)..."
      RESTARTS=0
      exec bash "$0" "${ORIG_ARGS[@]}" ;;
    *)
      RESTARTS=$((RESTARTS+1))
      if [ "$RESTARTS" -gt "$RESTART_MAX" ]; then die "连续崩溃超过 ${RESTART_MAX} 次，停止重启。请查看 logs/ 排查"; fi
      WAIT=$((RESTARTS * 2)); [ "$WAIT" -gt 30 ] && WAIT=30
      warn_msg "引擎退出(码 $CODE)，${WAIT}s 后第 $RESTARTS 次重启..."
      sleep "$WAIT" ;;
  esac
done
cleanup
