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

usage() {
  cat << 'HELP'
用法: bash autofts.sh [模式]

模式(共 8 个):
  --install    仅安装/修复依赖(自动依次尝试多个国内镜像，禁用官方源)，装完退出
  --probe      先探测网页合约，再链上只读探测: 验证合约地址/函数在不在(不需要私钥)
  --init       配置向导(房间/人数/延迟/手续费/账号)，配完即退出；改设置也用它
  --selftest   只读体检: 环境/依赖/RPC/合约/余额/授权 + 交易预演(一分钱不花)
  --dry-run    全流程预演: 走完所有逻辑但交易不上链
  --run        正式运行(默认)
  --update     一键更新到最新版本(原地替换脚本，支持私有仓库)
  --help       查看本帮助

说明:
  · 依赖安装: 只用国内公开镜像( npmmirror / 华为云 / 腾讯云 )，依次自动切换；官方源禁用
  · 加密可选: 设了环境变量 FTS_WALLET_PASSWORD 就自动加密，不设则保持明文(不影响运行)
  · 停止运行: 直接 Ctrl+C

建议首次使用顺序:
  --probe  ->  --init  ->  --selftest  ->  --dry-run  ->  --run

常用可调项(都在 --init 向导里，也可直接改 config.json):
  ROOMS              参与房间 0=10U 1=50U 2=100U
  SNIPE_MIN_COUNT / SNIPE_MAX_COUNT  抢单人数区间，默认 30/60
  SNIPE_DELAY_MS     抢单延迟(毫秒)，默认 0
  GAS_GWEI           固定 gas 价，默认 0.05；写 null 则改为自动(按链上价 × GAS_MULT)
  CLAIM_INTERVAL_MS  领取返利扫描间隔，默认 20000
  MIN_BNB_GAS        最低 BNB 提醒阈值，默认 0.005
  MINING_CLAIM_MS    矿机产出领取扫描间隔，默认 45000（只要可领就立刻领）
  UPDATE_TOKEN       可选：仅私有仓库需要的 GitHub 只读 token；公开仓库无需 token
  AUTO_UPDATE        是否启用自动更新（默认关，需在 --init 的 [10] 显式开启）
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
    --install)  MODE="install" ;;
    --selftest) MODE="selftest" ;;
    --dry-run)  MODE="dry-run" ;;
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

# --- Node.js ---
# 能执行且输出 vX.Y.Z 才算可用。Termux 升级后常见 "CANNOT LINK EXECUTABLE ... cannot locate symbol"，
# 这种情况下 `node -v` 返回非 0，绝不能当成"版本过低"。
node_ok() {
  local out
  out="$(node -v 2>&1)" || return 1
  case "$out" in v[0-9]*) return 0 ;; *) return 1 ;; esac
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
if ! command -v node >/dev/null 2>&1 || ! node_ok; then
  if command -v node >/dev/null 2>&1; then
    warn_msg "node 存在但无法运行（Termux 升级后 ABI 不匹配很常见）："
    node -v 2>&1 | head -1 | sed 's/^/    /' || true
  else
    warn_msg "未找到 Node.js，尝试安装..."
  fi
  if [ "$IS_TERMUX" = 1 ] && command -v pkg >/dev/null 2>&1; then
    if ! termux_install_node; then
      echo ""
      echo "  Node.js 自动安装失败。Termux 镜像有时同步不完整（提示"
      echo "  \"File has unexpected size / Mirror sync in progress\"），这不是脚本的问题。手动三步："
      echo "    1) termux-change-repo          # 换一个镜像，如清华 / 北外"
      echo "    2) pkg update && pkg upgrade -y"
      echo "    3) pkg install -y nodejs-lts   # 仍报损坏则: pkg reinstall nodejs-lts"
      die "Node.js 不可用，请先完成上面三步"
    fi
  else
    die "未找到可用的 Node.js。请安装 Node 18+ 后重试"
  fi
fi
NODE_MAJOR="$(node -v 2>/dev/null | sed 's/^v//' | cut -d. -f1)"
if [ -z "${NODE_MAJOR:-}" ] || [ "$NODE_MAJOR" -lt 18 ] 2>/dev/null; then
  die "Node 版本过低 ($(node -v 2>&1))，需要 >= 18。Termux: pkg install -y nodejs-lts"
fi
if ! command -v npm >/dev/null 2>&1 || ! npm -v >/dev/null 2>&1; then
  warn_msg "npm 不可用（Termux 升级后可能同样损坏）。若依赖安装失败请执行: pkg reinstall nodejs-lts"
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

# --update: 原地替换脚本（私有仓库需在 config.json 写 UPDATE_TOKEN）
if [ "$MODE" = "update" ]; then
  echo ""
  node update.js --apply --current="@@VERSION@@" --asset=autofts.sh
  exit $?
fi

# ==============================================================
# [3/5] 引导配置页
# ==============================================================
# 设计原则: 只放"日常真的要改"的项 —— 房间 / 抢位区间 / 延迟 / 手续费 / 领取间隔 / 最低BNB / 账号。
# 节点池、并发数、超时这些调错就出事的高级参数不放在这里，需要时直接改 config.json。

