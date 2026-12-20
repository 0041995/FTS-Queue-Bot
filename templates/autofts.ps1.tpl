#Requires -Version 5.1
<#
    FTS 多账号自动打金脚本 - Windows 版 v@@VERSION@@
    同一个文件同时兼容 PowerShell 5.1 (Desktop) 与 PowerShell 7 (Core)

    用法:
      powershell -ExecutionPolicy Bypass -File autofts.ps1 --init
      pwsh -File autofts.ps1 --run

    模式与 autofts.sh 完全一致:
      --probe / --selftest / --dry-run / --run / --init / --settings / --stop / --help

    说明: 引擎逻辑内嵌在本文件里(core.js / probe.js)，运行时释放到同目录。
          config.json / wallets.json 与 Linux 版通用，可直接互相拷贝。
#>

$ErrorActionPreference = 'Continue'
$ProgressPreference    = 'SilentlyContinue'

# 告诉内嵌的 core.js/probe.js "我是被哪个启动器拉起来的"，用于提示文案
$env:FTS_LAUNCHER = 'ps1'

# ============================================================
# 兼容层: PS 5.1 与 PS 7 的差异全部集中在这里
# ============================================================
$Script:IsPS7 = ($PSVersionTable.PSVersion.Major -ge 6)
$Script:PSVer = $PSVersionTable.PSVersion.ToString()

# 控制台编码: PS 5.1 默认是系统代码页(中文 GBK)，不改成 UTF-8 中文会乱码
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }
try { $OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

$Script:ScriptPath = $MyInvocation.MyCommand.Definition
if (-not $Script:ScriptPath) { $Script:ScriptPath = $PSCommandPath }
$Script:WorkDir = Split-Path -Parent $Script:ScriptPath
Set-Location -LiteralPath $Script:WorkDir

$Script:LogDir   = Join-Path $Script:WorkDir 'logs'
if (-not (Test-Path -LiteralPath $Script:LogDir)) { New-Item -ItemType Directory -Path $Script:LogDir -Force | Out-Null }
$Script:PidFile  = Join-Path $Script:LogDir 'engine.pid'
$Script:StopFlag = Join-Path $Script:LogDir '.stop'
$Script:TmpJsDir = Join-Path $Script:LogDir '.js'
if (-not (Test-Path -LiteralPath $Script:TmpJsDir)) { New-Item -ItemType Directory -Path $Script:TmpJsDir -Force | Out-Null }

# Windows 上用记事本/Set-Content 存成 "UTF-8 带 BOM" 时，JSON.parse 会直接抛错、
# 整份配置被静默忽略。启动时统一把 BOM 去掉，一劳永逸。
function Repair-JsonBom {
    param([string]$Name)
    $f = Join-Path $Script:WorkDir $Name
    if (-not (Test-Path -LiteralPath $f)) { return }
    try {
        $b = [System.IO.File]::ReadAllBytes($f)
        if ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF) {
            $txt = [System.Text.Encoding]::UTF8.GetString($b, 3, $b.Length - 3)
            [System.IO.File]::WriteAllText($f, $txt, (New-Object System.Text.UTF8Encoding($false)))
            Write-Host "已移除 BOM: $Name"
        }
    } catch { }
}
Repair-JsonBom 'config.json'
Repair-JsonBom 'wallets.json'

# Windows 上 chmod 只影响"只读"位，不等于权限保护。
# wallets.json 里就是明文私钥，必须用 ACL 锁到只有当前用户能读。
function Set-FileAcl {
    param([string]$Name)
    $f = Join-Path $Script:WorkDir $Name
    if (-not (Test-Path -LiteralPath $f)) { return }
    try {
        $acl = Get-Acl -LiteralPath $f
        # 目标: 当前用户 + SYSTEM + Administrators 三个，其他(Everyone/Users)一律去掉。
        # 不能只留当前用户: 备份(VSS)、杀软、管理员运维都读不到，属于安全过头。
        # 用 SID 比较，避免中文系统 / 非英文 locale 下名字对不上。
        $want = @(
            [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value,
            'S-1-5-18',      # SYSTEM
            'S-1-5-32-544'   # Administrators
        )
        # IdentityReference 通常是 NTAccount(名字)，要 Translate 成 SID 才能和 $want 比
        $have = @($acl.Access | ForEach-Object {
            try { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value }
            catch { $_.IdentityReference.Value }
        })
        # 已经断过继承、且这三个都在，就别再动: 用户可能手动加过审计/备份用的 ACE，
        # 每次启动都重设会把它们打掉
        if ($acl.AreAccessRulesProtected) {
            $missing = @($want | Where-Object { $have -notcontains $_ })
            if ($missing.Count -eq 0) { return }
        }
        $acl.SetAccessRuleProtection($true, $false)   # 断开继承并清空继承来的规则
        foreach ($sid in $want) {
            $acl.SetAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule(
                (New-Object System.Security.Principal.SecurityIdentifier($sid)), 'FullControl', 'Allow')))
        }
        Set-Acl -LiteralPath $f -AclObject $acl
    } catch {
        Write-WarnMsg "无法收紧 $Name 的权限(非 NTFS 盘或权限不足)，该文件可能对其他用户可读"
    }
}
Set-FileAcl 'wallets.json'
Set-FileAcl 'config.json'

# 清掉上次遗留的临时 .js（正常只有十来个，别让它无限增长）
Get-ChildItem -Path $Script:TmpJsDir -Filter '*.js' -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-1) } |
    Remove-Item -Force -ErrorAction SilentlyContinue

# ============================================================
# 输出
# ============================================================
function Write-Ok      { param([string]$m) Write-Host "[OK]    $m" -ForegroundColor Green }
function Write-WarnMsg { param([string]$m) Write-Host "[!]     $m" -ForegroundColor Yellow }
function Write-ErrMsg  { param([string]$m) Write-Host "[X]     $m" -ForegroundColor Red }
function Write-Die     { param([string]$m) Write-Host "[FATAL] $m" -ForegroundColor Red; exit 1 }
function Write-Step    { param([string]$m) Write-Host $m -ForegroundColor Cyan }

# 菜单读取: 管道/文件输入到 EOF 时 Read-Host 会一直返回空串，
# 不拦住就是无限刷屏。交互式终端里按回车是合法操作，不能误判。
function Read-Menu {
    param([string]$Prompt)
    $v = Read-Host $Prompt
    if ([Console]::IsInputRedirected -and [string]::IsNullOrEmpty($v)) {
        Write-Die "输入已结束(EOF)，配置向导退出"
    }
    return $v
}

# ============================================================
# 帮助
# ============================================================
function Show-Usage {
    Write-Host @'
用法: powershell -ExecutionPolicy Bypass -File autofts.ps1 [模式]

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
  GAS_GWEI           固定 gas 价，默认 0.05；写 null 则改为自动(按链上价 x GAS_MULT)
  CLAIM_INTERVAL_MS  领取返利扫描间隔，默认 20000
  MIN_BNB_GAS        最低 BNB 提醒阈值，默认 0.005
  MINING_CLAIM_MS    矿机产出领取扫描间隔，默认 45000（只要可领就立刻领）
  MINER_ENABLED      是否自动组矿机；MINER_MODE=old/new/both
  外联域名          BSC RPC/WSS、fatris.fans、api.github.com、国内npm镜像(npmmirror/华为云/腾讯云)
  UPDATE_TOKEN       可选：仅私有仓库需要的 GitHub 只读 token；公开仓库无需 token
  AUTO_UPDATE        是否启用自动更新（默认关，需在 --init 的 [10] 显式开启）
  UPDATE_CHECK_MS    自动更新检查间隔，默认 1200000（20 分钟，仅在空闲窗口替换）
'@
    exit 0
}

# ============================================================
# 停止引擎
# ============================================================
function Stop-Engine {
    # 先落停止标志: 即使 PID 丢失/被复用，外层循环也会退出
    try { Set-Content -LiteralPath $Script:StopFlag -Value '' -Encoding ASCII -Force -ErrorAction SilentlyContinue } catch { }

    $shellPid = 0; $nodePid = 0; $found = $false
    if (Test-Path -LiteralPath $Script:PidFile) {
        foreach ($line in (Get-Content -LiteralPath $Script:PidFile -ErrorAction SilentlyContinue)) {
            if ($line -match '^shell=(\d+)') { $shellPid = [int]$Matches[1] }
            if ($line -match '^node=(\d+)')  { $nodePid  = [int]$Matches[1] }
        }
    }

    # PID 复用防护: 必须能读到命令行、且确实是本脚本，才敢 kill。
    # 读不到命令行时(权限/CIM 异常)宁可不动手 —— PID 复用误杀别的进程，
    # 比 --stop 少停一次严重得多。
    $shellOk = $false
    if ($shellPid -gt 0 -and (Get-Process -Id $shellPid -ErrorAction SilentlyContinue)) {
        $ci = Get-CimInstance Win32_Process -Filter "ProcessId=$shellPid" -ErrorAction SilentlyContinue
        if ($ci -and $ci.CommandLine) {
            if ($ci.CommandLine -match 'autofts') { $shellOk = $true }
        } else {
            Write-WarnMsg "无法校验 PID $shellPid 的命令行，跳过外壳进程(避免 PID 复用误杀)"
        }
    }
    if ($shellOk) {
        Stop-Process -Id $shellPid -Force -ErrorAction SilentlyContinue
        Write-Host "已停止外壳守护循环 (PID $shellPid)"
        $found = $true
    }
    if ($nodePid -gt 0 -and (Get-Process -Id $nodePid -ErrorAction SilentlyContinue)) {
        $corePathCheck = Join-Path $Script:WorkDir 'core.js'
        $ciNode = Get-CimInstance Win32_Process -Filter "ProcessId=$nodePid" -ErrorAction SilentlyContinue
        # 只有"能读到命令行、且确实是本目录的 core.js"才动手。
        # 读不到命令行(进程已退出 / 权限不足)一律跳过 —— 和外壳进程同一套标准。
        if ($ciNode -and $ciNode.CommandLine -and $ciNode.CommandLine -like "*$corePathCheck*") {
            Stop-Process -Id $nodePid -Force -ErrorAction SilentlyContinue
            Write-Host "已停止引擎 (PID $nodePid)"
            $found = $true
        } else {
            Write-WarnMsg "无法校验引擎 PID $nodePid 的命令行，跳过(可用任务管理器手动结束)"
        }
    }
    Remove-Item -LiteralPath $Script:PidFile -Force -ErrorAction SilentlyContinue

    # 兜底: 按命令行找残留的 node core.js
    # 只认"本目录下的 core.js"，否则会把机器上别的项目/别的副本一起杀掉
    $corePath = Join-Path $Script:WorkDir 'core.js'
    $left = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
              Where-Object { $_.CommandLine -and $_.CommandLine -like "*$corePath*" })
    foreach ($p in $left) {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
        Write-Host "已停止残留引擎进程 (PID $($p.ProcessId))"
        $found = $true
    }

    if (-not $found) {
        Write-Host "当前没有运行中的引擎"
        Remove-Item -LiteralPath $Script:StopFlag -Force -ErrorAction SilentlyContinue
    } else {
        # 外壳是被强杀的，没人去消费这个标志；确认都停干净了就顺手清掉，
        # 免得下次启动看到一个残留文件犯嘀咕(启动时本来也会清，这里只是保持干净)
        Start-Sleep -Milliseconds 800
        $shellAlive = $false
        if ($shellPid -gt 0) { $shellAlive = [bool](Get-Process -Id $shellPid -ErrorAction SilentlyContinue) }
        $stillNode = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
                       Where-Object { $_.CommandLine -and $_.CommandLine -like "*$corePath*" })
        if (-not $shellAlive -and $stillNode.Count -eq 0) {
            Remove-Item -LiteralPath $Script:StopFlag -Force -ErrorAction SilentlyContinue
        }
    }
    exit 0
}

# ============================================================
# 参数解析
# ============================================================
$Mode      = 'run'
$DoInit    = $false
$DoWizard  = $false
$ProbeArgs = @()

$Script:OrigArgs = @($args)
$env:FTS_APP_VERSION = '@@VERSION@@'
for ($i = 0; $i -lt $args.Count; $i++) {
    $a = [string]$args[$i]
    if ($a -eq '--probe') {
        $Mode = 'probe'
        if ($i + 1 -lt $args.Count) { $ProbeArgs = @($args[($i + 1)..($args.Count - 1)]) }
        break
    }
    elseif ($a -eq '--install')  { $Mode = 'install' }
    elseif ($a -eq '--selftest') { $Mode = 'selftest' }
    elseif ($a -eq '--dry-run')  { $Mode = 'dry-run' }
    elseif ($a -eq '--run')      { $Mode = 'run' }
    elseif ($a -eq '--init')     { $DoInit = $true }
    elseif ($a -eq '--update')   { $Mode = 'update' }
    elseif ($a -eq '-h' -or $a -eq '--help') { Show-Usage }
    else {
        Write-Host "未知参数: $a (用 --help 查看用法)" -ForegroundColor Red
        exit 2
    }
}

# ============================================================
Write-Step "[1/5] 检查运行环境..."
Write-Host "PowerShell $Script:PSVer ($($PSVersionTable.PSEdition))"

# --- Node.js ---
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    # v1.7.1: 不再自动下载安装运行时 —— 自动装 Node 会静默扩大攻击面，且 PATH 刷新不可靠。
    Write-Die "未找到 Node.js 18+。请自行安装: https://nodejs.org/ 或 winget install OpenJS.NodeJS.LTS"
}
$Script:NodeExe = $nodeCmd.Source
$nodeVer = (& $Script:NodeExe -v 2>$null)
$nodeMajor = 0
if ($nodeVer -match '^v(\d+)') { $nodeMajor = [int]$Matches[1] }
if ($nodeMajor -lt 18) { Write-Die "Node 版本过低 ($nodeVer)，需要 >= 18" }
Write-Ok "Node $nodeVer"

