#requires -Version 5.1
# 一键更新: 获取最新 update.js 并原地替换 autofts.ps1
# 用法: powershell -ExecutionPolicy Bypass -File .\update.ps1
# 私有仓库: 在配置向导里设置 GitHub Token(自动加密为 UPDATE_TOKEN_ENC) 或设置环境变量 FTS_UPDATE_TOKEN
# v1.7.1: 版本只从文件头注释精确读取、下载走 browser_download_url、403 明确区分限流
# v1.10.0: browser_download_url 对私有仓库 404 时回退 API asset 端点
# v1.11.0: 缺 Node 时自动安装(winget / 国内镜像下载官方 Node 包到 runtime\node)；
#          config.json 的 UPDATE_TOKEN_ENC 用本目录 secret.key 解密(与主脚本同一套 ftssec1 AES-GCM)

$ErrorActionPreference = 'Continue'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location -LiteralPath $dir
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

# --- Node.js 自动检查与安装 ---
function Test-NodeOk {
    param([string]$Exe)
    if (-not $Exe -or -not (Test-Path -LiteralPath $Exe)) { return $false }
    try {
        $v = & $Exe -v 2>$null
        if ("$v" -match '^v(\d+)' -and [int]$Matches[1] -ge 18) { return $true }
    } catch { }
    return $false
}
function Find-NodeExe {
    $c = Get-Command node -ErrorAction SilentlyContinue
    if ($c -and (Test-NodeOk $c.Source)) { return $c.Source }
    $cands = @()
    if ($env:ProgramFiles) { $cands += (Join-Path $env:ProgramFiles 'nodejs\node.exe') }
    if (${env:ProgramFiles(x86)}) { $cands += (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe') }
    if ($env:LOCALAPPDATA) { $cands += (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe') }
    $cands += (Join-Path $dir 'runtime\node\node.exe')
    foreach ($p in $cands) { if (Test-NodeOk $p) { return $p } }
    return $null
}
function Download-File {
    param([string]$Url, [string]$Dest)
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch { }
    try {
        $wc = New-Object System.Net.WebClient
        $wc.Headers.Add('User-Agent', 'FTS-Queue-Bot')
        $wc.DownloadFile($Url, $Dest)
        if ((Test-Path -LiteralPath $Dest) -and ((Get-Item -LiteralPath $Dest).Length -gt 1024)) { return $true }
    } catch { }
    return $false
}
$nodeExe = Find-NodeExe
if (-not $nodeExe) {
    Write-Host "[!] 未找到 Node.js 18+，尝试自动安装(winget / 国内镜像下载官方 Node 包)..."
    $wg = Get-Command winget -ErrorAction SilentlyContinue
    if ($wg) {
        try {
            Write-Host "  尝试 winget install OpenJS.NodeJS.LTS ..."
            & $wg.Source install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements 2>&1 | Out-Null
        } catch { }
        $nodeExe = Find-NodeExe
    }
    if (-not $nodeExe) {
        $arch = 'x64'
        try { if ($env:PROCESSOR_ARCHITECTURE -match 'ARM64') { $arch = 'arm64' } } catch { }
        if ($arch -eq 'arm64') { $versions = @('v22.14.0', 'v20.19.0') } else { $versions = @('v22.14.0', 'v20.19.0', 'v18.20.4') }
        $mirrors = @('https://npmmirror.com/mirrors/node', 'https://mirrors.tuna.tsinghua.edu.cn/nodejs-release', 'https://nodejs.org/dist')
        if ($env:FTS_NODE_MIRRORS) { $mirrors = @($env:FTS_NODE_MIRRORS -split '\s+' | Where-Object { $_ }) }
        $runtimeRoot = Join-Path $dir 'runtime'
        $nodeDir = Join-Path $runtimeRoot 'node'
        try { if (-not (Test-Path -LiteralPath $runtimeRoot)) { New-Item -ItemType Directory -Path $runtimeRoot -Force | Out-Null } } catch { }
        foreach ($ver in $versions) {
            $zipName = "node-$ver-win-$arch.zip"
            foreach ($m in $mirrors) {
                $url = "$($m.TrimEnd('/'))/$ver/$zipName"
                $zip = Join-Path $runtimeRoot $zipName
                Write-Host "  下载 Node $ver ($arch): $m"
                if (-not (Download-File $url $zip)) { continue }
                $tmpDir = Join-Path $runtimeRoot 'extract-tmp'
                try { if (Test-Path -LiteralPath $tmpDir) { Remove-Item -LiteralPath $tmpDir -Recurse -Force } } catch { }
                try { Expand-Archive -LiteralPath $zip -DestinationPath $tmpDir -Force } catch { Write-Host "[!] 解压失败: $($_.Exception.Message)"; continue }
                $inner = @(Get-ChildItem -LiteralPath $tmpDir -Directory | Select-Object -First 1)
                if ($inner.Count -eq 0) { continue }
                try { if (Test-Path -LiteralPath $nodeDir) { Remove-Item -LiteralPath $nodeDir -Recurse -Force } } catch { }
                try { Move-Item -LiteralPath $inner[0].FullName -Destination $nodeDir } catch { }
                try { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue } catch { }
                try { Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue } catch { }
                $cand = Join-Path $nodeDir 'node.exe'
                if (Test-NodeOk $cand) {
                    try {
                        $cur = [Environment]::GetEnvironmentVariable('Path', 'User')
                        if (-not $cur) { $cur = '' }
                        $parts = @($cur -split ';' | Where-Object { $_ -and ($_.TrimEnd('\') -ne $nodeDir.TrimEnd('\')) })
                        $parts += $nodeDir
                        [Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')
                    } catch { }
                    $nodeExe = $cand
                    break
                }
            }
            if ($nodeExe) { break }
        }
    }
}
if (-not $nodeExe) {
    Write-Host "[FATAL] 未找到 Node.js 18+，自动安装失败。请检查网络后重试，或手动安装: https://nodejs.org/" -ForegroundColor Red
    exit 1
}
$nodeDirActual = Split-Path -Parent $nodeExe
if ($env:Path -notlike "*$nodeDirActual*") { $env:Path = "$nodeDirActual;$env:Path" }

$boot = @'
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
  if (!a) { console.error('该版本未附带 update.js，请改用 autofts.ps1 --update'); process.exit(1); }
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
'@

[System.IO.File]::WriteAllText((Join-Path $dir '.update-boot.js'), $boot, (New-Object System.Text.UTF8Encoding($false)))
try {
    & $nodeExe (Join-Path $dir '.update-boot.js') $dir
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Remove-Item -LiteralPath (Join-Path $dir '.update-boot.js') -Force -ErrorAction SilentlyContinue
}

# v1.7.1: 只在文件头前几行找版本号，不再用首个出现的三段版本号
$cur = '0.0.0'
if (Test-Path -LiteralPath 'autofts.ps1') {
    $head = (Get-Content -LiteralPath 'autofts.ps1' -TotalCount 8) -join "`n"
    $m = [regex]::Match($head, 'v(\d+\.\d+\.\d+)')
    if ($m.Success) { $cur = $m.Groups[1].Value }
}
& $nodeExe (Join-Path $dir 'update.js') --apply --current=$cur --asset=autofts.ps1
exit $LASTEXITCODE