WIZ_ROOMS="0,1,2"; WIZ_MIN="30"; WIZ_MAX="60"; WIZ_DELAY="0"
WIZ_GAS_MODE="fixed"; WIZ_GAS_FIXED="0.05"; WIZ_GAS_MAX="10"; WIZ_GAS_MULT="1.25"
WIZ_CLAIM="20"; WIZ_BNB="0.005"
WIZ_MINER="0"; WIZ_MINER_USD="100"; WIZ_MINER_MODE="old"; WIZ_CLAIM_WIN="1"
WIZ_UPDATE_TOKEN=""
# v1.7.1: 自动更新开关与 token 解绑；默认关，公开仓库无需 token 也能检查更新
WIZ_AUTO_UPDATE="0"
# 原模板漏了这一行的初始值；set -u 下 wiz_load 的 case "$WIZ_FLEX" 会报 unbound variable。
# 默认关，与 wiz_defaults 里的恢复默认保持一致。
WIZ_FLEX="0"
# FTS 自动买卖(默认关、阈值留空不设默认值)
WIZ_BUY_ON="0"; WIZ_BUY_MAX_PRICE=""; WIZ_BUY_MAX_TOTAL=""
WIZ_SELL_ON="0"; WIZ_SELL_MODE="fixed"; WIZ_SELL_PRICE=""; WIZ_SELL_AMOUNT=""
# 授权额度: mode=rounds(按场数) / usd(按U数)
WIZ_APPROVE_MODE="rounds"; WIZ_APPROVE_ROUNDS="1"; WIZ_APPROVE_USD=""
# 网页合约同步(默认关)；资金字段写回需显式开启
WIZ_WEB_SYNC="0"; WIZ_WEB_FUNDS="0"
WIZ_DAILY_LIMIT="0"
# ---- v1.9.0 追加: 浏览器自动化 / 扩展 / 验证码兜底 / FStar 子币 ----
# 说明: 这些变量只覆盖/追加新字段，原有 1~17 项的默认值与保存逻辑不动。
# 布尔用 0/1 在向导内表示，写入 config.json 时统一序列化为 true/false。
WIZ_BROWSER_AUTO="1"
WIZ_BROWSER_AUTO_INSTALL="1"
WIZ_BROWSER_HEADLESS="1"
WIZ_BROWSER_PATH=""
WIZ_BROWSER_PROXY=""
WIZ_BROWSER_ENV_VARY="1"
WIZ_BROWSER_STAGGER_MS="1200"
WIZ_EXTENSION_MODE="auto"
WIZ_EXTENSION_DIR=""
WIZ_CAPTCHA_MODE="manual"
WIZ_CAPTCHA_MAX_ATTEMPTS="3"
WIZ_CAPTCHA_PAUSE_MS="300000"
WIZ_CAPTCHA_COMMAND=""
# FStar 已上线子币（星辰计划）: 与 V9 母币同时参与，有自己的房间/每日上限/队列/许可 API
WIZ_FSTAR_ENABLED="1"
WIZ_FSTAR_ROOMS="0,1,2"
WIZ_FSTAR_DAILY_ENTRY_LIMIT="0"
WIZ_FSTAR_QUEUE_ADDR="0x2DC7D8b407Da7d54433B0B81E628c5f769D700D1"
WIZ_FSTAR_API_BASE="https://fatris.fans/api/fstar-permit"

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
      UPDATE_TOKEN)     WIZ_UPDATE_TOKEN="$v" ;;
      AUTO_UPDATE)      case "$v" in 1|true|on) WIZ_AUTO_UPDATE="1" ;; *) WIZ_AUTO_UPDATE="0" ;; esac ;;
      TRADE_BUY)        case "$v" in 1) WIZ_BUY_ON="1" ;; *) WIZ_BUY_ON="0" ;; esac ;;
      TRADE_BUY_MAX_PRICE) WIZ_BUY_MAX_PRICE="$v" ;;
      TRADE_BUY_MAX_TOTAL) WIZ_BUY_MAX_TOTAL="$v" ;;
      TRADE_SELL)       case "$v" in 1) WIZ_SELL_ON="1" ;; *) WIZ_SELL_ON="0" ;; esac ;;
      TRADE_SELL_MODE)  case "$v" in fixed|spotminus) WIZ_SELL_MODE="$v" ;; esac ;;
      TRADE_SELL_PRICE) WIZ_SELL_PRICE="$v" ;;
      TRADE_SELL_AMOUNT) WIZ_SELL_AMOUNT="$v" ;;
      DAILY_ENTRY_LIMIT) WIZ_DAILY_LIMIT="$v" ;;
      WEB_SYNC)         case "$v" in 1) WIZ_WEB_SYNC="1" ;; *) WIZ_WEB_SYNC="0" ;; esac ;;
      WEB_FUNDS)        case "$v" in 1) WIZ_WEB_FUNDS="1" ;; *) WIZ_WEB_FUNDS="0" ;; esac ;;
      APPROVE_MODE)     case "$v" in rounds|usd) WIZ_APPROVE_MODE="$v" ;; esac ;;
      APPROVE_ROUNDS)   WIZ_APPROVE_ROUNDS="$v" ;;
      APPROVE_USD)      WIZ_APPROVE_USD="$v" ;;
      # ---- v1.9.0 新字段: 只在 config.json 里确实有合法值时才覆盖默认 ----
      # 布尔兼容 JSON true/false，也兼容手写的 1/0、on/off
      BROWSER_AUTO)          case "${v,,}" in true|1|on) WIZ_BROWSER_AUTO="1" ;; false|0|off) WIZ_BROWSER_AUTO="0" ;; esac ;;
      BROWSER_AUTO_INSTALL)  case "${v,,}" in true|1|on) WIZ_BROWSER_AUTO_INSTALL="1" ;; false|0|off) WIZ_BROWSER_AUTO_INSTALL="0" ;; esac ;;
      BROWSER_HEADLESS)      case "${v,,}" in true|1|on) WIZ_BROWSER_HEADLESS="1" ;; false|0|off) WIZ_BROWSER_HEADLESS="0" ;; esac ;;
      BROWSER_PATH)          WIZ_BROWSER_PATH="$v" ;;
      BROWSER_PROXY)         WIZ_BROWSER_PROXY="$v" ;;
      BROWSER_ENV_VARY)      case "${v,,}" in true|1|on) WIZ_BROWSER_ENV_VARY="1" ;; false|0|off) WIZ_BROWSER_ENV_VARY="0" ;; esac ;;
      BROWSER_STAGGER_MS)    WIZ_BROWSER_STAGGER_MS="$v" ;;
      EXTENSION_MODE)        case "${v,,}" in auto|on|off) WIZ_EXTENSION_MODE="${v,,}" ;; esac ;;
      EXTENSION_DIR)         WIZ_EXTENSION_DIR="$v" ;;
      CAPTCHA_MODE)          case "${v,,}" in manual|local-command|external|disabled) WIZ_CAPTCHA_MODE="${v,,}" ;; esac ;;
      CAPTCHA_MAX_ATTEMPTS)  WIZ_CAPTCHA_MAX_ATTEMPTS="$v" ;;
      CAPTCHA_PAUSE_MS)      WIZ_CAPTCHA_PAUSE_MS="$v" ;;
      CAPTCHA_COMMAND)       WIZ_CAPTCHA_COMMAND="$v" ;;
      FSTAR_ENABLED)         case "${v,,}" in true|1|on) WIZ_FSTAR_ENABLED="1" ;; false|0|off) WIZ_FSTAR_ENABLED="0" ;; esac ;;
      FSTAR_ROOMS)           WIZ_FSTAR_ROOMS="$v" ;;
      FSTAR_DAILY_ENTRY_LIMIT) WIZ_FSTAR_DAILY_ENTRY_LIMIT="$v" ;;
      FSTAR_QUEUE_ADDR)      WIZ_FSTAR_QUEUE_ADDR="$v" ;;
      FSTAR_API_BASE)        WIZ_FSTAR_API_BASE="$v" ;;
    esac
  done < <(node -e '
    const fs=require("fs");
    let c={}; try{c=JSON.parse(fs.readFileSync("config.json","utf8"))}catch(e){}
    const put=(k,v)=>{ if(v!==undefined&&v!==null&&v!=="") console.log(k+"="+(Array.isArray(v)?v.join(","):String(v))); };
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
    console.log("MINER_ENABLED="+(c.MINER_ENABLED===true||c.MINER_ENABLED==="true"||c.MINER_ENABLED===1?"1":"0"));
    put("MINER_USD",c.MINER_USD);
    console.log("CLAIM_WIN="+(c.CLAIM_WIN===false||c.CLAIM_WIN===0||c.CLAIM_WIN==="0"||c.CLAIM_WIN==="false"?"0":"1"));
    put("MINER_MODE",c.MINER_MODE);
    console.log("FLEX="+(c.FLEX_DECISION===true||c.FLEX_DECISION==="true"||c.FLEX_DECISION===1?"1":"0"));
    console.log("TRADE_BUY="+(c.TRADE_BUY_ENABLED===true||c.TRADE_BUY_ENABLED==="true"||c.TRADE_BUY_ENABLED===1?"1":"0"));
    put("TRADE_BUY_MAX_PRICE",c.TRADE_BUY_MAX_PRICE);
    put("TRADE_BUY_MAX_TOTAL",c.TRADE_BUY_MAX_TOTAL);
    console.log("TRADE_SELL="+(c.TRADE_SELL_ENABLED===true||c.TRADE_SELL_ENABLED==="true"||c.TRADE_SELL_ENABLED===1?"1":"0"));
    put("TRADE_SELL_MODE",c.TRADE_SELL_MODE);
    put("TRADE_SELL_PRICE",c.TRADE_SELL_PRICE);
    put("TRADE_SELL_AMOUNT",c.TRADE_SELL_AMOUNT);
    // 授权额度: APPROVE_USD 有值=按U数; 否则按场数(APPROVE_ROUNDS)
    if(c.APPROVE_USD!==undefined&&c.APPROVE_USD!==null){console.log("APPROVE_MODE=usd");put("APPROVE_USD",c.APPROVE_USD);}
    else{console.log("APPROVE_MODE=rounds");put("APPROVE_ROUNDS",c.APPROVE_ROUNDS);}
    console.log("AUTO_UPDATE="+(c.AUTO_UPDATE===true||c.AUTO_UPDATE===1||c.AUTO_UPDATE==="true"?"1":"0"));
    put("DAILY_ENTRY_LIMIT",c.DAILY_ENTRY_LIMIT);
    console.log("WEB_SYNC="+(c.WEB_AUTO_SYNC===true||c.WEB_AUTO_SYNC===1||c.WEB_AUTO_SYNC==="true"?"1":"0"));
    console.log("WEB_FUNDS="+(c.WEB_SYNC_ALLOW_FUNDS_KEYS===true||c.WEB_SYNC_ALLOW_FUNDS_KEYS===1||c.WEB_SYNC_ALLOW_FUNDS_KEYS==="true"?"1":"0"));
    // ---- v1.9.0 追加字段: 缺失/空值不输出，向导保持默认；只有 config 里确实有值才覆盖 ----
    put("BROWSER_AUTO",c.BROWSER_AUTO);
    put("BROWSER_AUTO_INSTALL",c.BROWSER_AUTO_INSTALL);
    put("BROWSER_HEADLESS",c.BROWSER_HEADLESS);
    put("BROWSER_PATH",c.BROWSER_PATH);
    put("BROWSER_PROXY",c.BROWSER_PROXY);
    put("BROWSER_ENV_VARY",c.BROWSER_ENV_VARY);
    put("BROWSER_STAGGER_MS",c.BROWSER_STAGGER_MS);
    put("EXTENSION_MODE",c.EXTENSION_MODE);
    put("EXTENSION_DIR",c.EXTENSION_DIR);
    put("CAPTCHA_MODE",c.CAPTCHA_MODE);
    put("CAPTCHA_MAX_ATTEMPTS",c.CAPTCHA_MAX_ATTEMPTS);
    put("CAPTCHA_PAUSE_MS",c.CAPTCHA_PAUSE_MS);
    put("CAPTCHA_COMMAND",c.CAPTCHA_COMMAND);
    put("FSTAR_ENABLED",c.FSTAR_ENABLED);
    put("FSTAR_ROOMS",c.FSTAR_ROOMS);
    put("FSTAR_DAILY_ENTRY_LIMIT",c.FSTAR_DAILY_ENTRY_LIMIT);
    put("FSTAR_QUEUE_ADDR",c.FSTAR_QUEUE_ADDR);
    put("FSTAR_API_BASE",c.FSTAR_API_BASE);
  ' 2>/dev/null)
  # 兼容旧配置里 CLAIM_INTERVAL_MS 直接是毫秒
  [ -n "$WIZ_CLAIM" ] || WIZ_CLAIM=20

  # 手改 config.json 写成 "abc" 时，后面的 [ -ge ] 会报 integer expression expected，
  # 向导的默认值也会变成非法值。这里统一兜一道，非法就回默认。
  _is_num() { [[ "$1" =~ ^[0-9]+([.][0-9]+)?$ ]]; }
  _is_num "$WIZ_MIN"       || WIZ_MIN=30
  _is_num "$WIZ_MAX"       || WIZ_MAX=60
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
  [[ "$WIZ_ROOMS" =~ ^[0-2](,[0-2])*$ ]] || WIZ_ROOMS="0,1,2"
  # v1.9.0 新字段兜底: 手改 config.json 成非法值/越界时回默认，避免后续 [ -ge ] 报错
  case "$WIZ_BROWSER_AUTO" in 0|1) ;; *) WIZ_BROWSER_AUTO=1 ;; esac
  case "$WIZ_BROWSER_AUTO_INSTALL" in 0|1) ;; *) WIZ_BROWSER_AUTO_INSTALL=1 ;; esac
  case "$WIZ_BROWSER_HEADLESS" in 0|1) ;; *) WIZ_BROWSER_HEADLESS=1 ;; esac
  case "$WIZ_BROWSER_ENV_VARY" in 0|1) ;; *) WIZ_BROWSER_ENV_VARY=1 ;; esac
  case "$WIZ_EXTENSION_MODE" in auto|on|off) ;; *) WIZ_EXTENSION_MODE=auto ;; esac
  case "$WIZ_CAPTCHA_MODE" in manual|local-command|external|disabled) ;; *) WIZ_CAPTCHA_MODE=manual ;; esac
  case "$WIZ_FSTAR_ENABLED" in 0|1) ;; *) WIZ_FSTAR_ENABLED=1 ;; esac
  [[ "$WIZ_FSTAR_ROOMS" =~ ^[0-5](,[0-5])*$ ]] || WIZ_FSTAR_ROOMS="0,1,2"
  if [[ ! "$WIZ_FSTAR_DAILY_ENTRY_LIMIT" =~ ^[0-9]{1,12}$ ]]; then WIZ_FSTAR_DAILY_ENTRY_LIMIT=0; fi
  if [[ ! "$WIZ_BROWSER_STAGGER_MS" =~ ^[0-9]{1,5}$ ]] || [ "$WIZ_BROWSER_STAGGER_MS" -gt 30000 ]; then WIZ_BROWSER_STAGGER_MS=1200; fi
  if [[ ! "$WIZ_CAPTCHA_MAX_ATTEMPTS" =~ ^[0-9]{1,2}$ ]] || [ "$WIZ_CAPTCHA_MAX_ATTEMPTS" -lt 1 ] || [ "$WIZ_CAPTCHA_MAX_ATTEMPTS" -gt 10 ]; then WIZ_CAPTCHA_MAX_ATTEMPTS=3; fi
  if [[ ! "$WIZ_CAPTCHA_PAUSE_MS" =~ ^[0-9]{1,12}$ ]] || [ "$WIZ_CAPTCHA_PAUSE_MS" -lt 1000 ]; then WIZ_CAPTCHA_PAUSE_MS=300000; fi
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
  node -e 'try{const d=JSON.parse(require("fs").readFileSync("wallets.json","utf8"));console.log((d.wallets||[]).length)}catch(e){console.log(0)}' 2>/dev/null || echo 0
}