# ------------------------------------------------------------
# 关键兼容点: PowerShell 5.1 把参数传给原生程序时，会把字符串里的双引号吃掉，
# 所以 `node -e "含双引号的代码"` 会被改坏(实测 require("fs") 变成 require(fs))。
# 这里统一改成"先写临时 .js 文件，再执行文件"，两种版本行为一致。
# ------------------------------------------------------------
$Script:LastNodeExit = 0
function Invoke-NodeJs {
    # StdinText 走管道时会按系统代码页转换(中文 Windows 是 GBK)，
    # 只用来传纯 ASCII(私钥 hex / 0x 地址)，不要塞中文
    param([string]$Name, [string]$Code, [string]$StdinText = $null)
    $f = Join-Path $Script:TmpJsDir ($Name + '.js')
    [System.IO.File]::WriteAllText($f, $Code, (New-Object System.Text.UTF8Encoding($false)))
    if ($null -ne $StdinText) {
        $out = $StdinText | & $Script:NodeExe $f 2>&1
    } else {
        $out = & $Script:NodeExe $f 2>&1
    }
    $Script:LastNodeExit = $LASTEXITCODE
    return $out
}

# --- 依赖: 完全自动化安装，只用国内公开镜像(禁用官方站) ---
# 三个镜像均实测可用(2026-11-28)。依次尝试，任一成功即停；全失败才报错。
$Script:EthersVersion = '6.15.0'
$Script:WsVersion = '8.18.0'
$Script:NpmRegistries = @(
    'https://registry.npmmirror.com',
    'https://mirrors.huaweicloud.com/repository/npm/',
    'https://mirrors.cloud.tencent.com/npm/'
)
if ($env:FTS_NPM_REGISTRIES) { $Script:NpmRegistries = @($env:FTS_NPM_REGISTRIES -split '\s+') }

function Test-DepsOk {
    $null = Invoke-NodeJs 'deps-ethers' "const e=require('ethers');if(e.version!=='$($Script:EthersVersion)')process.exit(1)"
    if ($Script:LastNodeExit -ne 0) { return $false }
    $null = Invoke-NodeJs 'deps-ws' 'require("ws");'
    return ($Script:LastNodeExit -eq 0)
}
function Ensure-PackageJson {
    if (-not (Test-Path -LiteralPath 'package.json')) {
        $pj = [ordered]@{
            name = 'autofts'; version = '1.0.0'; private = $true
            dependencies = [ordered]@{ ethers = $Script:EthersVersion; ws = $Script:WsVersion }
        }
        ($pj | ConvertTo-Json -Depth 5) | Set-Content -LiteralPath 'package.json' -Encoding utf8
    }
}
function Install-Deps {
    if (Test-DepsOk) { Write-Ok "依赖已就绪 (ethers $($Script:EthersVersion) / ws $($Script:WsVersion))"; return }
    Ensure-PackageJson
    $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if (-not $npmCmd) { $npmCmd = Get-Command npm -ErrorAction SilentlyContinue }
    if (-not $npmCmd) { Write-Die "未找到 npm，请重装 Node.js" }
    # CI=1 + npm_config_yes=true + --yes 三保险: 杜绝任何交互式 y/n 提示卡住自动化
    $oldCI = $env:CI; $oldYes = $env:npm_config_yes
    $env:CI = '1'; $env:npm_config_yes = 'true'
    try {
      foreach ($reg in $Script:NpmRegistries) {
        Write-Host "  尝试镜像: $reg"
        for ($t = 1; $t -le 2; $t++) {
            & $npmCmd.Source install --yes --registry="$reg" --no-audit --no-fund --ignore-scripts --fetch-retries=1 --fetch-timeout=30000 2>&1 | Out-Null
            if (Test-DepsOk) { Write-Ok "依赖安装成功 (镜像 $reg)"; return }
            if ($t -eq 1) { Write-WarnMsg "镜像 $reg 第 $t 次未成功，再试一次..." }
        }
        Write-WarnMsg "镜像 $reg 不可用，切换下一个"
      }
    } finally {
      $env:CI = $oldCI; $env:npm_config_yes = $oldYes
    }
    Write-Die "所有国内镜像均安装失败。请用 --install 参数重试。"
}

# --install: 只装依赖，装完退出(不做任何链上操作/不需要钱包)
if ($Mode -eq 'install') {
    Write-Host ""
    Write-Host "===== 依赖安装 (国内镜像，禁用官方源) ====="
    Install-Deps
    Write-Host ""
    Write-Ok "依赖安装流程完成"
    exit 0
}

Install-Deps
$ethVer = Invoke-NodeJs 'ver-ethers' 'console.log(require("ethers").version);'
Write-Ok "ethers $ethVer 已就绪"

Write-Step "[2/5] 写入核心引擎..."
$CoreJs = @'
@@CORE_JS@@
'@
$ProbeJs = @'
@@PROBE_JS@@
'@
$UpdateJs = @'
@@UPDATE_JS@@
'@

$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
# 末尾补一个换行，让生成的文件与 Linux 版完全一致(here-string 不含结尾换行)
[System.IO.File]::WriteAllText((Join-Path $Script:WorkDir 'core.js'),  $CoreJs  + "`r`n", $Utf8NoBom)
[System.IO.File]::WriteAllText((Join-Path $Script:WorkDir 'probe.js'), $ProbeJs + "`r`n", $Utf8NoBom)
[System.IO.File]::WriteAllText((Join-Path $Script:WorkDir 'update.js'), $UpdateJs + "`r`n", $Utf8NoBom)

& $Script:NodeExe --check core.js 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { Write-Die "core.js 生成异常(语法错误)" }
& $Script:NodeExe --check probe.js 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { Write-Die "probe.js 生成异常(语法错误)" }
& $Script:NodeExe --check update.js 2>&1 | Out-Host
if ($LASTEXITCODE -ne 0) { Write-Die "update.js 生成异常(语法错误)" }
Write-Ok "核心引擎 core.js + 只读探针 probe.js + 更新器 update.js 已写入"

# --probe: 开头先探测网页合约(同步地址)，再做链上只读探测。都在"要求输入私钥"之前退出
if ($Mode -eq 'probe') {
    Write-Host ""
    Write-Host "  ---- 先从游戏网页探测最新合约 ----"
    try { & $Script:NodeExe core.js sync-web 2>&1 | ForEach-Object { Write-Host "  $_" } }
    catch { Write-WarnMsg "网页探测失败，继续链上探测" }
    Write-Host ""
    # 和 bash 版对齐: 别把 --help 之类的开关当成合约地址传给 probe.js
    if ($ProbeArgs -and ($ProbeArgs | Where-Object { "$_" -like '-*' })) {
        Write-WarnMsg "probe 只接受 <合约地址> [钱包地址]，不要带 -- 参数"
        $ProbeArgs = @()
    }
    & $Script:NodeExe probe.js @ProbeArgs
    exit $LASTEXITCODE
}

# --update: 原地替换脚本（私有仓库需在 config.json 写 UPDATE_TOKEN）
if ($Mode -eq 'update') {
    Write-Host ""
    & $Script:NodeExe update.js --apply --current="@@VERSION@@" --asset=autofts.ps1
    exit $LASTEXITCODE
}

# ============================================================
# [3/5] 引导配置页
# ============================================================
# 只放"日常真的要改"的项；节点池、并发、超时等高级参数请直接改 config.json

$Script:WizRooms = '0,1,2'; $Script:WizMin = '30'; $Script:WizMax = '60'; $Script:WizDelay = '0'
$Script:WizGasMode = 'fixed'; $Script:WizGasFixed = '0.05'; $Script:WizGasMax = '10'; $Script:WizGasMult = '1.25'
$Script:WizClaim = '20'; $Script:WizBnb = '0.005'
$Script:WizMiner = '0'; $Script:WizMinerUsd = '100'; $Script:WizMinerMode = 'old'; $Script:WizClaimWin = '1'
$Script:WizFlex = '0'
$Script:WizUpdateToken = ''
$Script:WizAutoUpdate = '0'   # v1.7.1: 自动更新开关与 token 解绑，默认关
$Script:WizBuyOn = '0'; $Script:WizBuyMaxPrice = ''; $Script:WizBuyMaxTotal = ''
$Script:WizSellOn = '0'; $Script:WizSellMode = 'fixed'; $Script:WizSellPrice = ''; $Script:WizSellAmount = ''
$Script:WizApproveMode = 'rounds'; $Script:WizApproveRounds = '1'; $Script:WizApproveUsd = ''
$Script:WizWebSync = '0'; $Script:WizWebFunds = '0'
$Script:WizDailyLimit = '0'
# ---- v1.9.0 追加: 浏览器自动化 / 扩展 / 验证码兜底 / FStar 子币 ----
# 布尔在向导内用 '0'/'1' 表示，写入 config.json 时统一序列化为 true/false。
$Script:WizBrowserAuto = '1'
$Script:WizBrowserAutoInstall = '1'
$Script:WizBrowserHeadless = '1'
$Script:WizBrowserPath = ''
$Script:WizBrowserProxy = ''
$Script:WizBrowserEnvVary = '1'
$Script:WizBrowserStaggerMs = '1200'
$Script:WizExtensionMode = 'auto'
$Script:WizExtensionDir = ''
$Script:WizCaptchaMode = 'manual'
$Script:WizCaptchaMaxAttempts = '3'
$Script:WizCaptchaPauseMs = '300000'
$Script:WizCaptchaCommand = ''
# FStar 已上线子币（星辰计划）: 与 V9 母币同时参与，有自己的房间/每日上限/队列/许可 API
$Script:WizFstarEnabled = '1'
$Script:WizFstarRooms = '0,1,2'
$Script:WizFstarDailyEntryLimit = '0'
$Script:WizFstarQueueAddr = '0x2DC7D8b407Da7d54433B0B81E628c5f769D700D1'
$Script:WizFstarApiBase = 'https://fatris.fans/api/fstar-permit'
$Script:WizAccountCount = -1   # -1 = 未缓存；每次重绘都起 node 会明显卡顿
$Script:WizAccountStamp = [datetime]::MinValue   # 缓存时 wallets.json 的 mtime

# 手改 config.json 写成 "abc" 时，后面的 [int] 转换会抛异常把整个向导搞崩。
# 统一在这里挡一道: 不是合法数字就保留默认值。
function Test-IsNum { param([string]$v) return ($v -match '^[0-9]+([.][0-9]+)?$') }

