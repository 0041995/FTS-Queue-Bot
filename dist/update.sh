#!/bin/bash
# 一键更新: 获取最新 update.js 并原地替换 autofts.sh
# 用法: bash update.sh
# 私有仓库: 在配置向导里设置 GitHub Token(自动加密为 UPDATE_TOKEN_ENC) 或 export FTS_UPDATE_TOKEN=...
# v1.7.1: 版本只从文件头注释精确读取、下载走 browser_download_url、403 明确区分限流
# v1.10.0: browser_download_url 对私有仓库 404 时回退 API asset 端点(asset.url + Accept: octet-stream)
# v1.11.0: 缺 Node/npm 时自动安装(更新系统包管理器 / Termux pkg / 国内镜像下载官方 Node 到 runtime/node)；
#          config.json 的 UPDATE_TOKEN_ENC 用本目录 secret.key 解密(与主脚本同一套 ftssec1 AES-GCM)
set -u
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$DIR" || exit 1

# --- Node.js / npm 自动检查与安装 (v1.11.0: 更新脚本也能在系统过旧或无 npm 的环境里自动装好依赖) ---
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
termux_install_node() {
  local i
  for i in 1 2 3; do
    echo "  正在安装 nodejs-lts（第 $i 次）..."
    pkg update -y >/dev/null 2>&1 || true
    if pkg install -y nodejs-lts; then
      node_ok && return 0
    fi
    sleep 3
  done
  return 1
}
linux_pkg_update_install() {
  # 刷新包索引/系统并尝试安装基础工具与 Node/npm(旧系统常见 index 过期导致找不到 nodejs 18+)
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
  tmpdir="$DIR/runtime/.node-dl"
  mkdir -p "$tmpdir" "$DIR/runtime" || return 1
  for ver in v22.14.0 v20.19.0 v18.20.4; do
    for base in "https://npmmirror.com/mirrors/node" "https://mirrors.tuna.tsinghua.edu.cn/nodejs-release" "https://nodejs.org/dist"; do
      tarball="node-${ver}-linux-${arch}.tar.gz"
      url="${base}/${ver}/${tarball}"
      echo "  尝试下载 Node.js ${ver} (linux-${arch}): ${base}"
      if download_file "$url" "$tmpdir/$tarball"; then
        rm -rf "$DIR/runtime/node"
        mkdir -p "$DIR/runtime/node"
        if tar -xzf "$tmpdir/$tarball" -C "$DIR/runtime/node" --strip-components=1 2>/dev/null && [ -x "$DIR/runtime/node/bin/node" ]; then
          export PATH="$DIR/runtime/node/bin:$PATH"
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
  if have_cmd node && node_ok && node_major_ok; then
    # node 可用即可跑更新器；npm 缺失只影响后续依赖安装，这里尽量补上
    if have_cmd npm && npm -v >/dev/null 2>&1; then return 0; fi
  fi
  if have_cmd node && ! node_ok; then
    echo "[!] node 存在但无法运行(Termux 升级后 ABI 不匹配很常见)，尝试自动修复..."
  elif have_cmd node && ! node_major_ok; then
    echo "[!] Node 版本过低 ($(node -v 2>&1))，需要 >= 18，尝试自动升级..."
  elif ! have_cmd node; then
    echo "[!] 未找到 Node.js，尝试自动安装..."
  else
    echo "[!] npm 不可用，尝试自动修复..."
  fi
  local is_termux=0
  case "${PREFIX:-}" in *com.termux*) is_termux=1 ;; esac
  if [ "$is_termux" = 1 ] && have_cmd pkg; then
    pkg update -y >/dev/null 2>&1 || true
    pkg upgrade -y >/dev/null 2>&1 || true
    if ! (have_cmd node && node_ok && node_major_ok); then termux_install_node || true; fi
    if have_cmd node && node_ok && node_major_ok && ! npm -v >/dev/null 2>&1; then
      pkg install -y npm >/dev/null 2>&1 || pkg reinstall -y nodejs-lts >/dev/null 2>&1 || true
    fi
    if have_cmd node && node_ok && node_major_ok; then
      [ -n "${PREFIX:-}" ] && export PATH="$PREFIX/bin:$PATH"
      return 0
    fi
    echo "  Node.js 自动安装失败。Termux 可手动: termux-change-repo && pkg update && pkg upgrade -y && pkg install -y nodejs-lts npm"
    return 1
  fi
  linux_pkg_update_install || true
  if have_cmd node && node_ok && node_major_ok; then return 0; fi
  echo "[!] 系统包管理器未提供可用的 Node 18+，尝试下载 Node.js 官方二进制(国内镜像)..."
  if install_node_binary && have_cmd node && node_ok && node_major_ok; then
    echo "[OK] 已自动安装 Node $(node -v) 到 $DIR/runtime/node"
    return 0
  fi
  return 1
}
if ! ensure_node_npm; then
  echo "[FATAL] Node.js 18+ 不可用且自动安装失败；Linux/Termux 请检查网络后重试(或手动安装 nodejs 18+)"
  exit 1