# ---- v1.9.0 追加: 浏览器 / 扩展 / 验证码 / 子币 摘要文本 ----
wiz_onoff() {
  if [ "$1" = "1" ]; then echo "开"; else echo "关"; fi
}

# 注意: 代理地址可能带 user:pass 凭据，这里只返回状态，绝不返回 $WIZ_BROWSER_PROXY 的内容
wiz_proxy_text() {
  if [ -n "$WIZ_BROWSER_PROXY" ]; then echo "已配置（隐藏）"; else echo "直连"; fi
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
  echo "${WIZ_CAPTCHA_MODE} · 最多 ${WIZ_CAPTCHA_MAX_ATTEMPTS} 次 · 暂停 $(wiz_captcha_pause_seconds) 秒"
}

wiz_fstar_text() {
  if [ "$WIZ_FSTAR_ENABLED" != "1" ]; then echo "关"; return; fi
  local out="开 · 房间 ${WIZ_FSTAR_ROOMS:-0,1,2}"
  if [ -n "$WIZ_FSTAR_DAILY_ENTRY_LIMIT" ] && [ "$WIZ_FSTAR_DAILY_ENTRY_LIMIT" != "0" ]; then
    out="${out} · 每日上限 ${WIZ_FSTAR_DAILY_ENTRY_LIMIT}"
  fi
  echo "$out"
}

wiz_header() {
  [ -t 1 ] && clear 2>/dev/null
  echo ""
  echo "  ╔════════════════════════════════════════════════════╗"
  echo "  ║          FTS 自动打金 · 引导配置                   ║"
  echo "  ╚════════════════════════════════════════════════════╝"
  echo "    账号数量   : $(wiz_account_count) 个"
  echo "    参与房间   : $(wiz_rooms_text)"
  echo "    抢位区间   : ${WIZ_MIN} ~ ${WIZ_MAX} 人"
  echo "    抢单延迟   : ${WIZ_DELAY} ms"
  echo "    手续费     : $(wiz_gas_text)"
  echo "    领取间隔   : ${WIZ_CLAIM} 秒"
  echo "    最低 BNB   : ${WIZ_BNB}"
  echo "    组矿机     : $(wiz_miner_text)"
  echo "    中奖处理   : $(wiz_claimwin_text)"
  echo "    灵活资金   : $(wiz_flex_text)"
  echo "    FTS 买入   : $(wiz_buy_text)"
  echo "    FTS 卖出   : $(wiz_sell_text)"
  echo "    授权额度   : $(wiz_approve_text)"
  echo "    网页合约   : $(wiz_web_text)"
  echo "    每日场次   : $(wiz_daily_text)"
  echo "    自动更新   : $(wiz_update_text)"
  echo "    浏览器     : $(wiz_browser_text)"
  echo "    扩展       : $(wiz_extension_text)"
  echo "    验证码     : $(wiz_captcha_text)"
  echo "    FStar 联动 : $(wiz_fstar_text)"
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
  echo "    选择参与的房间(可多选，逗号分隔)"
  echo "      0 = 10U    1 = 50U    2 = 100U"
  echo "    当前: ${WIZ_ROOMS}"
  read -r -p "    请输入(如 0 或 0,1): " v
  v="${v:-$WIZ_ROOMS}"; v="${v// /}"
  if [[ ! "$v" =~ ^[0-2](,[0-2])*$ ]]; then warn_msg "只能填 0/1/2，用英文逗号分隔"; sleep 1; return; fi
  for i in 0 1 2; do case ",$v," in *",$i,"*) out="${out:+$out,}$i" ;; esac; done
  WIZ_ROOMS="$out"
}

wiz_edit_range() {
  local lo hi
  wiz_header
  echo "    抢位区间: 当前轮排队人数落在这个范围内才入场"
  echo "      太小 -> 还没轮到你名额就满了；太大 -> 中签率低"
  wiz_ask_int "人数下限" "$WIZ_MIN" 0 9999; lo="$REPLY"
  wiz_ask_int "人数上限" "$WIZ_MAX" 1 10000; hi="$REPLY"
  if [ "$lo" -ge "$hi" ]; then warn_msg "下限必须小于上限，本次修改已放弃"; sleep 1; return; fi
  WIZ_MIN="$lo"; WIZ_MAX="$hi"
}