function Load-Wiz {
    if (-not (Test-Path -LiteralPath 'config.json')) { return }
    $code = @'
const fs=require("fs");
let c={};
try{c=JSON.parse(fs.readFileSync("config.json","utf8"))}catch(e){}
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
'@
    $lines = Invoke-NodeJs 'cfg-read' $code
    foreach ($l in $lines) {
        if ($l -match '^([A-Z_]+)=(.*)$') {
            $k = $Matches[1]; $v = $Matches[2]
            switch ($k) {
                'ROOMS'             { if ($v -match '^[0-2](,[0-2])*$') { $Script:WizRooms = $v } }
                'SNIPE_MIN_COUNT'   { if (Test-IsNum $v) { $Script:WizMin = $v } }
                'SNIPE_MAX_COUNT'   { if (Test-IsNum $v) { $Script:WizMax = $v } }
                'SNIPE_DELAY_MS'    { if (Test-IsNum $v) { $Script:WizDelay = $v } }
                'CLAIM_INTERVAL_MS' {
                    # config.json 被手改成非法值时不能把整个向导搞崩
                    try {
                        $Script:WizClaim = [string][int]([double]$v / 1000)
                        # 500ms 会被截成 0；存回去就是 0 -> claimLoop 几乎不停顿，
                        # 退款扫描会把节点打到 429，反而漏领
                        if ([int]$Script:WizClaim -lt 10) { $Script:WizClaim = '10' }
                    } catch { }
                }
                'MIN_BNB_GAS'       { if (Test-IsNum $v) { $Script:WizBnb = $v } }
                'GAS_MODE'          { if ($v -eq 'auto') { $Script:WizGasMode = 'auto' } else { $Script:WizGasMode = 'fixed' } }
                'GAS_GWEI'          { if (Test-IsNum $v) { $Script:WizGasFixed = $v; $Script:WizGasMode = 'fixed' } }
                'GAS_MAX_GWEI'      { if (Test-IsNum $v) { $Script:WizGasMax = $v } }
                'GAS_MULT'          { if (Test-IsNum $v) { $Script:WizGasMult = $v } }
                'MINER_ENABLED'     { if ($v -eq '1') { $Script:WizMiner = '1' } else { $Script:WizMiner = '0' } }
                'MINER_USD'         { if (Test-IsNum $v) { $Script:WizMinerUsd = $v } }
                'CLAIM_WIN'         { if ($v -eq '1') { $Script:WizClaimWin = '1' } else { $Script:WizClaimWin = '0' } }
                'UPDATE_TOKEN'      { $Script:WizUpdateToken = $v }
                'AUTO_UPDATE'       { if ($v -eq '1' -or $v -eq 'true') { $Script:WizAutoUpdate = '1' } else { $Script:WizAutoUpdate = '0' } }
                'MINER_MODE'        { if ($v -in @('old','new','both')) { $Script:WizMinerMode = $v } }
                'FLEX'              { if ($v -eq '1') { $Script:WizFlex = '1' } else { $Script:WizFlex = '0' } }
                'TRADE_BUY'         { if ($v -eq '1') { $Script:WizBuyOn = '1' } else { $Script:WizBuyOn = '0' } }
                'TRADE_BUY_MAX_PRICE' { if (Test-IsNum $v) { $Script:WizBuyMaxPrice = $v } }
                'TRADE_BUY_MAX_TOTAL' { if (Test-IsNum $v) { $Script:WizBuyMaxTotal = $v } }
                'TRADE_SELL'        { if ($v -eq '1') { $Script:WizSellOn = '1' } else { $Script:WizSellOn = '0' } }
                'TRADE_SELL_MODE'   { if ($v -in @('fixed','spotminus')) { $Script:WizSellMode = $v } }
                'TRADE_SELL_PRICE'  { if (Test-IsNum $v) { $Script:WizSellPrice = $v } }
                'TRADE_SELL_AMOUNT' { if (Test-IsNum $v) { $Script:WizSellAmount = $v } }
                'DAILY_ENTRY_LIMIT' { if (Test-IsNum $v) { $Script:WizDailyLimit = $v } }
                'WEB_SYNC'          { if ($v -eq '1') { $Script:WizWebSync = '1' } else { $Script:WizWebSync = '0' } }
                'WEB_FUNDS'         { if ($v -eq '1') { $Script:WizWebFunds = '1' } else { $Script:WizWebFunds = '0' } }
                'APPROVE_MODE'      { if ($v -in @('rounds','usd')) { $Script:WizApproveMode = $v } }
                'APPROVE_ROUNDS'    { if (Test-IsNum $v) { $Script:WizApproveRounds = $v } }
                'APPROVE_USD'       { if (Test-IsNum $v) { $Script:WizApproveUsd = $v } }
                # ---- v1.9.0 新字段: 只在 config.json 里确实有合法值时才覆盖默认 ----
                'BROWSER_AUTO'         { if ($v -in @('true','1','on')) { $Script:WizBrowserAuto = '1' } elseif ($v -in @('false','0','off')) { $Script:WizBrowserAuto = '0' } }
                'BROWSER_AUTO_INSTALL' { if ($v -in @('true','1','on')) { $Script:WizBrowserAutoInstall = '1' } elseif ($v -in @('false','0','off')) { $Script:WizBrowserAutoInstall = '0' } }
                'BROWSER_HEADLESS'     { if ($v -in @('true','1','on')) { $Script:WizBrowserHeadless = '1' } elseif ($v -in @('false','0','off')) { $Script:WizBrowserHeadless = '0' } }
                'BROWSER_PATH'         { $Script:WizBrowserPath = $v }
                'BROWSER_PROXY'        { $Script:WizBrowserProxy = $v }
                'BROWSER_ENV_VARY'     { if ($v -in @('true','1','on')) { $Script:WizBrowserEnvVary = '1' } elseif ($v -in @('false','0','off')) { $Script:WizBrowserEnvVary = '0' } }
                'BROWSER_STAGGER_MS'   {
                    $n = [long]0
                    if ([long]::TryParse($v, [ref]$n) -and $n -ge 0 -and $n -le 30000) { $Script:WizBrowserStaggerMs = [string]$n }
                }
                'EXTENSION_MODE'       { if ($v -in @('auto','on','off')) { $Script:WizExtensionMode = $v.ToLowerInvariant() } }
                'EXTENSION_DIR'        { $Script:WizExtensionDir = $v }
                'CAPTCHA_MODE'         { if ($v -in @('manual','local-command','external','disabled')) { $Script:WizCaptchaMode = $v.ToLowerInvariant() } }
                'CAPTCHA_MAX_ATTEMPTS' {
                    $n = [long]0
                    if ([long]::TryParse($v, [ref]$n) -and $n -ge 1 -and $n -le 10) { $Script:WizCaptchaMaxAttempts = [string]$n }
                }
                'CAPTCHA_PAUSE_MS'     {
                    $n = [long]0
                    if ([long]::TryParse($v, [ref]$n) -and $n -ge 1000) { $Script:WizCaptchaPauseMs = [string]$n }
                }
                'CAPTCHA_COMMAND'      { $Script:WizCaptchaCommand = $v }
                'FSTAR_ENABLED'        { if ($v -in @('true','1','on')) { $Script:WizFstarEnabled = '1' } elseif ($v -in @('false','0','off')) { $Script:WizFstarEnabled = '0' } }
                'FSTAR_ROOMS'          { if ($v -match '^[0-5](,[0-5])*$') { $Script:WizFstarRooms = $v } }
                'FSTAR_DAILY_ENTRY_LIMIT' {
                    $n = [long]0
                    if ([long]::TryParse($v, [ref]$n) -and $n -ge 0) { $Script:WizFstarDailyEntryLimit = [string]$n }
                }
                'FSTAR_QUEUE_ADDR'     { $Script:WizFstarQueueAddr = $v }
                'FSTAR_API_BASE'       { $Script:WizFstarApiBase = $v }
            }
        }
    }
}

function Get-RoomsText {
    $out = @()
    foreach ($i in ($Script:WizRooms -split ',')) {
        $t = $i.Trim()
        if (-not $t) { continue }
        switch ($t) {
            '0' { $out += '10U' }
            '1' { $out += '50U' }
            '2' { $out += '100U' }
            default { $out += "房间$t" }
        }
    }
    if ($out.Count -eq 0) { return '未选择' }
    return ($out -join ' / ')
}

function Get-GasText {
    if ($Script:WizGasMode -eq 'fixed') { return "固定 $($Script:WizGasFixed) gwei" }
    return "自动(链上价 x$($Script:WizGasMult)，上限 $($Script:WizGasMax) gwei)"
}

function Get-MinerText {
    if ($Script:WizMiner -ne '1') { return '关' }
    switch ($Script:WizMinerMode) {
        'new'  { return '开(新版: 按矿机额度实额支付)' }
        'both' { return "开(新版按额度 + 老系统固定 $($Script:WizMinerUsd) USDT)" }
        default { return "开(老系统: 固定付 $($Script:WizMinerUsd) USDT)" }
    }
}

function Get-UpdateText {
    $sw = '关'
    if ($Script:WizAutoUpdate -eq '1') { $sw = '开' }
    if ([string]::IsNullOrWhiteSpace($Script:WizUpdateToken)) { return "自动更新=$sw | Token 未配置（公开仓库无需 token）" }
    $t = $Script:WizUpdateToken
    if ($t.Length -gt 10) { return "自动更新=$sw | Token 已配置（" + $t.Substring(0, 4) + "****" + $t.Substring($t.Length - 4) + "）" }
    return "自动更新=$sw | Token 已配置"
}