fi

node - "$DIR" <<'NODE'
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const dir = process.argv[2];
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch (e) { }
const repo = process.env.FTS_UPDATE_REPO || cfg.UPDATE_REPO || '0041995/FTS-Queue-Bot';
// v1.11.0: 与主脚本同一套自动加密(ftssec1:<base64 json>, scrypt+AES-256-GCM, 密钥为同目录 secret.key)
function readSecretKey() {
  try {
    const raw = fs.readFileSync(path.join(dir, 'secret.key'), 'utf8').trim();
    if (/^[0-9a-fA-F]{64,}$/.test(raw) && raw.length % 2 === 0) return raw.toLowerCase();
  } catch (e) { }
  return '';
}
function decryptConfigSecret(blob) {
  if (typeof blob !== 'string' || !blob.startsWith('ftssec1:')) return '';
  const secret = readSecretKey();
  if (!secret) return '';
  try {
    const env = JSON.parse(Buffer.from(blob.slice(8), 'base64').toString('utf8'));
    const key = crypto.scryptSync(secret, Buffer.from(env.salt, 'hex'), 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'hex'));
    d.setAuthTag(Buffer.from(env.tag, 'hex'));
    const out = Buffer.concat([d.update(Buffer.from(env.data, 'hex')), d.final()]).toString('utf8');
    key.fill(0);
    return out;
  } catch (e) { return ''; }
}
function getToken() {
  if (process.env.FTS_UPDATE_TOKEN) return process.env.FTS_UPDATE_TOKEN;
  const enc = decryptConfigSecret(cfg.UPDATE_TOKEN_ENC);
  if (enc) return enc;
  if (typeof cfg.UPDATE_TOKEN === 'string' && cfg.UPDATE_TOKEN) return cfg.UPDATE_TOKEN;
  return '';
}
const token = getToken();
const API_BASE = String(process.env.FTS_GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
(async () => {
  const h = { 'User-Agent': 'fts-updater', Accept: 'application/vnd.github+json' };
  if (token) h.Authorization = 'Bearer ' + token;
  const r = await fetch(`${API_BASE}/repos/${repo}/releases/latest`, { headers: h });
  if (!r.ok) {
    if (r.status === 403 || r.status === 429) {
      console.error('获取版本失败: HTTP ' + r.status + '（GitHub API 限流，请稍后重试；公开仓库无需 token）');
    } else if (r.status === 404) {
      console.error('获取版本失败: HTTP 404（私有仓库请在配置向导里设置 GitHub Token，会自动加密保存）');
    } else {
      console.error('获取版本失败: HTTP ' + r.status);
    }
    process.exit(1);
  }
  const rel = await r.json();
  const a = (rel.assets || []).find(x => x.name === 'update.js');
  if (!a) { console.error('该版本未附带 update.js，请改用 autofts.sh --update'); process.exit(1); }
  // 先试 browser_download_url(公开仓库 CDN 直链)；私有仓库该链接会 404，回退 API asset 端点
  const tries = [];
  if (a.browser_download_url) tries.push({ url: a.browser_download_url, headers: { 'User-Agent': 'fts-updater' } });
  if (a.url) tries.push({ url: a.url, headers: Object.assign({ 'User-Agent': 'fts-updater', Accept: 'application/octet-stream' }, token ? { Authorization: 'Bearer ' + token } : {}) });
  let buf = null, lastErr = '';
  for (const t of tries) {
    try {
      const d = await fetch(t.url, { headers: t.headers, redirect: 'follow' });
      if (d.ok) { buf = Buffer.from(await d.arrayBuffer()); break; }
      lastErr = 'HTTP ' + d.status;
    } catch (e) { lastErr = e.message; }
  }
  if (!buf) { console.error('下载 update.js 失败: ' + lastErr); process.exit(1); }
  const digest = String(a.digest || '').replace(/^sha256:/i, '').toLowerCase();
  if (digest && digest !== crypto.createHash('sha256').update(buf).digest('hex')) {
    console.error('update.js 与 GitHub API digest 不一致，已拒绝写入'); process.exit(1);
  }
  fs.writeFileSync(path.join(dir, 'update.js'), buf);
  console.log('已获取更新器，目标版本 ' + rel.tag_name);
})().catch(e => { console.error('网络错误: ' + e.message); process.exit(1); });
NODE

# v1.7.1: 只匹配文件头注释里的三段版本号，正文注释里出现其它版本号也不会取错
CUR="$(node -e '
const fs=require("fs");
const s=fs.readFileSync(process.argv[1],"utf8");
const m=s.match(/^#\s*FTS[^\n]*\bv(\d+\.\d+\.\d+)\b/m);
process.stdout.write(m?m[1]:"0.0.0");
' autofts.sh 2>/dev/null || echo 0.0.0)"
node update.js --apply --current="${CUR:-0.0.0}" --asset=autofts.sh