wiz_edit_delay() {
  wiz_header
  echo "    抢单延迟: 轮次开始后等待多少毫秒再入场"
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
  echo "    领取返利间隔: 每隔多少秒扫一次可领取的退款/空投"
  echo "      太小浪费节点额度，太大会漏领"
  wiz_ask_int "间隔(秒)" "$WIZ_CLAIM" 10 3600
  WIZ_CLAIM="$REPLY"
}

wiz_edit_bnb() {
  wiz_header
  echo "    最低 BNB 余额: 低于这个值只提醒，不中断运行"
  wiz_ask_dec "最低 BNB" "$WIZ_BNB" 0 1
  WIZ_BNB="$REPLY"
}

wiz_update_text() {
  local sw="关"
  [ "$WIZ_AUTO_UPDATE" = "1" ] && sw="开"
  if [ -n "$WIZ_UPDATE_TOKEN" ]; then
    echo "自动更新=$sw | Token 已配置（${WIZ_UPDATE_TOKEN:0:4}****${WIZ_UPDATE_TOKEN: -4}）"
  else
    echo "自动更新=$sw | Token 未配置（公开仓库无需 token）"
  fi
}

wiz_edit_update() {
  local ch tok
  wiz_header
  echo "    ---- 自动更新开关 / Token ----"
  echo "      公开仓库无需 token；只有私有仓库才需要 GitHub 只读 token"
  echo "      自动更新默认关闭，开启后仍只在空闲窗口替换，不会打断抢单"
  echo "    当前: $(wiz_update_text)"
  read -r -p "    是否启用自动更新? [y/N]: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
  case "$ch" in
    y|Y|1) WIZ_AUTO_UPDATE="1" ;;
    n|N|0|"") WIZ_AUTO_UPDATE="0" ;;
    *) warn_msg "无效选择，开关保持不变" ;;
  esac
  read -r -s -p "    粘贴 Token (仅私有仓库需要；直接回车保持，输入 - 清除): " tok || { echo; die "输入已结束(EOF)，配置向导退出"; }
  echo ""
  if [ -z "$tok" ]; then return 0; fi
  if [ "$tok" = "-" ]; then
    WIZ_UPDATE_TOKEN=""
    ok_msg "已清除 Token（不影响自动更新开关）"
    return 0
  fi
  case "$tok" in
    gh[pousr]_*|github_pat_*) ;;
    *) warn_msg "看起来不像 GitHub token，仍按输入保存" ;;
  esac
  WIZ_UPDATE_TOKEN="$tok"
  ok_msg "已保存 Token（明文写入本地 config.json，请自行收紧文件权限）"
}

wiz_edit_miner() {
  local ch
  wiz_header
  echo "    ---- 中奖处理 / 组矿机 ----"
  echo "      说明: 每轮 100 席抽 2 名中奖者，由链上 VRF 随机决定，脚本无法操控中不中奖。"
  echo "            中奖 = 门票自动换成 FTS + 获得等额矿机额度(需在 48 小时内领取)。"
  echo "            老系统保留 formLP 接口: 老额度 >= 房间阈值(通常 100U) 后，"
  echo "            固定支付 100 USDT + 等值 FTS 即可组机，与额度多少无关。"
  echo "    当前中奖处理: $(wiz_claimwin_text)"
  echo "      [1] 中奖后自动领取额度    [2] 中奖后不领取"
  read -r -p "    请选择 [1/2]: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
  if [ "$ch" = "2" ]; then WIZ_CLAIM_WIN="0"; else WIZ_CLAIM_WIN="1"; fi
  echo ""
  echo "    当前组矿机: $(wiz_miner_text)"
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

wiz_flex_text() {
  if [ "$WIZ_FLEX" = "1" ]; then echo "开启"; else echo "关闭"; fi
}

wiz_edit_flex() {
  local ch
  wiz_header
  echo "    ---- 灵活资金决策 ----"
  echo "      开启后: 当某账号 USDT 或 BNB 不足以入场/组机时，"
  echo "      自动从其余富余账号凑 USDT / 匀 BNB 完成本次操作(真实链上转账)。"
  echo "      关闭(默认): 各账号独立，不足即跳过，不互相转钱。"
  echo "    当前: $(wiz_flex_text)"
  echo "      [1] 开启    [2] 关闭"
  read -r -p "    请选择 [1/2]: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
  if [ "$ch" = "1" ]; then WIZ_FLEX="1"; else WIZ_FLEX="0"; fi
}

wiz_buy_text() {
  if [ "$WIZ_BUY_ON" = "1" ]; then
    echo "开启 (单价≤${WIZ_BUY_MAX_PRICE:-未设}U, 总额≤${WIZ_BUY_MAX_TOTAL:-未设}U)"
  else echo "关闭"; fi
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

wiz_sell_text() {
  if [ "$WIZ_SELL_ON" = "1" ]; then
    if [ "$WIZ_SELL_MODE" = "fixed" ]; then
      echo "开启 (固定价 ${WIZ_SELL_PRICE:-未设}U, 数量 ${WIZ_SELL_AMOUNT:-未设} FTS)"
    else
      echo "开启 (时价减 ${WIZ_SELL_PRICE:-未设}U, 数量 ${WIZ_SELL_AMOUNT:-未设} FTS)"
    fi
  else echo "关闭"; fi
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

wiz_approve_text() {
  if [ "$WIZ_APPROVE_MODE" = "usd" ]; then
    if [ "${WIZ_APPROVE_USD:-}" = "0" ]; then echo "按 U 数: 0 已废弃，将按 1 场票价授权"; else echo "按 U 数: 每次授权 ${WIZ_APPROVE_USD:-未设} U (上限 100U)"; fi
  else
    echo "按场数: 每次授权 ${WIZ_APPROVE_ROUNDS:-1} 场的票价 (上限 3 场)"
  fi
}

wiz_edit_approve() {
  local ch v
  wiz_header
  echo "    ---- 授权额度 (USDT approve 的大小) ----"
  echo "      每轮入场前都会检查授权，不足时自动补授权。这里决定补多少："
  echo "        按场数: 授权 = 当前房间票价 x 场数 (例如 10U 房 x 3 场 = 30U)"
  echo "        按 U 数: 授权 = 固定金额 (v1.7.1 起填 0 已废弃，按 1 场票价处理)"
  echo "      上限: 按场数最多 3 场、按 U 数最多 100U。approve 不锁资金，减小的是 spender 可划走的上限，不是资金占用。"
  echo "    当前: $(wiz_approve_text)"
  echo "      [1] 按场数    [2] 按 U 数"
  read -r -p "    请选择 [1/2]: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
  if [ "$ch" = "2" ]; then
    WIZ_APPROVE_MODE="usd"
    read -r -p "    每次授权多少 U (填 0 已废弃，将按 1 场票价): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
    if [ -n "$v" ]; then
      if [[ "$v" =~ ^[0-9]+([.][0-9]+)?$ ]]; then WIZ_APPROVE_USD="$v"; else warn_msg "无效数字，保持原值"; fi
    fi
    [ -n "$WIZ_APPROVE_USD" ] || WIZ_APPROVE_USD="1"
  else
    WIZ_APPROVE_MODE="rounds"
    read -r -p "    每次授权多少场的票价 (整数，默认 1): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
    if [ -n "$v" ]; then
      if [[ "$v" =~ ^[0-9]+$ ]] && [ "$v" -ge 1 ] && [ "$v" -le 100 ]; then WIZ_APPROVE_ROUNDS="$v"; else warn_msg "需为 1~100 的整数，保持原值"; fi
    fi
  fi
  sleep 1
}

wiz_web_text() {
  local a="关" b="关"
  [ "$WIZ_WEB_SYNC" = "1" ] && a="开(启动时后台检测)"
  [ "$WIZ_WEB_FUNDS" = "1" ] && b="开(队列/USDT/市场可写回)"
  echo "自动同步=$a; 资金字段=$b"
}

wiz_edit_web() {
  local ch
  wiz_header
  echo "    ---- 网页合约自动同步 ----"
  echo "      游戏网页会换合约。开启后从网页自动读取最新合约地址。"
  echo "      默认关闭；开启后仍建议资金字段单独确认。"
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

wiz_daily_text() {
  if [ "$WIZ_DAILY_LIMIT" = "0" ] || [ -z "$WIZ_DAILY_LIMIT" ]; then echo "关闭(不限)"; else echo "每天最多 ${WIZ_DAILY_LIMIT} 场(全局)"; fi
}

wiz_edit_daily() {
  local v
  wiz_header
  echo "    ---- 每日场次限制 ----"
  echo "      限制每天最多入场多少次，控制成本与风险。默认关闭。"
  echo "      全局限制在此设置；单个账号可在 [7] 账号管理 里单独设(留空跟随全局)。"
  echo "      计数按本地日期，存在 entry-counter.json，重启不清零。"
  echo "    当前: $(wiz_daily_text)"
  read -r -p "    每天最多多少场 (0=关闭，留空保持): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
  if [ -n "$v" ]; then
    if [[ "$v" =~ ^[0-9]+$ ]] && [ "$v" -le 100000 ]; then WIZ_DAILY_LIMIT="$v"; else warn_msg "需为 0~100000 的整数，保持原值"; fi
  fi
  sleep 1
}

# ================================================================
# v1.9.0 追加子菜单: [18] 浏览器自动化 / [19] 验证码兜底 / [20] 子币 / FStar（星辰计划）
# 只读写上面新增的 WIZ_* 变量；原 1~17 项的编辑函数一律不动
# ================================================================
wiz_edit_browser() {
  local ch v
  while true; do
    wiz_header
    echo "    ---- 浏览器自动化 ----"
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
  local ch v def
  while true; do
    wiz_header
    echo "    ---- 验证码兜底 ----"
    echo "      默认 manual=人工处理，不自动识别；超限后按暂停时间冷却，不会无限重试刷接口。"
    echo "      [1] 验证码模式       : ${WIZ_CAPTCHA_MODE}"
    echo "          manual=人工处理（默认）; local-command=调用本地识别命令;"
    echo "          external=外部识别服务（需在 config.json 显式配置安全字段）; disabled=关闭处理"
    echo "      [2] 最大尝试次数     : ${WIZ_CAPTCHA_MAX_ATTEMPTS}（1~10）"
    echo "      [3] 超限暂停         : $(wiz_captcha_pause_seconds) 秒（至少 1 秒，保存为毫秒）"
    echo "      [4] 本地识别命令     : ${WIZ_CAPTCHA_COMMAND:-未配置（选 local-command 前必须先配置）}"
    echo "      [0] 返回"
    echo "      说明: local-command 会把验证码临时图片路径传给命令，只读取 stdout 最后一行作为答案；"
    echo "            命令留空时 local-command 不可用，需在此或 config.json 里配置 CAPTCHA_COMMAND。"
    echo "            external 必须在 config.json 中显式填写安全字段，向导不收集/不显示任何密钥。"
    read -r -p "    请选择: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$ch" in
      1) echo "      请选择模式: [1] manual [2] local-command [3] external [4] disabled"
         read -r -p "    请选择 [1/2/3/4，回车保持]: " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
         case "$v" in
           1|manual)        WIZ_CAPTCHA_MODE="manual" ;;
           2|local-command) WIZ_CAPTCHA_MODE="local-command" ;;
           3|external)      WIZ_CAPTCHA_MODE="external" ;;
           4|disabled)      WIZ_CAPTCHA_MODE="disabled" ;;
           "") ;;
           *) warn_msg "无效选择，保持原值" ;;
         esac
         if [ "$WIZ_CAPTCHA_MODE" = "local-command" ] && [ -z "$WIZ_CAPTCHA_COMMAND" ]; then
           warn_msg "local-command 模式还没有配置本地识别命令，请选择 [4] 填写"
         fi ;;
      2) wiz_ask_int "最大尝试次数" "$WIZ_CAPTCHA_MAX_ATTEMPTS" 1 10; WIZ_CAPTCHA_MAX_ATTEMPTS="$REPLY" ;;
      3) def=$(( WIZ_CAPTCHA_PAUSE_MS / 1000 )); [ "$def" -lt 1 ] && def=1
         wiz_ask_int "暂停时间(秒，超过最大尝试后冷却)" "$def" 1 86400
         WIZ_CAPTCHA_PAUSE_MS=$(( REPLY * 1000 )) ;;
      4) echo "      命令会在调用时收到验证码临时图片路径作为参数，并需把答案写到 stdout 最后一行。"
         read -r -p "    本地识别命令 (留空=清除；local-command 模式需先配置): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
         WIZ_CAPTCHA_COMMAND="$v"
         if [ -n "$WIZ_CAPTCHA_COMMAND" ]; then
           ok_msg "已保存本地识别命令"
           [ "$WIZ_CAPTCHA_MODE" = "local-command" ] || echo "    提示: 当前模式是 ${WIZ_CAPTCHA_MODE}，切换到 local-command 后才会使用命令"
         else
           warn_msg "命令已清空；local-command 模式需要先配置命令才能识别"
         fi ;;
      0) return ;;
    esac
  done
}