function Edit-Update {
    Show-WizHeader
    $sw = Read-Menu "    是否启用自动更新? [y/N]（默认关；公开仓库无需 token）"
    if ($sw -eq 'y' -or $sw -eq 'Y' -or $sw -eq '1') { $Script:WizAutoUpdate = '1' }
    elseif ($sw -eq 'n' -or $sw -eq 'N' -or $sw -eq '0' -or [string]::IsNullOrWhiteSpace($sw)) { $Script:WizAutoUpdate = '0' }
    Write-Host "    ---- 自动更新开关 / Token ----"
    Write-Host "      公开仓库无需 token；只有私有仓库才需要 GitHub 只读 token"
    Write-Host "      自动更新默认关闭，开启后仍只在空闲窗口替换，不会打断抢单"
    Write-Host "      Token 直接回车 = 保持；输入 - = 仅清除 Token（不影响开关）"
    Write-Host "    当前: $(Get-UpdateText)"
    if ([Console]::IsInputRedirected) {
        $tok = "$(Read-Host '    粘贴 Token')".Trim()
    } else {
        $sec = Read-Host "    粘贴 Token (输入不显示)" -AsSecureString
        $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
        try { $tok = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
        $tok = "$tok".Trim()
    }
    if ([string]::IsNullOrWhiteSpace($tok)) { return }
    if ($tok -eq '-') { $Script:WizUpdateToken = ''; Write-Ok "已清除 Token（不影响自动更新开关）"; return }
    if ($tok -notmatch '^(gh[pousr]_\w+|github_pat_\w+)$') { Write-WarnMsg "看起来不像 GitHub token，仍按输入保存" }
    $Script:WizUpdateToken = $tok
    Write-Ok "已保存 Token（明文写入本地 config.json，请自行收紧文件权限）"
}

function Get-FlexText {
    if ($Script:WizFlex -eq '1') { return '开(某账号 USDT/BNB 不足时，从富余账号凑转账)' }
    return '关(各账号独立，不足即跳过)'
}

function Edit-Flex {
    Show-WizHeader
    Write-Host "    ---- 灵活资金决策 ----"
    Write-Host "      开启后: 当某账号 USDT 或 BNB 不足以入场/组矿机时，"
    Write-Host "      自动从其余富余账号凑 USDT / 匀 BNB 完成本次操作(真实链上转账)。"
    Write-Host "      关闭(默认): 各账号独立，不足即跳过，不互相转钱。"
    Write-Host "      注意: 只在报资金不足时才会触发，余额够时不做任何转账。"
    Write-Host "    当前: $(Get-FlexText)"
    Write-Host "      [1] 开启    [2] 关闭"
    $ans = Read-Menu "    请选择 [1/2]"
    if ($ans -eq '1') { $Script:WizFlex = '1' } else { $Script:WizFlex = '0' }
}

function Get-BuyText {
    if ($Script:WizBuyOn -eq '1') {
        $p = if ($Script:WizBuyMaxPrice) { $Script:WizBuyMaxPrice } else { '未设' }
        $t = if ($Script:WizBuyMaxTotal) { $Script:WizBuyMaxTotal } else { '未设' }
        return "开启 (单价<=${p}U, 总额<=${t}U)"
    }
    return '关闭'
}
function Edit-Buy {
    Show-WizHeader
    Write-Host "    ---- FTS 自动买入 (默认关闭) ----"
    Write-Host "      监控市场挂单，单价低于你设定值时代为吃单；总额不超过上限。"
    Write-Host "      阈值不设默认值，必须自己填。"
    Write-Host "    当前: $(Get-BuyText)"
    Write-Host "      [1] 开启/修改    [2] 关闭"
    $ans = Read-Menu "    请选择 [1/2]"
    if ($ans -ne '1') { $Script:WizBuyOn = '0'; return }
    $Script:WizBuyOn = '1'
    $v = Read-Menu "    最高买入单价 (USDT/FTS，如 0.45，留空不设)"
    if (Test-IsNum $v) { $Script:WizBuyMaxPrice = $v } elseif ($v) { Write-WarnMsg "无效数字，保持原值" }
    $v = Read-Menu "    买入总额上限 (USDT，留空不设)"
    if (Test-IsNum $v) { $Script:WizBuyMaxTotal = $v } elseif ($v) { Write-WarnMsg "无效数字，保持原值" }
}

function Get-SellText {
    if ($Script:WizSellOn -eq '1') {
        $p = if ($Script:WizSellPrice) { $Script:WizSellPrice } else { '未设' }
        $a = if ($Script:WizSellAmount) { $Script:WizSellAmount } else { '未设' }
        if ($Script:WizSellMode -eq 'fixed') { return "开启 (固定价 ${p}U, 数量 ${a} FTS)" }
        return "开启 (时价减 ${p}U, 数量 ${a} FTS)"
    }
    return '关闭'
}
function Edit-Sell {
    Show-WizHeader
    Write-Host "    ---- FTS 自动卖出 (默认关闭) ----"
    Write-Host "      读取 FTS 真实价格(DEX池储备，不读市场挂单价)。达到条件时自动挂单。"
    Write-Host "      阈值不设默认值，必须自己填。"
    Write-Host "    当前: $(Get-SellText)"
    Write-Host "      [1] 开启/修改    [2] 关闭"
    $ans = Read-Menu "    请选择 [1/2]"
    if ($ans -ne '1') { $Script:WizSellOn = '0'; return }
    $Script:WizSellOn = '1'
    Write-Host "      卖出价模式:"
    Write-Host "        [1] 固定价: 真实价 >= 你设的值时，按该价挂单"
    Write-Host "        [2] 时价减差值: 挂单价 = 真实价 - 你设的差值"
    $m = Read-Menu "    请选择 [1/2]"
    if ($m -eq '2') { $Script:WizSellMode = 'spotminus' } else { $Script:WizSellMode = 'fixed' }
    if ($Script:WizSellMode -eq 'fixed') {
        $v = Read-Menu "    固定卖出单价 (USDT/FTS，留空不设)"
    } else {
        $v = Read-Menu "    时价减多少 (USDT/FTS，如 0.02，留空不设)"
    }
    if (Test-IsNum $v) { $Script:WizSellPrice = $v } elseif ($v) { Write-WarnMsg "无效数字，保持原值" }
    $v = Read-Menu "    卖出数量 (FTS，留空不设)"
    if (Test-IsNum $v) { $Script:WizSellAmount = $v } elseif ($v) { Write-WarnMsg "无效数字，保持原值" }
}

function Get-DailyText {
    if ($Script:WizDailyLimit -eq '0' -or [string]::IsNullOrWhiteSpace($Script:WizDailyLimit)) { return '关闭(不限)' }
    return "每天最多 $($Script:WizDailyLimit) 场(全局)"
}
function Edit-Daily {
    Show-WizHeader
    Write-Host "    ---- 每日场次限制 ----"
    Write-Host "      限制每天最多入场多少次，控制成本与风险。默认关闭。"
    Write-Host "      全局限制在此设置；单个账号可在 [7] 账号管理 里单独设(留空跟随全局)。"
    Write-Host "      计数按本地日期，存在 entry-counter.json，重启不清零。"
    Write-Host "    当前: $(Get-DailyText)"
    $v = Read-Menu "    每天最多多少场 (0=关闭，留空保持)"
    if ($v) {
        if ($v -match '^\d+$' -and [int]$v -le 100000) { $Script:WizDailyLimit = $v }
        else { Write-WarnMsg "需为 0~100000 的整数，保持原值" }
    }
    Start-Sleep -Seconds 1
}

# ================================================================
# v1.9.0 追加子菜单: [18] 浏览器自动化 / [19] 验证码兜底 / [20] 子币 / FStar（星辰计划）
# 只读写新增的 $Script:Wiz* 变量；原 1~17 项的编辑函数一律不动
# ================================================================
function Edit-Browser {
    while ($true) {
        Show-WizHeader
        Write-Host "    ---- 浏览器自动化 ----"
        Write-Host "      自动选择浏览器: 已安装的 Chrome/Chromium 可直接用；没有时在 [2] 允许的情况下"
        Write-Host "      自动下载受管 Chromium 到脚本目录 browser-cache；也可以 [4] 指定系统/自定义路径。"
        Write-Host "      [1] 自动浏览器       : $(Get-OnOff $Script:WizBrowserAuto)（关闭=只用原 HTTP/链上流程）"
        Write-Host "      [2] 自动安装浏览器   : $(Get-OnOff $Script:WizBrowserAutoInstall)（允许自动下载受管浏览器）"
        Write-Host "      [3] 无头模式         : $(Get-OnOff $Script:WizBrowserHeadless)（关闭=有界面，便于调试）"
        $bp = $Script:WizBrowserPath
        if ([string]::IsNullOrWhiteSpace($bp)) { $bp = '自动（受管下载或系统浏览器）' }
        Write-Host "      [4] 浏览器路径       : $bp（留空=自动）"
        Write-Host "      [5] 可选代理         : $(Get-ProxyText)（留空=直连；代理失败默认降级直连并告警）"
        Write-Host "      [6] 环境差异化       : $(Get-OnOff $Script:WizBrowserEnvVary)（各账号使用不同环境/指纹参数）"
        Write-Host "      [7] 许可申请错峰     : $($Script:WizBrowserStaggerMs) ms（0~30000，多账号许可申请错开）"
        Write-Host "      [8] 扩展模式         : $($Script:WizExtensionMode)（auto=有扩展就用，加载失败自动降级为无扩展；on/off=强制开/关）"
        $ed = $Script:WizExtensionDir
        if ([string]::IsNullOrWhiteSpace($ed)) { $ed = '自动' }
        Write-Host "      [9] 扩展目录         : $ed（留空=自动）"
        Write-Host "      [0] 返回"
        Write-Host "      说明: [5] 的代理地址/账号密码只显示“直连/已配置（隐藏）”，输入不回显，也不写进摘要；"
        Write-Host "            Termux 下强制无头 Chromium、扩展强制禁用(pkg install chromium 自动补装，失败不阻塞，改用 Node 最小请求头)；"
        Write-Host "            扩展 auto 不可用时降级到纯 CDP；浏览器不可用时改用 Node 最小请求头(content-type/authorization)，不绕过官方校验。"
        $ch = Read-Menu "    请选择"
        switch ($ch) {
            '1' { $Script:WizBrowserAuto = Ask-Bool "启用自动浏览器?" $Script:WizBrowserAuto }
            '2' { $Script:WizBrowserAutoInstall = Ask-Bool "允许自动下载/安装浏览器?" $Script:WizBrowserAutoInstall }
            '3' { $Script:WizBrowserHeadless = Ask-Bool "使用无头模式?" $Script:WizBrowserHeadless }
            '4' {
                Write-Host "      填 Chrome/Chromium 可执行文件的完整路径；留空=自动选择/下载。"
                $v = Read-Menu "    浏览器路径 (留空=自动)"
                $Script:WizBrowserPath = "$v".Trim()
                if ($Script:WizBrowserPath) { Write-Ok "已设置自定义浏览器路径" } else { Write-Ok "已清空路径，使用自动选择" }
            }
            '5' {
                Write-Host "    当前代理: $(Get-ProxyText)"
                Write-Host "      支持 http://host:port 或 http://用户名:密码@host:port；凭据输入不显示、不回显。"
                Write-Host "      代理不可用时默认降级为直连并告警。留空=清除代理，改为直连。"
                $v = Read-SecretMenu "    代理地址 (留空=直连，输入不显示)"
                $Script:WizBrowserProxy = "$v".Trim()
                if ($Script:WizBrowserProxy) { Write-Ok "已保存代理（已配置（隐藏），不在摘要/界面显示）" } else { Write-Ok "已清空代理，改为直连" }
            }
            '6' { $Script:WizBrowserEnvVary = Ask-Bool "启用环境差异化?" $Script:WizBrowserEnvVary }
            '7' { $Script:WizBrowserStaggerMs = Ask-Int "许可申请错峰(毫秒)" $Script:WizBrowserStaggerMs 0 30000 }
            '8' {
                Write-Host "      扩展模式: [1] auto(推荐: 有扩展就用，失败自动降级) [2] on(强制使用扩展) [3] off(不使用扩展)"
                $v = Read-Menu "    请选择 [1/2/3，回车保持]"
                switch ($v) {
                    '1' { $Script:WizExtensionMode = 'auto' }
                    'auto' { $Script:WizExtensionMode = 'auto' }
                    '2' { $Script:WizExtensionMode = 'on' }
                    'on' { $Script:WizExtensionMode = 'on' }
                    '3' { $Script:WizExtensionMode = 'off' }
                    'off' { $Script:WizExtensionMode = 'off' }
                    '' { }
                    default { Write-WarnMsg "无效选择，保持原值" }
                }
            }
            '9' {
                Write-Host "      留空=自动查找随包/已安装的扩展目录；也可填自定义扩展目录。"
                $v = Read-Menu "    扩展目录 (留空=自动)"
                $Script:WizExtensionDir = "$v".Trim()
                if ($Script:WizExtensionDir) { Write-Ok "已设置自定义扩展目录" } else { Write-Ok "已清空扩展目录，自动查找" }
            }
            '0' { return }
            default { }
        }
    }
}

function Edit-Captcha {
    while ($true) {
        Show-WizHeader
        Write-Host "    ---- 验证码兜底 ----"
        Write-Host "      默认 manual=人工处理，不自动识别；超限后按暂停时间冷却，不会无限重试刷接口。"
        Write-Host "      [1] 验证码模式       : $($Script:WizCaptchaMode)"
        Write-Host "          manual=人工处理（默认）; local-command=调用本地识别命令;"
        Write-Host "          external=外部识别服务（需在 config.json 显式配置安全字段）; disabled=关闭处理"
        Write-Host "      [2] 最大尝试次数     : $($Script:WizCaptchaMaxAttempts)（1~10）"
        Write-Host "      [3] 超限暂停         : $(Get-CaptchaPauseSeconds) 秒（至少 1 秒，保存为毫秒）"
        $cmdText = $Script:WizCaptchaCommand
        if ([string]::IsNullOrWhiteSpace($cmdText)) { $cmdText = '未配置（选 local-command 前必须先配置）' }
        Write-Host "      [4] 本地识别命令     : $cmdText"
        Write-Host "      [0] 返回"
        Write-Host "      说明: local-command 会把验证码临时图片路径传给命令，只读取 stdout 最后一行作为答案；"
        Write-Host "            命令留空时 local-command 不可用，需在此或 config.json 里配置 CAPTCHA_COMMAND。"
        Write-Host "            external 必须在 config.json 中显式填写安全字段，向导不收集/不显示任何密钥。"
        $ch = Read-Menu "    请选择"
        switch ($ch) {
            '1' {
                Write-Host "      请选择模式: [1] manual [2] local-command [3] external [4] disabled"
                $v = Read-Menu "    请选择 [1/2/3/4，回车保持]"
                switch ($v) {
                    '1' { $Script:WizCaptchaMode = 'manual' }
                    'manual' { $Script:WizCaptchaMode = 'manual' }
                    '2' { $Script:WizCaptchaMode = 'local-command' }
                    'local-command' { $Script:WizCaptchaMode = 'local-command' }
                    '3' { $Script:WizCaptchaMode = 'external' }
                    'external' { $Script:WizCaptchaMode = 'external' }
                    '4' { $Script:WizCaptchaMode = 'disabled' }
                    'disabled' { $Script:WizCaptchaMode = 'disabled' }
                    '' { }
                    default { Write-WarnMsg "无效选择，保持原值" }
                }
                if ($Script:WizCaptchaMode -eq 'local-command' -and [string]::IsNullOrWhiteSpace($Script:WizCaptchaCommand)) {
                    Write-WarnMsg "local-command 模式还没有配置本地识别命令，请选择 [4] 填写"
                }
            }
            '2' { $Script:WizCaptchaMaxAttempts = Ask-Int "最大尝试次数" $Script:WizCaptchaMaxAttempts 1 10 }
            '3' {
                $pauseLong = [long]0
                if ([long]::TryParse("$($Script:WizCaptchaPauseMs)", [ref]$pauseLong)) { $def = [string][long]($pauseLong / 1000) } else { $def = '300' }
                if ([long]$def -lt 1) { $def = '1' }
                $secs = Ask-Int "暂停时间(秒，超过最大尝试后冷却)" $def 1 86400
                $Script:WizCaptchaPauseMs = [string]([long]$secs * 1000)
            }
            '4' {
                Write-Host "      命令会在调用时收到验证码临时图片路径作为参数，并需把答案写到 stdout 最后一行。"
                $v = Read-Menu "    本地识别命令 (留空=清除；local-command 模式需先配置)"
                $Script:WizCaptchaCommand = "$v".Trim()
                if ($Script:WizCaptchaCommand) {
                    Write-Ok "已保存本地识别命令"
                    if ($Script:WizCaptchaMode -ne 'local-command') { Write-Host "    提示: 当前模式是 $($Script:WizCaptchaMode)，切换到 local-command 后才会使用命令" }
                } else {
                    Write-WarnMsg "命令已清空；local-command 模式需要先配置命令才能识别"
                }
            }
            '0' { return }
            default { }
        }
    }
}

function Edit-Fstar {
    while ($true) {
        Show-WizHeader
        Write-Host "    ---- 子币 / FStar（星辰计划） ----"
        Write-Host "      FStar 是已上线子币，与 V9 母币在同一份单脚本里同时参与；共用浏览器/环境/错峰/验证码/抢位区间/延迟。"
        Write-Host "      FStar 有独立房间列表、每日上限（与 V9 分开计数）和独立许可 API；门票以 FTS 支付，需先 approve FTS 给 FStar 队列。"
        Write-Host "      [1] FStar 同时入场   : $(Get-OnOff $Script:WizFstarEnabled)（默认开；FTS 不足/熔断/未开场自动跳过，不影响 V9 母币）"
        Write-Host "      [2] FStar 房间       : $($Script:WizFstarRooms)（0/1/2 已开放: 门票 3/10/30 FTS；3/4/5 暂未开放）"
        Write-Host "      [3] FStar 每日上限   : $($Script:WizFstarDailyEntryLimit)（0=不额外限制；链上每日额度始终生效；与 V9 分开计数）"
        $queueText = $Script:WizFstarQueueAddr
        if ([string]::IsNullOrWhiteSpace($queueText)) { $queueText = '官方默认（留空）' }
        $apiText = $Script:WizFstarApiBase
        if ([string]::IsNullOrWhiteSpace($apiText)) { $apiText = '官方默认（留空）' }
        Write-Host "      [4] FStar 队列地址   : $queueText"
        Write-Host "      [5] FStar 许可 API   : $apiText"
        Write-Host "      [0] 返回"
        Write-Host "      说明: FStar 官方门户 https://fatris.fans/fstar/ ；每房 100 席、2 名赢家、每地址每轮 1 席。"
        Write-Host "            [4][5] 是高级项，留空=回落官方默认；FStar 也有自己的 circuitTripped 熔断与每日额度。"
        $ch = Read-Menu "    请选择"
        switch ($ch) {
            '1' { $Script:WizFstarEnabled = Ask-Bool "启用 FStar 子币同时入场?" $Script:WizFstarEnabled }
            '2' {
                Write-Host "      选择参与 FStar 的房间（可多选，英文逗号分隔；范围 0-5）"
                Write-Host "        0 = 3 FTS    1 = 10 FTS    2 = 30 FTS    3/4/5 暂未开放"
                Write-Host "      当前: $($Script:WizFstarRooms)"
                $v = Read-Menu "    请输入(如 0 或 0,1,2；留空保持)"
                if ([string]::IsNullOrWhiteSpace($v)) { $v = $Script:WizFstarRooms }
                $v = $v -replace '\s', ''
                if ($v -match '^[0-5](,[0-5])*$') { $Script:WizFstarRooms = $v }
                else { Write-WarnMsg "只能填 0~5，用英文逗号分隔，本次修改已放弃" }
            }
            '3' { $Script:WizFstarDailyEntryLimit = Ask-Int "FStar 每日场次上限(0=不额外限制，链上每日额度始终生效)" $Script:WizFstarDailyEntryLimit 0 100000 }
            '4' {
                Write-Host "      当前: $queueText"
                Write-Host "      官方默认 FStar lotteryQueue: 0x2DC7D8b407Da7d54433B0B81E628c5f769D700D1"
                Write-Host "      高级项: 只有确认过的 FStar 队列地址才填；留空=回落官方默认。"
                $v = Read-Menu "    FStar 队列地址 (留空=官方默认)"
                $Script:WizFstarQueueAddr = "$v".Trim()
                if ($Script:WizFstarQueueAddr) { Write-Ok "已设置 FStar 队列地址" } else { Write-Ok "已清空，使用官方默认 FStar 队列地址" }
            }
            '5' {
                Write-Host "      当前: $apiText"
                Write-Host "      官方默认 FStar 许可 API: https://fatris.fans/api/fstar-permit"
                Write-Host "      高级项: 许可流程 challenge -> session -> permit；留空=回落官方默认。"
                $v = Read-Menu "    FStar 许可 API 基础地址 (留空=官方默认)"
                $Script:WizFstarApiBase = "$v".Trim()
                if ($Script:WizFstarApiBase) { Write-Ok "已设置 FStar 许可 API" } else { Write-Ok "已清空，使用官方默认 FStar 许可 API" }
            }
            '0' { return }
            default { }
        }
    }
}

function Get-WebText {
    $a = '关'; $b = '关'
    if ($Script:WizWebSync -eq '1') { $a = '开(启动时后台检测)' }
    if ($Script:WizWebFunds -eq '1') { $b = '开(队列/USDT/市场可写回)' }
    return "自动同步=$a; 资金字段=$b"
}
function Edit-WebSync {
    Show-WizHeader
    Write-Host "    ---- 网页合约自动同步 ----"
    Write-Host "      游戏网页会换合约。开启后从网页自动读取最新合约地址。"
    Write-Host "      默认关闭；资金字段写回需单独确认。"
    Write-Host "    当前: $(Get-WebText)"
    Write-Host "      [1] 开启自动同步    [2] 关闭自动同步"
    Write-Host "      [3] 允许资金字段写回 [4] 禁止资金字段写回"
    Write-Host "      [0] 返回"
    $ch = Read-Menu "    请选择"
    switch ($ch) {
        '1' { $Script:WizWebSync = '1'; Write-Ok "已开启自动同步(下次启动生效)" }
        '2' { $Script:WizWebSync = '0'; Write-Ok "已关闭自动同步" }
        '3' { $Script:WizWebFunds = '1'; Write-Ok "已允许资金字段写回" }
        '4' { $Script:WizWebFunds = '0'; Write-Ok "已禁止资金字段写回" }
    }
    Start-Sleep -Seconds 1
}

function Get-ApproveText {
    if ($Script:WizApproveMode -eq 'usd') {
        if ($Script:WizApproveUsd -eq '0') { return '按 U 数: 0 已废弃，将按 1 场票价授权' }
        $u = if ($Script:WizApproveUsd) { $Script:WizApproveUsd } else { '未设' }
        return "按 U 数: 每次授权 ${u} U (上限 100U)"
    }
    return "按场数: 每次授权 $($Script:WizApproveRounds) 场的票价 (上限 3 场)"
}
function Edit-Approve {
    Show-WizHeader
    Write-Host "    ---- 授权额度 (USDT approve 的大小) ----"
    Write-Host "      每轮入场前都会检查授权，不足时自动补授权。这里决定补多少："
    Write-Host "        按场数: 授权 = 当前房间票价 x 场数 (例如 10U 房 x 3 场 = 30U)"
    Write-Host "        按 U 数: 授权 = 固定金额 (v1.7.1 起填 0 已废弃，按 1 场票价处理)"
    Write-Host "      上限: 按场数最多 3 场、按 U 数最多 100U。approve 不锁资金，减小的是 spender 可划走的上限，不是资金占用。"
    Write-Host "    当前: $(Get-ApproveText)"
    Write-Host "      [1] 按场数    [2] 按 U 数"
    $ch = Read-Menu "    请选择 [1/2]"
    if ($ch -eq '2') {
        $Script:WizApproveMode = 'usd'
        $v = Read-Menu "    每次授权多少 U (填 0 已废弃，将按 1 场票价)"
        if (Test-IsNum $v) { $Script:WizApproveUsd = $v } elseif ($v) { Write-WarnMsg "无效数字，保持原值" }
        if (-not $Script:WizApproveUsd) { $Script:WizApproveUsd = '1' }
    } else {
        $Script:WizApproveMode = 'rounds'
        $v = Read-Menu "    每次授权多少场的票价 (整数，默认 1)"
        if ($v -match '^\d+$' -and [int]$v -ge 1 -and [int]$v -le 100) { $Script:WizApproveRounds = $v }
        elseif ($v) { Write-WarnMsg "需为 1~100 的整数，保持原值" }
    }
}

function Get-ClaimWinText {
    if ($Script:WizClaimWin -eq '1') { return '中奖后自动领取矿机额度' }
    return '中奖后不领取(放弃该奖励)'
}

function Get-AccountCount {
    $wf = Join-Path $Script:WorkDir 'wallets.json'
    $stamp = [datetime]::MinValue
    if (Test-Path -LiteralPath $wf) { $stamp = (Get-Item -LiteralPath $wf).LastWriteTimeUtc }
    # 缓存有效 = 有值 且 文件没被外部改过
    if ($Script:WizAccountCount -ge 0 -and $Script:WizAccountStamp -eq $stamp) { return $Script:WizAccountCount }
    if (-not (Test-Path -LiteralPath $wf)) { $Script:WizAccountCount = 0; $Script:WizAccountStamp = $stamp; return 0 }
    $code = 'try{const d=JSON.parse(require("fs").readFileSync("wallets.json","utf8"));console.log((d.wallets||[]).length)}catch(e){console.log(0)}'
    $n = Invoke-NodeJs 'acc-count' $code
    if ("$n" -match '^\d+$') { $Script:WizAccountCount = [int]$n } else { $Script:WizAccountCount = 0 }
    $Script:WizAccountStamp = $stamp
    return $Script:WizAccountCount
}

# ---- v1.9.0 追加: 浏览器 / 扩展 / 验证码 / FStar 子币 摘要文本 ----
function Get-OnOff {
    param([string]$v)
    if ($v -eq '1') { return '开' }
    return '关'
}

# 注意: 代理地址可能带 user:pass 凭据，这里只返回状态，绝不返回 $Script:WizBrowserProxy 的内容
function Get-ProxyText {
    if ([string]::IsNullOrWhiteSpace($Script:WizBrowserProxy)) { return '直连' }
    return '已配置（隐藏）'
}

function Get-BrowserText {
    $sw = '关闭'
    if ($Script:WizBrowserAuto -eq '1') { $sw = '自动' }
    $hd = '无头'
    if ($Script:WizBrowserHeadless -ne '1') { $hd = '有界面' }
    $ins = '自动安装'
    if ($Script:WizBrowserAutoInstall -ne '1') { $ins = '不自动安装' }
    $path = '自动路径'
    if (-not [string]::IsNullOrWhiteSpace($Script:WizBrowserPath)) { $path = '自定义路径' }
    return "$sw · $hd · $ins / $path · 代理=$(Get-ProxyText)"
}

function Get-ExtensionText {
    $dir = '自动目录'
    if (-not [string]::IsNullOrWhiteSpace($Script:WizExtensionDir)) { $dir = '自定义目录' }
    return "$($Script:WizExtensionMode) · $dir"
}

# 把毫秒显示成秒；不是整秒时保留最多 3 位小数（默认 300000 -> 300）
function Get-CaptchaPauseSeconds {
    $ms = [long]0
    if (-not [long]::TryParse("$($Script:WizCaptchaPauseMs)", [ref]$ms) -or $ms -lt 0) { return '300' }
    if ($ms % 1000 -eq 0) { return [string][long]($ms / 1000) }
    $d = [double]$ms / 1000.0
    return $d.ToString('0.###', [System.Globalization.CultureInfo]::InvariantCulture)
}

function Get-CaptchaText {
    return "$($Script:WizCaptchaMode) · 最多 $($Script:WizCaptchaMaxAttempts) 次 · 暂停 $(Get-CaptchaPauseSeconds) 秒"
}

function Get-FstarText {
    if ($Script:WizFstarEnabled -ne '1') { return '关' }
    $out = "开 · 房间 $($Script:WizFstarRooms)"
    if ($Script:WizFstarDailyEntryLimit -and $Script:WizFstarDailyEntryLimit -ne '0') {
        $out += " · 每日上限 $($Script:WizFstarDailyEntryLimit)"
    }
    return $out
}

function Show-WizHeader {
    # 输出被重定向时(比如写日志)不要清屏，否则会刷一堆空行
    if (-not [Console]::IsOutputRedirected) { try { Clear-Host } catch { } }
    Write-Host ""
    Write-Host "  +----------------------------------------------------+" -ForegroundColor DarkCyan
    Write-Host "  |          FTS 自动打金 - 引导配置                   |" -ForegroundColor DarkCyan
    Write-Host "  +----------------------------------------------------+" -ForegroundColor DarkCyan
    Write-Host "    账号数量   : $(Get-AccountCount) 个"
    Write-Host "    参与房间   : $(Get-RoomsText)"
    Write-Host "    抢位区间   : $($Script:WizMin) ~ $($Script:WizMax) 人"
    Write-Host "    抢单延迟   : $($Script:WizDelay) ms"
    Write-Host "    手续费     : $(Get-GasText)"
    Write-Host "    领取间隔   : $($Script:WizClaim) 秒"
    Write-Host "    最低 BNB   : $($Script:WizBnb)"
    Write-Host "    组矿机     : $(Get-MinerText)"
    Write-Host "    中奖处理   : $(Get-ClaimWinText)"
    Write-Host "    灵活资金   : $(Get-FlexText)"
    Write-Host "    FTS 买入   : $(Get-BuyText)"
    Write-Host "    FTS 卖出   : $(Get-SellText)"
    Write-Host "    授权额度   : $(Get-ApproveText)"
    Write-Host "    网页合约   : $(Get-WebText)"
    Write-Host "    每日场次   : $(Get-DailyText)"
    Write-Host "    自动更新   : $(Get-UpdateText)"
    Write-Host "    浏览器     : $(Get-BrowserText)"
    Write-Host "    扩展       : $(Get-ExtensionText)"
    Write-Host "    验证码     : $(Get-CaptchaText)"
    Write-Host "    FStar 联动 : $(Get-FstarText)"
    Write-Host "  ----------------------------------------------------"
}

function Ask-Int {
    param([string]$Prompt, [string]$Default, [int]$Min, [int]$Max)
    while ($true) {
        $v = Read-Menu "    $Prompt [$Default]"
        if ([string]::IsNullOrWhiteSpace($v)) { $v = $Default }
        $n = 0
        if (-not [int]::TryParse($v, [ref]$n)) { Write-WarnMsg "请输入整数"; continue }
        if ($n -lt $Min -or $n -gt $Max) { Write-WarnMsg "取值范围 $Min ~ $Max"; continue }
        return [string]$n
    }
}

function Ask-Dec {
    param([string]$Prompt, [string]$Default, [double]$Min, [double]$Max)
    $inv = [System.Globalization.CultureInfo]::InvariantCulture
    while ($true) {
        $v = Read-Menu "    $Prompt [$Default]"
        if ([string]::IsNullOrWhiteSpace($v)) { $v = $Default }
        if ($v -notmatch '^\d+(\.\d+)?$') { Write-WarnMsg "请输入数字(小数点用 .)"; continue }
        $d = 0.0
        if (-not [double]::TryParse($v, [System.Globalization.NumberStyles]::Float, $inv, [ref]$d)) { Write-WarnMsg "请输入数字"; continue }
        if ($d -lt $Min -or $d -gt $Max) { Write-WarnMsg "取值范围 $Min ~ $Max"; continue }
        return $v
    }
}

function Ask-Bool {
    # 返回 '1'/'0'；直接回车保持当前值，y/n 明确开关
    param([string]$Prompt, [string]$Cur)
    $hint = 'y/N'
    if ($Cur -eq '1') { $hint = 'Y/n' }
    while ($true) {
        $v = Read-Menu "    $Prompt [$hint]"
        if ([string]::IsNullOrWhiteSpace($v)) { return $Cur }
        if ($v -match '^[Yy]') { return '1' }
        if ($v -match '^[Nn]') { return '0' }
        Write-WarnMsg "请输入 y 或 n"
    }
}

function Read-SecretMenu {
    # 敏感输入(如带账号密码的代理地址): 交互式用 SecureString 不回显；
    # 重定向/管道输入不能走 Read-Host(会把输入回显到输出)，改从 stdin 直接读，
    # EOF 返回 $null 时同样按 EOF 退出，绝不无限重试。
    param([string]$Prompt)
    if ([Console]::IsInputRedirected) {
        Write-Host $Prompt
        $v = [Console]::In.ReadLine()
        if ($null -eq $v) { Write-Die "输入已结束(EOF)，配置向导退出" }
        return $v
    }
    $sec = Read-Host $Prompt -AsSecureString
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

function Edit-Rooms {
    Show-WizHeader
    Write-Host "    选择参与的房间(可多选，逗号分隔)"
    Write-Host "      0 = 10U    1 = 50U    2 = 100U"
    Write-Host "    当前: $($Script:WizRooms)"
    $v = Read-Menu "    请输入(如 0 或 0,1)"
    if ([string]::IsNullOrWhiteSpace($v)) { $v = $Script:WizRooms }
    $v = $v -replace '\s', ''
    if ($v -notmatch '^[0-2](,[0-2])*$') { Write-WarnMsg "只能填 0/1/2，用英文逗号分隔"; Start-Sleep -Seconds 1; return }
    $out = @()
    foreach ($i in '0', '1', '2') { if (",$v," -like "*,$i,*") { $out += $i } }
    $Script:WizRooms = ($out -join ',')
}

function Edit-Range {
    Show-WizHeader
    Write-Host "    抢位区间: 当前轮排队人数落在这个范围内才入场"
    Write-Host "      太小 -> 还没轮到你名额就满了；太大 -> 中签率低"
    $lo = Ask-Int "人数下限" $Script:WizMin 0 9999
    $hi = Ask-Int "人数上限" $Script:WizMax 1 10000
    if ([int]$lo -ge [int]$hi) { Write-WarnMsg "下限必须小于上限，本次修改已放弃"; Start-Sleep -Seconds 1; return }
    $Script:WizMin = $lo; $Script:WizMax = $hi
}

function Edit-Delay {
    Show-WizHeader
    Write-Host "    抢单延迟: 轮次开始后等待多少毫秒再入场"
    Write-Host "      0 = 立即入场；适当延迟可避开开轮瞬间的拥堵"
    $Script:WizDelay = Ask-Int "延迟(毫秒)" $Script:WizDelay 0 60000
}

function Edit-Gas {
    Show-WizHeader
    Write-Host "    ---- 手续费 / Gas ----"
    Write-Host "      [1] 固定 gas 价(默认 0.05 gwei，每笔都按这个价发)"
    Write-Host "      [2] 自动: 按链上实时价上浮，并设上限保护"
    Write-Host "    当前: $(Get-GasText)"
    $ch = Read-Menu "    请选择 [1/2]"
    if ($ch -eq '2') {
        $Script:WizGasMult = Ask-Dec "上浮倍数(相对链上实时价)" $Script:WizGasMult 1 5
        $Script:WizGasMax  = Ask-Dec "gas 上限 (gwei，防止拥堵时被扣爆)" $Script:WizGasMax 0.5 200
        $Script:WizGasMode = 'auto'
    } else {
        $def = '0.05'
        if ($Script:WizGasFixed) { $def = $Script:WizGasFixed }
        $Script:WizGasFixed = Ask-Dec "固定 gas 价 (gwei)" $def 0.01 200
        $Script:WizGasMode = 'fixed'
    }
}

function Edit-Claim {
    Show-WizHeader
    Write-Host "    领取返利间隔: 每隔多少秒扫一次可领取的退款/空投"
    Write-Host "      太小浪费节点额度，太大会漏领"
    $Script:WizClaim = Ask-Int "间隔(秒)" $Script:WizClaim 10 3600
}

function Edit-Bnb {
    Show-WizHeader
    Write-Host "    最低 BNB 余额: 低于这个值只提醒，不中断运行"
    $Script:WizBnb = Ask-Dec "最低 BNB" $Script:WizBnb 0 1
}

function Edit-Miner {
    Show-WizHeader
    Write-Host "    ---- 中奖处理 / 组矿机 ----"
    Write-Host "      说明: 每轮 100 席抽 2 名中奖者，由链上 VRF 随机决定，脚本无法操控中不中奖。"
    Write-Host "            中奖 = 门票自动换成 FTS + 获得等额矿机额度(需在 48 小时内领取)。"
    Write-Host "            老系统保留 formLP 接口: 老额度 >= 房间阈值(通常 100U) 后，"
    Write-Host "            固定支付 100 USDT + 等值 FTS 即可组机，与额度多少无关。"
    Write-Host "    当前中奖处理: $(Get-ClaimWinText)"
    Write-Host "      [1] 中奖后自动领取额度    [2] 中奖后不领取"
    $cw = Read-Menu "    请选择 [1/2]"
    $Script:WizClaimWin = if ($cw -eq '2') { '0' } else { '1' }
    Write-Host ""
    Write-Host "    当前组矿机: $(Get-MinerText)"
    Write-Host "      [1] 开启组矿机    [2] 关闭"
    $ch = Read-Menu "    请选择 [1/2]"
    if ($ch -eq '1') {
        $Script:WizMiner = '1'
        Write-Host ""
        Write-Host "    组机模式: 老额度按固定 100U 支付；新版额度按额度实额支付"
        Write-Host "      [1] 只用老额度(固定金额)   [2] 只用新版额度   [3] 两者都组"
        $md = Read-Menu "    请选择 [1/2/3]"
        if ($md -eq '2') { $Script:WizMinerMode = 'new' }
        elseif ($md -eq '3') { $Script:WizMinerMode = 'both' }
        else { $Script:WizMinerMode = 'old' }
        if ($Script:WizMinerMode -ne 'new') {
            $Script:WizMinerUsd = Ask-Dec "老系统组机固定支付(USDT)" $Script:WizMinerUsd 1 10000
        }
    } else {
        $Script:WizMiner = '0'
    }
}

function Get-AutoReferrer {
    param([string]$Addr)
    $code = @'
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
    } catch (e) {}
  }
  console.log("");
})();
'@
    $out = Invoke-NodeJs 'ref-detect' $code $Addr
    $line = @($out | Where-Object { $_ -match '^0x[a-fA-F0-9]{40}$' } | Select-Object -Last 1)
    if ($line.Count -gt 0) { return [string]$line[0] }
    return ''
}