wiz_edit_fstar() {
  local ch v
  while true; do
    wiz_header
    echo "    ---- 子币 / FStar（星辰计划） ----"
    echo "      FStar 是已上线子币，与 V9 母币在同一份单脚本里同时参与；共用浏览器/环境/错峰/验证码/抢位区间/延迟。"
    echo "      FStar 有独立房间列表、每日上限（与 V9 分开计数）和独立许可 API；门票以 FTS 支付，需先 approve FTS 给 FStar 队列。"
    echo "      [1] FStar 同时入场   : $(wiz_onoff "$WIZ_FSTAR_ENABLED")（默认开；FTS 不足/熔断/未开场自动跳过，不影响 V9 母币）"
    echo "      [2] FStar 房间       : ${WIZ_FSTAR_ROOMS}（0/1/2 已开放: 门票 3/10/30 FTS；3/4/5 暂未开放）"
    echo "      [3] FStar 每日上限   : ${WIZ_FSTAR_DAILY_ENTRY_LIMIT}（0=不额外限制；链上每日额度始终生效；与 V9 分开计数）"
    echo "      [4] FStar 队列地址   : ${WIZ_FSTAR_QUEUE_ADDR:-官方默认（留空）}"
    echo "      [5] FStar 许可 API   : ${WIZ_FSTAR_API_BASE:-官方默认（留空）}"
    echo "      [0] 返回"
    echo "      说明: FStar 官方门户 https://fatris.fans/fstar/ ；每房 100 席、2 名赢家、每地址每轮 1 席。"
    echo "            [4][5] 是高级项，留空=回落官方默认；FStar 也有自己的 circuitTripped 熔断与每日额度。"
    read -r -p "    请选择: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$ch" in
      1) wiz_ask_bool "启用 FStar 子币同时入场?" "$WIZ_FSTAR_ENABLED"; WIZ_FSTAR_ENABLED="$REPLY" ;;
      2) echo "      选择参与 FStar 的房间（可多选，英文逗号分隔；范围 0-5）"
         echo "        0 = 3 FTS    1 = 10 FTS    2 = 30 FTS    3/4/5 暂未开放"
         echo "      当前: ${WIZ_FSTAR_ROOMS}"
         read -r -p "    请输入(如 0 或 0,1,2；留空保持): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
         v="${v:-$WIZ_FSTAR_ROOMS}"; v="${v// /}"
         if [[ "$v" =~ ^[0-5](,[0-5])*$ ]]; then WIZ_FSTAR_ROOMS="$v"; else warn_msg "只能填 0~5，用英文逗号分隔，本次修改已放弃"; fi ;;
      3) wiz_ask_int "FStar 每日场次上限(0=不额外限制，链上每日额度始终生效)" "$WIZ_FSTAR_DAILY_ENTRY_LIMIT" 0 100000
         WIZ_FSTAR_DAILY_ENTRY_LIMIT="$REPLY" ;;
      4) echo "      当前: ${WIZ_FSTAR_QUEUE_ADDR:-官方默认（留空）}"
         echo "      官方默认 FStar lotteryQueue: 0x2DC7D8b407Da7d54433B0B81E628c5f769D700D1"
         echo "      高级项: 只有确认过的 FStar 队列地址才填；留空=回落官方默认。"
         read -r -p "    FStar 队列地址 (留空=官方默认): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
         WIZ_FSTAR_QUEUE_ADDR="$v"
         if [ -n "$WIZ_FSTAR_QUEUE_ADDR" ]; then ok_msg "已设置 FStar 队列地址"; else ok_msg "已清空，使用官方默认 FStar 队列地址"; fi ;;
      5) echo "      当前: ${WIZ_FSTAR_API_BASE:-官方默认（留空）}"
         echo "      官方默认 FStar 许可 API: https://fatris.fans/api/fstar-permit"
         echo "      高级项: 许可流程 challenge -> session -> permit；留空=回落官方默认。"
         read -r -p "    FStar 许可 API 基础地址 (留空=官方默认): " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
         WIZ_FSTAR_API_BASE="$v"
         if [ -n "$WIZ_FSTAR_API_BASE" ]; then ok_msg "已设置 FStar 许可 API"; else ok_msg "已清空，使用官方默认 FStar 许可 API"; fi ;;
      0) return ;;
    esac
  done
}

wiz_edit_account_limit() {
  local i n addr lim v
  wiz_header
  echo "    ---- 单账号每日场次限制 ----"
  echo "      为每个账号单独设置每天最多入场多少场。"
  echo "      输入 0 = 该账号不限制；留空 = 跟随全局设置。"
  echo "      当前全局: $(wiz_daily_text)"
  n=$(node -e 'try{console.log(JSON.parse(require("fs").readFileSync("wallets.json","utf8")).wallets.length)}catch(e){console.log(0)}' 2>/dev/null)
  if ! [[ "$n" =~ ^[0-9]+$ ]] || [ "$n" -eq 0 ]; then echo "    (还没有账号，先添加账号)"; sleep 1; return; fi
  for ((i=0;i<n;i++)); do
    addr=$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('wallets.json','utf8')).wallets[$i].ADDRESS)}catch(e){console.log('')}" 2>/dev/null)
    lim=$(node -e "try{const v=JSON.parse(require('fs').readFileSync('wallets.json','utf8')).wallets[$i].DAILY_ENTRY_LIMIT;console.log(v===undefined?'':v)}catch(e){console.log('')}" 2>/dev/null)
    echo "    [$((i+1))] ${addr}"
    read -r -p "         每账号场次上限 [当前:${lim:-跟随全局}]: " v || { echo; die "输入已结束(EOF)，配置向导退出"; }
    if [ -n "$v" ]; then
      if [[ "$v" =~ ^[0-9]+$ ]]; then
        node -e "
          const fs=require('fs');const d=JSON.parse(fs.readFileSync('wallets.json','utf8'));
          d.wallets[$i].DAILY_ENTRY_LIMIT=Number('$v');
          const t='wallets.json.tmp';fs.writeFileSync(t,JSON.stringify(d,null,2),{mode:0o600});
          try{fs.renameSync(t,'wallets.json')}finally{if(fs.existsSync(t))try{fs.unlinkSync(t)}catch(e){}}
        " || warn_msg "写入失败"
      else warn_msg "需为整数，跳过"; fi
    fi
  done
  ok_msg "单账号场次限制已更新"
  sleep 1
}

# ---- 推荐人自动检测(读链上 referrerOfV2) ----
detect_referrer() {
  printf '%s' "$1" | node -e '
const { JsonRpcProvider, Contract } = require("ethers");
(async () => {
  const fs = require("fs");
  const addr = fs.readFileSync(0, "utf8").trim();
  const abi = ["function referrerOfV2(address) view returns (address)"];
  // V9 队列仍保留 referrerOfV2；默认查 V9。若 config.json 里显式配置了 QUEUE_ADDR，则跟随它。
  let queue = "0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E";
  try {
    const cfg = JSON.parse(fs.readFileSync("config.json", "utf8"));
    if (typeof cfg.QUEUE_ADDR === "string" && /^0x[a-fA-F0-9]{40}$/.test(cfg.QUEUE_ADDR)) queue = cfg.QUEUE_ADDR;
  } catch (e) {}
  for (const u of ["https://bsc-rpc.publicnode.com", "https://bsc-dataseed3.bnbchain.org", "https://rpc-bsc.48.club"]) {
    try {
      const p = new JsonRpcProvider(u, 56, { staticNetwork: true });
      const c = new Contract(queue, abi, p);
      const r = await Promise.race([
        c.referrerOfV2(addr),
        new Promise((_, j) => setTimeout(() => j(new Error("timeout")), 12000))
      ]);
      console.log(r);
      process.exit(0);
    } catch (e) { }
  }
  console.log("");
})();
' 2>/dev/null
}

# ---- 账号管理 ----
wiz_add_account() {
  local pk addr ref
  wiz_header
  echo "    ---- 添加账号 ----"
  [ -f wallets.json ] || echo '{"wallets": []}' > wallets.json
  # read 在 stdin 到 EOF 时返回非 0 且变量为空，不处理会变成死循环刷错误
  while true; do
    read -r -s -p "    私钥 (64位hex，可不带0x，输入不显示): " pk || { echo; die "输入已结束(EOF)，配置向导退出"; }
    echo
    pk="${pk#0x}"
    if [[ "$pk" =~ ^[0-9a-fA-F]{64}$ ]]; then break; fi
    warn_msg "私钥格式错误(必须是 64 位十六进制)"
  done
  while true; do
    read -r -p "    钱包地址 (0x开头): " addr || { echo; die "输入已结束(EOF)，配置向导退出"; }
    if [[ "$addr" =~ ^0x[a-fA-F0-9]{40}$ ]]; then break; fi
    warn_msg "地址格式错误"
  done
  echo "    推荐人地址: 直接回车 = 自动检测链上绑定；确认没有推荐人可填 0x0000000000000000000000000000000000000000"
  while true; do
    read -r -p "    推荐人地址 [自动检测]: " ref || { echo; die "输入已结束(EOF)，配置向导退出"; }
    ref="${ref// /}"
    if [ -z "$ref" ]; then
      echo "    正在链上查询推荐关系..."
      ref="$(detect_referrer "$addr")"
      if [[ "$ref" =~ ^0x[a-fA-F0-9]{40}$ ]] && [ "${ref,,}" != "0x0000000000000000000000000000000000000000" ]; then
        ok_msg "已自动识别推荐人: $ref"
      else
        warn_msg "链上没有已绑定的推荐人，将使用零地址（无推荐人）"
        ref="0x0000000000000000000000000000000000000000"
      fi
      break
    fi
    if [[ "$ref" =~ ^0x[a-fA-F0-9]{40}$ ]]; then break; fi
    warn_msg "地址格式错误（0x + 40 位十六进制），或直接回车自动检测"
  done
  # 不再写入每个账号独立的抢位设置，统一由引导页的全局配置控制。
  # 私钥不放进环境变量(同用户可通过 /proc/<pid>/environ 读到)，改从 stdin 传
  printf '%s\n%s\n%s\n' "$pk" "$addr" "$ref" | node -e '
    const fs = require("fs");
    const lines = fs.readFileSync(0, "utf8").split("\n");
    const pk = (lines[0] || "").trim();
    const addr = (lines[1] || "").trim();
    const ref = (lines[2] || "").trim();
    // v1.7.1: 落盘前即时校验私钥是否对应该地址，避免错的私钥明文写进 wallets.json
    const { Wallet } = require("ethers");
    const derived = new Wallet("0x" + pk).address;
    if (derived.toLowerCase() !== addr.toLowerCase()) {
      console.error("私钥与地址不匹配(实际 " + derived + ")，未写入"); process.exit(3);
    }
    const d = JSON.parse(fs.readFileSync("wallets.json", "utf8"));
    if (d.wallets.some(w => String(w.ADDRESS).toLowerCase() === addr.toLowerCase())) {
      console.error("该地址已在列表中"); process.exit(2);
    }
    d.wallets.push({ PRIVATE_KEY: pk, ADDRESS: addr, REFERRER: ref });
    const tmp = "wallets.json.tmp";
    fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
    // rename 失败时别把明文私钥留在 .tmp 里
    try { fs.renameSync(tmp, "wallets.json"); }
    finally { if (fs.existsSync(tmp)) { try { fs.unlinkSync(tmp); } catch (e) { } } }
  ' || { warn_msg "写入失败(地址重复或文件异常)"; sleep 1; return; }
  chmod 600 wallets.json 2>/dev/null || true
  ok_msg "账号 $addr 已添加"
  sleep 1
}

wiz_clear_accounts() {
  local a
  read -r -p "    确认清空全部账号? 不可恢复 (y/N): " a
  case "$a" in
    [Yy]*) echo '{"wallets": []}' > wallets.json; chmod 600 wallets.json 2>/dev/null || true
           ok_msg "已清空" ;;
    *) echo "    已取消" ;;
  esac
  sleep 1
}

wiz_accounts() {
  local ch
  while true; do
    wiz_header
    echo "    ---- 账号管理 ----"
    node -e '
      try {
        const d = JSON.parse(require("fs").readFileSync("wallets.json","utf8"));
        if (!d.wallets.length) console.log("    (还没有账号)");
        d.wallets.forEach((w,i)=>console.log("    ["+(i+1)+"] "+w.ADDRESS+"   推荐人 "+w.REFERRER+"   场次限制 "+(w.DAILY_ENTRY_LIMIT===undefined?"跟随全局":w.DAILY_ENTRY_LIMIT)));
      } catch(e) { console.log("    (还没有账号)"); }
    ' 2>/dev/null
    echo "    ────────────────────────────────────────────────"
    echo "      [1] 添加账号    [2] 清空重录    [3] 场次限制    [0] 返回"
    read -r -p "    请选择: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$ch" in
      1) wiz_add_account ;;
      2) wiz_clear_accounts ;;
      3) wiz_edit_account_limit ;;
      0) return ;;
    esac
  done
}