function Add-Account {
    Show-WizHeader
    Write-Host "    ---- 添加账号 ----"
    if (-not (Test-Path -LiteralPath 'wallets.json')) { Set-Content -LiteralPath 'wallets.json' -Value '{"wallets": []}' -Encoding ASCII }

    $pk = ''
    # 注意: Read-Host -AsSecureString 在 stdin 被重定向时(管道/文件)会永久挂起，
    # 既不报错也不返回。所以重定向时退回普通 Read-Host —— 反正没有回显。
    $pipeMode = [Console]::IsInputRedirected
    # stdin 到 EOF 时 Read-Host 一直返回空串，不设上限就是死循环刷错误
    $eof = 0
    while ($true) {
        if ($pipeMode) {
            $pk = "$(Read-Host '    私钥 (64位hex，可不带0x)')".Trim()
        } else {
            $sec = Read-Host "    私钥 (64位hex，可不带0x，输入不显示)" -AsSecureString
            $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
            # SecureString 内部是 UTF-16，必须用 PtrToStringBSTR；
            # PtrToStringAuto 依赖系统 ANSI/Unicode 模式，跨机器可能解出乱码
            try { $pk = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
            $pk = "$pk".Trim()
        }
        if ($pipeMode -and [string]::IsNullOrWhiteSpace($pk)) {
            $eof++
            if ($eof -ge 3) { Write-Die "输入已结束(EOF)，配置向导退出" }
        } else { $eof = 0 }
        if ($pk -match '^0x') { $pk = $pk.Substring(2) }
        if ($pk -match '^[0-9a-fA-F]{64}$') { break }
        Write-WarnMsg "私钥格式错误(必须是 64 位十六进制)"
    }
    $addr = ''
    while ($true) {
        $addr = "$(Read-Host '    钱包地址 (0x开头)')".Trim()
        if ($pipeMode -and [string]::IsNullOrWhiteSpace($addr)) {
            $eof++
            if ($eof -ge 3) { Write-Die "输入已结束(EOF)，配置向导退出" }
        } else { $eof = 0 }
        if ($addr -match '^0x[a-fA-F0-9]{40}$') { break }
        Write-WarnMsg "地址格式错误"
    }
    $ref = ''
    $zeroRef = '0x0000000000000000000000000000000000000000'
    Write-Host "    推荐人地址: 直接回车 = 自动检测链上绑定；确认没有推荐人可填 $zeroRef"
    while ($true) {
        $ref = "$(Read-Host '    推荐人地址 [自动检测]')".Trim()
        if ($pipeMode -and [string]::IsNullOrWhiteSpace($ref)) {
            $eof++
            if ($eof -ge 3) { Write-Die "输入已结束(EOF)，配置向导退出" }
        } else { $eof = 0 }
        if ([string]::IsNullOrWhiteSpace($ref)) {
            Write-Host "    正在链上查询推荐关系..."
            $auto = Get-AutoReferrer $addr
            if ($auto -match '^0x[a-fA-F0-9]{40}$' -and $auto.ToLower() -ne $zeroRef) {
                $ref = $auto
                Write-Ok "已自动识别推荐人: $ref"
            } else {
                Write-WarnMsg "链上没有已绑定的推荐人，将使用零地址（无推荐人）"
                $ref = $zeroRef
            }
            break
        }
        if ($ref -match '^0x[a-fA-F0-9]{40}$') { break }
        Write-WarnMsg "地址格式错误（0x + 40 位十六进制），或直接回车自动检测"
    }

    # 私钥不放进环境变量(同用户可用 Process Explorer / WMI 读到)，改从 stdin 传
    $code = @'
const fs=require("fs");
const lines=fs.readFileSync(0,"utf8").split("\n");
const pk=(lines[0]||"").trim(), addr=(lines[1]||"").trim(), ref=(lines[2]||"").trim();
// v1.7.1: 落盘前即时校验私钥是否对应该地址
const { Wallet }=require("ethers");
const derived=new Wallet("0x"+pk).address;
if(derived.toLowerCase()!==addr.toLowerCase()){
  console.error("私钥与地址不匹配(实际 "+derived+")，未写入"); process.exit(3);
}
const d=JSON.parse(fs.readFileSync("wallets.json","utf8"));
if(d.wallets.some(w=>String(w.ADDRESS).toLowerCase()===addr.toLowerCase())){
  console.error("该地址已在列表中"); process.exit(2);
}
d.wallets.push({PRIVATE_KEY:pk,ADDRESS:addr,REFERRER:ref});
const tmp="wallets.json.tmp";
fs.writeFileSync(tmp,JSON.stringify(d,null,2),{mode:0o600});
try { fs.renameSync(tmp,"wallets.json"); } finally { if (fs.existsSync(tmp)) { try { fs.unlinkSync(tmp); } catch(e){} } }
'@
    $out = Invoke-NodeJs 'wallet-add' $code ($pk + "`n" + $addr + "`n" + $ref)
    if ($Script:LastNodeExit -ne 0) {
        foreach ($l in $out) { Write-WarnMsg "$l" }
        Start-Sleep -Seconds 1
        return
    }
    $Script:WizAccountCount = -1    # 账号变了，缓存失效
    Set-FileAcl 'wallets.json'      # 重写过的文件 ACL 会重置，重新收紧
    Write-Ok "账号 $addr 已添加"
    Start-Sleep -Seconds 1
}

function Clear-Accounts {
    $a = Read-Menu "    确认清空全部账号? 不可恢复 (y/N)"
    if ($a -match '^[Yy]') {
        Set-Content -LiteralPath 'wallets.json' -Value '{"wallets": []}' -Encoding ASCII
        $Script:WizAccountCount = -1    # 账号变了，缓存失效
        Set-FileAcl 'wallets.json'
        Write-Ok "已清空"
    } else {
        Write-Host "    已取消"
    }
    Start-Sleep -Seconds 1
}

function Set-AccountLimits {
    Show-WizHeader
    Write-Host "    ---- 单账号每日场次限制 ----"
    Write-Host "      为每个账号单独设置每天最多入场多少场。"
    Write-Host "      输入 0 = 该账号不限制；留空 = 跟随全局设置。"
    Write-Host "      当前全局: $(Get-DailyText)"
    $code = @'
const fs=require("fs");
try{const d=JSON.parse(fs.readFileSync("wallets.json","utf8"));d.wallets.forEach((w,i)=>console.log(i+"|"+w.ADDRESS+"|"+(w.DAILY_ENTRY_LIMIT===undefined?"":w.DAILY_ENTRY_LIMIT)));}catch(e){}
'@
    $lines = Invoke-NodeJs 'acc-limits' $code
    if (-not $lines -or $lines.Count -eq 0) { Write-Host "    (还没有账号)"; Start-Sleep -Seconds 1; return }
    foreach ($l in $lines) {
        $p = "$l".Split('|')
        if ($p.Count -lt 2) { continue }
        $idx = $p[0]; $addr = $p[1]; $cur = if ($p.Count -gt 2) { $p[2] } else { '' }
        $hint = if ($cur) { $cur } else { '跟随全局' }
        $v = Read-Menu "    [$([int]$idx + 1)] $addr  上限 [$hint]"
        if ($v -match '^\d+$') {
            $wc = 'try{const fs=require("fs");const d=JSON.parse(fs.readFileSync("wallets.json","utf8"));d.wallets[' + $idx + '].DAILY_ENTRY_LIMIT=Number("' + $v + '");const t="wallets.json.tmp";fs.writeFileSync(t,JSON.stringify(d,null,2),{mode:0o600});try{fs.renameSync(t,"wallets.json")}finally{if(fs.existsSync(t))try{fs.unlinkSync(t)}catch(e){}}}catch(e){console.error(e.message);process.exit(1)}'
            $null = Invoke-NodeJs 'acc-limit-set' $wc
            if ($Script:LastNodeExit -ne 0) { Write-WarnMsg "写入失败" }
        } elseif ($v) { Write-WarnMsg "需为整数，跳过" }
    }
    Write-Ok "单账号场次限制已更新"
    Start-Sleep -Seconds 1
}

function Show-Accounts {
    while ($true) {
        Show-WizHeader
        Write-Host "    ---- 账号管理 ----"
        if (Test-Path -LiteralPath 'wallets.json') {
            $code = 'try{const d=JSON.parse(require("fs").readFileSync("wallets.json","utf8"));if(!d.wallets.length)console.log("    (还没有账号)");d.wallets.forEach((w,i)=>console.log("    ["+(i+1)+"] "+w.ADDRESS+"   推荐人 "+w.REFERRER+"   场次 "+(w.DAILY_ENTRY_LIMIT===undefined?"跟随全局":w.DAILY_ENTRY_LIMIT)));}catch(e){console.log("    (还没有账号)")}'
            $lines = Invoke-NodeJs 'acc-list' $code
            foreach ($l in $lines) { Write-Host "$l" }
        } else {
            Write-Host "    (还没有账号)"
        }
        Write-Host "    ------------------------------------------------"
        Write-Host "      [1] 添加账号    [2] 清空重录    [3] 场次限制    [0] 返回"
        $ch = Read-Menu "    请选择"
        switch ($ch) {
            '1' { Add-Account }
            '2' { Clear-Accounts }
            '3' { Set-AccountLimits }
            default { return }
        }
    }
}

function Reset-Defaults {
    $a = Read-Menu "    恢复全部设置为默认值? (y/N)"
    if ($a -match '^[Yy]') {
        $Script:WizRooms = '0,1,2'; $Script:WizMin = '30'; $Script:WizMax = '60'; $Script:WizDelay = '0'
        $Script:WizGasMode = 'fixed'; $Script:WizGasFixed = '0.05'; $Script:WizGasMax = '10'; $Script:WizGasMult = '1.25'
        $Script:WizClaim = '20'; $Script:WizBnb = '0.005'
        $Script:WizMiner = '0'; $Script:WizMinerUsd = '100'; $Script:WizMinerMode = 'old'; $Script:WizClaimWin = '1'
        $Script:WizFlex = '0'
        $Script:WizBuyOn = '0'; $Script:WizBuyMaxPrice = ''; $Script:WizBuyMaxTotal = ''
        $Script:WizSellOn = '0'; $Script:WizSellMode = 'fixed'; $Script:WizSellPrice = ''; $Script:WizSellAmount = ''
        $Script:WizApproveMode = 'rounds'; $Script:WizApproveRounds = '1'; $Script:WizApproveUsd = ''
$Script:WizWebSync = '0'; $Script:WizWebFunds = '0'
$Script:WizDailyLimit = '0'
        $Script:WizBrowserAuto = '1'; $Script:WizBrowserAutoInstall = '1'; $Script:WizBrowserHeadless = '1'
        $Script:WizBrowserPath = ''; $Script:WizBrowserProxy = ''; $Script:WizBrowserEnvVary = '1'; $Script:WizBrowserStaggerMs = '1200'
        $Script:WizExtensionMode = 'auto'; $Script:WizExtensionDir = ''
        $Script:WizCaptchaMode = 'manual'; $Script:WizCaptchaMaxAttempts = '3'; $Script:WizCaptchaPauseMs = '300000'; $Script:WizCaptchaCommand = ''
        $Script:WizFstarEnabled = '1'; $Script:WizFstarRooms = '0,1,2'; $Script:WizFstarDailyEntryLimit = '0'
        $Script:WizFstarQueueAddr = '0x2DC7D8b407Da7d54433B0B81E628c5f769D700D1'
        $Script:WizFstarApiBase = 'https://fatris.fans/api/fstar-permit'
        Write-Ok "已恢复默认(尚未保存)"
    } else {
        Write-Host "    已取消"
    }
    Start-Sleep -Seconds 1
}

function Save-Wiz {
    if ([string]::IsNullOrWhiteSpace($Script:WizRooms)) { Write-WarnMsg "至少要选一个房间"; Start-Sleep -Seconds 1; return $false }
    if ([int]$Script:WizMin -ge [int]$Script:WizMax) { Write-WarnMsg "抢位下限必须小于上限"; Start-Sleep -Seconds 1; return $false }

    $env:WIZ_ROOMS = $Script:WizRooms
    $env:WIZ_MIN = $Script:WizMin
    $env:WIZ_MAX = $Script:WizMax
    $env:WIZ_DELAY = $Script:WizDelay
    $env:WIZ_GAS_MODE = $Script:WizGasMode
    $env:WIZ_GAS_FIXED = $Script:WizGasFixed
    $env:WIZ_GAS_MAX = $Script:WizGasMax
    $env:WIZ_GAS_MULT = $Script:WizGasMult
    $env:WIZ_CLAIM = $Script:WizClaim
    $env:WIZ_BNB = $Script:WizBnb
    $env:WIZ_MINER = $Script:WizMiner
    $env:WIZ_MINER_USD = $Script:WizMinerUsd
    $env:WIZ_CLAIM_WIN = $Script:WizClaimWin
    $env:WIZ_MINER_MODE = $Script:WizMinerMode
    $env:WIZ_FLEX = $Script:WizFlex
    $env:WIZ_BUY_ON = $Script:WizBuyOn
    $env:WIZ_BUY_MAX_PRICE = $Script:WizBuyMaxPrice
    $env:WIZ_BUY_MAX_TOTAL = $Script:WizBuyMaxTotal
    $env:WIZ_SELL_ON = $Script:WizSellOn
    $env:WIZ_SELL_MODE = $Script:WizSellMode
    $env:WIZ_SELL_PRICE = $Script:WizSellPrice
    $env:WIZ_SELL_AMOUNT = $Script:WizSellAmount
    $env:WIZ_APPROVE_MODE = $Script:WizApproveMode
    $env:WIZ_APPROVE_ROUNDS = $Script:WizApproveRounds
    $env:WIZ_APPROVE_USD = $Script:WizApproveUsd
    $env:WIZ_UPDATE_TOKEN = $Script:WizUpdateToken
    $env:WIZ_AUTO_UPDATE = $Script:WizAutoUpdate
    $env:WIZ_WEB_SYNC = $Script:WizWebSync
    $env:WIZ_DAILY_LIMIT = $Script:WizDailyLimit
    $env:WIZ_WEB_FUNDS = $Script:WizWebFunds
    $env:WIZ_BROWSER_AUTO = $Script:WizBrowserAuto
    $env:WIZ_BROWSER_AUTO_INSTALL = $Script:WizBrowserAutoInstall
    $env:WIZ_BROWSER_HEADLESS = $Script:WizBrowserHeadless
    $env:WIZ_BROWSER_PATH = $Script:WizBrowserPath
    $env:WIZ_BROWSER_PROXY = $Script:WizBrowserProxy
    $env:WIZ_BROWSER_ENV_VARY = $Script:WizBrowserEnvVary
    $env:WIZ_BROWSER_STAGGER_MS = $Script:WizBrowserStaggerMs
    $env:WIZ_EXTENSION_MODE = $Script:WizExtensionMode
    $env:WIZ_EXTENSION_DIR = $Script:WizExtensionDir
    $env:WIZ_CAPTCHA_MODE = $Script:WizCaptchaMode
    $env:WIZ_CAPTCHA_MAX_ATTEMPTS = $Script:WizCaptchaMaxAttempts
    $env:WIZ_CAPTCHA_PAUSE_MS = $Script:WizCaptchaPauseMs
    $env:WIZ_CAPTCHA_COMMAND = $Script:WizCaptchaCommand
    $env:WIZ_FSTAR_ENABLED = $Script:WizFstarEnabled
    $env:WIZ_FSTAR_ROOMS = $Script:WizFstarRooms
    $env:WIZ_FSTAR_DAILY_ENTRY_LIMIT = $Script:WizFstarDailyEntryLimit
    $env:WIZ_FSTAR_QUEUE_ADDR = $Script:WizFstarQueueAddr
    $env:WIZ_FSTAR_API_BASE = $Script:WizFstarApiBase

    $code = @'
const fs=require("fs");
let c={};
try{c=JSON.parse(fs.readFileSync("config.json","utf8"))}catch(e){}
const e=process.env;
c.ROOMS=String(e.WIZ_ROOMS||"0,1,2").split(",").map(s=>Number(s.trim())).filter(n=>!isNaN(n));
c.SNIPE_MIN_COUNT=Number(e.WIZ_MIN);
c.SNIPE_MAX_COUNT=Number(e.WIZ_MAX);
c.SNIPE_DELAY_MS=Number(e.WIZ_DELAY);
c.CLAIM_INTERVAL_MS=Number(e.WIZ_CLAIM)*1000;
c.MIN_BNB_GAS=Number(e.WIZ_BNB);
c.GAS_MAX_GWEI=Number(e.WIZ_GAS_MAX);
c.GAS_MULT=Number(e.WIZ_GAS_MULT);
if(e.WIZ_GAS_MODE==="fixed")c.GAS_GWEI=Number(e.WIZ_GAS_FIXED);else c.GAS_GWEI=null;
c.MINER_ENABLED=String(e.WIZ_MINER)==="1";
c.MINER_USD=Number(e.WIZ_MINER_USD);
c.MINER_MODE=String(e.WIZ_MINER_MODE||"old");
c.CLAIM_WIN=String(e.WIZ_CLAIM_WIN)==="1";
c.FLEX_DECISION=String(e.WIZ_FLEX)==="1";
// 界面上只有一个"灵活资金决策"总开关，保存时同步两个子项，避免 config 里旧的 false 把总开关顶掉
c.FLEX_GAS_POOLING=c.FLEX_DECISION;
c.FLEX_FUND_AGGREGATION=c.FLEX_DECISION;
c.UPDATE_TOKEN=String(e.WIZ_UPDATE_TOKEN||"").trim();
// v1.7.1: 自动更新开关与 token 解绑 —— 公开仓库没有 token 也照样能检查更新
c.AUTO_UPDATE=String(e.WIZ_AUTO_UPDATE)==="1";
c.DAILY_ENTRY_LIMIT=Math.max(0,Math.floor(Number(e.WIZ_DAILY_LIMIT||0)));
c.WEB_AUTO_SYNC=String(e.WIZ_WEB_SYNC)==="1";             // 网页合约自动同步，默认关
c.WEB_SYNC_ALLOW_FUNDS_KEYS=String(e.WIZ_WEB_FUNDS)==="1"; // 资金字段写回，默认关
// FTS 自动买卖: 开关默认关；阈值只在用户填了才写入(不设默认值)
c.TRADE_BUY_ENABLED=String(e.WIZ_BUY_ON)==="1";
if(String(e.WIZ_BUY_MAX_PRICE||"").trim()!=="")c.TRADE_BUY_MAX_PRICE=Number(e.WIZ_BUY_MAX_PRICE);else delete c.TRADE_BUY_MAX_PRICE;
if(String(e.WIZ_BUY_MAX_TOTAL||"").trim()!=="")c.TRADE_BUY_MAX_TOTAL=Number(e.WIZ_BUY_MAX_TOTAL);else delete c.TRADE_BUY_MAX_TOTAL;
c.TRADE_SELL_ENABLED=String(e.WIZ_SELL_ON)==="1";
c.TRADE_SELL_MODE=String(e.WIZ_SELL_MODE||"fixed");
if(String(e.WIZ_SELL_PRICE||"").trim()!=="")c.TRADE_SELL_PRICE=Number(e.WIZ_SELL_PRICE);else delete c.TRADE_SELL_PRICE;
if(String(e.WIZ_SELL_AMOUNT||"").trim()!=="")c.TRADE_SELL_AMOUNT=Number(e.WIZ_SELL_AMOUNT);else delete c.TRADE_SELL_AMOUNT;
// 授权额度: 按U数写 APPROVE_USD(删 APPROVE_ROUNDS)；按场数反之
if(String(e.WIZ_APPROVE_MODE)==="usd"){
  // v1.7.1: 0 = 全部余额已废弃；向导与引擎都回落到"按场数 1"
  const u=Number(String(e.WIZ_APPROVE_USD||"1").trim()||1);
  if(u>0){c.APPROVE_USD=u;delete c.APPROVE_ROUNDS;}else{c.APPROVE_ROUNDS=1;delete c.APPROVE_USD;}
}
else{c.APPROVE_ROUNDS=Math.max(1,Math.floor(Number(e.WIZ_APPROVE_ROUNDS||1)));delete c.APPROVE_USD;}
// ---- v1.9.0 追加: 浏览器自动化 / 扩展 / 验证码兜底 / FStar 子币 ----
// 布尔写 true/false，数字写 number，字符串原样；只写这些新键，旧字段与未知字段保留
c.BROWSER_AUTO=String(e.WIZ_BROWSER_AUTO)==="1";
c.BROWSER_AUTO_INSTALL=String(e.WIZ_BROWSER_AUTO_INSTALL)==="1";
c.BROWSER_HEADLESS=String(e.WIZ_BROWSER_HEADLESS)==="1";
c.BROWSER_PATH=String(e.WIZ_BROWSER_PATH||"").trim();
c.BROWSER_PROXY=String(e.WIZ_BROWSER_PROXY||"").trim();
c.BROWSER_ENV_VARY=String(e.WIZ_BROWSER_ENV_VARY)==="1";
const wizInt=(v,d,lo,hi)=>{const n=Math.floor(Number(v));if(!Number.isFinite(n))return d;if(n<lo)return lo;if(n>hi)return hi;return n;};
c.BROWSER_STAGGER_MS=wizInt(e.WIZ_BROWSER_STAGGER_MS,1200,0,30000);
c.EXTENSION_MODE=["auto","on","off"].indexOf(String(e.WIZ_EXTENSION_MODE))>=0?String(e.WIZ_EXTENSION_MODE):"auto";
c.EXTENSION_DIR=String(e.WIZ_EXTENSION_DIR||"").trim();
c.CAPTCHA_MODE=["manual","local-command","external","disabled"].indexOf(String(e.WIZ_CAPTCHA_MODE))>=0?String(e.WIZ_CAPTCHA_MODE):"manual";
c.CAPTCHA_MAX_ATTEMPTS=wizInt(e.WIZ_CAPTCHA_MAX_ATTEMPTS,3,1,10);
c.CAPTCHA_PAUSE_MS=wizInt(e.WIZ_CAPTCHA_PAUSE_MS,300000,1000,Number.MAX_SAFE_INTEGER);
c.CAPTCHA_COMMAND=String(e.WIZ_CAPTCHA_COMMAND||"").trim();
c.FSTAR_ENABLED=String(e.WIZ_FSTAR_ENABLED)==="1";
// FSTAR_ROOMS 与 ROOMS 一样存成数字数组；load 时 node 的 put 会转成逗号字符串
c.FSTAR_ROOMS=String(e.WIZ_FSTAR_ROOMS||"0,1,2").split(",").map(s=>Number(s.trim())).filter(n=>Number.isInteger(n)&&n>=0&&n<=5);
c.FSTAR_DAILY_ENTRY_LIMIT=wizInt(e.WIZ_FSTAR_DAILY_ENTRY_LIMIT,0,0,Number.MAX_SAFE_INTEGER);
c.FSTAR_QUEUE_ADDR=String(e.WIZ_FSTAR_QUEUE_ADDR||"").trim();
c.FSTAR_API_BASE=String(e.WIZ_FSTAR_API_BASE||"").trim();
const tmp="config.json.tmp";
fs.writeFileSync(tmp,JSON.stringify(c,null,2)+"\n");
try { fs.renameSync(tmp,"config.json"); } finally { if (fs.existsSync(tmp)) { try { fs.unlinkSync(tmp); } catch(e){} } }
'@
    $null = Invoke-NodeJs 'cfg-write' $code
    $rc = $Script:LastNodeExit
    foreach ($k in 'WIZ_ROOMS','WIZ_MIN','WIZ_MAX','WIZ_DELAY','WIZ_GAS_MODE','WIZ_GAS_FIXED','WIZ_GAS_MAX','WIZ_GAS_MULT','WIZ_CLAIM','WIZ_BNB','WIZ_MINER','WIZ_MINER_USD','WIZ_MINER_MODE','WIZ_CLAIM_WIN','WIZ_FLEX','WIZ_BUY_ON','WIZ_BUY_MAX_PRICE','WIZ_BUY_MAX_TOTAL','WIZ_SELL_ON','WIZ_SELL_MODE','WIZ_SELL_PRICE','WIZ_SELL_AMOUNT','WIZ_APPROVE_MODE','WIZ_APPROVE_ROUNDS','WIZ_APPROVE_USD','WIZ_UPDATE_TOKEN','WIZ_AUTO_UPDATE','WIZ_WEB_SYNC','WIZ_WEB_FUNDS','WIZ_DAILY_LIMIT','WIZ_BROWSER_AUTO','WIZ_BROWSER_AUTO_INSTALL','WIZ_BROWSER_HEADLESS','WIZ_BROWSER_PATH','WIZ_BROWSER_PROXY','WIZ_BROWSER_ENV_VARY','WIZ_BROWSER_STAGGER_MS','WIZ_EXTENSION_MODE','WIZ_EXTENSION_DIR','WIZ_CAPTCHA_MODE','WIZ_CAPTCHA_MAX_ATTEMPTS','WIZ_CAPTCHA_PAUSE_MS','WIZ_CAPTCHA_COMMAND','WIZ_FSTAR_ENABLED','WIZ_FSTAR_ROOMS','WIZ_FSTAR_DAILY_ENTRY_LIMIT','WIZ_FSTAR_QUEUE_ADDR','WIZ_FSTAR_API_BASE') {
        Remove-Item "Env:$k" -ErrorAction SilentlyContinue
    }
    if ($rc -ne 0) { Write-WarnMsg "写入 config.json 失败"; Start-Sleep -Seconds 1; return $false }
    # 注意: node 是写 .tmp 再 rename，Windows 上 rename 保留的是 tmp 的 ACL(目录继承)，
    # 所以每次重写都必须重新收紧一次，否则之前设的 ACL 就白做了
    Set-FileAcl 'config.json'

    # 老版本会在每个账号里存 SNIPE_MIN/MAX/DELAY，会覆盖全局设置 -> 提示统一
    $chk = 'try{const d=JSON.parse(require("fs").readFileSync("wallets.json","utf8"));console.log(d.wallets.filter(w=>w.SNIPE_MIN_COUNT!==undefined||w.SNIPE_MAX_COUNT!==undefined||w.SNIPE_DELAY_MS!==undefined).length)}catch(e){console.log(0)}'
    $ov = Invoke-NodeJs 'cfg-ovr' $chk
    if ("$ov" -match '^\d+$' -and [int]$ov -gt 0) {
        Write-Host ""
        Write-WarnMsg "有 $ov 个账号带独立抢位设置，会覆盖上面的全局值"
        $a = Read-Menu "    改为统一使用全局设置? (Y/n)"
        if ($a -notmatch '^[Nn]') {
            $strip = @'
const fs=require("fs");
const d=JSON.parse(fs.readFileSync("wallets.json","utf8"));
d.wallets.forEach(w=>{delete w.SNIPE_MIN_COUNT;delete w.SNIPE_MAX_COUNT;delete w.SNIPE_DELAY_MS;});
const tmp="wallets.json.tmp";
fs.writeFileSync(tmp,JSON.stringify(d,null,2),{mode:0o600});
try { fs.renameSync(tmp,"wallets.json"); } finally { if (fs.existsSync(tmp)) { try { fs.unlinkSync(tmp); } catch(e){} } }
'@
            $null = Invoke-NodeJs 'wallet-strip' $strip
            Set-FileAcl 'wallets.json'   # 同上: rename 会把 ACL 重置成目录继承
            Write-Ok "已统一为全局设置"
        } else {
            Write-Host "    保留账号独立设置(全局值对这些账号不生效)"
        }
    }
    return $true
}

function Invoke-Wizard {
    Load-Wiz
    while ($true) {
        Show-WizHeader
        Write-Host "      [1] 参与房间          [2] 抢位人数区间"
        Write-Host "      [3] 抢单延迟          [4] 手续费 / Gas"
        Write-Host "      [5] 领取返利间隔      [6] 最低 BNB 余额"
        Write-Host "      [7] 账号管理          [8] 恢复默认值"
        Write-Host "      [9] 中奖处理/组矿机   [10] 自动更新开关 / Token"
        Write-Host "      [11] 灵活资金决策     [12] 保存并退出"
        Write-Host "      [13] FTS自动买入      [14] FTS自动卖出"
        Write-Host "      [15] 授权额度       [16] 网页合约同步"
        Write-Host "      [17] 每日场次限制"
        Write-Host "      [18] 浏览器自动化     [19] 验证码兜底"
        Write-Host "      [20] 子币 / FStar（星辰计划）"
        Write-Host "      [0] 不保存退出"
        Write-Host "  ----------------------------------------------------"
        $ch = Read-Menu "    请选择"
        switch ($ch) {
            '1' { Edit-Rooms }
            '2' { Edit-Range }
            '3' { Edit-Delay }
            '4' { Edit-Gas }
            '5' { Edit-Claim }
            '6' { Edit-Bnb }
            '7' { Show-Accounts }
            '8' { Reset-Defaults }
            '9' { Edit-Miner }
            '10' { Edit-Update }
            '11' { Edit-Flex }
            '13' { Edit-Buy }
            '14' { Edit-Sell }
            '15' { Edit-Approve }
            '16' { Edit-WebSync }
            '17' { Edit-Daily }
            '18' { Edit-Browser }
            '19' { Edit-Captcha }
            '20' { Edit-Fstar }
            '12' { if (Save-Wiz) { return $true } }
            '0' { Write-Host ""; Write-Host "  已退出，未做任何修改"; return $false }
        }
    }
}

# ---- 进入引导页 ----
if ($DoInit -or $DoWizard -or (-not (Test-Path -LiteralPath 'wallets.json'))) {
    Write-Step "[3/5] 配置向导..."
    if ([Console]::IsInputRedirected -and $env:FTS_ALLOW_PIPE_INIT -ne '1') {
        Write-Die "配置向导需要交互式终端。请在 PowerShell 窗口里直接执行: powershell -ExecutionPolicy Bypass -File autofts.ps1 --init"
    }
    if (Invoke-Wizard) {
        Write-Host ""
        Write-Ok "配置已保存到 config.json（账号在 wallets.json）"
        Write-Host "  当前设置: 房间=$(Get-RoomsText) 抢位=$($Script:WizMin)~$($Script:WizMax) 延迟=$($Script:WizDelay)ms 手续费=$(Get-GasText)"
        # 自动加密: 设了 FTS_WALLET_PASSWORD 就加密，没设就跳过(不阻断)
        & $Script:NodeExe core.js autoencrypt
        Write-Host ""
        Write-Host "下一步建议(按顺序):"
        Write-Host "  powershell -ExecutionPolicy Bypass -File autofts.ps1 --selftest   # 只读体检，一分钱不花"
        Write-Host "  powershell -ExecutionPolicy Bypass -File autofts.ps1 --dry-run    # 全流程演练，交易不上链"
        Write-Host "  powershell -ExecutionPolicy Bypass -File autofts.ps1 --run        # 确认无误后再正式运行"
    }
    exit 0
}

$vcode = @'
const fs=require("fs");
let d;
try{d=JSON.parse(fs.readFileSync("wallets.json","utf8"))}
catch(e){console.error("wallets.json 不是合法的 JSON: "+e.message);process.exit(1)}
// 加密钱包没有明文 wallets 字段: 交给 core.js 用 FTS_WALLET_PASSWORD 解密后再校验
if(d&&d.encrypted===true){
  if(!process.env.FTS_WALLET_PASSWORD){console.error("wallets.json 已加密，但未设置 FTS_WALLET_PASSWORD，引擎将无法解密");process.exit(1)}
  console.log("钱包已加密，账号校验交由引擎解密后进行");process.exit(0)
}
if(!d||!Array.isArray(d.wallets)||d.wallets.length===0){console.error("wallets.json 中没有账号");process.exit(1)}
console.log("已加载 "+d.wallets.length+" 个账号配置");
'@
$vout = Invoke-NodeJs 'wallet-check' $vcode
foreach ($l in $vout) { Write-Host "$l" }
if ($Script:LastNodeExit -ne 0) { Write-Die "wallets.json 无效/无账号，请执行 --init；加密钱包请设置 FTS_WALLET_PASSWORD" }

# ============================================================
if ($Mode -eq 'selftest') {
    Write-Step "[4/5] 启动准备..."
    Write-Step "[5/5] 运行自检 (模式: selftest)..."
    Write-Host "--------------------------------------------------------"
    & $Script:NodeExe core.js selftest
    exit $LASTEXITCODE
}

Write-Step "[4/5] 启动准备..."
Write-Step "[5/5] 启动引擎 (模式: $Mode)..."
Write-Host "--------------------------------------------------------"

# 清掉上一轮遗留的停止标志
Remove-Item -LiteralPath $Script:StopFlag -Force -ErrorAction SilentlyContinue

# 日志清理: 只保留最近 7 天
Get-ChildItem -Path $Script:LogDir -Filter 'fts-*.log' -ErrorAction SilentlyContinue |
    Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-7) } |
    Remove-Item -Force -ErrorAction SilentlyContinue