wiz_defaults() {
  local a
  read -r -p "    恢复全部设置为默认值? (y/N): " a
  case "$a" in
    [Yy]*)
      WIZ_ROOMS="0,1,2"; WIZ_MIN="30"; WIZ_MAX="60"; WIZ_DELAY="0"
      WIZ_GAS_MODE="fixed"; WIZ_GAS_FIXED="0.05"; WIZ_GAS_MAX="10"; WIZ_GAS_MULT="1.25"
      WIZ_CLAIM="20"; WIZ_BNB="0.005"
      WIZ_MINER="0"; WIZ_MINER_USD="100"; WIZ_MINER_MODE="old"; WIZ_CLAIM_WIN="1"
      WIZ_FLEX="0"
      WIZ_BUY_ON="0"; WIZ_BUY_MAX_PRICE=""; WIZ_BUY_MAX_TOTAL=""
      WIZ_SELL_ON="0"; WIZ_SELL_MODE="fixed"; WIZ_SELL_PRICE=""; WIZ_SELL_AMOUNT=""
      WIZ_APPROVE_MODE="rounds"; WIZ_APPROVE_ROUNDS="1"; WIZ_APPROVE_USD=""
      WIZ_WEB_SYNC="0"; WIZ_WEB_FUNDS="0"
      WIZ_DAILY_LIMIT="0"
      WIZ_BROWSER_AUTO="1"; WIZ_BROWSER_AUTO_INSTALL="1"; WIZ_BROWSER_HEADLESS="1"
      WIZ_BROWSER_PATH=""; WIZ_BROWSER_PROXY=""; WIZ_BROWSER_ENV_VARY="1"; WIZ_BROWSER_STAGGER_MS="1200"
      WIZ_EXTENSION_MODE="auto"; WIZ_EXTENSION_DIR=""
      WIZ_CAPTCHA_MODE="manual"; WIZ_CAPTCHA_MAX_ATTEMPTS="3"; WIZ_CAPTCHA_PAUSE_MS="300000"; WIZ_CAPTCHA_COMMAND=""
      WIZ_FSTAR_ENABLED="1"; WIZ_FSTAR_ROOMS="0,1,2"; WIZ_FSTAR_DAILY_ENTRY_LIMIT="0"
      WIZ_FSTAR_QUEUE_ADDR="0x2DC7D8b407Da7d54433B0B81E628c5f769D700D1"
      WIZ_FSTAR_API_BASE="https://fatris.fans/api/fstar-permit"
      ok_msg "已恢复默认(尚未保存)" ;;
    *) echo "    已取消" ;;
  esac
  sleep 1
}

# ---- 保存 ----
wiz_commit() {
  local ov a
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
  WIZ_UPDATE_TOKEN="$WIZ_UPDATE_TOKEN" WIZ_AUTO_UPDATE="$WIZ_AUTO_UPDATE" \
  WIZ_WEB_SYNC="$WIZ_WEB_SYNC" WIZ_WEB_FUNDS="$WIZ_WEB_FUNDS" WIZ_DAILY_LIMIT="$WIZ_DAILY_LIMIT" \
  WIZ_BROWSER_AUTO="$WIZ_BROWSER_AUTO" WIZ_BROWSER_AUTO_INSTALL="$WIZ_BROWSER_AUTO_INSTALL" \
  WIZ_BROWSER_HEADLESS="$WIZ_BROWSER_HEADLESS" WIZ_BROWSER_PATH="$WIZ_BROWSER_PATH" \
  WIZ_BROWSER_PROXY="$WIZ_BROWSER_PROXY" WIZ_BROWSER_ENV_VARY="$WIZ_BROWSER_ENV_VARY" \
  WIZ_BROWSER_STAGGER_MS="$WIZ_BROWSER_STAGGER_MS" WIZ_EXTENSION_MODE="$WIZ_EXTENSION_MODE" \
  WIZ_EXTENSION_DIR="$WIZ_EXTENSION_DIR" WIZ_CAPTCHA_MODE="$WIZ_CAPTCHA_MODE" \
  WIZ_CAPTCHA_MAX_ATTEMPTS="$WIZ_CAPTCHA_MAX_ATTEMPTS" WIZ_CAPTCHA_PAUSE_MS="$WIZ_CAPTCHA_PAUSE_MS" \
  WIZ_CAPTCHA_COMMAND="$WIZ_CAPTCHA_COMMAND" WIZ_FSTAR_ENABLED="$WIZ_FSTAR_ENABLED" \
  WIZ_FSTAR_ROOMS="$WIZ_FSTAR_ROOMS" WIZ_FSTAR_DAILY_ENTRY_LIMIT="$WIZ_FSTAR_DAILY_ENTRY_LIMIT" \
  WIZ_FSTAR_QUEUE_ADDR="$WIZ_FSTAR_QUEUE_ADDR" WIZ_FSTAR_API_BASE="$WIZ_FSTAR_API_BASE" \
  node -e '
    const fs = require("fs");
    let c = {};
    try { c = JSON.parse(fs.readFileSync("config.json","utf8")); } catch(e) {}
    const e = process.env;
    c.ROOMS = String(e.WIZ_ROOMS || "0,1,2").split(",").map(s=>Number(s.trim())).filter(n=>!isNaN(n));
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
    c.UPDATE_TOKEN = String(e.WIZ_UPDATE_TOKEN || "").trim();
    // v1.7.1: 自动更新开关与 token 解绑 —— 公开仓库没有 token 也照样能检查更新
    c.AUTO_UPDATE = String(e.WIZ_AUTO_UPDATE) === "1";
    c.DAILY_ENTRY_LIMIT = Math.max(0, Math.floor(Number(e.WIZ_DAILY_LIMIT || 0)));
    c.WEB_AUTO_SYNC = String(e.WIZ_WEB_SYNC) === "1";             // 网页合约自动同步，默认关，用户可在 [16] 开
    c.WEB_SYNC_ALLOW_FUNDS_KEYS = String(e.WIZ_WEB_FUNDS) === "1"; // 资金字段写回，默认关，需用户显式开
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
    // 授权额度: 按U数写 APPROVE_USD(删 APPROVE_ROUNDS)；按场数反之
    if (String(e.WIZ_APPROVE_MODE) === "usd") {
      // v1.7.1: 0 = 全部余额已废弃；向导与引擎都回落到"按场数 1"
      const u = Number(String(e.WIZ_APPROVE_USD || "1").trim() || 1);
      if (u > 0) { c.APPROVE_USD = u; delete c.APPROVE_ROUNDS; }
      else { c.APPROVE_ROUNDS = 1; delete c.APPROVE_USD; }
    } else {
      c.APPROVE_ROUNDS = Math.max(1, Math.floor(Number(e.WIZ_APPROVE_ROUNDS || 1)));
      delete c.APPROVE_USD;
    }
    // ---- v1.9.0 追加: 浏览器自动化 / 扩展 / 验证码兜底 / FStar 子币 ----
    // 布尔写 true/false，数字写 number，字符串原样；只写这些新键，旧字段与未知字段保留
    c.BROWSER_AUTO = String(e.WIZ_BROWSER_AUTO) === "1";
    c.BROWSER_AUTO_INSTALL = String(e.WIZ_BROWSER_AUTO_INSTALL) === "1";
    c.BROWSER_HEADLESS = String(e.WIZ_BROWSER_HEADLESS) === "1";
    c.BROWSER_PATH = String(e.WIZ_BROWSER_PATH || "").trim();
    c.BROWSER_PROXY = String(e.WIZ_BROWSER_PROXY || "").trim();
    c.BROWSER_ENV_VARY = String(e.WIZ_BROWSER_ENV_VARY) === "1";
    const wizInt = (v, d, lo, hi) => {
      const n = Math.floor(Number(v));
      if (!Number.isFinite(n)) return d;
      if (n < lo) return lo;
      if (n > hi) return hi;
      return n;
    };
    c.BROWSER_STAGGER_MS = wizInt(e.WIZ_BROWSER_STAGGER_MS, 1200, 0, 30000);
    c.EXTENSION_MODE = ["auto","on","off"].indexOf(String(e.WIZ_EXTENSION_MODE)) >= 0 ? String(e.WIZ_EXTENSION_MODE) : "auto";
    c.EXTENSION_DIR = String(e.WIZ_EXTENSION_DIR || "").trim();
    c.CAPTCHA_MODE = ["manual","local-command","external","disabled"].indexOf(String(e.WIZ_CAPTCHA_MODE)) >= 0 ? String(e.WIZ_CAPTCHA_MODE) : "manual";
    c.CAPTCHA_MAX_ATTEMPTS = wizInt(e.WIZ_CAPTCHA_MAX_ATTEMPTS, 3, 1, 10);
    c.CAPTCHA_PAUSE_MS = wizInt(e.WIZ_CAPTCHA_PAUSE_MS, 300000, 1000, Number.MAX_SAFE_INTEGER);
    c.CAPTCHA_COMMAND = String(e.WIZ_CAPTCHA_COMMAND || "").trim();
    c.FSTAR_ENABLED = String(e.WIZ_FSTAR_ENABLED) === "1";
    // FSTAR_ROOMS 与 ROOMS 一样存成数字数组；load 时 node 的 put 会转成逗号字符串
    c.FSTAR_ROOMS = String(e.WIZ_FSTAR_ROOMS || "0,1,2").split(",").map(s=>Number(s.trim())).filter(n=>Number.isInteger(n) && n>=0 && n<=5);
    c.FSTAR_DAILY_ENTRY_LIMIT = wizInt(e.WIZ_FSTAR_DAILY_ENTRY_LIMIT, 0, 0, Number.MAX_SAFE_INTEGER);
    c.FSTAR_QUEUE_ADDR = String(e.WIZ_FSTAR_QUEUE_ADDR || "").trim();
    c.FSTAR_API_BASE = String(e.WIZ_FSTAR_API_BASE || "").trim();
    const tmp = "config.json.tmp";
    fs.writeFileSync(tmp, JSON.stringify(c, null, 2) + "\n");
    // rename 失败时清掉 .tmp，别在目录里留垃圾
    try { fs.renameSync(tmp, "config.json"); }
    finally { if (fs.existsSync(tmp)) { try { fs.unlinkSync(tmp); } catch (e) { } } }
  ' || { warn_msg "写入 config.json 失败"; sleep 1; return 1; }

  # 老版本会在每个账号里存 SNIPE_MIN/MAX/DELAY，它们会覆盖全局设置 -> 提示统一
  ov="$(node -e '
    try {
      const d = JSON.parse(require("fs").readFileSync("wallets.json","utf8"));
      console.log(d.wallets.filter(w => w.SNIPE_MIN_COUNT!==undefined || w.SNIPE_MAX_COUNT!==undefined || w.SNIPE_DELAY_MS!==undefined).length);
    } catch(e) { console.log(0); }
  ' 2>/dev/null || echo 0)"
  if [ "${ov:-0}" -gt 0 ]; then
    echo ""
    warn_msg "有 ${ov} 个账号带独立抢位设置，会覆盖上面的全局值"
    read -r -p "    改为统一使用全局设置? (Y/n): " a
    case "$a" in
      [Nn]*) echo "    保留账号独立设置(全局值对这些账号不生效)" ;;
      *) node -e '
        const fs = require("fs");
        const d = JSON.parse(fs.readFileSync("wallets.json","utf8"));
        d.wallets.forEach(w => { delete w.SNIPE_MIN_COUNT; delete w.SNIPE_MAX_COUNT; delete w.SNIPE_DELAY_MS; });
        const tmp = "wallets.json.tmp";
        fs.writeFileSync(tmp, JSON.stringify(d, null, 2), { mode: 0o600 });
        // rename 失败时清掉 .tmp：Git Bash on Windows 上 chmod 无效，残留就是明文私钥
        try { fs.renameSync(tmp, "wallets.json"); }
        finally { if (fs.existsSync(tmp)) { try { fs.unlinkSync(tmp); } catch (e) { } } }
      ' && ok_msg "已统一为全局设置" ;;
    esac
  fi
  return 0
}