$restarts   = 0
$restartMax = 50
if ($env:FTS_RESTART_MAX -match '^\d+$') { $restartMax = [int]$env:FTS_RESTART_MAX }
$stableReset = 300
if ($env:FTS_STABLE_RESET -match '^\d+$') { $stableReset = [int]$env:FTS_STABLE_RESET }

$running = $true
while ($running) {
    if (Test-Path -LiteralPath $Script:StopFlag) {
        Write-Host "检测到停止标志，外壳循环退出"
        Remove-Item -LiteralPath $Script:StopFlag -Force -ErrorAction SilentlyContinue
        break
    }

    $startTs = Get-Date
    # 不用 Start-Process: PS 5.1 在环境里同时存在 Path / PATH 时会抛
    # "Item has already been added. Key in dictionary: 'Path'"，导致子进程根本起不来。
    # 直接用 .NET Process，行为稳定，且子进程会继承当前控制台(输出实时可见)。
    $code = -1
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $Script:NodeExe
        # 用绝对路径启动: 这样进程命令行里带完整路径，--stop 的兜底匹配才不会误杀别的项目
        $psi.Arguments = '"' + (Join-Path $Script:WorkDir 'core.js') + '" ' + $Mode
        $psi.WorkingDirectory = $Script:WorkDir
        $psi.UseShellExecute = $false
        $proc = New-Object System.Diagnostics.Process
        $proc.StartInfo = $psi
        $null = $proc.Start()
        Set-Content -LiteralPath $Script:PidFile -Value @("shell=$PID", "node=$($proc.Id)") -Encoding ASCII -ErrorAction SilentlyContinue
        # 注: Ctrl-C 时 Windows 会给整个控制台进程组发 CTRL_C_EVENT，
        # node 收到后会自己退出，所以这里不额外注册 CancelKeyPress
        # （PS 里那个事件在后台线程跑，脚本块不可靠，收益不抵风险）。
        $proc.WaitForExit()
        $code = $proc.ExitCode
    } catch {
        Write-ErrMsg "启动引擎失败: $($_.Exception.Message)"
        $code = -1
    } finally {
        if ($proc) { try { $proc.Dispose() } catch { } }
        Remove-Item -LiteralPath $Script:PidFile -Force -ErrorAction SilentlyContinue
    }

    $ranSec = [int]((Get-Date) - $startTs).TotalSeconds
    if ($ranSec -ge $stableReset -and $restarts -ne 0) {
        Write-Host "已稳定运行 ${ranSec}s(>= ${stableReset}s)，崩溃计数重置为 0"
        $restarts = 0
    }

    if (Test-Path -LiteralPath $Script:StopFlag) {
        Write-Host "检测到停止标志，外壳循环退出"
        Remove-Item -LiteralPath $Script:StopFlag -Force -ErrorAction SilentlyContinue
        break
    }

    if ($null -eq $code) { $code = -1 }
    if ($code -eq 0) {
        Write-Host "引擎正常退出"
        break
    }
    elseif ($code -eq 20) {
        Write-Die "依赖缺失，请先安装 ethers (npm install ethers@6)"
    }
    elseif ($code -eq 21) {
        Write-Die "没有可用账号，请执行: powershell -ExecutionPolicy Bypass -File autofts.ps1 --init"
    }
    elseif ($code -eq 22) {
        Write-WarnMsg "RPC 全部不可用，10 秒后重试..."
        Start-Sleep -Seconds 10
        $restarts++
    }
    elseif ($code -eq 90) {
        Write-Ok "已更新到新版本，正在原地重启(空闲窗口内完成)..."
        Start-Sleep -Seconds 1
        & powershell -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath @Script:OrigArgs
        exit $LASTEXITCODE
    }
    else {
        $restarts++
        if ($restarts -gt $restartMax) { Write-Die "连续崩溃超过 $restartMax 次，停止重启。请查看 logs/ 排查" }
        $wait = $restarts * 2
        if ($wait -gt 30) { $wait = 30 }
        Write-WarnMsg "引擎退出(码 $code)，${wait}s 后第 $restarts 次重启..."
        Start-Sleep -Seconds $wait
    }
}

Write-Host ""
Write-Host "正在退出..."
Remove-Item -LiteralPath $Script:PidFile -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $Script:StopFlag -Force -ErrorAction SilentlyContinue
exit 0