wiz_menu() {
  echo "      [1] 参与房间          [2] 抢位人数区间"
  echo "      [3] 抢单延迟          [4] 手续费 / Gas"
  echo "      [5] 领取返利间隔      [6] 最低 BNB 余额"
  echo "      [7] 账号管理          [8] 恢复默认值"
  echo "      [9] 中奖处理/组矿机   [10] 自动更新开关 / Token"
  echo "      [11] 灵活资金决策     [12] 保存并退出"
  echo "      [13] FTS自动买入      [14] FTS自动卖出"
  echo "      [15] 授权额度       [16] 网页合约同步"
  echo "      [17] 每日场次限制"
  echo "      [18] 浏览器自动化     [19] 验证码兜底"
  echo "      [20] 子币 / FStar（星辰计划）"
  echo "      [0] 不保存退出"
  echo "  ────────────────────────────────────────────────────"
}

wizard_main() {
  local ch
  wiz_load
  while true; do
    wiz_header
    wiz_menu
    read -r -p "    请选择: " ch || { echo; die "输入已结束(EOF)，配置向导退出"; }
    case "$ch" in
      1) wiz_edit_rooms ;;
      2) wiz_edit_range ;;
      3) wiz_edit_delay ;;
      4) wiz_edit_gas ;;
      5) wiz_edit_claim ;;
      6) wiz_edit_bnb ;;
      7) wiz_accounts ;;
      8) wiz_defaults ;;
      9) wiz_edit_miner ;;
      10) wiz_edit_update ;;
      11) wiz_edit_flex ;;
      13) wiz_edit_buy ;;
      14) wiz_edit_sell ;;
      15) wiz_edit_approve ;;
      16) wiz_edit_web ;;
      17) wiz_edit_daily ;;
      18) wiz_edit_browser ;;
      19) wiz_edit_captcha ;;
      20) wiz_edit_fstar ;;
      12) if wiz_commit; then return 0; fi ;;
      0) echo ""; echo "  已退出，未做任何修改"; return 1 ;;
      *) ;;
    esac
  done
}

# ---- 进入引导页 ----
if [ "$DO_INIT" = 1 ] || [ "$DO_WIZARD" = 1 ] || [ ! -f wallets.json ]; then
  echo -e "\e[33m[3/5] 配置向导...\e[0m"
  if [ ! -t 0 ] && [ "${FTS_ALLOW_PIPE_INIT:-0}" != "1" ]; then
    die "配置向导需要交互式终端。请在终端里直接执行: bash autofts.sh --init"
  fi
  if wizard_main; then
    echo ""
    ok_msg "配置已保存到 config.json（账号在 wallets.json）"
    echo "  当前设置: 房间=$(wiz_rooms_text) 抢位=${WIZ_MIN}~${WIZ_MAX} 延迟=${WIZ_DELAY}ms 手续费=$(wiz_gas_text)"
    # 自动加密: 设了 FTS_WALLET_PASSWORD 就加密，没设就跳过(不阻断)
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

node -e '
  const fs=require("fs");
  let d;
  try { d = JSON.parse(fs.readFileSync("wallets.json","utf8")); }
  catch (e) { console.error("wallets.json 不是合法的 JSON: " + e.message); process.exit(1); }
  // 加密钱包没有明文 wallets 字段: 外壳无法在这里数账号，交给 core.js 用
  // FTS_WALLET_PASSWORD 解密后再做同样的校验，别在这里 die 掉。
  if (d && d.encrypted === true) {
    if (!process.env.FTS_WALLET_PASSWORD) {
      console.error("wallets.json 已加密，但未设置 FTS_WALLET_PASSWORD，引擎将无法解密");
      process.exit(1);
    }
    console.log("钱包已加密，账号校验交由引擎解密后进行");
    process.exit(0);
  }
  if(!d || !Array.isArray(d.wallets) || d.wallets.length===0){ console.error("wallets.json 中没有账号"); process.exit(1); }
  console.log(`已加载 ${d.wallets.length} 个账号配置`);
' || die "wallets.json 无效/无账号，请执行 --init；加密钱包请设置 FTS_WALLET_PASSWORD"

# ==============================================================
echo -e "\e[33m[4/5] 设备保活...\e[0m"
# 只有真正要长时间运行的模式才拿唤醒锁；selftest/短期任务不拿，避免白耗电
case "$MODE" in
  run|dry-run) acquire_wake ;;
  *) echo "模式 $MODE 不需要长时间挂机，跳过唤醒锁(不耗电)" ;;
esac

# ==============================================================
echo -e "\e[33m[5/5] 启动引擎 (模式: $MODE)...\e[0m"
echo "--------------------------------------------------------"

if [ "$MODE" = "selftest" ]; then
  node core.js selftest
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
