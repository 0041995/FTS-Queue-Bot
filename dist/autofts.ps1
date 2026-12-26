#Requires -Version 5.1
<#
    FTS 多账号自动打金脚本 - Windows 版 v1.14.0
    同一个文件同时兼容 PowerShell 5.1 (Desktop) 与 PowerShell 7 (Core)

    用法:
      powershell -ExecutionPolicy Bypass -File autofts.ps1 --init
      pwsh -File autofts.ps1 --run

    模式与 autofts.sh 完全一致:
      --probe / --selftest / --dry-run / --run / --init / --settings / --stop / --help
      v1.14.0 新增: --cleanup(安全清理) / --miners(矿机扫描·撤仓·转出) / --proxy-test(代理体检) / --sweep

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
Set-FileAcl 'secret.key'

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
  · 自动安装: 未安装 Node.js 18+ 或 npm 时，脚本会自动用 winget / 国内镜像下载官方 Node 包安装，无需手动装
  · 自动加密: wallets.json(私钥+钱包地址)与 GitHub 更新 Token 由脚本用本目录 secret.key 自动加密，不需要任何密码
  · 停止运行: 直接 Ctrl+C

建议首次使用顺序:
  --probe  ->  --init  ->  --selftest  ->  --dry-run  ->  --run

常用可调项(都在 --init 向导里，也可直接改 config.json):
  ROOMS              参与房间 0=10U 1=50U 2=100U
  SNIPE_MIN_COUNT / SNIPE_MAX_COUNT  抢单人数区间，默认 0/220（尽量不因人数区间错过入场）
  SNIPE_DELAY_MS     抢单延迟(毫秒)，默认 0
  GAS_GWEI           固定 gas 价，默认 0.05；写 null 则改为自动(按链上价 x GAS_MULT)
  CLAIM_INTERVAL_MS  领取返利扫描间隔，默认 20000
  MIN_BNB_GAS        最低 BNB 提醒阈值，默认 0.005
  MINING_CLAIM_MS    矿机产出领取扫描间隔，默认 45000（只要可领就立刻领）
  MINER_ENABLED      是否自动组矿机；MINER_MODE=old/new/both
  外联域名          BSC RPC/WSS、fatris.fans、api.github.com、国内npm镜像(npmmirror/华为云/腾讯云)
  UPDATE_TOKEN_ENC   向导里设置的 GitHub 只读 token(自动加密保存；公开仓库无需 token)
  AUTO_UPDATE        是否启用自动更新（默认关，需在 --init 的 [6]→[5] 显式开启）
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
$CleanupArgs = @()
$MinerArgs   = @()

$Script:OrigArgs = @($args)
$env:FTS_APP_VERSION = '1.14.0'
for ($i = 0; $i -lt $args.Count; $i++) {
    $a = [string]$args[$i]
    if ($a -eq '--probe') {
        $Mode = 'probe'
        if ($i + 1 -lt $args.Count) { $ProbeArgs = @($args[($i + 1)..($args.Count - 1)]) }
        break
    }
    elseif ($a -eq '--cleanup') {
        $Mode = 'cleanup'
        if ($i + 1 -lt $args.Count) { $CleanupArgs = @($args[($i + 1)..($args.Count - 1)]) }
        break
    }
    elseif ($a -eq '--miners') {
        $Mode = 'miners'
        if ($i + 1 -lt $args.Count) { $MinerArgs = @($args[($i + 1)..($args.Count - 1)]) }
        break
    }
    elseif ($a -eq '--proxy-test') { $Mode = 'proxy-test' }
    elseif ($a -eq '--install')  { $Mode = 'install' }
    elseif ($a -eq '--selftest') { $Mode = 'selftest' }
    elseif ($a -eq '--dry-run')  { $Mode = 'dry-run' }
    elseif ($a -eq '--sweep')    { $Mode = 'sweep' }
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
Write-Step "[1/8] 检查运行环境..."
Write-Host "PowerShell $Script:PSVer ($($PSVersionTable.PSEdition))"

# --- Node.js (v1.11.0: 系统过旧/未安装 Node 或 npm 时自动安装，无需手动操作) ---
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
    $cands += (Join-Path $Script:WorkDir 'runtime\node\node.exe')
    foreach ($p in $cands) { if (Test-NodeOk $p) { return $p } }
    return $null
}
function Add-UserPath {
    param([string]$Dir)
    try {
        $cur = [Environment]::GetEnvironmentVariable('Path', 'User')
        if (-not $cur) { $cur = '' }
        $parts = @($cur -split ';' | Where-Object { $_ -and ($_.TrimEnd('\') -ne $Dir.TrimEnd('\')) })
        $parts += $Dir
        $newPath = ($parts -join ';')
        if ($cur.TrimEnd(';') -ne $newPath) { [Environment]::SetEnvironmentVariable('Path', $newPath, 'User') }
    } catch { }
    if ($env:Path -notlike "*$Dir*") { $env:Path = "$Dir;$env:Path" }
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
function Ensure-Node {
    $exe = Find-NodeExe
    if ($exe) { return $exe }
    Write-WarnMsg "未找到 Node.js 18+，尝试自动安装(winget / 国内镜像下载官方 Node 包)..."
    # 1) winget (Win10 1809+ 自带 App Installer；Windows 11 一般有)
    $wg = Get-Command winget -ErrorAction SilentlyContinue
    if ($wg) {
        try {
            Write-Host "  尝试 winget install OpenJS.NodeJS.LTS ..."
            & $wg.Source install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements 2>&1 | Out-Null
        } catch { }
        $exe = Find-NodeExe
        if ($exe) { return $exe }
    }
    # 2) 官方 Node zip 从国内镜像/官网下载到 runtime\node
    $arch = 'x64'
    try { if ($env:PROCESSOR_ARCHITECTURE -match 'ARM64') { $arch = 'arm64' } } catch { }
    if ($arch -eq 'arm64') { $versions = @('v22.14.0', 'v20.19.0') }
    else { $versions = @('v22.14.0', 'v20.19.0', 'v18.20.4') }
    $mirrors = @(
        'https://npmmirror.com/mirrors/node',
        'https://mirrors.tuna.tsinghua.edu.cn/nodejs-release',
        'https://nodejs.org/dist'
    )
    if ($env:FTS_NODE_MIRRORS) { $mirrors = @($env:FTS_NODE_MIRRORS -split '\s+' | Where-Object { $_ }) }
    $runtimeRoot = Join-Path $Script:WorkDir 'runtime'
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
            try { Expand-Archive -LiteralPath $zip -DestinationPath $tmpDir -Force } catch { Write-WarnMsg "解压失败: $($_.Exception.Message)"; continue }
            $inner = @(Get-ChildItem -LiteralPath $tmpDir -Directory | Select-Object -First 1)
            if ($inner.Count -eq 0) { continue }
            try { if (Test-Path -LiteralPath $nodeDir) { Remove-Item -LiteralPath $nodeDir -Recurse -Force } } catch { }
            try { Move-Item -LiteralPath $inner[0].FullName -Destination $nodeDir } catch { }
            try { Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue } catch { }
            try { Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue } catch { }
            $cand = Join-Path $nodeDir 'node.exe'
            if (Test-NodeOk $cand) {
                Add-UserPath $nodeDir
                return $cand
            }
        }
    }
    return $null
}
$Script:NodeExe = Ensure-Node
if (-not $Script:NodeExe) {
    Write-Die "未找到 Node.js 18+，自动安装失败。请检查网络后重试，或手动安装: https://nodejs.org/ 或 winget install OpenJS.NodeJS.LTS"
}
$nodeDir = Split-Path -Parent $Script:NodeExe
if ($env:Path -notlike "*$nodeDir*") { $env:Path = "$nodeDir;$env:Path" }
$nodeVer = (& $Script:NodeExe -v 2>$null)
$nodeMajor = 0
if ("$nodeVer" -match '^v(\d+)') { $nodeMajor = [int]$Matches[1] }
if ($nodeMajor -lt 18) { Write-Die "Node 版本过低 ($nodeVer)，需要 >= 18" }
Write-Ok "Node $nodeVer"
# npm: node 自带 npm.cmd(同目录)；缺失时 Install-Deps 会用同目录 node_modules\npm\bin\npm-cli.js 兜底
$Script:NpmExe = $null
$npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
if (-not $npmCmd) { $npmCmd = Get-Command npm -ErrorAction SilentlyContinue }
if ($npmCmd) { $Script:NpmExe = $npmCmd.Source }
if (-not $Script:NpmExe) {
    $candNpm = Join-Path $nodeDir 'npm.cmd'
    if (Test-Path -LiteralPath $candNpm) { $Script:NpmExe = $candNpm }
}
if (-not $Script:NpmExe -and -not (Test-Path -LiteralPath (Join-Path $nodeDir 'node_modules\npm\bin\npm-cli.js'))) {
    Write-WarnMsg "未找到 npm (Node 安装可能不完整)，装依赖时会再尝试修复"
}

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
    # npm 来源: PATH 里的 npm.cmd → node 同目录 npm.cmd → node 同目录 npm-cli.js(直接 node 调用)
    $npmExe = $Script:NpmExe
    if (-not $npmExe) {
        $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
        if (-not $npmCmd) { $npmCmd = Get-Command npm -ErrorAction SilentlyContinue }
        if ($npmCmd) { $npmExe = $npmCmd.Source }
    }
    $npmCli = Join-Path (Split-Path -Parent $Script:NodeExe) 'node_modules\npm\bin\npm-cli.js'
    if (-not $npmExe -and -not (Test-Path -LiteralPath $npmCli)) { Write-Die "未找到 npm(且 Node 目录缺少 npm-cli.js)，请重装 Node.js 后重试" }
    # CI=1 + npm_config_yes=true + --yes 三保险: 杜绝任何交互式 y/n 提示卡住自动化
    $oldCI = $env:CI; $oldYes = $env:npm_config_yes
    $env:CI = '1'; $env:npm_config_yes = 'true'
    try {
      foreach ($reg in $Script:NpmRegistries) {
        Write-Host "  尝试镜像: $reg"
        for ($t = 1; $t -le 2; $t++) {
            if ($npmExe) {
                & $npmExe install --yes --registry="$reg" --no-audit --no-fund --ignore-scripts --fetch-retries=1 --fetch-timeout=30000 2>&1 | Out-Null
            } else {
                & $Script:NodeExe $npmCli install --yes --registry="$reg" --no-audit --no-fund --ignore-scripts --fetch-retries=1 --fetch-timeout=30000 2>&1 | Out-Null
            }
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

Write-Step "[2/8] 写入核心引擎..."
$CoreJs = @'
'use strict';
(function () {
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/v9/errors.mjs
function parseApiError(status, body) {
  let parsed = body;
  if (typeof body === "string") {
    try {
      parsed = JSON.parse(body);
    } catch {
      parsed = null;
    }
  }
  if (!parsed || typeof parsed !== "object") {
    return new ApiError({ code: `HTTP_${status || 0}`, message: "invalid error response body", status, retryable: status >= 500 || status === 429 });
  }
  const rawCode = typeof parsed.error === "string" && parsed.error ? parsed.error : null;
  const message = typeof parsed.message === "string" && parsed.message ? parsed.message : rawCode || `HTTP ${status}`;
  const details = parsed.details;
  const retryable = rawCode === "SESSION_EXPIRED" || rawCode === "CAPTCHA_REQUIRED" || status >= 500;
  const code = rawCode || `HTTP_${status || 0}`;
  if (rawCode === KNOWN_API_ERRORS.CAPTCHA_REQUIRED) return new CaptchaRequiredError(details, message);
  if (rawCode === KNOWN_API_ERRORS.NOT_FOUND) return new ApiError({ code: "not_found", message, status, details, retryable: false });
  return new ApiError({ code, message, status, details, retryable });
}
function isSessionExpired(err2) {
  return Boolean(err2) && (err2.code === "SESSION_EXPIRED" || err2.code === "session_expired" || err2.status === 401);
}
var KNOWN_API_ERRORS, FatrisError, ApiError, CaptchaRequiredError, CaptchaPausedError;
var init_errors = __esm({
  "src/v9/errors.mjs"() {
    KNOWN_API_ERRORS = Object.freeze({
      SESSION_EXPIRED: "SESSION_EXPIRED",
      CHALLENGE_EXPIRED: "CHALLENGE_EXPIRED",
      CAPTCHA_REQUIRED: "CAPTCHA_REQUIRED",
      NOT_FOUND: "not_found"
    });
    FatrisError = class extends Error {
      constructor(code, message, { details = void 0, retryable = false, cause = void 0, pausedUntil = void 0 } = {}) {
        super(String(message || code));
        this.name = "FatrisError";
        this.code = String(code || "FATRIS_ERROR");
        this.details = details;
        this.retryable = Boolean(retryable);
        if (cause !== void 0) this.cause = cause;
        if (pausedUntil !== void 0) this.pausedUntil = pausedUntil;
      }
    };
    ApiError = class extends FatrisError {
      constructor({ code, message, status, details, retryable = false }) {
        super(code || `HTTP_${status || 0}`, message || "API request failed", { details, retryable });
        this.name = "ApiError";
        this.status = status;
      }
    };
    CaptchaRequiredError = class extends FatrisError {
      constructor(details, message = "CAPTCHA_REQUIRED") {
        super(KNOWN_API_ERRORS.CAPTCHA_REQUIRED, message, { details });
        this.name = "CaptchaRequiredError";
      }
    };
    CaptchaPausedError = class extends FatrisError {
      constructor(message, { attempts = 0, pausedUntil = null, reason = "max_attempts" } = {}) {
        super("CAPTCHA_PAUSED", message, { details: { attempts, reason }, pausedUntil });
        this.name = "CaptchaPausedError";
        this.attempts = attempts;
        this.pausedUntil = pausedUntil;
        this.reason = reason;
      }
    };
  }
});

// src/v9/http/headers.mjs
var headers_exports = {};
__export(headers_exports, {
  PERMIT_API_PATHS: () => PERMIT_API_PATHS,
  assertAllowedPermitPath: () => assertAllowedPermitPath,
  buildMinimalHeaders: () => buildMinimalHeaders,
  isAllowedPermitPath: () => isAllowedPermitPath,
  joinPermitUrl: () => joinPermitUrl,
  parseMaybeJson: () => parseMaybeJson,
  readResponsePayload: () => readResponsePayload
});
function buildMinimalHeaders({ token = null } = {}) {
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  return headers;
}
function isAllowedPermitPath(pathname) {
  if (typeof pathname !== "string") return false;
  const noQuery = pathname.split("?")[0];
  return PERMIT_API_PATHS.includes(noQuery);
}
function assertAllowedPermitPath(pathname) {
  if (!isAllowedPermitPath(pathname)) throw new FatrisError("PERMIT_PATH_NOT_ALLOWED", `不允许的许可接口路径：${String(pathname).slice(0, 80)}`);
  return pathname;
}
function parseMaybeJson(text) {
  if (typeof text !== "string") return text;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
function joinPermitUrl(baseUrl, pathname) {
  assertAllowedPermitPath(pathname);
  const base = String(baseUrl || "").replace(/\/+$/, "");
  const path7 = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return `${base}${path7}`;
}
async function readResponsePayload(response) {
  const text = await response.text();
  return parseMaybeJson(text);
}
var PERMIT_API_PATHS;
var init_headers = __esm({
  "src/v9/http/headers.mjs"() {
    init_errors();
    PERMIT_API_PATHS = Object.freeze(["/challenge", "/session", "/permit", "/captcha/refresh"]);
  }
});

// src/v9/entry.mjs
var entry_exports = {};
__export(entry_exports, {
  OPS: () => ops_exports,
  _test: () => _test,
  acquirePermit: () => acquirePermit,
  close: () => close,
  configure: () => configure,
  default: () => entry_default,
  getStatus: () => getStatus,
  ops: () => ops
});
module.exports = __toCommonJS(entry_exports);
var import_node_fs7 = __toESM(require("node:fs"), 1);
var import_node_path6 = __toESM(require("node:path"), 1);
init_errors();

// src/v9/util.mjs
var import_node_fs = __toESM(require("node:fs"), 1);
var import_node_crypto = __toESM(require("node:crypto"), 1);
function nowIso(now = Date.now()) {
  return new Date(now).toISOString();
}
function sleep(ms, signal) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error("aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason || new Error("aborted"));
    }
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}
function ensureDir(dir) {
  import_node_fs.default.mkdirSync(dir, { recursive: true });
  return dir;
}
function hashSeed(input) {
  const h = import_node_crypto.default.createHash("sha256").update(String(input)).digest();
  return h.readUInt32LE(0) || 1;
}
function mulberry32(seed) {
  let a = (typeof seed === "number" ? seed : hashSeed(seed)) >>> 0;
  return function next() {
    a = a + 1831565813 >>> 0;
    let t = a;
    t = Math.imul(t ^ t >>> 15, t | 1);
    t ^= t + Math.imul(t ^ t >>> 7, t | 61);
    return ((t ^ t >>> 14) >>> 0) / 4294967296;
  };
}
function pick(rng, list) {
  return list[Math.floor(rng() * list.length) % list.length];
}
function withTimeout(promise, ms, label = "operation", signal) {
  if (!ms || ms <= 0) return Promise.resolve(promise);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  const abort = new Promise((_, reject) => {
    if (signal?.aborted) reject(signal.reason || new Error("aborted"));
    else signal?.addEventListener?.("abort", () => reject(signal.reason || new Error("aborted")), { once: true });
  });
  return Promise.race([Promise.resolve(promise), timeout, abort]).finally(() => clearTimeout(timer));
}

// src/v9/platform.mjs
var import_node_fs2 = __toESM(require("node:fs"), 1);
var import_node_path = __toESM(require("node:path"), 1);
function detectPlatform({ env = process.env, nodePlatform = process.platform, arch = process.arch } = {}) {
  let name;
  if (env.FATRIS_PLATFORM) {
    const forced = String(env.FATRIS_PLATFORM).toLowerCase();
    name = forced.includes("termux") || forced === "android" ? "termux" : forced.includes("win") ? "windows" : "linux";
  } else if (env.TERMUX_VERSION || String(env.PREFIX || "").includes("com.termux") || nodePlatform === "android") {
    name = "termux";
  } else if (nodePlatform === "win32") {
    name = "windows";
  } else {
    name = "linux";
  }
  const isTermux = name === "termux";
  return {
    name,
    label: name === "windows" ? "Windows" : isTermux ? "Termux (Android)" : "Linux",
    arch: arch || "unknown",
    nodePlatform,
    isWindows: name === "windows",
    isLinux: name === "linux",
    isTermux,
    simulated: Boolean(env.FATRIS_PLATFORM) || isTermux && nodePlatform !== "android",
    extensionSupported: !isTermux,
    headlessDefault: true,
    notes: isTermux ? ["扩展已自动禁用（Termux 降级路径）", "Chromium 使用无头模式与 CDP", "系统脚本只构造最小请求头（content-type / authorization）"] : ["受控 Chrome/Chromium 实例 + CDP", "扩展 auto 模式：失败会明确降级为 CDP-only"]
  };
}
function chromeExecutableCandidates({ platform, env = process.env } = {}) {
  const p = typeof platform === "string" ? { name: platform } : platform;
  const candidates = [];
  if (env.FATRIS_CHROME_PATH) candidates.push(env.FATRIS_CHROME_PATH);
  if (p.name === "windows") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean);
    for (const root of roots) {
      candidates.push(
        import_node_path.default.join(root, "Google", "Chrome", "Application", "chrome.exe"),
        import_node_path.default.join(root, "Google", "Chrome Beta", "Application", "chrome.exe"),
        import_node_path.default.join(root, "Chromium", "Application", "chrome.exe")
      );
    }
    for (const root of [env.PROGRAMFILES, env["PROGRAMFILES(X86)"]].filter(Boolean)) {
      candidates.push(import_node_path.default.join(root, "Microsoft", "Edge", "Application", "msedge.exe"));
    }
  } else {
    const prefix = env.PREFIX || "";
    if (prefix) candidates.push(import_node_path.default.join(prefix, "bin", "chromium"), import_node_path.default.join(prefix, "bin", "chromium-browser"), import_node_path.default.join(prefix, "bin", "google-chrome"));
    candidates.push(
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/snap/bin/chromium",
      "/data/data/com.termux/files/usr/bin/chromium",
      "/data/data/com.termux/files/usr/bin/chromium-browser",
      "/data/data/com.termux/files/usr/bin/google-chrome"
    );
  }
  return [...new Set(candidates)];
}
function findChromeExecutable({ platform = detectPlatform(), env = process.env, explicitPath = null, preferExtension = false } = {}) {
  if (explicitPath) {
    if (import_node_fs2.default.existsSync(explicitPath)) return explicitPath;
    throw new Error(`指定的浏览器不存在：${explicitPath}`);
  }
  let candidates = chromeExecutableCandidates({ platform, env });
  if (preferExtension && platform.name === "windows" && !env.FATRIS_CHROME_PATH) {
    const isEdge = (c) => /msedge\.exe$/i.test(c);
    candidates = [...candidates.filter(isEdge), ...candidates.filter((c) => !isEdge(c))];
  }
  for (const candidate of candidates) {
    try {
      if (import_node_fs2.default.existsSync(candidate) && import_node_fs2.default.statSync(candidate).isFile()) return candidate;
    } catch {
    }
  }
  return null;
}
function defaultExtensionDir({ cwd = process.cwd(), moduleDir = null } = {}) {
  const candidates = [];
  if (moduleDir) candidates.push(import_node_path.default.resolve(moduleDir, "..", "..", "extension"));
  candidates.push(import_node_path.default.join(cwd, "dist", "extension"), import_node_path.default.join(cwd, "extension"));
  for (const dir of candidates) {
    try {
      if (import_node_fs2.default.existsSync(import_node_path.default.join(dir, "manifest.json"))) return dir;
    } catch {
    }
  }
  return null;
}

// src/v9/entry.mjs
init_headers();

// src/v9/permit/client.mjs
init_errors();

// src/v9/chain/guards.mjs
var import_ethers = require("ethers");
function validatePermit(data, expected = {}) {
  const fail = (code, message) => {
    const err2 = new Error(message);
    err2.code = code;
    throw err2;
  };
  if (!data || typeof data !== "object" || !data.permit || typeof data.permit !== "object") {
    fail("PERMIT_INVALID", "许可响应缺少 permit");
  }
  const p = data.permit;
  const player = String(p.player || "");
  if (!/^0x[0-9a-fA-F]{40}$/.test(player)) fail("PERMIT_INVALID", "许可 player 地址无效");
  if (expected.wallet && player.toLowerCase() !== String(expected.wallet).toLowerCase()) {
    fail("PERMIT_BINDING_MISMATCH", "许可 player 与请求钱包不一致");
  }
  const room = Number(p.room);
  if (!Number.isInteger(room) || room < 0 || room > 255) fail("PERMIT_INVALID", "许可 room 无效");
  if (expected.room != null && room !== Number(expected.room)) fail("PERMIT_BINDING_MISMATCH", "许可 room 与请求房间不一致");
  const decimal = (v) => {
    if (typeof v === "bigint") return v >= 0n ? v.toString() : null;
    if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? String(v) : null;
    if (typeof v === "string" && /^\d+$/.test(v)) return v;
    return null;
  };
  const round = decimal(p.round);
  const expiry = decimal(p.expiry);
  const nonce = decimal(p.nonce);
  if (round == null) fail("PERMIT_INVALID", "许可 round 不是非负十进制整数");
  if (expiry == null) fail("PERMIT_INVALID", "许可 expiry 不是非负十进制整数");
  if (nonce == null) fail("PERMIT_INVALID", "许可 nonce 不是非负十进制整数");
  if (typeof data.signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(data.signature) || data.signature.length <= 2 || data.signature.length % 2 !== 0) {
    fail("PERMIT_INVALID", "许可 signature 格式无效");
  }
  if (expected.expectedRound != null && round !== String(expected.expectedRound)) {
    fail("PERMIT_ROUND_MISMATCH", "许可 round 与当前链上 expectedRound 不一致");
  }
  const nowSec = expected.nowSec ?? Math.floor(Date.now() / 1e3);
  if (BigInt(expiry) <= BigInt(nowSec)) fail("PERMIT_EXPIRED", "许可已过期");
  return {
    permit: { player, room, round, expiry, nonce },
    signature: data.signature
  };
}

// src/v9/captcha/parse.mjs
init_errors();
var IMAGE_DATA_URL_RE = /^data:image\/(png|jpe?g|gif|webp|bmp|svg\+xml);base64,([A-Za-z0-9+/=\s]+)$/i;
var MAX_IMAGE_BYTES = 2 * 1024 * 1024;
var MAX_DATA_URL_CHARS = 4 * 1024 * 1024;
function parseCaptchaDetails(details) {
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    throw new FatrisError("CAPTCHA_DETAILS_INVALID", "CAPTCHA_REQUIRED 缺少 details");
  }
  const rawUrl = details.imageDataUrl;
  if (typeof rawUrl !== "string" || rawUrl.length === 0 || rawUrl.length > MAX_DATA_URL_CHARS) {
    throw new FatrisError("CAPTCHA_DETAILS_INVALID", "验证码 imageDataUrl 缺失或过大");
  }
  const m = rawUrl.match(IMAGE_DATA_URL_RE);
  if (!m) throw new FatrisError("CAPTCHA_DETAILS_INVALID", "验证码 imageDataUrl 不是受支持的 base64 图片");
  const mimeType = `image/${m[1].toLowerCase() === "jpg" ? "jpeg" : m[1].toLowerCase()}`;
  const b64 = m[2].replace(/\s+/g, "");
  if (b64.length === 0 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) {
    throw new FatrisError("CAPTCHA_DETAILS_INVALID", "验证码 base64 数据无效");
  }
  let imageBytes;
  try {
    imageBytes = Buffer.from(b64, "base64");
  } catch (err2) {
    throw new FatrisError("CAPTCHA_DETAILS_INVALID", "验证码图片解码失败", { cause: err2 });
  }
  if (imageBytes.length === 0 || imageBytes.length > MAX_IMAGE_BYTES) {
    throw new FatrisError("CAPTCHA_DETAILS_INVALID", "验证码图片为空或超过 2MB 限制");
  }
  if (typeof details.captchaId !== "string" && typeof details.captchaId !== "number") {
    throw new FatrisError("CAPTCHA_DETAILS_INVALID", "验证码 captchaId 缺失");
  }
  const captchaId = String(details.captchaId);
  if (!captchaId || captchaId.length > 200) throw new FatrisError("CAPTCHA_DETAILS_INVALID", "验证码 captchaId 无效");
  if (typeof details.prompt !== "string" || details.prompt.length > 500) {
    throw new FatrisError("CAPTCHA_DETAILS_INVALID", "验证码 prompt 缺失或过长");
  }
  return {
    captchaId,
    prompt: details.prompt,
    imageDataUrl: `data:${mimeType};base64,${b64}`,
    imageBytes,
    mimeType,
    byteLength: imageBytes.length
  };
}
function normalizeCaptchaResponse(payload) {
  if (payload == null) throw new FatrisError("CAPTCHA_REFRESH_INVALID", "刷新验证码返回为空");
  const candidate = payload.details ?? payload.captcha ?? payload;
  return parseCaptchaDetails(candidate);
}
function sanitizeCaptchaForState(challenge) {
  return {
    captchaId: challenge.captchaId,
    prompt: challenge.prompt,
    mimeType: challenge.mimeType,
    byteLength: challenge.byteLength
  };
}
function extensionForMime(mimeType) {
  switch (mimeType) {
    case "image/png":
      return "png";
    case "image/jpeg":
      return "jpg";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    case "image/bmp":
      return "bmp";
    case "image/svg+xml":
      return "svg";
    default:
      return "img";
  }
}

// src/v9/permit/client.mjs
var DEFAULT_MAX_AUTH_RETRIES = 1;
var DEFAULT_MAX_LOGIN_RETRIES = 4;
var RETRYABLE_LOGIN_CODES = /* @__PURE__ */ new Set([
  "BAD_LOGIN_SIGNATURE",
  "CHALLENGE_EXPIRED",
  "INVALID_SIGNATURE",
  "SESSION_EXPIRED",
  "CHALLENGE_RESPONSE_INVALID",
  "PERMIT_NETWORK_ERROR",
  "PAGE_FETCH_FAILED"
]);
var EntryPermitClient = class {
  constructor({ baseUrl, profilePaths = { challenge: "/challenge", session: "/session", permit: "/permit", captchaRefresh: "/captcha/refresh" }, walletAddress, wallet, transport, logger = null, maxAuthRetries = DEFAULT_MAX_AUTH_RETRIES, maxLoginRetries = DEFAULT_MAX_LOGIN_RETRIES, loginBackoffBaseMs = 150, loginBackoffMaxMs = 1500, clock = () => Date.now(), captchaManager = null, captchaRefreshBody = null, sleepFn = null } = {}) {
    if (!baseUrl) throw new FatrisError("PERMIT_BASE_URL_REQUIRED", "缺少许可服务 baseUrl");
    if (!walletAddress) throw new FatrisError("WALLET_REQUIRED", "缺少钱包地址");
    if (!wallet || typeof wallet.signMessage !== "function") throw new FatrisError("WALLET_REQUIRED", "缺少可签名钱包适配器");
    if (!transport || typeof transport.request !== "function") throw new FatrisError("PERMIT_TRANSPORT_REQUIRED", "缺少许可服务传输层");
    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.paths = profilePaths;
    this.walletAddress = walletAddress;
    this.wallet = wallet;
    this.transport = transport;
    this.logger = logger;
    this.maxAuthRetries = maxAuthRetries;
    this.maxLoginRetries = Math.max(1, Math.floor(Number(maxLoginRetries) || DEFAULT_MAX_LOGIN_RETRIES));
    this.loginBackoffBaseMs = Math.max(0, Number(loginBackoffBaseMs) || 0);
    this.loginBackoffMaxMs = Math.max(this.loginBackoffBaseMs, Number(loginBackoffMaxMs) || 1500);
    this.sleepFn = typeof sleepFn === "function" ? sleepFn : (ms) => new Promise((r) => setTimeout(r, ms));
    this.clock = clock;
    this.captchaManager = captchaManager;
    this.captchaRefreshBody = typeof captchaRefreshBody === "function" ? captchaRefreshBody : null;
    this.session = null;
    this.metrics = { challenges: 0, sessions: 0, permitRequests: 0, sessionRefreshes: 0, captchas: 0, loginRetries: 0 };
  }
  _isRetryableLoginError(err2) {
    if (!err2) return false;
    if (RETRYABLE_LOGIN_CODES.has(String(err2.code || ""))) return true;
    if (err2.status === 401 || err2.status === 409 || err2.status === 425 || err2.status === 429) return true;
    if (err2.retryable === true) return true;
    const msg = String(err2.message || "");
    return /BAD_LOGIN_SIGNATURE|CHALLENGE_EXPIRED|challenge.*(expired|invalid|superseded|replaced)|login/i.test(msg);
  }
  _clearSession(expected = null) {
    if (!this.session) return;
    if (expected && this.session.token !== expected.token) return;
    this.session = null;
  }
  async _post(subPath, body, token = null) {
    const response = await this.transport.request({ path: subPath, body, token });
    if (!response || typeof response !== "object") throw new FatrisError("PERMIT_RESPONSE_INVALID", "许可服务没有返回响应");
    const { status, body: payload } = response;
    if (!(status >= 200 && status < 300)) throw parseApiError(status, payload);
    if (payload == null || typeof payload !== "object" || Array.isArray(payload)) {
      throw new FatrisError("PERMIT_RESPONSE_INVALID", `许可服务 ${subPath} 返回了非对象 JSON（HTTP ${status}）`);
    }
    return payload;
  }
  async createChallenge() {
    this.metrics.challenges++;
    const data = await this._post(this.paths.challenge, { wallet: this.walletAddress });
    if (typeof data.message !== "string" || data.message.length === 0 || data.message.length > 2e4) {
      throw new FatrisError("CHALLENGE_RESPONSE_INVALID", "挑战响应缺少有效的 message");
    }
    this.logger?.info?.("permit_challenge", "已获取登录挑战", { messageLength: data.message.length });
    return data.message;
  }
  // v1.11.0: 登录(挑战→签名→会话)带有限重试 —— 兼容"同一钱包在其它浏览器/网页同时登录"场景:
  // 并发登录会用新 /challenge 覆盖旧挑战(生产实测返回 401 BAD_LOGIN_SIGNATURE / CHALLENGE_EXPIRED)，
  // 这不是授权失败；丢弃旧挑战、换全新挑战重试(最多 maxLoginRetries 次，退避+抖动)。
  async createSession() {
    let lastErr = null;
    for (let attempt = 1; attempt <= this.maxLoginRetries; attempt++) {
      try {
        this.metrics.challenges++;
        const data = await this._post(this.paths.challenge, { wallet: this.walletAddress });
        if (typeof data.message !== "string" || data.message.length === 0 || data.message.length > 2e4) {
          throw new FatrisError("CHALLENGE_RESPONSE_INVALID", "挑战响应缺少有效的 message");
        }
        this.logger?.info?.("permit_challenge", "已获取登录挑战", { messageLength: data.message.length, attempt });
        let signature;
        try {
          signature = await this.wallet.signMessage(data.message);
        } catch (err2) {
          if (err2?.code) throw err2;
          throw new FatrisError("SIGN_FAILED", "登录消息签名失败", { cause: err2 });
        }
        if (typeof signature !== "string" || !/^0x[0-9a-fA-F]+$/.test(signature)) {
          throw new FatrisError("SIGNATURE_INVALID", "钱包返回的签名格式无效");
        }
        const sess = await this._post(this.paths.session, { wallet: this.walletAddress, signature });
        if (typeof sess.token !== "string" || sess.token.length < 8) {
          throw new FatrisError("SESSION_RESPONSE_INVALID", "会话响应缺少有效的 token");
        }
        this.metrics.sessions++;
        const rawExpiresAt = Number(sess.expiresAt);
        const expiresAt = Number.isFinite(rawExpiresAt) && rawExpiresAt > 0 && rawExpiresAt < 1e12 ? rawExpiresAt * 1e3 : rawExpiresAt;
        this.session = { token: sess.token, expiresAt: Number.isFinite(expiresAt) ? expiresAt : null };
        this.logger?.info?.("permit_session", "已换取 Bearer 会话", { expiresAt: this.session.expiresAt, attempt });
        return { token: this.session.token, expiresAt: this.session.expiresAt };
      } catch (err2) {
        lastErr = err2;
        if (!this._isRetryableLoginError(err2) || attempt >= this.maxLoginRetries) throw err2;
        this.metrics.loginRetries++;
        const delay = Math.min(this.loginBackoffMaxMs, this.loginBackoffBaseMs * attempt) + Math.floor(Math.random() * this.loginBackoffBaseMs);
        const isNetErr = err2?.code === "PERMIT_NETWORK_ERROR" || err2?.code === "PAGE_FETCH_FAILED";
        this.logger?.warn?.("permit_login_retry", isNetErr ? "登录请求网络异常，换新挑战重试" : "登录挑战被其它浏览器/页面的并发登录覆盖或过期，换新挑战重试", { attempt, maxRetries: this.maxLoginRetries, code: err2?.code || null, delayMs: delay });
        this.session = null;
        await this.sleepFn(delay);
      }
    }
    throw lastErr;
  }
  async ensureSession() {
    if (this.session && this.session.expiresAt && this.session.expiresAt - 6e4 > this.clock()) return { ...this.session };
    this.session = null;
    return this.createSession();
  }
  async refreshCaptcha(token, room = null) {
    const body = this.captchaRefreshBody && room != null ? this.captchaRefreshBody(Number(room)) : {};
    const data = await this._post(this.paths.captchaRefresh, body, token);
    return normalizeCaptchaResponse(data);
  }
  /**
   * Full official flow: challenge -> personal_sign -> session -> permit (with bounded captcha fallback).
   * A replayed login signature is never reused: SESSION_EXPIRED triggers at most maxAuthRetries
   * fresh challenge+signature pairs. CHALLENGE_EXPIRED is surfaced as a terminal error.
   */
  async getPermit(room, { captchaManager = this.captchaManager } = {}) {
    const roomNumber = Number(room);
    if (!Number.isInteger(roomNumber) || roomNumber < 0 || roomNumber > 255) throw new FatrisError("ROOM_INVALID", "房间号无效");
    let authRetries = 0;
    for (; ; ) {
      const session = await this.ensureSession();
      try {
        try {
          this.metrics.permitRequests++;
          const data = await this._post(this.paths.permit, { room: roomNumber }, session.token);
          const valid = validatePermit(data, { wallet: this.walletAddress, room: roomNumber });
          this.logger?.info?.("permit_issued", "一次性入场许可已签发", { room: roomNumber, round: valid.permit.round, expiry: valid.permit.expiry });
          return data;
        } catch (err2) {
          if (err2?.code === "CAPTCHA_REQUIRED" || err2?.code === "CAPTCHA_FAILED") {
            this.metrics.captchas++;
            if (!captchaManager) throw err2;
            let details;
            try {
              details = parseCaptchaDetails(err2.details);
            } catch {
              details = await this.refreshCaptcha(session.token, roomNumber);
            }
            this.logger?.warn?.("permit_captcha_required", "POST /permit 返回 CAPTCHA_REQUIRED", { room: roomNumber, prompt: details.prompt, imageBytes: details.byteLength });
            return await captchaManager.solve(details, {
              refresh: async () => this.refreshCaptcha(session.token, roomNumber),
              submit: async (answer) => {
                this.metrics.permitRequests++;
                const payload = await this._post(this.paths.permit, { room: roomNumber, captchaId: answer.captchaId, captchaAnswer: answer.captchaAnswer }, session.token);
                const valid = validatePermit(payload, { wallet: this.walletAddress, room: roomNumber });
                this.logger?.info?.("permit_issued", "验证码通过后一次性许可已签发", { room: roomNumber, round: valid.permit.round, expiry: valid.permit.expiry });
                return payload;
              }
            });
          }
          throw err2;
        }
      } catch (err2) {
        if (isSessionExpired(err2) && authRetries < this.maxAuthRetries) {
          authRetries++;
          this.metrics.sessionRefreshes++;
          this._clearSession(session);
          this.logger?.warn?.("permit_session_expired", "会话过期，使用全新挑战重新认证后仅重试一次", { retry: authRetries });
          continue;
        }
        throw err2;
      }
    }
  }
  /** Build a permit-independent login session for reverse-order checks/tests. */
  async authenticate() {
    this._clearSession();
    return this.createSession();
  }
  destroy() {
    this._clearSession();
  }
};
function createNodeTransport({ baseUrl, fetchImpl = fetch, timeoutMs = 2e4, headersBuilder = null } = {}) {
  const base = String(baseUrl).replace(/\/+$/, "");
  return {
    kind: "node",
    async request({ path: path7, body, token = null }) {
      const headers = headersBuilder ? headersBuilder({ path: path7, body, token }) : (await Promise.resolve().then(() => (init_headers(), headers_exports))).buildMinimalHeaders({ token });
      let response;
      try {
        response = await fetchImpl(`${base}${path7}`, {
          method: "POST",
          headers,
          body: JSON.stringify(body ?? {}),
          signal: AbortSignal.timeout(timeoutMs)
        });
      } catch (err2) {
        throw new FatrisError("PERMIT_NETWORK_ERROR", `许可服务网络错误：${err2.message}`, { cause: err2, retryable: true });
      }
      const text = await response.text();
      let payload = text;
      try {
        payload = text ? JSON.parse(text) : {};
      } catch {
      }
      return { status: response.status, body: payload };
    }
  };
}

// src/v9/captcha/manager.mjs
init_errors();
var CaptchaManager = class {
  constructor({ config, logger = null, sleepFn = sleep, nowFn = Date.now, onState = null, strategy = null } = {}) {
    this.config = config;
    this.captcha = config.captcha;
    this.logger = logger;
    this.sleepFn = sleepFn;
    this.nowFn = nowFn;
    this.onState = onState;
    this.strategy = strategy;
    this.state = {
      attempts: 0,
      lastStatus: "idle",
      pausedUntil: null,
      pauseReason: null,
      lastAttemptAt: null,
      lastChallenge: null
    };
  }
  snapshot() {
    return { ...this.state, lastChallenge: this.state.lastChallenge ? { ...this.state.lastChallenge } : null };
  }
  _publish(patch) {
    this.state = { ...this.state, ...patch };
    try {
      this.onState?.(this.snapshot());
    } catch {
    }
    return this.snapshot();
  }
  _emit(level, event, message, fields = {}) {
    this.logger?.[level]?.(event, message, fields);
  }
  _backoffMs(attempt) {
    return Math.min(this.captcha.maxBackoffMs, this.captcha.backoffBaseMs * 2 ** Math.max(0, attempt - 1));
  }
  _pause(reason, message) {
    const pausedUntil = this.nowFn() + this.captcha.pauseMs;
    this._publish({ lastStatus: "paused", pausedUntil, pauseReason: reason, lastAttemptAt: nowIso(this.nowFn()) });
    this._emit("warn", "captcha_paused", message, { reason, attempts: this.state.attempts, pausedUntil });
    const err2 = new CaptchaPausedError(message, { attempts: this.state.attempts, pausedUntil, reason });
    throw err2;
  }
  /**
   * Run bounded captcha handling. `refresh()` returns fresh parsed challenge data.
   * `submit({captchaId,captchaAnswer})` must return the permit or throw CAPTCHA_REQUIRED.
   * Answers stay in this call stack and are never logged, published, or persisted.
   */
  async solve(details, { strategy = this.strategy, refresh, submit } = {}) {
    if (!strategy || typeof strategy.solve !== "function") throw new FatrisError("CAPTCHA_STRATEGY_INVALID", "验证码策略无效");
    if (typeof refresh !== "function" || typeof submit !== "function") throw new FatrisError("CAPTCHA_FLOW_INVALID", "验证码流程缺少 refresh/submit");
    let challenge = parseCaptchaDetails(details);
    const startedAt = this.nowFn();
    if (this.state.pausedUntil && Number(this.state.pausedUntil) > startedAt) {
      throw new CaptchaPausedError("实例仍在验证码暂停窗口内", { attempts: this.state.attempts, pausedUntil: Number(this.state.pausedUntil), reason: this.state.pauseReason || "paused" });
    }
    this._publish({ pausedUntil: null, pauseReason: null, lastStatus: "active", lastChallenge: sanitizeCaptchaForState(challenge) });
    this._emit("info", "captcha_presented", "收到官方验证码挑战，进入有界兜底流程", { attempt: 1, maxAttempts: this.captcha.maxAttempts, prompt: challenge.prompt, imageBytes: challenge.byteLength });
    for (let attempt = 1; attempt <= this.captcha.maxAttempts; attempt++) {
      this._publish({ attempts: attempt, lastStatus: "waiting", lastAttemptAt: nowIso(this.nowFn()), lastChallenge: sanitizeCaptchaForState(challenge) });
      let answer = null;
      try {
        const decision = await strategy.solve({ challenge, attempt, maxAttempts: this.captcha.maxAttempts, refresh });
        if (decision && typeof decision === "object" && decision.action === "refresh") {
          try {
            challenge = await refresh();
            this._publish({ lastStatus: "refreshed", lastChallenge: sanitizeCaptchaForState(challenge) });
            this._emit("info", "captcha_refreshed", "验证码已换图", { attempt, imageBytes: challenge.byteLength });
          } catch (err2) {
            this._emit("warn", "captcha_refresh_failed", "验证码换图失败", { attempt, error: err2.code || err2.message });
            this._publish({ lastStatus: "refresh_failed" });
          }
          if (attempt < this.captcha.maxAttempts) await this._waitBackoff(attempt);
          continue;
        }
        if (decision && typeof decision === "object" && decision.action === "cancel") {
          this._pause("user_cancelled", "用户取消了验证码输入，实例已暂停");
        }
        answer = typeof decision === "string" ? { captchaAnswer: decision } : decision;
        if (!answer || typeof answer.captchaAnswer !== "string" || answer.captchaAnswer.trim() === "") {
          throw new FatrisError("CAPTCHA_ANSWER_INVALID", "验证码答案为空白");
        }
        if (answer.captchaId != null && String(answer.captchaId) !== challenge.captchaId) {
          throw new FatrisError("CAPTCHA_ID_MISMATCH", "验证码 captchaId 不匹配，拒绝提交");
        }
        const captchaAnswer = answer.captchaAnswer.trim();
        if (captchaAnswer.length > 200) throw new FatrisError("CAPTCHA_ANSWER_INVALID", "验证码答案过长");
        const result = await submit({ captchaId: challenge.captchaId, captchaAnswer });
        this._publish({ lastStatus: "accepted", pausedUntil: null, pauseReason: null });
        this._emit("info", "captcha_accepted", "验证码校验通过，许可已签发", { attempt });
        return result;
      } catch (err2) {
        if (err2?.code === "SESSION_EXPIRED" || err2?.code === "CHALLENGE_EXPIRED") throw err2;
        if (err2?.code === "CAPTCHA_REQUIRED") {
          this._publish({ lastStatus: "rejected" });
          this._emit("warn", "captcha_rejected", "验证码未通过，准备有界重试", { attempt, maxAttempts: this.captcha.maxAttempts });
          if (attempt >= this.captcha.maxAttempts) break;
          let nextChallenge = null;
          try {
            if (err2.details) nextChallenge = parseCaptchaDetails(err2.details);
          } catch {
          }
          if (this.captcha.refreshBeforeRetry || !nextChallenge) {
            try {
              nextChallenge = await refresh();
              this._emit("info", "captcha_refreshed", "重试前已换图", { attempt: attempt + 1 });
            } catch (refreshErr) {
              this._emit("warn", "captcha_refresh_failed", "重试前换图失败", { attempt: attempt + 1, error: refreshErr.code || refreshErr.message });
            }
          }
          if (nextChallenge) challenge = nextChallenge;
          this._publish({ lastChallenge: sanitizeCaptchaForState(challenge) });
          await this._waitBackoff(attempt);
          continue;
        }
        if (err2?.code === "MANUAL_UNAVAILABLE") {
          this._pause("manual_unavailable", "当前无人工输入通道，实例已暂停而非卡死");
        }
        if (err2?.code === "CAPTCHA_STRATEGY_DISABLED") {
          this._pause("disabled", "验证码兜底已禁用，实例已暂停而非无限重试");
        }
        if (err2?.code === "USER_REJECTED" || err2?.code === "USER_CANCELLED") {
          this._pause("user_cancelled", "用户取消，实例已暂停");
        }
        this._publish({ lastStatus: "attempt_failed" });
        this._emit("warn", "captcha_attempt_failed", "验证码处理尝试失败", { attempt, maxAttempts: this.captcha.maxAttempts, errorCode: err2?.code || "ERROR", error: String(err2?.message || "").slice(0, 180) });
        if (attempt >= this.captcha.maxAttempts) break;
        try {
          challenge = await refresh();
          this._publish({ lastChallenge: sanitizeCaptchaForState(challenge) });
        } catch (refreshErr) {
          this._emit("warn", "captcha_refresh_failed", "失败后换图未成功", { attempt: attempt + 1, error: refreshErr.code || refreshErr.message });
        }
        await this._waitBackoff(attempt);
      }
    }
    this._pause("max_attempts", `验证码在 ${this.captcha.maxAttempts} 次尝试后仍未通过，实例已暂停`);
  }
  async _waitBackoff(attempt) {
    const ms = this._backoffMs(attempt);
    this._emit("info", "captcha_backoff", "验证码重试退避", { attempt, backoffMs: ms });
    await this.sleepFn(ms);
  }
};

// src/v9/captcha/strategies.mjs
var import_promises = __toESM(require("node:readline/promises"), 1);
init_errors();

// src/v9/captcha/auto-solver.mjs
var import_node_fs3 = __toESM(require("node:fs"), 1);
var import_node_path2 = __toESM(require("node:path"), 1);
var import_node_crypto2 = __toESM(require("node:crypto"), 1);
var import_node_child_process = require("node:child_process");
init_errors();
var SOLVER_DIR_NAME = "captcha-solver";
var PYPI_MIRRORS = ["https://pypi.tuna.tsinghua.edu.cn/simple", "https://mirrors.aliyun.com/pypi/simple/", "https://pypi.org/simple"];
var NPM_MIRRORS = ["https://registry.npmmirror.com", "https://mirrors.huaweicloud.com/repository/npm/", "https://mirrors.cloud.tencent.com/npm/"];
var SOLVER_PY = String.raw`#!/usr/bin/env python3
# -*- coding: utf-8 -*-
# FTS captcha auto solver (ddddocr) - 由脚本自动生成/安装；只读取图片并输出一行答案
import sys, io

def to_png_bytes(im):
    buf = io.BytesIO()
    im.save(buf, format='PNG')
    return buf.getvalue()

def main():
    if len(sys.argv) < 2:
        sys.stderr.write('usage: solver.py <image>\n')
        return 2
    if sys.argv[1] == '--selftest':
        import ddddocr  # noqa: F401
        sys.stdout.write('OK\n')
        return 0
    try:
        data = open(sys.argv[1], 'rb').read()
    except Exception as e:
        sys.stderr.write('read image failed: %s\n' % e)
        return 2
    try:
        import ddddocr
    except Exception as e:
        sys.stderr.write('ddddocr not available: %s\n' % e)
        return 3
    ocr = ddddocr.DdddOcr(show_ad=False)
    cands = []
    def classify(buf):
        try:
            s = (ocr.classification(buf) or '').strip()
            s = ''.join(ch for ch in s if ch.isalnum())
            if s:
                cands.append(s)
        except Exception:
            pass
    classify(data)
    # 用 Pillow 做几种轻量预处理再识别，多数投票提升复杂图片的准确率(缺少 Pillow 或失败时自动跳过)
    try:
        from PIL import Image, ImageOps
        im = Image.open(io.BytesIO(data))
        g = ImageOps.grayscale(im)
        w, h = g.size
        if max(w, h) < 400:
            g = g.resize((w * 2, h * 2))
        classify(to_png_bytes(g))
        th = g.point(lambda p: 255 if p > 140 else 0)
        classify(to_png_bytes(th))
        inv = ImageOps.invert(g)
        classify(to_png_bytes(inv))
    except Exception:
        pass
    if not cands:
        sys.stderr.write('empty answer\n')
        return 4
    best = max(cands, key=lambda x: (cands.count(x), -cands.index(x)))
    sys.stdout.write(best + '\n')
    return 0

if __name__ == '__main__':
    sys.exit(main())
`;
var SOLVER_CJS = String.raw`#!/usr/bin/env node
// FTS captcha auto solver (tesseract.js 兜底引擎) - 由脚本自动生成/安装；只读取图片并输出一行答案
'use strict';
const fs = require('fs');
const path = require('path');
function findLangDir() {
  // 优先使用 @tesseract.js-data/eng 本地训练数据(离线可用)；找不到则交给 tesseract.js 默认行为
  try {
    const pkg = require.resolve('@tesseract.js-data/eng/package.json', { paths: [__dirname] });
    const base = path.dirname(pkg);
    const stack = [base];
    while (stack.length) {
      const dir = stack.pop();
      let ents = [];
      try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { continue; }
      for (const ent of ents) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) stack.push(full);
        else if (/^eng\.traineddata(\.gz)?$/.test(ent.name)) return { langPath: dir, file: ent.name };
      }
    }
  } catch (e) { }
  return null;
}
async function main() {
  if (process.argv[2] === '--selftest') {
    require('tesseract.js');
    process.stdout.write('OK\n');
    return 0;
  }
  const image = process.argv[2];
  if (!image) { process.stderr.write('usage: solver.cjs <image>\n'); return 2; }
  const { createWorker, createScheduler, createWorker: cw } = require('tesseract.js');
  const buf = fs.readFileSync(image);
  const found = findLangDir();
  const baseOpts = { cachePath: path.join(__dirname, '.tess-cache'), gzip: true };
  if (found) baseOpts.langPath = found.langPath;
  const variants = [];
  try {
    const { PNG } = (() => { try { return require('pngjs'); } catch (e) { return {}; } })();
    variants.push(buf);   // 原图
    if (PNG) {
      const png = PNG.sync ? PNG.sync.read(buf) : null;
      if (png) {
        // 放大 2x + 灰度 + 二值化 两个变体，多数投票提升准确率
        const W = png.width * 2, H = png.height * 2;
        const gray = new PNG({ width: W, height: H });
        for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
          const sx = Math.floor(x / 2), sy = Math.floor(y / 2);
          const i = (sy * png.width + sx) * 4;
          const g = Math.round(0.299 * png.data[i] + 0.587 * png.data[i + 1] + 0.114 * png.data[i + 2]);
          const j = (y * W + x) * 4;
          gray.data[j] = gray.data[j + 1] = gray.data[j + 2] = g; gray.data[j + 3] = 255;
        }
        variants.push(PNG.sync.write(gray));
        const bin = new PNG({ width: W, height: H });
        for (let k = 0; k < W * H; k++) {
          const g = gray.data[k * 4];
          const v = g > 140 ? 255 : 0;
          bin.data[k * 4] = bin.data[k * 4 + 1] = bin.data[k * 4 + 2] = v; bin.data[k * 4 + 3] = 255;
        }
        variants.push(PNG.sync.write(bin));
      }
    }
  } catch (e) { /* 只用原图 */ }
  const cands = [];
  for (const v of variants) {
    try {
      const worker = await createWorker('eng', 1, Object.assign({}, baseOpts));
      await worker.setParameters({
        tessedit_char_whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789',
        tessedit_pageseg_mode: '7',
      });
      const { data } = await worker.recognize(v);
      await worker.terminate();
      const s = String((data && data.text) || '').replace(/[^A-Za-z0-9]/g, '');
      if (s) cands.push(s);
    } catch (e) { /* 尝试下一个变体 */ }
  }
  if (!cands.length) { process.stderr.write('empty answer\n'); return 4; }
  let best = cands[0], bestN = 0;
  for (const c of cands) { const n = cands.filter(x => x === c).length; if (n > bestN) { bestN = n; best = c; } }
  process.stdout.write(best + '\n');
  return 0;
}
main().then(code => process.exit(code || 0)).catch(err => { process.stderr.write(String((err && err.message) || err) + '\n'); process.exit(1); });
`;
function defaultRun(cmd, args, opts = {}) {
  const r = (0, import_node_child_process.spawnSync)(cmd, args, {
    encoding: "utf8",
    timeout: opts.timeoutMs || 12e4,
    windowsHide: true,
    env: Object.assign({}, process.env, opts.env || {}),
    cwd: opts.cwd || void 0
  });
  return { status: r.status, stdout: String(r.stdout || ""), stderr: String(r.stderr || ""), error: r.error ? String(r.error.message || r.error) : null };
}
function findPython(run, env) {
  const cands = process.platform === "win32" ? [["py", ["-3"]], ["python", []], ["python3", []]] : [["python3", []], ["python", []]];
  for (const [cmd, prefix] of cands) {
    try {
      const r = run(cmd, [...prefix, "-c", "import sys;print(sys.version_info[0])"], { timeoutMs: 15e3, env });
      if (r && r.status === 0 && String(r.stdout || "").trim().split(/\s+/).pop() === "3") return { cmd, prefix };
    } catch (e) {
    }
  }
  return null;
}
function tryInstallPython(logger) {
  if (process.platform === "win32") return false;
  const attempts = [];
  const run = (cmd, args) => {
    try {
      return (0, import_node_child_process.spawnSync)(cmd, args, { encoding: "utf8", timeout: 3e5, windowsHide: true });
    } catch (e) {
      return { status: -1 };
    }
  };
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
  const sudo = isRoot ? [] : ["sudo", "-n"];
  const has = (c) => {
    const r = (0, import_node_child_process.spawnSync)(process.platform === "win32" ? "where" : "which", [c], { encoding: "utf8" });
    return r.status === 0;
  };
  const termux = Boolean(process.env.PREFIX && String(process.env.PREFIX).includes("com.termux"));
  if (termux && has("pkg")) {
    attempts.push(["pkg", ["update", "-y"]], ["pkg", ["install", "-y", "python"]]);
  } else if (has("apt-get")) {
    attempts.push([...sudo, "apt-get", ["update"]], [...sudo, "apt-get", ["install", "-y", "python3", "python3-pip"]]);
  } else if (has("dnf")) {
    attempts.push([...sudo, "dnf", ["install", "-y", "python3", "python3-pip"]]);
  } else if (has("yum")) {
    attempts.push([...sudo, "yum", ["install", "-y", "python3", "python3-pip"]]);
  } else if (has("pacman")) {
    attempts.push([...sudo, "pacman", ["-Sy", "--noconfirm", "python", "python-pip"]]);
  } else if (has("apk")) {
    attempts.push([...sudo, "apk", ["add", "python3", "py3-pip"]]);
  }
  for (const [cmd, args] of attempts) {
    try {
      logger?.info?.("captcha_python_install", `未找到 Python，尝试自动安装: ${cmd} ${args.join(" ")}`);
      const r = run(cmd, args);
      if (r && r.status === 0 && findPython(defaultRun)) return true;
    } catch (e) {
    }
  }
  return Boolean(findPython(defaultRun));
}
function writeSolverFiles(solverDir) {
  ensureDir(solverDir);
  import_node_fs3.default.writeFileSync(import_node_path2.default.join(solverDir, "solver.py"), SOLVER_PY, { mode: 420 });
  import_node_fs3.default.writeFileSync(import_node_path2.default.join(solverDir, "solver.cjs"), SOLVER_CJS, { mode: 420 });
}
function ensureCaptchaSolver({
  solverDir,
  logger = null,
  run = defaultRun,
  env = process.env,
  platform = process.platform,
  npmMirrors = NPM_MIRRORS,
  pypiMirrors = PYPI_MIRRORS,
  allowInstall = true
} = {}) {
  if (!solverDir) throw new FatrisError("CAPTCHA_SOLVER_DIR_MISSING", "缺少验证码求解器目录");
  const dir = import_node_path2.default.resolve(solverDir);
  const pyDeps = import_node_path2.default.join(dir, "pydeps");
  const pyFile = import_node_path2.default.join(dir, "solver.py");
  const cjsFile = import_node_path2.default.join(dir, "solver.cjs");
  const marker = import_node_path2.default.join(dir, "installed.json");
  let meta = {};
  try {
    meta = JSON.parse(import_node_fs3.default.readFileSync(marker, "utf8")) || {};
  } catch (e) {
    meta = {};
  }
  const envWithDeps = { PYTHONPATH: pyDeps + (env.PYTHONPATH ? import_node_path2.default.delimiter + env.PYTHONPATH : ""), PYTHONIOENCODING: "utf-8" };
  if (import_node_fs3.default.existsSync(cjsFile)) {
    if (meta.kind === "tesseract" || import_node_fs3.default.existsSync(import_node_path2.default.join(dir, "node_modules", "tesseract.js")) || meta.kind === "custom") {
      return { kind: meta.kind === "tesseract" ? "tesseract" : "custom", command: process.execPath, args: [cjsFile], env: {}, solverDir: dir };
    }
  }
  const py = findPython(run, env);
  if (py && import_node_fs3.default.existsSync(pyFile)) {
    const chk = run(py.cmd, [...py.prefix, pyFile, "--selftest"], { timeoutMs: 3e4, env: envWithDeps });
    if (chk && chk.status === 0) {
      return { kind: "ddddocr", command: py.cmd, args: [...py.prefix, pyFile], env: envWithDeps, solverDir: dir };
    }
  }
  if (import_node_fs3.default.existsSync(cjsFile)) {
    return { kind: "custom", command: process.execPath, args: [cjsFile], env: {}, solverDir: dir };
  }
  if (!allowInstall) {
    throw new FatrisError("CAPTCHA_SOLVER_UNAVAILABLE", "验证码自动识别求解器尚未安装，且当前禁止自动安装(allowInstall=false)");
  }
  ensureDir(dir);
  writeSolverFiles(dir);
  let pyNow = py;
  if (!pyNow) {
    try {
      if (tryInstallPython(logger)) pyNow = findPython(run, env);
    } catch (e) {
      pyNow = null;
    }
  }
  if (pyNow) {
    for (const mirror of pypiMirrors) {
      logger?.info?.("captcha_solver_install", `正在自动安装验证码识别引擎 ddddocr（pip 镜像 ${mirror}），首次约需 1~3 分钟…`);
      const pipArgs = [...pyNow.prefix, "-m", "pip", "install", "--disable-pip-version-check", "--no-input", "--quiet", "--target", pyDeps, "ddddocr", "-i", mirror];
      let r = null;
      try {
        r = run(pyNow.cmd, pipArgs, { timeoutMs: 6e5, env });
      } catch (e) {
        r = null;
      }
      if (!r || r.status !== 0) {
        try {
          run(pyNow.cmd, [...pyNow.prefix, "-m", "ensurepip", "--upgrade"], { timeoutMs: 12e4, env });
          r = run(pyNow.cmd, pipArgs, { timeoutMs: 6e5, env });
        } catch (e) {
        }
      }
      const chk = run(pyNow.cmd, [...pyNow.prefix, pyFile, "--selftest"], { timeoutMs: 6e4, env: envWithDeps });
      if (chk && chk.status === 0) {
        try {
          import_node_fs3.default.writeFileSync(marker, JSON.stringify({ kind: "ddddocr", installedAt: (/* @__PURE__ */ new Date()).toISOString() }, null, 2));
        } catch (e) {
        }
        logger?.info?.("captcha_solver_ready", "验证码识别引擎 ddddocr 已安装并就绪");
        return { kind: "ddddocr", command: pyNow.cmd, args: [...pyNow.prefix, pyFile], env: envWithDeps, solverDir: dir };
      }
      logger?.warn?.("captcha_solver_install_failed", `ddddocr 安装失败(pip 镜像 ${mirror})，尝试下一个镜像/兜底引擎`);
    }
  } else {
    logger?.warn?.("captcha_solver_python_missing", "未找到可用的 Python 3，改用 Node 兜底识别引擎 tesseract.js");
  }
  if (platform !== "win32" || true) {
    const npmCmd = platform === "win32" ? "npm.cmd" : "npm";
    for (const reg of npmMirrors) {
      logger?.info?.("captcha_solver_install", `正在自动安装验证码兜底识别引擎 tesseract.js（npm 镜像 ${reg}）…`);
      try {
        const r = run(npmCmd, ["install", "--prefix", dir, "--registry", reg, "--no-audit", "--no-fund", "--ignore-scripts", "--loglevel=error", "tesseract.js"], { timeoutMs: 6e5, cwd: dir });
        if (r && r.status === 0) {
          const chk = run(process.execPath, [cjsFile, "--selftest"], { timeoutMs: 6e4, cwd: dir });
          if (chk && chk.status === 0) {
            try {
              import_node_fs3.default.writeFileSync(marker, JSON.stringify({ kind: "tesseract", installedAt: (/* @__PURE__ */ new Date()).toISOString() }, null, 2));
            } catch (e) {
            }
            logger?.info?.("captcha_solver_ready", "验证码识别兜底引擎 tesseract.js 已安装并就绪");
            return { kind: "tesseract", command: process.execPath, args: [cjsFile], env: {}, solverDir: dir };
          }
        }
      } catch (e) {
      }
    }
  }
  throw new FatrisError("CAPTCHA_SOLVER_UNAVAILABLE", "验证码自动识别引擎安装失败(ddddocr 与 tesseract.js 均不可用)；已暂停该账号，稍后重试或检查网络");
}
function runSolverProcess(solver, imageFile, timeoutMs = 6e4) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = (0, import_node_child_process.spawn)(solver.command, [...solver.args || [], imageFile], {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: Object.assign({}, process.env, solver.env || {}),
        cwd: solver.solverDir || void 0
      });
    } catch (err2) {
      reject(new FatrisError("CAPTCHA_SOLVER_FAILED", `无法启动验证码求解器：${err2.message}`, { cause: err2 }));
      return;
    }
    let stdout = "", stderr = "", settled = false;
    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(v);
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch (e) {
      }
      finish(reject, new FatrisError("CAPTCHA_SOLVER_TIMEOUT", `验证码求解器超时（${timeoutMs}ms）`));
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
      if (stdout.length > 4096) stdout = stdout.slice(0, 4096);
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
      if (stderr.length > 2048) stderr = stderr.slice(0, 2048);
    });
    child.on("error", (err2) => finish(reject, new FatrisError("CAPTCHA_SOLVER_FAILED", `验证码求解器启动失败：${err2.message}`, { cause: err2 })));
    child.on("close", (code) => {
      if (code === 0) finish(resolve, stdout);
      else finish(reject, new FatrisError("CAPTCHA_SOLVER_FAILED", `验证码求解器退出码 ${code}${stderr ? "：" + stderr.trim().slice(0, 160) : ""}`, { details: { exitCode: code } }));
    });
  });
}
function writeTempImage(challenge, solverDir) {
  const tmpDir = import_node_path2.default.join(solverDir, "tmp");
  ensureDir(tmpDir);
  const file = import_node_path2.default.join(tmpDir, `captcha-${import_node_crypto2.default.randomBytes(8).toString("hex")}.${extensionForMime(challenge.mimeType || "image/png")}`);
  import_node_fs3.default.writeFileSync(file, challenge.imageBytes, { mode: 384 });
  return file;
}
function normalizeSolverAnswer(raw) {
  const lines = String(raw || "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const answer = (lines[lines.length - 1] || "").replace(/\s+/g, "");
  if (!answer) throw new FatrisError("CAPTCHA_SOLVER_EMPTY", "验证码识别器没有输出答案");
  if (answer.length > 100) throw new FatrisError("CAPTCHA_ANSWER_INVALID", "验证码识别输出过长");
  return answer;
}
function createAutoStrategy({ solverDir, logger = null, timeoutMs = 6e4, ensureFn = ensureCaptchaSolver, solveImpl = runSolverProcess, ...ensureOpts } = {}) {
  return {
    name: "auto",
    async solve({ challenge }) {
      let solver = null;
      try {
        solver = ensureFn({ solverDir, logger, ...ensureOpts });
      } catch (err2) {
        if (err2 && err2.code) throw err2;
        throw new FatrisError("CAPTCHA_SOLVER_UNAVAILABLE", `验证码求解器准备失败：${err2 && err2.message || err2}`, { cause: err2 });
      }
      const file = writeTempImage(challenge, solverDir || solver.solverDir);
      try {
        const out = await solveImpl(solver, file, timeoutMs);
        const answer = normalizeSolverAnswer(out);
        logger?.info?.("captcha_auto_solved", "验证码自动识别完成", { engine: solver.kind, answerLength: answer.length });
        return { captchaId: challenge.captchaId, captchaAnswer: answer };
      } finally {
        try {
          import_node_fs3.default.rmSync(file, { force: true });
        } catch (e) {
        }
      }
    }
  };
}

// src/v9/captcha/strategies.mjs
function createDisabledStrategy() {
  return { name: "disabled", async solve() {
    throw new FatrisError("CAPTCHA_STRATEGY_DISABLED", "验证码兜底已禁用");
  } };
}

// src/v9/wallet/adapters.mjs
var import_ethers2 = require("ethers");
init_errors();
var LocalWalletAdapter = class {
  constructor({ privateKey, wallet = null }) {
    this.kind = "local";
    this._wallet = wallet || new import_ethers2.Wallet(privateKey);
    this.address = this._wallet.address;
    this.metrics = { signatures: 0, totalSignMs: 0 };
  }
  async signMessage(message) {
    const started = Date.now();
    const signature = await this._wallet.signMessage(String(message));
    this.metrics.signatures++;
    this.metrics.totalSignMs += Date.now() - started;
    return signature;
  }
  getSigner() {
    return this._wallet;
  }
};

// src/v9/environment/profiles.mjs
init_errors();
var LOCALE_TIMEZONES = Object.freeze({
  "en-US": ["America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles"],
  "en-GB": ["Europe/London"],
  "zh-CN": ["Asia/Shanghai"],
  "zh-TW": ["Asia/Taipei"],
  "ja-JP": ["Asia/Tokyo"],
  "ko-KR": ["Asia/Seoul"],
  "es-ES": ["Europe/Madrid"],
  "de-DE": ["Europe/Berlin", "Europe/Vienna"],
  "fr-FR": ["Europe/Paris", "Europe/Brussels"],
  "pt-BR": ["America/Sao_Paulo"],
  "tr-TR": ["Europe/Istanbul"],
  "vi-VN": ["Asia/Ho_Chi_Minh"],
  "id-ID": ["Asia/Jakarta"],
  "ru-RU": ["Europe/Moscow", "Asia/Almaty"]
});
var GPU_TIERS = Object.freeze({
  software: { vendor: "Google Inc. (Google)", renderer: "ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)" },
  low: { vendor: "Google Inc. (Intel)", renderer: "ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)" },
  mid: { vendor: "Google Inc. (Intel)", renderer: "ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)" },
  high: { vendor: "Google Inc. (NVIDIA)", renderer: "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)" }
});
var WINDOWS_SCREENS = [
  { screen: { width: 1366, height: 768 }, viewport: { width: 1366, height: 657 }, deviceScaleFactor: 1 },
  { screen: { width: 1536, height: 864 }, viewport: { width: 1536, height: 738 }, deviceScaleFactor: 1.25 },
  { screen: { width: 1920, height: 1080 }, viewport: { width: 1536, height: 730 }, deviceScaleFactor: 1.25 },
  { screen: { width: 1920, height: 1080 }, viewport: { width: 1920, height: 955 }, deviceScaleFactor: 1 },
  { screen: { width: 2560, height: 1440 }, viewport: { width: 2560, height: 1315 }, deviceScaleFactor: 1 },
  { screen: { width: 1440, height: 900 }, viewport: { width: 1440, height: 780 }, deviceScaleFactor: 1 }
];
var LINUX_SCREENS = [
  { screen: { width: 1366, height: 768 }, viewport: { width: 1366, height: 650 }, deviceScaleFactor: 1 },
  { screen: { width: 1920, height: 1080 }, viewport: { width: 1920, height: 950 }, deviceScaleFactor: 1 },
  { screen: { width: 2560, height: 1440 }, viewport: { width: 2560, height: 1320 }, deviceScaleFactor: 1 },
  { screen: { width: 1536, height: 864 }, viewport: { width: 1536, height: 760 }, deviceScaleFactor: 1.25 }
];
var TERMUX_SCREEN = { screen: { width: 1280, height: 720 }, viewport: { width: 1280, height: 660 }, deviceScaleFactor: 1 };
var HARDWARE = {
  windows: [
    { tier: "low", hardwareConcurrency: 4, deviceMemory: 8, gpu: "low", cpuThrottle: 2 },
    { tier: "mid", hardwareConcurrency: 8, deviceMemory: 8, gpu: "mid", cpuThrottle: 1 },
    { tier: "mid", hardwareConcurrency: 12, deviceMemory: 16, gpu: "mid", cpuThrottle: 1 },
    { tier: "high", hardwareConcurrency: 16, deviceMemory: 16, gpu: "high", cpuThrottle: 1 }
  ],
  linux: [
    { tier: "low", hardwareConcurrency: 4, deviceMemory: 8, gpu: "low", cpuThrottle: 2 },
    { tier: "mid", hardwareConcurrency: 8, deviceMemory: 8, gpu: "mid", cpuThrottle: 1 },
    { tier: "high", hardwareConcurrency: 16, deviceMemory: 16, gpu: "high", cpuThrottle: 1 }
  ],
  termux: [
    { tier: "low", hardwareConcurrency: 8, deviceMemory: 8, gpu: "software", cpuThrottle: 2 },
    { tier: "mid", hardwareConcurrency: 8, deviceMemory: 8, gpu: "software", cpuThrottle: 1 }
  ]
};
function normalizePlatformName(value) {
  const s = String(value || "").toLowerCase();
  if (s.includes("termux") || s === "android") return "termux";
  if (s === "win32" || s.includes("windows")) return "windows";
  return "linux";
}
function buildUserAgent({ kind, platform, chromeMajor }) {
  const major = Number(chromeMajor) || 0;
  if (!(major >= 100 && major < 300)) throw new FatrisError("BROWSER_VERSION_UNKNOWN", `无法构造自洽 UA：浏览器主版本 ${chromeMajor}`);
  const base = `AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  if (kind === "windows") return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${base}`;
  if (kind === "termux") return `Mozilla/5.0 (X11; Linux aarch64) ${base}`;
  return `Mozilla/5.0 (X11; Linux x86_64) ${base}`;
}
function createEnvironmentProfile({ seed = "fatris", platform = "linux", chromeMajor = 157, index = 0, overrides = {}, headless = true } = {}) {
  const kind = normalizePlatformName(platform);
  const rng = mulberry32(`${seed}:${kind}:${index}`);
  const locale = pick(rng, Object.keys(LOCALE_TIMEZONES));
  const timezone = pick(rng, LOCALE_TIMEZONES[locale]);
  let screenSpec;
  let hardware;
  let platformToken;
  let platformLabel;
  let cpuThrottleDefault;
  if (kind === "windows") {
    screenSpec = pick(rng, WINDOWS_SCREENS);
    hardware = pick(rng, HARDWARE.windows);
    platformToken = "Win32";
    platformLabel = "Windows";
    cpuThrottleDefault = hardware.cpuThrottle;
  } else if (kind === "termux") {
    screenSpec = TERMUX_SCREEN;
    hardware = pick(rng, HARDWARE.termux);
    platformToken = "Linux aarch64";
    platformLabel = "Linux";
    cpuThrottleDefault = hardware.cpuThrottle;
  } else {
    screenSpec = pick(rng, LINUX_SCREENS);
    hardware = pick(rng, HARDWARE.linux);
    platformToken = "Linux x86_64";
    platformLabel = "Linux";
    cpuThrottleDefault = hardware.cpuThrottle;
  }
  const touch = kind === "windows" && hardware.tier !== "low" ? rng() < 0.4 : false;
  const maxTouchPoints = touch ? 10 : 0;
  const gpu = GPU_TIERS[hardware.gpu];
  const base = {
    id: `${kind}-${hardware.tier}-${locale}-${index}`,
    kind,
    platform: platformToken,
    platformLabel,
    architecture: kind === "termux" ? "arm" : "x86",
    userAgent: buildUserAgent({ kind, platform: platformToken, chromeMajor }),
    chromeMajor: Number(chromeMajor),
    locale,
    timezone,
    viewport: { ...screenSpec.viewport },
    screen: { ...screenSpec.screen },
    deviceScaleFactor: screenSpec.deviceScaleFactor,
    hasTouch: touch,
    mobile: false,
    maxTouchPoints,
    hardwareConcurrency: hardware.hardwareConcurrency,
    deviceMemory: hardware.deviceMemory,
    hardwareTier: hardware.tier,
    gpuTier: hardware.gpu,
    webglVendor: gpu.vendor,
    webglRenderer: gpu.renderer,
    cpuThrottle: cpuThrottleDefault,
    canvasSeed: Math.floor(rng() * 2147483647),
    headless: Boolean(headless),
    source: "deterministic-coherent-profile"
  };
  const merged = { ...base, ...overrides || {} };
  if (overrides?.viewport) merged.viewport = { ...overrides.viewport };
  if (overrides?.screen) merged.screen = { ...overrides.screen };
  merged.id = overrides?.id || base.id;
  merged.chromeMajor = Number(chromeMajor);
  merged.userAgent = overrides?.userAgent || buildUserAgent({ kind, platform: merged.platform || platformToken, chromeMajor });
  const checked = validateEnvironmentProfile(merged, { chromeMajor });
  if (!checked.ok) throw new FatrisError("ENVIRONMENT_INVALID", `环境画像自洽校验失败：${checked.errors.join("; ")}`);
  return merged;
}
function validateEnvironmentProfile(env, { chromeMajor = env?.chromeMajor } = {}) {
  const errors = [];
  if (!env || typeof env !== "object") return { ok: false, errors: ["profile must be object"] };
  const kind = normalizePlatformName(env.kind);
  if (!["windows", "linux", "termux"].includes(kind)) errors.push("kind must be windows/linux/termux");
  if (env.kind !== kind) errors.push("kind must be normalized");
  const major = Number(chromeMajor);
  if (!(major >= 100 && major < 300)) errors.push("chromeMajor unavailable");
  if (typeof env.userAgent !== "string" || !env.userAgent.includes(`Chrome/${major}.`)) errors.push("UA Chrome major must match actual browser");
  if (env.chromeMajor !== major) errors.push("chromeMajor mismatch");
  if (kind === "windows" && (!env.userAgent.includes("Windows NT 10.0; Win64; x64") || env.platform !== "Win32")) errors.push("Windows UA/platform mismatch");
  if (kind === "linux" && (!env.userAgent.includes("X11; Linux x86_64") || env.platform !== "Linux x86_64")) errors.push("Linux UA/platform mismatch");
  if (kind === "termux" && (!env.userAgent.includes("X11; Linux aarch64") || env.platform !== "Linux aarch64")) errors.push("Termux UA/platform mismatch");
  if (!Object.hasOwn(LOCALE_TIMEZONES, env.locale)) errors.push("locale not in supported pool");
  else if (!LOCALE_TIMEZONES[env.locale].includes(env.timezone)) errors.push("timezone not coherent with locale");
  try {
    new Intl.DateTimeFormat("en", { timeZone: env.timezone });
  } catch {
    errors.push("timezone is not a valid IANA zone");
  }
  for (const key of ["viewport", "screen"]) {
    const d = env[key];
    if (!d || !Number.isInteger(d.width) || !Number.isInteger(d.height) || d.width < 800 || d.height < 500 || d.width > 1e4 || d.height > 1e4) {
      errors.push(`${key} dimensions invalid`);
    }
  }
  if (env.viewport && env.screen) {
    if (env.viewport.width > env.screen.width) errors.push("viewport wider than screen");
    if (env.viewport.height > env.screen.height) errors.push("viewport taller than screen");
  }
  if (![1, 1.25, 1.5, 2].includes(env.deviceScaleFactor)) errors.push("deviceScaleFactor not in coherent set");
  if (typeof env.hasTouch !== "boolean") errors.push("hasTouch must be boolean");
  if (env.hasTouch !== Number(env.maxTouchPoints) > 0) errors.push("hasTouch/maxTouchPoints mismatch");
  if (!(Number.isInteger(env.maxTouchPoints) && env.maxTouchPoints >= 0 && env.maxTouchPoints <= 10)) errors.push("maxTouchPoints invalid");
  if (![2, 4, 8, 12, 16, 32].includes(env.hardwareConcurrency)) errors.push("hardwareConcurrency invalid");
  if (![2, 4, 8, 16].includes(env.deviceMemory)) errors.push("deviceMemory invalid");
  if (env.mobile !== false) errors.push("mobile must be false for supported desktop/Termux builds");
  if (env.gpuTier && !Object.hasOwn(GPU_TIERS, env.gpuTier)) errors.push("gpuTier invalid");
  if (env.gpuTier && GPU_TIERS[env.gpuTier]) {
    if (env.webglVendor !== GPU_TIERS[env.gpuTier].vendor || env.webglRenderer !== GPU_TIERS[env.gpuTier].renderer) errors.push("WebGL strings inconsistent with gpuTier");
  }
  if (!(env.cpuThrottle >= 1 && env.cpuThrottle <= 4)) errors.push("cpuThrottle must be 1-4");
  if ((env.hardwareTier === "low" || env.hardwareTier === "termux") && env.cpuThrottle <= 1) errors.push("low tier must not claim full-speed CPU");
  if (kind === "termux" && env.gpuTier !== "software") errors.push("Termux headless GPU must be declared software");
  if (env.headless !== true && kind === "termux") errors.push("Termux must be headless");
  return { ok: errors.length === 0, errors };
}
function buildEnvironmentInitScript(env) {
  const e = JSON.stringify({
    deviceMemory: env.deviceMemory,
    hardwareConcurrency: env.hardwareConcurrency,
    webglVendor: env.webglVendor,
    webglRenderer: env.webglRenderer,
    maxTouchPoints: env.maxTouchPoints
  });
  return `(() => {
  const P = ${e};
  try { Object.defineProperty(Navigator.prototype, 'deviceMemory', { get: () => P.deviceMemory, configurable: true }); } catch {}
  try { Object.defineProperty(Navigator.prototype, 'hardwareConcurrency', { get: () => P.hardwareConcurrency, configurable: true }); } catch {}
  try { Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { get: () => P.maxTouchPoints, configurable: true }); } catch {}
  const patch = (proto) => {
    if (!proto || !proto.getParameter) return;
    const original = proto.getParameter;
    proto.getParameter = function (param) {
      if (param === 37445) return P.webglVendor;
      if (param === 37446) return P.webglRenderer;
      return original.call(this, param);
    };
  };
  try { patch(window.WebGLRenderingContext && WebGLRenderingContext.prototype); } catch {}
  try { patch(window.WebGL2RenderingContext && WebGL2RenderingContext.prototype); } catch {}
})();`;
}

// src/v9/browser/launcher.mjs
var import_node_fs5 = __toESM(require("node:fs"), 1);
var import_node_os = __toESM(require("node:os"), 1);
var import_node_path4 = __toESM(require("node:path"), 1);
var import_node_child_process2 = require("node:child_process");

// src/v9/browser/cdp.mjs
var import_ws = __toESM(require("ws"), 1);
var import_node_events = require("node:events");
init_errors();
var CDPConnection = class extends import_node_events.EventEmitter {
  constructor(wsUrl, { connectTimeoutMs = 15e3 } = {}) {
    super();
    this.wsUrl = wsUrl;
    this.connectTimeoutMs = connectTimeoutMs;
    this.ws = null;
    this.nextId = 1;
    this.pending = /* @__PURE__ */ new Map();
    this.closed = false;
  }
  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new import_ws.default(this.wsUrl, { perMessageDeflate: false, maxPayload: 64 * 1024 * 1024 });
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          ws.terminate();
        } catch {
        }
        reject(new FatrisError("CDP_CONNECT_TIMEOUT", `CDP 连接超时（${this.connectTimeoutMs}ms）`));
      }, this.connectTimeoutMs);
      ws.once("open", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
      ws.once("error", (err2) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new FatrisError("CDP_CONNECT_FAILED", `CDP 连接失败：${err2.message}`, { cause: err2 }));
      });
      ws.on("message", (data) => this._onMessage(data));
      ws.on("close", () => this._onClose());
      ws.on("error", () => {
      });
    });
    return this;
  }
  _onMessage(data) {
    let msg;
    try {
      msg = JSON.parse(Buffer.isBuffer(data) ? data.toString("utf8") : String(data));
    } catch {
      return;
    }
    if (msg.id !== void 0 && this.pending.has(msg.id)) {
      const { resolve, reject, timer, method } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(timer);
      if (msg.error) {
        const err2 = new FatrisError("CDP_ERROR", `${method}: ${msg.error.message || "CDP error"}`, { details: { cdpCode: msg.error.code, cdpData: msg.error.data } });
        reject(err2);
      } else resolve(msg.result || {});
      return;
    }
    if (msg.method) {
      const key = `${msg.sessionId || "browser"}:${msg.method}`;
      this.emit(key, msg.params || {});
      this.emit("event", { method: msg.method, params: msg.params || {}, sessionId: msg.sessionId || null });
    }
  }
  _onClose() {
    if (this.closed) return;
    this.closed = true;
    for (const { reject, timer, method } of this.pending.values()) {
      clearTimeout(timer);
      reject(new FatrisError("CDP_CLOSED", `CDP 连接关闭，未完成：${method}`));
    }
    this.pending.clear();
    this.emit("disconnected");
  }
  send(method, params = {}, sessionId = void 0, { timeoutMs = 15e3 } = {}) {
    if (!this.ws || this.closed) return Promise.reject(new FatrisError("CDP_CLOSED", "CDP 连接已关闭"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        reject(new FatrisError("CDP_TIMEOUT", `CDP 方法超时：${method}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer, method });
      const payload = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (err2) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new FatrisError("CDP_SEND_FAILED", `CDP 发送失败：${err2.message}`, { cause: err2 }));
      }
    });
  }
  onSession(sessionId, method, handler) {
    const key = `${sessionId}:${method}`;
    this.on(key, handler);
    return () => this.off(key, handler);
  }
  close() {
    this.closed = true;
    try {
      this.ws?.close();
    } catch {
    }
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new FatrisError("CDP_CLOSED", "CDP 连接关闭"));
    }
    this.pending.clear();
  }
};

// src/v9/browser/page.mjs
init_errors();
init_headers();
var PageAdapter = class {
  constructor({ cdp, sessionId, targetId, config, logger = null, proxyCredentials = null, baseUrl = null, defaultTimeoutMs = 15e3 } = {}) {
    if (!cdp || !sessionId) throw new FatrisError("PAGE_ADAPTER_INVALID", "PageAdapter 需要 CDP session");
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.targetId = targetId;
    this.config = config;
    this.logger = logger;
    this.proxyCredentials = proxyCredentials;
    this.baseUrl = baseUrl || config?.network?.permitBaseUrl || "";
    this.timeoutMs = defaultTimeoutMs;
    this.extensionId = null;
    this.pageUrl = null;
    this.initialized = false;
    this._offs = [];
    this._dialogHandled = false;
  }
  async init() {
    if (this.initialized) return this;
    await this.cdp.send("Page.enable", {}, this.sessionId);
    await this.cdp.send("Runtime.enable", {}, this.sessionId);
    this.initialized = true;
    if (this.proxyCredentials) await this._installProxyAuth();
    return this;
  }
  async _installProxyAuth() {
    const creds = this.proxyCredentials;
    this.cdp.onSession(this.sessionId, "Fetch.requestPaused", (params) => {
      this.cdp.send("Fetch.continueRequest", { requestId: params.requestId }, this.sessionId).catch(() => {
      });
    });
    this.cdp.onSession(this.sessionId, "Fetch.authRequired", (params) => {
      const isProxy = params.authChallenge?.source === "Proxy";
      if (isProxy && creds.username != null) {
        this.cdp.send("Fetch.continueWithAuth", {
          requestId: params.requestId,
          authChallengeResponse: { response: "ProvideCredentials", username: creds.username, password: creds.password ?? "" }
        }, this.sessionId).catch(() => {
        });
      } else {
        this.cdp.send("Fetch.continueWithAuth", { requestId: params.requestId, authChallengeResponse: { response: "CancelAuth" } }, this.sessionId).catch(() => {
        });
      }
    });
    await this.cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }], handleAuthRequests: true }, this.sessionId);
  }
  async evaluate(expression, { awaitPromise = false, returnByValue = true, timeoutMs = this.timeoutMs, userGesture = false } = {}) {
    let result;
    try {
      result = await this.cdp.send("Runtime.evaluate", {
        expression: String(expression),
        awaitPromise,
        returnByValue,
        userGesture,
        allowUnsafeEvalBlockedByCSP: false
      }, this.sessionId, { timeoutMs });
    } catch (err2) {
      throw err2;
    }
    if (result.exceptionDetails) {
      const desc = result.exceptionDetails.exception?.description || result.exceptionDetails.text || "page script exception";
      const details = { description: String(desc).slice(0, 500) };
      if (result.exceptionDetails.exception?.className) details.className = result.exceptionDetails.exception.className;
      throw new FatrisError("PAGE_SCRIPT_ERROR", `页面脚本执行失败：${details.className || "Error"}`, { details });
    }
    return result.result?.value;
  }
  onEvent(method, handler) {
    const off = this.cdp.onSession(this.sessionId, method, handler);
    this._offs.push(off);
    return off;
  }
  async applyEnvironment(env, { fullVersion = null } = {}) {
    if (!env) return;
    try {
      const bits2 = String(fullVersion || `${env.chromeMajor}.0.0.0`).split(".");
      const major = String(bits2[0]);
      const platformVersion = env.kind === "windows" ? "10.0.0" : env.kind === "termux" ? "6.1.0" : "6.8.0";
      const metadata = {
        brands: [
          { brand: "Chromium", version: major },
          { brand: "Google Chrome", version: major },
          { brand: "Not_A Brand", version: "24" }
        ],
        fullVersionList: [
          { brand: "Chromium", version: fullVersion || `${major}.0.0.0` },
          { brand: "Google Chrome", version: fullVersion || `${major}.0.0.0` },
          { brand: "Not_A Brand", version: "24.0.0.0" }
        ],
        fullVersion: fullVersion || `${major}.0.0.0`,
        platform: env.platformLabel,
        platformVersion,
        architecture: env.architecture,
        model: "",
        mobile: false,
        bitness: "64",
        wow64: false
      };
      const steps = [
        ["Emulation.setUserAgentOverride", { userAgent: env.userAgent, acceptLanguage: env.locale, platform: env.platform, userAgentMetadata: metadata }],
        ["Emulation.setLocaleOverride", { locale: env.locale }],
        ["Emulation.setTimezoneOverride", { timezoneId: env.timezone }],
        ["Emulation.setDeviceMetricsOverride", {
          width: env.viewport.width,
          height: env.viewport.height,
          deviceScaleFactor: env.deviceScaleFactor,
          mobile: false,
          screenWidth: env.screen.width,
          screenHeight: env.screen.height,
          positionX: 0,
          positionY: 0,
          dontSetVisibleSize: false
        }],
        ["Emulation.setTouchEmulationEnabled", { enabled: Boolean(env.hasTouch), ...env.hasTouch ? { maxTouchPoints: env.maxTouchPoints } : {} }],
        ["Emulation.setHardwareConcurrencyOverride", { hardwareConcurrency: env.hardwareConcurrency }],
        ["Emulation.setCPUThrottlingRate", { rate: env.cpuThrottle }]
      ];
      for (const [method, params] of steps) {
        let lastErr = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            await this.cdp.send(method, params, this.sessionId, { timeoutMs: 3e4 });
            lastErr = null;
            break;
          } catch (err2) {
            lastErr = err2;
            if (err2.code !== "CDP_TIMEOUT") throw err2;
            await sleep(250);
          }
        }
        if (lastErr) throw lastErr;
      }
      const script = buildEnvironmentInitScript(env);
      await this.cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: script }, this.sessionId);
      this.environmentApplied = true;
    } catch (err2) {
      this.environmentApplied = false;
      throw new FatrisError("ENV_APPLY_FAILED", `无法应用环境画像：${err2.message}`, { cause: err2 });
    }
  }
  async navigate(url, { timeoutMs = this.timeoutMs } = {}) {
    const res = await this.cdp.send("Page.navigate", { url: String(url) }, this.sessionId, { timeoutMs });
    if (res.errorText) throw new FatrisError("NAVIGATION_FAILED", `页面导航失败：${res.errorText}`);
    this.pageUrl = String(url);
    return res;
  }
  async currentOrigin() {
    return this.evaluate("location.origin");
  }
  async getUrl() {
    return this.evaluate("location.href");
  }
  /** Wait only for the new document's origin to commit (not for load/networkidle). */
  async waitForOrigin(expectedOrigin, { timeoutMs = this.timeoutMs, pollMs = 40 } = {}) {
    const started = Date.now();
    let last = null;
    while (Date.now() - started <= timeoutMs) {
      try {
        last = await this.currentOrigin();
      } catch {
        last = null;
      }
      if (last === expectedOrigin) return true;
      await sleep(pollMs);
    }
    throw new FatrisError("NAVIGATION_ORIGIN_TIMEOUT", `页面未在 ${timeoutMs}ms 内进入目标源`, { details: { expectedOrigin, lastOrigin: last } });
  }
  async waitForSelector(selector, { state = "visible", timeoutMs = null, pollMs = 40 } = {}) {
    const limit = timeoutMs ?? this.config?.browser?.selectorTimeoutMs ?? 5e3;
    const started = Date.now();
    let last = null;
    const sel = JSON.stringify(String(selector));
    const expr = `(() => {
      const el = document.querySelector(${sel});
      if (!el) return { found: false, visible: false, enabled: false };
      const s = getComputedStyle(el);
      const r = el.getBoundingClientRect();
      const visible = s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0 && r.width > 0 && r.height > 0;
      const enabled = !(el.disabled === true || el.getAttribute('aria-disabled') === 'true' || el.closest('[inert]'));
      return { found: true, visible, enabled, tag: el.tagName, text: (el.innerText || el.textContent || '').trim().slice(0, 160) };
    })()`;
    while (Date.now() - started <= limit) {
      try {
        last = await this.evaluate(expr, { timeoutMs: Math.max(1e3, Math.min(3e3, limit)) });
      } catch (err2) {
        last = { found: false, visible: false, enabled: false, error: err2.code || "EVAL_FAILED" };
      }
      const ok = state === "attached" ? last?.found : state === "visible" ? Boolean(last?.found && last?.visible) : Boolean(last?.found && last?.visible && last?.enabled);
      if (ok) return last;
      await sleep(pollMs);
    }
    const reason = state === "attached" ? "元素未出现在 DOM" : state === "visible" ? "元素未变为可见" : "元素未变为可见且可点击";
    throw new FatrisError("SELECTOR_TIMEOUT", `${reason}：${String(selector).slice(0, 160)}（${limit}ms）`, { details: { selector: String(selector).slice(0, 160), state, timeoutMs: limit, lastState: last } });
  }
  async isVisible(selector) {
    try {
      const res = await this.waitForSelector(selector, { state: "visible", timeoutMs: 50 });
      return Boolean(res);
    } catch {
      return false;
    }
  }
  async _elementRect(selector) {
    const sel = JSON.stringify(String(selector));
    const res = await this.evaluate(`(() => {
      const el = document.querySelector(${sel});
      if (!el) return { ok: false };
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      const r = el.getBoundingClientRect();
      return { ok: true, x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height, vw: innerWidth, vh: innerHeight };
    })()`);
    if (!res?.ok || !(res.width > 0) || !(res.height > 0)) throw new FatrisError("ELEMENT_NOT_CLICKABLE", `元素没有可点击区域：${selector}`);
    if (res.x < 0 || res.y < 0 || res.x > res.vw || res.y > res.vh) throw new FatrisError("ELEMENT_NOT_CLICKABLE", `元素中心不在视口内：${selector}`);
    return res;
  }
  /** Real CDP pointer click after element-level readiness; no navigation/load wait. */
  async click(selector, { timeoutMs = null } = {}) {
    await this.waitForSelector(selector, { state: "interactive", timeoutMs });
    const rect = await this._elementRect(selector);
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y }, this.sessionId);
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", buttons: 1, clickCount: 1 }, this.sessionId);
    await this.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", buttons: 0, clickCount: 1 }, this.sessionId);
    return { selector, x: rect.x, y: rect.y };
  }
  async fill(selector, value, { timeoutMs = null } = {}) {
    await this.waitForSelector(selector, { state: "interactive", timeoutMs });
    const sel = JSON.stringify(String(selector));
    const text = JSON.stringify(String(value));
    await this.evaluate(`(() => {
      const el = document.querySelector(${sel});
      if (!el) throw new Error('element missing');
      el.focus();
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, ${text}); else el.value = ${text};
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    return true;
  }
  async getText(selector, { timeoutMs = null } = {}) {
    const info = await this.waitForSelector(selector, { state: "attached", timeoutMs });
    return info?.text || "";
  }
  /** Read the extension's best-effort page state (dataset written by the content script). */
  async getExtensionState() {
    try {
      return await this.evaluate(`(() => {
        const bridge = window.__fatrisExt || null;
        let bridgeState = null;
        try { bridgeState = typeof bridge?.getState === 'function' ? bridge.getState() : null; } catch {}
        let dataset = null;
        try { dataset = JSON.parse(document.documentElement?.dataset?.fatrisExt || 'null'); } catch {}
        const available = Boolean(bridge && typeof bridge.request === 'function' && bridgeState?.available !== false);
        return { available, extensionId: bridgeState?.extensionId || dataset?.extensionId || bridge?.extensionId || null, state: bridgeState, dataset };
      })()`);
    } catch {
      return { available: false, extensionId: null, state: null, dataset: null };
    }
  }
  async postPermitApi({ path: path7, body = {}, token = null, preferExtension = true } = {}) {
    if (!isAllowedPermitPath(path7)) throw new FatrisError("PERMIT_PATH_NOT_ALLOWED", `不允许的许可接口路径：${path7}`);
    const fullUrl = joinPermitUrl(this.baseUrl, path7);
    const fullPath = new URL(fullUrl).pathname;
    const pageOrigin = await this.currentOrigin();
    const apiOrigin = new URL(this.baseUrl).origin;
    const sameOrigin = pageOrigin === apiOrigin;
    if (preferExtension && sameOrigin) {
      const ext = await this.evaluate(`(() => {
        const b = window.__fatrisExt;
        let st = null;
        try { st = typeof b?.getState === 'function' ? b.getState() : null; } catch {}
        const available = Boolean(b && typeof b.request === 'function' && st?.available !== false);
        return { available, id: st?.extensionId || b?.extensionId || null };
      })()`);
      if (ext?.available) {
        this.extensionId = ext.id || this.extensionId;
        let bridgeResult;
        try {
          bridgeResult = await this.evaluate(
            `window.__fatrisExt.request(${JSON.stringify(fullPath)}, { method: 'POST', body: ${JSON.stringify(body ?? {})}, token: ${JSON.stringify(token)} })`,
            { awaitPromise: true, timeoutMs: this.timeoutMs + 1e4 }
          );
        } catch (err2) {
          throw new FatrisError("EXT_BRIDGE_FAILED", `扩展页面桥接失败：${err2.message}`, { cause: err2 });
        }
        if (!bridgeResult || typeof bridgeResult.status !== "number") {
          throw new FatrisError("EXT_BRIDGE_FAILED", "扩展页面桥接返回了无效响应");
        }
        let parsedBody = bridgeResult.body;
        if (typeof parsedBody === "string") {
          try {
            parsedBody = JSON.parse(parsedBody);
          } catch {
          }
        }
        return { status: bridgeResult.status, body: parsedBody, via: "extension-page-fetch" };
      }
    }
    const script = `(async () => {
      const headers = { 'content-type': 'application/json' };
      ${token ? `headers.authorization = 'Bearer ' + ${JSON.stringify(String(token))};` : ""}
      let response;
      try {
        response = await fetch(${JSON.stringify(fullUrl)}, { method: 'POST', headers, body: JSON.stringify(${JSON.stringify(body ?? {})}), credentials: 'same-origin' });
      } catch (e) {
        return { error: { code: 'PAGE_FETCH_FAILED', message: String(e && e.message || e) } };
      }
      const text = await response.text();
      if (text.length > 2 * 1024 * 1024) return { error: { code: 'PAGE_RESPONSE_TOO_LARGE', message: 'response too large' } };
      let parsed = text;
      try { parsed = text ? JSON.parse(text) : {}; } catch {}
      return { status: response.status, body: parsed };
    })()`;
    const res = await this.evaluate(script, { awaitPromise: true, timeoutMs: this.timeoutMs + 1e4 });
    if (res?.error) throw new FatrisError(res.error.code || "PAGE_FETCH_FAILED", `页面上下文请求失败：${String(res.error.message || "").slice(0, 200)}`);
    if (!res || typeof res.status !== "number") throw new FatrisError("PAGE_FETCH_FAILED", "页面上下文请求返回无效响应");
    return { status: res.status, body: res.body, via: "page-fetch" };
  }
  async close() {
    for (const off of this._offs.splice(0)) {
      try {
        off();
      } catch {
      }
    }
  }
};

// src/v9/browser/launcher.mjs
init_errors();

// src/v9/redact.mjs
function redactString(input, { publicHex = false } = {}) {
  let s = String(input ?? "");
  s = s.replace(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\r\n]+/g, (m) => `<redacted:image-data-url:${m.length}chars>`);
  s = s.replace(/\b((?:https?|socks5h?|wss?):\/\/)([^\s/@:]+):([^\s/@]+)@/gi, "$1<redacted>@");
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer <redacted>");
  s = s.replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, "<redacted:github-token>");
  s = s.replace(/\bgithub_pat_[A-Za-z0-9_]{30,}\b/g, "<redacted:github-token>");
  s = s.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "<redacted:jwt>");
  s = s.replace(/\b0x[0-9a-fA-F]{128,132}\b/g, "<redacted:signature-like>");
  if (!publicHex) {
    s = s.replace(/\b(?:0x)?[0-9a-fA-F]{64}\b/g, "<redacted:hex64>");
  }
  s = s.replace(/\b[A-Za-z0-9+/]{100,}={0,2}\b/g, (m) => /^[A-Za-z0-9+/]+={0,2}$/.test(m) && !m.startsWith("http") ? `<redacted:long-token:${m.length}chars>` : m);
  return s;
}

// src/v9/extension/identity.mjs
var import_node_fs4 = __toESM(require("node:fs"), 1);
var import_node_path3 = __toESM(require("node:path"), 1);
var import_node_crypto3 = __toESM(require("node:crypto"), 1);
var EXTENSION_ID_ALPHABET = "abcdefghijklmnop";
function extensionIdFromPublicKeyDer(publicKeyDer) {
  const hash = import_node_crypto3.default.createHash("sha256").update(publicKeyDer).digest();
  let id = "";
  for (let i = 0; i < 16; i++) {
    id += EXTENSION_ID_ALPHABET[hash[i] >> 4 & 15] + EXTENSION_ID_ALPHABET[hash[i] & 15];
  }
  return id;
}
function extensionIdFromManifestKey(base64Key) {
  if (!base64Key) return null;
  return extensionIdFromPublicKeyDer(Buffer.from(String(base64Key), "base64"));
}
function readExtensionManifest(extensionDir) {
  const file = import_node_path3.default.join(extensionDir, "manifest.json");
  return { file, manifest: JSON.parse(import_node_fs4.default.readFileSync(file, "utf8")) };
}
function extensionIdFromDir(extensionDir) {
  try {
    const { manifest } = readExtensionManifest(extensionDir);
    return extensionIdFromManifestKey(manifest.key);
  } catch {
    return null;
  }
}
function isExtensionId(value) {
  return typeof value === "string" && /^[a-p]{32}$/.test(value);
}

// src/v9/network/proxy.mjs
init_errors();
var PROXY_DEFAULT_PORTS = { http: 80, https: 443, socks4: 1080, socks4a: 1080, socks5: 1080, socks5h: 1080 };
function parseProxyUrl(raw) {
  let u;
  try {
    u = new URL(String(raw));
  } catch {
    throw new FatrisError("PROXY_URL_INVALID", "代理 URL 无效");
  }
  const protocol = u.protocol.replace(":", "").toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(PROXY_DEFAULT_PORTS, protocol)) throw new FatrisError("PROXY_URL_INVALID", `代理协议不受支持: ${protocol}（支持 http/https/socks4/socks4a/socks5/socks5h）`);
  if (!u.hostname) throw new FatrisError("PROXY_URL_INVALID", "代理 URL 缺少主机");
  const port = u.port ? Number(u.port) : PROXY_DEFAULT_PORTS[protocol];
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new FatrisError("PROXY_URL_INVALID", "代理端口无效");
  const username = u.username ? decodeURIComponent(u.username) : null;
  const password = u.password ? decodeURIComponent(u.password) : null;
  return {
    raw: String(raw),
    protocol,
    host: u.hostname,
    port,
    username,
    password,
    hasCredentials: Boolean(username !== null || password !== null),
    server: `${protocol.startsWith("socks") ? "socks5" : "http"}://${u.hostname}:${port}`,
    label: `${protocol}://${u.hostname}:${port}`
  };
}

// src/v9/browser/launcher.mjs
function readDevToolsActivePort(file) {
  try {
    const raw = import_node_fs5.default.readFileSync(file, "utf8").trim().split(/\r?\n/);
    if (raw.length >= 2 && /^\d+$/.test(raw[0])) return { port: Number(raw[0]), browserPath: raw[1] };
  } catch {
  }
  return null;
}
function collectStderr(child) {
  const lines = [];
  let buffer = "";
  const onData = (chunk) => {
    buffer += chunk.toString("utf8");
    const parts = buffer.split(/\r?\n/);
    buffer = parts.pop() || "";
    for (const p of parts) {
      if (p.trim()) lines.push(p.trim());
      if (lines.length > 30) lines.shift();
    }
  };
  child.stderr?.on("data", onData);
  return () => lines.slice(-12).map((l) => redactString(l).slice(0, 240));
}
function resolveExtensionLaunch({ config, platform, extensionDir = null, logger = null } = {}) {
  const mode = config.browser.extensionMode;
  const out = {
    mode,
    requested: false,
    dir: null,
    expectedId: null,
    loaded: false,
    id: null,
    degraded: false,
    degradedReason: null
  };
  if (mode === "off") {
    out.degradedReason = "extension-disabled-by-config";
    return out;
  }
  if (platform.isTermux) {
    out.degraded = true;
    out.degradedReason = "termux-forced-off";
    logger?.info?.("extension_termux_disabled", "Termux 自动禁用扩展，使用无头 CDP-only 路径");
    return out;
  }
  const dir = extensionDir || defaultExtensionDir();
  if (!dir || !import_node_fs5.default.existsSync(import_node_path4.default.join(dir, "manifest.json"))) {
    out.degraded = mode === "auto";
    out.degradedReason = "extension-files-not-found";
    if (mode === "on") throw new FatrisError("EXTENSION_FILES_MISSING", "显式要求加载扩展，但找不到 extension/manifest.json");
    logger?.warn?.("extension_files_missing", "未找到扩展文件，自动降级 CDP-only");
    return out;
  }
  out.requested = true;
  out.dir = dir;
  try {
    out.expectedId = extensionIdFromDir(dir);
  } catch (err2) {
    if (mode === "on") throw new FatrisError("EXTENSION_MANIFEST_INVALID", `扩展 manifest 无效：${err2.message}`);
    out.requested = false;
    out.degraded = true;
    out.degradedReason = "extension-manifest-invalid";
    logger?.warn?.("extension_manifest_invalid", "扩展 manifest 无效，自动降级 CDP-only");
  }
  return out;
}
var BrowserHandle = class {
  constructor({ config, logger, platform, cdp, child, port, wsUrl, userDataDir, ephemeral, extension, version, fullVersion, major, proxy, proxyCredentials }) {
    this.config = config;
    this.logger = logger;
    this.platform = platform;
    this.cdp = cdp;
    this.child = child;
    this.port = port;
    this.wsUrl = wsUrl;
    this.userDataDir = userDataDir;
    this.ephemeral = ephemeral;
    this.extension = extension;
    this.version = version;
    this.fullVersion = fullVersion;
    this.major = major;
    this.proxy = proxy;
    this.proxyCredentials = proxyCredentials;
    this.pages = /* @__PURE__ */ new Set();
    this.closed = false;
    this._stderrTail = () => [];
    this.exited = false;
    this.exitInfo = null;
    child.once("exit", (code, signal) => {
      this.exited = true;
      this.exitInfo = { code, signal };
    });
  }
  async createContext({ timeoutMs = null } = {}) {
    if (this.closed) throw new FatrisError("BROWSER_CLOSED", "浏览器已关闭");
    const res = await this.cdp.send("Target.createBrowserContext", {}, void 0, { timeoutMs: timeoutMs || 1e4 });
    return res.browserContextId;
  }
  async newPage({ timeoutMs = null, contextId = null } = {}) {
    if (this.closed) throw new FatrisError("BROWSER_CLOSED", "浏览器已关闭");
    const target = { url: "about:blank" };
    if (contextId) target.browserContextId = contextId;
    const create = await this.cdp.send("Target.createTarget", target, void 0, { timeoutMs: timeoutMs || 1e4 });
    const attach = await this.cdp.send("Target.attachToTarget", { targetId: create.targetId, flatten: true }, void 0, { timeoutMs: timeoutMs || 1e4 });
    const page = new PageAdapter({
      cdp: this.cdp,
      sessionId: attach.sessionId,
      targetId: create.targetId,
      config: this.config,
      logger: this.logger,
      proxyCredentials: this.proxyCredentials,
      baseUrl: this.config.network.permitBaseUrl,
      defaultTimeoutMs: this.config.browser.pageTimeoutMs
    });
    await page.init();
    this.pages.add(page);
    return page;
  }
  async _listExtensionTargets() {
    try {
      const res = await this.cdp.send("Target.getTargets", {}, void 0, { timeoutMs: 5e3 });
      return (res.targetInfos || []).map((t) => {
        const m = String(t.url || "").match(/^chrome-extension:\/\/([a-p]{32})\//);
        return m ? { id: m[1], type: t.type, url: t.url } : null;
      }).filter(Boolean);
    } catch {
      return [];
    }
  }
  /**
   * Confirm extension load after a page that matches content_scripts has been navigated.
   * Chrome ignores --load-extension in some branded builds; callers must fall back explicitly.
   */
  async detectExtension(page = null) {
    if (!this.extension.requested) return this.extension;
    const targets = await this._listExtensionTargets();
    let state = { available: false, extensionId: null };
    if (page) {
      try {
        state = await page.getExtensionState();
      } catch {
      }
    }
    const targetId = targets.find((t) => !this.extension.expectedId || t.id === this.extension.expectedId)?.id || targets[0]?.id || null;
    const pageId = isExtensionId(state?.extensionId) ? state.extensionId : null;
    const loaded = Boolean(state?.available && pageId || targetId);
    this.extension.loaded = loaded;
    this.extension.id = pageId || targetId || null;
    if (loaded) {
      this.extension.degraded = false;
      this.extension.degradedReason = null;
      if (this.extension.expectedId && this.extension.id && this.extension.id !== this.extension.expectedId) {
        this.logger?.warn?.("extension_id_mismatch", "已加载扩展 ID 与 manifest.key 推导值不一致", { expectedId: this.extension.expectedId, actualId: this.extension.id });
      }
      this.logger?.info?.("extension_loaded", "浏览器扩展已加载", { extensionId: this.extension.id });
    } else {
      this.extension.degraded = true;
      this.extension.degradedReason = "extension-not-loaded-by-browser";
      this.logger?.warn?.("extension_not_loaded", "浏览器未加载扩展，明确降级 CDP-only（仅真实页面上下文/Node 最小请求头）", { expectedId: this.extension.expectedId });
      if (this.extension.mode === "on") {
        throw new FatrisError("EXTENSION_LOAD_FAILED", "显式要求加载扩展，但浏览器未加载（可能需要 Chrome for Testing/Chromium 或受支持的策略机制）");
      }
    }
    return this.extension;
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const page of this.pages) {
      try {
        await page.close();
      } catch {
      }
    }
    this.pages.clear();
    try {
      await withTimeout(this.cdp.send("Browser.close", {}, void 0, { timeoutMs: 3e3 }), 3e3, "Browser.close");
    } catch {
    }
    const deadline = Date.now() + 3e3;
    while (!this.exited && Date.now() < deadline) await sleep(50);
    if (!this.exited) {
      try {
        this.child.kill();
      } catch {
      }
      await sleep(300);
      if (!this.exited) {
        try {
          this.child.kill("SIGKILL");
        } catch {
        }
      }
    }
    try {
      this.cdp.close();
    } catch {
    }
    if (this.ephemeral) {
      try {
        import_node_fs5.default.rmSync(this.userDataDir, { recursive: true, force: true });
      } catch {
      }
    }
  }
};
async function launchBrowser({
  config,
  logger = null,
  platform = detectPlatform(),
  executablePath = null,
  extensionDir = null,
  dataDir = null,
  profileId = "default",
  proxy = null,
  headless = null,
  ephemeral = false,
  extraArgs = []
} = {}) {
  const extension = resolveExtensionLaunch({ config, platform, extensionDir, logger });
  const exe = (() => {
    try {
      const found = findChromeExecutable({ platform, env: process.env, explicitPath: executablePath || config.browser.executablePath || null, preferExtension: extension.requested });
      if (!found) throw new Error("未找到 Chrome/Chromium/Edge 可执行文件");
      return found;
    } catch (err2) {
      throw new FatrisError("BROWSER_NOT_FOUND", `${err2.message}；请设置 FATRIS_CHROME_PATH 或 browser.executablePath`, { cause: err2 });
    }
  })();
  const useHeadless = headless == null ? platform.isTermux ? true : Boolean(config.browser.headless) : Boolean(headless);
  let proxyInfo = null;
  if (proxy?.server) {
    proxyInfo = { ...proxy, ...proxy.username || proxy.password ? { hasCredentials: true } : {} };
  } else if (proxy?.raw) {
    const parsed = parseProxyUrl(proxy.raw);
    proxyInfo = { server: parsed.server, username: parsed.username, password: parsed.password, hasCredentials: parsed.hasCredentials, label: parsed.label };
  }
  let userDataDir;
  if (ephemeral) {
    userDataDir = import_node_fs5.default.mkdtempSync(import_node_path4.default.join(import_node_os.default.tmpdir(), "fatris-chrome-"));
  } else {
    const root = dataDir ? import_node_path4.default.resolve(dataDir, config.browser.userDataRoot) : import_node_path4.default.join(import_node_os.default.tmpdir(), "fatris-profiles");
    userDataDir = import_node_path4.default.join(root, String(profileId).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40));
    ensureDir(userDataDir);
  }
  const args = [
    `--user-data-dir=${userDataDir}`,
    "--remote-debugging-port=0",
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-popup-blocking",
    "--disable-prompt-on-repost",
    "--disable-hang-monitor",
    "--metrics-recording-only",
    "--mute-audio",
    "--disable-features=Translate,OptimizationHints,MediaRouter,InterestFeedContentSuggestions,CalculateNativeWinOcclusion"
  ];
  if (useHeadless) args.push("--headless=new");
  const hostLinux = process.platform === "linux" || process.platform === "android";
  const ciLinux = ["true", "1"].includes(String(process.env.CI || "")) && hostLinux;
  if (config.browser.noSandbox || platform.isTermux || process.env.FATRIS_NO_SANDBOX === "1" || ciLinux) args.push("--no-sandbox");
  if (ciLinux) args.push("--disable-gpu");
  if (hostLinux || platform.isLinux || platform.isTermux) args.push("--disable-dev-shm-usage");
  if (extension.requested) {
    args.push(`--disable-extensions-except=${extension.dir}`, `--load-extension=${extension.dir}`);
  } else if (extension.mode === "off") {
    args.push("--disable-extensions");
  }
  if (proxyInfo) args.push(`--proxy-server=${proxyInfo.server}`);
  args.push(...extraArgs);
  let child;
  let stderrTail;
  try {
    child = (0, import_node_child_process2.spawn)(exe, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true, env: { ...process.env } });
  } catch (err2) {
    throw new FatrisError("BROWSER_LAUNCH_FAILED", `无法启动浏览器：${err2.message}`, { cause: err2 });
  }
  stderrTail = collectStderr(child);
  let exitedEarly = null;
  child.once("exit", (code, signal) => {
    exitedEarly = { code, signal };
  });
  const startedAt = Date.now();
  const timeoutMs = config.browser.launchTimeoutMs;
  const activeFile = import_node_path4.default.join(userDataDir, "DevToolsActivePort");
  let active = null;
  while (Date.now() - startedAt < timeoutMs) {
    if (exitedEarly) break;
    active = readDevToolsActivePort(activeFile);
    if (active) break;
    await sleep(100);
  }
  if (!active) {
    try {
      child.kill();
    } catch {
    }
    if (ephemeral) {
      try {
        import_node_fs5.default.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
      }
    }
    const detail = stderrTail().join(" | ") || (exitedEarly ? `exit ${exitedEarly.code}` : "DevToolsActivePort 未出现");
    throw new FatrisError("BROWSER_LAUNCH_FAILED", `浏览器启动失败（${timeoutMs}ms）：${detail.slice(0, 500)}`);
  }
  let versionInfo = null;
  let cdp = null;
  try {
    const deadline = Date.now() + 5e3;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${active.port}/json/version`, { signal: AbortSignal.timeout(1500) });
        if (res.ok) {
          versionInfo = await res.json();
          break;
        }
      } catch {
      }
      await sleep(80);
    }
    if (!versionInfo?.webSocketDebuggerUrl) throw new Error("无法读取 /json/version");
    cdp = await new CDPConnection(versionInfo.webSocketDebuggerUrl, { connectTimeoutMs: 1e4 }).connect();
    const version = await cdp.send("Browser.getVersion", {}, void 0, { timeoutMs: 5e3 });
    const product = String(version.product || "");
    const m = product.match(/(\d+)\.(\d+)\.(\d+)\.(\d+)/);
    const major = m ? Number(m[1]) : null;
    const fullVersion = m ? `${m[1]}.${m[2]}.${m[3]}.${m[4]}` : null;
    if (!major) throw new Error(`无法解析浏览器版本：${product}`);
    const handle = new BrowserHandle({
      config,
      logger,
      platform,
      cdp,
      child,
      port: active.port,
      wsUrl: versionInfo.webSocketDebuggerUrl,
      userDataDir,
      ephemeral,
      extension,
      version,
      fullVersion,
      major,
      proxy: proxyInfo ? { label: proxyInfo.label } : null,
      proxyCredentials: proxyInfo?.hasCredentials ? { username: proxyInfo.username, password: proxyInfo.password } : null
    });
    handle._stderrTail = stderrTail;
    logger?.info?.("browser_launched", "受控浏览器已启动", {
      browser: version.product,
      headless: useHeadless,
      platform: platform.name,
      extensionMode: extension.mode,
      extensionRequested: extension.requested,
      proxy: proxyInfo?.label || "direct",
      profile: `<profile:${import_node_path4.default.basename(userDataDir)}>`
    });
    return handle;
  } catch (err2) {
    try {
      cdp?.close();
    } catch {
    }
    try {
      child.kill();
    } catch {
    }
    if (ephemeral) {
      try {
        import_node_fs5.default.rmSync(userDataDir, { recursive: true, force: true });
      } catch {
      }
    }
    if (err2 instanceof FatrisError) throw err2;
    throw new FatrisError("BROWSER_LAUNCH_FAILED", `浏览器 CDP 初始化失败：${err2.message}`, { cause: err2, details: { stderr: stderrTail() } });
  }
}

// src/v9/browser/installer.mjs
var import_node_fs6 = __toESM(require("node:fs"), 1);
var import_node_path5 = __toESM(require("node:path"), 1);
var import_node_https = __toESM(require("node:https"), 1);
var import_node_http = __toESM(require("node:http"), 1);
var import_node_child_process3 = require("node:child_process");

// node_modules/fflate/esm/index.mjs
var import_module = require("module");
var require2 = (0, import_module.createRequire)("/");
var Worker;
try {
  Worker = require2("worker_threads").Worker;
} catch (e) {
}
var u8 = Uint8Array;
var u16 = Uint16Array;
var i32 = Int32Array;
var fleb = new u8([
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  0,
  1,
  1,
  1,
  1,
  2,
  2,
  2,
  2,
  3,
  3,
  3,
  3,
  4,
  4,
  4,
  4,
  5,
  5,
  5,
  5,
  0,
  /* unused */
  0,
  0,
  /* impossible */
  0
]);
var fdeb = new u8([
  0,
  0,
  0,
  0,
  1,
  1,
  2,
  2,
  3,
  3,
  4,
  4,
  5,
  5,
  6,
  6,
  7,
  7,
  8,
  8,
  9,
  9,
  10,
  10,
  11,
  11,
  12,
  12,
  13,
  13,
  /* unused */
  0,
  0
]);
var clim = new u8([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]);
var freb = function(eb, start) {
  var b = new u16(31);
  for (var i = 0; i < 31; ++i) {
    b[i] = start += 1 << eb[i - 1];
  }
  var r = new i32(b[30]);
  for (var i = 1; i < 30; ++i) {
    for (var j = b[i]; j < b[i + 1]; ++j) {
      r[j] = j - b[i] << 5 | i;
    }
  }
  return { b, r };
};
var _a = freb(fleb, 2);
var fl = _a.b;
var revfl = _a.r;
fl[28] = 258, revfl[258] = 28;
var _b = freb(fdeb, 0);
var fd = _b.b;
var revfd = _b.r;
var rev = new u16(32768);
for (i = 0; i < 32768; ++i) {
  x = (i & 43690) >> 1 | (i & 21845) << 1;
  x = (x & 52428) >> 2 | (x & 13107) << 2;
  x = (x & 61680) >> 4 | (x & 3855) << 4;
  rev[i] = ((x & 65280) >> 8 | (x & 255) << 8) >> 1;
}
var x;
var i;
var hMap = (function(cd, mb, r) {
  var s = cd.length;
  var i = 0;
  var l = new u16(mb);
  for (; i < s; ++i) {
    if (cd[i])
      ++l[cd[i] - 1];
  }
  var le = new u16(mb);
  for (i = 1; i < mb; ++i) {
    le[i] = le[i - 1] + l[i - 1] << 1;
  }
  var co;
  if (r) {
    co = new u16(1 << mb);
    var rvb = 15 - mb;
    for (i = 0; i < s; ++i) {
      if (cd[i]) {
        var sv = i << 4 | cd[i];
        var r_1 = mb - cd[i];
        var v = le[cd[i] - 1]++ << r_1;
        for (var m = v | (1 << r_1) - 1; v <= m; ++v) {
          co[rev[v] >> rvb] = sv;
        }
      }
    }
  } else {
    co = new u16(s);
    for (i = 0; i < s; ++i) {
      if (cd[i]) {
        co[i] = rev[le[cd[i] - 1]++] >> 15 - cd[i];
      }
    }
  }
  return co;
});
var flt = new u8(288);
for (i = 0; i < 144; ++i)
  flt[i] = 8;
var i;
for (i = 144; i < 256; ++i)
  flt[i] = 9;
var i;
for (i = 256; i < 280; ++i)
  flt[i] = 7;
var i;
for (i = 280; i < 288; ++i)
  flt[i] = 8;
var i;
var fdt = new u8(32);
for (i = 0; i < 32; ++i)
  fdt[i] = 5;
var i;
var flrm = /* @__PURE__ */ hMap(flt, 9, 1);
var fdrm = /* @__PURE__ */ hMap(fdt, 5, 1);
var max = function(a) {
  var m = a[0];
  for (var i = 1; i < a.length; ++i) {
    if (a[i] > m)
      m = a[i];
  }
  return m;
};
var bits = function(d, p, m) {
  var o = p / 8 | 0;
  return (d[o] | d[o + 1] << 8) >> (p & 7) & m;
};
var bits16 = function(d, p) {
  var o = p / 8 | 0;
  return (d[o] | d[o + 1] << 8 | d[o + 2] << 16) >> (p & 7);
};
var shft = function(p) {
  return (p + 7) / 8 | 0;
};
var slc = function(v, s, e) {
  if (s == null || s < 0)
    s = 0;
  if (e == null || e > v.length)
    e = v.length;
  return new u8(v.subarray(s, e));
};
var ec = [
  "unexpected EOF",
  "invalid block type",
  "invalid length/literal",
  "invalid distance",
  "stream finished",
  "no stream handler",
  ,
  "no callback",
  "invalid UTF-8 data",
  "extra field too long",
  "date not in range 1980-2099",
  "filename too long",
  "stream finishing",
  "invalid zip data"
  // determined by unknown compression method
];
var err = function(ind, msg, nt) {
  var e = new Error(msg || ec[ind]);
  e.code = ind;
  if (Error.captureStackTrace)
    Error.captureStackTrace(e, err);
  if (!nt)
    throw e;
  return e;
};
var inflt = function(dat, st, buf, dict) {
  var sl = dat.length, dl = dict ? dict.length : 0;
  if (!sl || st.f && !st.l)
    return buf || new u8(0);
  var noBuf = !buf;
  var resize = noBuf || st.i != 2;
  var noSt = st.i;
  if (noBuf)
    buf = new u8(sl * 3);
  var cbuf = function(l2) {
    var bl = buf.length;
    if (l2 > bl) {
      var nbuf = new u8(Math.max(bl * 2, l2));
      nbuf.set(buf);
      buf = nbuf;
    }
  };
  var final = st.f || 0, pos = st.p || 0, bt = st.b || 0, lm = st.l, dm = st.d, lbt = st.m, dbt = st.n;
  var tbts = sl * 8;
  do {
    if (!lm) {
      final = bits(dat, pos, 1);
      var type = bits(dat, pos + 1, 3);
      pos += 3;
      if (!type) {
        var s = shft(pos) + 4, l = dat[s - 4] | dat[s - 3] << 8, t = s + l;
        if (t > sl) {
          if (noSt)
            err(0);
          break;
        }
        if (resize)
          cbuf(bt + l);
        buf.set(dat.subarray(s, t), bt);
        st.b = bt += l, st.p = pos = t * 8, st.f = final;
        continue;
      } else if (type == 1)
        lm = flrm, dm = fdrm, lbt = 9, dbt = 5;
      else if (type == 2) {
        var hLit = bits(dat, pos, 31) + 257, hcLen = bits(dat, pos + 10, 15) + 4;
        var tl = hLit + bits(dat, pos + 5, 31) + 1;
        pos += 14;
        var ldt = new u8(tl);
        var clt = new u8(19);
        for (var i = 0; i < hcLen; ++i) {
          clt[clim[i]] = bits(dat, pos + i * 3, 7);
        }
        pos += hcLen * 3;
        var clb = max(clt), clbmsk = (1 << clb) - 1;
        var clm = hMap(clt, clb, 1);
        for (var i = 0; i < tl; ) {
          var r = clm[bits(dat, pos, clbmsk)];
          pos += r & 15;
          var s = r >> 4;
          if (s < 16) {
            ldt[i++] = s;
          } else {
            var c = 0, n = 0;
            if (s == 16)
              n = 3 + bits(dat, pos, 3), pos += 2, c = ldt[i - 1];
            else if (s == 17)
              n = 3 + bits(dat, pos, 7), pos += 3;
            else if (s == 18)
              n = 11 + bits(dat, pos, 127), pos += 7;
            while (n--)
              ldt[i++] = c;
          }
        }
        var lt = ldt.subarray(0, hLit), dt = ldt.subarray(hLit);
        lbt = max(lt);
        dbt = max(dt);
        lm = hMap(lt, lbt, 1);
        dm = hMap(dt, dbt, 1);
      } else
        err(1);
      if (pos > tbts) {
        if (noSt)
          err(0);
        break;
      }
    }
    if (resize)
      cbuf(bt + 131072);
    var lms = (1 << lbt) - 1, dms = (1 << dbt) - 1;
    var lpos = pos;
    for (; ; lpos = pos) {
      var c = lm[bits16(dat, pos) & lms], sym = c >> 4;
      pos += c & 15;
      if (pos > tbts) {
        if (noSt)
          err(0);
        break;
      }
      if (!c)
        err(2);
      if (sym < 256)
        buf[bt++] = sym;
      else if (sym == 256) {
        lpos = pos, lm = null;
        break;
      } else {
        var add = sym - 254;
        if (sym > 264) {
          var i = sym - 257, b = fleb[i];
          add = bits(dat, pos, (1 << b) - 1) + fl[i];
          pos += b;
        }
        var d = dm[bits16(dat, pos) & dms], dsym = d >> 4;
        if (!d)
          err(3);
        pos += d & 15;
        var dt = fd[dsym];
        if (dsym > 3) {
          var b = fdeb[dsym];
          dt += bits16(dat, pos) & (1 << b) - 1, pos += b;
        }
        if (pos > tbts) {
          if (noSt)
            err(0);
          break;
        }
        if (resize)
          cbuf(bt + 131072);
        var end = bt + add;
        if (bt < dt) {
          var shift = dl - dt, dend = Math.min(dt, end);
          if (shift + bt < 0)
            err(3);
          for (; bt < dend; ++bt)
            buf[bt] = dict[shift + bt];
        }
        for (; bt < end; ++bt)
          buf[bt] = buf[bt - dt];
      }
    }
    st.l = lm, st.p = lpos, st.b = bt, st.f = final;
    if (lm)
      final = 1, st.m = lbt, st.d = dm, st.n = dbt;
  } while (!final);
  return bt != buf.length && noBuf ? slc(buf, 0, bt) : buf.subarray(0, bt);
};
var et = /* @__PURE__ */ new u8(0);
var b2 = function(d, b) {
  return d[b] | d[b + 1] << 8;
};
var b4 = function(d, b) {
  return (d[b] | d[b + 1] << 8 | d[b + 2] << 16 | d[b + 3] << 24) >>> 0;
};
var b8 = function(d, b) {
  return b4(d, b) + b4(d, b + 4) * 4294967296;
};
function inflateSync(data, opts) {
  return inflt(data, { i: 2 }, opts && opts.out, opts && opts.dictionary);
}
var td = typeof TextDecoder != "undefined" && /* @__PURE__ */ new TextDecoder();
var tds = 0;
try {
  td.decode(et, { stream: true });
  tds = 1;
} catch (e) {
}
var dutf8 = function(d) {
  for (var r = "", i = 0; ; ) {
    var c = d[i++];
    var eb = (c > 127) + (c > 223) + (c > 239);
    if (i + eb > d.length)
      return { s: r, r: slc(d, i - 1) };
    if (!eb)
      r += String.fromCharCode(c);
    else if (eb == 3) {
      c = ((c & 15) << 18 | (d[i++] & 63) << 12 | (d[i++] & 63) << 6 | d[i++] & 63) - 65536, r += String.fromCharCode(55296 | c >> 10, 56320 | c & 1023);
    } else if (eb & 1)
      r += String.fromCharCode((c & 31) << 6 | d[i++] & 63);
    else
      r += String.fromCharCode((c & 15) << 12 | (d[i++] & 63) << 6 | d[i++] & 63);
  }
};
function strFromU8(dat, latin1) {
  if (latin1) {
    var r = "";
    for (var i = 0; i < dat.length; i += 16384)
      r += String.fromCharCode.apply(null, dat.subarray(i, i + 16384));
    return r;
  } else if (td) {
    return td.decode(dat);
  } else {
    var _a2 = dutf8(dat), s = _a2.s, r = _a2.r;
    if (r.length)
      err(8);
    return s;
  }
}
var slzh = function(d, b) {
  return b + 30 + b2(d, b + 26) + b2(d, b + 28);
};
var zh = function(d, b, z) {
  var fnl = b2(d, b + 28), fn = strFromU8(d.subarray(b + 46, b + 46 + fnl), !(b2(d, b + 8) & 2048)), es = b + 46 + fnl, bs = b4(d, b + 20);
  var _a2 = z && bs == 4294967295 ? z64e(d, es) : [bs, b4(d, b + 24), b4(d, b + 42)], sc = _a2[0], su = _a2[1], off = _a2[2];
  return [b2(d, b + 10), sc, su, fn, es + b2(d, b + 30) + b2(d, b + 32), off];
};
var z64e = function(d, b) {
  for (; b2(d, b) != 1; b += 4 + b2(d, b + 2))
    ;
  return [b8(d, b + 12), b8(d, b + 4), b8(d, b + 20)];
};
function unzipSync(data, opts) {
  var files = {};
  var e = data.length - 22;
  for (; b4(data, e) != 101010256; --e) {
    if (!e || data.length - e > 65558)
      err(13);
  }
  ;
  var c = b2(data, e + 8);
  if (!c)
    return {};
  var o = b4(data, e + 16);
  var z = o == 4294967295 || c == 65535;
  if (z) {
    var ze = b4(data, e - 12);
    z = b4(data, ze) == 101075792;
    if (z) {
      c = b4(data, ze + 32);
      o = b4(data, ze + 48);
    }
  }
  var fltr = opts && opts.filter;
  for (var i = 0; i < c; ++i) {
    var _a2 = zh(data, o, z), c_2 = _a2[0], sc = _a2[1], su = _a2[2], fn = _a2[3], no = _a2[4], off = _a2[5], b = slzh(data, off);
    o = no;
    if (!fltr || fltr({
      name: fn,
      size: sc,
      originalSize: su,
      compression: c_2
    })) {
      if (!c_2)
        files[fn] = slc(data, b, b + sc);
      else if (c_2 == 8)
        files[fn] = inflateSync(data.subarray(b, b + sc), { out: new u8(su) });
      else
        err(14, "unknown compression type " + c_2);
    }
  }
  return files;
}

// src/v9/browser/installer.mjs
var CFT_JSON_URL = "https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json";
function fileExists(p) {
  try {
    return Boolean(p) && import_node_fs6.default.existsSync(p) && import_node_fs6.default.statSync(p).isFile();
  } catch {
    return false;
  }
}
function safeLog(logger, level, event, message, fields) {
  try {
    logger?.[level]?.(event, message, fields);
  } catch {
  }
}
function resolveSystemBrowser({ explicitPath = null, platform = detectPlatform(), env = process.env, preferExtension = false, logger = null } = {}) {
  const configured = explicitPath || env.FTS_BROWSER_PATH || "";
  if (configured) {
    if (fileExists(configured)) return { exe: configured, source: "configured" };
    safeLog(logger, "warn", "browser_path_invalid", `BROWSER_PATH 指向的浏览器不存在，将忽略并继续自动检测：${configured}`);
  }
  try {
    const found = findChromeExecutable({ platform, env, explicitPath: null, preferExtension });
    if (found) return { exe: found, source: "system" };
  } catch {
  }
  return null;
}
function readCacheMeta(cacheDir) {
  try {
    const meta = JSON.parse(import_node_fs6.default.readFileSync(import_node_path5.default.join(cacheDir, "current.json"), "utf8"));
    if (meta && fileExists(meta.exe)) return meta;
  } catch {
  }
  return null;
}
function exeFromExtractDir(root, platformKey) {
  const candidates = platformKey === "win64" ? ["chrome-win64/chrome.exe", "chrome-win/chrome.exe"] : ["chrome-linux64/chrome", "chrome-linux/chrome"];
  for (const rel of candidates) {
    const full = import_node_path5.default.join(root, rel);
    if (fileExists(full)) return full;
  }
  return null;
}
function extractZipBuffer(zipBuffer, destDir, logger = null) {
  const buf = Buffer.isBuffer(zipBuffer) ? zipBuffer : Buffer.from(zipBuffer);
  const maxEntries = 2e4;
  const maxTotal = 2 * 1024 * 1024 * 1024;
  let files;
  try {
    files = unzipSync(new Uint8Array(buf));
  } catch (err2) {
    throw new Error(`浏览器压缩包解压失败: ${err2.message}`);
  }
  const names = Object.keys(files);
  if (names.length > maxEntries) throw new Error(`浏览器压缩包条目过多: ${names.length}`);
  const root = import_node_path5.default.resolve(destDir);
  ensureDir(root);
  let total = 0;
  for (const name of names) {
    const rel = String(name).replace(/\\/g, "/");
    if (!rel || rel.startsWith("/") || /^[a-zA-Z]:/.test(rel) || rel.split("/").includes("..")) {
      throw new Error(`浏览器压缩包包含不安全路径: ${rel.slice(0, 120)}`);
    }
    const dest = import_node_path5.default.resolve(root, rel);
    if (!dest.startsWith(root + import_node_path5.default.sep) && dest !== root) throw new Error(`浏览器压缩包路径越界: ${rel.slice(0, 120)}`);
    const data = files[name];
    total += data.byteLength || 0;
    if (total > maxTotal) throw new Error("浏览器压缩包解压后体积超过上限");
    if (!data || data.byteLength === 0) {
      if (rel.endsWith("/")) ensureDir(dest);
      continue;
    }
    ensureDir(import_node_path5.default.dirname(dest));
    import_node_fs6.default.writeFileSync(dest, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    if (process.platform !== "win32" && /(^|\/)(chrome|chrome_crashpad_handler|chrome_sandbox|chrome-wrapper)$/.test(rel)) {
      try {
        import_node_fs6.default.chmodSync(dest, 493);
      } catch {
      }
    }
  }
  safeLog(logger, "info", "browser_zip_extracted", "浏览器依赖已解压", { files: names.length, bytes: total });
  return { files: names.length, bytes: total };
}
function downloadFile(url, dest, { timeoutMs = 18e4, maxRedirects = 5, headers = {}, logger = null, onProgress = null } = {}) {
  return new Promise((resolve, reject) => {
    let redirects = 0;
    let settled = false;
    const finish = (err2, value) => {
      if (settled) return;
      settled = true;
      err2 ? reject(err2) : resolve(value);
    };
    const visit = (currentUrl) => {
      let parsed;
      try {
        parsed = new URL(currentUrl);
      } catch {
        return finish(new Error(`下载地址无效: ${currentUrl}`));
      }
      if (!["https:", "http:"].includes(parsed.protocol)) return finish(new Error("仅支持 http/https 下载"));
      const mod = parsed.protocol === "https:" ? import_node_https.default : import_node_http.default;
      const req = mod.get(parsed, { headers: { "user-agent": "FTS-Queue-Bot-browser-installer", ...headers } }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          if (++redirects > maxRedirects) return finish(new Error("下载重定向次数过多"));
          let next;
          try {
            next = new URL(res.headers.location, parsed).toString();
          } catch {
            return finish(new Error("下载重定向地址无效"));
          }
          return visit(next);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return finish(new Error(`下载失败 HTTP ${res.statusCode}`));
        }
        ensureDir(import_node_path5.default.dirname(dest));
        const tmp = `${dest}.part`;
        const out = import_node_fs6.default.createWriteStream(tmp);
        let bytes = 0;
        let lastReport = Date.now();
        res.on("data", (chunk) => {
          bytes += chunk.length;
          if (onProgress && Date.now() - lastReport > 5e3) {
            lastReport = Date.now();
            try {
              onProgress(bytes);
            } catch {
            }
          }
        });
        res.on("error", (err2) => {
          try {
            out.destroy();
          } catch {
          }
          try {
            import_node_fs6.default.rmSync(tmp, { force: true });
          } catch {
          }
          finish(err2);
        });
        out.on("error", (err2) => {
          try {
            import_node_fs6.default.rmSync(tmp, { force: true });
          } catch {
          }
          finish(err2);
        });
        out.on("finish", () => {
          try {
            import_node_fs6.default.renameSync(tmp, dest);
          } catch (err2) {
            return finish(err2);
          }
          safeLog(logger, "info", "browser_download_complete", `浏览器压缩包下载完成（${(bytes / 1048576).toFixed(1)} MB）`);
          finish(null, { bytes, path: dest });
        });
        res.pipe(out);
      });
      req.setTimeout(timeoutMs, () => req.destroy(new Error("浏览器下载超时")));
      req.on("error", (err2) => finish(err2));
    };
    try {
      visit(url);
    } catch (err2) {
      finish(err2);
    }
  });
}
async function getChromeForTestingInfo({ platformName = process.platform, arch = process.arch, fetchImpl = fetch, timeoutMs = 3e4 } = {}) {
  const platformKey = platformName === "win32" || platformName === "windows" ? "win64" : platformName === "linux" ? "linux64" : null;
  if (!platformKey) throw new Error(`当前平台不支持自动下载 Chrome for Testing: ${platformName}`);
  if (arch !== "x64") throw new Error(`当前 CPU 架构不支持自动下载 Chrome for Testing: ${arch}（可手动设置 BROWSER_PATH）`);
  const res = await fetchImpl(CFT_JSON_URL, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`获取 Chrome for Testing 版本失败 HTTP ${res.status}`);
  const data = await res.json();
  const version = data?.channels?.Stable?.version;
  const entry = (data?.channels?.Stable?.downloads?.chrome || []).find((d) => d.platform === platformKey);
  if (!version || !entry?.url) throw new Error(`Chrome for Testing 元数据缺少 ${platformKey} 下载地址`);
  return { version, platformKey, url: entry.url };
}
async function downloadChromeForTesting({ cacheDir, platformName = process.platform, arch = process.arch, logger = null, fetchImpl = fetch, downloadImpl = downloadFile } = {}) {
  const info = await getChromeForTestingInfo({ platformName, arch, fetchImpl });
  const targetDir = import_node_path5.default.join(cacheDir, info.version, info.platformKey);
  const existing = exeFromExtractDir(targetDir, info.platformKey);
  if (existing) return { exe: existing, version: info.version, source: "managed-cache", browser: "Chrome for Testing" };
  safeLog(logger, "info", "browser_install_start", `未找到可用浏览器，自动下载 Chrome for Testing ${info.version}（${info.platformKey}）到脚本目录 browser-cache，约 150–200 MB，请稍候…`);
  const zipPath = import_node_path5.default.join(cacheDir, info.version, `chrome-${info.platformKey}.zip`);
  ensureDir(import_node_path5.default.dirname(zipPath));
  await downloadImpl(info.url, zipPath, { logger });
  const zip = import_node_fs6.default.readFileSync(zipPath);
  if (zip.length < 1024 * 1024) throw new Error("下载的浏览器压缩包异常偏小，已拒绝解压");
  extractZipBuffer(zip, targetDir, logger);
  const exe = exeFromExtractDir(targetDir, info.platformKey);
  if (!exe) throw new Error("浏览器压缩包解压后未找到可执行文件");
  try {
    import_node_fs6.default.rmSync(zipPath, { force: true });
  } catch {
  }
  const meta = { exe, version: info.version, browser: "Chrome for Testing", platform: info.platformKey, installedAt: (/* @__PURE__ */ new Date()).toISOString() };
  ensureDir(cacheDir);
  import_node_fs6.default.writeFileSync(import_node_path5.default.join(cacheDir, "current.json"), JSON.stringify(meta, null, 2));
  safeLog(logger, "info", "browser_install_complete", `Chrome for Testing ${info.version} 已安装到脚本目录 browser-cache`);
  return { ...meta, source: "auto-installed" };
}
function findPkg() {
  const candidates = ["pkg", "/data/data/com.termux/files/usr/bin/pkg"];
  for (const c of candidates) {
    if (c === "pkg") continue;
    if (fileExists(c)) return c;
  }
  return process.env.PREFIX && fileExists(import_node_path5.default.join(process.env.PREFIX, "bin", "pkg")) ? import_node_path5.default.join(process.env.PREFIX, "bin", "pkg") : null;
}
function installTermuxChromium({ logger = null } = {}) {
  const pkg = findPkg();
  if (!pkg) return { ok: false, reason: "未找到 pkg 命令（请在 Termux 中手动执行: pkg install chromium）" };
  safeLog(logger, "info", "browser_termux_install", "Termux 未找到 Chromium，尝试 pkg install -y chromium（可能需要几分钟）…");
  try {
    const r = (0, import_node_child_process3.spawnSync)(pkg, ["install", "-y", "chromium"], { timeout: 3e5, encoding: "utf8", env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" } });
    if (r.status !== 0) return { ok: false, reason: `pkg install chromium 失败（exit ${r.status}）` };
    return { ok: true };
  } catch (err2) {
    return { ok: false, reason: `自动安装 Termux Chromium 失败: ${err2.message}` };
  }
}
async function ensureManagedBrowser({
  root,
  explicitPath = null,
  autoInstall = true,
  platform = detectPlatform(),
  env = process.env,
  preferExtension = false,
  logger = null,
  fetchImpl = fetch,
  downloadImpl = downloadFile,
  cacheDir = null
} = {}) {
  const found = resolveSystemBrowser({ explicitPath, platform, env, preferExtension, logger });
  if (found) return { path: found.exe, source: found.source };
  const cache = import_node_path5.default.resolve(cacheDir || import_node_path5.default.join(root || process.cwd(), "browser-cache"));
  const meta = readCacheMeta(cache);
  if (meta) return { path: meta.exe, source: "managed-cache", version: meta.version };
  if (!autoInstall) return { path: null, reason: "未找到可用浏览器，且 BROWSER_AUTO_INSTALL 已关闭" };
  if (platform.isTermux) {
    const r = installTermuxChromium({ logger });
    if (r.ok) {
      const found2 = resolveSystemBrowser({ explicitPath, platform, env, preferExtension, logger });
      if (found2) return { path: found2.exe, source: "termux-pkg" };
    }
    return { path: null, reason: r.reason || "Termux Chromium 安装后仍未找到浏览器" };
  }
  try {
    const r = await downloadChromeForTesting({ cacheDir: cache, platformName: platform.isWindows ? "windows" : "linux", arch: platform.arch || process.arch, logger, fetchImpl, downloadImpl });
    return { path: r.exe, source: r.source, version: r.version };
  } catch (err2) {
    return { path: null, reason: `自动下载浏览器失败: ${err2.message}` };
  }
}

// src/v9/ops/index.mjs
var ops_exports = {};
__export(ops_exports, {
  AffinityScheduler: () => AffinityScheduler,
  BanAttributor: () => BanAttributor,
  CAPACITY_POLICIES: () => CAPACITY_POLICIES,
  CST_OFFSET_MS: () => CST_OFFSET_MS,
  DAY_MS: () => DAY_MS,
  DEFAULT_NATIVE_GAS_LIMIT: () => DEFAULT_NATIVE_GAS_LIMIT,
  DEFAULT_PROXY_BAN_COOLDOWN_MS: () => DEFAULT_PROXY_BAN_COOLDOWN_MS,
  DEFAULT_PROXY_CAPACITY: () => DEFAULT_PROXY_CAPACITY,
  DEFAULT_PROXY_COOLDOWN_MS: () => DEFAULT_PROXY_COOLDOWN_MS,
  DEFAULT_PROXY_WINDOW_MS: () => DEFAULT_PROXY_WINDOW_MS,
  DEFAULT_SWEEP_TOKENS: () => DEFAULT_SWEEP_TOKENS,
  DEFAULT_TOKEN_GAS_LIMIT: () => DEFAULT_TOKEN_GAS_LIMIT,
  GWEI: () => GWEI,
  GasLedger: () => GasLedger,
  IP_ROTATE_MODES: () => IP_ROTATE_MODES,
  IpRotationTracker: () => IpRotationTracker,
  MINER_RELEASE_DAYS: () => MINER_RELEASE_DAYS,
  OUTCOME: () => OUTCOME,
  PROXY_DEFAULT_PORTS: () => PROXY_DEFAULT_PORTS2,
  PROXY_PROTOCOLS: () => PROXY_PROTOCOLS,
  PROXY_TYPES: () => PROXY_TYPES,
  PendingTxRegistry: () => PendingTxRegistry,
  ProxyPool: () => ProxyPool,
  SILENT_KINDS: () => SILENT_KINDS,
  SilentFailureTracker: () => SilentFailureTracker,
  _splitHostPort: () => splitHostPort,
  blocksFunding: () => blocksFunding,
  buildFstarWithdrawMins: () => buildFstarWithdrawMins,
  buildV9WithdrawMins: () => buildV9WithdrawMins,
  canDeleteWallet: () => canDeleteWallet,
  clampGasPrice: () => clampGasPrice,
  classifyPermitError: () => classifyPermitError,
  classifyPermitOutcome: () => classifyPermitOutcome,
  classifyRpcOutcome: () => classifyRpcOutcome,
  clearDailyLimitFields: () => clearDailyLimitFields,
  clearDailyLimitPatch: () => clearDailyLimitPatch,
  computeEip1559Fees: () => computeEip1559Fees,
  computeGasLimit: () => computeGasLimit,
  computeLegacyGasPrice: () => computeLegacyGasPrice,
  createProxyFetch: () => createProxyFetch,
  crossCheckRead: () => crossCheckRead,
  cstDayKey: () => cstDayKey,
  cstDayNumber: () => cstDayNumber,
  cstHHMM: () => cstHHMM,
  cstNextMidnightMs: () => cstNextMidnightMs,
  dailyLimitPatch: () => dailyLimitPatch,
  dayKeyCn: () => dayKeyCn,
  defaultEqual: () => defaultEqual,
  describeVerdict: () => describeVerdict,
  evaluateCapacity: () => evaluateCapacity,
  evaluateGasAlert: () => evaluateGasAlert,
  findMissedSweeps: () => findMissedSweeps,
  formatCapacityAlert: () => formatCapacityAlert,
  fromWei: () => fromWei,
  fundSuccessPatch: () => fundSuccessPatch,
  hasActiveMiner: () => hasActiveMiner,
  httpConnectTunnel: () => httpConnectTunnel,
  isDailyLimitCode: () => isDailyLimitCode,
  isDailyLimitError: () => isDailyLimitError,
  isDailyLimitExpired: () => isDailyLimitExpired,
  isDailyLimitMessage: () => isDailyLimitMessage,
  isExitIpChanged: () => isExitIpChanged,
  isGameRecord: () => isGameRecord,
  isPendingSweepRecord: () => isPendingSweepRecord,
  isReserveRecord: () => isReserveRecord,
  isRosterRecord: () => isRosterRecord,
  makeReserveRecord: () => makeReserveRecord,
  maskProxyRaw: () => maskProxyRaw,
  minerProtectionUntil: () => minerProtectionUntil,
  normalizeCapacityPolicy: () => normalizeCapacityPolicy,
  normalizeDailyScope: () => normalizeDailyScope,
  normalizeFstarPosition: () => normalizeFstarPosition,
  normalizeLegacyLock: () => normalizeLegacyLock,
  normalizeLegacyMachine: () => normalizeLegacyMachine,
  normalizeProxyEntry: () => normalizeProxyEntry,
  normalizeReceipt: () => normalizeReceipt,
  normalizeRotateMode: () => normalizeRotateMode,
  normalizeRpcNode: () => normalizeRpcNode,
  normalizeV9Position: () => normalizeV9Position,
  openTunnelThroughProxy: () => openTunnelThroughProxy,
  parseDailyScopes: () => parseDailyScopes,
  parseExitIpResponse: () => parseExitIpResponse,
  parseProxyEndpoint: () => parseProxyEndpoint,
  parseTimeMs: () => parseTimeMs,
  pendingSweepPatch: () => pendingSweepPatch,
  planIpRotation: () => planIpRotation,
  planMinerWithdraw: () => planMinerWithdraw,
  planNativeStep: () => planNativeStep,
  planReserveTopUp: () => planReserveTopUp,
  planWalletSweep: () => planWalletSweep,
  positionStatus: () => positionStatus,
  probeProxyTunnel: () => probeProxyTunnel,
  proxyIdFor: () => proxyIdFor,
  reconcilePendingTx: () => reconcilePendingTx,
  releaseEndMs: () => releaseEndMs,
  requestViaProxy: () => requestViaProxy,
  reserveCount: () => reserveCount,
  rosterCount: () => rosterCount,
  runWalletSweep: () => runWalletSweep,
  socks4Connect: () => socks4Connect,
  socks5Connect: () => socks5Connect,
  startLocalRelay: () => startLocalRelay,
  summarizeMinerScan: () => summarizeMinerScan,
  sweepSafety: () => sweepSafety,
  sweepSuccessPatch: () => sweepSuccessPatch,
  toWei: () => toWei,
  txGasWei: () => txGasWei,
  verdictKey: () => verdictKey,
  verifyReceipt: () => verifyReceipt,
  verifyTransaction: () => verifyTransaction
});

// src/v9/ops/proxy-pool.mjs
var import_node_crypto4 = __toESM(require("node:crypto"), 1);
var DEFAULT_PROXY_CAPACITY = 6;
var DEFAULT_PROXY_WINDOW_MS = 10 * 60 * 1e3;
var DEFAULT_PROXY_COOLDOWN_MS = 5 * 60 * 1e3;
var DEFAULT_PROXY_BAN_COOLDOWN_MS = 60 * 60 * 1e3;
var PROXY_TYPES = Object.freeze(["residential", "datacenter", "mobile", "unknown"]);
function maskProxyRaw(raw) {
  const s = String(raw || "").trim();
  try {
    const u = new URL(s);
    const host = u.hostname + (u.port ? ":" + u.port : "");
    return `${u.protocol}//${u.username || u.password ? "***@" : ""}${host}`;
  } catch {
    return s.replace(/\/\/[^/@]*@/, "//***@").slice(0, 80);
  }
}
function normalizeType(t) {
  const s = String(t || "").trim().toLowerCase();
  if (s === "residential" || s === "res" || s === "住宅") return "residential";
  if (s === "datacenter" || s === "dc" || s === "idc" || s === "机房") return "datacenter";
  if (s === "mobile" || s === "mobile4g" || s === "移动") return "mobile";
  return "unknown";
}
function proxyIdFor(rawUrl) {
  let parsed;
  try {
    parsed = parseProxyUrl(String(rawUrl));
  } catch {
    return null;
  }
  return "px_" + import_node_crypto4.default.createHash("sha256").update(`${parsed.protocol}|${parsed.host}|${parsed.port}`).digest("hex").slice(0, 10);
}
function normalizeProxyEntry(entry) {
  if (entry === null || entry === void 0) return null;
  const isObj = typeof entry === "object";
  const raw = isObj ? entry.url || entry.proxy || entry.server : entry;
  if (!raw || !String(raw).trim()) return null;
  let p;
  try {
    p = parseProxyUrl(String(raw).trim());
  } catch (e) {
    return { error: e.code || "PROXY_URL_INVALID", label: maskProxyRaw(raw), type: isObj ? normalizeType(entry.type) : "unknown", region: null };
  }
  const type = normalizeType(isObj ? entry.type : "");
  const regionRaw = isObj ? entry.region || entry.geo || "" : "";
  const region = String(regionRaw || "").trim().toLowerCase() || null;
  const rpcNodes = isObj && Array.isArray(entry.rpcNodes) ? entry.rpcNodes.map(String).filter(Boolean) : null;
  let q = null;
  try {
    q = new URL(String(raw).trim()).searchParams;
  } catch {
    q = null;
  }
  const pick2 = (a, b) => a !== void 0 && a !== null && a !== "" ? a : b;
  const timeoutRaw = isObj ? pick2(pick2(entry.timeoutMs, entry.timeout), q && pick2(q.get("timeoutMs"), q.get("timeout"))) : q && pick2(q.get("timeoutMs"), q.get("timeout"));
  const timeoutNum = Number(timeoutRaw);
  const timeoutMs = Number.isFinite(timeoutNum) && timeoutNum > 0 ? Math.floor(timeoutNum) : null;
  const boolRaw = isObj ? pick2(pick2(entry.tlsInsecure, entry.insecure), q && pick2(q.get("tlsInsecure"), q.get("insecure"))) : q && pick2(q.get("tlsInsecure"), q.get("insecure"));
  const tlsInsecure = ["1", "true", "yes", "on"].includes(String(boolRaw || "").trim().toLowerCase());
  const sni = isObj && entry.sni ? String(entry.sni) : q && q.get("sni") || null;
  const rotateRaw = isObj ? pick2(entry.rotateUrl, entry.rotateURL || entry.rotate) : null;
  const rotateUrl = rotateRaw ? String(rotateRaw).trim() : null;
  const rotateDelayNum = Number(isObj ? pick2(entry.rotateDelayMs, q && q.get("rotateDelayMs")) : q && q.get("rotateDelayMs"));
  const rotateDelayMs = Number.isFinite(rotateDelayNum) && rotateDelayNum >= 0 ? Math.floor(rotateDelayNum) : null;
  return {
    id: proxyIdFor(raw),
    url: String(raw).trim(),
    protocol: p.protocol,
    host: p.host,
    port: p.port,
    username: p.username,
    password: p.password,
    hasCredentials: p.hasCredentials,
    label: `${p.protocol}://${p.host}:${p.port}`,
    type,
    region,
    rpcNodes,
    name: isObj && entry.name ? String(entry.name).slice(0, 40) : null,
    timeoutMs,
    tlsInsecure,
    sni,
    rotateUrl,
    rotateDelayMs
  };
}
var ProxyPool = class {
  /**
   * @param {object} opts
   * @param {number} [opts.capacity=6]   per-proxy safe permit capacity in one sliding window (C)
   * @param {number} [opts.windowMs]     sliding window length
   * @param {number} [opts.cooldownMs]   cooldown after CAPTCHA / failure threshold
   * @param {number} [opts.banCooldownMs] cooldown after an IP-ban verdict
   * @param {number} [opts.maxFailures=3] consecutive transport failures before auto cooldown
   * @param {Function} [opts.now]
   */
  constructor({
    capacity = DEFAULT_PROXY_CAPACITY,
    windowMs = DEFAULT_PROXY_WINDOW_MS,
    cooldownMs = DEFAULT_PROXY_COOLDOWN_MS,
    banCooldownMs = DEFAULT_PROXY_BAN_COOLDOWN_MS,
    maxFailures = 3,
    now = () => Date.now()
  } = {}) {
    this.capacity = Math.max(1, Math.floor(Number(capacity) || DEFAULT_PROXY_CAPACITY));
    this.windowMs = Math.max(1e3, Number(windowMs) || DEFAULT_PROXY_WINDOW_MS);
    this.cooldownMs = Math.max(0, Number(cooldownMs) || 0);
    this.banCooldownMs = Math.max(0, Number(banCooldownMs) || 0);
    this.maxFailures = Math.max(1, Math.floor(Number(maxFailures) || 3));
    this.now = typeof now === "function" ? now : () => Date.now();
    this.proxies = /* @__PURE__ */ new Map();
    this.invalid = [];
  }
  add(entry) {
    const norm = normalizeProxyEntry(entry);
    if (!norm) return null;
    if (norm.error) {
      this.invalid.push({ label: norm.label, error: norm.error });
      return null;
    }
    const existing = this.proxies.get(norm.id);
    if (existing) {
      existing.type = norm.type;
      existing.region = norm.region;
      existing.label = norm.label;
      existing.rpcNodes = norm.rpcNodes;
      existing.name = norm.name;
      existing.rotateUrl = norm.rotateUrl;
      existing.rotateDelayMs = norm.rotateDelayMs;
      existing.timeoutMs = norm.timeoutMs;
      existing.tlsInsecure = norm.tlsInsecure;
      existing.sni = norm.sni;
      return existing;
    }
    const state = {
      ...norm,
      addedAt: this.now(),
      failures: 0,
      successes: 0,
      latencyMs: 0,
      windowPermits: [],
      captchaEvents: [],
      cooldownUntil: 0,
      banned: false,
      bannedAt: 0,
      banReason: null,
      captchaCount: 0,
      permitCount: 0,
      lastError: null,
      exitIp: null,
      lastExitIp: null,
      lastRotatedAt: 0,
      rotations: 0
    };
    this.proxies.set(norm.id, state);
    return state;
  }
  addMany(entries) {
    for (const e of entries || []) this.add(e);
    return this;
  }
  get(id) {
    return this.proxies.get(id) || null;
  }
  has(id) {
    return this.proxies.has(id);
  }
  list() {
    return [...this.proxies.values()];
  }
  get size() {
    return this.proxies.size;
  }
  _prune(p, now) {
    if (p.windowPermits.length && now - p.windowPermits[0] >= this.windowMs) {
      p.windowPermits = p.windowPermits.filter((t) => now - t < this.windowMs);
    }
    if (p.captchaEvents.length && now - p.captchaEvents[0] >= this.windowMs) {
      p.captchaEvents = p.captchaEvents.filter((t) => now - t < this.windowMs);
    }
  }
  permitsInWindow(id, now = this.now()) {
    const p = this.get(id);
    if (!p) return 0;
    this._prune(p, now);
    return p.windowPermits.length;
  }
  remaining(id, now = this.now()) {
    return Math.max(0, this.capacity - this.permitsInWindow(id, now));
  }
  /**
   * v1.13.0: 封禁不是永久 —— 达到 banCooldownMs 后自动解封(住宅/轮换代理的出口 IP 可能已变)。
   * 解封后首个请求若仍被封会立即再次 markBanned(新的冷却窗口)。
   */
  _maybeUnban(p, now) {
    if (p.banned && p.bannedAt && this.banCooldownMs > 0 && now - p.bannedAt >= this.banCooldownMs) {
      p.banned = false;
      p.bannedAt = 0;
      p.banReason = null;
      p.cooldownUntil = 0;
      p.failures = 0;
      return true;
    }
    return false;
  }
  /** usable = not banned, cooldown over, and window still has permit capacity. */
  isUsable(id, now = this.now()) {
    const p = this.get(id);
    if (!p) return false;
    this._maybeUnban(p, now);
    if (p.banned) return false;
    if (p.cooldownUntil > now) return false;
    return this.permitsInWindow(id, now) < this.capacity;
  }
  /** Usable and not at capacity (alias used by callers that check "can accept permits"). */
  canAccept(id, now = this.now()) {
    return this.isUsable(id, now);
  }
  usableIds(now = this.now()) {
    return this.list().filter((p) => this.isUsable(p.id, now)).map((p) => p.id);
  }
  /** Reserve one permit slot in this proxy's sliding window. False = must queue/rotate. */
  tryAcquirePermit(id, now = this.now()) {
    const p = this.get(id);
    if (!p) return false;
    this._maybeUnban(p, now);
    if (p.banned) return false;
    if (p.cooldownUntil > now) return false;
    this._prune(p, now);
    if (p.windowPermits.length >= this.capacity) return false;
    p.windowPermits.push(now);
    p.permitCount++;
    return true;
  }
  onSuccess(id, { latencyMs = null } = {}) {
    const p = this.get(id);
    if (!p) return;
    p.successes++;
    p.failures = 0;
    p.lastError = null;
    if (latencyMs !== null && Number.isFinite(Number(latencyMs))) {
      p.latencyMs = Math.round(p.latencyMs ? p.latencyMs * 0.7 + Number(latencyMs) * 0.3 : Number(latencyMs));
    }
  }
  onFailure(id, kind = "failure") {
    const p = this.get(id);
    if (!p) return null;
    p.failures++;
    p.lastError = String(kind).slice(0, 120);
    if (p.failures >= this.maxFailures) {
      p.cooldownUntil = Math.max(p.cooldownUntil, this.now() + this.cooldownMs);
    }
    return p.cooldownUntil;
  }
  /** CAPTCHA_REQUIRED is an IP-level rate signal → cool the proxy down, never the wallet. */
  onCaptcha(id, { cooldownMs = this.cooldownMs } = {}) {
    const p = this.get(id);
    if (!p) return 0;
    const now = this.now();
    p.captchaEvents.push(now);
    p.captchaCount++;
    p.cooldownUntil = Math.max(p.cooldownUntil, now + Math.max(0, Number(cooldownMs) || 0));
    return p.cooldownUntil;
  }
  markCooldown(id, ms = this.cooldownMs) {
    const p = this.get(id);
    if (!p) return 0;
    p.cooldownUntil = Math.max(p.cooldownUntil, this.now() + Math.max(0, Number(ms) || 0));
    return p.cooldownUntil;
  }
  markBanned(id, reason = "ip-ban") {
    const p = this.get(id);
    if (!p) return null;
    const now = this.now();
    p.banned = true;
    p.bannedAt = now;
    p.banReason = String(reason || "ip-ban").slice(0, 200);
    p.cooldownUntil = Math.max(p.cooldownUntil, now + this.banCooldownMs);
    return p;
  }
  unban(id) {
    const p = this.get(id);
    if (!p) return null;
    p.banned = false;
    p.bannedAt = 0;
    p.banReason = null;
    p.cooldownUntil = 0;
    p.failures = 0;
    return p;
  }
  /** v1.14.0: 记录代理体检延迟（ms），供亲和调度按速度优先排序。 */
  setLatency(id, latencyMs) {
    const p = this.get(id);
    if (!p) return null;
    const v = Number(latencyMs);
    if (Number.isFinite(v) && v >= 0) p.latencyMs = Math.floor(v);
    return p;
  }
  /** v1.14.0: 记录经代理探测到的出口 IP。 */
  setExitIp(id, ip) {
    const p = this.get(id);
    if (!p) return null;
    const s = String(ip || "").trim();
    if (!s) return p;
    if (p.exitIp && p.exitIp !== s) p.lastExitIp = p.exitIp;
    p.exitIp = s;
    return p;
  }
  /** v1.14.0: 同代理换 IP 成功（新出口 IP 已验证）→ 清 ban/冷却并记录历史，可立即恢复使用。 */
  markRotated(id, { exitIp = null, now = this.now() } = {}) {
    const p = this.get(id);
    if (!p) return null;
    const prev = p.exitIp;
    p.rotations = (p.rotations || 0) + 1;
    p.lastRotatedAt = now;
    if (exitIp) {
      p.lastExitIp = prev && prev !== exitIp ? prev : p.lastExitIp;
      p.exitIp = String(exitIp);
    } else if (prev) {
      p.lastExitIp = prev;
    }
    p.banned = false;
    p.bannedAt = 0;
    p.banReason = null;
    p.cooldownUntil = 0;
    p.failures = 0;
    p.lastError = null;
    p.windowPermits = [];
    p.captchaEvents = [];
    return p;
  }
  /** Credential-free snapshot for logs / UI / alerts. */
  snapshot(now = this.now()) {
    const proxies = this.list().map((p) => {
      this._prune(p, now);
      this._maybeUnban(p, now);
      return {
        id: p.id,
        label: p.label,
        type: p.type,
        region: p.region,
        usable: this.isUsable(p.id, now),
        banned: p.banned,
        banReason: p.banReason,
        bannedAt: p.bannedAt || null,
        cooldownUntil: p.cooldownUntil > now ? p.cooldownUntil : 0,
        inWindow: p.windowPermits.length,
        remaining: Math.max(0, this.capacity - p.windowPermits.length),
        latencyMs: p.latencyMs,
        failures: p.failures,
        successes: p.successes,
        captchaCount: p.captchaCount,
        permitCount: p.permitCount,
        exitIp: p.exitIp || null,
        lastExitIp: p.lastExitIp || null,
        hasRotateUrl: Boolean(p.rotateUrl),
        rotations: p.rotations || 0,
        lastRotatedAt: p.lastRotatedAt || 0
      };
    });
    return {
      capacity: this.capacity,
      windowMs: this.windowMs,
      total: proxies.length,
      usable: proxies.filter((x) => x.usable).length,
      banned: proxies.filter((x) => x.banned).length,
      proxies,
      invalid: this.invalid.slice()
    };
  }
};

// src/v9/ops/capacity.mjs
var CAPACITY_POLICIES = Object.freeze(["warn", "throttle", "block"]);
function normalizeCapacityPolicy(policy) {
  const s = String(policy || "").trim().toLowerCase();
  return CAPACITY_POLICIES.includes(s) ? s : "warn";
}
function countUsableProxies(proxies) {
  if (proxies === null || proxies === void 0) return 0;
  if (typeof proxies === "number") return Math.max(0, Math.floor(proxies));
  if (!Array.isArray(proxies)) return 0;
  return proxies.filter((p) => p === true || p && p.usable !== false && p.usable !== 0 && !p.banned).length;
}
function evaluateCapacity({ wallets = 0, proxies = [], capacity = 6, policy = "warn", windowDemand = 0 } = {}) {
  const C = Math.max(1, Math.floor(Number(capacity) || 6));
  const P = countUsableProxies(proxies);
  const W = Math.max(0, Math.floor(Number(wallets) || 0));
  const demand = Math.max(0, Math.ceil(Number(windowDemand) || 0));
  const pol = normalizeCapacityPolicy(policy);
  const totalCapacity = P * C;
  const neededProxies = W > 0 ? Math.ceil(W / C) : 0;
  const neededForDemand = demand > 0 ? Math.ceil(demand / C) : 0;
  const gapProxies = Math.max(0, neededProxies - P);
  const gapSlots = Math.max(0, W - totalCapacity);
  const demandGap = Math.max(0, demand - totalCapacity);
  const insufficient = gapSlots > 0 || demandGap > 0;
  let severity = "ok";
  if (insufficient) {
    if (P === 0) severity = "critical";
    else if (gapSlots >= W || gapProxies >= Math.max(1, Math.ceil(neededProxies / 2)) || demandGap >= Math.max(1, C)) severity = "high";
    else severity = "medium";
  }
  let action = "none";
  if (insufficient) action = pol === "block" ? "block" : pol === "throttle" ? "throttle" : "warn";
  const suggestAddProxies = Math.max(gapProxies, demandGap > 0 ? neededForDemand - P : 0);
  const activeLimit = Math.min(W, totalCapacity);
  const queued = Math.max(0, W - activeLimit);
  const suggestReduceWallets = gapSlots;
  let message;
  if (!insufficient) {
    message = `资源充足: 可用代理 P=${P}, 活跃钱包 W=${W}, 每代理安全容量 C=${C} -> 承载 ${totalCapacity} >= ${W}`;
  } else {
    const risk = action === "throttle" ? `已按策略自动排队节流: 仅放行 ${activeLimit} 个钱包, 其余 ${queued} 个排队等待, 不会在同一 IP 超额发证` : action === "block" ? "按策略阻止启动，等待确认 (CAPACITY_ACK=true 可确认继续)" : `继续运行将导致排队/冷却/CAPTCHA 风险上升 (调度器仍按每代理容量 C 排队, 不会在同一 IP 超额发证)`;
    message = `资源不足: 可用代理 P=${P}, 活跃钱包 W=${W}, 每代理安全容量 C=${C} -> 承载上限 ${totalCapacity} < 需求 ${Math.max(W, demand)}; 缺口 ${Math.max(gapSlots, demandGap)} 个发证位(需再补 ${suggestAddProxies} 个代理 或 减少 ${suggestReduceWallets} 个钱包); ${risk}`;
  }
  return {
    insufficient,
    severity,
    policy: pol,
    action,
    P,
    W,
    C,
    windowDemand: demand,
    totalCapacity,
    neededProxies,
    neededForDemand,
    gapProxies,
    gapSlots,
    demandGap,
    suggestAddProxies,
    suggestReduceWallets,
    activeLimit,
    queued,
    message
  };
}
function formatCapacityAlert(ev) {
  return `[ALERT][CAPACITY] ${ev.message}`;
}

// src/v9/ops/attribution.mjs
var OUTCOME = Object.freeze({
  SUCCESS: "success",
  NGINX_403: "nginx403",
  CAPTCHA_REQUIRED: "captcha_required",
  CAPTCHA_FAILED: "captcha_failed",
  RATE_LIMITED: "rate_limited",
  // v1.13.0: HTTP 429 / 限流 → IP 级信号(冷却代理)，不是钱包证据
  APP_ERROR: "app_error",
  // 应用层拒绝(未知/拒绝类 code)：候选证据，需隔离验证才定罪
  WALLET_REJECTED: "wallet_rejected",
  // 明确的"钱包被拒"类 code(目前仅合成夹具/未来线上核实后加入)
  REVERT_WALLET: "revert_wallet",
  // 链上钱包级 revert(调用方归类后传入)
  BUSINESS: "business",
  // v1.13.0: 正常业务/竞态结果(轮次变化、许可过期、房间无效、已入场…) —— 永远不是封禁证据
  NETWORK: "network",
  TRANSIENT: "transient"
});
var CAPTCHA_KINDS = /* @__PURE__ */ new Set([OUTCOME.CAPTCHA_REQUIRED, OUTCOME.CAPTCHA_FAILED]);
var WALLET_EVIDENCE_KINDS = /* @__PURE__ */ new Set([OUTCOME.APP_ERROR, OUTCOME.WALLET_REJECTED, OUTCOME.REVERT_WALLET]);
var IP_FAIL_KINDS = /* @__PURE__ */ new Set([OUTCOME.NGINX_403, OUTCOME.CAPTCHA_REQUIRED, OUTCOME.CAPTCHA_FAILED, OUTCOME.RATE_LIMITED, OUTCOME.APP_ERROR, OUTCOME.WALLET_REJECTED]);
var CAPTCHA_ERR_CODES = /* @__PURE__ */ new Set([
  "CAPTCHA_REQUIRED",
  "CAPTCHA_FAILED",
  "CAPTCHA_PAUSED",
  "CAPTCHA_STRATEGY_DISABLED",
  "CAPTCHA_SOLVER_UNAVAILABLE",
  "MANUAL_UNAVAILABLE",
  "CAPTCHA_MAX_ATTEMPTS"
]);
var TRANSIENT_ERR_CODES = /* @__PURE__ */ new Set(["PERMIT_NETWORK_ERROR", "PAGE_FETCH_FAILED", "PROXY_NETWORK_ERROR", "PROXY_UNAVAILABLE", "TIMEOUT"]);
var RATE_LIMIT_ERR_CODES = /* @__PURE__ */ new Set(["RATE_LIMITED", "RATE_LIMIT", "TOO_MANY_REQUESTS", "RATE_LIMIT_EXCEEDED"]);
var BUSINESS_CODES = /* @__PURE__ */ new Set([
  "BAD_ROOM",
  "ROOM_INVALID",
  "ROOM_NOT_FOUND",
  "ROOM_FULL",
  "ROOM_CLOSED",
  "ROOM_DISABLED",
  "ROUND_CHANGED",
  "ROUND_MISMATCH",
  "ROUND_CLOSED",
  "ROUND_ENDED",
  "ROUND_NOT_OPEN",
  "ROUND_AWAITING_VRF",
  "INVALID_ROUND",
  "DAILY_LIMIT",
  "DAILY_ROUND_LIMIT",
  "DAILY_LIMIT_REACHED",
  "LIMIT_REACHED",
  "ALREADY_JOINED",
  "ALREADY_ENTERED",
  "ALREADY_PLAYED",
  "NOT_OPEN",
  "NOT_STARTED",
  "NOT_ELIGIBLE_ROUND",
  // 本地 validatePermit / 登录竞态 / 配置类(FatrisError)
  "PERMIT_ROUND_MISMATCH",
  "PERMIT_EXPIRED",
  "PERMIT_INVALID",
  "PERMIT_BINDING_MISMATCH",
  "CHALLENGE_EXPIRED",
  "BAD_LOGIN_SIGNATURE",
  "INVALID_SIGNATURE",
  "CHALLENGE_RESPONSE_INVALID",
  "SESSION_EXPIRED",
  "session_expired",
  "SESSION_RESPONSE_INVALID",
  "SIGNATURE_INVALID",
  "SIGN_FAILED",
  "USER_CANCELLED",
  "WALLET_REQUIRED",
  "WALLET_ADDRESS_MISMATCH",
  "PROFILE_INVALID",
  "ROUND_REQUIRED",
  "PERMIT_RESPONSE_INVALID",
  "PERMIT_PATH_NOT_ALLOWED",
  "PERMIT_BASE_URL_REQUIRED",
  "PERMIT_TRANSPORT_REQUIRED",
  "CHALLENGE_RESPONSE_INVALID",
  // 2026-12-26 真实观测: FStar 许可 API 在 Node 最小请求头通道返回 403 {"error":"CLIENT_FORBIDDEN","message":"请通过官方 DApp 浏览器页面参与"}；
  // 受管浏览器页面上下文通道正常签发(fatris.fans/fstar/)。属「客户端通道要求」，不是钱包/IP 封禁证据 → BUSINESS。
  "CLIENT_FORBIDDEN"
]);
var WALLET_REJECT_ERR_CODES = /* @__PURE__ */ new Set(["WALLET_REJECTED", "WALLET_BANNED", "WALLET_BLOCKED", "WALLET_RESTRICTED", "WALLET_SUSPENDED", "ACCOUNT_BANNED", "ACCOUNT_SUSPENDED"]);
function classifyPermitOutcome({ status = 0, body = null, errorCode = null, networkError = false } = {}) {
  if (networkError) return { kind: OUTCOME.NETWORK, status: 0, code: null };
  const bodyIsObject = body !== null && typeof body === "object" && !Array.isArray(body);
  const code = errorCode || (bodyIsObject && typeof body.error === "string" ? body.error : null);
  if (status >= 200 && status < 300) return { kind: OUTCOME.SUCCESS, status, code: null };
  const isHtml = typeof body === "string" && /<html|<!doctype|<body|<title|nginx/i.test(body);
  if (status === 403 && (!bodyIsObject || isHtml) && !code) return { kind: OUTCOME.NGINX_403, status, code: null };
  if (code === "CAPTCHA_REQUIRED") return { kind: OUTCOME.CAPTCHA_REQUIRED, status, code };
  if (code === "CAPTCHA_FAILED") return { kind: OUTCOME.CAPTCHA_FAILED, status, code };
  if (status >= 500) return { kind: OUTCOME.TRANSIENT, status, code };
  if (status === 429 || code && RATE_LIMIT_ERR_CODES.has(code)) return { kind: OUTCOME.RATE_LIMITED, status, code };
  if (status === 403 && code && /CAPTCHA/i.test(code)) return { kind: OUTCOME.CAPTCHA_REQUIRED, status, code };
  if (code && WALLET_REJECT_ERR_CODES.has(code)) return { kind: OUTCOME.WALLET_REJECTED, status, code };
  if (code && BUSINESS_CODES.has(code)) return { kind: OUTCOME.BUSINESS, status, code };
  return { kind: OUTCOME.APP_ERROR, status, code: code || null };
}
function classifyPermitError(err2) {
  if (!err2) return { kind: OUTCOME.NETWORK, status: 0, code: null };
  const code = String(err2.code || "");
  const status = Number(err2.status || 0);
  if (CAPTCHA_ERR_CODES.has(code)) return { kind: OUTCOME.CAPTCHA_REQUIRED, status: status || 403, code };
  if (TRANSIENT_ERR_CODES.has(code) || err2.code === "NETWORK_ERROR") return { kind: OUTCOME.NETWORK, status, code: code || null };
  if (/^HTTP_5\d\d$/.test(code) || status >= 500) return { kind: OUTCOME.TRANSIENT, status, code: code || null };
  if (status === 429 || RATE_LIMIT_ERR_CODES.has(code)) return { kind: OUTCOME.RATE_LIMITED, status: status || 429, code: code || null };
  if (status === 403 && /^HTTP_\d+$/.test(code)) return { kind: OUTCOME.NGINX_403, status, code: "HTTP_403" };
  if (WALLET_REJECT_ERR_CODES.has(code)) return { kind: OUTCOME.WALLET_REJECTED, status, code };
  if (BUSINESS_CODES.has(code)) return { kind: OUTCOME.BUSINESS, status, code };
  if (status === 403) return { kind: OUTCOME.APP_ERROR, status, code: code || null };
  if (status === 401 || status === 400 || status === 404 || status === 409) return { kind: OUTCOME.APP_ERROR, status, code: code || null };
  if (/^(PERMIT_|SESSION_|CHALLENGE_|SIGN|WALLET_|PAGE_|ROOM_)/.test(code) && !status) return { kind: OUTCOME.BUSINESS, status, code };
  if (/^HTTP_4\d\d$/.test(code)) return { kind: OUTCOME.APP_ERROR, status, code };
  return { kind: OUTCOME.NETWORK, status, code: code || null };
}
function uniq(arr) {
  return [...new Set(arr)];
}
function lc(s) {
  return String(s || "").toLowerCase();
}
var BanAttributor = class {
  constructor({
    windowMs = 15 * 60 * 1e3,
    minWalletsForIpBan = 2,
    minProxiesForWalletBan = 2,
    maxEvents = 4e3,
    now = () => Date.now()
  } = {}) {
    this.windowMs = Math.max(1e3, Number(windowMs) || 15 * 60 * 1e3);
    this.minWalletsForIpBan = Math.max(2, Math.floor(Number(minWalletsForIpBan) || 2));
    this.minProxiesForWalletBan = Math.max(2, Math.floor(Number(minProxiesForWalletBan) || 2));
    this.maxEvents = Math.max(100, Math.floor(Number(maxEvents) || 4e3));
    this.now = typeof now === "function" ? now : () => Date.now();
    this.events = [];
    this.evaluations = 0;
  }
  record(evt = {}) {
    const e = {
      ts: Number.isFinite(Number(evt.ts)) ? Number(evt.ts) : this.now(),
      wallet: lc(evt.wallet),
      proxyId: evt.proxyId ? String(evt.proxyId) : null,
      channel: evt.channel ? String(evt.channel) : "v9",
      kind: String(evt.kind || OUTCOME.NETWORK),
      code: evt.code ? String(evt.code).slice(0, 80) : null,
      status: Number(evt.status) || 0,
      detail: evt.detail ? String(evt.detail).slice(0, 300) : null
    };
    this.events.push(e);
    if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents);
    return e;
  }
  /** Events newer than `now - windowMs` (and never in the future beyond a small skew). */
  recent(now = this.now(), windowMs = this.windowMs) {
    return this.events.filter((e) => now - e.ts <= windowMs && e.ts <= now + 5e3);
  }
  /**
   * Run all attribution rules over the recent evidence window.
   * Returns { chained: [...], ipBans: [...], walletBans: [...], captchaCooldowns: [...], verdicts: [...] }
   */
  evaluate({ now = this.now(), windowMs = this.windowMs } = {}) {
    this.evaluations++;
    const evs = this.recent(now, windowMs);
    const ipBans = [];
    const walletBans = [];
    const captchaCooldowns = [];
    const verdicts = [];
    const seenIp = /* @__PURE__ */ new Set();
    const byProxy = /* @__PURE__ */ new Map();
    for (const e of evs) {
      if (!e.proxyId) continue;
      if (!byProxy.has(e.proxyId)) byProxy.set(e.proxyId, []);
      byProxy.get(e.proxyId).push(e);
    }
    for (const [proxyId, list] of byProxy) {
      const nginx = list.filter((e) => e.kind === OUTCOME.NGINX_403);
      if (nginx.length) {
        const v = {
          scope: "ip",
          proxyId,
          reason: "nginx403",
          confidence: "high",
          wallets: uniq(nginx.map((e) => e.wallet).filter(Boolean)),
          evidence: nginx.slice(0, 6).map((e) => ({ ts: e.ts, wallet: e.wallet, kind: e.kind, status: e.status, code: e.code })),
          decidedAt: now
        };
        ipBans.push(v);
        verdicts.push(v);
        seenIp.add(proxyId);
      }
    }
    for (const [proxyId, list] of byProxy) {
      if (seenIp.has(proxyId)) continue;
      const bad = list.filter((e) => IP_FAIL_KINDS.has(e.kind) && e.wallet);
      const badWallets = uniq(bad.map((e) => e.wallet));
      if (badWallets.length < this.minWalletsForIpBan) continue;
      const recovered = badWallets.some((w) => {
        const firstBad = Math.min(...bad.filter((e) => e.wallet === w).map((e) => e.ts));
        return evs.some((e) => e.wallet === w && e.kind === OUTCOME.SUCCESS && e.proxyId && e.proxyId !== proxyId && e.ts >= firstBad);
      });
      if (!recovered) continue;
      const v = {
        scope: "ip",
        proxyId,
        reason: "multi-wallet-failure+recovery-on-clean-proxy",
        confidence: "high",
        wallets: badWallets,
        evidence: bad.slice(0, 8).map((e) => ({ ts: e.ts, wallet: e.wallet, kind: e.kind, status: e.status, code: e.code })),
        decidedAt: now
      };
      ipBans.push(v);
      verdicts.push(v);
      seenIp.add(proxyId);
    }
    const proxiesWithSuccess = /* @__PURE__ */ new Map();
    for (const e of evs) {
      if (e.kind !== OUTCOME.SUCCESS || !e.proxyId || !e.wallet) continue;
      if (!proxiesWithSuccess.has(e.proxyId)) proxiesWithSuccess.set(e.proxyId, /* @__PURE__ */ new Set());
      proxiesWithSuccess.get(e.proxyId).add(e.wallet);
    }
    const byWallet = /* @__PURE__ */ new Map();
    for (const e of evs) {
      if (!e.wallet) continue;
      if (!byWallet.has(e.wallet)) byWallet.set(e.wallet, []);
      byWallet.get(e.wallet).push(e);
    }
    for (const [wallet, list] of byWallet) {
      const failEvs = list.filter((e) => WALLET_EVIDENCE_KINDS.has(e.kind) && e.proxyId && !seenIp.has(e.proxyId));
      if (!failEvs.length) continue;
      const firstFail = Math.min(...failEvs.map((e) => e.ts));
      if (list.some((e) => e.kind === OUTCOME.SUCCESS && e.ts >= firstFail)) continue;
      const cleanProxies = uniq(failEvs.filter((e) => {
        const winners = proxiesWithSuccess.get(e.proxyId);
        return winners && [...winners].some((w) => w !== wallet);
      }).map((e) => e.proxyId));
      if (cleanProxies.length < this.minProxiesForWalletBan) continue;
      const v = {
        scope: "wallet",
        wallet,
        reason: "rejected-on-multiple-clean-proxies-others-ok",
        confidence: "high",
        proxies: cleanProxies,
        evidence: failEvs.filter((e) => cleanProxies.includes(e.proxyId)).slice(0, 8).map((e) => ({ ts: e.ts, proxyId: e.proxyId, kind: e.kind, status: e.status, code: e.code })),
        decidedAt: now
      };
      walletBans.push(v);
      verdicts.push(v);
    }
    const rateLimitCooldowns = [];
    for (const [proxyId, list] of byProxy) {
      const caps = list.filter((e) => CAPTCHA_KINDS.has(e.kind));
      if (caps.length) {
        captchaCooldowns.push({
          scope: "captcha",
          proxyId,
          action: "cooldown_proxy",
          wallets: uniq(caps.map((e) => e.wallet).filter(Boolean)),
          count: caps.length,
          evidence: caps.slice(0, 6).map((e) => ({ ts: e.ts, wallet: e.wallet, kind: e.kind })),
          decidedAt: now
        });
      }
      const rl = list.filter((e) => e.kind === OUTCOME.RATE_LIMITED);
      if (rl.length) {
        rateLimitCooldowns.push({
          scope: "rate_limit",
          proxyId,
          action: "cooldown_proxy",
          wallets: uniq(rl.map((e) => e.wallet).filter(Boolean)),
          count: rl.length,
          evidence: rl.slice(0, 6).map((e) => ({ ts: e.ts, wallet: e.wallet, kind: e.kind, status: e.status })),
          decidedAt: now
        });
      }
    }
    const verdictKeys = verdicts.map(verdictKey);
    return { now, windowMs, ipBans, walletBans, captchaCooldowns, rateLimitCooldowns, verdicts, verdictKeys, evaluatedEvents: evs.length };
  }
};
function verdictKey(v) {
  if (!v) return "";
  if (v.scope === "ip") return `ip|${v.proxyId}|${v.reason}`;
  if (v.scope === "wallet") return `wallet|${v.wallet}|${v.reason}`;
  if (v.scope === "captcha") return `captcha|${v.proxyId}`;
  return `${v.scope}|${v.reason || ""}`;
}
function describeVerdict(v) {
  if (!v) return "";
  if (v.scope === "ip") return `IP 封禁/限频 代理=${v.proxyId} 原因=${v.reason} 置信度=${v.confidence} 涉及钱包=${(v.wallets || []).length} 证据=${JSON.stringify(v.evidence || [])}`;
  if (v.scope === "wallet") return `钱包受限 钱包=${String(v.wallet).slice(0, 10)}… 原因=${v.reason} 置信度=${v.confidence} 干净代理=${(v.proxies || []).join(",")} 证据=${JSON.stringify(v.evidence || [])}`;
  return JSON.stringify(v);
}

// src/v9/ops/affinity.mjs
var lc2 = (s) => String(s || "").toLowerCase();
function normalizeRpcNode(node, regionMap = {}) {
  if (!node) return null;
  if (typeof node === "string") return { url: node, region: regionMap[node] || null, latencyMs: Number.POSITIVE_INFINITY };
  const url = String(node.url || "");
  if (!url) return null;
  const region = node.region !== void 0 && node.region !== null && node.region !== "" ? String(node.region).trim().toLowerCase() : regionMap[url] ? String(regionMap[url]).trim().toLowerCase() : null;
  const lat = Number(node.latencyMs ?? node.latency);
  return { url, region, latencyMs: Number.isFinite(lat) && lat >= 0 ? lat : Number.POSITIVE_INFINITY };
}
var AffinityScheduler = class {
  /**
   * @param {object} opts
   * @param {import('./proxy-pool.mjs').ProxyPool} opts.pool
   * @param {Array} [opts.rpcNodes]  [{url, region?, latencyMs?}] or url strings
   * @param {object} [opts.regionRpcMap]  url -> region
   * @param {Function} [opts.now]
   */
  constructor({ pool, rpcNodes = [], regionRpcMap = {}, now = () => Date.now(), speedFirst = true } = {}) {
    if (!pool) throw new Error("AffinityScheduler 需要 ProxyPool");
    this.pool = pool;
    this.now = typeof now === "function" ? now : () => Date.now();
    this.regionRpcMap = regionRpcMap || {};
    this.nodes = rpcNodes.map((n) => normalizeRpcNode(n, this.regionRpcMap)).filter(Boolean);
    this.speedFirst = speedFirst !== false;
    this.bindings = /* @__PURE__ */ new Map();
    this.stats = { binds: 0, rebinds: 0, releases: 0, rpcAssignments: 0, rpcUnmatched: 0 };
  }
  setRpcNodes(nodes) {
    this.nodes = (nodes || []).map((n) => normalizeRpcNode(n, this.regionRpcMap)).filter(Boolean);
    return this;
  }
  /** Update latency measurements for a node (e.g. from node pool probes). */
  updateNodeLatency(url, latencyMs) {
    const n = this.nodes.find((x) => x.url === url);
    if (n && Number.isFinite(Number(latencyMs))) n.latencyMs = Number(latencyMs);
  }
  proxyOf(wallet) {
    const b = this.bindings.get(lc2(wallet));
    return b ? b.proxyId : null;
  }
  binding(wallet) {
    return this.bindings.get(lc2(wallet)) || null;
  }
  _effectiveLatency(p) {
    const lat = Number(p && p.latencyMs);
    if (Number.isFinite(lat) && lat > 0) return lat;
    return 6e4;
  }
  _candidates(exclude = []) {
    const ex = new Set((exclude || []).map(String));
    const boundCount = /* @__PURE__ */ new Map();
    for (const b of this.bindings.values()) boundCount.set(b.proxyId, (boundCount.get(b.proxyId) || 0) + 1);
    return this.pool.list().filter((p) => this.pool.isUsable(p.id) && !ex.has(p.id)).sort((a, b) => {
      if (this.speedFirst) {
        const la = this._effectiveLatency(a), lb = this._effectiveLatency(b);
        if (lb !== la) return la - lb;
        const ba2 = boundCount.get(a.id) || 0, bb2 = boundCount.get(b.id) || 0;
        if (ba2 !== bb2) return ba2 - bb2;
        const ra2 = this.pool.remaining(a.id), rb2 = this.pool.remaining(b.id);
        if (rb2 !== ra2) return rb2 - ra2;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      }
      const ra = this.pool.remaining(a.id), rb = this.pool.remaining(b.id);
      if (rb !== ra) return rb - ra;
      const ba = boundCount.get(a.id) || 0, bb = boundCount.get(b.id) || 0;
      if (ba !== bb) return ba - bb;
      if ((a.latencyMs || 0) !== (b.latencyMs || 0)) return (a.latencyMs || 0) - (b.latencyMs || 0);
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }
  /**
   * Bind (or return the sticky binding of) a wallet to a usable proxy.
   * Returns proxyId or null when no usable proxy has capacity (caller must queue).
   */
  bindWallet(wallet, { exclude = [] } = {}) {
    const w = lc2(wallet);
    const cur = this.bindings.get(w);
    if (cur && this.pool.isUsable(cur.proxyId) && !(exclude || []).map(String).includes(cur.proxyId)) {
      return cur.proxyId;
    }
    if (cur) this.bindings.delete(w);
    const cands = this._candidates(exclude);
    if (!cands.length) return null;
    const chosen = cands[0];
    this.bindings.set(w, { proxyId: chosen.id, boundAt: this.now(), boundCount: 1 });
    this.stats.binds++;
    return chosen.id;
  }
  /** Drop the current binding and pick a new proxy (excluding the given ones). */
  rebindWallet(wallet, { exclude = [] } = {}) {
    const w = lc2(wallet);
    const prev = this.bindings.get(w);
    this.bindings.delete(w);
    const next = this.bindWallet(w, { exclude });
    if (next) this.stats.rebinds++;
    return next;
  }
  releaseWallet(wallet) {
    if (this.bindings.delete(lc2(wallet))) this.stats.releases++;
  }
  /** v1.13.0: restore persisted wallet→proxy bindings (restart 后保持同一钱包同一出口，不重新洗牌). */
  restoreBindings(map) {
    let n = 0;
    for (const [w, pid] of Object.entries(map || {})) {
      if (w && pid && this.pool.has(pid)) {
        this.bindings.set(lc2(w), { proxyId: String(pid), boundAt: this.now(), boundCount: 1, restored: true });
        n++;
      }
    }
    return n;
  }
  /** v1.13.0: explicit bind (provisioning / migration). Returns true when the proxy exists. */
  forceBind(wallet, proxyId) {
    if (!wallet || !proxyId || !this.pool.has(proxyId)) return false;
    const prev = this.bindings.get(lc2(wallet));
    this.bindings.set(lc2(wallet), { proxyId, boundAt: this.now(), boundCount: prev && prev.proxyId === proxyId ? prev.boundCount || 1 : 1 });
    if (prev && prev.proxyId !== proxyId) this.stats.rebinds++;
    return true;
  }
  /** Serializable wallet→proxy map for persistence (no credentials). */
  exportBindings() {
    const out = {};
    for (const [w, b] of this.bindings) out[w] = b.proxyId;
    return out;
  }
  walletsOnProxy(proxyId) {
    const out = [];
    for (const [w, b] of this.bindings) if (b.proxyId === proxyId) out.push(w);
    return out;
  }
  /**
   * Pick the RPC node for a proxy: same-region first (lowest latency), region-neutral nodes allowed,
   * nodes explicitly labelled with a DIFFERENT region are never used. Banned proxies get no RPC.
   */
  rpcFor(proxyId) {
    const proxy = this.pool.get(proxyId);
    if (!proxy || proxy.banned) return null;
    let cands = this.nodes.filter((n) => n.region === null || proxy.region === null || n.region === proxy.region);
    if (proxy.rpcNodes && proxy.rpcNodes.length) {
      cands = cands.filter((n) => proxy.rpcNodes.includes(n.url));
    }
    if (!cands.length) {
      this.stats.rpcUnmatched++;
      return null;
    }
    if (proxy.region) {
      const sameRegion = cands.filter((n) => n.region === proxy.region);
      if (sameRegion.length) cands = sameRegion;
    }
    let best = null;
    for (const n of cands) {
      if (!best || n.latencyMs < best.latencyMs || n.latencyMs === best.latencyMs && n.url < best.url) best = n;
    }
    this.stats.rpcAssignments++;
    return best;
  }
  /** Complete context for a wallet: proxy egress + matched RPC node (null when not configured). */
  walletContext(wallet, opts = {}) {
    const proxyId = this.bindWallet(wallet, opts);
    if (!proxyId) return { wallet: lc2(wallet), proxyId: null, proxyLabel: null, proxyType: null, proxyRegion: null, rpc: null };
    const p = this.pool.get(proxyId);
    return {
      wallet: lc2(wallet),
      proxyId,
      proxyLabel: p.label,
      proxyType: p.type,
      proxyRegion: p.region,
      rpc: this.rpcFor(proxyId)
    };
  }
  snapshot() {
    return {
      bindings: [...this.bindings.entries()].map(([wallet, b]) => ({ wallet, proxyId: b.proxyId, boundAt: b.boundAt })),
      stats: { ...this.stats },
      nodes: this.nodes.map((n) => ({ url: n.url, region: n.region, latencyMs: Number.isFinite(n.latencyMs) ? n.latencyMs : null }))
    };
  }
};

// src/v9/ops/silent-failure.mjs
var SILENT_KINDS = Object.freeze({
  OK: "ok",
  EMPTY_RESULT: "empty-result",
  MALFORMED_RESULT: "malformed-result",
  RATE_LIMIT_AS_SUCCESS: "rate-limit-as-success",
  RECEIPT_MISSING: "receipt-missing",
  RECEIPT_STATUS_ZERO: "receipt-status-zero",
  NONCE_NOT_ADVANCED: "nonce-not-advanced",
  STATE_STALE: "state-stale",
  STATE_MISMATCH: "state-mismatch",
  TX_HASH_MISMATCH: "tx-hash-mismatch"
});
var RESULT_REQUIRED = /* @__PURE__ */ new Set([
  "eth_blockNumber",
  "eth_chainId",
  "eth_getBalance",
  "eth_getTransactionCount",
  "eth_getCode",
  "eth_call",
  "eth_estimateGas",
  "eth_gasPrice",
  "eth_sendRawTransaction",
  "eth_getBlockByNumber",
  "eth_getTransactionReceipt",
  "eth_getTransactionByHash",
  "eth_maxPriorityFeePerGas"
]);
var HEX_REQUIRED = /* @__PURE__ */ new Set(["eth_blockNumber", "eth_gasPrice", "eth_estimateGas", "eth_maxPriorityFeePerGas"]);
function classifyRpcOutcome({ method, result, error = null, httpStatus = 200 } = {}) {
  const m = String(method || "");
  if (error) return { silent: false, ok: false, kind: "rpc-error", detail: String(error.message || error.code || "").slice(0, 160) };
  if (httpStatus && (httpStatus < 200 || httpStatus >= 300)) return { silent: false, ok: false, kind: "http-error", detail: "HTTP " + httpStatus };
  if (result === void 0) return { silent: true, ok: false, kind: SILENT_KINDS.EMPTY_RESULT, detail: "result 缺失" };
  if (result === null) {
    if (m === "eth_getTransactionReceipt" || m === "eth_getTransactionByHash" || m === "eth_getBlockByNumber") {
      return { silent: false, ok: false, kind: "not-found", detail: "null" };
    }
    if (RESULT_REQUIRED.has(m)) return { silent: true, ok: false, kind: SILENT_KINDS.EMPTY_RESULT, detail: "result=null" };
    return { silent: false, ok: true, kind: SILENT_KINDS.OK };
  }
  if (typeof result === "string") {
    const s = result.trim();
    if (/rate.?limit|too many requests|over rate/i.test(s)) return { silent: true, ok: false, kind: SILENT_KINDS.RATE_LIMIT_AS_SUCCESS, detail: s.slice(0, 120) };
    if (s === "") return { silent: true, ok: false, kind: SILENT_KINDS.EMPTY_RESULT, detail: "empty string" };
    if (m === "eth_sendRawTransaction") {
      if (!/^0x[0-9a-fA-F]{64}$/.test(s)) return { silent: true, ok: false, kind: SILENT_KINDS.MALFORMED_RESULT, detail: "tx hash 格式异常: " + s.slice(0, 40) };
      return { silent: false, ok: true, kind: SILENT_KINDS.OK };
    }
    if (s === "0x" && (m === "eth_call" || m === "eth_blockNumber" || m === "eth_getBalance" || m === "eth_getTransactionCount" || m === "eth_getCode" || m === "eth_chainId" || m === "eth_estimateGas" || m === "eth_gasPrice")) {
      return { silent: true, ok: false, kind: SILENT_KINDS.EMPTY_RESULT, detail: "0x" };
    }
    if (HEX_REQUIRED.has(m) && !/^0x[0-9a-fA-F]+$/.test(s)) return { silent: true, ok: false, kind: SILENT_KINDS.MALFORMED_RESULT, detail: s.slice(0, 60) };
    if (m === "eth_chainId" && s === "0x0") return { silent: true, ok: false, kind: SILENT_KINDS.EMPTY_RESULT, detail: "chainId=0x0" };
    return { silent: false, ok: true, kind: SILENT_KINDS.OK };
  }
  if (typeof result === "object") {
    const msg = String(result && result.error && result.error.message || result && result.message || "");
    if (result && result.error || /rate.?limit|too many requests/i.test(msg)) {
      return { silent: true, ok: false, kind: SILENT_KINDS.RATE_LIMIT_AS_SUCCESS, detail: msg.slice(0, 120) };
    }
    return { silent: false, ok: true, kind: SILENT_KINDS.OK };
  }
  return { silent: false, ok: true, kind: SILENT_KINDS.OK };
}
var SilentFailureTracker = class {
  constructor({ threshold = 2, cooldownMs = 6e4, now = () => Date.now() } = {}) {
    this.threshold = Math.max(1, Math.floor(Number(threshold) || 2));
    this.cooldownMs = Math.max(1e3, Number(cooldownMs) || 6e4);
    this.now = typeof now === "function" ? now : () => Date.now();
    this.nodes = /* @__PURE__ */ new Map();
  }
  _rec(nodeId) {
    const id = String(nodeId || "unknown");
    if (!this.nodes.has(id)) {
      this.nodes.set(id, { nodeId: id, total: 0, streak: 0, successes: 0, cooldownUntil: 0, cooldownCount: 0, byKind: {}, last: null });
    }
    return this.nodes.get(id);
  }
  report(nodeId, kind, detail = "") {
    const rec = this._rec(nodeId);
    const now = this.now();
    rec.total++;
    rec.streak++;
    rec.byKind[kind] = (rec.byKind[kind] || 0) + 1;
    rec.last = { kind, detail: String(detail || "").slice(0, 200), at: now };
    if (rec.streak >= this.threshold) {
      rec.cooldownUntil = Math.max(rec.cooldownUntil, now + this.cooldownMs);
      rec.cooldownCount++;
      rec.streak = 0;
    }
    return rec;
  }
  success(nodeId) {
    const rec = this._rec(nodeId);
    rec.streak = 0;
    rec.successes++;
    return rec;
  }
  isCooling(nodeId) {
    const rec = this.nodes.get(String(nodeId || "unknown"));
    return Boolean(rec && rec.cooldownUntil > this.now());
  }
  cooldownLeft(nodeId) {
    const rec = this.nodes.get(String(nodeId || "unknown"));
    return rec ? Math.max(0, rec.cooldownUntil - this.now()) : 0;
  }
  score(nodeId) {
    const rec = this.nodes.get(String(nodeId || "unknown"));
    if (!rec) return 0;
    return rec.total - rec.successes * 0.1;
  }
  stats() {
    return [...this.nodes.values()].map((r) => ({ ...r, byKind: { ...r.byKind }, last: r.last ? { ...r.last } : null }));
  }
};
function defaultEqual(a, b) {
  const norm = (v) => {
    if (v === null || v === void 0) return String(v);
    if (typeof v === "bigint") return "b:" + v.toString();
    if (typeof v === "boolean" || typeof v === "number" || typeof v === "string") return typeof v + ":" + String(v);
    if (Array.isArray(v) || typeof v === "object" && typeof v.length === "number") return "[" + Array.from(v, norm).join(",") + "]";
    if (typeof v === "object") {
      try {
        return JSON.stringify(v, (k, x) => typeof x === "bigint" ? "b:" + x.toString() : x);
      } catch {
        return String(v);
      }
    }
    return String(v);
  };
  return norm(a) === norm(b);
}
async function crossCheckRead({ primary, secondary, equal = defaultEqual, label = null } = {}) {
  if (typeof primary !== "function") throw new Error("crossCheckRead 需要 primary()");
  let a;
  try {
    a = await primary();
  } catch (e) {
    return { ok: false, kind: "primary-error", label, error: String(e && e.message || e) };
  }
  if (typeof secondary !== "function") return { ok: true, value: a, crossChecked: false, label };
  let b;
  try {
    b = await secondary();
  } catch (e) {
    return { ok: true, value: a, crossChecked: false, label, secondaryError: String(e && e.message || e).slice(0, 160) };
  }
  if (!equal(a, b)) return { ok: false, kind: SILENT_KINDS.STATE_MISMATCH, label, primary: a, secondary: b };
  return { ok: true, value: a, crossChecked: true, label };
}
function normalizeReceipt(receipt) {
  if (!receipt || typeof receipt !== "object") return null;
  const status = typeof receipt.status === "string" ? parseInt(receipt.status, 16) : Number(receipt.status);
  const blockNumber = typeof receipt.blockNumber === "string" ? parseInt(receipt.blockNumber, 16) : Number(receipt.blockNumber);
  const gasUsed = receipt.gasUsed !== void 0 ? BigInt(receipt.gasUsed) : null;
  const priceRaw = receipt.effectiveGasPrice !== void 0 && receipt.effectiveGasPrice !== null ? receipt.effectiveGasPrice : receipt.gasPrice;
  const effectiveGasPrice = priceRaw !== void 0 && priceRaw !== null ? BigInt(priceRaw) : null;
  const txHash = receipt.transactionHash || receipt.hash || null;
  return { status: Number.isFinite(status) ? status : null, blockNumber: Number.isFinite(blockNumber) ? blockNumber : null, gasUsed, effectiveGasPrice, txHash };
}
function verifyReceipt(receipt, { expectedStatus = 1, expectTxHash = null } = {}) {
  const r = normalizeReceipt(receipt);
  if (!r) return { ok: false, kind: SILENT_KINDS.RECEIPT_MISSING, detail: "receipt 不存在" };
  if (r.status !== expectedStatus) return { ok: false, kind: SILENT_KINDS.RECEIPT_STATUS_ZERO, detail: `status=${r.status}`, receipt: r };
  if (!(r.blockNumber > 0)) return { ok: false, kind: SILENT_KINDS.MALFORMED_RESULT, detail: "blockNumber 无效", receipt: r };
  if (expectTxHash && r.txHash && String(r.txHash).toLowerCase() !== String(expectTxHash).toLowerCase()) {
    return { ok: false, kind: SILENT_KINDS.TX_HASH_MISMATCH, detail: `receipt=${r.txHash} expected=${expectTxHash}`, receipt: r };
  }
  return { ok: true, receipt: r };
}
async function verifyTransaction({
  txHash,
  getReceipt,
  getLatestNonce = null,
  expectedNonce = null,
  checkState = null,
  timeoutMs = 3e4,
  pollMs = 500,
  sleepFn = null
} = {}) {
  const sleep2 = typeof sleepFn === "function" ? sleepFn : (ms) => new Promise((r) => setTimeout(r, ms));
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);
  let lastReceipt = null;
  for (; ; ) {
    try {
      lastReceipt = await getReceipt(txHash);
    } catch {
      lastReceipt = null;
    }
    if (lastReceipt) break;
    if (Date.now() >= deadline) break;
    await sleep2(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
  if (lastReceipt) {
    const v = verifyReceipt(lastReceipt, { expectedStatus: 1, expectTxHash: txHash });
    if (!v.ok) return { ok: false, kind: v.kind, detail: v.detail, receipt: v.receipt };
    if (typeof checkState === "function") {
      let stateOk = false;
      try {
        stateOk = Boolean(await checkState(v.receipt));
      } catch {
        stateOk = false;
      }
      if (!stateOk) return { ok: false, kind: SILENT_KINDS.STATE_MISMATCH, detail: "链上状态未按预期变化", receipt: v.receipt };
    }
    if (expectedNonce !== null && typeof getLatestNonce === "function") {
      try {
        const latest2 = Number(await getLatestNonce());
        if (Number.isFinite(latest2) && latest2 <= Number(expectedNonce)) {
          return { ok: false, kind: SILENT_KINDS.NONCE_NOT_ADVANCED, detail: `latest nonce=${latest2} <= ${expectedNonce}`, receipt: v.receipt };
        }
      } catch {
      }
    }
    return { ok: true, receipt: v.receipt };
  }
  let latest = null, pending = null;
  if (typeof getLatestNonce === "function") {
    try {
      latest = Number(await getLatestNonce());
    } catch {
      latest = null;
    }
  }
  if (expectedNonce !== null && latest !== null && Number.isFinite(latest) && latest > Number(expectedNonce)) {
    return { ok: false, kind: SILENT_KINDS.RECEIPT_MISSING, detail: "nonce 已推进但回执缺失(可能已上链, 需换节点按 txHash 核验, 不得重发)", nonceAdvanced: true };
  }
  return { ok: false, kind: SILENT_KINDS.RECEIPT_MISSING, detail: "等待回执超时", nonceAdvanced: false, latest, pending };
}
async function reconcilePendingTx({ txHash, nonce, getReceipt, getTransaction = null, getLatestNonce = null, getPendingNonce = null } = {}) {
  let receipt = null;
  try {
    receipt = await getReceipt(txHash);
  } catch {
    receipt = null;
  }
  if (receipt) {
    const v = verifyReceipt(receipt, { expectedStatus: 1, expectTxHash: txHash });
    if (v.ok) return { status: "confirmed", receipt: v.receipt };
    if (v.kind === SILENT_KINDS.RECEIPT_STATUS_ZERO) return { status: "reverted", receipt: v.receipt };
    return { status: "unknown", receipt: v.receipt, detail: v.detail };
  }
  let latest = null, pending = null;
  if (typeof getLatestNonce === "function") {
    try {
      latest = Number(await getLatestNonce());
    } catch {
      latest = null;
    }
  }
  if (typeof getPendingNonce === "function") {
    try {
      pending = Number(await getPendingNonce());
    } catch {
      pending = null;
    }
  }
  const hasNonce = nonce !== null && nonce !== void 0 && Number.isFinite(Number(nonce));
  if (hasNonce) {
    if (latest !== null && Number.isFinite(latest) && latest > Number(nonce)) {
      return { status: "confirmed", receipt: null, detail: "latest nonce 已推进(回执可能被该节点隐藏)" };
    }
    if (pending !== null && Number.isFinite(pending) && pending > Number(nonce)) {
      if (typeof getTransaction === "function") {
        try {
          const t = await getTransaction(txHash);
          if (t) return { status: "pending", detail: `pending nonce=${pending} > ${nonce}` };
        } catch {
        }
        return { status: "pending", detail: `pending nonce=${pending} > ${nonce}(本节点查不到 tx, 可能在途或私有 mempool)` };
      }
      return { status: "pending", detail: `pending nonce=${pending} > ${nonce}` };
    }
    if (pending !== null && latest !== null && pending <= Number(nonce) && latest <= Number(nonce)) {
      if (typeof getTransaction === "function") {
        try {
          const t = await getTransaction(txHash);
          if (t) return { status: "pending", detail: "tx 在 mempool 中" };
        } catch {
        }
      }
      return { status: "dropped", detail: `链上无回执且 nonce 未推进(latest=${latest}, pending=${pending})` };
    }
    return { status: "unknown", latest, pending };
  }
  if (typeof getTransaction === "function") {
    try {
      const t = await getTransaction(txHash);
      if (t) return { status: "pending", detail: "tx 在 mempool 中" };
    } catch {
    }
  }
  return { status: "dropped", detail: "链上无回执且无 tx 记录(无 nonce 信息)" };
}
var PendingTxRegistry = class {
  constructor({ ttlMs = 10 * 60 * 1e3, now = () => Date.now() } = {}) {
    this.ttlMs = ttlMs;
    this.now = now;
    this.map = /* @__PURE__ */ new Map();
  }
  prune() {
    const now = this.now();
    for (const [k, v] of this.map) if (now - v.at > this.ttlMs) this.map.delete(k);
  }
  has(key) {
    this.prune();
    return this.map.has(String(key));
  }
  get(key) {
    this.prune();
    return this.map.get(String(key)) || null;
  }
  begin(key, { hash = null, nonce = null, kind = null } = {}) {
    const k = String(key);
    this.prune();
    if (this.map.has(k)) return { existed: true, entry: this.map.get(k) };
    const entry = { key: k, hash, nonce, kind, at: this.now() };
    this.map.set(k, entry);
    return { existed: false, entry };
  }
  resolve(key) {
    this.map.delete(String(key));
  }
  size() {
    this.prune();
    return this.map.size;
  }
};

// src/v9/ops/sweep.mjs
var DEFAULT_SWEEP_TOKENS = Object.freeze(["USDT", "FTS", "FSTAR"]);
var DEFAULT_NATIVE_GAS_LIMIT = 21000n;
var DEFAULT_TOKEN_GAS_LIMIT = 65000n;
var lc3 = (s) => String(s || "").toLowerCase();
var isAddr = (a) => /^0x[0-9a-fA-F]{40}$/.test(String(a || ""));
function sweepSafety({ wallet, target, whitelist = [], protectedAddresses = [] } = {}) {
  if (!isAddr(wallet)) return { ok: false, code: "WALLET_INVALID", message: "源钱包地址无效" };
  if (!isAddr(target)) return { ok: false, code: "TARGET_INVALID", message: "归集目标地址无效" };
  if (lc3(wallet) === lc3(target)) return { ok: false, code: "SELF_TARGET", message: "归集目标不能是钱包自身" };
  const prot = new Set((protectedAddresses || []).map(lc3).filter(Boolean));
  if (prot.has(lc3(wallet))) return { ok: false, code: "PROTECTED_SOURCE", message: "源钱包是主账户/列表账户(受保护)，严禁归集其资产" };
  const wl = (whitelist || []).map(lc3).filter(Boolean);
  if (wl.length && !wl.includes(lc3(target))) return { ok: false, code: "TARGET_NOT_WHITELISTED", message: "归集目标不在白名单内" };
  return { ok: true, code: "ok" };
}
function planNativeStep({
  nativeBalanceWei = 0n,
  gasPriceWei = 0n,
  gasLimit = DEFAULT_NATIVE_GAS_LIMIT,
  bufferPct = 130,
  dustWei = 0n,
  pendingTokenGasWei = 0n
} = {}) {
  const bal = BigInt(nativeBalanceWei);
  const selfReserve = BigInt(gasLimit) * BigInt(gasPriceWei) * BigInt(bufferPct) / 100n;
  const reserve = selfReserve + BigInt(pendingTokenGasWei || 0n);
  if (bal <= 0n) return { skip: true, reason: "zero", amount: 0n, gasReserveWei: reserve };
  if (bal <= reserve) return { skip: true, reason: "insufficient-for-gas-reserve", amount: 0n, gasReserveWei: reserve };
  const amount = bal - reserve;
  if (amount <= BigInt(dustWei || 0n)) return { skip: true, reason: "dust", amount, gasReserveWei: reserve };
  return { skip: false, reason: null, amount, gasReserveWei: reserve };
}
function planWalletSweep({
  address = null,
  nativeBalanceWei = 0n,
  tokenBalances = {},
  tokens = DEFAULT_SWEEP_TOKENS,
  gasPriceWei = 0n,
  tokenGasLimit = {},
  nativeGasLimit = DEFAULT_NATIVE_GAS_LIMIT,
  bufferPct = 130,
  dustWei = {},
  nativeDustWei = 0n,
  quoteToNative = null
} = {}) {
  const steps = [];
  const skipped = [];
  let tokenGasCostWei = 0n;
  const gp = BigInt(gasPriceWei || 0n);
  const buf = BigInt(bufferPct || 130);
  for (const token of tokens) {
    const bal = BigInt(tokenBalances[token] ?? 0n);
    if (bal <= 0n) {
      skipped.push({ asset: token, reason: "zero" });
      continue;
    }
    const gasLimit = BigInt(tokenGasLimit[token] ?? tokenGasLimit.default ?? DEFAULT_TOKEN_GAS_LIMIT);
    const gasCost = gasLimit * gp * buf / 100n;
    const dust = BigInt(dustWei[token] ?? 0n);
    if (dust > 0n && bal <= dust) {
      skipped.push({ asset: token, reason: "dust", amount: bal });
      continue;
    }
    if (typeof quoteToNative === "function") {
      let valued = null;
      try {
        valued = quoteToNative(token, bal);
      } catch {
        valued = null;
      }
      if (valued !== null && valued !== void 0 && BigInt(valued) > 0n && BigInt(valued) <= gasCost) {
        skipped.push({ asset: token, reason: "below-gas-cost", amount: bal, valueWei: BigInt(valued), gasCostWei: gasCost });
        continue;
      }
    }
    steps.push({ kind: "token", asset: token, amount: bal, gasLimit, gasReserveWei: gasCost });
    tokenGasCostWei += gasCost;
  }
  const native = planNativeStep({
    nativeBalanceWei,
    gasPriceWei: gp,
    gasLimit: nativeGasLimit,
    bufferPct,
    dustWei: nativeDustWei,
    pendingTokenGasWei: tokenGasCostWei
  });
  const selfNativeReserve = BigInt(nativeGasLimit) * gp * buf / 100n;
  let nativeStep = null;
  if (native.skip) skipped.push({ asset: "BNB", reason: native.reason, amount: native.amount, reserveWei: native.gasReserveWei });
  else {
    nativeStep = { kind: "native", asset: "BNB", amount: native.amount, gasLimit: BigInt(nativeGasLimit), gasReserveWei: selfNativeReserve };
    steps.push(nativeStep);
  }
  return {
    address,
    steps,
    skipped,
    tokenGasCostWei,
    nativeGasReserveWei: selfNativeReserve,
    reserveWei: selfNativeReserve + tokenGasCostWei,
    gasPriceWei: gp
  };
}
async function runWalletSweep({
  wallet,
  target,
  chain,
  tokens = DEFAULT_SWEEP_TOKENS,
  whitelist = [],
  protectedAddresses = [],
  dustWei = {},
  nativeDustWei = 0n,
  tokenGasLimit = {},
  nativeGasLimit = DEFAULT_NATIVE_GAS_LIMIT,
  bufferPct = 130,
  quoteToNative = null,
  maxAttempts = 3,
  onEvent = null
} = {}) {
  const emit = (ev, data) => {
    try {
      if (typeof onEvent === "function") onEvent(ev, Object.assign({ wallet }, data || {}));
    } catch {
    }
  };
  const safety = sweepSafety({ wallet, target, whitelist, protectedAddresses });
  if (!safety.ok) {
    emit("refused", safety);
    return { ok: false, status: "refused", reason: safety.code, message: safety.message, swept: [], skipped: [], gasSpentWei: 0n };
  }
  const w = String(wallet), t = String(target);
  const sleep2 = typeof chain.sleep === "function" ? chain.sleep : (ms) => new Promise((r) => setTimeout(r, ms));
  const timeoutMs = Number(chain.receiptTimeoutMs) || 3e4;
  const pollMs = Number(chain.pollMs) || 250;
  const waitReceipt = async (hash) => {
    if (typeof chain.waitReceipt === "function") {
      try {
        return await chain.waitReceipt(hash);
      } catch {
        return null;
      }
    }
    const deadline = Date.now() + timeoutMs;
    for (; ; ) {
      let r = null;
      try {
        r = await chain.getReceipt(hash);
      } catch {
        r = null;
      }
      if (r) return r;
      if (Date.now() >= deadline) return null;
      await sleep2(pollMs);
    }
  };
  const failover = async (reason) => {
    if (typeof chain.failover === "function") {
      try {
        await chain.failover(reason);
      } catch {
      }
    }
  };
  const swept = [];
  const skipped = [];
  let gasSpentWei = 0n;
  const finish = async (step, hash, receipt, verifyFn) => {
    const v = verifyReceipt(receipt, { expectedStatus: 1, expectTxHash: hash });
    void normalizeReceipt;
    if (!v.ok) {
      if (v.kind === SILENT_KINDS.RECEIPT_STATUS_ZERO) return { ok: false, hash, reverted: true, error: "reverted", receipt: v.receipt };
      await failover(v.kind);
      return { ok: false, hash, error: v.kind, receipt: v.receipt };
    }
    let stateOk = true;
    try {
      stateOk = verifyFn ? Boolean(await verifyFn(v.receipt)) : true;
    } catch {
      stateOk = false;
    }
    if (!stateOk) {
      await failover("state-not-verified");
      try {
        stateOk = verifyFn ? Boolean(await verifyFn(v.receipt)) : true;
      } catch {
        stateOk = false;
      }
    }
    if (!stateOk) return { ok: false, hash, error: "state-not-verified", receipt: v.receipt };
    return { ok: true, hash, receipt: v.receipt };
  };
  const executeStep = async (step, sendFn, verifyFn) => {
    let lastHash = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (lastHash) {
        let receipt = null;
        try {
          receipt = await chain.getReceipt(lastHash);
        } catch {
          receipt = null;
        }
        if (receipt) {
          const fin = await finish(step, lastHash, receipt, verifyFn);
          if (fin.ok || fin.reverted) return fin;
          lastErr = new Error(fin.error);
          continue;
        }
        if (typeof chain.getTransaction === "function") {
          let tx = null;
          try {
            tx = await chain.getTransaction(lastHash);
          } catch {
            tx = null;
          }
          if (tx) {
            return { ok: false, pending: true, hash: lastHash, error: "still-pending" };
          }
        }
        await failover("previous-tx-dropped");
      }
      try {
        const hash = await sendFn();
        if (!hash || !/^0x[0-9a-fA-F]{64}$/.test(String(hash))) {
          lastErr = new Error("节点返回的 txHash 异常: " + String(hash).slice(0, 40));
          await failover("bad-hash");
          continue;
        }
        lastHash = hash;
        emit("sent", { asset: step.asset, hash, attempt });
        const receipt = await waitReceipt(hash);
        if (!receipt) {
          lastErr = new Error("等待回执超时: " + hash);
          await failover("receipt-missing");
          continue;
        }
        const fin = await finish(step, lastHash, receipt, verifyFn);
        if (fin.ok || fin.reverted) return fin;
        lastErr = new Error(fin.error);
        if (fin.error === "state-not-verified" || fin.error === SILENT_KINDS.RECEIPT_MISSING) return fin;
        await sleep2(Number(chain.retryDelayMs) || 50);
      } catch (e) {
        lastErr = e;
        emit("send-failed", { asset: step.asset, error: String(e && e.message || e).slice(0, 200), attempt });
        await failover("send-failed");
        await sleep2(Number(chain.retryDelayMs) || 50);
      }
    }
    return { ok: false, error: lastErr ? String(lastErr.message || lastErr) : "max-attempts" };
  };
  for (const token of tokens) {
    let bal = 0n;
    try {
      bal = BigInt(await chain.getTokenBalance(token, w));
    } catch (e) {
      skipped.push({ asset: token, reason: "balance-read-failed", error: String(e && e.message || e) });
      continue;
    }
    if (bal <= 0n) {
      skipped.push({ asset: token, reason: "zero" });
      continue;
    }
    const gasLimit = BigInt(tokenGasLimit[token] ?? tokenGasLimit.default ?? DEFAULT_TOKEN_GAS_LIMIT);
    let gasPrice2 = 0n;
    try {
      gasPrice2 = BigInt(await chain.getGasPrice());
    } catch {
      gasPrice2 = 0n;
    }
    const gasCost = gasLimit * gasPrice2 * BigInt(bufferPct) / 100n;
    const dust = BigInt(dustWei[token] ?? 0n);
    if (dust > 0n && bal <= dust) {
      skipped.push({ asset: token, reason: "dust", amount: bal });
      emit("skipped", { asset: token, reason: "dust", amount: bal });
      continue;
    }
    if (typeof quoteToNative === "function") {
      let valued = null;
      try {
        valued = quoteToNative(token, bal);
      } catch {
        valued = null;
      }
      if (valued !== null && valued !== void 0 && BigInt(valued) > 0n && BigInt(valued) <= gasCost) {
        skipped.push({ asset: token, reason: "below-gas-cost", amount: bal, valueWei: BigInt(valued), gasCostWei: gasCost });
        emit("skipped", { asset: token, reason: "below-gas-cost", amount: bal });
        continue;
      }
    }
    const step = { kind: "token", asset: token, amount: bal, gasLimit };
    const fin = await executeStep(
      step,
      () => chain.sendToken({ token, from: w, to: t, amount: bal, gasLimit }),
      async () => {
        const after = BigInt(await chain.getTokenBalance(token, w));
        return after < bal;
      }
    );
    if (fin.ok) {
      swept.push({ asset: token, kind: "token", amount: bal, hash: fin.hash, gasUsed: fin.receipt?.gasUsed ?? null });
      emit("swept", { asset: token, amount: bal, hash: fin.hash });
    } else {
      emit("failed", { asset: token, error: fin.error || "unknown", hash: fin.hash || null });
      return { ok: false, status: "failed", failedAsset: token, error: fin.error || "unknown", swept, skipped, gasSpentWei, pending: Boolean(fin.pending) };
    }
  }
  let nativeBal = 0n;
  try {
    nativeBal = BigInt(await chain.getNativeBalance(w));
  } catch (e) {
    return { ok: false, status: "failed", failedAsset: "BNB", error: "balance-read-failed: " + String(e && e.message || e), swept, skipped, gasSpentWei };
  }
  let gasPrice = 0n;
  try {
    gasPrice = BigInt(await chain.getGasPrice());
  } catch {
    gasPrice = 0n;
  }
  const native = planNativeStep({ nativeBalanceWei: nativeBal, gasPriceWei: gasPrice, gasLimit: nativeGasLimit, bufferPct, dustWei: nativeDustWei, pendingTokenGasWei: 0n });
  if (native.skip) {
    skipped.push({ asset: "BNB", reason: native.reason, amount: native.amount, reserveWei: native.gasReserveWei });
    emit("skipped", { asset: "BNB", reason: native.reason, amount: native.amount });
  } else {
    const amount = native.amount;
    const step = { kind: "native", asset: "BNB", amount, gasLimit: BigInt(nativeGasLimit) };
    const fin = await executeStep(
      step,
      () => chain.sendNative({ from: w, to: t, value: amount, gasLimit: BigInt(nativeGasLimit) }),
      async () => {
        const after = BigInt(await chain.getNativeBalance(w));
        return after < nativeBal && after <= native.gasReserveWei;
      }
    );
    if (fin.ok) {
      swept.push({ asset: "BNB", kind: "native", amount, hash: fin.hash, gasUsed: fin.receipt?.gasUsed ?? null, reserveWei: native.gasReserveWei });
      emit("swept", { asset: "BNB", amount, hash: fin.hash });
    } else {
      emit("failed", { asset: "BNB", error: fin.error || "unknown", hash: fin.hash || null });
      return { ok: false, status: "failed", failedAsset: "BNB", error: fin.error || "unknown", swept, skipped, gasSpentWei, pending: Boolean(fin.pending) };
    }
  }
  const status = swept.length ? "swept" : "empty";
  return { ok: true, status, swept, skipped, gasSpentWei };
}

// src/v9/ops/gas-policy.mjs
var import_ethers3 = require("ethers");
var GWEI = 1000000000n;
function toWei(gweiLike) {
  return (0, import_ethers3.parseUnits)(String(gweiLike), "gwei");
}
function fromWei(wei, decimals = 18) {
  return (0, import_ethers3.formatUnits)(BigInt(wei), decimals);
}
function clampGasPrice(wei, { minGwei = 0.01, maxGwei = 10 } = {}) {
  let v = BigInt(wei);
  const max2 = toWei(maxGwei);
  const min = toWei(minGwei);
  if (min > max2) return max2;
  if (v > max2) v = max2;
  if (v < min) v = min;
  return v;
}
function computeLegacyGasPrice({ baseGasPriceWei = null, fixedGwei = null, minGwei = 0.01, maxGwei = 10, mult = 1.25, accelerate = false, attempt = 1 } = {}) {
  let gp;
  if (fixedGwei !== null && fixedGwei !== void 0 && fixedGwei !== "" && Number(fixedGwei) > 0) {
    gp = toWei(fixedGwei);
  } else {
    const base = baseGasPriceWei !== null && baseGasPriceWei !== void 0 ? BigInt(baseGasPriceWei) : GWEI;
    gp = base * BigInt(Math.round(Number(mult) * 100)) / 100n;
  }
  if (accelerate && Number(attempt) > 1) gp = gp * 130n / 100n;
  return clampGasPrice(gp, { minGwei, maxGwei });
}
function computeEip1559Fees({ baseFeeWei = 0n, priorityFeeWei = null, priorityMaxGwei = 1.5, minGwei = 0.01, maxGwei = 10, mult = 1.25, fixedGwei = null, accelerate = false, attempt = 1 } = {}) {
  const prioMax = toWei(priorityMaxGwei);
  const bump = accelerate && Number(attempt) > 1 ? 130n : 100n;
  let prio = priorityFeeWei !== null && priorityFeeWei !== void 0 ? BigInt(priorityFeeWei) : toWei("0.5");
  prio = prio * bump / 100n;
  if (prio > prioMax) prio = prioMax;
  let maxFee = (BigInt(baseFeeWei || 0n) * 2n + prio) * BigInt(Math.round(Number(mult) * 100)) * bump / 10000n;
  if (maxFee === 0n) maxFee = GWEI;
  maxFee = clampGasPrice(maxFee, { minGwei, maxGwei });
  if (fixedGwei !== null && fixedGwei !== void 0 && fixedGwei !== "" && Number(fixedGwei) > 0) {
    const g = clampGasPrice(toWei(fixedGwei), { minGwei, maxGwei });
    maxFee = g;
    prio = g > prioMax ? prioMax : g;
  }
  if (prio > maxFee) prio = maxFee;
  return { maxFeePerGas: maxFee, maxPriorityFeePerGas: prio };
}
function computeGasLimit(estimate, { bufferPct = 105, cap = 8e5 } = {}) {
  const est = BigInt(estimate);
  let g = est * BigInt(Math.round(Number(bufferPct) || 105)) / 100n;
  if (g < est) g = est;
  const capB = BigInt(cap);
  if (capB > 0n && g > capB) g = capB;
  return g;
}
function txGasWei({ gasUsed, effectiveGasPrice }) {
  return BigInt(gasUsed || 0) * BigInt(effectiveGasPrice || 0);
}
function evaluateGasAlert({ spentTodayWei = 0n, dailyLimitWei = 0n, txGasWei: txWei = 0n, prevAvgTxWei = 0n, spikeFactor = 5 } = {}) {
  const reasons = [];
  const limit = BigInt(dailyLimitWei || 0);
  if (limit > 0n && BigInt(spentTodayWei || 0) >= limit) reasons.push("daily-limit-exceeded");
  const avg = BigInt(prevAvgTxWei || 0);
  const factor = BigInt(Math.max(1, Math.round(Number(spikeFactor) * 100)));
  if (avg > 0n && BigInt(txWei || 0) > avg * factor / 100n) reasons.push("spike");
  return { alert: reasons.length > 0, reasons };
}
function dayKeyCn(ts = Date.now()) {
  return new Date(Number(ts) + 8 * 3600 * 1e3).toISOString().slice(0, 10);
}
var GasLedger = class {
  constructor({ now = () => Date.now(), dayKeyFn = dayKeyCn } = {}) {
    this.now = typeof now === "function" ? now : () => Date.now();
    this.dayKeyFn = dayKeyFn;
    this.days = /* @__PURE__ */ new Map();
  }
  _day(day) {
    if (!this.days.has(day)) this.days.set(day, { wallets: /* @__PURE__ */ new Map(), totalGasUsed: 0n, totalWei: 0n });
    return this.days.get(day);
  }
  record({ address, gasUsed, effectiveGasPrice = 0n, at = null } = {}) {
    const ts = at === null || at === void 0 ? this.now() : Number(at);
    const day = this.dayKeyFn(ts);
    const d = this._day(day);
    const addr = String(address || "").toLowerCase();
    if (!d.wallets.has(addr)) d.wallets.set(addr, { txCount: 0, gasUsed: 0n, gasWei: 0n });
    const w = d.wallets.get(addr);
    const prevAvgTxWei = w.txCount > 0 ? w.gasWei / BigInt(w.txCount) : 0n;
    const used = BigInt(gasUsed || 0);
    const wei = used * BigInt(effectiveGasPrice || 0);
    w.txCount++;
    w.gasUsed += used;
    w.gasWei += wei;
    d.totalGasUsed += used;
    d.totalWei += wei;
    return {
      day,
      address: addr,
      txGasWei: wei,
      prevAvgTxWei,
      walletDay: { txCount: w.txCount, gasUsed: w.gasUsed, gasWei: w.gasWei },
      dayTotalWei: d.totalWei
    };
  }
  walletDay(address, day = null) {
    const k = day || this.dayKeyFn(this.now());
    const d = this.days.get(k);
    if (!d) return { txCount: 0, gasUsed: 0n, gasWei: 0n };
    return d.wallets.get(String(address || "").toLowerCase()) || { txCount: 0, gasUsed: 0n, gasWei: 0n };
  }
  dayTotals(day = null) {
    const k = day || this.dayKeyFn(this.now());
    const d = this.days.get(k);
    return d ? { totalGasUsed: d.totalGasUsed, totalWei: d.totalWei } : { totalGasUsed: 0n, totalWei: 0n };
  }
  toJSON() {
    const out = { version: 1, days: {} };
    for (const [day, d] of this.days) {
      const wallets = {};
      for (const [addr, w] of d.wallets) wallets[addr] = { txCount: w.txCount, gasUsed: w.gasUsed.toString(), gasWei: w.gasWei.toString() };
      out.days[day] = { wallets, totalGasUsed: d.totalGasUsed.toString(), totalWei: d.totalWei.toString() };
    }
    return out;
  }
  load(obj) {
    if (!obj || typeof obj !== "object" || !obj.days) return this;
    this.days = /* @__PURE__ */ new Map();
    for (const [day, d] of Object.entries(obj.days)) {
      const wallets = /* @__PURE__ */ new Map();
      for (const [addr, w] of Object.entries(d && d.wallets || {})) {
        wallets.set(addr, { txCount: Number(w.txCount) || 0, gasUsed: BigInt(w.gasUsed || 0), gasWei: BigInt(w.gasWei || 0) });
      }
      this.days.set(day, { wallets, totalGasUsed: BigInt(d.totalGasUsed || 0), totalWei: BigInt(d.totalWei || 0) });
    }
    return this;
  }
};

// src/v9/ops/proxy-transport.mjs
var import_node_net = __toESM(require("node:net"), 1);
var import_node_tls = __toESM(require("node:tls"), 1);
var import_node_http2 = __toESM(require("node:http"), 1);
var import_node_https2 = __toESM(require("node:https"), 1);
init_errors();
var PROXY_DEFAULT_PORTS2 = Object.freeze({ http: 80, https: 443, socks4: 1080, socks4a: 1080, socks5: 1080, socks5h: 1080 });
var PROXY_PROTOCOLS = Object.freeze(Object.keys(PROXY_DEFAULT_PORTS2));
function urlBool(v) {
  return ["1", "true", "yes", "on"].includes(String(v === void 0 || v === null ? "" : v).trim().toLowerCase());
}
function parseProxyEndpoint(raw) {
  let input = raw;
  let extra = {};
  if (raw && typeof raw === "object") {
    extra = raw;
    input = raw.url || raw.proxy || raw.server || "";
    if (input && typeof input === "object") input = input.url || input.server || "";
  }
  let u;
  try {
    u = new URL(String(input));
  } catch {
    throw new FatrisError("PROXY_URL_INVALID", "代理 URL 无效");
  }
  const protocol = u.protocol.replace(":", "").toLowerCase();
  if (!PROXY_PROTOCOLS.includes(protocol)) throw new FatrisError("PROXY_URL_INVALID", `代理协议不受支持: ${protocol}（支持 ${PROXY_PROTOCOLS.join("/")}）`);
  if (!u.hostname) throw new FatrisError("PROXY_URL_INVALID", "代理 URL 缺少主机");
  const port = u.port ? Number(u.port) : PROXY_DEFAULT_PORTS2[protocol];
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new FatrisError("PROXY_URL_INVALID", "代理端口无效");
  const username = u.username ? decodeURIComponent(u.username) : extra.username !== void 0 && extra.username !== null ? String(extra.username) : extra.user !== void 0 && extra.user !== null ? String(extra.user) : null;
  const password = u.password ? decodeURIComponent(u.password) : extra.password !== void 0 && extra.password !== null ? String(extra.password) : extra.pass !== void 0 && extra.pass !== null ? String(extra.pass) : null;
  const q = u.searchParams;
  const timeoutRaw = extra.timeoutMs ?? extra.timeout ?? q.get("timeoutMs") ?? q.get("timeout");
  const timeoutMs = Number(timeoutRaw);
  const tlsInsecure = urlBool(extra.tlsInsecure ?? extra.insecure ?? q.get("tlsInsecure") ?? q.get("insecure"));
  const sni = extra.sni ? String(extra.sni) : q.get("sni") || null;
  return {
    protocol,
    host: u.hostname,
    port,
    username,
    password,
    hasCredentials: Boolean(username !== null || password !== null),
    timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : null,
    tlsInsecure,
    sni
  };
}
function proxyErr(message, code) {
  const e = new Error(message);
  e.code = code;
  e.proxyError = true;
  return e;
}
var SocketReader = class {
  constructor(socket) {
    this.socket = socket;
    this.buf = Buffer.alloc(0);
    this.waiters = [];
    this.ended = false;
    this.error = null;
    this._onData = (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this._flush();
    };
    this._onErr = (e) => {
      this.error = e;
      this._flush();
    };
    this._onClose = () => {
      this.ended = true;
      this._flush();
    };
    socket.on("data", this._onData);
    socket.on("error", this._onErr);
    socket.on("close", this._onClose);
  }
  _flush() {
    while (this.waiters.length) {
      const w = this.waiters[0];
      if (this.buf.length >= w.n) {
        this.waiters.shift();
        const out = this.buf.subarray(0, w.n);
        this.buf = this.buf.subarray(w.n);
        w.resolve(out);
      } else if (this.error) {
        this.waiters.shift();
        w.reject(this.error);
      } else if (this.ended) {
        this.waiters.shift();
        w.reject(proxyErr("代理连接已关闭", "ECONNRESET"));
      } else break;
    }
  }
  read(n) {
    if (this.buf.length >= n) {
      const out = this.buf.subarray(0, n);
      this.buf = this.buf.subarray(n);
      return Promise.resolve(out);
    }
    if (this.error) return Promise.reject(this.error);
    if (this.ended) return Promise.reject(proxyErr("代理连接已关闭", "ECONNRESET"));
    return new Promise((resolve, reject) => this.waiters.push({ n, resolve, reject }));
  }
  detach() {
    this.socket.removeListener("data", this._onData);
    this.socket.removeListener("error", this._onErr);
    this.socket.removeListener("close", this._onClose);
    if (this.buf.length) {
      try {
        this.socket.unshift(this.buf);
      } catch {
      }
    }
    this.buf = Buffer.alloc(0);
  }
};
function connectTcp(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const sock = import_node_net.default.connect({ host, port });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(proxyErr(`连接代理超时 ${host}:${port}`, "ETIMEDOUT"));
    }, timeoutMs);
    sock.once("connect", () => {
      clearTimeout(timer);
      resolve(sock);
    });
    sock.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}
async function socks5Connect({ proxyHost, proxyPort, username = null, password = null, host, port, timeoutMs = 15e3 }) {
  const sock = await connectTcp(proxyHost, proxyPort, timeoutMs);
  const reader = new SocketReader(sock);
  try {
    const methods = [0];
    if (username !== null || password !== null) methods.push(2);
    sock.write(Buffer.from([5, methods.length, ...methods]));
    const [ver, method] = await reader.read(2);
    if (ver !== 5) throw proxyErr("SOCKS5 握手版本错误", "PROXY_CONNECT_FAILED");
    if (method === 2) {
      const u = Buffer.from(String(username || ""), "utf8");
      const p = Buffer.from(String(password || ""), "utf8");
      sock.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
      const [av, st] = await reader.read(2);
      if (av !== 1 || st !== 0) throw proxyErr("SOCKS5 用户名密码认证失败", "PROXY_AUTH_FAILED");
    } else if (method !== 0) {
      throw proxyErr("SOCKS5 代理不接受可用的认证方式", "PROXY_AUTH_FAILED");
    }
    const hb = Buffer.from(String(host), "utf8");
    const portBuf = Buffer.from([Number(port) >> 8 & 255, Number(port) & 255]);
    sock.write(Buffer.concat([Buffer.from([5, 1, 0, 3, hb.length]), hb, portBuf]));
    const head = await reader.read(4);
    if (head[0] !== 5) throw proxyErr("SOCKS5 响应版本错误", "PROXY_CONNECT_FAILED");
    if (head[1] !== 0) throw proxyErr(`SOCKS5 CONNECT 失败 rep=${head[1]}`, "PROXY_CONNECT_FAILED");
    let len = 0;
    if (head[3] === 1) len = 4;
    else if (head[3] === 3) {
      const l = await reader.read(1);
      len = l[0];
    } else if (head[3] === 4) len = 16;
    else throw proxyErr("SOCKS5 响应地址类型错误", "PROXY_CONNECT_FAILED");
    if (len) await reader.read(len);
    await reader.read(2);
    reader.detach();
    return sock;
  } catch (e) {
    try {
      sock.destroy();
    } catch {
    }
    throw e;
  }
}
async function socks4Connect({ proxyHost, proxyPort, userId = null, host, port, timeoutMs = 15e3, useDomain = false }) {
  const sock = await connectTcp(proxyHost, proxyPort, timeoutMs);
  const reader = new SocketReader(sock);
  try {
    const portBuf = Buffer.from([Number(port) >> 8 & 255, Number(port) & 255]);
    const uid = Buffer.from(String(userId || ""), "utf8");
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(String(host));
    let ipBuf = m ? Buffer.from(m.slice(1).map(Number)) : null;
    let domainPart = Buffer.alloc(0);
    if (!ipBuf || useDomain) {
      ipBuf = Buffer.from([0, 0, 0, 1]);
      domainPart = Buffer.concat([Buffer.from(String(host), "utf8"), Buffer.from([0])]);
    }
    sock.write(Buffer.concat([Buffer.from([4, 1]), portBuf, ipBuf, uid, Buffer.from([0]), domainPart]));
    const head = await reader.read(8);
    if (head[0] !== 0 && head[0] !== 4) throw proxyErr("SOCKS4 响应版本错误", "PROXY_CONNECT_FAILED");
    if (head[1] !== 90) {
      const code = head[1] === 92 || head[1] === 93 ? "PROXY_AUTH_FAILED" : "PROXY_CONNECT_FAILED";
      throw proxyErr(`SOCKS4 CONNECT 被拒绝 cd=0x${Number(head[1]).toString(16)}`, code);
    }
    reader.detach();
    return sock;
  } catch (e) {
    try {
      sock.destroy();
    } catch {
    }
    throw e;
  }
}
async function httpConnectTunnel({ proxy, host, port, timeoutMs = 15e3 }) {
  return new Promise((resolve, reject) => {
    const headers = { Host: `${host}:${port}`, Connection: "keep-alive" };
    if (proxy.hasCredentials) headers["Proxy-Authorization"] = "Basic " + Buffer.from(`${proxy.username || ""}:${proxy.password || ""}`).toString("base64");
    const lib = proxy.protocol === "https" ? import_node_https2.default : import_node_http2.default;
    const opts = { host: proxy.host, port: proxy.port, method: "CONNECT", path: `${host}:${port}`, headers, timeout: timeoutMs };
    if (proxy.protocol === "https") {
      if (proxy.tlsInsecure) opts.rejectUnauthorized = false;
      if (proxy.sni) opts.servername = proxy.sni;
    }
    const req = lib.request(opts);
    let settled = false;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      fn(v);
    };
    req.once("connect", (res, socket, head) => {
      if (res.statusCode !== 200) {
        try {
          socket.destroy();
        } catch {
        }
        done(reject, proxyErr(`代理 CONNECT 返回 ${res.statusCode}`, res.statusCode === 407 ? "PROXY_AUTH_FAILED" : "PROXY_CONNECT_FAILED"));
        return;
      }
      if (head && head.length) {
        try {
          socket.unshift(head);
        } catch {
        }
      }
      done(resolve, socket);
    });
    req.once("timeout", () => {
      req.destroy();
      done(reject, proxyErr("代理 CONNECT 超时", "ETIMEDOUT"));
    });
    req.once("error", (e) => done(reject, e));
    req.end();
  });
}
async function openTunnelThroughProxy({ proxyUrl, host, port, timeoutMs = 15e3 } = {}) {
  const proxy = parseProxyEndpoint(proxyUrl);
  const t = Number(timeoutMs) > 0 ? Number(timeoutMs) : proxy.timeoutMs || 15e3;
  if (proxy.protocol === "socks5" || proxy.protocol === "socks5h") {
    return socks5Connect({ proxyHost: proxy.host, proxyPort: proxy.port, username: proxy.username, password: proxy.password, host, port, timeoutMs: t });
  }
  if (proxy.protocol === "socks4" || proxy.protocol === "socks4a") {
    return socks4Connect({ proxyHost: proxy.host, proxyPort: proxy.port, userId: proxy.username, host, port, timeoutMs: t, useDomain: proxy.protocol === "socks4a" });
  }
  return httpConnectTunnel({ proxy, host, port, timeoutMs: t });
}
function normalizeHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) out[String(k).toLowerCase()] = v;
  return out;
}
function requestOverSocket({ socket, isHttps, host, port, path: path7, method, headers, body, timeoutMs, servername }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let tlsSock = null;
    const timer = setTimeout(() => {
      try {
        socket.destroy();
      } catch {
      }
      try {
        tlsSock && tlsSock.destroy();
      } catch {
      }
      done(reject, proxyErr("代理请求超时", "ETIMEDOUT"));
    }, timeoutMs);
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(v);
    };
    let conn;
    if (isHttps) {
      tlsSock = import_node_tls.default.connect({ socket, servername: servername || host, ALPNProtocols: ["http/1.1"] });
      tlsSock.once("error", (e) => done(reject, e));
      conn = () => tlsSock;
    } else {
      conn = () => socket;
    }
    const lib = isHttps ? import_node_https2.default : import_node_http2.default;
    let req;
    try {
      req = lib.request({ host, port, path: path7, method, headers, createConnection: conn, agent: false }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const out = { status: res.statusCode || 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") };
          try {
            socket.destroy();
          } catch {
          }
          try {
            tlsSock && tlsSock.destroy();
          } catch {
          }
          done(resolve, out);
        });
        res.on("error", (e) => done(reject, e));
      });
    } catch (e) {
      done(reject, e);
      return;
    }
    req.once("error", (e) => done(reject, e));
    req.end(body);
  });
}
async function requestViaProxy({ proxyUrl, url, method = "POST", headers = {}, body = "", timeoutMs = null } = {}) {
  const proxy = parseProxyEndpoint(proxyUrl);
  const effectiveTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : proxy.timeoutMs || 2e4;
  timeoutMs = effectiveTimeout;
  const target = new URL(url);
  const isHttps = target.protocol === "https:";
  const host = target.hostname;
  const port = Number(target.port || (isHttps ? 443 : 80));
  const bodyBuf = Buffer.isBuffer(body) ? body : Buffer.from(body === void 0 || body === null ? "" : String(body), "utf8");
  const reqHeaders = normalizeHeaders(headers);
  reqHeaders.host = target.host;
  reqHeaders["content-length"] = String(bodyBuf.length);
  if (!reqHeaders.connection) reqHeaders.connection = "close";
  const path7 = (target.pathname || "/") + (target.search || "");
  if (proxy.protocol.startsWith("socks")) {
    const socket2 = await openTunnelThroughProxy({ proxyUrl, host, port, timeoutMs });
    return requestOverSocket({ socket: socket2, isHttps, host, port, path: path7, method, headers: reqHeaders, body: bodyBuf, timeoutMs, servername: host });
  }
  if (!isHttps) {
    return new Promise((resolve, reject) => {
      const h = { ...reqHeaders };
      if (proxy.hasCredentials) h["proxy-authorization"] = "Basic " + Buffer.from(`${proxy.username || ""}:${proxy.password || ""}`).toString("base64");
      const lib = proxy.protocol === "https" ? import_node_https2.default : import_node_http2.default;
      const opts = { host: proxy.host, port: proxy.port, method, path: target.href, headers: h };
      if (proxy.protocol === "https") {
        if (proxy.tlsInsecure) opts.rejectUnauthorized = false;
        if (proxy.sni) opts.servername = proxy.sni;
      }
      let settled = false;
      const done = (fn, v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn(v);
      };
      const timer = setTimeout(() => {
        try {
          req.destroy();
        } catch {
        }
        done(reject, proxyErr("代理请求超时", "ETIMEDOUT"));
      }, timeoutMs);
      const req = lib.request(opts, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => done(resolve, { status: res.statusCode || 0, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", (e) => done(reject, e));
      });
      req.once("error", (e) => done(reject, e));
      req.end(bodyBuf);
    });
  }
  const socket = await httpConnectTunnel({ proxy, host, port, timeoutMs });
  return requestOverSocket({ socket, isHttps: true, host, port, path: path7, method, headers: reqHeaders, body: bodyBuf, timeoutMs, servername: host });
}
function createProxyFetch({ proxyUrl, timeoutMs = 2e4 } = {}) {
  return async function proxyFetch(url, init = {}) {
    const r = await requestViaProxy({
      proxyUrl,
      url,
      method: init.method || "GET",
      headers: init.headers || {},
      body: init.body ?? "",
      timeoutMs: init.timeoutMs || timeoutMs
    });
    return { status: r.status, headers: r.headers, text: async () => r.text };
  };
}

// src/v9/ops/proxy-relay.mjs
var import_node_http3 = __toESM(require("node:http"), 1);
function splitHostPort(authority) {
  const s = String(authority || "").trim();
  if (!s) return null;
  if (s.startsWith("[")) {
    const i2 = s.indexOf("]");
    if (i2 < 0) return null;
    const host2 = s.slice(1, i2);
    const rest = s.slice(i2 + 1);
    const port2 = rest.startsWith(":") ? Number(rest.slice(1)) : 443;
    return host2 && Number.isInteger(port2) && port2 > 0 && port2 <= 65535 ? { host: host2, port: port2 } : null;
  }
  const i = s.lastIndexOf(":");
  if (i < 0) return { host: s, port: 443 };
  const host = s.slice(0, i), port = Number(s.slice(i + 1));
  return host && Number.isInteger(port) && port > 0 && port <= 65535 ? { host, port } : null;
}
async function startLocalRelay({ proxyUrl, host = "127.0.0.1", port = 0, timeoutMs = null } = {}) {
  if (!proxyUrl) throw new Error("startLocalRelay 需要 proxyUrl");
  const parsed = parseProxyEndpoint(proxyUrl);
  const effTimeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : parsed.timeoutMs || 2e4;
  const stats = { tunnels: 0, active: 0, failed: 0, plainRequests: 0, lastError: null, lastErrorAt: 0, startedAt: Date.now(), label: `${parsed.protocol}://${parsed.host}:${parsed.port}` };
  const sockets = /* @__PURE__ */ new Set();
  const noteErr = (e) => {
    stats.failed++;
    stats.lastError = String(e && (e.code || e.message) || e).slice(0, 160);
    stats.lastErrorAt = Date.now();
  };
  const server = import_node_http3.default.createServer((req, res) => {
    if (!/^https?:\/\//i.test(String(req.url || ""))) {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      stats.plainRequests++;
      try {
        const headers = Object.assign({}, req.headers);
        delete headers["proxy-connection"];
        delete headers["proxy-authorization"];
        const r = await requestViaProxy({ proxyUrl, url: req.url, method: req.method, headers, body: Buffer.concat(chunks), timeoutMs: effTimeout });
        const outHeaders = Object.assign({}, r.headers);
        delete outHeaders["transfer-encoding"];
        delete outHeaders["content-encoding"];
        outHeaders["content-length"] = String(Buffer.byteLength(r.text || ""));
        res.writeHead(r.status || 502, outHeaders);
        res.end(r.text || "");
      } catch (e) {
        noteErr(e);
        if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
        try {
          res.end("relay error");
        } catch {
        }
      }
    });
  });
  server.on("connect", (req, clientSocket, head) => {
    const target = splitHostPort(req.url);
    if (!target) {
      try {
        clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      } catch {
      }
      return;
    }
    sockets.add(clientSocket);
    clientSocket.on("close", () => sockets.delete(clientSocket));
    clientSocket.on("error", () => {
      try {
        clientSocket.destroy();
      } catch {
      }
    });
    stats.tunnels++;
    stats.active++;
    (async () => {
      let upstream = null;
      try {
        upstream = await openTunnelThroughProxy({ proxyUrl, host: target.host, port: target.port, timeoutMs: effTimeout });
        sockets.add(upstream);
        const cleanup = () => {
          sockets.delete(upstream);
          stats.active = Math.max(0, stats.active - 1);
        };
        upstream.once("close", cleanup);
        upstream.once("error", () => {
          try {
            clientSocket.destroy();
          } catch {
          }
        });
        clientSocket.once("close", () => {
          try {
            upstream.destroy();
          } catch {
          }
        });
        clientSocket.write("HTTP/1.1 200 Connection Established\r\nProxy-Agent: fts-relay/1.0\r\n\r\n");
        if (head && head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      } catch (e) {
        noteErr(e);
        try {
          upstream && upstream.destroy();
        } catch {
        }
        try {
          clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
        } catch {
        }
        stats.active = Math.max(0, stats.active - 1);
      }
    })();
  });
  server.on("clientError", (err2, socket) => {
    try {
      socket.destroy();
    } catch {
    }
  });
  server.keepAliveTimeout = 5e3;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const addr = server.address();
  const relayPort = typeof addr === "object" && addr ? addr.port : port;
  return {
    host,
    port: relayPort,
    url: `http://${host}:${relayPort}`,
    stats,
    proxyLabel: stats.label,
    async close() {
      for (const s of sockets) {
        try {
          s.destroy();
        } catch {
        }
      }
      sockets.clear();
      await new Promise((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
        setTimeout(resolve, 1500);
      });
    }
  };
}
async function probeProxyTunnel({ proxyUrl, host = "fatris.fans", port = 443, timeoutMs = 8e3 } = {}) {
  const t0 = Date.now();
  try {
    const sock = await openTunnelThroughProxy({ proxyUrl, host, port, timeoutMs });
    try {
      sock.destroy();
    } catch {
    }
    return { ok: true, latencyMs: Date.now() - t0 };
  } catch (e) {
    return { ok: false, latencyMs: Date.now() - t0, error: String(e && (e.code || e.message) || e).slice(0, 160) };
  }
}

// src/v9/ops/wallet-lifecycle.mjs
var CST_OFFSET_MS = 8 * 3600 * 1e3;
var DAY_MS = 86400 * 1e3;
function cstDayKey(ms = Date.now()) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return "";
  try {
    return new Date(n + CST_OFFSET_MS).toISOString().slice(0, 10);
  } catch {
    return "";
  }
}
function cstDayNumber(ms = Date.now()) {
  return Math.floor((Math.floor(Number(ms) / 1e3) + 8 * 3600) / 86400);
}
function cstNextMidnightMs(ms = Date.now()) {
  const n = Number(ms);
  const dayStart = Math.floor((n + CST_OFFSET_MS) / DAY_MS) * DAY_MS - CST_OFFSET_MS;
  return dayStart + DAY_MS;
}
function cstHHMM(ms = Date.now()) {
  const d = new Date(Number(ms) + CST_OFFSET_MS);
  return String(d.getUTCHours()).padStart(2, "0") + ":" + String(d.getUTCMinutes()).padStart(2, "0");
}
var DAILY_LIMIT_CODES = /* @__PURE__ */ new Set([
  "DAILY_LIMIT",
  "DAILY_ROUND_LIMIT",
  "DAILY_LIMIT_REACHED",
  "DAILY_ROUND_LIMIT_REACHED",
  "DAILY_QUOTA_EXCEEDED",
  "DAILY_ENTRY_LIMIT",
  "ROUNDS_REMAINING_ZERO",
  "NO_ROUNDS_REMAINING"
]);
var DAILY_LIMIT_RE = /daily\s*round\s*limit|daily\s*limit|daily\s*quota|rounds?\s*remaining|每日.*(限制|上限|已满|用完)|今日.*(已满|用完)/i;
function isDailyLimitCode(code) {
  return DAILY_LIMIT_CODES.has(String(code || "").trim().toUpperCase());
}
function isDailyLimitMessage(text) {
  return DAILY_LIMIT_RE.test(String(text || ""));
}
function isDailyLimitError(err2) {
  if (!err2) return false;
  if (isDailyLimitCode(err2.code)) return true;
  const parts = [err2.message, err2.shortMessage, err2.reason, err2.info && err2.info.error && err2.info.error.message, err2.data];
  return parts.some((p) => p && isDailyLimitMessage(p));
}
function normalizeDailyScope(scope) {
  const s = String(scope || "").trim().toLowerCase();
  if (s === "v9" || s === "fstar") return s;
  return "all";
}
function dailyLimitPatch({ scope = "all", reason = "", nowMs = Date.now(), ttlMs = 0, prevStatus = null, prevScopes = [] } = {}) {
  const unscoped = normalizeDailyScope(scope);
  let scopes = Array.isArray(prevScopes) ? prevScopes.map(normalizeDailyScope).filter(Boolean) : [];
  if (unscoped === "all") scopes = ["all"];
  else if (!scopes.includes("all") && !scopes.includes(unscoped)) scopes.push(unscoped);
  const until = Number(ttlMs) > 0 ? Number(nowMs) + Number(ttlMs) : cstNextMidnightMs(nowMs);
  return {
    STATUS: "daily_limited",
    DAILY_LIMITED: true,
    DAILY_LIMITED_SCOPE: scopes.join(","),
    DAILY_LIMITED_DAY: cstDayKey(nowMs),
    DAILY_LIMITED_UNTIL: new Date(until).toISOString(),
    DAILY_LIMITED_REASON: String(reason || "daily-limit").slice(0, 200),
    DAILY_LIMITED_AT: new Date(nowMs).toISOString(),
    DAILY_LIMITED_PREV_STATUS: prevStatus || "active"
  };
}
function parseDailyScopes(rec) {
  const raw = rec && rec.DAILY_LIMITED_SCOPE ? String(rec.DAILY_LIMITED_SCOPE) : "";
  const out = /* @__PURE__ */ new Set();
  for (const s of raw.split(",")) {
    const n = normalizeDailyScope(s);
    if (n) out.add(n);
  }
  return out;
}
function isDailyLimitExpired(rec, nowMs = Date.now()) {
  if (!rec) return true;
  const untilMs = Date.parse(String(rec.DAILY_LIMITED_UNTIL || ""));
  if (Number.isFinite(untilMs)) return Number(nowMs) >= untilMs;
  const day = String(rec.DAILY_LIMITED_DAY || "");
  if (day && day !== cstDayKey(nowMs)) return true;
  return !rec.DAILY_LIMITED && String(rec.STATUS || "").toLowerCase() !== "daily_limited";
}
function clearDailyLimitPatch(rec, nowMs = Date.now(), { restoreStatus = null } = {}) {
  if (!rec) return null;
  const hasMark = rec.DAILY_LIMITED === true || String(rec.STATUS || "").toLowerCase() === "daily_limited" || !!rec.DAILY_LIMITED_UNTIL || !!rec.DAILY_LIMITED_DAY;
  if (!hasMark) return null;
  if (!isDailyLimitExpired(rec, nowMs)) return null;
  let status = restoreStatus || rec.DAILY_LIMITED_PREV_STATUS || "active";
  if (String(rec.STATUS || "").toLowerCase() === "swept" || String(rec.STATUS || "").toLowerCase() === "empty") status = rec.STATUS;
  return {
    STATUS: status,
    DAILY_LIMITED: false,
    clearDaily: true
  };
}
function clearDailyLimitFields(rec) {
  if (!rec) return rec;
  delete rec.DAILY_LIMITED;
  delete rec.DAILY_LIMITED_SCOPE;
  delete rec.DAILY_LIMITED_DAY;
  delete rec.DAILY_LIMITED_UNTIL;
  delete rec.DAILY_LIMITED_REASON;
  delete rec.DAILY_LIMITED_AT;
  delete rec.DAILY_LIMITED_PREV_STATUS;
  return rec;
}
function isGameRecord(w) {
  return !!(w && (w.ROLE === "game" || w.MANAGED === true || w.ORIGIN === "auto-created" || w.ORIGIN === "reserve"));
}
function isReserveRecord(w) {
  if (!isGameRecord(w)) return false;
  const st = String(w.STATUS || "").toLowerCase();
  if (w.RESERVE === true || st === "reserve") return true;
  return w.ENABLED === false && w.ORIGIN === "reserve";
}
function isRosterRecord(w) {
  if (!isGameRecord(w) || isReserveRecord(w)) return false;
  const st = String(w.STATUS || "").toLowerCase();
  if (st === "quarantined" || st === "deleted" || st === "retired") return false;
  return w.ENABLED !== false;
}
function rosterCount(wallets) {
  return (wallets || []).filter(isRosterRecord).length;
}
function reserveCount(wallets) {
  return (wallets || []).filter(isReserveRecord).length;
}
function planReserveTopUp(wallets, target) {
  const t = Math.max(0, Math.floor(Number(target) || 0));
  if (t <= 0) return 0;
  return Math.max(0, t - reserveCount(wallets));
}
function makeReserveRecord({ address, privateKey, referrer = null, fundedBy = null, nowMs = Date.now() } = {}) {
  return {
    PRIVATE_KEY: String(privateKey || "").replace(/^0x/i, ""),
    ADDRESS: address,
    REFERRER: referrer || "0x0000000000000000000000000000000000000000",
    ROLE: "game",
    ORIGIN: "reserve",
    MANAGED: true,
    ENABLED: false,
    STATUS: "reserve",
    RESERVE: true,
    FUNDED_BY: fundedBy || "",
    SOURCE: fundedBy || "",
    CREATED_AT: new Date(nowMs).toISOString()
  };
}
function canDeleteWallet({ record, balances = null, dustWei = {}, miners = null, nowMs = Date.now() } = {}) {
  const reasons = [];
  if (!record || !/^0x[a-fA-F0-9]{40}$/.test(String(record.ADDRESS || ""))) return { ok: false, code: "BAD_RECORD", reasons: ["记录无效"] };
  if (!isGameRecord(record)) return { ok: false, code: "NOT_GAME_WALLET", reasons: ["不是脚本生成的游戏钱包(列表/资金账户永不删除)"] };
  if (record.PROTECTED === true) return { ok: false, code: "PROTECTED", reasons: ["受保护账户"] };
  const st = String(record.STATUS || "").toLowerCase();
  const cannotParticipate = st === "quarantined" || record.QUARANTINED === true || st === "disabled" || record.RETIRED === true || record.ENABLED === false && st !== "reserve";
  if (!cannotParticipate) reasons.push("仍可参加游戏(只有已隔离/封禁/停用的钱包才允许删除)");
  if (record.MINER_UNTIL) {
    const until = Date.parse(String(record.MINER_UNTIL));
    if (Number.isFinite(until) && until > Number(nowMs)) reasons.push(`矿机释放期未结束(保护至 ${record.MINER_UNTIL})`);
  }
  if (record.MINER_ACTIVE === true) reasons.push("记录显示仍有在产矿机");
  if (!miners || miners.ok !== true) {
    reasons.push(`无法确认链上无矿机(${miners && miners.error ? miners.error : "未扫描"})`);
  } else if (miners.hasMiner) {
    reasons.push(`仍有 ${miners.positions ? miners.positions.length : "?"} 个矿机仓位(需先撤仓至释放结束或提前撤仓)`);
  }
  if (!balances || balances.ok !== true) {
    reasons.push(`无法确认钱包已无余额(${balances && balances.error ? balances.error : "未读取"})`);
  } else {
    const native = BigInt(balances.nativeWei ?? balances.bnbWei ?? 0n);
    const nativeDust = BigInt(dustWei.BNB ?? dustWei.native ?? 0n);
    if (native > nativeDust) reasons.push(`仍有 BNB ${native.toString()} wei > 灰尘阈值 ${nativeDust.toString()}`);
    for (const [sym, balRaw] of Object.entries(balances.tokens || {})) {
      const bal = BigInt(balRaw || 0n);
      const dust = BigInt(dustWei[sym] ?? 0n);
      if (bal > dust) reasons.push(`仍有 ${sym} ${bal.toString()} > 灰尘阈值 ${dust.toString()}`);
    }
    if (balances.balancesOk === false) reasons.push(balances.balanceError || "部分代币余额读取失败");
  }
  return { ok: reasons.length === 0, code: reasons.length ? "NOT_SAFE" : "ok", reasons };
}
function parseTimeMs(v) {
  if (v === void 0 || v === null || v === "") return 0;
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  const t = Date.parse(String(v));
  return Number.isFinite(t) ? t : 0;
}
function isPendingSweepRecord(rec) {
  return !!(rec && (rec.PENDING_SWEEP === true || String(rec.STATUS || "").toLowerCase() === "pending_sweep"));
}
function findMissedSweeps(wallets, nowMs = Date.now()) {
  const today = cstDayKey(nowMs);
  const out = [];
  for (const w of wallets || []) {
    if (!isGameRecord(w) || isReserveRecord(w) || w.PROTECTED === true) continue;
    if (String(w.STATUS || "").toLowerCase() === "quarantined") continue;
    if (isPendingSweepRecord(w)) continue;
    const fundedAt = parseTimeMs(w.LAST_FUNDED_AT) || parseTimeMs(w.REACTIVATED_AT) || parseTimeMs(w.CREATED_AT);
    if (!fundedAt) continue;
    const fundedDay = cstDayKey(fundedAt);
    if (!fundedDay || fundedDay >= today) continue;
    const sweptAt = parseTimeMs(w.SWEPT_AT);
    if (sweptAt && sweptAt >= fundedAt) continue;
    if (String(w.STATUS || "").toLowerCase() === "swept" || String(w.STATUS || "").toLowerCase() === "empty") {
      if (sweptAt) continue;
    }
    out.push(w.ADDRESS);
  }
  return out;
}
function pendingSweepPatch(nowMs = Date.now(), error = "") {
  return {
    PENDING_SWEEP: true,
    PENDING_SWEEP_SINCE: new Date(nowMs).toISOString(),
    SWEEP_FAILED_AT: new Date(nowMs).toISOString(),
    SWEEP_LAST_ERROR: String(error || "").slice(0, 200)
  };
}
function sweepSuccessPatch({ nowMs = Date.now(), trigger = "manual", target = "", status = "swept", quarantined = false, prevStatus = "active" } = {}) {
  const at = new Date(nowMs).toISOString();
  const patch = {
    SWEPT_AT: at,
    LAST_SWEEP_AT: at,
    SWEEP_DAY: cstDayKey(nowMs),
    SWEEP_TRIGGER: trigger,
    SWEEP_TARGET: target,
    PENDING_SWEEP: false,
    SWEEP_ATTEMPTS: 0,
    SWEEP_LAST_ERROR: void 0
  };
  if (quarantined) {
    patch.QUARANTINE_SWEEP_AT = at;
  } else {
    patch.STATUS = status === "swept" ? "swept" : "empty";
  }
  if (prevStatus && !quarantined) patch.DAILY_LIMITED_PREV_STATUS = status === "swept" ? "swept" : "empty";
  return patch;
}
function fundSuccessPatch({ nowMs = Date.now(), funder = "" } = {}) {
  const at = new Date(nowMs).toISOString();
  return {
    STATUS: "active",
    ENABLED: true,
    REACTIVATED_AT: at,
    LAST_FUNDED_AT: at,
    FUND_DAY: cstDayKey(nowMs),
    LAST_FUNDED_BY: funder,
    PENDING_SWEEP: false,
    DAILY_LIMITED: false
  };
}
function blocksFunding(rec, { transferBusy = false } = {}) {
  if (transferBusy) return "transfer-busy";
  if (isPendingSweepRecord(rec)) return "pending-sweep";
  return null;
}

// src/v9/ops/ip-rotation.mjs
var IP_ROTATE_MODES = Object.freeze(["auto", "same", "switch", "vpn"]);
function normalizeRotateMode(mode) {
  const s = String(mode || "").trim().toLowerCase();
  return IP_ROTATE_MODES.includes(s) ? s : "auto";
}
function planIpRotation({
  proxy = null,
  mode = "auto",
  hasVpnCommand = false,
  hasOtherProxy = false,
  attempt = 1,
  maxAttempts = 2,
  now = Date.now(),
  lastSameRotateAt = 0,
  minIntervalMs = 15e3
} = {}) {
  const m = normalizeRotateMode(mode);
  if (attempt > Math.max(1, Number(maxAttempts) || 1)) return { action: "give-up", reason: "max-attempts" };
  const hasRotate = !!(proxy && proxy.rotateUrl);
  const intervalOk = !lastSameRotateAt || now - lastSameRotateAt >= Math.max(0, Number(minIntervalMs) || 0);
  const canSame = hasRotate && intervalOk;
  if (m === "same") {
    if (canSame) return { action: "same-proxy", reason: "configured-same-proxy" };
    if (hasOtherProxy) return { action: "switch-proxy", reason: hasRotate ? "rotate-interval-wait" : "no-rotate-url" };
    return { action: "give-up", reason: hasRotate ? "rotate-interval-wait" : "no-rotate-url" };
  }
  if (m === "switch") {
    if (hasOtherProxy) return { action: "switch-proxy", reason: "configured-switch" };
    if (canSame) return { action: "same-proxy", reason: "no-other-proxy" };
    if (hasVpnCommand) return { action: "vpn", reason: "no-other-proxy" };
    return { action: "give-up", reason: "no-alternative" };
  }
  if (m === "vpn") {
    if (hasVpnCommand) return { action: "vpn", reason: "configured-vpn" };
    if (canSame) return { action: "same-proxy", reason: "no-vpn-command" };
    if (hasOtherProxy) return { action: "switch-proxy", reason: "no-vpn-command" };
    return { action: "give-up", reason: "no-vpn-command" };
  }
  if (canSame) return { action: "same-proxy", reason: "auto-same-proxy" };
  if (hasOtherProxy) return { action: "switch-proxy", reason: "auto-switch-proxy" };
  if (hasVpnCommand) return { action: "vpn", reason: "auto-vpn" };
  if (hasRotate && !intervalOk) return { action: "give-up", reason: "rotate-interval-wait" };
  return { action: "give-up", reason: "no-alternative" };
}
function parseExitIpResponse(text) {
  const s = String(text || "").trim();
  if (!s) return null;
  try {
    const j = JSON.parse(s);
    const v = j && (j.ip || j.origin || j.address || j.query);
    if (typeof v === "string") {
      const first = v.split(",")[0].trim();
      if (/^[0-9a-fA-F:.]{3,45}$/.test(first)) return first;
    }
  } catch {
  }
  const m = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/.exec(s);
  if (m) return m[1];
  if (/^[0-9a-fA-F:]{3,45}$/.test(s)) return s;
  return null;
}
function isExitIpChanged(prevIp, nextIp) {
  const a = String(prevIp || "").trim();
  const b = String(nextIp || "").trim();
  if (!b) return false;
  if (!a) return true;
  return a !== b;
}
var IpRotationTracker = class {
  constructor({ minIntervalMs = 15e3, maxAttempts = 2, now = () => Date.now() } = {}) {
    this.minIntervalMs = Math.max(0, Number(minIntervalMs) || 0);
    this.maxAttempts = Math.max(1, Math.floor(Number(maxAttempts) || 1));
    this.now = typeof now === "function" ? now : () => Date.now();
    this.state = /* @__PURE__ */ new Map();
    this.stats = { attempts: 0, successes: 0, failures: 0, byAction: {} };
  }
  _get(key) {
    let s = this.state.get(key);
    if (!s) {
      s = { lastAt: 0, attempts: 0, lastAction: null, lastReason: null, lastPrevIp: null, lastNewIp: null, history: [] };
      this.state.set(key, s);
    }
    return s;
  }
  snapshot(key) {
    return this._get(key);
  }
  canAttempt(key, now = this.now()) {
    const s = this._get(key);
    return s.attempts < this.maxAttempts && now - s.lastAt >= this.minIntervalMs;
  }
  lastSameRotateAt(key) {
    return this._get(key).lastAt || 0;
  }
  begin(key, { action, reason, prevIp = null } = {}) {
    const now = this.now();
    const s = this._get(key);
    s.lastAt = now;
    s.attempts++;
    s.lastAction = action;
    s.lastReason = reason;
    s.lastPrevIp = prevIp;
    this.stats.attempts++;
    this.stats.byAction[action] = (this.stats.byAction[action] || 0) + 1;
    return s;
  }
  finish(key, { ok, newIp = null, detail = "" } = {}) {
    const now = this.now();
    const s = this._get(key);
    s.lastNewIp = newIp;
    s.history.push({ at: now, action: s.lastAction, ok: !!ok, prevIp: s.lastPrevIp, newIp, detail: String(detail || "").slice(0, 160) });
    if (s.history.length > 20) s.history.shift();
    if (ok) {
      this.stats.successes++;
      s.attempts = 0;
    } else {
      this.stats.failures++;
    }
    return s;
  }
  reset(key) {
    this.state.delete(key);
  }
};

// src/v9/ops/miners.mjs
var MINER_RELEASE_DAYS = 100;
var DAY_MS2 = 86400 * 1e3;
var CST_OFFSET_MS2 = 8 * 3600 * 1e3;
function big(v, d = 0n) {
  try {
    return BigInt(v ?? d);
  } catch {
    return BigInt(d);
  }
}
function num(v, d = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}
function lc4(s) {
  return String(s || "").toLowerCase();
}
function releaseEndMs(startDay, releaseDays = MINER_RELEASE_DAYS) {
  const sd = num(startDay, 0);
  if (!sd) return 0;
  const days = Math.max(1, Math.floor(num(releaseDays, MINER_RELEASE_DAYS)));
  return (sd + days) * DAY_MS2 - CST_OFFSET_MS2;
}
function normalizeV9Position(id, raw) {
  const r = raw || {};
  const p = {
    channel: "v9-position",
    id: String(id !== void 0 ? id : r.id ?? r[0] ?? "0"),
    account: lc4(r.account !== void 0 ? r.account : r[0]),
    lpAmount: big(r.lpAmount !== void 0 ? r.lpAmount : r[1]),
    initialUsdtLeg: big(r.initialUsdtLeg !== void 0 ? r.initialUsdtLeg : r[2]),
    initialFtsLeg: big(r.initialFtsLeg !== void 0 ? r.initialFtsLeg : r[3]),
    quotaUsd: big(r.quotaUsd !== void 0 ? r.quotaUsd : r[4]),
    releasedUsd: big(r.releasedUsd !== void 0 ? r.releasedUsd : r[5]),
    startDay: num(r.startDay !== void 0 ? r.startDay : r[6]),
    claimedDays: num(r.claimedDays !== void 0 ? r.claimedDays : r[7]),
    machineDone: Boolean(r.machineDone !== void 0 ? r.machineDone : r[8]),
    lockActive: Boolean(r.lockActive !== void 0 ? r.lockActive : r[9]),
    source: num(r.source !== void 0 ? r.source : r[10]),
    offeredTo: lc4(r.offeredTo !== void 0 ? r.offeredTo : r[11]),
    transferCount: num(r.transferCount !== void 0 ? r.transferCount : r[12])
  };
  return p;
}
function normalizeFstarPosition(id, raw) {
  const r = raw || {};
  const p = {
    channel: "fstar-position",
    id: String(id !== void 0 ? id : r.id ?? r[0] ?? "0"),
    owner: lc4(r.owner !== void 0 ? r.owner : r[1]),
    room: num(r.room !== void 0 ? r.room : r[2]),
    lpAmount: big(r.lpAmount !== void 0 ? r.lpAmount : r[3]),
    initialFtsLeg: big(r.initialFtsLeg !== void 0 ? r.initialFtsLeg : r[4]),
    initialFstarLeg: big(r.initialFstarLeg !== void 0 ? r.initialFstarLeg : r[5]),
    totalQuotaUsd: big(r.totalQuotaUsd !== void 0 ? r.totalQuotaUsd : r[6]),
    releasedUsd: big(r.releasedUsd !== void 0 ? r.releasedUsd : r[7]),
    totalClaimedFstar: big(r.totalClaimedFstar !== void 0 ? r.totalClaimedFstar : r[8]),
    startDay: num(r.startDay !== void 0 ? r.startDay : r[9]),
    claimedDays: num(r.claimedDays !== void 0 ? r.claimedDays : r[10]),
    machineDone: Boolean(r.machineDone !== void 0 ? r.machineDone : r[11]),
    lockActive: Boolean(r.lockActive !== void 0 ? r.lockActive : r[12])
  };
  return p;
}
function normalizeLegacyLock(raw) {
  const r = raw || {};
  return {
    channel: "v9-gamelock",
    lpAmount: big(r.lpAmount !== void 0 ? r.lpAmount : r[0]),
    usdtLeg: big(r.usdtLeg !== void 0 ? r.usdtLeg : r[1]),
    ftsLeg: big(r.ftsLeg !== void 0 ? r.ftsLeg : r[2]),
    active: Boolean(r.active !== void 0 ? r.active : r[3])
  };
}
function normalizeLegacyMachine(raw, { channel = "v9-legacy-machine", startDay = null } = {}) {
  const r = raw || {};
  return {
    channel,
    quotaUsd: big(r.quotaUsd !== void 0 ? r.quotaUsd : r[0]),
    releasedUsd: big(r.releasedUsd !== void 0 ? r.releasedUsd : r[1]),
    startDay: startDay !== null ? num(startDay) : num(r.startDay !== void 0 ? r.startDay : r[2]),
    claimedDays: num(r.claimedDays !== void 0 ? r.claimedDays : r[3]),
    active: Boolean(r.active !== void 0 ? r.active : r[4])
  };
}
function positionStatus(pos, { releaseDays = MINER_RELEASE_DAYS, nowMs = Date.now() } = {}) {
  const nowDay = Math.floor((Math.floor(nowMs / 1e3) + 8 * 3600) / 86400);
  if (pos.channel === "v9-gamelock") {
    return {
      ...pos,
      hasMiner: Boolean(pos.active),
      withdrawable: Boolean(pos.active),
      startDay: pos.startDay || nowDay,
      releaseEndAt: pos.active ? releaseEndMs(pos.startDay || nowDay, releaseDays) : 0,
      remainingDays: 0
    };
  }
  const lockActive = pos.lockActive !== void 0 ? Boolean(pos.lockActive) : Boolean(pos.active);
  const machineDone = pos.machineDone !== void 0 ? Boolean(pos.machineDone) : !lockActive;
  const hasMiner = lockActive || !machineDone;
  const endAt = releaseEndMs(pos.startDay || nowDay, releaseDays);
  const lastDay = (pos.startDay || nowDay) + Math.max(1, releaseDays) - 1;
  const remainingDays = Math.max(0, lastDay - nowDay + 1);
  return {
    ...pos,
    lockActive,
    machineDone,
    hasMiner,
    withdrawable: lockActive,
    releaseEndAt: hasMiner ? endAt : 0,
    remainingDays,
    releasedPct: pos.quotaUsd && pos.quotaUsd > 0n ? Math.min(100, Number((pos.releasedUsd || 0n) * 100n / pos.quotaUsd)) : 0
  };
}
function summarizeMinerScan({ address, v9Positions = [], fstarPositions = [], gameLocks = [], machines = [], errors = [], releaseDays = MINER_RELEASE_DAYS, nowMs = Date.now() } = {}) {
  const items = [];
  for (const raw of v9Positions) items.push(positionStatus(raw.channel ? raw : normalizeV9Position(raw.id, raw), { releaseDays, nowMs }));
  for (const raw of fstarPositions) items.push(positionStatus(raw.channel ? raw : normalizeFstarPosition(raw.id, raw), { releaseDays, nowMs }));
  for (const raw of gameLocks) {
    const g = raw.channel ? raw : normalizeLegacyLock(raw);
    if (g.active || g.lpAmount > 0n) items.push(positionStatus(Object.assign({ id: "gamelock" }, g), { releaseDays, nowMs }));
  }
  for (const raw of machines) {
    const m = raw.channel ? raw : normalizeLegacyMachine(raw);
    if (m.active || !m.machineDone && m.quotaUsd > 0n) items.push(positionStatus(Object.assign({ id: raw.id || "legacy-machine" }, m), { releaseDays, nowMs }));
  }
  const active = items.filter((x) => x.hasMiner);
  const until = active.reduce((mx, x) => Math.max(mx, x.releaseEndAt || 0), 0);
  const ok = !(errors && errors.length);
  return {
    address,
    ok,
    error: ok ? null : errors.join("; ").slice(0, 240),
    hasMiner: active.length > 0,
    positions: items,
    activePositions: active,
    releaseEndAt: until,
    protectedUntil: until ? new Date(until).toISOString() : null,
    channels: {
      v9: active.some((x) => String(x.channel).startsWith("v9")),
      fstar: active.some((x) => String(x.channel).startsWith("fstar"))
    }
  };
}
function hasActiveMiner(scan) {
  return !!(scan && (scan.hasMiner || scan.activePositions && scan.activePositions.length));
}
function minerProtectionUntil(scan) {
  if (!scan) return 0;
  return Number(scan.releaseEndAt || (scan.protectedUntil ? Date.parse(scan.protectedUntil) : 0) || 0);
}
function buildFstarWithdrawMins({ lpAmount, totalSupply, reserveFts, reserveFstar, slippageBps = 200 } = {}) {
  const lp = big(lpAmount), ts = big(totalSupply);
  if (ts <= 0n || lp <= 0n) return { minFtsOut: 1n, minFstarOut: 1n };
  const bps = BigInt(Math.max(0, Math.min(9e3, Math.floor(num(slippageBps, 200)))));
  const calc = (reserve) => {
    const share = lp * big(reserve) / ts;
    return share > 100n ? share * (10000n - bps) / 10000n : 1n;
  };
  return { minFtsOut: calc(reserveFts), minFstarOut: calc(reserveFstar) };
}
function buildV9WithdrawMins({ lpAmount, totalSupply, reserveUsdt, reserveFts, slippageBps = 500 } = {}) {
  const lp = big(lpAmount), ts = big(totalSupply);
  if (ts <= 0n || lp <= 0n) return { minUsdt: 1n, minFts: 1n };
  const bps = BigInt(Math.max(0, Math.min(9e3, Math.floor(num(slippageBps, 500)))));
  const calc = (reserve) => {
    const share = lp * big(reserve) / ts;
    return share > 100n ? share * (10000n - bps) / 10000n : 1n;
  };
  return { minUsdt: calc(reserveUsdt), minFts: calc(reserveFts) };
}
function planMinerWithdraw(scan) {
  const steps = [];
  for (const pos of scan && scan.positions || []) {
    if (!pos.withdrawable) continue;
    if (pos.channel === "fstar-position") {
      steps.push({ kind: "contract", channel: pos.channel, positionId: String(pos.id), contract: "fstar-position", method: "withdrawPosition", args: [String(pos.id)], needMins: "fstar", lpAmount: pos.lpAmount });
    } else if (pos.channel === "v9-position") {
      steps.push({ kind: "contract", channel: pos.channel, positionId: String(pos.id), contract: "v9-position", method: "withdrawPosition", args: [String(pos.id)], needMins: "v9", lpAmount: pos.lpAmount });
    } else if (pos.channel === "v9-gamelock") {
      steps.push({ kind: "contract", channel: pos.channel, contract: "game-lock", contractAddr: pos.contractAddr || null, method: "withdrawGameLP", args: [], lpAmount: pos.lpAmount });
    }
  }
  return steps;
}

// src/v9/entry.mjs
var CAPTCHA_MODES = /* @__PURE__ */ new Set(["manual", "local-command", "external", "disabled"]);
var EXTENSION_MODES = /* @__PURE__ */ new Set(["auto", "on", "off"]);
var ctx = null;
var accounts = /* @__PURE__ */ new Map();
var exitHookInstalled = false;
function clampInt(value, fallback, min, max2) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max2, Math.max(min, Math.floor(n)));
}
function truthy(value, fallback) {
  if (value === void 0 || value === null || value === "") return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const s = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(s)) return true;
  if (["0", "false", "no", "off"].includes(s)) return false;
  return fallback;
}
function makeLogger(raw) {
  const safe = (level, event, message, fields) => {
    try {
      const fn = raw?.logger?.[level] || raw?.logger?.info;
      if (typeof fn === "function") fn(event, String(message ?? ""), fields || {});
    } catch {
    }
  };
  return {
    debug: (event, message, fields) => {
      if (raw?.logger?.debug) safe("debug", event, message, fields);
    },
    info: (event, message, fields) => safe("info", event, message, fields),
    warn: (event, message, fields) => safe("warn", event, message, fields),
    error: (event, message, fields) => safe("error", event, message, fields)
  };
}
function normalizeConfig(raw = {}) {
  const platform = raw.platform || detectPlatform();
  const root = import_node_path6.default.resolve(raw.root || process.cwd());
  const extensionMode = EXTENSION_MODES.has(String(raw.extensionMode)) ? String(raw.extensionMode) : "auto";
  const captchaMode = CAPTCHA_MODES.has(String(raw.captchaMode)) ? String(raw.captchaMode) : "manual";
  const out = {
    root,
    version: String(raw.version || "1.14.0"),
    gameUrl: String(raw.gameUrl || "https://fatris.fans/dapp/game"),
    permitApiBase: String(raw.permitApiBase || "https://fatris.fans/api/entry-permit").replace(/\/+$/, ""),
    fstarGameUrl: String(raw.fstarGameUrl || "https://fatris.fans/fstar/"),
    fstarApiBase: String(raw.fstarApiBase || "https://fatris.fans/api/fstar-permit").replace(/\/+$/, ""),
    platform,
    browser: {
      auto: truthy(raw.browserAuto, true),
      autoInstall: truthy(raw.browserAutoInstall, true),
      headless: truthy(raw.browserHeadless, true),
      path: String(raw.browserPath || ""),
      proxy: String(raw.browserProxy || ""),
      envVary: truthy(raw.browserEnvVary, true),
      staggerMs: clampInt(raw.browserStaggerMs, 1200, 0, 3e4),
      extensionMode,
      extensionDir: String(raw.extensionDir || "")
    },
    captcha: {
      // v1.11.0: 只有一个开关(自动识别)；求解器由脚本自动安装/调用
      autoSolve: truthy(raw.captchaAutoSolve, true),
      maxAttempts: clampInt(raw.captchaMaxAttempts, 3, 1, 10),
      backoffBaseMs: clampInt(raw.captchaBackoffMs, 1500, 100, 6e4),
      maxBackoffMs: 15e3,
      pauseMs: clampInt(raw.captchaPauseMs, 3e5, 1e3, 864e5),
      refreshBeforeRetry: true,
      solverDir: String(raw.captchaSolverDir || import_node_path6.default.join(root, SOLVER_DIR_NAME)),
      solverTimeoutMs: clampInt(raw.captchaSolverTimeoutMs, 6e4, 5e3, 6e5)
    },
    browserTimeouts: {
      pageMs: clampInt(raw.browserPageTimeoutMs, 2e4, 1e3, 12e4),
      launchMs: clampInt(raw.browserLaunchTimeoutMs, 45e3, 5e3, 3e5)
    },
    logger: makeLogger(raw)
  };
  out.captcha.maxBackoffMs = Math.max(out.captcha.maxBackoffMs, out.captcha.backoffBaseMs);
  out.profiles = {
    v9: { id: "v9", label: "V9", apiBase: out.permitApiBase, pageUrl: out.gameUrl, captchaRefreshBody: null },
    fstar: { id: "fstar", label: "FStar", apiBase: out.fstarApiBase, pageUrl: out.fstarGameUrl, captchaRefreshBody: (room) => ({ room }) }
  };
  return out;
}
var browsers = /* @__PURE__ */ new Map();
function newBrowserState(key, proxy) {
  return {
    key,
    proxy: proxy || null,
    // { id?, url, label?, timeoutMs? } 上游代理（含凭证，仅内部使用，绝不写日志）
    handle: null,
    launching: null,
    disabledUntil: 0,
    extensionChecked: false,
    extensionPending: null,
    lastError: null,
    pageFailures: 0,
    relay: null
    // 本地中继（startLocalRelay 返回）
  };
}
function reset() {
  for (const bs of browsers.values()) {
    try {
      bs.handle?.child?.kill();
    } catch {
    }
    try {
      if (bs.relay) bs.relay.close().catch(() => {
      });
    } catch {
    }
  }
  browsers = /* @__PURE__ */ new Map();
  accounts = /* @__PURE__ */ new Map();
}
function configure(raw = {}) {
  reset();
  ctx = normalizeConfig(raw);
  return getStatus();
}
function extensionDirFor() {
  const configured = ctx.browser.extensionDir;
  const candidates = [];
  if (configured) candidates.push(import_node_path6.default.resolve(ctx.root, configured));
  candidates.push(import_node_path6.default.join(ctx.root, "dist", "extension"), import_node_path6.default.join(ctx.root, "extension"));
  const def = defaultExtensionDir({ cwd: ctx.root });
  if (def) candidates.push(def);
  for (const dir of candidates) {
    try {
      if (import_node_fs7.default.existsSync(import_node_path6.default.join(dir, "manifest.json"))) return dir;
    } catch {
    }
  }
  return null;
}
function browserConfigFor(noSandbox = false) {
  return {
    browser: {
      executablePath: "",
      headless: ctx.browser.headless,
      extensionMode: ctx.browser.extensionMode,
      selectorTimeoutMs: 5e3,
      pageTimeoutMs: ctx.browserTimeouts.pageMs,
      launchTimeoutMs: ctx.browserTimeouts.launchMs,
      noSandbox: Boolean(noSandbox),
      keepOpen: false,
      userDataRoot: "browser-profiles"
    },
    network: {
      chainId: 56,
      permitBaseUrl: ctx.permitApiBase,
      gameUrl: ctx.gameUrl
    },
    logging: {}
  };
}
function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const bs of browsers.values()) {
      const child = bs?.handle?.child;
      try {
        if (child && !child.killed) child.kill();
      } catch {
      }
    }
  });
}
function maskProxyForLog(proxy) {
  if (!proxy) return "direct";
  if (proxy.label) return String(proxy.label);
  try {
    const u = new URL(proxy.url);
    return `${u.protocol}//${u.username || u.password ? "***@" : ""}${u.hostname}${u.port ? ":" + u.port : ""}`;
  } catch {
    return "proxy";
  }
}
function proxyKeyOf(proxy) {
  if (!proxy) return "direct";
  if (proxy.id) return "px_" + String(proxy.id).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24);
  let h = 2166136261;
  const s = String(proxy.url || proxy.label || "");
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return "pxh_" + (h >>> 0).toString(16);
}
var ANTI_LEAK_ARGS = [
  "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--webrtc-ip-handling-policy=disable_non_proxied_udp",
  "--disable-quic"
];
async function launchManagedBrowser(bs) {
  const preferExtension = ctx.browser.extensionMode !== "off" && !ctx.platform.isTermux;
  const usingProxy = Boolean(bs.proxy && bs.proxy.url);
  ctx.logger.info("browser_resolve", `正在定位/准备受管浏览器…${usingProxy ? "（代理出口 " + maskProxyForLog(bs.proxy) + "）" : ""}`, { auto: ctx.browser.auto, platform: ctx.platform.name, proxy: maskProxyForLog(bs.proxy) });
  const resolved = await ensureManagedBrowser({
    root: ctx.root,
    explicitPath: ctx.browser.path || null,
    autoInstall: ctx.browser.autoInstall,
    platform: ctx.platform,
    env: process.env,
    preferExtension,
    logger: ctx.logger,
    fetchImpl: fetch,
    downloadImpl: downloadFile
  });
  if (!resolved.path) {
    ctx.logger.warn("browser_unavailable", `未找到可用浏览器：${resolved.reason || "未知原因"}；不阻塞 V9 流程，改用 Node 最小请求头（仅 content-type/authorization）。可在 [18] 浏览器自动化 里设置 BROWSER_PATH 或开启自动安装。`);
    bs.disabledUntil = Date.now() + 3e5;
    bs.lastError = resolved.reason || "browser-unavailable";
    return null;
  }
  const extDir = preferExtension ? extensionDirFor() : null;
  const extNote = ctx.browser.extensionMode === "off" ? "扩展关闭" : ctx.platform.isTermux ? "Termux 强制禁用扩展" : extDir ? "扩展可用（加载结果启动后校验）" : "未找到扩展文件（auto 自动降级）";
  ctx.logger.info("browser_selected", `受管浏览器来源: ${resolved.source}${resolved.version ? " " + resolved.version : ""}；${extNote}${usingProxy ? "；出口代理 " + maskProxyForLog(bs.proxy) : ""}`);
  let launchProxy = null;
  let extraArgs = [];
  if (usingProxy) {
    try {
      if (!bs.relay) bs.relay = await startLocalRelay({ proxyUrl: bs.proxy.url, timeoutMs: bs.proxy.timeoutMs || null });
      launchProxy = { raw: bs.relay.url };
      extraArgs = ANTI_LEAK_ARGS;
    } catch (err2) {
      ctx.logger.warn("proxy_relay_failed", `代理 ${maskProxyForLog(bs.proxy)} 本地中继启动失败：${String(err2?.message || err2).slice(0, 160)}；该代理暂不可用（绝不降级直连）`);
      bs.disabledUntil = Date.now() + 6e4;
      bs.lastError = String(err2?.message || err2);
      return null;
    }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const noSandbox = attempt > 0;
    try {
      const handle = await launchBrowser({
        config: browserConfigFor(noSandbox),
        logger: ctx.logger,
        platform: ctx.platform,
        executablePath: resolved.path,
        extensionDir: extDir,
        dataDir: ctx.root,
        profileId: bs.key === "direct" ? "autofts-v9" : `autofts-${bs.key.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24)}`,
        proxy: launchProxy,
        headless: ctx.platform.isTermux ? true : ctx.browser.headless,
        ephemeral: false,
        extraArgs
      });
      if (noSandbox) ctx.logger.warn("browser_nosandbox_retry", "浏览器首次启动遇到沙箱/zygote 限制，已用 --no-sandbox 重试（仅本进程，受控隔离 profile）");
      return handle;
    } catch (err2) {
      const sandboxIssue = /sandbox|zygote|SUID|setuid|namespace/i.test(String(err2?.message || ""));
      if (attempt === 0 && sandboxIssue && !ctx.platform.isTermux) {
        ctx.logger.warn("browser_launch_sandbox_retry", `浏览器启动受沙箱限制，尝试加 --no-sandbox 重试：${String(err2.message).slice(0, 140)}`);
        continue;
      }
      ctx.logger.warn("browser_launch_failed", `受控浏览器启动失败：${String(err2.message || err2).slice(0, 220)}${usingProxy ? "（代理 " + maskProxyForLog(bs.proxy) + "）" : ""}；继续用 Node 最小请求头（不绕过官方校验）。`);
      bs.disabledUntil = Date.now() + 3e5;
      bs.lastError = String(err2.message || err2);
      return null;
    }
  }
  return null;
}
async function ensureBrowser(bs) {
  if (!ctx.browser.auto) return null;
  if (bs.handle) return bs.handle;
  if (bs.launching) return bs.launching;
  if (bs.disabledUntil && Date.now() < bs.disabledUntil) return null;
  bs.launching = (async () => {
    try {
      const handle = await launchManagedBrowser(bs);
      if (!handle) return null;
      bs.handle = handle;
      installExitHook();
      return handle;
    } catch (err2) {
      ctx.logger.warn("browser_init_failed", `浏览器初始化异常：${String(err2.message || err2).slice(0, 200)}；改用 Node 最小请求头。`);
      bs.disabledUntil = Date.now() + 3e5;
      bs.lastError = String(err2.message || err2);
      return null;
    } finally {
      bs.launching = null;
    }
  })();
  return bs.launching;
}
function browserStateFor(proxy) {
  const key = proxyKeyOf(proxy);
  let bs = browsers.get(key);
  if (!bs) {
    const p = proxy || (key === "direct" && ctx.browser.proxy ? { url: ctx.browser.proxy } : null);
    bs = newBrowserState(key, p);
    browsers.set(key, bs);
  }
  return bs;
}
function newAccount(address, profile) {
  return {
    profile,
    address: address.toLowerCase(),
    page: null,
    contextId: null,
    env: null,
    browserKey: null,
    // 当前 page 属于哪个代理浏览器（proxyKeyOf）
    proxyKey: "direct",
    // 本次许可申请应使用的代理
    proxy: null,
    // { id?, url, label?, timeoutMs? }
    client: null,
    clientTransportKind: null,
    clientTransportKey: null,
    captchaManager: null,
    pausedUntil: 0,
    pauseReason: null,
    pageFailureAt: 0,
    pageFailureKey: null
  };
}
async function ensureAccountPage(acct) {
  if (!ctx.browser.auto) return;
  const wantKey = acct.proxyKey || "direct";
  if (acct.page) {
    if (acct.browserKey === wantKey) return;
    try {
      await acct.page.close();
    } catch {
    }
    acct.page = null;
    acct.contextId = null;
    acct.browserKey = null;
  }
  if (acct.pageFailureAt && acct.pageFailureKey === wantKey && Date.now() - acct.pageFailureAt < 3e5) return;
  const bs = browserStateFor(acct.proxy || null);
  const handle = await ensureBrowser(bs);
  if (!handle) return;
  let page = null;
  let contextId = null;
  try {
    contextId = await handle.createContext();
    page = await handle.newPage({ contextId });
    if (ctx.browser.envVary) {
      const env = createEnvironmentProfile({
        seed: `autofts-v9:${acct.address}`,
        platform: ctx.platform.name,
        chromeMajor: handle.major,
        index: 0,
        headless: ctx.browser.headless
      });
      await page.applyEnvironment(env, { fullVersion: handle.fullVersion });
      acct.env = env;
    }
    const profile = ctx.profiles[acct.profile];
    page.baseUrl = profile.apiBase;
    await page.navigate(profile.pageUrl);
    await page.waitForOrigin(new URL(profile.pageUrl).origin, { timeoutMs: ctx.browserTimeouts.pageMs });
    if (!bs.extensionChecked) {
      if (!bs.extensionPending) {
        bs.extensionPending = Promise.resolve().then(() => handle.detectExtension(page)).then((extension) => {
          bs.extensionChecked = true;
          const mode = extension?.mode || ctx.browser.extensionMode;
          if (extension?.requested) ctx.logger.info("browser_extension", `扩展加载结果(${maskProxyForLog(bs.proxy)}): ${extension.loaded ? "已加载 " + (extension.id || "") : "未加载明确降级 CDP-only"}`);
          else if (mode === "on") ctx.logger.warn("browser_extension", "显式要求扩展但未请求加载，将按扩展加载失败处理");
        }).catch((err2) => {
          bs.extensionChecked = true;
          ctx.logger.warn("browser_extension_failed", `扩展加载失败：${String(err2.message || err2).slice(0, 200)}；继续时按 CDP-only/Node 最小请求头处理`);
          if (ctx.browser.extensionMode === "on") {
            bs.lastError = String(err2.message || err2);
            bs.disabledUntil = Date.now() + 3e5;
          }
        }).finally(() => {
          bs.extensionPending = null;
        });
      }
      await bs.extensionPending;
    }
    if (ctx.browser.extensionMode === "on" && !handle.extension?.loaded) {
      throw new FatrisError("EXTENSION_LOAD_FAILED", "显式要求加载扩展，但扩展没有加载成功；请检查 EXTENSION_DIR/浏览器是否支持 --load-extension");
    }
    acct.page = page;
    acct.contextId = contextId;
    acct.browserKey = wantKey;
    ctx.logger.info("browser_page_ready", `${profile.label} 账号浏览器上下文已就绪${bs.proxy ? `（出口代理 ${maskProxyForLog(bs.proxy)}）` : ""}${acct.env ? `（环境画像 ${acct.env.locale}/${acct.env.timezone}，${acct.env.viewport.width}×${acct.env.viewport.height}）` : ""}`);
  } catch (err2) {
    try {
      await page?.close();
    } catch {
    }
    acct.page = null;
    acct.contextId = null;
    acct.browserKey = null;
    acct.pageFailureAt = Date.now();
    acct.pageFailureKey = wantKey;
    bs.pageFailures++;
    ctx.logger.warn("browser_page_failed", `${ctx.profiles[acct.profile].label} 账号浏览器上下文初始化失败：${String(err2.message || err2).slice(0, 220)}；该账号本次改用 Node 最小请求头（不绕过官方校验）。`);
    if (bs.pageFailures >= 2 || ctx.browser.extensionMode === "on") {
      const h = bs.handle;
      bs.handle = null;
      try {
        await h?.close();
      } catch {
      }
      bs.disabledUntil = Date.now() + 3e5;
    }
  }
}
function captchaFor(acct) {
  if (acct.captchaManager) return acct.captchaManager;
  const config = { captcha: ctx.captcha };
  const strategy = ctx.captcha.autoSolve ? createAutoStrategy({ solverDir: ctx.captcha.solverDir, logger: ctx.logger, timeoutMs: ctx.captcha.solverTimeoutMs }) : createDisabledStrategy();
  const manager = new CaptchaManager({
    config,
    logger: ctx.logger,
    strategy,
    onState: (state) => {
      if (state.pausedUntil) {
        acct.pausedUntil = Number(state.pausedUntil) || acct.pausedUntil;
        acct.pauseReason = state.pauseReason || acct.pauseReason;
      } else if (state.lastStatus === "accepted") {
        acct.pausedUntil = 0;
        acct.pauseReason = null;
      }
    }
  });
  acct.captchaManager = manager;
  return manager;
}
function deterministicDelay(address, room, round) {
  if (!ctx.browser.staggerMs) return 0;
  const text = `${address}|${room}|${round}`;
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.floor((h >>> 0) / 4294967296 * ctx.browser.staggerMs);
}
function pageTransportFor(acct) {
  return {
    kind: "page",
    async request({ path: requestPath, body, token = null }) {
      const res = await acct.page.postPermitApi({
        path: requestPath,
        body,
        token,
        preferExtension: ctx.browser.extensionMode !== "off"
      });
      return { status: res.status, body: res.body };
    }
  };
}
function createProxiedTransport({ baseUrl, proxyUrl, timeoutMs = 3e4, strict = false, fallbackDirect = false, headersBuilder = null, logger = null }) {
  const base = String(baseUrl).replace(/\/+$/, "");
  return {
    kind: "proxy",
    async request({ path: requestPath, body, token = null }) {
      const headers = headersBuilder ? headersBuilder({ path: requestPath, body, token }) : buildMinimalHeaders({ token });
      const payload = JSON.stringify(body ?? {});
      try {
        const r = await requestViaProxy({ proxyUrl, url: `${base}${requestPath}`, method: "POST", headers, body: payload, timeoutMs });
        let parsed = r.text;
        try {
          parsed = r.text ? JSON.parse(r.text) : {};
        } catch {
        }
        return { status: r.status, body: parsed };
      } catch (err2) {
        if (strict || !fallbackDirect) {
          throw new FatrisError("PROXY_NETWORK_ERROR", `代理请求失败（严格模式，不降级直连）：${String(err2?.message || err2).slice(0, 160)}`, { cause: err2, retryable: true });
        }
        logger?.warn?.("proxy_failed_direct_fallback", "代理请求失败，按默认策略降级直连并告警", { errorCode: err2?.code || "PROXY_ERROR", detail: String(err2?.message || err2).slice(0, 120) });
        try {
          const resp = await fetch(`${base}${requestPath}`, { method: "POST", headers, body: payload, signal: AbortSignal.timeout(timeoutMs) });
          const text = await resp.text();
          let parsed = text;
          try {
            parsed = text ? JSON.parse(text) : {};
          } catch {
          }
          return { status: resp.status, body: parsed };
        } catch (e2) {
          throw new FatrisError("PERMIT_NETWORK_ERROR", `许可服务网络错误：${e2.message}`, { cause: e2, retryable: true });
        }
      }
    }
  };
}
async function acquirePermit({ profile = "v9", address, privateKey, room, expectedRound, proxy = null, proxyUrl = null, proxyStrict = false, proxyFallbackDirect = false } = {}) {
  if (!ctx) throw new FatrisError("V9_NOT_CONFIGURED", "V9/FStar 许可引擎尚未配置");
  const profileId = String(profile || "v9").toLowerCase();
  const star = ctx.profiles[profileId];
  if (!star) throw new FatrisError("PROFILE_INVALID", `未知的许可通道: ${profileId}`);
  const addr = String(address || "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) throw new FatrisError("WALLET_REQUIRED", "缺少有效钱包地址");
  if (!privateKey) throw new FatrisError("WALLET_REQUIRED", "缺少钱包私钥");
  const roomNumber = Number(room);
  if (!Number.isInteger(roomNumber) || roomNumber < 0 || roomNumber > 255) throw new FatrisError("ROOM_INVALID", "房间号无效");
  const exp = String(expectedRound ?? "");
  if (!/^\d+$/.test(exp) || BigInt(exp) <= 0n) throw new FatrisError("ROUND_REQUIRED", "缺少当前开放的 expectedRound");
  const walletKey = addr.toLowerCase();
  const key = `${profileId}|${walletKey}`;
  let acct = accounts.get(key);
  if (!acct) {
    acct = newAccount(addr, profileId);
    accounts.set(key, acct);
  }
  if (acct.pausedUntil && acct.pausedUntil > Date.now()) {
    throw new CaptchaPausedError(`${star.label} 验证码暂停窗口内（原因: ${acct.pauseReason || "paused"}），到期后自动恢复`, { pausedUntil: acct.pausedUntil, reason: acct.pauseReason || "paused" });
  }
  const delay = deterministicDelay(`${profileId}|${walletKey}`, roomNumber, exp);
  if (delay > 0) await sleep(delay);
  let proxySpec = null;
  if (proxy && typeof proxy === "object") proxySpec = { id: proxy.id || null, url: proxy.url || proxy.proxy || proxy.server || null, label: proxy.label || null, timeoutMs: proxy.timeoutMs || null };
  else if (proxy) proxySpec = { url: String(proxy) };
  else if (proxyUrl) proxySpec = { url: String(proxyUrl) };
  if (proxySpec && !proxySpec.url) proxySpec = null;
  acct.proxy = proxySpec;
  acct.proxyKey = proxyKeyOf(proxySpec);
  if (ctx.browser.auto) await ensureAccountPage(acct);
  let transport;
  const pageUsable = Boolean(acct.page) && acct.browserKey === acct.proxyKey;
  if (pageUsable) {
    transport = pageTransportFor(acct);
  } else if (proxySpec) {
    transport = createProxiedTransport({
      baseUrl: star.apiBase,
      proxyUrl: proxySpec.url,
      timeoutMs: proxySpec.timeoutMs || 3e4,
      strict: Boolean(proxyStrict),
      fallbackDirect: proxyFallbackDirect === true,
      headersBuilder: ({ token }) => buildMinimalHeaders({ token }),
      logger: ctx.logger
    });
  } else {
    transport = createNodeTransport({
      baseUrl: star.apiBase,
      fetchImpl: fetch,
      timeoutMs: 3e4,
      headersBuilder: ({ token }) => buildMinimalHeaders({ token })
    });
  }
  if (!acct.client || acct.clientTransportKind !== transport.kind) {
    const wallet = new LocalWalletAdapter({ privateKey });
    if (wallet.address.toLowerCase() !== walletKey) throw new FatrisError("WALLET_ADDRESS_MISMATCH", "私钥与账号地址不一致，拒绝签名");
    acct.client = new EntryPermitClient({
      baseUrl: star.apiBase,
      walletAddress: addr,
      wallet,
      transport,
      logger: ctx.logger,
      maxAuthRetries: 1,
      captchaManager: captchaFor(acct),
      captchaRefreshBody: star.captchaRefreshBody
    });
    acct.clientTransportKind = transport.kind;
  } else {
    acct.client.transport = transport;
    acct.client.captchaManager = captchaFor(acct);
  }
  let raw;
  const runPermit = async () => {
    try {
      return await acct.client.getPermit(roomNumber, { captchaManager: captchaFor(acct) });
    } catch (err2) {
      if (err2?.code === "CAPTCHA_PAUSED" || err2?.code === "USER_CANCELLED" || err2?.code === "CAPTCHA_STRATEGY_DISABLED" || err2?.code === "MANUAL_UNAVAILABLE" || err2?.code === "CAPTCHA_SOLVER_UNAVAILABLE") {
        const snap = acct.captchaManager?.snapshot?.() || {};
        acct.pausedUntil = Number(err2.pausedUntil || snap.pausedUntil) || Date.now() + ctx.captcha.pauseMs;
        acct.pauseReason = err2.reason || snap.pauseReason || err2.code || "paused";
        ctx.logger.warn("captcha_paused_account", `[${star.label}] 账号 ${addr.slice(0, 10)}… 验证码暂停约 ${Math.ceil((acct.pausedUntil - Date.now()) / 1e3)} 秒（原因 ${acct.pauseReason}）；不影响其他账号和其他星。`);
      }
      throw err2;
    }
  };
  const prevLock = acct.lock || Promise.resolve();
  const chained = prevLock.then(runPermit, runPermit);
  acct.lock = chained.catch(() => {
  });
  raw = await chained;
  const valid = validatePermit(raw, { wallet: addr, room: roomNumber, expectedRound: exp, nowSec: Math.floor(Date.now() / 1e3) });
  return { profile: profileId, permit: valid.permit, signature: valid.signature };
}
function getStatus() {
  if (!ctx) return { configured: false };
  const bsList = [...browsers.values()];
  const main = browsers.get("direct") || bsList[0] || null;
  const extHandle = main && main.handle && main.handle.extension ? main.handle.extension : bsList.find((b) => b.handle && b.handle.extension)?.handle.extension || null;
  return {
    configured: true,
    version: ctx.version,
    browserAuto: ctx.browser.auto,
    browserReady: bsList.some((bs) => Boolean(bs.handle)),
    browserDisabledUntil: main?.disabledUntil || 0,
    browsers: bsList.map((bs) => ({
      key: bs.key,
      proxy: maskProxyForLog(bs.proxy),
      ready: Boolean(bs.handle),
      disabledUntil: bs.disabledUntil || 0,
      lastError: bs.lastError || null,
      tunnels: bs.relay ? bs.relay.stats.tunnels : 0,
      relayFailed: bs.relay ? bs.relay.stats.failed : 0
    })),
    extension: extHandle ? {
      mode: extHandle.mode || ctx.browser.extensionMode,
      requested: Boolean(extHandle.requested),
      loaded: Boolean(extHandle.loaded),
      id: extHandle.id || null,
      degraded: Boolean(extHandle.degraded),
      degradedReason: extHandle.degradedReason || null
    } : null,
    accounts: [...accounts.values()].map((a) => ({
      profile: a.profile,
      address: a.address,
      page: Boolean(a.page),
      transport: a.page ? "page" : "node",
      proxy: a.proxyKey || "direct",
      pausedUntil: a.pausedUntil || 0,
      envId: a.env?.id || null
    })),
    lastError: main?.lastError || null
  };
}
async function close() {
  const list = [...browsers.values()];
  browsers = /* @__PURE__ */ new Map();
  for (const bs of list) {
    const h = bs.handle;
    bs.handle = null;
    if (h) {
      try {
        await h.close();
      } catch {
      }
    }
    if (bs.relay) {
      try {
        await bs.relay.close();
      } catch {
      }
      bs.relay = null;
    }
  }
  accounts = /* @__PURE__ */ new Map();
}
var _test = {
  extractZipBuffer,
  getChromeForTestingInfo,
  resolveSystemBrowser,
  ensureManagedBrowser,
  downloadFile,
  buildEnvironmentInitScript,
  createEnvironmentProfile,
  parseCaptchaDetails,
  validatePermit,
  deterministicDelay: (...args) => deterministicDelay(...args),
  createProxiedTransport
};
var ops = ops_exports;
globalThis.__FTSV9 = {
  configure,
  acquirePermit,
  getStatus,
  close,
  ops: ops_exports,
  _test
};
var entry_default = globalThis.__FTSV9;
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  OPS,
  _test,
  acquirePermit,
  close,
  configure,
  getStatus,
  ops
});
})();
'use strict';
/**
 * FTS 多账号自动打金 - 加固版核心引擎（版本与发行包 VERSION 一致）
 * 模式: run(默认) | dry-run(只预演不上链) | selftest(只读体检, 不发任何交易)
 */

// ---------------- 依赖检查 ----------------
// 必须在 require('ethers') 之前替换全局 WebSocket：
// Node 22+ 内置的 WebSocket 只有 addEventListener，没有 .on()，而 ethers 在
// 模块加载时就把 getGlobal().WebSocket 存成了常量(_WebSocket)，之后再改全局已经无效。
try {
  const __ws = require('ws');
  const __WS = __ws.WebSocket || __ws;
  if (__WS && __WS.prototype && typeof __WS.prototype.on === 'function') globalThis.WebSocket = __WS;
} catch (e) { /* 没装 ws: 后面会退回 HTTP 轮询 */ }

let ethers;
try {
  ethers = require('ethers');
} catch (e) {
  console.error('\x1b[31m[FATAL] 缺少 ethers 依赖: ' + e.message + '\x1b[0m');
  console.error('\x1b[33m修复: cd ' + __dirname + ' && npm install ethers@6\x1b[0m');
  process.exit(20);
}

const fs = require('fs');
const path = require('path');
const { execFile, exec } = require('child_process');
// v1.9.0: V9/FStar 许可与受管浏览器引擎。构建产物把 src/v9.js 内嵌在同一次注入中并先执行；
// 源码直接运行时则从同目录 require。缺失时核心仍可做只读体检，但会拒绝真实入场。
const V9ENGINE = globalThis.__FTSV9 || (() => {
  try { return require('./v9.js'); } catch (e) { return null; }
})();

const MODE = process.argv[2] || 'run';
const DRY_RUN = MODE === 'dry-run';
const SELFTEST = MODE === 'selftest';
// v1.7.1: 引擎日志版本与发行包版本统一，不再出现两套互不相同的版本号。
// 外壳脚本把 VERSION 文件的内容通过 FTS_APP_VERSION 注入；单独运行 core.js 时回落到 1.14.0。
const APP_VERSION = process.env.FTS_APP_VERSION || '1.14.0';
const VERSION = APP_VERSION;
// 提示文案里的启动命令: Windows 上应显示 .ps1 的写法
const LAUNCH = process.env.FTS_LAUNCHER === 'ps1'
  ? 'powershell -ExecutionPolicy Bypass -File autofts.ps1'
  : (process.env.FTS_LAUNCHER === 'bash'
    ? 'bash autofts.sh'
    : (process.platform === 'win32' ? 'powershell -ExecutionPolicy Bypass -File autofts.ps1' : 'bash autofts.sh'));

const ROOT = __dirname;
const LOG_DIR = path.join(ROOT, 'logs');
const WALLETS_FILE = path.join(ROOT, 'wallets.json');
const CONFIG_FILE = path.join(ROOT, 'config.json');

const num = (v, d) => (v === undefined || v === null || v === '' ? d : Number(v));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------- 配置 ----------------
// config.json 容错: 手改配置写错(比如把数组写成字符串、JSON 语法错误)时
// 不能让整个引擎崩掉，而是报错提示并用默认值继续跑
let userCfg = {};
let cfgProblems = [];
try {
  const raw = fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, '');
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) userCfg = parsed;
    else cfgProblems.push('config.json 顶层必须是对象，已忽略');
  } catch (e) {
    cfgProblems.push(`config.json 不是合法 JSON: ${e.message} (已使用全部默认配置)`);
  }
} catch (e) { /* 没有 config.json 是正常的 */ }

// 类型安全读取：类型不对就用默认值，绝不抛异常
function cfgArr(v, dflt, name) {
  if (v === undefined || v === null) return dflt;
  if (Array.isArray(v)) return v;
  if (typeof v === 'string') return v.split(',').map(s => s.trim()).filter(Boolean);
  cfgProblems.push(`config.json 的 ${name} 应该是数组或逗号分隔字符串，当前是 ${typeof v}，已用默认值 ${JSON.stringify(dflt)}`);
  return dflt;
}
function cfgNum(v, dflt, name) {
  if (v === undefined || v === null || v === '') return dflt;
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  cfgProblems.push(`config.json 的 ${name} 应该是数字，当前是 "${v}"，已用默认值 ${dflt}`);
  return dflt;
}
function cfgStr(v, dflt, name) {
  if (v === undefined || v === null || v === '') return dflt;
  if (typeof v === 'string') return v;
  cfgProblems.push(`config.json 的 ${name} 应该是字符串，当前是 ${typeof v}，已用默认值`);
  return dflt;
}
function cfgBool(v, dflt, name) {
  if (v === undefined || v === null || v === '') return dflt;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'string') {
    const s = v.trim().toLowerCase();
    if (['1', 'true', 'yes', 'y', 'on'].includes(s)) return true;
    if (['0', 'false', 'no', 'n', 'off'].includes(s)) return false;
  }
  cfgProblems.push(`config.json 的 ${name} 应为布尔(true/false)，当前值无法识别，已用默认值 ${dflt}`);
  return dflt;
}

const ZERO_ADDR = '0x0000000000000000000000000000000000000000';

// v1.11.0: 站点入口统一从 GAME_URL（主域名或域名下任意网页）推导；
// 子币门户、市场页、许可 API 默认都跟随同一域名，不再需要用户逐个设置。
function siteOriginOf(raw, fallback = 'https://fatris.fans') {
  try { return new URL(String(raw)).origin; } catch (e) { return fallback; }
}
const SITE_ORIGIN = siteOriginOf(process.env.FTS_GAME_URL || userCfg.GAME_URL || 'https://fatris.fans/dapp/game');
const SITE_IS_DEFAULT_ORIGIN = SITE_ORIGIN === 'https://fatris.fans';
const DEFAULT_SITE_URL = (pathname, official) => SITE_IS_DEFAULT_ORIGIN ? official : SITE_ORIGIN + pathname;

const CFG = {
  // v1.9.0: 官网主队列已切到 V9；旧 V8 地址 0xe2E7... 仍可只读，但不再是入场默认。
  // 如果旧 config.json 显式存了旧 QUEUE_ADDR，不会自动覆盖（迁移时请删除该字段或改成 V9 地址）。
  // v1.11.0: SITE_DISCOVERY=true 时会从 GAME_URL 所在站点的 bundle 自动探测最新地址（见 discoverSiteConfig）。
  QUEUE_ADDR: process.env.FTS_QUEUE_ADDR || cfgStr(userCfg.QUEUE_ADDR, '0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E', 'QUEUE_ADDR'),
  RISK_CONTROL_ADDR: process.env.FTS_RISK_CONTROL_ADDR || cfgStr(userCfg.RISK_CONTROL_ADDR, '0x360a717f016c6e4D0D2C13B2B0E7F012e9Eb4deb', 'RISK_CONTROL_ADDR'),
  ENTRY_VERIFIER_ADDR: process.env.FTS_ENTRY_VERIFIER_ADDR || cfgStr(userCfg.ENTRY_VERIFIER_ADDR, '0x1f8D57Ed0887db9f34a82666A97F1Cf950e38942', 'ENTRY_VERIFIER_ADDR'),
  PERMIT_API_BASE: (process.env.FTS_PERMIT_API_BASE || cfgStr(userCfg.PERMIT_API_BASE, DEFAULT_SITE_URL('/api/entry-permit', 'https://fatris.fans/api/entry-permit'), 'PERMIT_API_BASE')).replace(/\/+$/, ''),
  USDT_ADDR: process.env.FTS_USDT_ADDR || cfgStr(userCfg.USDT_ADDR, '0x55d398326f99059fF775485246999027B3197955', 'USDT_ADDR'),
  // FTS 母币（V9 中奖兑换报价 / FStar 门票用）；与 FSTAR_FTS_ADDR 指向同一个官方代币
  FTS_TOKEN_ADDR: process.env.FTS_TOKEN_ADDR || cfgStr(userCfg.FTS_TOKEN_ADDR, '0xe27023ef180541ce8dce4f507c7914b1f59fd96c', 'FTS_TOKEN_ADDR'),
  // 老系统队列: 老额度 >= 阈值后在这里 formLP 组矿机，固定 100U(与额度多少无关)
  MINER_QUEUE_ADDR: process.env.FTS_MINER_QUEUE || cfgStr(userCfg.MINER_QUEUE_ADDR, '0x94DbcCFC460FA428755F0392ff282B83696B277d', 'MINER_QUEUE_ADDR'),
  // 矿机金库(新版 v8 / 老版)，用于领取矿机每日释放的 FTS
  MINING_VAULT_ADDR: process.env.FTS_MINING_VAULT || cfgStr(userCfg.MINING_VAULT_ADDR, '0xeC388916991332C71548E9911A73802f0F459EC5', 'MINING_VAULT_ADDR'),
  LEGACY_MINING_ADDR: process.env.FTS_LEGACY_MINING || cfgStr(userCfg.LEGACY_MINING_ADDR, '0xa710e7e87efc10dc4d9d22dc6446c66f0897d868', 'LEGACY_MINING_ADDR'),
  CHAIN_ID: cfgNum(process.env.FTS_CHAIN_ID ?? userCfg.CHAIN_ID, 56, 'CHAIN_ID'),
  // v1.13.0 官网对齐: 房间编号随官方运营安排变化 —— 2026-12-23 起 V9 主房是 Room 3 (10U·200席·4中奖)，
  // Room 1 (50U) 在 15:00/20:00 晚场开放，Room 0/2 停用。ROOMS_AUTO=true(默认) 时启动后会读取链上
  // roomCount() 并把 0..roomCount-1 全部纳入(官网大厅就是按 roomCount 逐个房间展示)，不再写死房间号。
  // ROOMS 仍可作为额外/回退清单；ROOMS_AUTO=false 时严格只用 ROOMS。
  ROOMS_AUTO: cfgBool(process.env.FTS_ROOMS_AUTO ?? userCfg.ROOMS_AUTO, true, 'ROOMS_AUTO'),
  ROOMS: (process.env.FTS_ROOMS
    ? process.env.FTS_ROOMS.split(',').map(s => Number(s.trim())).filter(n => !isNaN(n))
    : cfgArr(userCfg.ROOMS, [0, 1, 2, 3], 'ROOMS').map(Number).filter(n => !isNaN(n))),
  ROOM_COUNT_MAX: 16,
  HTTP_POOL: process.env.FTS_HTTP_POOL
    ? process.env.FTS_HTTP_POOL.split(',').map(s => s.trim()).filter(Boolean)
    : cfgArr(userCfg.HTTP_POOL, [
      // 2026-11-29 真实链全量基准测试(test/real/bench.js) + 100 账号压测后定稿,
      // 15 节点(9 官方 + 6 公共)。入池标准: ①三项加严探测(getBlockNumber + USDT
      // decimals + 队列 roomCount eth_call); ②并发 4~20 压测 p95 稳定零错误;
      // ③4 路并发脆弱筛查; ④revert data 完整性(不剥离 revert data)。
      // 官方 dataseed 系全部并发 20 无拐点(p95 200~350ms)。
      'https://bsc-dataseed3.bnbchain.org',      // c20 平台期 p95~215ms
      'https://bsc-dataseed4.bnbchain.org',      // c20 平台期 p95~215ms
      'https://bsc-dataseed.bnbchain.org',       // c20 平台期 p95~220ms(偶发尖刺)
      'https://bsc-dataseed1.bnbchain.org',      // c20 平台期 p95~210ms
      'https://bsc-dataseed2.bnbchain.org',      // c20 平台期 p95~220ms
      'https://bsc-dataseed2.defibit.io',        // c14 全过 p95~1.15s
      'https://bsc-dataseed3.defibit.io',        // c8 全过 p95~1.4s
      'https://bsc-dataseed3.ninicoin.io',       // c14 全过 p95~1.1s
      'https://bsc-dataseed2.ninicoin.io',       // c8 全过 p95~1.2s
      'https://bsc-rpc.publicnode.com',          // 无429 p95 230~900ms 波动
      'https://bsc.publicnode.com',              // 无429 p95 250~900ms 波动
      'https://rpc-bsc.48.club',                 // 拐点16 -> 慢档12 安全
      'https://bsc-mainnet.public.blastapi.io',  // c20 平台期 p95~400ms
      'https://bsc.rpc.blxrbdn.com',             // c20 内稳定 p95~400ms
      'https://56.rpc.thirdweb.com'              // 拐点14 -> 慢档12 安全(批量请求会 413, 已全局禁用合批)
      // 实测剔除(2026-11-29 基准测试 + 100 账号真实链压测):
      // bsc.blockrazor.xyz: 串行最快(180ms)但负载下会把 revert 的 data 剥掉
      //   ("missing revert data" 50/420 次), 破坏领取终态/瞬态分类 -> 一票否决;
      //   持续风暴下另有高错误率(e16~e43/60)。启动探测已加"revert data 完整性筛查"。
      // bsc.drpc.org(HTTP): 串行正常, 但并发>=2 时 100% 返回 "400 Bad Request"(c4/c8 全灭)。
      //   启动探测已加"并发脆弱筛查"(4 路并发)自动拦这类节点; WSS 正常, 保留在 WSS_POOL。
      // bsc.rpc.sentio.xyz: 连接失败(AggregateError), 多网络复测不通。
      // bsc.meowrpc.com: 读 USDT 能过但读队列合约报 "The method eth_call is not supported."。
      // bsc-dataseed1.defibit.io / bsc-dataseed1.ninicoin.io: getBlockNumber 即超时。
      // 1rpc.io/bnb: eth_call 14.6s 远超探测阈值; rpc.ankr.com/bsc、bscrpc.com(401)、
      // tenderly 系(404)、bsc-pokt.nodies.app(403)、omniatech/gateway.fm/llamarpc(超时或DNS)均不可用。
      // pocket.network 高并发频繁 429, 维持剔除。
    ], 'HTTP_POOL').map(s => String(s).trim()).filter(Boolean),
  WSS_POOL: process.env.FTS_WSS_POOL
    ? process.env.FTS_WSS_POOL.split(',').map(s => s.trim()).filter(Boolean)
    : cfgArr(userCfg.WSS_POOL, [
      // 2026-11-29 复测: 以下 3 个 WSS 握手 + eth_subscribe(newHeads) 全部正常。
      // drpc 的 WSS 正常(HTTP 并发脆弱不影响 WS), 保留。
      // meowrpc/blastapi(403)/blockrazor(非ws)/48.club(400) 的 WSS 仍不可用，维持移除。
      'wss://bsc-rpc.publicnode.com',
      'wss://bsc.publicnode.com',
      'wss://bsc.drpc.org'
    ], 'WSS_POOL').map(s => String(s).trim()).filter(Boolean),

  // v1.14.0 (1.txt #7): 不再人为收窄抢位区间。默认 [0, 220)：官方房间最大 200 席，
  // 只要还没满员就尽早入场(成功率最高)；需要"卡后段"的用户仍可在 config.json/向导自行设置区间。
  SNIPE_MIN_COUNT: cfgNum(process.env.FTS_MIN_COUNT ?? userCfg.SNIPE_MIN_COUNT, 0, 'SNIPE_MIN_COUNT'),
  SNIPE_MAX_COUNT: cfgNum(process.env.FTS_MAX_COUNT ?? userCfg.SNIPE_MAX_COUNT, 220, 'SNIPE_MAX_COUNT'),
  SNIPE_DELAY_MS: cfgNum(process.env.FTS_DELAY_MS ?? userCfg.SNIPE_DELAY_MS, 0, 'SNIPE_DELAY_MS'),
  CLAIM_INTERVAL_MS: cfgNum(process.env.FTS_CLAIM_MS ?? userCfg.CLAIM_INTERVAL_MS, 20000, 'CLAIM_INTERVAL_MS'),
  CLAIM_LOOKBACK: cfgNum(process.env.FTS_CLAIM_LOOKBACK ?? userCfg.CLAIM_LOOKBACK, 20, 'CLAIM_LOOKBACK'),
  POLL_INTERVAL_MS: cfgNum(process.env.FTS_POLL_MS ?? userCfg.POLL_INTERVAL_MS, 1500, 'POLL_INTERVAL_MS'),
  WS_STALE_MS: cfgNum(process.env.FTS_WS_STALE_MS ?? userCfg.WS_STALE_MS, 45000, 'WS_STALE_MS'),
  RPC_TIMEOUT_MS: cfgNum(process.env.FTS_RPC_TIMEOUT_MS, 12000, 'RPC_TIMEOUT_MS'),
  // 节点探测专用超时: 比正式 RPC 短，坏节点快速淘汰，不让 rotate/pickBest 卡 12 秒
  PROBE_TIMEOUT_MS: cfgNum(process.env.FTS_PROBE_TIMEOUT_MS ?? userCfg.PROBE_TIMEOUT_MS, 5000, 'PROBE_TIMEOUT_MS'),
  MAX_RPC_RETRY: cfgNum(process.env.FTS_RPC_RETRY, 3, 'MAX_RPC_RETRY'),
  TX_WAIT_MS: cfgNum(process.env.FTS_TX_WAIT_MS, 90000, 'TX_WAIT_MS'),
  GAS_MULT: cfgNum(process.env.FTS_GAS_MULT ?? userCfg.GAS_MULT, 1.25, 'GAS_MULT'),
  // 下限要低于默认的固定价(0.05)，否则 capGwei 会把 0.05 悄悄顶到下限
  GAS_MIN_GWEI: cfgNum(process.env.FTS_GAS_MIN_GWEI ?? userCfg.GAS_MIN_GWEI, 0.01, 'GAS_MIN_GWEI'),
  GAS_MAX_GWEI: cfgNum(process.env.FTS_GAS_MAX_GWEI ?? userCfg.GAS_MAX_GWEI, 10, 'GAS_MAX_GWEI'),
  // 手续费默认"固定 0.05 gwei"。
  // 约定: config.json 里 GAS_GWEI 缺省 = 用默认 0.05；显式写 null = 自动模式(按链上价上浮)
  GAS_FIXED_GWEI: (() => {
    const raw = process.env.FTS_GAS_GWEI ?? userCfg.GAS_GWEI;
    if (raw === null) return null;                                   // 显式 null -> 自动
    if (raw === undefined || raw === '') return 0.05;                // 未配置 -> 默认固定 0.05
    const n = Number(raw);
    if (!Number.isFinite(n)) return 0.05;
    if (n <= 0) {
      // 0 gas 在 BSC 上根本不会被打包，别让用户以为设置生效了
      cfgProblems.push(`GAS_GWEI(${raw}) 必须大于 0，已按默认 0.05 gwei 处理`);
      return 0.05;
    }
    return n;
  })(),
  GAS_LIMIT_CAP: cfgNum(process.env.FTS_GAS_CAP, 800000, 'GAS_LIMIT_CAP'),
  // gasLimit 预估余量(%): 正常交易按 gasUsed 收费不受影响，但 revert 会烧掉整个 gasLimit。
  // 105% 足够覆盖轻微状态变化，避免原 125% 在 revert 时多烧 20%。
  GAS_LIMIT_BUFFER: cfgNum(process.env.FTS_GAS_BUFFER ?? userCfg.GAS_LIMIT_BUFFER, 105, 'GAS_LIMIT_BUFFER'),
  // 交易类型: auto=运行时探测链是否支持 EIP-1559 / 0=强制 Legacy / 2=强制 1559
  TX_TYPE: String(process.env.FTS_TX_TYPE || userCfg.TX_TYPE || 'auto').toLowerCase(),
  PRIORITY_MAX_GWEI: cfgNum(process.env.FTS_PRIORITY_GWEI ?? userCfg.PRIORITY_MAX_GWEI, 1.5, 'PRIORITY_MAX_GWEI'),
  // v1.11.0 授权模式（默认 infinite）:
  //   infinite = 有无限授权就给无限(MaxUint256)，一次授权长期可用；若代币/合约拒绝无限，自动回落 webpage 行为
  //   webpage  = 跟随官网页面: V9 授权恰好 1 场票价；FStar 授权官网默认档位(10 场票价)
  //   rounds / usd = 旧版有限额度（兼容保留，受 APPROVE_MAX_ROUNDS / APPROVE_MAX_USD 上限约束）
  APPROVE_MODE: String(process.env.FTS_APPROVE_MODE || userCfg.APPROVE_MODE || 'infinite').toLowerCase(),
  APPROVE_USD: process.env.FTS_APPROVE_USD !== undefined || userCfg.APPROVE_USD !== undefined
    ? cfgNum(process.env.FTS_APPROVE_USD ?? userCfg.APPROVE_USD, 0, 'APPROVE_USD')
    : null,                                   // null = 自动按票价 × APPROVE_ROUNDS
  APPROVE_ROUNDS: cfgNum(process.env.FTS_APPROVE_ROUNDS ?? userCfg.APPROVE_ROUNDS, 1, 'APPROVE_ROUNDS'),
  APPROVE_MAX_ROUNDS: cfgNum(process.env.FTS_APPROVE_MAX_ROUNDS ?? userCfg.APPROVE_MAX_ROUNDS, 3, 'APPROVE_MAX_ROUNDS'),
  APPROVE_MAX_USD: cfgNum(process.env.FTS_APPROVE_MAX_USD ?? userCfg.APPROVE_MAX_USD, 100, 'APPROVE_MAX_USD'),
  // FStar 官网默认授权档位是 10 场（选项: 1 场 / 10 场推荐 / 40 场 / 长期免授）；回落 webpage 时按官网默认 10 场
  FSTAR_APPROVE_WEB_ROUNDS: cfgNum(process.env.FTS_FSTAR_APPROVE_WEB_ROUNDS ?? userCfg.FSTAR_APPROVE_WEB_ROUNDS, 10, 'FSTAR_APPROVE_WEB_ROUNDS'),
  // 每日场次限制(v1.11.0 语义): 数值 0 就是 0 场(不允许入场)；"不限"必须用开关关闭限制(ENABLED=false)。
  // 兼容旧配置: ENABLED 未显式设置时，旧版 DAILY_ENTRY_LIMIT>0 → 启用；旧版 0/缺省 → 关闭(不限)。
  DAILY_ENTRY_LIMIT_ENABLED: (() => {
    const raw = process.env.FTS_DAILY_ENTRY_LIMIT_ENABLED ?? userCfg.DAILY_ENTRY_LIMIT_ENABLED;
    if (raw !== undefined && raw !== null && raw !== '') return cfgBool(raw, false, 'DAILY_ENTRY_LIMIT_ENABLED');
    const legacy = Number(process.env.FTS_DAILY_ENTRY_LIMIT ?? userCfg.DAILY_ENTRY_LIMIT ?? 0);
    return legacy > 0;
  })(),
  DAILY_ENTRY_LIMIT: cfgNum(process.env.FTS_DAILY_ENTRY_LIMIT ?? userCfg.DAILY_ENTRY_LIMIT, 0, 'DAILY_ENTRY_LIMIT'),
  // 中奖后是否自动领取矿机额度(claimWin)。中奖与否由 Chainlink VRF 随机决定，脚本无法干预。
  CLAIM_WIN: (() => {
    const raw = process.env.FTS_CLAIM_WIN ?? userCfg.CLAIM_WIN;
    if (raw === undefined || raw === null || raw === '') return true;
    return !(raw === false || raw === 0 || raw === '0' || raw === 'false' || raw === 'off');
  })(),
  // ---- 组矿机(老系统固定 100U 接口 formLP) ----
  MINER_ENABLED: (() => {
    const raw = process.env.FTS_MINER_ENABLED ?? userCfg.MINER_ENABLED;
    if (raw === undefined || raw === null || raw === '') return false;
    return !(raw === false || raw === 0 || raw === '0' || raw === 'false' || raw === 'off');
  })(),
  MINER_USD: cfgNum(process.env.FTS_MINER_USD ?? userCfg.MINER_USD, 100, 'MINER_USD'),
  // 组矿机模式: old=只用老额度(固定 MINER_USD)、new=只用新版额度(按额度实额支付)、both=两者都组
  MINER_MODE: String(process.env.FTS_MINER_MODE || userCfg.MINER_MODE || 'old').toLowerCase(),
  MINER_ROOM: cfgNum(process.env.FTS_MINER_ROOM ?? userCfg.MINER_ROOM, 0, 'MINER_ROOM'),
  MINER_CHECK_MS: cfgNum(process.env.FTS_MINER_CHECK_MS ?? userCfg.MINER_CHECK_MS, 60000, 'MINER_CHECK_MS'),
  // ---- 矿机产出自动领取 ----
  // 原则: 一旦 pending > 0 就立刻领，绝不等释放完/攒到最后一块(避免中途规则变更或遗忘)。
  MINING_CLAIM: (() => {
    const raw = process.env.FTS_MINING_CLAIM ?? userCfg.MINING_CLAIM;
    if (raw === undefined || raw === null || raw === '') return true;
    return !(raw === false || raw === 0 || raw === '0' || raw === 'false' || raw === 'off');
  })(),
  MINING_CLAIM_MS: cfgNum(process.env.FTS_MINING_CLAIM_MS ?? userCfg.MINING_CLAIM_MS, 45000, 'MINING_CLAIM_MS'),
  // ---- 运行期自动更新 ----
  // v1.7.1: 启动即检测一次，之后每 UPDATE_CHECK_MS 查一次；只在"空闲窗口"替换+重启。
  // 超过 UPDATE_MAX_DEFER_MS 仍等不到空闲窗口时，只提示用户手动更新，绝不强制打断抢单。
  UPDATE_CHECK_MS: cfgNum(process.env.FTS_UPDATE_CHECK_MS ?? userCfg.UPDATE_CHECK_MS, 1200000, 'UPDATE_CHECK_MS'),
  UPDATE_IDLE_MARGIN: cfgNum(process.env.FTS_UPDATE_IDLE_MARGIN ?? userCfg.UPDATE_IDLE_MARGIN, 15, 'UPDATE_IDLE_MARGIN'),
  // 推迟上限只用于告警，不再作为"跳过忙碌判断"的理由
  UPDATE_MAX_DEFER_MS: cfgNum(process.env.FTS_UPDATE_MAX_DEFER_MS ?? userCfg.UPDATE_MAX_DEFER_MS, 7200000, 'UPDATE_MAX_DEFER_MS'),
  // 发现新版后重试"空闲窗口"的间隔；限流时由 update.js 退避，避免每 10 秒打一次 API
  UPDATE_RETRY_MS: cfgNum(process.env.FTS_UPDATE_RETRY_MS ?? userCfg.UPDATE_RETRY_MS, 60000, 'UPDATE_RETRY_MS'),
  MIN_BNB_GAS: cfgNum(process.env.FTS_MIN_BNB ?? userCfg.MIN_BNB_GAS, 0.005, 'MIN_BNB_GAS'),
  // nonce 断档自愈: 发现"有在途交易但 latest 长期不动"就补一笔自转填坑
  GAP_CHECK_MS: cfgNum(process.env.FTS_GAP_CHECK_MS, 20000, 'GAP_CHECK_MS'),
  GAP_STUCK_MS: cfgNum(process.env.FTS_GAP_STUCK_MS, 45000, 'GAP_STUCK_MS'),
  // 并发与限流: 多节点分层，每个节点独立闸门(见 NODE_TIER_CONCURRENCY)。
  // RPC_MAX_CONCURRENT 作为"单节点闸门上限"的默认兜底与全局总闸的参考值。
  // 实测(2026-11-27, 每节点120请求): 官方节点并发16是延迟拐点、14最优(p95 158-314ms)；
  // 公共节点(publicnode/blastapi/48club)并发14拐点、12更稳。取拐点前一位，不取50%。
  RPC_MAX_CONCURRENT: cfgNum(process.env.FTS_RPC_CONCURRENCY ?? userCfg.RPC_MAX_CONCURRENT, 12, 'RPC_MAX_CONCURRENT'),
  RPC_MIN_SPACING_MS: cfgNum(process.env.FTS_RPC_SPACING_MS, 40, 'RPC_MIN_SPACING_MS'),
  ACCOUNT_STAGGER_MS: cfgNum(process.env.FTS_ACCOUNT_STAGGER_MS, 120, 'ACCOUNT_STAGGER_MS'),
  // 多节点分层: 每个节点一个独立闸门，账号平摊到节点，节点闸门满/冷却时溢出到下一个节点。
  // 闸门值按节点档位: bnbchain 官方(快)14, 其他公共节点(慢)12, 均取实测拐点前一位。
  // 可用 config.json 的 NODE_TIER_CONCURRENCY 覆盖，格式 {"fast":14,"slow":12}。
  NODE_TIER_CONCURRENCY: (() => {
    const raw = userCfg.NODE_TIER_CONCURRENCY;
    const d = { fast: 14, slow: 12 };
    if (!raw || typeof raw !== 'object') return d;
    const f = Number(raw.fast), s = Number(raw.slow);
    return {
      fast: Number.isFinite(f) && f >= 1 && f <= 16 ? Math.floor(f) : d.fast,
      slow: Number.isFinite(s) && s >= 1 && s <= 16 ? Math.floor(s) : d.slow
    };
  })(),
  // 节点分层开关(默认开)。关掉时退回单节点全局闸门模式。
  NODE_POOL_ENABLED: (() => {
    const raw = process.env.FTS_NODE_POOL ?? userCfg.NODE_POOL_ENABLED;
    if (raw === undefined || raw === null || raw === '') return true;
    return !(raw === false || raw === 0 || raw === '0' || raw === 'false' || raw === 'off');
  })(),
  // 游戏网址: 主域名或域名下任意网页都可以（如 https://fatris.fans/ 或 .../dapp/game 或 .../fstar/）。
  // 市场页、子币门户、子母币合约与入场许可 API 都从它自动探测（v1.11.0: SITE_DISCOVERY）。
  GAME_URL: cfgStr(process.env.FTS_GAME_URL ?? userCfg.GAME_URL, DEFAULT_SITE_URL('/dapp/game', 'https://fatris.fans/dapp/game'), 'GAME_URL'),
  MARKET_URL: cfgStr(process.env.FTS_MARKET_URL ?? userCfg.MARKET_URL, DEFAULT_SITE_URL('/dapp/market', 'https://fatris.fans/dapp/market'), 'MARKET_URL'),
  // v1.11.0: 默认开启站点自动探测：启动/--probe 时从 GAME_URL 推导同域的子母币合约、市场合约与许可 API。
  // 探测失败或链上校验不过时回落到内置/配置值，不会阻断运行。设 false 则只用固定配置。
  SITE_DISCOVERY: cfgBool(process.env.FTS_SITE_DISCOVERY ?? userCfg.SITE_DISCOVERY, true, 'SITE_DISCOVERY'),
  // v1.7.1: 网页合约自动同步默认关闭。上游页面被污染时曾可把任意地址写回 config.json
  // 并被当成 USDT approve 的 spender，因此改为"默认只用 config.json 里的固定地址"。
  WEB_AUTO_SYNC: (() => {
    const raw = process.env.FTS_WEB_SYNC ?? userCfg.WEB_AUTO_SYNC;
    return raw === true || raw === 1 || raw === '1' || raw === 'true' || raw === 'on';
  })(),
  // 资金相关字段(授权 spender / USDT / 老队列 / 市场)默认禁止网页写回；需用户显式打开。
  WEB_SYNC_ALLOW_FUNDS_KEYS: (() => {
    const raw = process.env.FTS_WEB_SYNC_ALLOW_FUNDS ?? userCfg.WEB_SYNC_ALLOW_FUNDS_KEYS;
    return raw === true || raw === 1 || raw === '1' || raw === 'true' || raw === 'on';
  })(),
  // 启动排水: 等上一轮未确认交易落地，避免重启后 nonce 回退
  STARTUP_DRAIN_MS: cfgNum(process.env.FTS_DRAIN_MS, 30000, 'STARTUP_DRAIN_MS'),
  // ---- FTS 自动买卖(两个独立开关，默认都关；阈值不设默认值，必须由用户显式配置) ----
  // 买单: 监控市场挂单，单价 <= 阈值时吃单；累计花费有上限。
  TRADE_BUY_ENABLED: (() => {
    const raw = process.env.FTS_TRADE_BUY ?? userCfg.TRADE_BUY_ENABLED;
    return raw === true || raw === 1 || raw === '1' || raw === 'true' || raw === 'on';
  })(),
  TRADE_BUY_MAX_PRICE: (() => { const v = process.env.FTS_BUY_MAX_PRICE ?? userCfg.TRADE_BUY_MAX_PRICE; const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; })(),
  TRADE_BUY_MAX_TOTAL: (() => { const v = process.env.FTS_BUY_MAX_TOTAL ?? userCfg.TRADE_BUY_MAX_TOTAL; const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; })(),
  TRADE_BUY_SCAN_N: cfgNum(process.env.FTS_BUY_SCAN_N ?? userCfg.TRADE_BUY_SCAN_N, 200, 'TRADE_BUY_SCAN_N'),
  TRADE_CHECK_MS: cfgNum(process.env.FTS_TRADE_CHECK_MS ?? userCfg.TRADE_CHECK_MS, 15000, 'TRADE_CHECK_MS'),
  // 卖单: 读 FTS 真实价格(DEX池储备，不读市场挂单价)，达到卖出条件时挂单。
  TRADE_SELL_ENABLED: (() => {
    const raw = process.env.FTS_TRADE_SELL ?? userCfg.TRADE_SELL_ENABLED;
    return raw === true || raw === 1 || raw === '1' || raw === 'true' || raw === 'on';
  })(),
  // 卖出触发价模式: fixed=价格>=固定值; spotMinus=价格>=真实价-差值(即挂单价=真实价-差值)
  TRADE_SELL_MODE: String(process.env.FTS_SELL_MODE ?? userCfg.TRADE_SELL_MODE ?? 'fixed').toLowerCase(),
  TRADE_SELL_PRICE: (() => { const v = process.env.FTS_SELL_PRICE ?? userCfg.TRADE_SELL_PRICE; const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; })(),
  TRADE_SELL_AMOUNT: (() => { const v = process.env.FTS_SELL_AMOUNT ?? userCfg.TRADE_SELL_AMOUNT; const n = Number(v); return Number.isFinite(n) && n > 0 ? n : null; })(),
  // v1.7.1: 卖单不再无限制重复挂单 —— 已有活跃挂单不重复挂、两次挂单有冷却、累计有上限。
  TRADE_SELL_COOLDOWN_MS: cfgNum(process.env.FTS_SELL_COOLDOWN_MS ?? userCfg.TRADE_SELL_COOLDOWN_MS, 300000, 'TRADE_SELL_COOLDOWN_MS'),
  TRADE_SELL_MAX_ORDERS: cfgNum(process.env.FTS_SELL_MAX_ORDERS ?? userCfg.TRADE_SELL_MAX_ORDERS, 1, 'TRADE_SELL_MAX_ORDERS'),
  // 买单每日累计花费落盘，重启不再清零（"今日已花费"日志才与事实相符）
  TRADE_STATE_FILE: cfgStr(process.env.FTS_TRADE_STATE_FILE ?? userCfg.TRADE_STATE_FILE, 'trade-state.json', 'TRADE_STATE_FILE'),
  // 市场合约地址。v1.8.6: 默认值对齐官网 MarketPage 的 VITE_MARKET_ESCROW，
  // 并已链上核验 fts()/usdt()/pair() 返回值与官网 VITE_P2_TOKEN/USDT/PAIR 完全一致、
  // orders(uint256) 六字段 getter 可读(nextOrderId=750 实测)。留空可禁用买卖模块。
  MARKET_ADDR: cfgStr(process.env.FTS_MARKET_ADDR ?? userCfg.MARKET_ADDR, '0xC9D3812ed8860c9A9B282626C52E1f93Db1F8075', 'MARKET_ADDR'),
  // ---- 灵活资金决策(多账号互相匀 gas / 凑 USDT) ----
  // 总开关，默认关闭：关闭时所有资金判断维持"单账号独立、不足即跳过"的原行为，零开销。
  FLEX_ENABLED: (() => {
    const raw = process.env.FTS_FLEX ?? userCfg.FLEX_DECISION;
    if (raw === undefined || raw === null || raw === '') return false;
    return !(raw === false || raw === 0 || raw === '0' || raw === 'false' || raw === 'off');
  })(),
  // 匀开 gas: 某账号 BNB 不足以发交易时，从 BNB 富余的账号转入差额(真实链上转账)。默认关。
  FLEX_GAS_POOLING: (() => {
    const raw = process.env.FTS_FLEX_GAS ?? userCfg.FLEX_GAS_POOLING;
    if (raw === undefined || raw === null || raw === '') {
      // 未单独配置时跟随总开关(界面打开"灵活决策"即启用匀 gas)
      const f = process.env.FTS_FLEX ?? userCfg.FLEX_DECISION;
      if (f === undefined || f === null || f === '') return false;
      return !(f === false || f === 0 || f === '0' || f === 'false' || f === 'off');
    }
    return !(raw === false || raw === 0 || raw === '0' || raw === 'false' || raw === 'off');
  })(),
  // 凑 USDT: 各账号 USDT 单独都不够、但合计够一次入场时，从富余账号转入差额。默认关。
  FLEX_FUND_AGGREGATION: (() => {
    const raw = process.env.FTS_FLEX_FUND ?? userCfg.FLEX_FUND_AGGREGATION;
    if (raw === undefined || raw === null || raw === '') {
      // 未单独配置时跟随总开关(界面打开"灵活决策"即启用凑 USDT)
      const f = process.env.FTS_FLEX ?? userCfg.FLEX_DECISION;
      if (f === undefined || f === null || f === '') return false;
      return !(f === false || f === 0 || f === '0' || f === 'false' || f === 'off');
    }
    return !(raw === false || raw === 0 || raw === 'false' || raw === 'off');
  })(),
  // donor 账号转入后自身至少保留的 USDT / BNB / FTS，避免把富余账号抽干
  FLEX_DONOR_KEEP_USDT: cfgNum(process.env.FTS_FLEX_KEEP_USDT ?? userCfg.FLEX_DONOR_KEEP_USDT, 20, 'FLEX_DONOR_KEEP_USDT'),
  FLEX_DONOR_KEEP_BNB: cfgNum(process.env.FTS_FLEX_KEEP_BNB ?? userCfg.FLEX_DONOR_KEEP_BNB, 0.01, 'FLEX_DONOR_KEEP_BNB'),
  FLEX_DONOR_KEEP_FTS: cfgNum(process.env.FTS_FLEX_KEEP_FTS ?? userCfg.FLEX_DONOR_KEEP_FTS, 0, 'FLEX_DONOR_KEEP_FTS'),

  // ---- v1.9.0: 受管浏览器自动化（全部由同一份系统脚本管理，不再需要另装 Playwright/CLI） ----
  BROWSER_AUTO: cfgBool(process.env.FTS_BROWSER_AUTO ?? userCfg.BROWSER_AUTO, true, 'BROWSER_AUTO'),
  BROWSER_AUTO_INSTALL: cfgBool(process.env.FTS_BROWSER_AUTO_INSTALL ?? userCfg.BROWSER_AUTO_INSTALL, true, 'BROWSER_AUTO_INSTALL'),
  BROWSER_HEADLESS: cfgBool(process.env.FTS_BROWSER_HEADLESS ?? userCfg.BROWSER_HEADLESS, true, 'BROWSER_HEADLESS'),
  BROWSER_PATH: cfgStr(process.env.FTS_BROWSER_PATH ?? userCfg.BROWSER_PATH, '', 'BROWSER_PATH'),
  BROWSER_PROXY: cfgStr(process.env.FTS_BROWSER_PROXY ?? userCfg.BROWSER_PROXY, '', 'BROWSER_PROXY'),
  BROWSER_ENV_VARY: cfgBool(process.env.FTS_BROWSER_ENV_VARY ?? userCfg.BROWSER_ENV_VARY, true, 'BROWSER_ENV_VARY'),
  BROWSER_STAGGER_MS: cfgNum(process.env.FTS_BROWSER_STAGGER_MS ?? userCfg.BROWSER_STAGGER_MS, 1200, 'BROWSER_STAGGER_MS'),
  BROWSER_PAGE_TIMEOUT_MS: cfgNum(process.env.FTS_BROWSER_PAGE_TIMEOUT_MS ?? userCfg.BROWSER_PAGE_TIMEOUT_MS, 20000, 'BROWSER_PAGE_TIMEOUT_MS'),
  BROWSER_LAUNCH_TIMEOUT_MS: cfgNum(process.env.FTS_BROWSER_LAUNCH_TIMEOUT_MS ?? userCfg.BROWSER_LAUNCH_TIMEOUT_MS, 45000, 'BROWSER_LAUNCH_TIMEOUT_MS'),
  EXTENSION_MODE: String(process.env.FTS_EXTENSION_MODE ?? userCfg.EXTENSION_MODE ?? 'auto').toLowerCase(),
  EXTENSION_DIR: cfgStr(process.env.FTS_EXTENSION_DIR ?? userCfg.EXTENSION_DIR, '', 'EXTENSION_DIR'),
  // ---- 验证码自动识别（v1.11.0: 设置里只有一个开关 CAPTCHA_AUTO_SOLVE；求解器由脚本自动安装与调用） ----
  // 开启: 遇到官方 CAPTCHA_REQUIRED 时自动安装/调用 OCR 求解器(ddddocr 优先, tesseract.js 兜底)，有界重试(见 CAPTCHA_MAX_ATTEMPTS/PAUSE_MS/BACKOFF_MS)。
  // 关闭: 不识别，遇到验证码直接暂停该账号(有界，不绕过官方校验)。
  CAPTCHA_AUTO_SOLVE: (() => {
    const raw = process.env.FTS_CAPTCHA_AUTO_SOLVE ?? userCfg.CAPTCHA_AUTO_SOLVE;
    if (raw !== undefined && raw !== null && raw !== '') return cfgBool(raw, true, 'CAPTCHA_AUTO_SOLVE');
    // 兼容旧配置: CAPTCHA_MODE=disabled 视为关闭；其余旧模式(manual/local-command/external)统一迁移为自动识别
    return String(userCfg.CAPTCHA_MODE || '').toLowerCase() !== 'disabled';
  })(),
  CAPTCHA_MAX_ATTEMPTS: cfgNum(process.env.FTS_CAPTCHA_MAX_ATTEMPTS ?? userCfg.CAPTCHA_MAX_ATTEMPTS, 3, 'CAPTCHA_MAX_ATTEMPTS'),
  CAPTCHA_PAUSE_MS: cfgNum(process.env.FTS_CAPTCHA_PAUSE_MS ?? userCfg.CAPTCHA_PAUSE_MS, 300000, 'CAPTCHA_PAUSE_MS'),
  CAPTCHA_BACKOFF_MS: cfgNum(process.env.FTS_CAPTCHA_BACKOFF_MS ?? userCfg.CAPTCHA_BACKOFF_MS, 1500, 'CAPTCHA_BACKOFF_MS'),

  // ---- v1.9.0: 子币 FStar（FTS STAR 星辰计划，2026-12-16 已上线） ----
  // 与 V9 共用浏览器/环境/错峰/验证码/抢位区间/领取/灵活资金；子币门户、合约与许可 API 从 GAME_URL 自动探测(v1.11.0)。
  FSTAR_ENABLED: cfgBool(process.env.FTS_FSTAR_ENABLED ?? userCfg.FSTAR_ENABLED, true, 'FSTAR_ENABLED'),
  FSTAR_ROOMS: (process.env.FTS_FSTAR_ROOMS
    ? process.env.FTS_FSTAR_ROOMS.split(',').map(s => Number(s.trim()))
    : cfgArr(userCfg.FSTAR_ROOMS, [0, 1, 2], 'FSTAR_ROOMS').map(Number)).filter((n, i, a) => Number.isInteger(n) && n >= 0 && n <= 5 && a.indexOf(n) === i),
  // v1.13.0 官网对齐: FStar 官方前端(fstar-index-TpKWa63A / BH9G9hzL, 2026-12-25 更新)的 VITE_LOTTERY_QUEUE
  // 已切到新队列 0xDAaC64BCa20392279530D0f484185ea4E720a744；旧队列 0x2DC7... 变成 VITE_LEGACY_LOTTERY_QUEUES
  // (链上 room 0-2 已 enabled=false、expectedRound 停在旧数字、roundsRemainingToday=0 → 旧地址完全打不了)。
  FSTAR_QUEUE_ADDR: process.env.FTS_FSTAR_QUEUE_ADDR || cfgStr(userCfg.FSTAR_QUEUE_ADDR, '0xDAaC64BCa20392279530D0f484185ea4E720a744', 'FSTAR_QUEUE_ADDR'),
  FSTAR_FTS_ADDR: process.env.FTS_FSTAR_FTS_ADDR || cfgStr(userCfg.FSTAR_FTS_ADDR, '0xe27023ef180541ce8dce4f507c7914b1f59fd96c', 'FSTAR_FTS_ADDR'),
  FSTAR_TOKEN_ADDR: process.env.FTS_FSTAR_TOKEN_ADDR || cfgStr(userCfg.FSTAR_TOKEN_ADDR, '0x18Be8c701892391CBEefaf5eC42f9a0a2126Fc71', 'FSTAR_TOKEN_ADDR'),
  FSTAR_RISK_CONTROL_ADDR: process.env.FTS_FSTAR_RISK_CONTROL_ADDR || cfgStr(userCfg.FSTAR_RISK_CONTROL_ADDR, '0x464Fd584B5adfCf8D6B65bAA23A4e54DFd98c090', 'FSTAR_RISK_CONTROL_ADDR'),
  FSTAR_ENTRY_VERIFIER_ADDR: process.env.FTS_FSTAR_ENTRY_VERIFIER_ADDR || cfgStr(userCfg.FSTAR_ENTRY_VERIFIER_ADDR, '0x8f20Ad9877E696e6637e64C9c6EE02768472307D', 'FSTAR_ENTRY_VERIFIER_ADDR'),
  FSTAR_API_BASE: (process.env.FTS_FSTAR_API_BASE || cfgStr(userCfg.FSTAR_API_BASE, DEFAULT_SITE_URL('/api/fstar-permit', 'https://fatris.fans/api/fstar-permit'), 'FSTAR_API_BASE')).replace(/\/+$/, ''),
  FSTAR_GAME_URL: process.env.FTS_FSTAR_GAME_URL || cfgStr(userCfg.FSTAR_GAME_URL, DEFAULT_SITE_URL('/fstar/', 'https://fatris.fans/fstar/'), 'FSTAR_GAME_URL'),
  // 每日场次限制(与 V9 同一套新语义): ENABLED=false 才是"不限"；ENABLED=true 时数值 0 就是 0 场
  FSTAR_DAILY_ENTRY_LIMIT_ENABLED: (() => {
    const raw = process.env.FTS_FSTAR_DAILY_ENTRY_LIMIT_ENABLED ?? userCfg.FSTAR_DAILY_ENTRY_LIMIT_ENABLED;
    if (raw !== undefined && raw !== null && raw !== '') return cfgBool(raw, false, 'FSTAR_DAILY_ENTRY_LIMIT_ENABLED');
    const legacy = Number(process.env.FTS_FSTAR_DAILY_ENTRY_LIMIT ?? userCfg.FSTAR_DAILY_ENTRY_LIMIT ?? 0);
    return legacy > 0;
  })(),
  FSTAR_DAILY_ENTRY_LIMIT: cfgNum(process.env.FTS_FSTAR_DAILY_ENTRY_LIMIT ?? userCfg.FSTAR_DAILY_ENTRY_LIMIT, 0, 'FSTAR_DAILY_ENTRY_LIMIT'),
  // 中奖 claimWin 的最小输出滑点(与官网默认一致 300 bps = 3%)
  CLAIM_WIN_SLIPPAGE_BPS: cfgNum(process.env.FTS_CLAIM_WIN_SLIPPAGE_BPS ?? userCfg.CLAIM_WIN_SLIPPAGE_BPS, 300, 'CLAIM_WIN_SLIPPAGE_BPS'),

  // ================= v1.12.0: 多代理调度 / 封禁归因 / 静默失败 / 归集 / Gas =================
  // PROXY_POOL: 元素可为 "http://user:pass@host:port" 或 { url, type:'residential'|'datacenter', region:'sg', rpcNodes:[...] }。
  // 未配置(默认 []) = 直连单出口，行为与旧版完全一致（不启动代理调度）。
  PROXY_POOL: (() => {
    const raw = process.env.FTS_PROXY_POOL;
    if (raw !== undefined && raw !== '') return String(raw).split(',').map(s => s.trim()).filter(Boolean);
    const v = userCfg.PROXY_POOL;
    if (v === undefined || v === null) return [];
    if (Array.isArray(v)) return v;
    if (typeof v === 'string') {
      try { const p = JSON.parse(v); if (Array.isArray(p)) return p; } catch (e) { }
      return v.split(',').map(s => s.trim()).filter(Boolean);
    }
    cfgProblems.push('config.json 的 PROXY_POOL 应该是数组或逗号分隔字符串，已忽略');
    return [];
  })(),
  PROXY_CAPACITY_C: cfgNum(process.env.FTS_PROXY_CAPACITY_C ?? userCfg.PROXY_CAPACITY_C, 6, 'PROXY_CAPACITY_C'),
  PROXY_WINDOW_MS: cfgNum(process.env.FTS_PROXY_WINDOW_MS ?? userCfg.PROXY_WINDOW_MS, 600000, 'PROXY_WINDOW_MS'),
  PROXY_COOLDOWN_MS: cfgNum(process.env.FTS_PROXY_COOLDOWN_MS ?? userCfg.PROXY_COOLDOWN_MS, 300000, 'PROXY_COOLDOWN_MS'),
  PROXY_BAN_COOLDOWN_MS: cfgNum(process.env.FTS_PROXY_BAN_COOLDOWN_MS ?? userCfg.PROXY_BAN_COOLDOWN_MS, 3600000, 'PROXY_BAN_COOLDOWN_MS'),
  PROXY_STRICT: cfgBool(process.env.FTS_PROXY_STRICT ?? userCfg.PROXY_STRICT, false, 'PROXY_STRICT'),
  // v1.13.0: 默认【不】回退直连。旧默认 true 会在代理失败时悄悄改用本机公网 IP 发许可 —— 浏览器/Node 全部
  // 挤在同一个出口 IP 上，等于多代理形同虚设，还会把本机 IP 也拖进风控(连锁封号)。需要回退请显式设 true。
  PROXY_FALLBACK_DIRECT: cfgBool(process.env.FTS_PROXY_FALLBACK_DIRECT ?? userCfg.PROXY_FALLBACK_DIRECT, false, 'PROXY_FALLBACK_DIRECT'),
  // v1.13.0: 启动时经每个代理做一次 TCP 隧道健康检查(CONNECT 到许可 API 同源主机:端口)，失败只冷却不封禁
  PROXY_HEALTHCHECK: cfgBool(process.env.FTS_PROXY_HEALTHCHECK ?? userCfg.PROXY_HEALTHCHECK, true, 'PROXY_HEALTHCHECK'),
  PROXY_HEALTH_TIMEOUT_MS: cfgNum(process.env.FTS_PROXY_HEALTH_TIMEOUT_MS ?? userCfg.PROXY_HEALTH_TIMEOUT_MS, 8000, 'PROXY_HEALTH_TIMEOUT_MS'),
  // 钱包→代理 粘性绑定持久化(重启后同一钱包仍走同一出口；只存代理 id，不含凭证)
  PROXY_BINDINGS_FILE: cfgStr(process.env.FTS_PROXY_BINDINGS_FILE ?? userCfg.PROXY_BINDINGS_FILE, 'proxy-bindings.json', 'PROXY_BINDINGS_FILE'),
  PROXY_ATTRIBUTION: cfgBool(process.env.FTS_PROXY_ATTRIBUTION ?? userCfg.PROXY_ATTRIBUTION, true, 'PROXY_ATTRIBUTION'),
  PROXY_BAN_MIN_WALLETS: cfgNum(process.env.FTS_PROXY_BAN_MIN_WALLETS ?? userCfg.PROXY_BAN_MIN_WALLETS, 2, 'PROXY_BAN_MIN_WALLETS'),
  PROXY_WALLET_BAN_PROXIES: cfgNum(process.env.FTS_PROXY_WALLET_BAN_PROXIES ?? userCfg.PROXY_WALLET_BAN_PROXIES, 2, 'PROXY_WALLET_BAN_PROXIES'),
  PROXY_ATTRIBUTION_WINDOW_MS: cfgNum(process.env.FTS_PROXY_ATTRIBUTION_WINDOW_MS ?? userCfg.PROXY_ATTRIBUTION_WINDOW_MS, 900000, 'PROXY_ATTRIBUTION_WINDOW_MS'),
  RPC_REGION_MAP: (userCfg.RPC_REGION_MAP && typeof userCfg.RPC_REGION_MAP === 'object' && !Array.isArray(userCfg.RPC_REGION_MAP)) ? userCfg.RPC_REGION_MAP : {},
  CAPACITY_POLICY: String(process.env.FTS_CAPACITY_POLICY || userCfg.CAPACITY_POLICY || 'warn').toLowerCase(),
  CAPACITY_WINDOW_DEMAND: cfgNum(process.env.FTS_CAPACITY_WINDOW_DEMAND ?? userCfg.CAPACITY_WINDOW_DEMAND, 0, 'CAPACITY_WINDOW_DEMAND'),
  CAPACITY_ACK: cfgBool(process.env.FTS_CAPACITY_ACK ?? userCfg.CAPACITY_ACK, false, 'CAPACITY_ACK'),
  // ---- 新钱包自动创建 + 最小运营资金 ----
  // v1.13.0 (2.txt): 列表账号(用户添加)只出资、严禁直接入场；游戏钱包由脚本按【可用代理数】自动生成并添加数量 = 代理数 × GAME_WALLETS_PER_PROXY(默认 1)
  WALLET_AUTO_CREATE: cfgBool(process.env.FTS_WALLET_AUTO_CREATE ?? userCfg.WALLET_AUTO_CREATE, true, 'WALLET_AUTO_CREATE'),
  WALLET_PARENT_ACCOUNT: cfgStr(process.env.FTS_WALLET_PARENT_ACCOUNT ?? userCfg.WALLET_PARENT_ACCOUNT, '', 'WALLET_PARENT_ACCOUNT'),
  WALLET_AUTO_FUND: cfgBool(process.env.FTS_WALLET_AUTO_FUND ?? userCfg.WALLET_AUTO_FUND, true, 'WALLET_AUTO_FUND'),
  WALLET_FUND_BNB: cfgNum(process.env.FTS_WALLET_FUND_BNB ?? userCfg.WALLET_FUND_BNB, 0.005, 'WALLET_FUND_BNB'),
  WALLET_FUND_USDT: cfgNum(process.env.FTS_WALLET_FUND_USDT ?? userCfg.WALLET_FUND_USDT, 10, 'WALLET_FUND_USDT'),
  WALLET_FUND_FTS: cfgNum(process.env.FTS_WALLET_FUND_FTS ?? userCfg.WALLET_FUND_FTS, 0, 'WALLET_FUND_FTS'),
  // 按代理数自动生成游戏钱包(启动时补齐到 可用代理数 × GAME_WALLETS_PER_PROXY，且不超过 可用代理数 × 每代理容量 C)
  WALLET_PROVISION: cfgBool(process.env.FTS_WALLET_PROVISION ?? userCfg.WALLET_PROVISION, true, 'WALLET_PROVISION'),
  GAME_WALLETS_PER_PROXY: Math.max(1, Math.floor(cfgNum(process.env.FTS_GAME_WALLETS_PER_PROXY ?? userCfg.GAME_WALLETS_PER_PROXY, 1, 'GAME_WALLETS_PER_PROXY'))),
  // 游戏钱包缺 USDT/FTS/BNB 时由所属资金账户(列表账号)按需补足(而不是动用其它游戏钱包)
  GAME_WALLET_TOPUP: cfgBool(process.env.FTS_GAME_WALLET_TOPUP ?? userCfg.GAME_WALLET_TOPUP, true, 'GAME_WALLET_TOPUP'),
  // 日终归集后，次日到点由资金账户重新注资(BNB gas + USDT 门票)，游戏钱包重新进入调度
  GAME_WALLET_DAILY_REACTIVATE: cfgBool(process.env.FTS_GAME_WALLET_DAILY_REACTIVATE ?? userCfg.GAME_WALLET_DAILY_REACTIVATE, true, 'GAME_WALLET_DAILY_REACTIVATE'),
  GAME_WALLET_FUND_TIME: cfgStr(process.env.FTS_GAME_WALLET_FUND_TIME ?? userCfg.GAME_WALLET_FUND_TIME, '08:50', 'GAME_WALLET_FUND_TIME'),
  // ---- 日终资金归集 ----
  // v1.13.0: 默认开启 —— 脚本生成的游戏钱包每天打完(默认 23:55 UTC+8)把全部代币+剩余 BNB 转回列表账户(或各自的出资账户)
  SWEEP_ENABLED: cfgBool(process.env.FTS_SWEEP_ENABLED ?? userCfg.SWEEP_ENABLED, true, 'SWEEP_ENABLED'),
  SWEEP_ACCOUNT: cfgStr(process.env.FTS_SWEEP_ACCOUNT ?? userCfg.SWEEP_ACCOUNT, '', 'SWEEP_ACCOUNT'),
  SWEEP_WHITELIST: (() => {
    const v = process.env.FTS_SWEEP_WHITELIST !== undefined ? process.env.FTS_SWEEP_WHITELIST : userCfg.SWEEP_WHITELIST;
    if (v === undefined || v === null || v === '') return [];
    if (Array.isArray(v)) return v.map(String);
    if (typeof v === 'string') return v.split(',').map(s => s.trim()).filter(Boolean);
    return [];
  })(),
  SWEEP_TOKENS: cfgArr(process.env.FTS_SWEEP_TOKENS ? String(process.env.FTS_SWEEP_TOKENS).split(',') : userCfg.SWEEP_TOKENS, ['USDT', 'FTS', 'FSTAR'], 'SWEEP_TOKENS').map(s => String(s).trim()).filter(Boolean),
  SWEEP_DUST: (userCfg.SWEEP_DUST && typeof userCfg.SWEEP_DUST === 'object' && !Array.isArray(userCfg.SWEEP_DUST)) ? userCfg.SWEEP_DUST : {},
  SWEEP_GAS_RESERVE_PCT: cfgNum(process.env.FTS_SWEEP_GAS_RESERVE_PCT ?? userCfg.SWEEP_GAS_RESERVE_PCT, 130, 'SWEEP_GAS_RESERVE_PCT'),
  SWEEP_TIME: cfgStr(process.env.FTS_SWEEP_TIME ?? userCfg.SWEEP_TIME, '23:55', 'SWEEP_TIME'),
  SWEEP_CHECK_MS: cfgNum(process.env.FTS_SWEEP_CHECK_MS ?? userCfg.SWEEP_CHECK_MS, 30000, 'SWEEP_CHECK_MS'),
  // ---- 节点静默失败检测 ----
  SILENT_FAIL_DETECT: cfgBool(process.env.FTS_SILENT_FAIL_DETECT ?? userCfg.SILENT_FAIL_DETECT, true, 'SILENT_FAIL_DETECT'),
  SILENT_FAIL_THRESHOLD: cfgNum(process.env.FTS_SILENT_FAIL_THRESHOLD ?? userCfg.SILENT_FAIL_THRESHOLD, 2, 'SILENT_FAIL_THRESHOLD'),
  SILENT_FAIL_COOLDOWN_MS: cfgNum(process.env.FTS_SILENT_FAIL_COOLDOWN_MS ?? userCfg.SILENT_FAIL_COOLDOWN_MS, 60000, 'SILENT_FAIL_COOLDOWN_MS'),
  // ---- Gas 节省 / 统计 ----
  // GAS_ACCELERATE 默认 false: 重试(attempt>1)不加价；开启后仅在重试时加价 30% 且仍受 GAS_MAX_GWEI 上限约束。
  GAS_ACCELERATE: cfgBool(process.env.FTS_GAS_ACCELERATE ?? userCfg.GAS_ACCELERATE, false, 'GAS_ACCELERATE'),
  GAS_DAILY_ALERT_WEI: (() => {
    const v = process.env.FTS_GAS_DAILY_ALERT_WEI ?? userCfg.GAS_DAILY_ALERT_WEI;
    if (v === undefined || v === null || v === '') {
      const b = Number(process.env.FTS_GAS_DAILY_ALERT_BNB ?? userCfg.GAS_DAILY_ALERT_BNB ?? 0);
      return Number.isFinite(b) && b > 0 ? ethers.parseEther(String(b)) : 0n;
    }
    try { return BigInt(v); } catch (e) { return 0n; }
  })(),
  GAS_SPIKE_FACTOR: cfgNum(process.env.FTS_GAS_SPIKE_FACTOR ?? userCfg.GAS_SPIKE_FACTOR, 5, 'GAS_SPIKE_FACTOR'),
  GAS_STATS_FILE: cfgStr(process.env.FTS_GAS_STATS_FILE ?? userCfg.GAS_STATS_FILE, 'gas-stats.json', 'GAS_STATS_FILE'),

  // ================= v1.14.0 (1.txt) =================
  // ---- #3 官方每日限制标记(只标记当天，次日 UTC+8 00:00 自动取消) ----
  WALLET_DAILY_LIMIT_MARK: cfgBool(process.env.FTS_WALLET_DAILY_LIMIT_MARK ?? userCfg.WALLET_DAILY_LIMIT_MARK, true, 'WALLET_DAILY_LIMIT_MARK'),
  // >0 时用固定 TTL 代替"次日 00:00 UTC+8"(仅测试/特殊场景)；默认 0 = 次日零点取消
  WALLET_DAILY_LIMIT_TTL_MS: cfgNum(process.env.FTS_WALLET_DAILY_LIMIT_TTL_MS ?? userCfg.WALLET_DAILY_LIMIT_TTL_MS, 0, 'WALLET_DAILY_LIMIT_TTL_MS'),
  // ---- #3 储备 1000 个钱包账号(暂时用不到 → ENABLED=false / STATUS=reserve，不调用、不注资；仅在在岗钱包被封/删除时按需启用) ----
  WALLET_RESERVE_COUNT: cfgNum(process.env.FTS_WALLET_RESERVE_COUNT ?? userCfg.WALLET_RESERVE_COUNT, 1000, 'WALLET_RESERVE_COUNT'),
  WALLET_RESERVE_REFILL: cfgBool(process.env.FTS_WALLET_RESERVE_REFILL ?? userCfg.WALLET_RESERVE_REFILL, true, 'WALLET_RESERVE_REFILL'),
  // ---- #3 安全删除: 仅当生成的钱包无任何矿机 + 所有币清零 + 已无法参加游戏 ----
  WALLET_AUTO_DELETE: cfgBool(process.env.FTS_WALLET_AUTO_DELETE ?? userCfg.WALLET_AUTO_DELETE, true, 'WALLET_AUTO_DELETE'),
  WALLET_CLEANUP_MS: cfgNum(process.env.FTS_WALLET_CLEANUP_MS ?? userCfg.WALLET_CLEANUP_MS, 600000, 'WALLET_CLEANUP_MS'),
  WALLET_CLEANUP_INITIAL_DELAY_MS: cfgNum(process.env.FTS_WALLET_CLEANUP_INITIAL_DELAY_MS ?? userCfg.WALLET_CLEANUP_INITIAL_DELAY_MS, 60000, 'WALLET_CLEANUP_INITIAL_DELAY_MS'),
  // ---- #4 归集/注资 时间记录 + 隔日空闲补转出 + 转入/转出互斥 ----
  SWEEP_IDLE_RETRY: cfgBool(process.env.FTS_SWEEP_IDLE_RETRY ?? userCfg.SWEEP_IDLE_RETRY, true, 'SWEEP_IDLE_RETRY'),
  SWEEP_RETRY_MS: cfgNum(process.env.FTS_SWEEP_RETRY_MS ?? userCfg.SWEEP_RETRY_MS, 60000, 'SWEEP_RETRY_MS'),
  TRANSFER_BUSY_TIMEOUT_MS: cfgNum(process.env.FTS_TRANSFER_BUSY_TIMEOUT_MS ?? userCfg.TRANSFER_BUSY_TIMEOUT_MS, 120000, 'TRANSFER_BUSY_TIMEOUT_MS'),
  // ---- #5 IP 被封 → 立即换 IP (同代理换 / 切换代理 / VPN 重拨) ----
  IP_ROTATE_ENABLED: cfgBool(process.env.FTS_IP_ROTATE_ENABLED ?? userCfg.IP_ROTATE_ENABLED, true, 'IP_ROTATE_ENABLED'),
  IP_ROTATE_MODE: String(process.env.FTS_IP_ROTATE_MODE || userCfg.IP_ROTATE_MODE || 'auto').toLowerCase(),
  IP_ROTATE_CHECK_URL: cfgStr(process.env.FTS_IP_ROTATE_CHECK_URL ?? userCfg.IP_ROTATE_CHECK_URL, 'https://api.ipify.org?format=json', 'IP_ROTATE_CHECK_URL'),
  IP_ROTATE_TIMEOUT_MS: cfgNum(process.env.FTS_IP_ROTATE_TIMEOUT_MS ?? userCfg.IP_ROTATE_TIMEOUT_MS, 8000, 'IP_ROTATE_TIMEOUT_MS'),
  IP_ROTATE_DELAY_MS: cfgNum(process.env.FTS_IP_ROTATE_DELAY_MS ?? userCfg.IP_ROTATE_DELAY_MS, 1500, 'IP_ROTATE_DELAY_MS'),
  IP_ROTATE_MIN_INTERVAL_MS: cfgNum(process.env.FTS_IP_ROTATE_MIN_INTERVAL_MS ?? userCfg.IP_ROTATE_MIN_INTERVAL_MS, 30000, 'IP_ROTATE_MIN_INTERVAL_MS'),
  IP_ROTATE_MAX_ATTEMPTS: cfgNum(process.env.FTS_IP_ROTATE_MAX_ATTEMPTS ?? userCfg.IP_ROTATE_MAX_ATTEMPTS, 2, 'IP_ROTATE_MAX_ATTEMPTS'),
  IP_ROTATE_VERIFY: cfgBool(process.env.FTS_IP_ROTATE_VERIFY ?? userCfg.IP_ROTATE_VERIFY, true, 'IP_ROTATE_VERIFY'),
  VPN_ROTATE_COMMAND: cfgStr(process.env.FTS_VPN_ROTATE_COMMAND ?? userCfg.VPN_ROTATE_COMMAND, '', 'VPN_ROTATE_COMMAND'),
  VPN_ROTATE_TIMEOUT_MS: cfgNum(process.env.FTS_VPN_ROTATE_TIMEOUT_MS ?? userCfg.VPN_ROTATE_TIMEOUT_MS, 30000, 'VPN_ROTATE_TIMEOUT_MS'),
  // ---- #6 矿机 (V9 母币 + FStar 子币) 扫描 / 保护 / 提前撤仓 ----
  V9_POSITION_VAULT_ADDR: process.env.FTS_V9_POSITION_VAULT || cfgStr(userCfg.V9_POSITION_VAULT_ADDR, '0x5eA94E38D6ea83AC95871990052Edb91126c50bc', 'V9_POSITION_VAULT_ADDR'),
  V9_GAME_LOCK_V7_ADDR: process.env.FTS_V9_GAME_LOCK || cfgStr(userCfg.V9_GAME_LOCK_V7_ADDR, '0x2bb05FAD64c64d827051Cdf863E5f3cFeB8aA4d3', 'V9_GAME_LOCK_V7_ADDR'),
  V9_LEGACY_GAME_LOCK_V7_ADDR: process.env.FTS_V9_LEGACY_GAME_LOCK || cfgStr(userCfg.V9_LEGACY_GAME_LOCK_V7_ADDR, '0x8f25C66c047E76b3567B917dA0Dad5B6a512073B', 'V9_LEGACY_GAME_LOCK_V7_ADDR'),
  FSTAR_POSITION_VAULT_ADDR: process.env.FTS_FSTAR_POSITION_VAULT || cfgStr(userCfg.FSTAR_POSITION_VAULT_ADDR, '0x747988547359E82e1D4F4c1800625f52F1bFa999', 'FSTAR_POSITION_VAULT_ADDR'),
  FSTAR_MINING_VAULT_ADDR: process.env.FTS_FSTAR_MINING_VAULT || cfgStr(userCfg.FSTAR_MINING_VAULT_ADDR, '0x1690449c616d6cB66dbcA558553551d020572A4b', 'FSTAR_MINING_VAULT_ADDR'),
  V9_PAIR_ADDR: process.env.FTS_V9_PAIR || cfgStr(userCfg.V9_PAIR_ADDR, '0x8f5bEC297be70136fCfff412150e0f8ADe8e4Bf3', 'V9_PAIR_ADDR'),
  FSTAR_PAIR_ADDR: process.env.FTS_FSTAR_PAIR || cfgStr(userCfg.FSTAR_PAIR_ADDR, '0x15aec9d0803be8205585B072E2cE5026730753D8', 'FSTAR_PAIR_ADDR'),
  MINER_TRACK: cfgBool(process.env.FTS_MINER_TRACK ?? userCfg.MINER_TRACK, true, 'MINER_TRACK'),
  MINER_SCAN_MS: cfgNum(process.env.FTS_MINER_SCAN_MS ?? userCfg.MINER_SCAN_MS, 900000, 'MINER_SCAN_MS'),
  MINER_SCAN_CONCURRENCY: cfgNum(process.env.FTS_MINER_SCAN_CONCURRENCY ?? userCfg.MINER_SCAN_CONCURRENCY, 4, 'MINER_SCAN_CONCURRENCY'),
  MINER_RELEASE_DAYS: cfgNum(process.env.FTS_MINER_RELEASE_DAYS ?? userCfg.MINER_RELEASE_DAYS, 100, 'MINER_RELEASE_DAYS'),
  MINER_WITHDRAW_SLIPPAGE_BPS: cfgNum(process.env.FTS_MINER_WITHDRAW_SLIPPAGE_BPS ?? userCfg.MINER_WITHDRAW_SLIPPAGE_BPS, 200, 'MINER_WITHDRAW_SLIPPAGE_BPS')
};

// ---------------- 配置自检 ----------------
// 启动时把有问题的配置一次性说清楚，而不是运行中崩掉或静默失效
function validateCfg() {
  const p = [];
  if (CFG.SNIPE_MIN_COUNT >= CFG.SNIPE_MAX_COUNT) {
    p.push(`抢单人数下限(${CFG.SNIPE_MIN_COUNT}) >= 上限(${CFG.SNIPE_MAX_COUNT})，条件永远不成立 -> 永远不会入场。已自动放宽为 [${CFG.SNIPE_MIN_COUNT}, ${CFG.SNIPE_MIN_COUNT + 1})`);
    CFG.SNIPE_MAX_COUNT = CFG.SNIPE_MIN_COUNT + 1;
  }
  if (CFG.SNIPE_MIN_COUNT < 0) { p.push('抢单人数下限为负数，已改为 0'); CFG.SNIPE_MIN_COUNT = 0; }
  // 人数是整数，30.5 这种值没有意义(还会让向导显示"30.5 ~ 60.5 人")
  if (!Number.isInteger(CFG.SNIPE_MIN_COUNT)) { p.push(`抢单人数下限(${CFG.SNIPE_MIN_COUNT}) 必须是整数，已取整为 ${Math.floor(CFG.SNIPE_MIN_COUNT)}`); CFG.SNIPE_MIN_COUNT = Math.floor(CFG.SNIPE_MIN_COUNT); }
  if (!Number.isInteger(CFG.SNIPE_MAX_COUNT)) { p.push(`抢单人数上限(${CFG.SNIPE_MAX_COUNT}) 必须是整数，已取整为 ${Math.ceil(CFG.SNIPE_MAX_COUNT)}`); CFG.SNIPE_MAX_COUNT = Math.ceil(CFG.SNIPE_MAX_COUNT); }
  if (!CFG.ROOMS.length) { p.push('ROOMS 为空，已恢复为 [0,1,2,3]'); CFG.ROOMS = [0, 1, 2, 3]; }
  // 注意: 用 (CFG.ROOM_COUNT_MAX || 16) 而不是直接 CFG.ROOM_COUNT_MAX —— 单测桩/老配置注入的 CFG 可能没有该字段
  const roomMax = Math.max(1, Math.floor(Number(CFG.ROOM_COUNT_MAX) || 16));
  CFG.ROOMS = [...new Set(CFG.ROOMS.filter(n => Number.isInteger(n) && n >= 0 && n < roomMax))].sort((a, b) => a - b);
  if (!CFG.ROOMS.length) { p.push('ROOMS 没有合法房间号(需 0~15)，已恢复为 [0,1,2,3]'); CFG.ROOMS = [0, 1, 2, 3]; }
  if (!CFG.HTTP_POOL.length) { p.push('HTTP_POOL 为空，已恢复为默认 BSC 节点'); CFG.HTTP_POOL = ['https://bsc-mainnet.public.blastapi.io', 'https://bsc-rpc.publicnode.com']; }
  if (CFG.CLAIM_LOOKBACK < 1) { p.push('CLAIM_LOOKBACK 必须 >=1，已改为 1'); CFG.CLAIM_LOOKBACK = 1; }
  if (CFG.GAS_MIN_GWEI > CFG.GAS_MAX_GWEI) { p.push(`GAS_MIN_GWEI(${CFG.GAS_MIN_GWEI}) > GAS_MAX_GWEI(${CFG.GAS_MAX_GWEI})，已对调`); [CFG.GAS_MIN_GWEI, CFG.GAS_MAX_GWEI] = [CFG.GAS_MAX_GWEI, CFG.GAS_MIN_GWEI]; }
  // 固定 gas 高于上限时，capGwei 会把它悄悄压下来，用户会以为设置没生效
  if (CFG.GAS_FIXED_GWEI && CFG.GAS_FIXED_GWEI > CFG.GAS_MAX_GWEI) {
    p.push(`固定 gas(${CFG.GAS_FIXED_GWEI} gwei) 高于上限(${CFG.GAS_MAX_GWEI} gwei)，已把上限提到 ${CFG.GAS_FIXED_GWEI}`);
    CFG.GAS_MAX_GWEI = CFG.GAS_FIXED_GWEI;
  }
  // 低于下限同理(默认 0.05 gwei 必须能原样发出去，不能被顶到 1 gwei)
  if (CFG.GAS_FIXED_GWEI && CFG.GAS_FIXED_GWEI < CFG.GAS_MIN_GWEI) {
    p.push(`固定 gas(${CFG.GAS_FIXED_GWEI} gwei) 低于下限(${CFG.GAS_MIN_GWEI} gwei)，已把下限降到 ${CFG.GAS_FIXED_GWEI}`);
    CFG.GAS_MIN_GWEI = CFG.GAS_FIXED_GWEI;
  }
  // 领返利间隔太短 = 不停地打节点，很快就会吃 429，反而漏领。
  // 0 / 几百毫秒这种值多半是手改配置时算错了单位(把秒当毫秒写)。
  if (CFG.CLAIM_INTERVAL_MS < 5000) {
    p.push(`CLAIM_INTERVAL_MS(${CFG.CLAIM_INTERVAL_MS}ms) 过小，已按 5000ms 处理(否则会疯狂请求节点触发限流)`);
    CFG.CLAIM_INTERVAL_MS = 5000;
  }
  if (!['auto', '0', '2'].includes(CFG.TX_TYPE)) { p.push(`TX_TYPE 只能是 auto/0/2，当前 "${CFG.TX_TYPE}"，已改为 auto`); CFG.TX_TYPE = 'auto'; }
  // v1.11.0 授权模式: infinite(默认) / webpage / rounds / usd
  // 缺字段时静默补默认值(与 APPROVE_MAX_ROUNDS 同一约定)，只有显式配错才提示
  if (CFG.APPROVE_MODE === undefined) CFG.APPROVE_MODE = 'infinite';
  else if (!['infinite', 'webpage', 'rounds', 'usd'].includes(CFG.APPROVE_MODE)) {
    p.push(`APPROVE_MODE 只能是 infinite/webpage/rounds/usd，当前 "${CFG.APPROVE_MODE}"，已改为 infinite`);
    CFG.APPROVE_MODE = 'infinite';
  }
  if (!Number.isFinite(CFG.FSTAR_APPROVE_WEB_ROUNDS) || CFG.FSTAR_APPROVE_WEB_ROUNDS < 1) CFG.FSTAR_APPROVE_WEB_ROUNDS = 10;
  CFG.FSTAR_APPROVE_WEB_ROUNDS = Math.min(100, Math.floor(CFG.FSTAR_APPROVE_WEB_ROUNDS));
  if (CFG.APPROVE_ROUNDS < 1) { p.push('APPROVE_ROUNDS 必须 >=1，已改为 1'); CFG.APPROVE_ROUNDS = 1; }
  // v1.7.1 授权上限: 缺字段时静默补默认值(CFG 构造已有兜底)，只有显式配错才提示。
  // 老配置升级、以及只注入部分字段的单测桩都不会被无意义告警刷屏。
  if (CFG.APPROVE_MAX_ROUNDS === undefined) CFG.APPROVE_MAX_ROUNDS = 3;
  else if (!Number.isFinite(CFG.APPROVE_MAX_ROUNDS) || CFG.APPROVE_MAX_ROUNDS < 1) {
    p.push('APPROVE_MAX_ROUNDS 无效，已改为 3'); CFG.APPROVE_MAX_ROUNDS = 3;
  }
  CFG.APPROVE_MAX_ROUNDS = Math.min(20, Math.floor(CFG.APPROVE_MAX_ROUNDS));
  if (CFG.APPROVE_MAX_USD === undefined) CFG.APPROVE_MAX_USD = 100;
  else if (!Number.isFinite(CFG.APPROVE_MAX_USD) || CFG.APPROVE_MAX_USD <= 0 || CFG.APPROVE_MAX_USD >= 1e21) {
    p.push('APPROVE_MAX_USD 无效，已改为 100'); CFG.APPROVE_MAX_USD = 100;
  }
  // cfgNum 只校验"是不是有限数字"，1.5 能过关，但后面 BigInt(1.5) 会抛 RangeError，
  // 结果是这个账号每次要授权时都炸在这里，且日志被节流后基本看不到
  if (!Number.isInteger(CFG.APPROVE_ROUNDS)) {
    const fixed = Math.max(1, Math.floor(CFG.APPROVE_ROUNDS));
    p.push(`APPROVE_ROUNDS(${CFG.APPROVE_ROUNDS}) 必须是整数，已改为 ${fixed}`);
    CFG.APPROVE_ROUNDS = fixed;
  }
  if (CFG.APPROVE_USD !== null) {
    // 负数: parseUnits 能过，但 approve(uint256) 编码时会炸
    if (!(CFG.APPROVE_USD >= 0)) {
      p.push(`APPROVE_USD(${CFG.APPROVE_USD}) 不能为负，已改回自动(一轮票价)`);
      CFG.APPROVE_USD = null;
    } else if (CFG.APPROVE_USD >= 1e21) {
      // 1e21 及以上 String() 会变成 "1e+21" 这种科学计数法，parseUnits 直接不认。
      // 注意不要用"字符串里有没有 e"来判断: String(0.0000001) 是 "1e-7"，会误伤小数。
      // 而 1e21-1 在 Number 精度下就等于 1e21，所以 >= 1e21 已经覆盖了边界。
      p.push(`APPROVE_USD(${CFG.APPROVE_USD}) 过大(会被转成科学计数法而无法解析)，已改回自动(一轮票价)`);
      CFG.APPROVE_USD = null;
    }
  }
  if (CFG.GAP_STUCK_MS < 15000) { p.push('GAP_STUCK_MS 太小(容易误判)，已改为 15000'); CFG.GAP_STUCK_MS = 15000; }
  if (CFG.MINER_USD <= 0) { p.push(`MINER_USD(${CFG.MINER_USD}) 必须大于 0，已改为 100`); CFG.MINER_USD = 100; }
  if (CFG.MINER_USD >= 1e21) { p.push('MINER_USD 过大，已改为 100'); CFG.MINER_USD = 100; }
  if (!Number.isInteger(CFG.MINER_ROOM) || CFG.MINER_ROOM < 0 || CFG.MINER_ROOM > 255) { p.push(`MINER_ROOM(${CFG.MINER_ROOM}) 必须是 0~255 的整数，已改为 0`); CFG.MINER_ROOM = 0; }
  if (CFG.MINER_CHECK_MS < 10000) { p.push('MINER_CHECK_MS 太小，已改为 10000'); CFG.MINER_CHECK_MS = 10000; }
  if (!['old', 'new', 'both'].includes(CFG.MINER_MODE)) {
    p.push(`MINER_MODE 只能是 old/new/both，当前 "${CFG.MINER_MODE}"，已改为 old`);
    CFG.MINER_MODE = 'old';
  }
  if (CFG.MINING_CLAIM_MS < 15000) { p.push('MINING_CLAIM_MS 太小，已改为 15000'); CFG.MINING_CLAIM_MS = 15000; }
  if (CFG.UPDATE_CHECK_MS < 60000) { p.push('UPDATE_CHECK_MS 太小，已改为 60000'); CFG.UPDATE_CHECK_MS = 60000; }
  if (CFG.UPDATE_IDLE_MARGIN < 0) { p.push('UPDATE_IDLE_MARGIN 不能为负，已改为 15'); CFG.UPDATE_IDLE_MARGIN = 15; }
  if (CFG.UPDATE_MAX_DEFER_MS < 600000) { p.push('UPDATE_MAX_DEFER_MS 太小，已改为 600000'); CFG.UPDATE_MAX_DEFER_MS = 600000; }
  if (CFG.UPDATE_RETRY_MS === undefined) CFG.UPDATE_RETRY_MS = 60000;
  else if (!Number.isFinite(CFG.UPDATE_RETRY_MS) || CFG.UPDATE_RETRY_MS < 10000) {
    p.push('UPDATE_RETRY_MS 太小(会刷 GitHub API)，已改为 60000'); CFG.UPDATE_RETRY_MS = 60000;
  }
  if (CFG.TRADE_SELL_COOLDOWN_MS === undefined) CFG.TRADE_SELL_COOLDOWN_MS = 300000;
  else if (!Number.isFinite(CFG.TRADE_SELL_COOLDOWN_MS) || CFG.TRADE_SELL_COOLDOWN_MS < 1000) {
    p.push('TRADE_SELL_COOLDOWN_MS 无效，已改为 300000'); CFG.TRADE_SELL_COOLDOWN_MS = 300000;
  }
  if (CFG.TRADE_SELL_MAX_ORDERS === undefined) CFG.TRADE_SELL_MAX_ORDERS = 1;
  else if (!Number.isInteger(CFG.TRADE_SELL_MAX_ORDERS) || CFG.TRADE_SELL_MAX_ORDERS < 1) {
    p.push('TRADE_SELL_MAX_ORDERS 必须 >=1，已改为 1'); CFG.TRADE_SELL_MAX_ORDERS = 1;
  }
  // 并发闸门: 代码默认 12；8 是早期实测的稳定最优点，也是单测注入的边界用例。
  // 硬上限 16=延迟恶化拐点，超过只能是自找 429/高延迟。
  if (!Number.isInteger(CFG.RPC_MAX_CONCURRENT) || CFG.RPC_MAX_CONCURRENT < 1 || CFG.RPC_MAX_CONCURRENT > 16) {
    const fixed = Number.isFinite(CFG.RPC_MAX_CONCURRENT)
      ? Math.min(16, Math.max(1, Math.floor(CFG.RPC_MAX_CONCURRENT))) : 8;
    p.push(`RPC_MAX_CONCURRENT(${CFG.RPC_MAX_CONCURRENT}) 超出 1~16 范围(16 是实测延迟拐点)，已改为 ${fixed}`);
    CFG.RPC_MAX_CONCURRENT = fixed;
  } else if (CFG.RPC_MAX_CONCURRENT > 12) {
    // 软提醒: 不强制改(用私有节点的人可能需要)，但明确告知公共节点风险
    p.push(`RPC_MAX_CONCURRENT(${CFG.RPC_MAX_CONCURRENT}) 偏高: 公共节点实测 >12 延迟明显恶化，建议 <=8；私有节点可忽略`);
  }
  // 请求间隔: 0/极小值会让闸门形同虚设，公共节点分分钟 429。默认 60ms，下限 20ms(实测 20ms 时延迟已开始抬头)
  if (!Number.isFinite(CFG.RPC_MIN_SPACING_MS) || CFG.RPC_MIN_SPACING_MS < 20) {
    const fixed = Number.isFinite(CFG.RPC_MIN_SPACING_MS) ? 20 : 60;
    p.push(`RPC_MIN_SPACING_MS(${CFG.RPC_MIN_SPACING_MS}) 过小(<20ms 易触发公共节点限流)，已改为 ${fixed}`);
    CFG.RPC_MIN_SPACING_MS = fixed;
  }
  // 账号错峰: 0 会让所有账号同一瞬间打向节点，抵消闸门作用。下限 50ms
  if (!Number.isFinite(CFG.ACCOUNT_STAGGER_MS) || CFG.ACCOUNT_STAGGER_MS < 50) {
    const fixed = Number.isFinite(CFG.ACCOUNT_STAGGER_MS) ? 50 : 120;
    p.push(`ACCOUNT_STAGGER_MS(${CFG.ACCOUNT_STAGGER_MS}) 过小(<50ms 账号会同时打节点)，已改为 ${fixed}`);
    CFG.ACCOUNT_STAGGER_MS = fixed;
  }
  // ---- v1.9.0 浏览器 / 验证码 / FStar 设置边界 ----
  if (CFG.EXTENSION_MODE === undefined) CFG.EXTENSION_MODE = 'auto';
  else if (!['auto', 'on', 'off'].includes(CFG.EXTENSION_MODE)) {
    p.push(`EXTENSION_MODE 只能是 auto/on/off，当前 "${CFG.EXTENSION_MODE}"，已改为 auto`);
    CFG.EXTENSION_MODE = 'auto';
  }
  // v1.11.0: 验证码只有一个开关(自动识别)；求解器由脚本自动安装/调用
  if (CFG.CAPTCHA_AUTO_SOLVE === undefined) CFG.CAPTCHA_AUTO_SOLVE = true;
  if (CFG.CAPTCHA_MAX_ATTEMPTS === undefined) CFG.CAPTCHA_MAX_ATTEMPTS = 3;
  else if (!Number.isInteger(CFG.CAPTCHA_MAX_ATTEMPTS) || CFG.CAPTCHA_MAX_ATTEMPTS < 1 || CFG.CAPTCHA_MAX_ATTEMPTS > 10) {
    const fixed = Number.isFinite(CFG.CAPTCHA_MAX_ATTEMPTS) ? Math.min(10, Math.max(1, Math.floor(CFG.CAPTCHA_MAX_ATTEMPTS))) : 3;
    p.push(`CAPTCHA_MAX_ATTEMPTS(${CFG.CAPTCHA_MAX_ATTEMPTS}) 应为 1~10 的整数，已改为 ${fixed}`);
    CFG.CAPTCHA_MAX_ATTEMPTS = fixed;
  }
  if (CFG.CAPTCHA_PAUSE_MS === undefined) CFG.CAPTCHA_PAUSE_MS = 300000;
  else if (!Number.isFinite(CFG.CAPTCHA_PAUSE_MS) || CFG.CAPTCHA_PAUSE_MS < 1000) {
    p.push(`CAPTCHA_PAUSE_MS(${CFG.CAPTCHA_PAUSE_MS}) 过小，已改为 300000`);
    CFG.CAPTCHA_PAUSE_MS = 300000;
  }
  if (CFG.BROWSER_STAGGER_MS === undefined) CFG.BROWSER_STAGGER_MS = 1200;
  else if (!Number.isFinite(CFG.BROWSER_STAGGER_MS) || CFG.BROWSER_STAGGER_MS < 0) {
    p.push(`BROWSER_STAGGER_MS(${CFG.BROWSER_STAGGER_MS}) 无效，已改为 1200`);
    CFG.BROWSER_STAGGER_MS = 1200;
  } else if (CFG.BROWSER_STAGGER_MS > 30000) {
    p.push('BROWSER_STAGGER_MS 超过 30000，已截到 30000');
    CFG.BROWSER_STAGGER_MS = 30000;
  }
  if (CFG.FSTAR_ENABLED === undefined) CFG.FSTAR_ENABLED = false;
  if (!Array.isArray(CFG.FSTAR_ROOMS)) CFG.FSTAR_ROOMS = [];
  if (CFG.FSTAR_ENABLED && !CFG.FSTAR_ROOMS.length) {
    p.push('FSTAR_ROOMS 为空，已恢复为 [0,1,2]');
    CFG.FSTAR_ROOMS = [0, 1, 2];
  }
  if (CFG.FSTAR_DAILY_ENTRY_LIMIT === undefined) CFG.FSTAR_DAILY_ENTRY_LIMIT = 0;
  else if (!Number.isInteger(CFG.FSTAR_DAILY_ENTRY_LIMIT) || CFG.FSTAR_DAILY_ENTRY_LIMIT < 0) {
    const fixed = Number.isFinite(CFG.FSTAR_DAILY_ENTRY_LIMIT) ? Math.max(0, Math.floor(CFG.FSTAR_DAILY_ENTRY_LIMIT)) : 0;
    p.push(`FSTAR_DAILY_ENTRY_LIMIT(${CFG.FSTAR_DAILY_ENTRY_LIMIT}) 应为非负整数，已改为 ${fixed}`);
    CFG.FSTAR_DAILY_ENTRY_LIMIT = fixed;
  }
  // v1.11.0 每日场次: ENABLED=false 才是不限；ENABLED=true 时数值 0 合法(就是 0 场)
  if (CFG.DAILY_ENTRY_LIMIT_ENABLED === undefined) CFG.DAILY_ENTRY_LIMIT_ENABLED = false;
  if (CFG.DAILY_ENTRY_LIMIT === undefined) CFG.DAILY_ENTRY_LIMIT = 0;
  else if (!Number.isInteger(CFG.DAILY_ENTRY_LIMIT) || CFG.DAILY_ENTRY_LIMIT < 0) {
    const fixed = Number.isFinite(CFG.DAILY_ENTRY_LIMIT) ? Math.max(0, Math.floor(CFG.DAILY_ENTRY_LIMIT)) : 0;
    p.push(`DAILY_ENTRY_LIMIT(${CFG.DAILY_ENTRY_LIMIT}) 应为非负整数，已改为 ${fixed}`);
    CFG.DAILY_ENTRY_LIMIT = fixed;
  }
  if (CFG.FSTAR_DAILY_ENTRY_LIMIT_ENABLED === undefined) CFG.FSTAR_DAILY_ENTRY_LIMIT_ENABLED = false;
  if (CFG.CLAIM_WIN_SLIPPAGE_BPS === undefined) CFG.CLAIM_WIN_SLIPPAGE_BPS = 300;
  else if (!Number.isFinite(CFG.CLAIM_WIN_SLIPPAGE_BPS) || CFG.CLAIM_WIN_SLIPPAGE_BPS < 0 || CFG.CLAIM_WIN_SLIPPAGE_BPS > 5000) {
    p.push(`CLAIM_WIN_SLIPPAGE_BPS(${CFG.CLAIM_WIN_SLIPPAGE_BPS}) 超出 0~5000，已改为 300`);
    CFG.CLAIM_WIN_SLIPPAGE_BPS = 300;
  }
  // ---- v1.12.0 多代理 / 容量 / 归集 / 静默失败 / Gas 边界 ----
  if (!Number.isFinite(CFG.PROXY_CAPACITY_C) || CFG.PROXY_CAPACITY_C < 1 || CFG.PROXY_CAPACITY_C > 100) {
    p.push(`PROXY_CAPACITY_C(${CFG.PROXY_CAPACITY_C}) 应为 1~100 的整数，已改为 6`);
    CFG.PROXY_CAPACITY_C = 6;
  }
  CFG.PROXY_CAPACITY_C = Math.floor(CFG.PROXY_CAPACITY_C);
  const __durDefaults = { PROXY_WINDOW_MS: 600000, PROXY_COOLDOWN_MS: 300000, PROXY_BAN_COOLDOWN_MS: 3600000, PROXY_ATTRIBUTION_WINDOW_MS: 900000 };
  for (const k of Object.keys(__durDefaults)) {
    if (!Number.isFinite(CFG[k]) || CFG[k] < 1000) { p.push(`${k}(${CFG[k]}) 无效(<1000ms)，已改为 ${__durDefaults[k]}`); CFG[k] = __durDefaults[k]; }
  }
  if (!['warn', 'throttle', 'block'].includes(CFG.CAPACITY_POLICY)) { p.push(`CAPACITY_POLICY 只能是 warn/throttle/block，当前 "${CFG.CAPACITY_POLICY}"，已改为 warn`); CFG.CAPACITY_POLICY = 'warn'; }
  if (!(Number(CFG.CAPACITY_WINDOW_DEMAND) >= 0)) CFG.CAPACITY_WINDOW_DEMAND = 0;
  if (!Number.isFinite(CFG.PROXY_BAN_MIN_WALLETS) || CFG.PROXY_BAN_MIN_WALLETS < 2) CFG.PROXY_BAN_MIN_WALLETS = 2;
  if (!Number.isFinite(CFG.PROXY_WALLET_BAN_PROXIES) || CFG.PROXY_WALLET_BAN_PROXIES < 2) CFG.PROXY_WALLET_BAN_PROXIES = 2;
  if (!Number.isFinite(CFG.SILENT_FAIL_THRESHOLD) || CFG.SILENT_FAIL_THRESHOLD < 1) CFG.SILENT_FAIL_THRESHOLD = 2;
  CFG.SILENT_FAIL_THRESHOLD = Math.floor(CFG.SILENT_FAIL_THRESHOLD);
  if (!Number.isFinite(CFG.SILENT_FAIL_COOLDOWN_MS) || CFG.SILENT_FAIL_COOLDOWN_MS < 1000) CFG.SILENT_FAIL_COOLDOWN_MS = 60000;
  if (!Number.isFinite(CFG.SWEEP_GAS_RESERVE_PCT) || CFG.SWEEP_GAS_RESERVE_PCT < 100 || CFG.SWEEP_GAS_RESERVE_PCT > 300) { p.push(`SWEEP_GAS_RESERVE_PCT(${CFG.SWEEP_GAS_RESERVE_PCT}) 应为 100~300，已改为 130`); CFG.SWEEP_GAS_RESERVE_PCT = 130; }
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(String(CFG.SWEEP_TIME || ''))) { p.push(`SWEEP_TIME(${CFG.SWEEP_TIME}) 应为 HH:MM(UTC+8)，已改为 23:55`); CFG.SWEEP_TIME = '23:55'; }
  CFG.SWEEP_TIME = String(CFG.SWEEP_TIME).padStart(5, '0');
  if (CFG.GAME_WALLET_FUND_TIME === undefined || CFG.GAME_WALLET_FUND_TIME === null) CFG.GAME_WALLET_FUND_TIME = '08:50';
  else if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(String(CFG.GAME_WALLET_FUND_TIME))) { p.push(`GAME_WALLET_FUND_TIME(${CFG.GAME_WALLET_FUND_TIME}) 应为 HH:MM(UTC+8)，已改为 08:50`); CFG.GAME_WALLET_FUND_TIME = '08:50'; }
  CFG.GAME_WALLET_FUND_TIME = String(CFG.GAME_WALLET_FUND_TIME).padStart(5, '0');
  if (!Number.isFinite(CFG.GAME_WALLETS_PER_PROXY) || CFG.GAME_WALLETS_PER_PROXY < 1) CFG.GAME_WALLETS_PER_PROXY = 1;
  CFG.GAME_WALLETS_PER_PROXY = Math.min(50, Math.floor(CFG.GAME_WALLETS_PER_PROXY));
  if (!Number.isFinite(CFG.WALLET_FUND_FTS) || CFG.WALLET_FUND_FTS < 0) CFG.WALLET_FUND_FTS = 0;
  if (!Number.isFinite(CFG.PROXY_HEALTH_TIMEOUT_MS) || CFG.PROXY_HEALTH_TIMEOUT_MS < 500) CFG.PROXY_HEALTH_TIMEOUT_MS = 8000;
  if (!Number.isFinite(CFG.SWEEP_CHECK_MS) || CFG.SWEEP_CHECK_MS < 1000) CFG.SWEEP_CHECK_MS = 30000;
  if (!Number.isFinite(CFG.WALLET_FUND_BNB) || CFG.WALLET_FUND_BNB < 0) CFG.WALLET_FUND_BNB = 0.005;
  if (!Number.isFinite(CFG.WALLET_FUND_USDT) || CFG.WALLET_FUND_USDT < 0) CFG.WALLET_FUND_USDT = 10;
  if (!Number.isFinite(CFG.GAS_SPIKE_FACTOR) || CFG.GAS_SPIKE_FACTOR < 1.5) CFG.GAS_SPIKE_FACTOR = 5;
  // ---- v1.14.0 (1.txt) 边界 ----
  if (!Number.isFinite(CFG.WALLET_RESERVE_COUNT) || CFG.WALLET_RESERVE_COUNT < 0) CFG.WALLET_RESERVE_COUNT = 0;
  CFG.WALLET_RESERVE_COUNT = Math.min(5000, Math.floor(CFG.WALLET_RESERVE_COUNT));
  if (!Number.isFinite(CFG.WALLET_DAILY_LIMIT_TTL_MS) || CFG.WALLET_DAILY_LIMIT_TTL_MS < 0) CFG.WALLET_DAILY_LIMIT_TTL_MS = 0;
  if (!Number.isFinite(CFG.WALLET_CLEANUP_MS) || CFG.WALLET_CLEANUP_MS < 5000) CFG.WALLET_CLEANUP_MS = 60000;
  if (!Number.isFinite(CFG.WALLET_CLEANUP_INITIAL_DELAY_MS) || CFG.WALLET_CLEANUP_INITIAL_DELAY_MS < 0) CFG.WALLET_CLEANUP_INITIAL_DELAY_MS = 60000;
  if (!Number.isFinite(CFG.SWEEP_RETRY_MS) || CFG.SWEEP_RETRY_MS < 1000) CFG.SWEEP_RETRY_MS = 60000;
  if (!Number.isFinite(CFG.TRANSFER_BUSY_TIMEOUT_MS) || CFG.TRANSFER_BUSY_TIMEOUT_MS < 5000) CFG.TRANSFER_BUSY_TIMEOUT_MS = 120000;
  if (!['auto', 'same', 'switch', 'vpn'].includes(CFG.IP_ROTATE_MODE)) { p.push(`IP_ROTATE_MODE 只能是 auto/same/switch/vpn，当前 "${CFG.IP_ROTATE_MODE}"，已改为 auto`); CFG.IP_ROTATE_MODE = 'auto'; }
  if (!Number.isFinite(CFG.IP_ROTATE_TIMEOUT_MS) || CFG.IP_ROTATE_TIMEOUT_MS < 500) CFG.IP_ROTATE_TIMEOUT_MS = 8000;
  if (!Number.isFinite(CFG.IP_ROTATE_DELAY_MS) || CFG.IP_ROTATE_DELAY_MS < 0) CFG.IP_ROTATE_DELAY_MS = 1500;
  if (!Number.isFinite(CFG.IP_ROTATE_MIN_INTERVAL_MS) || CFG.IP_ROTATE_MIN_INTERVAL_MS < 0) CFG.IP_ROTATE_MIN_INTERVAL_MS = 30000;
  if (!Number.isFinite(CFG.IP_ROTATE_MAX_ATTEMPTS) || CFG.IP_ROTATE_MAX_ATTEMPTS < 1) CFG.IP_ROTATE_MAX_ATTEMPTS = 2;
  CFG.IP_ROTATE_MAX_ATTEMPTS = Math.min(10, Math.floor(CFG.IP_ROTATE_MAX_ATTEMPTS));
  if (!Number.isFinite(CFG.VPN_ROTATE_TIMEOUT_MS) || CFG.VPN_ROTATE_TIMEOUT_MS < 1000) CFG.VPN_ROTATE_TIMEOUT_MS = 30000;
  if (!Number.isFinite(CFG.MINER_SCAN_MS) || CFG.MINER_SCAN_MS < 10000) CFG.MINER_SCAN_MS = 900000;
  if (!Number.isFinite(CFG.MINER_SCAN_CONCURRENCY) || CFG.MINER_SCAN_CONCURRENCY < 1) CFG.MINER_SCAN_CONCURRENCY = 4;
  CFG.MINER_SCAN_CONCURRENCY = Math.min(32, Math.floor(CFG.MINER_SCAN_CONCURRENCY));
  if (!Number.isFinite(CFG.MINER_RELEASE_DAYS) || CFG.MINER_RELEASE_DAYS < 1) CFG.MINER_RELEASE_DAYS = 100;
  if (!Number.isFinite(CFG.MINER_WITHDRAW_SLIPPAGE_BPS) || CFG.MINER_WITHDRAW_SLIPPAGE_BPS < 0 || CFG.MINER_WITHDRAW_SLIPPAGE_BPS > 5000) CFG.MINER_WITHDRAW_SLIPPAGE_BPS = 200;
  for (const k of ['V9_POSITION_VAULT_ADDR', 'V9_GAME_LOCK_V7_ADDR', 'V9_LEGACY_GAME_LOCK_V7_ADDR', 'FSTAR_POSITION_VAULT_ADDR', 'FSTAR_MINING_VAULT_ADDR', 'V9_PAIR_ADDR', 'FSTAR_PAIR_ADDR']) {
    if (!/^0x[a-fA-F0-9]{40}$/.test(String(CFG[k] || ''))) { p.push(`${k} 地址格式无效，已忽略该矿机/交易对数据源`); }
  }
  return p.concat(cfgProblems);
}

// ---------------- 日志 ----------------
// v1.8.0: 单日 fts-*.log 原先没有大小上限（外壳只对 console-*.log 做了滚动），
// 长期挂机可能写满磁盘。按 FTS_LOG_MAX_MB 切到带序号的新文件；用「切新文件」
// 而不是 rename，避开 stream.end() 异步与同名重建的竞态。业务逻辑零改动。
let logStream = null;
let logStreamBytes = 0;
let logSeq = 0;
const LOG_MAX_BYTES = Math.max(1, Number(process.env.FTS_LOG_MAX_MB) || 20) * 1024 * 1024;
function logFilePath() {
  const day = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return path.join(LOG_DIR, 'fts-' + day + (logSeq ? '.' + logSeq : '') + '.log');
}
function openLogStream() {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    const f = logFilePath();
    logStream = fs.createWriteStream(f, { flags: 'a' });
    try { logStreamBytes = fs.statSync(f).size; } catch (e) { logStreamBytes = 0; }
    logStream.write(`\n===== 启动 v${VERSION} mode=${MODE} ${new Date().toLocaleString()} =====\n`);
  } catch (e) { /* 日志不可用时仅控制台 */ }
}
openLogStream();

const C = { g: '\x1b[32m', r: '\x1b[31m', y: '\x1b[33m', b: '\x1b[36m', d: '\x1b[0m' };
const tss = () => new Date().toLocaleTimeString('zh-CN', { hour12: false });
const short = a => (a || 'SYS').slice(0, 8);

function log(level, addr, msg, color) {
  const line = `[${tss()}] [${level}] [${short(addr)}] ${msg}`;
  console.log((color || '') + line + C.d);
  try {
    if (logStreamBytes > LOG_MAX_BYTES) {
      try { logStream && logStream.end(); } catch (e) { }
      logSeq++;
      openLogStream();
    }
    logStream.write(line + '\n');
    logStreamBytes += Buffer.byteLength(line + '\n');
  } catch (e) { }
}
// 同一原因的报错做节流，避免每个块刷屏（默认 60s 内只报一次）
// v1.8.0: errSeen 原先是唯一没有上限的 Map —— 归一化只替换十进制数字，
// tx.hash / 长十六进制串会不断产生新 key，长期挂机内存单调增长。现在加容量
// 上限 + TTL 淘汰，并把长十六进制串整体归一化。只影响日志节流，不影响业务判定。
const errSeen = new Map();
const ERR_SEEN_MAX = 2000;
const ERR_SEEN_TTL_MS = 300000;
function normErrKey(m) {
  // 顺序很重要：先整体吃掉 tx.hash 这类长串，再归一化十进制数字，否则
  // hash 里的数字会先被切成一串 '#'，长串正则就再也匹配不上了。
  return String(m).replace(/0x[a-fA-F0-9]{16,}/gi, 'HEX').replace(/\d+(\.\d+)?/g, '#');
}
function pruneErrSeen(now) {
  if (errSeen.size <= ERR_SEEN_MAX) return;
  const cutoff = now - ERR_SEEN_TTL_MS;
  for (const [k, v] of errSeen) if (v < cutoff) errSeen.delete(k);
  let drop = errSeen.size - ERR_SEEN_MAX;
  if (drop > 0) for (const k of errSeen.keys()) { if (drop-- <= 0) break; errSeen.delete(k); }
}
function errOnce(addr, m, ms) {
  const gap = ms === undefined ? 60000 : ms;
  const key = (addr || '') + '|' + normErrKey(m);
  const now = Date.now();
  const last = errSeen.get(key) || 0;
  if (now - last < gap) return;
  errSeen.set(key, now);
  pruneErrSeen(now);
  err(addr, m);
}

const info = (a, m) => log('INFO', a, m);
const ok = (a, m) => log(' OK ', a, m, C.g);
const warn = (a, m) => log('WARN', a, m, C.y);
const err = (a, m) => log('ERR ', a, m, C.r);
const fatal = (a, m) => log('FATAL', a, m, C.r);

// 警告就是警告: 用黄色 WARN，不要打成红色 ERR 吓人
function warnOnce(addr, m, ms) {
  const gap = ms === undefined ? 60000 : ms;
  const key = 'W|' + (addr || '') + '|' + normErrKey(m);
  const now = Date.now();
  if (now - (errSeen.get(key) || 0) < gap) return;
  errSeen.set(key, now);
  pruneErrSeen(now);
  warn(addr, m);
}

// ---------------- 错误详情 ----------------
function decodeRevert(e) {
  try {
    const data = e.data || (e.info && e.info.error && e.info.error.data) || (e.error && e.error.data);
    if (typeof data === 'string' && data.startsWith('0x08c379a0')) {
      return ethers.AbiCoder.defaultAbiCoder().decode(['string'], '0x' + data.slice(10))[0];
    }
    if (typeof data === 'string' && data !== '0x') return 'raw=' + data.slice(0, 20) + '...';
  } catch (x) { }
  return null;
}
function formatError(e) {
  if (!e) return '未知错误';
  const parts = [];
  parts.push('code=' + (e.code || e.name || 'UNKNOWN'));
  const msg = e.shortMessage || e.reason || e.message || '';
  if (msg) parts.push('msg=' + String(msg).replace(/\n/g, ' ').slice(0, 300));
  const rv = decodeRevert(e);
  if (rv) parts.push('revert=' + rv);
  if (e.action) parts.push('action=' + e.action);
  if (e.transaction && e.transaction.to) parts.push('to=' + e.transaction.to);
  if (e.info && e.info.error && e.info.error.message) parts.push('rpc=' + String(e.info.error.message).slice(0, 200));
  return parts.join(' | ');
}
function rpcDetail(e) {
  if (!e) return '';
  const bits = [];
  const push = v => { if (v && typeof v === 'string' && bits.length < 10) bits.push(v); };
  push(e.shortMessage); push(e.reason); push(e.message);
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 3) return;
    if (o.message) push(o.message);
    if (o.code !== undefined) push(String(o.code));
    if (o.error) walk(o.error, depth + 1);
    if (o.info) walk(o.info, depth + 1);
  };
  walk(e.error, 0); walk(e.info, 0);
  return bits.join(' | ');
}
// "还没到能领的时候 / 暂时因资金或节点原因领不了"的 revert: 不能标记为已领取，
// 否则结算窗口一开、或资金/gas 补上后就永远错过 —— 这正是"钱后来够了却没再领"的根因。
function isTransientClaimRevert(e) {
  const t = (decodeRevert(e) || '') + ' ' + (e && (e.reason || e.shortMessage || e.message) || '') + ' ' + rpcDetail(e);
  return /not refunding|vrf pending|not drawn|please wait|try again|still open|not settled|not ended|not complete|round not|insufficient funds|insufficient balance|not enough|too early|not ready|window|gas too low|underpriced/i.test(t);
}
// 只有"明确是终态"的 revert 才允许永久标记为已领，避免把可恢复的失败误判为永久。
// 拿不准(空 reason / 未知 revert)一律不算终态 -> 不标记，留给下一轮重试。
function isTerminalClaimSkipReason(e) {
  const t = (decodeRevert(e) || '') + ' ' + (e && (e.reason || e.shortMessage || e.message) || '') + ' ' + rpcDetail(e);
  return /already claimed|already refunded|already paid|already received|not in round|not\s+(?:a\s+|the\s+)?winner|not eligible|no refund|nothing to claim|已经领|已领取|没有可领/i.test(t);
}
function isNetworkErr(e) {
  if (!e) return false;
  if (['NETWORK_ERROR', 'TIMEOUT', 'SERVER_ERROR'].includes(e.code)) return true;
  const s = rpcDetail(e);
  // v1.8.6: 429 必须带词边界。错误详情里嵌着交易 calldata/随机地址等十六进制串，
  // 裸 /429/ 会命中 "0x…a429b…" 这种纯巧合子串 —— 真实链压测实测: 业务 revert
  // (missing revert data) 因 from 地址恰好含 "429" 被误判成网络故障，触发无辜节点冷却。
  return /ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|fetch failed|socket hang up|could not coalesce|\b429\b|too many requests|rate limit/i.test(s);
}
// console.log 写管道是异步的，直接 process.exit 可能在 flush 前退出、把最后几行截掉
// (重定向到文件时尤其明显)。这里等 stdout 排空再退，exitCode 先设好兜底。
function exitFlush(code) {
  process.exitCode = code;
  try { process.stdout.write('', () => process.exit(code)); }
  catch (e) { process.exit(code); }
}
// v1.8.0: Promise.race 不会取消落败分支 —— 超时定时器会一直挂到 ms 到点。
// 高频 RPC 下会累积大量「已完成但仍待触发」的 Timeout 句柄。finally 里显式
// clearTimeout；返回值、超时抛错时机、错误对象与原版完全一致。
function withTimeout(p, ms, label) {
  let timer = null;
  const timeout = new Promise((_, rej) => {
    timer = setTimeout(() => rej(Object.assign(
      new Error('超时 ' + ms + 'ms: ' + (label || '')), { code: 'TIMEOUT' })), ms);
  });
  return Promise.race([p, timeout]).finally(() => { if (timer !== null) clearTimeout(timer); });
}

// ---------------- ABI ----------------
const QUEUE_ABI = [
  'function currentRound(uint8 room) view returns (uint256)',
  'function roundInfo(uint8 room, uint256 roundIndex) view returns (uint256 count, uint256 startTime, uint8 state, uint256 deadline, address[] winners)',
  'function roomConfigs(uint8 room) view returns (uint256 ticketPrice, uint256 maxCapacity, uint256 winnerCount, uint256 loserAirdropUsd, uint256 quotaThreshold, bool enabled, uint16 dailyRoundLimit, uint16 todayRounds, uint32 todayRoundsDay)',
  'function enterQueue(uint8 room, address referrer)',
  // v1.9.0: V9 入场必须使用官方许可；round 绑定当前链上 expectedRound(room)。
  // v1.10.0 修复: V9 的 enterQueueWithPermit 有 4 个参数(room, referrer, permit, signature)，
  // 与官网 bundle index-BPuZa_S7.js 的 ABI 和实际调用 args:[room,referrer,permitObj,sig] 一致；
  // 此前误用了 FStar 的 3 参数签名，ethers 编码 4 个实参会直接抛错，真实 V9 入场永远发不出去。
  // FStar 队列没有 referrer 参数，见下方 FSTAR_QUEUE_ABI。
  'function expectedRound(uint8 room) view returns (uint256)',
  'function enterQueueWithPermit(uint8 room, address referrer, (address player, uint8 room, uint256 round, uint256 expiry, uint256 nonce) permit, bytes signature)',
  'function claimRefundAndAirdrop(uint8 room, uint256 roundIndex)',
  'function claimRefundOnly(uint8 room, uint256 roundIndex)',
  'function claimWin(uint8 room, uint256 roundId, uint256 minFtsOut)',
  // v1.11.0: claimWin 最小输出(官网同款): winClaimFloorFts(room) 协议下限 / router().getAmountsOut(USDT→FTS) 报价
  'function winClaimFloorFts(uint8 room) view returns (uint256)',
  'function router() view returns (address)',
  'function formLP(uint8 room)',
  'function pendingQuotaUsd(address) view returns (uint256)',
  'function quotaMigrated(address) view returns (bool)',
  'function roomCount() view returns (uint8)',
  // v1.8.6: 补上链上实际存在的 referrerOfV2 —— 此前 ABI 缺失导致 resolveReferrer
  // 每次都抛 "not a function" 被静默吞掉，推荐人自动识别从未生效(README 承诺的功能)。
  // 已对照官网 bundle ABI 与链上 eth_call 双重核验(随机地址返回零地址，不 revert)。
  'function referrerOfV2(address) view returns (address)',
  'function allowance(address owner, address spender) view returns (uint256)' // 仅用于兼容性探测
];
// V9 全局风控熔断：true 时不得发起新的入场（官方允许领取/退款，脚本仍按官方规则处理）。
const V9_RISK_ABI = [
  'function circuitTripped() view returns (bool)'
];
// v1.9.0: 子币 FStar（FTS STAR 星辰计划，官方门户 /fstar/）独立队列 ABI。
// 取自 2026-12-19 官方 bundle index-B80kZMwM.js 的 ABI 声明（只列入场/只读所需）。
const FSTAR_QUEUE_ABI = [
  'function expectedRound(uint8 room) view returns (uint256)',
  'function roomConfigs(uint8 room) view returns (uint256 ticketFts, uint256 maxCapacity, uint8 winnerCount, uint256 loserAirdropUsd, uint256 winQuotaFts, uint256 activateQuotaFts, bool enabled, uint16 dailyRoundLimit, uint16 todayRounds, uint32 todayRoundsDay)',
  'function getRoundInfo(uint8 room, uint256 roundId) view returns (uint8 state, uint256 entryCount, uint256 startTime, uint256 vrfRequestId, uint256 winnerClaimDeadline, address[] winners)',
  'function roundsRemainingToday(uint8 room) view returns (uint16)',
  'function effectiveDailyRoundLimit(uint8 room) view returns (uint16)',
  'function getUserRoundStatus(uint8 room, uint256 roundId, address user) view returns (bool joined, bool isWinner, bool refundClaimed, bool winClaimed)',
  'function enterQueueWithPermit(uint8 room, (address player, uint8 room, uint256 round, uint256 expiry, uint256 nonce) permit, bytes signature)',
  'function claimRefundOnly(uint8 room, uint256 roundId)',
  'function claimRefundAndAirdrop(uint8 room, uint256 roundId)',
  'function claimWin(uint8 room, uint256 roundId, uint256 minFstarBought)',
  'function roundCount(uint8 room) view returns (uint256)',
  // v1.13.0: 新 FStar 队列(2026-12-25 官方更新)新增波次排期(09:30/15:30/20:30)与超时/VRT 卡住自救接口
  'function roundScheduleEnforced(uint8 room) view returns (bool)',
  'function settleOrRefundTimeout(uint8 room)',
  'function refundStuckVrf(uint8 room)',
  // v1.11.0: 中奖 claimWin 最小输出(官网同款: buybackBps → router.getAmountsOut(FTS→FSTAR) 减滑点)
  'function buybackBps() view returns (uint256)',
  'function router() view returns (address)'
];
// DEX 路由(官网 claimWin 报价用): PancakeSwap V2 Router getAmountsOut
const ROUTER_ABI = [
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)'
];
// v1.11.0: FStar 官网推荐关系适配器(与 V9 队列 referrerOfV2 读同一份链上绑定关系)
const FSTAR_REFERRAL_ADAPTER_ADDR = '0x61773098E9aF2e1a979bF30eCf83dB2915BC48c6';
const REFERRAL_ADAPTER_ABI = [
  'function referrerOf(address user) view returns (address)',
  'function directCountOf(address user) view returns (uint256)'
];
const FSTAR_RISK_ABI = ['function circuitTripped() view returns (bool)'];
const FSTAR_ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  // v1.11.0: 灵活资金决策 FTS 凑单(tryFlexTopUp 从富余账号转 FTS 给缺门票的账号)需要 transfer
  'function transfer(address to, uint256 amount) returns (bool)',
  'function decimals() view returns (uint8)'
];
// 矿机金库: 新版(v8)按档位释放，pendingOf 为当前可领总额
const MINING_V8_ABI = [
  'function pendingOf(address) view returns (uint256)',
  'function trancheCount(address) view returns (uint256)',
  'function machineOf(address) view returns ((uint256 quotaUsd, uint256 releasedUsd, uint256 startDay, uint256 claimedDays, bool done)[] list, bool isActive)',
  'function claim() returns (uint256)',
  'function claimTranche(uint256 index) returns (uint256)'
];
// 老版矿机金库
const MINING_LEGACY_ABI = [
  'function pendingReward(address) view returns (uint256)',
  'function machineOf(address) view returns (uint256 quotaUsd, uint256 releasedUsd, uint256 startDay, uint256 claimedDays, bool active)',
  'function claim() returns (uint256)'
];
const USDT_ABI = [
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function balanceOf(address account) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)'
];
// ---- v1.14.0 (1.txt #6): 矿机仓位/撤仓 ABI (2026-12-26 官网 bundle 核对) ----
// V9 新版仓位金库: 矿机以 LP 仓位表示，withdrawPosition 可提前撤仓(带滑点保护 minUsdt/minFts)
const V9_POSITION_VAULT_ABI = [
  'function activePositionCount(address) view returns (uint256)',
  'function activePositionIdsOf(address, uint256) view returns (uint256)',
  'function positionIdsOf(address, uint256) view returns (uint256)',
  'function positions(uint256) view returns (address account, uint256 lpAmount, uint256 initialUsdtLeg, uint256 initialFtsLeg, uint256 quotaUsd, uint256 releasedUsd, uint256 startDay, uint256 claimedDays, bool machineDone, bool lockActive, uint8 source, address offeredTo, uint256 transferCount)',
  'function pendingPosition(uint256) view returns (uint256)',
  'function claimPosition(uint256)',
  'function claimAllPositions()',
  'function withdrawPosition(uint256 id, uint256 minUsdt, uint256 minFts)'
];
// FStar 子币仓位金库: 同样用 LP 仓位表示矿机，withdrawPosition 提前撤仓(minFtsOut/minFstarOut)
const FSTAR_POSITION_VAULT_ABI = [
  'function activePositionCount(address) view returns (uint256)',
  'function userPositionIds(address, uint256) view returns (uint256)',
  'function positions(uint256) view returns (uint256 id, address owner, uint256 room, uint256 lpAmount, uint256 initialFtsLeg, uint256 initialFstarLeg, uint256 totalQuotaUsd, uint256 releasedUsd, uint256 totalClaimedFstar, uint256 startDay, uint256 claimedDays, bool machineDone, bool lockActive)',
  'function pendingPositionReward(uint256) view returns (uint256 pendingUsd, uint256 estimatedFstar, uint256 claimableDaysCount)',
  'function claimPosition(uint256)',
  'function claimAllPositions()',
  'function withdrawPosition(uint256 id, uint256 minFtsOut, uint256 minFstarOut)'
];
// V9 老版游戏锁仓(母币矿机的旧形态)
const GAME_LOCK_V7_ABI = [
  'function gameLockOf(address) view returns (uint256 lpAmount, uint256 usdtLeg, uint256 ftsLeg, bool active)',
  'function withdrawGameLP()'
];
// FStar 矿机金库(可选数据源: 若地址有合约代码则尝试读取 active 机器)
const FSTAR_MINING_VAULT_ABI = [
  'function machineOf(address) view returns (uint256 quotaUsd, uint256 releasedUsd, uint256 startDay, uint256 claimedDays, bool active)',
  'function pendingOf(address) view returns (uint256)'
];
// DEX Pair (撤仓 minOut 计算需要 totalSupply/reserves/token0/token1)
const MINER_PAIR_ABI = [
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function totalSupply() view returns (uint256)'
];
const MINING_V8_MACHINE_ABI = [
  'function machineOf(address) view returns ((uint256 quotaUsd, uint256 releasedUsd, uint256 startDay, uint256 claimedDays, bool done)[] list, bool isActive)'
];

// ---------------- 并发闸门 ----------------
// 公共节点对并发很敏感(429)，全局限制同时在飞的请求数，并保证最小间隔
class Semaphore {
  constructor(max) { this.max = Math.max(1, max); this.n = 0; this.q = []; this.lastAt = 0; }
  async acquire() {
    if (this.n < this.max) {
      this.n++;
    } else {
      // 排队等待: release() 会把令牌"直接转交"给等待者(不减少 n)，
      // 所以这里绝不能再自增 —— 否则等待者恢复前新来的 acquire 会看到 n<max 插队，
      // 最终并发数被顶穿，超过 RPC_MAX_CONCURRENT。
      await new Promise(r => this.q.push(r));
    }
    const gap = CFG.RPC_MIN_SPACING_MS - (Date.now() - this.lastAt);
    if (gap > 0) await sleep(gap);
    this.lastAt = Date.now();
  }
  release() {
    const next = this.q.shift();
    if (next) { next(); return; }   // 令牌转交，n 保持不变
    this.n = Math.max(0, this.n - 1);
  }
  async run(fn) { await this.acquire(); try { return await fn(); } finally { this.release(); } }
}
const rpcGate = new Semaphore(CFG.RPC_MAX_CONCURRENT);

// ---------------- 多节点分层池 ----------------
// 每个节点一个独立闸门(按档位定阈值)，账号平摊到节点；节点闸门满/冷却时溢出到负载最低的健康节点。
// 这样 100 个账号的请求分散到 N 个节点并行，而不是全挤在单一节点/单一闸门。
function nodeTier(url) {
  // BSC 官方 dataseed 域名(bnbchain.org 及其两个官方社区镜像 defibit.io/ninicoin.io)
  // = 快档(闸门14)，其余公共节点 = 慢档(闸门12)
  return /(bnbchain\.org|defibit\.io|ninicoin\.io)/.test(url) ? 'fast' : 'slow';
}
// v1.8.6: 禁用 ethers 的请求批处理(batchMaxCount:1)。真实链 100 账号压测发现两类
// 批量专属故障: ①官方 dataseed 对批量 eth_call 直接限流(-32005 "method eth_call
// in batch triggered rate limit" -> BAD_DATA 风暴, 单次压测 140 次); ②thirdweb 对
// 批量请求体返回 413 Payload Too Large(70 次)。引擎自有"每节点闸门 + 40ms 最小间隔"
// 限流体系, 不依赖 ethers 合批; 关闭后每个请求独立走闸门, 节点负载可预测, 两类故障归零。
const PROVIDER_OPTS = { staticNetwork: true, batchMaxCount: 1 };
class NodeConn {
  constructor(url, max) {
    this.url = url;
    this.gate = new Semaphore(max);
    this.provider = new ethers.JsonRpcProvider(url, CFG.CHAIN_ID, PROVIDER_OPTS);
    this.cooldownUntil = 0;
    this.latency = 0;
    this.ok = true;
    this.inflight = 0;
    this.sent = 0;
    this.failed = 0;
  }
  get available() { return this.ok && this.cooldownUntil <= Date.now(); }
  get load() { return this.gate.n / this.gate.max; }
}
class NodePool {
  constructor(urls) {
    this.nodes = urls.map(u => new NodeConn(u, CFG.NODE_TIER_CONCURRENCY[nodeTier(u)]));
    this.enabled = CFG.NODE_POOL_ENABLED && this.nodes.length > 0;
  }
  // 选节点: 优先 preferred(账号专属节点)，其不可用/满则挑负载最低的健康节点
  pick(preferred) {
    if (preferred && preferred.available && preferred.load < 0.9) return preferred;
    // v1.8.0: 线性选 (load, latency) 最小者。原来每次 RPC 都 filter + slice + sort，
    // 产生两份临时数组并做 O(n log n) 排序；线性扫描结果完全一致，零临时分配。
    // 不改动节点池、并发闸门、冷却判定等任何逻辑。
    let best = null, bestLoad = Infinity, bestLat = Infinity, sawHealthy = false;
    for (const n of this.nodes) {
      if (!n.available) continue;
      sawHealthy = true;
      const l = n.load;
      if (l < bestLoad || (l === bestLoad && n.latency < bestLat)) {
        best = n; bestLoad = l; bestLat = n.latency;
      }
    }
    if (sawHealthy) return best;
    // 全部冷却：退回负载最低（与旧行为一致）
    let fallback = this.nodes[0];
    for (const n of this.nodes) {
      if (n.load < fallback.load || (n.load === fallback.load && n.latency < fallback.latency)) fallback = n;
    }
    return fallback;
  }
  // 在选中节点的闸门内执行 fn(provider, node)。核心: 把请求分散到各节点独立闸门。
  // fn 第二个参数是选中的节点对象，供 RpcManager 在 429/失败时精准冷却该节点。
  async run(fn, preferred) {
    if (!this.enabled) return rpcGate.run(() => fn(this.nodes[0].provider, this.nodes[0]));
    // 重试时重新选节点: 排队等待期间原节点可能已被 429 冷却，不能在 acquire 后还打它
    for (let attempt = 0; attempt < 4; attempt++) {
      const node = this.pick(preferred);
      await node.gate.acquire();
      // 关键: 拿到令牌后再确认节点仍可用。若排队期间被冷却，释放令牌重选，
      // 否则已被冷却的节点仍会收到请求，导致同一节点被反复 429(实测会连续冷却 10 次)
      if (!node.available && this.nodes.some(n => n.available)) {
        node.gate.release();
        preferred = null;
        continue;
      }
      node.inflight++;
      try {
        const r = await fn(node.provider, node);
        node.sent++;
        node.failed = 0;   // v1.8.6: 成功即清零连续失败计数(分级冷却依赖"连续"语义)
        return r;
      } finally {
        node.inflight--;
        node.gate.release();
      }
    }
    // 所有节点都在冷却: 兜底用负载最低的(总比卡死强)
    const node = this.pick(null);
    await node.gate.acquire();
    node.inflight++;
    try { return await fn(node.provider, node); }
    finally { node.inflight--; node.gate.release(); }
  }
  cooldown(node, ms) { if (node) { node.cooldownUntil = Date.now() + (ms || 30000); } }
  stats() { return this.nodes.map(n => `${n.url.replace('https://','')}:${n.gate.max}/${n.inflight}${n.available ? '' : '(冷却)'}`).join(' '); }
}
const nodePool = new NodePool(CFG.HTTP_POOL);

// ---------------- 429 / 限流识别 ----------------
function isRateLimited(e) {
  const s = (e.shortMessage || e.message || '') + (e.info && e.info.error && e.info.error.message || '');
  // v1.8.6: 429 加词边界(\b)，防止错误详情里的十六进制串(calldata/地址/哈希)巧合命中
  if (e.code === 'SERVER_ERROR' && /\b429\b|too many requests|rate limit|over rate|exceed/i.test(s)) return true;
  // v1.8.6: ethers v6 会把多数非标准 JSON-RPC 错误(含节点限流)包成
  // UNKNOWN_ERROR("could not coalesce error")或 BAD_DATA("missing response for request")，
  // 原始限流文案嵌在 message/嵌套 error 里(实测官方 dataseed 对批量 eth_call 返回
  // -32005 "method eth_call in batch triggered rate limit" 就是 BAD_DATA 形态)。
  // 不补这些形态，429 专用路径(30s 冷却+计数)永远不触发，全靠通用网络错误路径兜底。
  // 注意: 这里只认明确的限流文案，不认裸 "429"(可能误伤 revert 数据里的哈希/地址子串)，
  // 也不认 "exceed"(业务 revert "transfer amount exceeds balance" 会命中，绝不能当成限流)。
  if ((e.code === 'UNKNOWN_ERROR' || e.code === 'BAD_DATA') && /too many requests|rate limit/i.test(rpcDetail(e))) return true;
  return false;
}
// v1.8.5: 有些公共节点只允许 eth_blockNumber/eth_getBalance，读合约时返回
// "The method eth_call is not supported." —— 这是节点能力问题(不是业务 revert)，
// 必须冷却换节点，否则会一直打同一个废节点刷 CALL_EXCEPTION。
function isNodeCallUnsupported(e) {
  const s = rpcDetail(e) + ' ' + (e && e.info && e.info.error && e.info.error.message || '');
  return /eth_call is not supported|method .*not supported|method not allowed|not supported.*eth_call/i.test(s);
}
// 节点冷却表: 被限流的节点短时间内不再使用
const cooldown = new Map();
const cooldownLeft = url => Math.max(0, (cooldown.get(url) || 0) - Date.now());
function markCooldown(url, ms) { cooldown.set(url, Date.now() + ms); }

// ---------------- RPC 管理器 ----------------
class RpcManager {
  constructor(urls) {
    this.urls = urls.slice();
    this.index = 0;
    this.provider = null;
    this.failStreak = 0;
    this.listeners = [];
    this.stats429 = 0;
    this.rotating = null;   // 换节点去重: 并发的 rotate() 共用同一次探测结果
  }
  onRotate(fn) { this.listeners.push(fn); }
  makeProvider(url) {
    return new ethers.JsonRpcProvider(url, CFG.CHAIN_ID, PROVIDER_OPTS);
  }
  async probe(url) {
    const t0 = Date.now();
    try {
      const p = this.makeProvider(url);
      const h = await withTimeout(p.getBlockNumber(), CFG.PROBE_TIMEOUT_MS, 'getBlockNumber');
      // 有些公共节点允许 eth_blockNumber 但屏蔽 eth_call(会报 400 / "eth_call is not supported")，
      // 这种节点会导致预演和余额读取全挂，必须在这里筛掉。
      // v1.8.4: 探测用短超时(默认5s)，坏节点快速失败；正式调用仍用 RPC_TIMEOUT_MS(12s)。
      const ret = await withTimeout(p.call({ to: CFG.USDT_ADDR, data: '0x313ce567' }), CFG.PROBE_TIMEOUT_MS, 'eth_call');
      if (!ret || ret === '0x') throw new Error('eth_call 返回空');
      // v1.8.5: 再读一次队列合约的 roomCount()（selector 0xdf93a4e3，正常返回 4）。
      // 实测有节点(meowrpc)只读 USDT 能过、读队列却返回 "The method eth_call is not supported."，
      // 必须在探测阶段就筛掉这种半残节点。用 roomCount 而非 currentRound，后者在无轮次时会 revert。
      const qret = await withTimeout(p.call({ to: CFG.QUEUE_ADDR, data: '0xdf93a4e3' }), CFG.PROBE_TIMEOUT_MS, 'eth_call(queue)');
      if (!qret || qret === '0x') throw new Error('队列合约 eth_call 返回空');
      // v1.8.6: 并发脆弱筛查。实测 bsc.drpc.org 串行全过、并发>=2 却 100% 返回
      // "400 Bad Request" —— 三项串行探测拦不住这类节点，进池后会在多账号负载下
      // 持续报错刷冷却。这里发 4 路并发 getBlockNumber，失败 >=2 判为并发脆弱剔除。
      const burst = await Promise.allSettled(Array.from({ length: 4 }, () =>
        withTimeout(p.getBlockNumber(), CFG.PROBE_TIMEOUT_MS, 'burst')));
      const burstFail = burst.filter(r => r.status === 'rejected').length;
      if (burstFail >= 2) throw new Error(`并发脆弱: 4 路并发请求 ${burstFail} 路失败(串行正常, 高并发下不可用)`);
      // v1.8.6: revert data 完整性筛查。实测 blockrazor 在负载下会把合约 revert 的 data
      // 剥掉(变成 "missing revert data")——引擎靠 revert 文本区分"终态/瞬态"领取分类，
      // data 被剥会把"已领取"当网络故障无限重试(白烧请求)或把可领的误标永久跳过(漏领)。
      // 用一笔必然业务 revert 的调用(领取不存在的轮次 999999999)验证节点回传 data。
      try {
        await withTimeout(p.call({
          to: CFG.QUEUE_ADDR,
          // claimRefundAndAirdrop(0, 999999999): selector + uint8(0) + uint256(999999999)
          data: '0xd526ec6c' + '0'.repeat(64) + '0'.repeat(56) + '3b9ac9ff'
        }), CFG.PROBE_TIMEOUT_MS, 'revert-probe');
        // 竟然没 revert: 该节点对无效调用返回空成功，同样不可信
        throw new Error('revert 探测未按预期失败，节点返回不可信');
      } catch (e2) {
        if (/revert 探测未按预期失败/.test(e2.message)) throw e2;
        const hasData = !!(e2.data || (e2.info && e2.info.error && e2.info.error.data));
        const isRevert = e2.code === 'CALL_EXCEPTION' || /revert/i.test(String(e2.shortMessage || e2.message || ''));
        if (isRevert && !hasData) throw new Error('节点剥离 revert data(missing revert data)，会破坏领取终态/瞬态分类');
        if (!isRevert) throw e2;   // 其它异常(超时/网络)按原样抛出
      }
      return { url, latency: Date.now() - t0, height: h, ok: true };
    } catch (e) {
      return { url, ok: false, error: e };
    }
  }
  // v1.8.6: 把一轮探测结果同步进 nodePool(pickBest 与 _rotate 共用同一口径):
  // 探测通过的节点恢复可用并刷新延迟(解除启动期/故障期打的池层冷却)，
  // 探测失败的节点冷却 5 分钟。本轮没被探测的节点(如 rotate 第一轮跳过冷却节点)保持原状。
  // 修复: 旧实现只有 pickBest 做同步，运行期 rotate 换节点后，
  // 启动时被剔除的节点即使恢复也永远不会复活，坏节点也不进池层冷却。
  syncPool(rs) {
    if (!nodePool.enabled || !Array.isArray(rs) || !rs.length) return;
    let changed = false;
    for (const n of nodePool.nodes) {
      const r = rs.find(x => x.url === n.url);
      if (!r) continue;                        // 本轮未探测，不动
      if (r.ok) {
        if (!n.ok || n.cooldownUntil > Date.now()) changed = true;
        n.latency = r.latency; n.ok = true; n.cooldownUntil = 0;
      } else {
        if (n.ok) changed = true;
        n.ok = false; n.cooldownUntil = Date.now() + 300000;
      }
    }
    if (changed) nodePool.nodes.sort((a, b) => (a.latency || 99999) - (b.latency || 99999));
    return changed;
  }
  async pickBest() {
    const rs = await Promise.all(this.urls.map(u => this.probe(u)));
    const good = rs.filter(r => r.ok).sort((a, b) => a.latency - b.latency);
    if (!good.length) {
      const detail = rs.map(r => `${r.url} -> ${r.error ? (r.error.shortMessage || r.error.message) : 'x'}`).join('; ');
      throw new Error('所有 HTTP 节点不可用: ' + detail);
    }
    good.forEach(r => info('SYS', `节点可用: ${r.url} 延迟=${r.latency}ms 高度=${r.height}`));
    // 把探测结果同步到 nodePool: 不可用节点标记冷却，可用的记录延迟
    this.syncPool(rs);
    if (nodePool.enabled) {
      nodePool.nodes.sort((a, b) => (a.latency || 99999) - (b.latency || 99999));
      ok('SYS', `节点分层池已就绪: ${nodePool.nodes.filter(n => n.ok).length}/${nodePool.nodes.length} 个节点，每节点独立闸门(${CFG.NODE_TIER_CONCURRENCY.fast}/${CFG.NODE_TIER_CONCURRENCY.slow})`);
    }
    this.index = this.urls.indexOf(good[0].url);
    this.provider = this.makeProvider(good[0].url);
    ok('SYS', `主节点: ${good[0].url} (${good[0].latency}ms)`);
    return this.provider;
  }
  async rotate() {
    // 多账号/多循环可能同时触发换节点: 合并成一次探测，避免同一 URL 被并发打 4 次、日志刷屏
    if (this.rotating) return this.rotating;
    this.rotating = this._rotate()
      .catch(e => { warnOnce('SYS', '切换节点异常: ' + formatError(e), 60000); return false; })
      .finally(() => { this.rotating = null; });
    return this.rotating;
  }
  async _rotate() {
    const old = this.urls[this.index];
    // v1.8.4: 并行探测所有候选(原来串行逐个等，坏节点 12s 一个要等一串)。
    // 用 PROBE_TIMEOUT_MS 短超时，整体耗时 = 最慢的一个探测，而不是所有节点之和。
    // 第一轮排除冷却节点；全灭时第二轮放宽(忽略冷却)再试一次。
    for (let pass = 0; pass < 2; pass++) {
      const candidates = this.urls
        .map((u, idx) => ({ u, idx }))
        .filter(({ u }) => pass === 1 || cooldownLeft(u) <= 0);
      if (!candidates.length) continue;
      const rs = await Promise.all(candidates.map(async ({ u, idx }) => ({ ...(await this.probe(u)), idx })));
      for (const r of rs) {
        if (!r.ok) warnOnce('SYS', `备用节点不可用 ${r.url}: ${formatError(r.error)}`, 60000);
      }
      const good = rs.filter(r => r.ok).sort((a, b) => a.latency - b.latency);
      if (good.length) {
        const best = good[0];
        // v1.8.6: 同步池健康状态(恢复的节点复活、失败的节点冷却)，再切主节点并通知监听者
        this.syncPool(rs);
        this.index = best.idx;
        this.provider = this.makeProvider(best.url);
        this.failStreak = 0;
        warn('SYS', `已切换节点: ${old} -> ${best.url} (${best.latency}ms，${good.length} 个可用)`);
        for (const fn of this.listeners) { try { fn(this.provider); } catch (e) { } }
        return true;
      }
    }
    warn('SYS', '所有节点探测失败(或被限流冷却)，3 秒后重试');
    await sleep(3000);
    return false;
  }
  async rpc(fn, label, preferred) {
    let lastErr;
    let usedNode = null;
    for (let i = 0; i < CFG.MAX_RPC_RETRY; i++) {
      // 闸门只保护"发请求"这一瞬间；重试的退避/换节点必须在闸门外，
      // 否则一次慢/失败的重试会占住名额，把整个引擎堵死(实测会静默卡住)
      // 通过 nodePool 分发: fn 收到被选中节点的 provider 和 node 对象。
      try {
        const r = await nodePool.run((provider, node) => {
          usedNode = node;
          // 全局兜底超时: 没有它，一个卡死的 HTTP 请求会永久占住闸门名额，静默死锁
          return withTimeout(Promise.resolve(fn(provider, node)), CFG.RPC_TIMEOUT_MS, 'rpc');
        }, preferred);
        this.failStreak = 0;
        return r;
      } catch (e) {
        lastErr = e;
        this.failStreak++;
      }
      // ---- 以下重试逻辑都在闸门之外 ----
      if (isRateLimited(lastErr)) {
        this.stats429++;
        const backoff = 2000 * (i + 1);
        const badUrl = usedNode ? usedNode.url : this.urls[this.index];
        warn('SYS', `节点限流(429) 第 ${this.stats429} 次，冷却 ${badUrl} 30s 并切换到其它节点: ${formatError(lastErr).slice(0, 110)}`);
        nodePool.cooldown(usedNode, 30000);
        markCooldown(badUrl, 30000);
        await this.rotate();
        await sleep(backoff);
        continue;
      }
      const nodeBroken = isNodeCallUnsupported(lastErr) || isNetworkErr(lastErr);
      const transient = ['NETWORK_ERROR', 'SERVER_ERROR', 'TIMEOUT', 'BAD_DATA'].includes(lastErr.code) || !lastErr.code || nodeBroken;
      if (transient) {
        if (usedNode) {
          usedNode.failed++;
          // v1.8.6: 分级冷却(100 账号真实链压测结论)。
          // 旧逻辑把网络类错误(TIMEOUT/重置)一次性冷却 5 分钟 —— 领取扫描首轮风暴
          // (100 账号 × 回看20轮 × 2次staticCall ≈ 数千次 eth_call)会让偶发变慢的健康节点
          // 被成批打入 5 分钟冷却，实测节点池从 15/16 掉到 4/16，剩余节点被压垮形成连锁。
          // 现在: 能力型故障(eth_call 不支持)是确定性的，维持 5 分钟；网络类抖动从 5s 起
          // 按连续失败次数指数升级(5s→10s→…→300s 封顶)，成功一次即清零。
          // 真死节点仍会被 rotate 探测失败 + syncPool 标记 300s 冷却，不会漏杀。
          const cool = isNodeCallUnsupported(lastErr)
            ? 300000
            : Math.min(300000, 5000 * Math.pow(2, Math.max(0, usedNode.failed - 1)));
          nodePool.cooldown(usedNode, cool);
        }
        if (nodeBroken || this.failStreak >= 2) {
          warnOnce('SYS', `节点不可用(${formatError(lastErr).slice(0, 70)})，冷却并切换: ${usedNode ? usedNode.url : ''}`, 60000);
          await this.rotate();
        }
        await sleep(400 * (i + 1));
        continue;
      }
      throw lastErr;
    }
    throw lastErr;
  }
  // 统一的"受闸门保护"的直连调用(用于不经过重试逻辑的场景)
  gated(fn) { return nodePool.enabled ? nodePool.run(fn) : rpcGate.run(fn); }
  // 账号专属节点: 按索引平摊到各节点(节点数=账号数时一对一，多账号则轮转平摊)
  nodeFor(index) { return nodePool.enabled ? nodePool.nodes[index % nodePool.nodes.length] : null; }
}

// ---------------- 全局状态 ----------------
const mgr = new RpcManager(CFG.HTTP_POOL);
const instances = [];

// ================= v1.12.0: 运维调度层（多代理池 / 归因 / 容量 / 静默失败 / 归集 / Gas） =================
// 说明: 这些能力由 V9 引擎包内的 ops 模块提供纯逻辑，这里只做与主引擎的接线。
//       未配置 PROXY_POOL 时 = 直连单出口，旧行为完全不变（旧回归场景全部走这条路径）。
const V9OPS = (V9ENGINE && V9ENGINE.ops) || null;
const OPS = {
  pool: null,          // ProxyPool
  affinity: null,      // AffinityScheduler
  attributor: null,    // BanAttributor
  silent: null,        // SilentFailureTracker
  gas: null,           // GasLedger
  admitted: null,      // Set<addr>  throttle 策略下放行的钱包
  appliedVerdicts: new Set(),
  alertLastAt: 0,
  alertLastMsg: '',
  rr: 0,
  pkByAddr: new Map(), // address(lower) -> privateKey（归集/新钱包用，绝不落日志）
  transferBusy: new Map(), // address(lower) -> {kind:'fund'|'sweep', at} 转入/转出互斥锁(v1.14.0)
  ipRotating: new Set(),   // 正在换 IP 的代理 id(v1.14.0)
  ipTracker: null,         // IpRotationTracker(v1.14.0)
  lastRotation: null,      // 最近一次换 IP 结果(审计/告警)
  cleanupRunning: false,
  minerScanRunning: false,
  reserveEnsuring: false,
  inited: false,
};

function opsAvailable() { return !!(V9OPS && typeof V9OPS.ProxyPool === 'function'); }

function loadGasStats() {
  try {
    const f = path.join(ROOT, CFG.GAS_STATS_FILE || 'gas-stats.json');
    if (fs.existsSync(f)) OPS.gas.load(JSON.parse(fs.readFileSync(f, 'utf8')));
  } catch (e) { /* 统计文件损坏不影响主流程 */ }
}
function saveGasStats() {
  try {
    const f = path.join(ROOT, CFG.GAS_STATS_FILE || 'gas-stats.json');
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(OPS.gas.toJSON()));
    fs.renameSync(tmp, f);
  } catch (e) { /* ignore */ }
}

function opsInit() {
  if (!opsAvailable() || OPS.inited) return;
  OPS.inited = true;
  OPS.silent = new V9OPS.SilentFailureTracker({ threshold: CFG.SILENT_FAIL_THRESHOLD, cooldownMs: CFG.SILENT_FAIL_COOLDOWN_MS });
  OPS.gas = new V9OPS.GasLedger();
  if (typeof V9OPS.IpRotationTracker === 'function') {
    OPS.ipTracker = new V9OPS.IpRotationTracker({ minIntervalMs: CFG.IP_ROTATE_MIN_INTERVAL_MS, maxAttempts: CFG.IP_ROTATE_MAX_ATTEMPTS });
  }
  loadGasStats();
  if (Array.isArray(CFG.PROXY_POOL) && CFG.PROXY_POOL.length) {
    OPS.pool = new V9OPS.ProxyPool({
      capacity: CFG.PROXY_CAPACITY_C, windowMs: CFG.PROXY_WINDOW_MS,
      cooldownMs: CFG.PROXY_COOLDOWN_MS, banCooldownMs: CFG.PROXY_BAN_COOLDOWN_MS,
    });
    for (const e of CFG.PROXY_POOL) {
      const before = OPS.pool.invalid.length;
      OPS.pool.add(e);
      if (OPS.pool.invalid.length > before) {
        const inv = OPS.pool.invalid[OPS.pool.invalid.length - 1];
        warn('SYS', `[代理池] 忽略无效代理 ${inv.label}: ${inv.error}`);
      }
    }
    if (OPS.pool.size) {
      const nodes = (nodePool.enabled ? nodePool.nodes : []).map(n => ({ url: n.url, latencyMs: n.latency || Infinity, region: CFG.RPC_REGION_MAP[n.url] || null }));
      if (!nodes.length) for (const u of CFG.HTTP_POOL) nodes.push({ url: u, latencyMs: Infinity, region: CFG.RPC_REGION_MAP[u] || null });
      OPS.affinity = new V9OPS.AffinityScheduler({ pool: OPS.pool, rpcNodes: nodes, regionRpcMap: CFG.RPC_REGION_MAP });
      const snap = OPS.pool.snapshot();
      const resi = snap.proxies.filter(p => p.type === 'residential').length, dc = snap.proxies.filter(p => p.type === 'datacenter').length;
      info('SYS', `[代理池] 已加载 ${snap.total} 个代理(住宅=${resi} 机房=${dc} 未知=${snap.total - resi - dc}); 每代理安全容量 C=${CFG.PROXY_CAPACITY_C}/${Math.round(CFG.PROXY_WINDOW_MS / 1000)}s; 冷却=${Math.round(CFG.PROXY_COOLDOWN_MS / 1000)}s; 封禁冷却=${Math.round(CFG.PROXY_BAN_COOLDOWN_MS / 1000)}s; 严格模式=${CFG.PROXY_STRICT ? '开' : '关'}; 封禁归因=${CFG.PROXY_ATTRIBUTION ? '开' : '关'}; 容量策略=${CFG.CAPACITY_POLICY}`);
    } else {
      warn('SYS', '[代理池] PROXY_POOL 中没有有效代理，按直连模式运行');
    }
    OPS.attributor = new V9OPS.BanAttributor({
      windowMs: CFG.PROXY_ATTRIBUTION_WINDOW_MS, minWalletsForIpBan: CFG.PROXY_BAN_MIN_WALLETS,
      minProxiesForWalletBan: CFG.PROXY_WALLET_BAN_PROXIES,
    });
    info('SYS', `[代理调度] 速度优化: 体检延迟写入代理池 + 亲和调度按最低延迟优先(同延迟再均衡钱包数) + 同区最快 RPC 节点(rpcFor) + 钱包→代理粘性绑定`);
  }
}

function proxyLabelOf(proxyId) {
  const p = OPS.pool && OPS.pool.get(proxyId);
  return p ? p.label : String(proxyId || '-');
}

// ================= v1.14.0 (1.txt): 每日限制标记 / 储备钱包 / 安全删除 / 转入转出互斥 / 换 IP / 矿机扫描与撤仓 =================
const V14_CST_MS = 8 * 3600 * 1000;
function nextCstMidnightMs(ms = Date.now()) {
  const n = Number(ms) || Date.now();
  const dayStart = Math.floor((n + V14_CST_MS) / 86400000) * 86400000 - V14_CST_MS;
  return dayStart + 86400000;
}
function isReserveWalletRecord(w) {
  if (V9OPS && typeof V9OPS.isReserveRecord === 'function') return V9OPS.isReserveRecord(w);
  const st = String((w && w.STATUS) || '').toLowerCase();
  if (!(w && (w.ROLE === 'game' || w.MANAGED === true || w.ORIGIN === 'auto-created' || w.ORIGIN === 'reserve'))) return false;
  return w.RESERVE === true || st === 'reserve' || (w.ENABLED === false && w.ORIGIN === 'reserve');
}
function parseDailyLimitedScopes(rec) {
  const out = new Set();
  for (const s of String((rec && rec.DAILY_LIMITED_SCOPE) || '').split(',')) {
    const v = s.trim().toLowerCase();
    if (v === 'v9' || v === 'fstar' || v === 'all') out.add(v);
  }
  return out;
}
/** 钱包当前是否处于"官方每日限制"标记中(只标记当天, 次日 UTC+8 00:00 自动取消)。 */
function isWalletDailyLimited(inst, scope = 'v9') {
  if (!inst || !inst.dailyLimited) return false;
  const dl = inst.dailyLimited;
  if (dl.until && Date.now() >= dl.until) return false;
  if (!dl.scopes || typeof dl.scopes.has !== 'function') return true;
  return dl.scopes.has('all') || dl.scopes.has(scope);
}
/**
 * 达到官方每日限制 → 把钱包标记为不可用(daily_limited)，只标记一天：
 * 记录 DAILY_LIMITED_DAY(UTC+8)/DAILY_LIMITED_UNTIL(次日 00:00 UTC+8)/原因/时间；
 * 不删除记录/私钥，次日由 clearExpiredDailyLimits 自动取消。
 */
function markWalletDailyLimited(inst, { scope = 'v9', reason = '', nowMs = Date.now() } = {}) {
  if (!CFG.WALLET_DAILY_LIMIT_MARK) return false;
  if (!inst || !inst.conf) return false;
  const now = Number(nowMs) || Date.now();
  const curStatus = String(inst.conf.STATUS || 'active').toLowerCase();
  if (curStatus === 'quarantined' || curStatus === 'reserve' || curStatus === 'deleted' || inst.quarantined || inst.retired) return false;
  if (isReserveWalletRecord(inst.conf)) return false;
  const keepScopes = inst.dailyLimited && inst.dailyLimited.until > now ? Array.from(inst.dailyLimited.scopes || []) : [];
  if (keepScopes.length && (keepScopes.includes('all') || keepScopes.includes(String(scope).toLowerCase()))) return false; // 已标记，不重复刷日志/写盘
  const ttlMs = Math.max(0, Number(CFG.WALLET_DAILY_LIMIT_TTL_MS) || 0);
  const prevStatus = (inst.conf.DAILY_LIMITED_PREV_STATUS && String(inst.conf.STATUS || '').toLowerCase() === 'daily_limited') ? inst.conf.DAILY_LIMITED_PREV_STATUS : (curStatus === 'daily_limited' ? 'active' : (inst.conf.STATUS || 'active'));
  const untilMs = ttlMs > 0 ? now + ttlMs : nextCstMidnightMs(now);
  const newScopes = new Set(keepScopes);
  const sc = String(scope || 'all').toLowerCase();
  if (sc === 'all') { newScopes.clear(); newScopes.add('all'); } else if (!newScopes.has('all')) newScopes.add(sc);
  const day = cstDayKey(now);
  const patch = {
    STATUS: 'daily_limited', DAILY_LIMITED: true,
    DAILY_LIMITED_SCOPE: Array.from(newScopes).join(','),
    DAILY_LIMITED_DAY: day,
    DAILY_LIMITED_UNTIL: new Date(untilMs).toISOString(),
    DAILY_LIMITED_REASON: String(reason || 'official-daily-limit').slice(0, 200),
    DAILY_LIMITED_AT: new Date(now).toISOString(),
    DAILY_LIMITED_PREV_STATUS: prevStatus || 'active',
  };
  Object.assign(inst.conf, patch);
  inst.dailyLimited = { scopes: newScopes, until: untilMs, day, reason: patch.DAILY_LIMITED_REASON };
  markWalletRecord(inst.address, patch);
  info(inst.address, `[每日限制] 达到官方每日限制(${patch.DAILY_LIMITED_SCOPE}) → 钱包标记为不可用 STATUS=daily_limited，仅标记一天(至 ${patch.DAILY_LIMITED_UNTIL} UTC+8 次日自动取消): ${patch.DAILY_LIMITED_REASON}`);
  return true;
}
/** 次日(UTC+8 00:00 后)自动取消到期的每日限制标记，恢复钱包可用。 */
function clearExpiredDailyLimits({ trigger = 'schedule', nowMs = Date.now() } = {}) {
  let r;
  try { r = readWalletsPlain(); } catch (e) { return { cleared: 0 }; }
  if (!r.exists) return { cleared: 0 };
  const all = r.plain.wallets || [];
  let cleared = 0;
  for (const rec of all) {
    if (!rec) continue;
    const st = String(rec.STATUS || '').toLowerCase();
    const marked = rec.DAILY_LIMITED === true || st === 'daily_limited' || !!rec.DAILY_LIMITED_UNTIL || !!rec.DAILY_LIMITED_DAY;
    if (!marked) continue;
    const untilMs = Date.parse(String(rec.DAILY_LIMITED_UNTIL || ''));
    let expired;
    if (Number.isFinite(untilMs)) expired = nowMs >= untilMs;
    else if (rec.DAILY_LIMITED_DAY) expired = String(rec.DAILY_LIMITED_DAY) !== cstDayKey(nowMs);
    else expired = false;
    if (!expired) continue;
    const prev = String(rec.DAILY_LIMITED_PREV_STATUS || '').toLowerCase();
    let restored = (prev && !['daily_limited', 'quarantined', 'reserve', 'deleted', 'retired'].includes(prev)) ? rec.DAILY_LIMITED_PREV_STATUS : 'active';
    if (st === 'swept' || st === 'empty') restored = rec.STATUS;
    if (st === 'quarantined') restored = 'quarantined';
    const oldAt = rec.DAILY_LIMITED_AT || null;
    const oldReason = rec.DAILY_LIMITED_REASON || null;
    rec.STATUS = restored;
    delete rec.DAILY_LIMITED; delete rec.DAILY_LIMITED_SCOPE; delete rec.DAILY_LIMITED_DAY;
    delete rec.DAILY_LIMITED_UNTIL; delete rec.DAILY_LIMITED_REASON; delete rec.DAILY_LIMITED_AT; delete rec.DAILY_LIMITED_PREV_STATUS;
    rec.DAILY_LIMIT_LAST_MARK_AT = oldAt;
    rec.DAILY_LIMIT_LAST_REASON = oldReason;
    rec.DAILY_LIMIT_CLEARED_AT = new Date(nowMs).toISOString();
    cleared++;
    const inst = instances.find(i => i && i.address && i.address.toLowerCase() === String(rec.ADDRESS || '').toLowerCase());
    if (inst) { inst.dailyLimited = null; if (inst.conf) { Object.assign(inst.conf, rec); } }
    const addrOut = /^0x[a-fA-F0-9]{40}$/.test(String(rec.ADDRESS || '')) ? rec.ADDRESS : String(rec.ADDRESS || '');
    info(addrOut, `[每日限制] 每日限制标记已到期(次日 UTC+8) → 自动取消，钱包恢复可用(STATUS=${restored}; 原因=${oldReason || '-'})`);
  }
  if (cleared) { try { writeWalletsPlain({ wallets: all }, { quiet: true }); } catch (e) { warnOnce('SYS', '[每日限制] 写回 wallets.json 失败: ' + formatError(e).slice(0, 100), 60000); } }
  if (cleared) ok('SYS', `[每日限制] 触发=${trigger}: 已自动取消 ${cleared} 个到期钱包的每日限制标记(只标记一天，次日恢复)`);
  return { cleared };
}

// ---- v1.14.0 #4: 转入/转出互斥锁 + 记录时间 ----
function transferLockHeld(address) {
  const k = String(address || '').toLowerCase();
  const e = OPS.transferBusy.get(k);
  if (!e) return null;
  if (Date.now() - e.at > Math.max(5000, Number(CFG.TRANSFER_BUSY_TIMEOUT_MS) || 120000)) { OPS.transferBusy.delete(k); return null; }
  return e;
}
async function withTransferLock(address, kind, fn) {
  const k = String(address || '').toLowerCase();
  const cur = transferLockHeld(k);
  if (cur) return { busy: true, heldBy: cur.kind };
  const entry = { kind, at: Date.now() };
  OPS.transferBusy.set(k, entry);
  try { return await fn(); }
  finally { if (OPS.transferBusy.get(k) === entry) OPS.transferBusy.delete(k); }
}
/** 空闲窗口: 没有正在抢单/在途交易/后台确认，且不在抢位窗口内 → 适合补做隔日转出(不与转入冲突)。 */
function isIdleForTransfer() {
  if (instances.some(i => i && (i.busy || (i.inflight || 0) > 0 || (i.unconfirmed || 0) > 0))) return false;
  const rooms = sharedCache && sharedCache.rooms;
  if (rooms) {
    const need = Math.max(1, Number(CFG.SNIPE_MIN_COUNT) - Number(CFG.UPDATE_IDLE_MARGIN));
    for (const k of Object.keys(rooms)) {
      const st = rooms[k];
      if (st && st.enabled && st.state === 0 && st.count >= need) return false;
    }
  }
  return true;
}
/** 找出"第一天没有转出 / 上次转出失败"的游戏钱包 → 第二天空闲时补转出。 */
function findOverdueSweepRecord(w, nowMs = Date.now()) {
  if (!w || !isGameWalletRecord(w) || isReserveWalletRecord(w) || w.PROTECTED === true) return false;
  if (w.ROLE === 'list' || w.ROLE === 'parent' || w.ROLE === 'main') return false;
  const st = String(w.STATUS || '').toLowerCase();
  if (st === 'quarantined' || st === 'reserve') return false;
  const today = cstDayKey(nowMs);
  if (w.PENDING_SWEEP === true || st === 'pending_sweep') {
    const failAt = Date.parse(w.SWEEP_FAILED_AT || w.PENDING_SWEEP_SINCE || '') || 0;
    if (failAt && cstDayKey(failAt) >= today && (nowMs - failAt) < Math.max(1000, Number(CFG.SWEEP_RETRY_MS) || 60000)) return false;
    return true;
  }
  if (st === 'swept' || st === 'empty') return false;
  const fundedAt = Date.parse(w.LAST_FUNDED_AT || w.REACTIVATED_AT || w.CREATED_AT || '') || 0;
  if (!fundedAt) return false;
  const fundedDay = cstDayKey(fundedAt);
  if (!fundedDay || fundedDay >= today) return false;
  const sweptAt = Date.parse(w.SWEPT_AT || '') || 0;
  if (sweptAt && sweptAt >= fundedAt) return false;
  return true;
}
function findOverdueSweepWallets(all, nowMs = Date.now()) {
  const out = [];
  for (const w of all || []) if (findOverdueSweepRecord(w, nowMs)) out.push(ethers.getAddress(String(w.ADDRESS).toLowerCase()));
  return out;
}
async function retryOverdueSweeps({ trigger = 'idle' } = {}) {
  if (!CFG.SWEEP_ENABLED || !CFG.SWEEP_IDLE_RETRY || DRY_RUN) return { swept: 0, skipped: 'disabled' };
  if (OPS.overdueSweepRunning) return { swept: 0, skipped: 'running' };
  let plain;
  try { plain = readWalletsPlain().plain; } catch (e) { return { swept: 0, error: 'wallets-unreadable' }; }
  const addrs = findOverdueSweepWallets(plain.wallets || [], Date.now());
  if (!addrs.length) return { swept: 0 };
  if (!isIdleForTransfer()) return { swept: 0, pending: addrs.length, skipped: 'busy' };
  OPS.overdueSweepRunning = true;
  try {
    info('SYS', `[归集] 触发=${trigger}: 发现未按时转出的游戏钱包 ${addrs.length} 个(第一天未转出/上次失败待重试) → 当前空闲，立即补做转出(先转出、后注资，转入/转出互斥不冲突): ${addrs.slice(0, 6).join(', ')}${addrs.length > 6 ? ' …' : ''}`);
    const out = await sweepAllWallets({ trigger: 'overdue-idle', only: addrs });
    return { swept: (out.results || []).filter(r => r.ok).length, pending: addrs.length, ok: !!out.ok };
  } finally { OPS.overdueSweepRunning = false; }
}

// ---- v1.14.0 #5: IP 被封 → 立即换 IP (同代理换 / 切换代理 / VPN) ----
const V14_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
async function httpFetchText(url, { method = 'GET', timeoutMs = 8000, headers = {} } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) { } }, Math.max(200, Number(timeoutMs) || 8000));
  try {
    const res = await fetch(url, { method, signal: ctrl.signal, headers: Object.assign({ 'user-agent': V14_UA, accept: '*/*' }, headers) });
    const text = await res.text().catch(() => '');
    return { ok: res.ok, status: res.status, text };
  } finally { clearTimeout(timer); }
}
async function probeExitIpViaProxy(proxy) {
  if (!proxy || !V9OPS || typeof V9OPS.requestViaProxy !== 'function' || typeof V9OPS.parseExitIpResponse !== 'function') return { ok: false, error: 'ops-missing' };
  try {
    const r = await V9OPS.requestViaProxy({
      proxyUrl: proxy.url, url: CFG.IP_ROTATE_CHECK_URL, method: 'GET',
      timeoutMs: CFG.IP_ROTATE_TIMEOUT_MS, headers: { 'user-agent': V14_UA, accept: 'application/json,text/plain,*/*' }
    });
    if (!r || (r.status && r.status >= 400)) return { ok: false, error: 'http-' + (r && r.status) };
    const ip = V9OPS.parseExitIpResponse(r.text);
    return ip ? { ok: true, ip } : { ok: false, error: 'exit-ip-unparsed' };
  } catch (e) { return { ok: false, error: formatError(e).slice(0, 120) }; }
}
async function probeDirectExitIp() {
  if (!V9OPS || typeof V9OPS.parseExitIpResponse !== 'function') return { ok: false, error: 'ops-missing' };
  try {
    const r = await httpFetchText(CFG.IP_ROTATE_CHECK_URL, { timeoutMs: CFG.IP_ROTATE_TIMEOUT_MS, headers: { accept: 'application/json,text/plain,*/*' } });
    if (!r.ok) return { ok: false, error: 'http-' + r.status };
    const ip = V9OPS.parseExitIpResponse(r.text);
    return ip ? { ok: true, ip } : { ok: false, error: 'exit-ip-unparsed' };
  } catch (e) { return { ok: false, error: formatError(e).slice(0, 120) }; }
}
/** 同代理换 IP: 调供应商 rotateUrl(不打印该 URL，防泄漏 token) → 等生效 → 经该代理探测出口 IP 变化 → 解除封禁恢复使用。 */
async function rotateProxyExitIp(p, { reason = 'ip-ban' } = {}) {
  if (!p || !p.rotateUrl) return { ok: false, error: 'no-rotate-url' };
  const key = 'proxy:' + p.id;
  const tracker = OPS.ipTracker;
  let prev = p.exitIp || null;
  if (!prev) { const pr = await probeExitIpViaProxy(p); if (pr.ok) { prev = pr.ip; OPS.pool.setExitIp(p.id, prev); } }
  if (tracker) tracker.begin(key, { action: 'same-proxy', reason, prevIp: prev });
  let rot;
  try { rot = await httpFetchText(p.rotateUrl, { method: 'GET', timeoutMs: CFG.IP_ROTATE_TIMEOUT_MS }); }
  catch (e) { rot = { ok: false, error: formatError(e).slice(0, 120) }; }
  if (!rot.ok) {
    if (tracker) tracker.finish(key, { ok: false, detail: rot.error || 'rotate-request-failed' });
    return { ok: false, error: rot.error || 'rotate-request-failed' };
  }
  await sleep(Math.max(0, Number(p.rotateDelayMs !== null && p.rotateDelayMs !== undefined ? p.rotateDelayMs : CFG.IP_ROTATE_DELAY_MS) || 0));
  let next = null, lastErr = 'exit-ip-unknown';
  for (let i = 0; i < 3; i++) {
    const pr = await probeExitIpViaProxy(p);
    if (pr.ok) { next = pr.ip; break; }
    lastErr = pr.error || 'probe-failed';
    await sleep(600 + i * 600);
  }
  if (!next) {
    if (CFG.IP_ROTATE_VERIFY === false) {
      OPS.pool.markRotated(p.id, { exitIp: null });
      if (tracker) tracker.finish(key, { ok: true, detail: 'rotated-unverified' });
      ok('SYS', `[换IP] 同代理换 IP: 代理 ${p.label} 已调用换 IP 接口并解除封禁(未校验出口 IP；原因=${reason})`);
      return { ok: true, exitIp: null, prevIp: prev, verified: false };
    }
    if (tracker) tracker.finish(key, { ok: false, detail: lastErr });
    return { ok: false, error: lastErr };
  }
  if (CFG.IP_ROTATE_VERIFY !== false && prev && next === prev) {
    if (tracker) tracker.finish(key, { ok: false, detail: 'exit-ip-unchanged' });
    return { ok: false, error: 'exit-ip-unchanged', exitIp: next, prevIp: prev };
  }
  OPS.pool.markRotated(p.id, { exitIp: next });
  if (tracker) tracker.finish(key, { ok: true, newIp: next });
  OPS.lastRotation = { at: Date.now(), action: 'same-proxy', proxyId: p.id, label: p.label, prevIp: prev, exitIp: next, reason };
  ok('SYS', `[换IP] 同代理换 IP 成功: 代理 ${p.label} 出口 IP ${prev || '?'} → ${next}；已解除封禁并立即恢复使用 (原因=${reason})`);
  return { ok: true, exitIp: next, prevIp: prev, verified: true };
}
function runVpnRotateCommand() {
  const cmd = String(CFG.VPN_ROTATE_COMMAND || '').trim();
  if (!cmd) return Promise.resolve({ ok: false, error: 'no-vpn-command' });
  return new Promise(resolve => {
    try {
      exec(cmd, { timeout: Math.max(1000, Number(CFG.VPN_ROTATE_TIMEOUT_MS) || 30000), windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) resolve({ ok: false, error: String(err.message || err).slice(0, 160) });
        else resolve({ ok: true, output: String(stdout || '').slice(0, 160), stderr: String(stderr || '').slice(0, 160) });
      });
    } catch (e) { resolve({ ok: false, error: formatError(e).slice(0, 160) }); }
  });
}
/** VPN/本机换 IP: 执行 VPN_ROTATE_COMMAND 重拨 → 校验本机出口 IP 变化 → 恢复使用。 */
async function rotateLocalVpnIp({ reason = 'ip-ban' } = {}) {
  if (!String(CFG.VPN_ROTATE_COMMAND || '').trim()) return { ok: false, error: 'no-vpn-command' };
  const key = 'vpn:local';
  const tracker = OPS.ipTracker;
  let prev = null;
  const p0 = await probeDirectExitIp();
  if (p0.ok) prev = p0.ip;
  if (tracker) tracker.begin(key, { action: 'vpn', reason, prevIp: prev });
  warn('SYS', `[换IP] 执行 VPN/本机重拨换 IP 命令 (原因=${reason}; 命令仅本地执行，不落日志)...`);
  const r = await runVpnRotateCommand();
  if (!r.ok) {
    if (tracker) tracker.finish(key, { ok: false, detail: r.error || 'vpn-command-failed' });
    return { ok: false, error: r.error || 'vpn-command-failed' };
  }
  await sleep(Math.max(0, Number(CFG.IP_ROTATE_DELAY_MS) || 0));
  let next = null, lastErr = 'exit-ip-unknown';
  for (let i = 0; i < 3; i++) {
    const pr = await probeDirectExitIp();
    if (pr.ok) { next = pr.ip; break; }
    lastErr = pr.error || 'probe-failed';
    await sleep(700 + i * 600);
  }
  if (!next) {
    if (CFG.IP_ROTATE_VERIFY === false) {
      if (tracker) tracker.finish(key, { ok: true, detail: 'rotated-unverified' });
      info('SYS', `[换IP] VPN 换 IP 命令已执行(未校验出口 IP；原因=${reason})`);
      return { ok: true, exitIp: null, prevIp: prev, verified: false };
    }
    if (tracker) tracker.finish(key, { ok: false, detail: lastErr });
    return { ok: false, error: lastErr };
  }
  if (CFG.IP_ROTATE_VERIFY !== false && prev && next === prev) {
    if (tracker) tracker.finish(key, { ok: false, detail: 'exit-ip-unchanged' });
    return { ok: false, error: 'exit-ip-unchanged', exitIp: next, prevIp: prev };
  }
  if (tracker) tracker.finish(key, { ok: true, newIp: next });
  OPS.lastRotation = { at: Date.now(), action: 'vpn', prevIp: prev, exitIp: next, reason };
  ok('SYS', `[换IP] VPN 换 IP 成功: 本机出口 IP ${prev || '?'} → ${next}；立即恢复使用 (原因=${reason})`);
  return { ok: true, exitIp: next, prevIp: prev, verified: true };
}
/**
 * IP 被封处理入口: 立即按 IP_ROTATE_MODE 换 IP (auto: 同代理换 IP → 切换代理 → VPN 重拨 → 放弃并保持停用)。
 * 代理在调用前已 markBanned(绝不再用被封 IP)；同代理/VPN 成功后立即 unban 恢复使用。
 */
async function handleIpBan(proxyId, { reason = 'ip-ban' } = {}) {
  if (!CFG.IP_ROTATE_ENABLED || !OPS.pool || !V9OPS || typeof V9OPS.planIpRotation !== 'function') return { ok: false, skipped: 'disabled' };
  const p = OPS.pool.get(proxyId);
  if (!p) return { ok: false, skipped: 'no-proxy' };
  if (OPS.ipRotating.has(proxyId)) return { ok: false, skipped: 'in-progress' };
  OPS.ipRotating.add(proxyId);
  try {
    info('SYS', `[换IP] 检测到 IP 被封(代理 ${p.label}; 原因=${reason}) → 立即按策略换 IP(模式=${CFG.IP_ROTATE_MODE})`);
    const maxAttempts = Math.max(1, Number(CFG.IP_ROTATE_MAX_ATTEMPTS) || 2);
    const hasVpn = !!String(CFG.VPN_ROTATE_COMMAND || '').trim();
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const others = OPS.pool.usableIds().filter(id => id !== proxyId);
      const plan = V9OPS.planIpRotation({
        proxy: p, mode: CFG.IP_ROTATE_MODE, hasVpnCommand: hasVpn, hasOtherProxy: others.length > 0,
        attempt, maxAttempts, now: Date.now(),
        lastSameRotateAt: OPS.ipTracker ? OPS.ipTracker.lastSameRotateAt('proxy:' + p.id) : 0,
        minIntervalMs: CFG.IP_ROTATE_MIN_INTERVAL_MS,
      });
      if (!plan || plan.action === 'give-up') { lastErr = plan ? plan.reason : 'no-plan'; break; }
      if (plan.action === 'same-proxy') {
        const r = await rotateProxyExitIp(p, { reason });
        if (r.ok) return { ok: true, action: 'same-proxy', exitIp: r.exitIp, prevIp: r.prevIp };
        lastErr = r.error || 'same-proxy-failed';
        warn('SYS', `[换IP] 同代理换 IP 未成功(${lastErr}) → 按策略尝试切换代理/VPN (第 ${attempt}/${maxAttempts} 次)`);
        continue;
      }
      if (plan.action === 'switch-proxy') {
        info('SYS', `[换IP] 切换代理: 代理 ${p.label} 保持停用(不再使用被封 IP)；受影响钱包切换到其它可用代理(${others.length} 个可用) → ${others.slice(0, 3).map(id => proxyLabelOf(id)).join(', ')}`);
        OPS.lastRotation = { at: Date.now(), action: 'switch-proxy', proxyId: p.id, label: p.label, reason };
        return { ok: true, action: 'switch-proxy' };
      }
      if (plan.action === 'vpn') {
        const r = await rotateLocalVpnIp({ reason });
        if (r.ok) { OPS.pool.unban(proxyId); return { ok: true, action: 'vpn', exitIp: r.exitIp }; }
        lastErr = r.error || 'vpn-failed';
        warn('SYS', `[换IP] VPN 换 IP 未成功(${lastErr}) → 继续尝试 (第 ${attempt}/${maxAttempts} 次)`);
        continue;
      }
    }
    warn('SYS', `[换IP] 未能换 IP(${lastErr || 'no-alternative'}): 代理 ${p.label} 保持停用，受影响钱包排队等待其它可用代理/冷却自动解封`);
    return { ok: false, error: lastErr };
  } catch (e) {
    warn('SYS', `[换IP] 换 IP 异常: ${formatError(e).slice(0, 160)}`);
    return { ok: false, error: String(e && e.message || e) };
  } finally { OPS.ipRotating.delete(proxyId); }
}
/** 直连(未配置代理池)时检测到 IP 被封: 只能通过本机 VPN/重拨命令换 IP。 */
async function handleDirectIpBan({ reason = 'nginx403' } = {}) {
  if (!CFG.IP_ROTATE_ENABLED) return { ok: false, skipped: 'disabled' };
  if (!String(CFG.VPN_ROTATE_COMMAND || '').trim()) {
    warnOnce('SYS', `[换IP] 直连 IP 疑似被封(原因=${reason})，但未配置代理池换 IP 接口或 VPN_ROTATE_COMMAND → 无法换 IP；请配置代理(可带 rotateUrl 同代理换 IP)或 VPN 重拨命令`, 120000);
    return { ok: false, error: 'no-alternative' };
  }
  info('SYS', `[换IP] 直连 IP 被封(原因=${reason}) → 立即执行 VPN/本机换 IP`);
  return await rotateLocalVpnIp({ reason });
}

// ---- v1.14.0 #3: 储备 1000 个钱包账号(ENABLED=false / STATUS=reserve，暂不调用、不注资；按需启用并保持储备稳定) ----
let reserveLastLogAt = 0;
async function ensureReserveWallets(reason = 'startup', { quiet = false } = {}) {
  const target = Math.max(0, Math.floor(Number(CFG.WALLET_RESERVE_COUNT) || 0));
  if (DRY_RUN || target <= 0) return { target, created: 0, existing: 0 };
  if (OPS.reserveEnsuring) return { busy: true, target };
  OPS.reserveEnsuring = true;
  try {
    const r = readWalletsPlain();
    const all = r.plain.wallets || [];
    const existing = all.filter(isReserveWalletRecord).length;
    if (existing >= target) {
      if (reason === 'startup' || (!quiet && Date.now() - reserveLastLogAt > 300000)) {
        reserveLastLogAt = Date.now();
        info('SYS', `[储备钱包] 储备稳定: 现有 ${existing}/${target} 个储备账号(ENABLED=false, STATUS=reserve；暂不调用、不注资；仅在在岗钱包被封/删除时按需启用并补充储备)`);
      }
      return { target, existing, created: 0 };
    }
    let funderAddr = '', ref = ZERO_ADDR;
    try { const f = await pickFunderInstance(); if (f) { funderAddr = f.address; ref = f.referrer || ZERO_ADDR; } } catch (e) { }
    const need = target - existing;
    const have = new Set(all.map(x => String(x.ADDRESS || '').toLowerCase()));
    const created = [];
    for (let i = 0; i < need; i++) {
      const wl = ethers.Wallet.createRandom();
      if (have.has(wl.address.toLowerCase())) { i--; continue; }
      have.add(wl.address.toLowerCase());
      created.push({
        PRIVATE_KEY: wl.privateKey.replace(/^0x/i, ''), ADDRESS: wl.address, REFERRER: ref,
        ROLE: 'game', ORIGIN: 'reserve', MANAGED: true, ENABLED: false, STATUS: 'reserve', RESERVE: true,
        FUNDED_BY: funderAddr || '', SOURCE: funderAddr || '',
        CREATED_AT: new Date().toISOString(), REASON: 'reserve-' + String(reason).slice(0, 40),
      });
    }
    for (const rec of created) all.push(rec);
    writeWalletsPlain({ wallets: all }, { quiet: true });
    reserveLastLogAt = Date.now();
    info('SYS', `[储备钱包] 目标储备 ${target} 个；现有 ${existing} 个 → 新生成并登记 ${need} 个储备账号(ENABLED=false, STATUS=reserve，暂不调用、不注资；仅在在岗钱包被封/删除时按需启用并补充储备)；资金账户=${funderAddr || '(未找到, 启用时再确定)'}`);
    return { target, existing, created: created.length };
  } catch (e) {
    warnOnce('SYS', '[储备钱包] 维持储备失败: ' + formatError(e).slice(0, 160), 60000);
    return { target, created: 0, error: String(e && e.message || e) };
  } finally { OPS.reserveEnsuring = false; }
}
/** 统一下发游戏钱包最小运营资金(BNB gas + USDT 门票 [+ FTS])，日志与旧版完全一致。 */
async function sendInitialFunds(funderInst, addr, { reason = 'auto' } = {}) {
  if (!CFG.WALLET_AUTO_FUND) return { ok: true, skipped: 'auto-fund-off' };
  let okAll = true;
  try {
    const bnb = ethers.parseEther(String(CFG.WALLET_FUND_BNB));
    if (bnb > 0n) {
      const r1 = await sendTxResult(funderInst, { label: `[新钱包] 下发 gas ${CFG.WALLET_FUND_BNB} BNB → ${addr.slice(0, 10)}…`, native: true, to: addr, value: bnb });
      if (r1.ok) ok('SYS', `[新钱包] 已下发最小运营 BNB gas: ${CFG.WALLET_FUND_BNB} BNB`); else { okAll = false; warn('SYS', `[新钱包] 下发 gas 失败: ${r1.failure || 'unknown'}`); }
    }
    const usdt = ethers.parseUnits(String(CFG.WALLET_FUND_USDT), 18);
    if (usdt > 0n) {
      const r2 = await sendTxResult(funderInst, { label: `[新钱包] 下发门票额度 ${CFG.WALLET_FUND_USDT} USDT → ${addr.slice(0, 10)}…`, contract: funderInst.usdt, method: 'transfer', args: [addr, usdt] });
      if (r2.ok) ok('SYS', `[新钱包] 已下发必要门票资金: ${CFG.WALLET_FUND_USDT} USDT`); else { okAll = false; warn('SYS', `[新钱包] 下发 USDT 失败: ${r2.failure || 'unknown'}`); }
    }
    const ftsFund = Number(CFG.WALLET_FUND_FTS) > 0 ? ethers.parseUnits(String(CFG.WALLET_FUND_FTS), 18) : 0n;
    if (ftsFund > 0n) {
      const r3 = await sendTxResult(funderInst, { label: `[新钱包] 下发 FTS 门票额度 ${CFG.WALLET_FUND_FTS} FTS → ${addr.slice(0, 10)}…`, contract: funderInst.ftsToken, method: 'transfer', args: [addr, ftsFund] });
      if (r3.ok) ok('SYS', `[新钱包] 已下发 FTS 门票资金: ${CFG.WALLET_FUND_FTS} FTS`); else { okAll = false; warn('SYS', `[新钱包] 下发 FTS 失败: ${r3.failure || 'unknown'}`); }
    }
  } catch (e) { okAll = false; warn('SYS', '[新钱包] 下发运营资金异常: ' + formatError(e)); }
  return { ok: okAll, reason };
}
/** 启用一个储备账号替代被封/删除的在岗钱包(实际调用数量保持不变)，启用后立即补充储备保持稳定。 */
async function promoteReserveWallet({ reason = 'replace', replaced = null } = {}) {
  if (DRY_RUN) return null;
  let r;
  try { r = readWalletsPlain(); } catch (e) { warn('SYS', '[储备钱包] 读取 wallets.json 失败: ' + formatError(e)); return null; }
  const all = r.plain.wallets || [];
  const rec = all.find(w => w && isReserveWalletRecord(w) && /^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || '')) && /^(0x)?[0-9a-fA-F]{64}$/.test(String(w.PRIVATE_KEY || '')));
  if (!rec) {
    warn('SYS', `[储备钱包] 需要启用储备账号(${reason})，但储备为空 → 尝试直接新建游戏钱包`);
    return null;
  }
  let funder = null;
  try {
    const rep = replaced ? instances.find(i => i && i.address.toLowerCase() === String(replaced).toLowerCase()) : null;
    if (rep) funder = await resolveFunderFor(rep);
    if (!funder) funder = await pickFunderInstance();
  } catch (e) { funder = null; }
  if (!funder) { warn('SYS', `[储备钱包] 没有可用资金账户(列表账号)给储备账号 ${rec.ADDRESS} 注资，暂不启用(保持储备 ENABLED=false)`); return null; }
  const nowIso = new Date().toISOString();
  Object.assign(rec, {
    ENABLED: true, STATUS: 'active', RESERVE: false, ORIGIN: 'reserve-promoted',
    PROMOTED_AT: nowIso, PROMOTED_REASON: String(reason).slice(0, 80),
    FUNDED_BY: funder.address, SOURCE: funder.address, LAST_FUNDED_AT: nowIso, FUND_DAY: cstDayKey(Date.now()), LAST_FUNDED_BY: funder.address,
  });
  if (replaced) rec.REPLACED = replaced;
  try { writeWalletsPlain({ wallets: all }, { quiet: true }); } catch (e) { warn('SYS', '[储备钱包] 启用写盘失败: ' + formatError(e)); return null; }
  const remainingReserve = all.filter(isReserveWalletRecord).length;
  ok('SYS', `[储备钱包] 启用储备账号 ${rec.ADDRESS} (ENABLED=true, STATUS=active；原因=${reason}${replaced ? '，替代=' + replaced : ''})；储备剩余 ${remainingReserve} 个`);
  let fundRes = { ok: true };
  try {
    fundRes = await withTransferLock(rec.ADDRESS, 'fund', async () => await sendInitialFunds(funder, rec.ADDRESS, { reason: `reserve-${reason}` }));
    if (fundRes && fundRes.busy) warn('SYS', `[储备钱包] ${rec.ADDRESS} 正在其它资金操作中，暂未下发资金`);
  } catch (e) { warn('SYS', '[储备钱包] 启用后注资异常: ' + formatError(e)); }
  const pk = /^0x/i.test(rec.PRIVATE_KEY) ? rec.PRIVATE_KEY : '0x' + rec.PRIVATE_KEY;
  let wallet; try { wallet = new ethers.Wallet(pk); } catch (e) { wallet = null; }
  if (!wallet) { warn('SYS', `[储备钱包] 启用账号 ${rec.ADDRESS} 私钥无效，已跳过调度`); return null; }
  const w = Object.assign({}, rec, { pk, wallet });
  const inst = buildInstance(w);
  instances.push(inst);
  OPS.pkByAddr.set(rec.ADDRESS.toLowerCase(), pk);
  const np = OPS.affinity ? OPS.affinity.bindWallet(rec.ADDRESS) : null;
  inst.proxyId = np;
  applyProxyAffinity(inst);
  startGapFixer(inst);
  claimLoop(inst); if (CFG.FSTAR_ENABLED) fstarClaimLoop(inst); if (CFG.MINER_ENABLED) minerLoop(inst); if (CFG.MINING_CLAIM) miningClaimLoop(inst);
  ok(inst.address, `[储备钱包] 已进入调度${np ? ' → 代理 ' + proxyLabelOf(np) : ''} (实际调用钱包数量保持不变)`);
  reassessCapacity('reserve-promoted');
  if (CFG.WALLET_RESERVE_REFILL) { try { await ensureReserveWallets('replenish'); } catch (e) { } }
  return inst;
}

// ---- v1.14.0 #3/#6: 链上余额/矿机扫描 + 安全删除 + 矿机保护 ----
function v14DustWeiMap() {
  const out = {};
  const src = sweepDustWeiMap();
  for (const [k, v] of Object.entries(src)) out[k] = v;
  if (out.BNB === undefined) out.BNB = ethers.parseUnits('0.0001', 18);
  // 代币默认必须清零(0)，只有用户显式配置 SWEEP_DUST 才放宽；BNB 保留 sweep 后常见 gas 零头(<0.0001)
  for (const t of CFG.SWEEP_TOKENS || []) { const k = String(t).toUpperCase(); if (out[k] === undefined) out[k] = 0n; }
  out.USDT = out.USDT === undefined ? 0n : out.USDT;
  return out;
}
async function inspectWalletBalances(address) {
  const addr = ethers.getAddress(String(address).toLowerCase());
  const out = { ok: true, nativeWei: 0n, tokens: {}, balancesOk: true, balanceError: null, errors: [] };
  try { out.nativeWei = BigInt(await mgr.rpc(p => p.getBalance(addr))); }
  catch (e) { out.ok = false; out.balancesOk = false; out.errors.push('BNB: ' + formatError(e).slice(0, 80)); }
  const syms = ['USDT', ...(CFG.SWEEP_TOKENS || []).map(s => String(s).trim().toUpperCase())].filter((v, i, a) => v && a.indexOf(v) === i);
  const iface = new ethers.Interface(FSTAR_ERC20_ABI);
  for (const sym of syms) {
    const ta = sweepTokenAddress(sym);
    if (!ta) { out.tokens[sym] = 0n; continue; }
    try {
      const res = await mgr.rpc(p => p.send('eth_call', [{ to: ta, data: iface.encodeFunctionData('balanceOf', [addr]) }, 'latest']));
      out.tokens[sym] = BigInt(iface.decodeFunctionResult('balanceOf', res)[0]);
    } catch (e) {
      out.tokens[sym] = 0n; out.ok = false; out.balancesOk = false; out.errors.push(sym + ': ' + formatError(e).slice(0, 80));
    }
  }
  if (out.errors.length) out.balanceError = out.errors.join('; ');
  return out;
}
/**
 * v1.14.0 #6: 扫描一个钱包在 V9 母币与 FStar 子币下的全部矿机仓位:
 *   V9 PositionVault / gameLockV7 / legacyGameLockV7 / legacyMining / miningVault(v8)
 *   FStar PositionVault / FStar miningVault(可选)
 * 返回 V9OPS.summarizeMinerScan 结构(hasMiner / activePositions / protectedUntil / channels)。
 * 任意已部署合约读取失败 → ok=false(删除保护按 fail-safe 处理: 不确定就不删)。
 */
async function scanWalletMiners(address, { nowMs = Date.now() } = {}) {
  const addr = ethers.getAddress(String(address).toLowerCase());
  const errors = [], v9Positions = [], fstarPositions = [], gameLocks = [], machines = [];
  const call = async (to, iface, fn, args = []) => {
    const data = iface.encodeFunctionData(fn, args);
    const res = await mgr.rpc(p => p.send('eth_call', [{ to, data }, 'latest']));
    return iface.decodeFunctionResult(fn, res);
  };
  const hasCode = async (to) => {
    try { const c = await mgr.rpc(p => p.getCode(to)); return !!(c && c !== '0x'); } catch (e) { return null; }
  };
  // --- V9 新版仓位金库 ---
  try {
    const code = await hasCode(CFG.V9_POSITION_VAULT_ADDR);
    if (code === null) throw new Error('getCode 失败');
    if (code) {
      const iface = new ethers.Interface(V9_POSITION_VAULT_ABI);
      const cnt = Number((await call(CFG.V9_POSITION_VAULT_ADDR, iface, 'activePositionCount', [addr]))[0]);
      if (cnt > 50) errors.push('V9 仓位数量过多(' + cnt + ')，为安全起见不自动清理');
      for (let i = 0; i < Math.min(cnt, 50); i++) {
        try {
          const id = String((await call(CFG.V9_POSITION_VAULT_ADDR, iface, 'activePositionIdsOf', [addr, i]))[0]);
          const raw = await call(CFG.V9_POSITION_VAULT_ADDR, iface, 'positions', [id]);
          v9Positions.push(V9OPS.normalizeV9Position(id, raw));
        } catch (e) { errors.push('V9 positions(' + i + '): ' + formatError(e).slice(0, 80)); }
      }
      // 已激活但处于 activePositionIdsOf 之外的仓位(如已结束释放): 保守起见也扫描 positionIdsOf 前若干项
      for (let i = 0; i < 20; i++) {
        try {
          const id = String((await call(CFG.V9_POSITION_VAULT_ADDR, iface, 'positionIdsOf', [addr, i]))[0]);
          if (!id || id === '0') break;
          if (v9Positions.some(p => String(p.id) === id)) continue;
          const raw = await call(CFG.V9_POSITION_VAULT_ADDR, iface, 'positions', [id]);
          v9Positions.push(V9OPS.normalizeV9Position(id, raw));
        } catch (e) { break; } // 索引越界/该仓位不存在: 停止枚举
      }
    }
  } catch (e) { errors.push('V9 PositionVault: ' + formatError(e).slice(0, 100)); }
  // --- V9 老版游戏锁仓 + 老金库 + v8 金库 ---
  for (const lockAddr of [CFG.V9_GAME_LOCK_V7_ADDR, CFG.V9_LEGACY_GAME_LOCK_V7_ADDR]) {
    try {
      const code = await hasCode(lockAddr);
      if (code === null) throw new Error('getCode 失败');
      if (!code) continue;
      const iface = new ethers.Interface(GAME_LOCK_V7_ABI);
      const raw = await call(lockAddr, iface, 'gameLockOf', [addr]);
      const g = V9OPS.normalizeLegacyLock(raw);
      if (g.active || g.lpAmount > 0n) gameLocks.push(Object.assign({ channel: 'v9-gamelock', contractAddr: lockAddr, id: 'gamelock:' + lockAddr.slice(0, 8) }, g));
    } catch (e) { errors.push('gameLock(' + String(lockAddr).slice(0, 8) + '): ' + formatError(e).slice(0, 80)); }
  }
  try {
    const code = await hasCode(CFG.LEGACY_MINING_ADDR);
    if (code === null) throw new Error('getCode 失败');
    if (code) {
      const iface = new ethers.Interface(MINING_LEGACY_ABI);
      try {
        const raw = await call(CFG.LEGACY_MINING_ADDR, iface, 'machineOf', [addr]);
        const m = V9OPS.normalizeLegacyMachine({ quotaUsd: raw[0], releasedUsd: raw[1], startDay: raw[2], claimedDays: raw[3], active: raw[4] }, { channel: 'v9-legacy-machine' });
        if (m.active || (m.quotaUsd > 0n && m.claimedDays < 1)) machines.push(m);
      } catch (e) { /* 老金库对无矿机地址可能直接 revert(no machine) → 视为无矿机 */ }
    }
  } catch (e) { errors.push('legacyMining: ' + formatError(e).slice(0, 100)); }
  try {
    const code = await hasCode(CFG.MINING_VAULT_ADDR);
    if (code === null) throw new Error('getCode 失败');
    if (code) {
      const iface = new ethers.Interface(MINING_V8_MACHINE_ABI);
      try {
        const raw = await call(CFG.MINING_VAULT_ADDR, iface, 'machineOf', [addr]);
        const list = raw[0] || []; const isActive = Boolean(raw[1]);
        for (const m of list) {
          const done = Boolean(m.done !== undefined ? m.done : m[4]);
          machines.push(Object.assign(V9OPS.normalizeLegacyMachine({ quotaUsd: m.quotaUsd !== undefined ? m.quotaUsd : m[0], releasedUsd: m.releasedUsd !== undefined ? m.releasedUsd : m[1], startDay: m.startDay !== undefined ? m.startDay : m[2], claimedDays: m.claimedDays !== undefined ? m.claimedDays : m[3], active: isActive && !done }, { channel: 'v9-v8-machine' })));
        }
        if (!list.length && isActive) machines.push({ channel: 'v9-v8-machine', active: true, quotaUsd: 1n, releasedUsd: 0n, startDay: 0, claimedDays: 0 });
      } catch (e) { /* 无机器/ABI 差异: 不阻断 */ }
    }
  } catch (e) { errors.push('miningVault: ' + formatError(e).slice(0, 100)); }
  // --- FStar 子币仓位金库 ---
  try {
    const code = await hasCode(CFG.FSTAR_POSITION_VAULT_ADDR);
    if (code === null) throw new Error('getCode 失败');
    if (code) {
      const iface = new ethers.Interface(FSTAR_POSITION_VAULT_ABI);
      let cnt = 0;
      try { cnt = Number((await call(CFG.FSTAR_POSITION_VAULT_ADDR, iface, 'activePositionCount', [addr]))[0]); }
      catch (e) { errors.push('FStar activePositionCount: ' + formatError(e).slice(0, 80)); }
      const seen = new Set();
      for (let i = 0; i < Math.min(Math.max(cnt, 0) + 5, 50); i++) {
        let id = null;
        try { id = String((await call(CFG.FSTAR_POSITION_VAULT_ADDR, iface, 'userPositionIds', [addr, i]))[0]); }
        catch (e) { break; } // 索引越界 → 枚举结束
        if (!id || id === '0' || seen.has(id)) continue;
        seen.add(id);
        try {
          const raw = await call(CFG.FSTAR_POSITION_VAULT_ADDR, iface, 'positions', [id]);
          fstarPositions.push(V9OPS.normalizeFstarPosition(id, raw));
        } catch (e) { errors.push('FStar positions(' + id + '): ' + formatError(e).slice(0, 80)); }
      }
    }
  } catch (e) { errors.push('FStar PositionVault: ' + formatError(e).slice(0, 100)); }
  // --- FStar 矿机金库(可选数据源) ---
  try {
    const code = await hasCode(CFG.FSTAR_MINING_VAULT_ADDR);
    if (code) {
      const iface = new ethers.Interface(FSTAR_MINING_VAULT_ABI);
      try {
        const raw = await call(CFG.FSTAR_MINING_VAULT_ADDR, iface, 'machineOf', [addr]);
        const m = V9OPS.normalizeLegacyMachine({ quotaUsd: raw[0], releasedUsd: raw[1], startDay: raw[2], claimedDays: raw[3], active: raw[4] }, { channel: 'fstar-machine' });
        if (m.active) machines.push(m);
      } catch (e) { /* 无机器/ABI 差异: 不阻断 */ }
    }
  } catch (e) { /* getCode 失败: 不阻断(V9/FStar PositionVault 为主数据源) */ }
  const scan = V9OPS.summarizeMinerScan({
    address: addr, v9Positions, fstarPositions, gameLocks, machines, errors,
    releaseDays: CFG.MINER_RELEASE_DAYS, nowMs,
  });
  return scan;
}
function minerDeletionBlockReason(rec) {
  if (!rec) return null;
  if (rec.MINER_UNTIL) {
    const t = Date.parse(String(rec.MINER_UNTIL));
    if (Number.isFinite(t) && t > Date.now()) return `矿机释放期未结束(保护至 ${rec.MINER_UNTIL})`;
  }
  if (rec.MINER_ACTIVE === true) return '记录显示该钱包仍有在产矿机(请先撤仓)';
  return null;
}
function applyMinerScanToRecord(address, scan, extra = {}) {
  try {
    const r = readWalletsPlain();
    if (!r.exists) return false;
    let hit = false;
    const nowIso = new Date().toISOString();
    for (const w of r.plain.wallets || []) {
      if (String(w.ADDRESS || '').toLowerCase() !== String(address || '').toLowerCase()) continue;
      hit = true;
      w.MINER_LAST_SCAN_AT = nowIso;
      if (scan && scan.ok !== false) {
        w.MINER_LAST_SCAN_OK = true;
        w.MINER_ACTIVE = !!scan.hasMiner;
        w.MINER_POSITIONS = scan.activePositions ? scan.activePositions.length : 0;
        w.MINER_CHANNELS = scan.channels || { v9: false, fstar: false };
        if (scan.hasMiner) {
          const prev = Date.parse(String(w.MINER_UNTIL || '')) || 0;
          const until = Math.max(prev, Number(V9OPS.minerProtectionUntil(scan)) || 0);
          w.MINER_UNTIL = until > 0 ? new Date(until).toISOString() : null;
          w.MINER_POSITION_IDS = (scan.activePositions || []).map(p => String(p.id));
          w.MINER_PROTECTED = true;
        } else {
          w.MINER_UNTIL = null; w.MINER_PROTECTED = false; delete w.MINER_POSITION_IDS;
        }
      } else {
        w.MINER_LAST_SCAN_OK = false;
        if (scan && scan.error) w.MINER_LAST_SCAN_ERROR = String(scan.error).slice(0, 200);
        // 扫描失败: 保留原有矿机保护信息(fail-safe)
      }
      if (extra && extra.statusPatch) Object.assign(w, extra.statusPatch);
      const inst = instances.find(i => i && i.address && i.address.toLowerCase() === String(w.ADDRESS || '').toLowerCase());
      if (inst && inst.conf) Object.assign(inst.conf, w);
    }
    if (hit) writeWalletsPlain(r.plain, { quiet: true });
    return hit;
  } catch (e) { warnOnce('SYS', '[矿机扫描] 写回保护信息失败: ' + formatError(e).slice(0, 140), 60000); return false; }
}
function appendAlertJsonl(type, payload) {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(path.join(LOG_DIR, 'alerts.jsonl'), JSON.stringify(Object.assign({ ts: new Date().toISOString(), type }, payload || {})) + '\n');
  } catch (e) { /* 告警文件写失败不影响主流程 */ }
}
/**
 * v1.14.0 #3: 安全删除生成的钱包 — 仅当: 已无法参加游戏(quarantined/disabled/retired) +
 * 链上没有任何矿机(V9 母币 & FStar 子币全部扫描成功) + 所有币余额已清零/灰尘。列表/资金账户永不删除。
 */
async function cleanupSafeWallets({ trigger = 'manual', dryRun = false, only = null, includeAll = false } = {}) {
  if (DRY_RUN || dryRun) dryRun = true;
  if (OPS.cleanupRunning) return { ok: false, checked: 0, deleted: 0, skipped: 'running' };
  OPS.cleanupRunning = true;
  try {
    if (!V9OPS || typeof V9OPS.canDeleteWallet !== 'function') { warn('SYS', '[钱包清理] ops 模块未加载，跳过'); return { ok: false, checked: 0, deleted: 0 }; }
    let plain;
    try { plain = readWalletsPlain().plain; } catch (e) { return { ok: false, error: 'wallets-unreadable' }; }
    const all = plain.wallets || [];
    const onlySet = Array.isArray(only) && only.length ? new Set(only.map(a => String(a || '').toLowerCase())) : null;
    const dustWei = v14DustWeiMap();
    const candidates = all.filter(w => {
      if (!w || !/^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || ''))) return false;
      if (onlySet && !onlySet.has(String(w.ADDRESS).toLowerCase())) return false;
      if (!isGameWalletRecord(w) || w.PROTECTED === true) return false;
      if (w.ROLE === 'list' || w.ROLE === 'parent' || w.ROLE === 'main') return false;
      if (isReserveWalletRecord(w)) return false;
      const st = String(w.STATUS || '').toLowerCase();
      const cannot = st === 'quarantined' || w.QUARANTINED === true || st === 'disabled' || st === 'retired' || w.RETIRED === true;
      if (!cannot) return false;
      return true;
    });
    if (!candidates.length) return { ok: true, checked: 0, deleted: 0 };
    info('SYS', `[钱包清理] 触发=${trigger}: 检查 ${candidates.length} 个已无法参加游戏的生成钱包(安全删除条件: 无任何矿机 + 所有币清零 + 不可参加游戏；列表/资金账户永不删除)`);
    let deleted = 0, checked = 0, refused = 0;
    const results = [];
    for (const rec of candidates) {
      const addr = ethers.getAddress(String(rec.ADDRESS).toLowerCase());
      checked++;
      const block = minerDeletionBlockReason(rec);
      let balances = null, miners = null;
      try { balances = await inspectWalletBalances(addr); } catch (e) { balances = { ok: false, balanceError: formatError(e).slice(0, 120) }; }
      try { miners = await scanWalletMiners(addr); } catch (e) { miners = { ok: false, error: formatError(e).slice(0, 120), hasMiner: true }; }
      // 写回矿机扫描保护信息(即便删除失败也记录; 若有矿机 → MINER_UNTIL 保护，后续严禁删除)
      if (!dryRun) {
        try { applyMinerScanToRecord(addr, miners); } catch (e) { }
        // 本地记录同步本次链上扫描事实(以链上为准; 扫描异常时保留旧保护, fail-safe)
        Object.assign(rec, { MINER_LAST_SCAN_AT: new Date().toISOString(), MINER_ACTIVE: miners && miners.ok !== false ? !!miners.hasMiner : rec.MINER_ACTIVE });
        if (miners && miners.ok !== false) {
          if (miners.hasMiner) {
            const until = V9OPS.minerProtectionUntil(miners);
            rec.MINER_UNTIL = until > 0 ? new Date(until).toISOString() : rec.MINER_UNTIL || null;
            rec.MINER_PROTECTED = true;
          } else { rec.MINER_UNTIL = null; rec.MINER_PROTECTED = false; }
        }
      }
      const verdict = V9OPS.canDeleteWallet({ record: rec, balances, dustWei, miners, nowMs: Date.now() });
      if (!verdict.ok) {
        refused++;
        results.push({ address: addr, deleted: false, reasons: verdict.reasons });
        warnOnce(addr, `[钱包清理] 暂不删除 ${addr}: ${(verdict.reasons || []).join('; ').slice(0, 220)}`, 600000);
        if (!dryRun && miners && miners.ok !== false && miners.hasMiner) {
          // 持久化矿机保护(即使竞态下已从文件写回, 再兜底一次)
          const until = V9OPS.minerProtectionUntil(miners);
          if (until > 0) markWalletRecord(addr, { MINER_UNTIL: new Date(until).toISOString(), MINER_ACTIVE: true, MINER_LAST_SCAN_AT: new Date().toISOString() });
        }
        continue;
      }
      if (dryRun) { results.push({ address: addr, deleted: false, dryRun: true, safe: true }); info('SYS', `[钱包清理] (演练) 可安全删除 ${addr}: 已确认无任何矿机、所有币已清零、无法参加游戏`); continue; }
      // 执行删除(只删除记录, 重新读取文件确保最新)
      try {
        const fresh = readWalletsPlain();
        const arr = fresh.plain.wallets || [];
        const idx = arr.findIndex(x => String(x.ADDRESS || '').toLowerCase() === addr.toLowerCase());
        if (idx < 0) { results.push({ address: addr, deleted: false, reasons: ['记录已不存在'] }); continue; }
        const removed = arr.splice(idx, 1)[0];
        writeWalletsPlain({ wallets: arr }, { quiet: true });
        deleted++;
        results.push({ address: addr, deleted: true, status: removed.STATUS || null, reason: removed.QUARANTINE_REASON || removed.PROMOTED_REASON || null });
        if (OPS.affinity) { OPS.affinity.releaseWallet(addr); scheduleSaveBindings(); }
        OPS.pkByAddr.delete(addr.toLowerCase());
        const inst = instances.find(i => i && i.address && i.address.toLowerCase() === addr.toLowerCase());
        if (inst) { inst.retired = true; inst.removedAt = Date.now(); const ii = instances.indexOf(inst); if (ii >= 0) instances.splice(ii, 1); }
        ok('SYS', `[钱包清理] 已安全删除生成的钱包 ${addr} (原因=${removed.QUARANTINE_REASON || removed.STATUS || 'unusable'}; 已确认: 链上无任何矿机(V9+FStar 全部扫描成功)、所有币余额已清零、已无法参加游戏；私钥记录已从 wallets.json 移除)`);
        appendAlertJsonl('wallet-deleted', { address: addr, reason: removed.QUARANTINE_REASON || removed.STATUS || null, trigger });
      } catch (e) {
        results.push({ address: addr, deleted: false, reasons: ['删除失败: ' + formatError(e).slice(0, 120)] });
        warn('SYS', `[钱包清理] 删除 ${addr} 失败: ${formatError(e).slice(0, 140)}`);
      }
      // 删除后维持储备稳定/在岗数量(仅当配置自动创建且删除的是名单内钱包; quarantined 已在归因时启用替代)
      if (deleted && CFG.WALLET_AUTO_CREATE && CFG.WALLET_RESERVE_COUNT > 0) { try { await ensureReserveWallets('replenish', { quiet: true }); } catch (e) { } }
    }
    if (deleted) ok('SYS', `[钱包清理] 结束(触发=${trigger}): 检查 ${checked} 个，安全删除 ${deleted} 个，保留 ${refused} 个(仍有矿机/余额/无法确认)`);
    else info('SYS', `[钱包清理] 结束(触发=${trigger}): 检查 ${checked} 个，本次没有可安全删除的钱包(保留 ${refused} 个)`);
    return { ok: true, checked, deleted, refused, results };
  } finally { OPS.cleanupRunning = false; }
}
async function cmdCleanup() {
  const cfgIssues = validateCfg();
  if (cfgIssues.length) cfgIssues.forEach(s => warn('SYS', '[钱包清理] 配置: ' + s));
  autoEncryptWallets();
  try {
    const r = readWalletsPlain();
    for (const w of r.plain.wallets || []) {
      if (w && /^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || '')) && /^(0x)?[0-9a-fA-F]{64}$/.test(String(w.PRIVATE_KEY || ''))) {
        OPS.pkByAddr.set(String(w.ADDRESS).toLowerCase(), String(w.PRIVATE_KEY).startsWith('0x') ? w.PRIVATE_KEY : '0x' + w.PRIVATE_KEY);
      }
    }
  } catch (e) { fatal('SYS', '[钱包清理] 读取 wallets.json 失败: ' + e.message); exitFlush(21); return; }
  try { await mgr.pickBest(); } catch (e) { fatal('SYS', '[钱包清理] RPC 初始化失败: ' + formatError(e)); exitFlush(22); return; }
  opsInit();
  await detectEip1559();
  const dry = process.argv.includes('--dry-run');
  const out = await cleanupSafeWallets({ trigger: dry ? 'manual-dry-run' : 'manual', dryRun: dry });
  try { logStream && logStream.end(); } catch (e) { }
  exitFlush(out.ok === false ? 1 : 0);
}

// ---- v1.14.0 #6: 矿机扫描列表 / 选择 / 提前撤仓 / 选择账号转出 ----
/** 可参与矿机扫描/撤仓/转出的游戏钱包(列表/资金账户、储备账号、已隔离/已删除不在内)；顺序即 --select 的 1..N 编号 */
function minerTargetList() {
  let plain;
  try { plain = readWalletsPlain().plain; } catch (e) { return []; }
  const out = [];
  for (const w of plain.wallets || []) {
    if (!w || !/^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || ''))) continue;
    if (!isGameWalletRecord(w) || isReserveWalletRecord(w) || w.PROTECTED === true) continue;
    if (w.ROLE === 'list' || w.ROLE === 'parent' || w.ROLE === 'main') continue;
    const st = String(w.STATUS || '').toLowerCase();
    if (st === 'deleted' || st === 'retired' || w.RETIRED === true) continue;
    // 已隔离(quarantined)的游戏钱包也可能仍有矿机仓位 → 允许扫描/选择/提前撤仓回收资产
    out.push(w);
  }
  return out;
}
function parseMinerSelection(selArg, targets) {
  const s = String(selArg || '').trim().toLowerCase();
  if (!s) return { error: '请选择账号(如 --select 1,3 或 --select all；可多选/全选)' };
  if (s === 'all' || s === '*') return { indexes: (targets || []).map((_, i) => i) };
  const idxs = [];
  for (const part of s.split(',')) {
    const p = part.trim(); if (!p) continue;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 1 || n > (targets || []).length) return { error: `账号序号无效: ${p}(可选 1~${(targets || []).length} 或 all)` };
    if (!idxs.includes(n - 1)) idxs.push(n - 1);
  }
  if (!idxs.length) return { error: '未选择任何账号' };
  return { indexes: idxs };
}
function fmtMinerScanLine(scan) {
  const v9 = (scan.positions || []).filter(p => String(p.channel).startsWith('v9'));
  const fs = (scan.positions || []).filter(p => String(p.channel).startsWith('fstar'));
  const desc = (arr) => {
    if (!arr.length) return '无矿机';
    const active = arr.filter(p => p.hasMiner);
    if (!active.length) return '无矿机';
    return `有矿机 ${active.length} 个(${active.map(p => `${p.channel}#${p.id || '-'}${p.withdrawable ? ' 可提前撤仓' : ''}${p.releaseEndAt ? ' 释放至 ' + new Date(p.releaseEndAt).toISOString().slice(0, 10) : ''}`).join('; ')})`;
  };
  return `母币V9: ${desc(v9)} | 子币FStar: ${desc(fs)} | ${scan.hasMiner ? '释放保护至 ' + (scan.protectedUntil || '-') + ' (矿机释放结束前严禁删除)' : '无矿机保护'}${scan.ok === false ? ' | ⚠️ 扫描异常: ' + (scan.error || '') : ''}`;
}
async function runMinerScanAll({ trigger = 'manual', only = null, verbose = false } = {}) {
  if (OPS.minerScanRunning) return { ok: false, busy: true, results: [], withMiner: 0 };
  if (!V9OPS || typeof V9OPS.summarizeMinerScan !== 'function') return { ok: false, error: 'ops-missing', results: [], withMiner: 0 };
  OPS.minerScanRunning = true;
  try {
    const all = minerTargetList();
    const onlySet = Array.isArray(only) && only.length ? new Set(only.map(a => String(a || '').toLowerCase())) : null;
    const targets = onlySet ? all.filter(w => onlySet.has(String(w.ADDRESS || '').toLowerCase())) : all;
    if (!targets.length) { if (trigger === 'manual') info('SYS', '[矿机扫描] 暂无可扫描的游戏钱包(列表/资金账户不参与，储备账号不调用)'); return { ok: true, results: [], withMiner: 0 }; }
    const conc = Math.max(1, Math.min(Number(CFG.MINER_SCAN_CONCURRENCY) || 4, targets.length));
    const results = new Array(targets.length);
    let cursor = 0;
    const worker = async () => {
      while (true) {
        const i = cursor++; if (i >= targets.length) return;
        const rec = targets[i];
        const addr = ethers.getAddress(String(rec.ADDRESS).toLowerCase());
        let scan;
        try { scan = await scanWalletMiners(addr); }
        catch (e) { scan = { address: addr, ok: false, error: formatError(e).slice(0, 160), hasMiner: true, positions: [], activePositions: [], protectedUntil: null, channels: { v9: false, fstar: false } }; }
        results[i] = { index: i + 1, record: rec, address: addr, scan };
        try { applyMinerScanToRecord(addr, scan); } catch (e) { }
        const inst = instances.find(x => x && x.address && x.address.toLowerCase() === addr.toLowerCase());
        if (inst) { inst.minerActive = scan.ok !== false && !!scan.hasMiner; inst.minerProtectedUntil = scan.ok !== false ? (Number(V9OPS.minerProtectionUntil(scan)) || 0) : inst.minerProtectedUntil; }
      }
    };
    await Promise.all(Array.from({ length: conc }, () => worker()));
    const withMiner = results.filter(r => r.scan && r.scan.hasMiner);
    const errCount = results.filter(r => r.scan && r.scan.ok === false).length;
    if (trigger === 'manual' || withMiner.length || errCount || verbose) {
      info('SYS', `[矿机扫描] 触发=${trigger}: 扫描 ${results.length} 个游戏钱包(母币 V9 PositionVault/gameLock/老矿机 + 子币 FStar PositionVault) → 有矿机 ${withMiner.length} 个${errCount ? `，扫描异常 ${errCount} 个(异常钱包按有矿机保护，不自动删除)` : ''}`);
      if (trigger === 'manual' || withMiner.length) for (const r of withMiner) info(r.address, `[矿机扫描] [${r.index}] ${r.address} ${fmtMinerScanLine(r.scan)}；已写入保护 MINER_UNTIL=${r.scan.protectedUntil || '-'} MINER_ACTIVE=true`);
      for (const r of results.filter(x => x.scan && x.scan.ok === false)) warnOnce(r.address, `[矿机扫描] [${r.index}] ${r.address} 链上矿机扫描异常 → 按"有矿机"保护(不自动删除): ${r.scan.error || ''}`, 300000);
    }
    return { ok: true, results, targets: results, withMiner: withMiner.length, total: results.length };
  } finally { OPS.minerScanRunning = false; }
}
async function readPairMinsInfo(pairAddr, tokenA, tokenB) {
  const iface = new ethers.Interface(MINER_PAIR_ABI);
  const call = async (fn, args = []) => {
    const data = iface.encodeFunctionData(fn, args);
    const res = await mgr.rpc(p => p.send('eth_call', [{ to: pairAddr, data }, 'latest']));
    return iface.decodeFunctionResult(fn, res);
  };
  const [r0, r1] = await call('getReserves');
  const t0 = String((await call('token0'))[0]).toLowerCase();
  const ts = BigInt((await call('totalSupply'))[0]);
  const a = String(tokenA).toLowerCase(), b = String(tokenB).toLowerCase();
  const resA = t0 === a ? BigInt(r0) : (t0 === b ? BigInt(r1) : 0n);
  const resB = t0 === a ? BigInt(r1) : (t0 === b ? BigInt(r0) : 0n);
  return { totalSupply: ts, reserveA: resA, reserveB: resB };
}
async function computeV9WithdrawMins(lpAmount) {
  try {
    const info = await readPairMinsInfo(CFG.V9_PAIR_ADDR, CFG.USDT_ADDR, CFG.FTS_TOKEN_ADDR);
    return V9OPS.buildV9WithdrawMins({ lpAmount, totalSupply: info.totalSupply, reserveUsdt: info.reserveA, reserveFts: info.reserveB, slippageBps: CFG.MINER_WITHDRAW_SLIPPAGE_BPS });
  } catch (e) {
    warnOnce('SYS', '[撤仓] 读取 V9 交易对储备失败，撤仓最小输出按 1 保护(不阻断撤仓): ' + formatError(e).slice(0, 120), 60000);
    return { minUsdt: 1n, minFts: 1n };
  }
}
async function computeFstarWithdrawMins(lpAmount) {
  try {
    const info = await readPairMinsInfo(CFG.FSTAR_PAIR_ADDR, CFG.FSTAR_FTS_ADDR, CFG.FSTAR_TOKEN_ADDR);
    return V9OPS.buildFstarWithdrawMins({ lpAmount, totalSupply: info.totalSupply, reserveFts: info.reserveA, reserveFstar: info.reserveB, slippageBps: CFG.MINER_WITHDRAW_SLIPPAGE_BPS });
  } catch (e) {
    warnOnce('SYS', '[撤仓] 读取 FStar 交易对储备失败，撤仓最小输出按 1 保护(不阻断撤仓): ' + formatError(e).slice(0, 120), 60000);
    return { minFtsOut: 1n, minFstarOut: 1n };
  }
}
async function cmdMiners() {
  const sub = String(process.argv[3] || 'scan').toLowerCase();
  const out = s => process.stdout.write(String(s) + '\n');
  const getArg = (name, dflt = null) => { const i = process.argv.indexOf(name); return i >= 0 && process.argv[i + 1] !== undefined && !String(process.argv[i + 1]).startsWith('--') ? process.argv[i + 1] : dflt; };
  const hasFlag = f => process.argv.includes(f);
  const cfgIssues = validateCfg();
  if (cfgIssues.length) cfgIssues.forEach(s => warn('SYS', '[矿机] 配置: ' + s));
  autoEncryptWallets({ quiet: true });
  try {
    for (const w of readWalletsPlain().plain.wallets || []) {
      if (w && /^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || '')) && /^(0x)?[0-9a-fA-F]{64}$/.test(String(w.PRIVATE_KEY || ''))) {
        OPS.pkByAddr.set(String(w.ADDRESS).toLowerCase(), String(w.PRIVATE_KEY).startsWith('0x') ? w.PRIVATE_KEY : '0x' + w.PRIVATE_KEY);
      }
    }
  } catch (e) { fatal('SYS', '[矿机] 读取 wallets.json 失败: ' + e.message); exitFlush(21); return; }
  try { await mgr.pickBest(); } catch (e) { fatal('SYS', '[矿机] RPC 初始化失败: ' + formatError(e)); exitFlush(22); return; }
  opsInit();
  await detectEip1559();
  try { fs.chmodSync(WALLETS_FILE, 0o600); } catch (e) { }
  const printTargets = (targets) => {
    if (!targets.length) { out('    (没有可操作的游戏钱包)'); return; }
    out('可选择的游戏钱包(编号用于 --select，可多选如 1,3，或 all 全选):');
    targets.forEach((w, i) => {
      const st = w.MINER_ACTIVE === true || (Date.parse(String(w.MINER_UNTIL || '')) || 0) > Date.now();
      out(`    [${i + 1}] ${w.ADDRESS}  矿机=${st ? '有(保护至 ' + (w.MINER_UNTIL || '-') + ')' : (w.MINER_LAST_SCAN_AT ? '无' : '未扫描')}  STATUS=${w.STATUS || '-'}  ${isGameWalletRecord(w) ? '游戏钱包' : '资金账户'}`);
    });
  };
  try {
    if (sub === 'list') {
      const targets = minerTargetList();
      printTargets(targets);
      exitFlush(0); return;
    }
    if (sub === 'scan') {
      const targets = minerTargetList();
      let only = null;
      const sel = getArg('--select');
      if (sel) { const p = parseMinerSelection(sel, targets); if (p.error) { err('SYS', '[矿机扫描] ' + p.error); exitFlush(2); return; } only = p.indexes.map(i => targets[i].ADDRESS); }
      const r = await runMinerScanAll({ trigger: 'manual', only, verbose: true });
      if (hasFlag('--json')) {
        const jsonSafe = (k, v) => (typeof v === 'bigint' ? v.toString() : v);
        out(JSON.stringify(r.results.map(x => ({ index: x.index, address: x.address, hasMiner: x.scan.hasMiner, ok: x.scan.ok, channels: x.scan.channels, protectedUntil: x.scan.protectedUntil, activePositions: x.scan.activePositions })), jsonSafe));
        exitFlush(0); return;
      }
      out('矿机扫描结果(V9 母币 + FStar 子币):');
      for (const x of r.results || []) out(`    [${x.index}] ${x.address}  ${fmtMinerScanLine(x.scan)}`);
      out(`共扫描 ${r.total || 0} 个游戏钱包，有矿机 ${r.withMiner || 0} 个；有矿机的钱包在释放结束前严禁删除，可用 core.js miners withdraw --select 序号 提前撤仓`);
      exitFlush(0); return;
    }
    if (sub === 'withdraw') {
      const targets = minerTargetList();
      printTargets(targets);
      const sel = getArg('--select');
      if (!sel) { err('SYS', '[撤仓] 请用 --select 1,3 或 --select all 选择账号(可多选/全选)'); exitFlush(2); return; }
      const p = parseMinerSelection(sel, targets);
      if (p.error) { err('SYS', '[撤仓] ' + p.error); exitFlush(2); return; }
      const dry = hasFlag('--dry-run');
      let done = 0, failed = 0, skipped = 0;
      for (const idx of p.indexes) {
        const rec = targets[idx];
        const addr = ethers.getAddress(String(rec.ADDRESS).toLowerCase());
        const pk = OPS.pkByAddr.get(addr.toLowerCase());
        if (!pk) { warn(addr, '[撤仓] 缺少该钱包私钥，跳过'); skipped++; continue; }
        const wl = new ethers.Wallet(pk);
        const inst = buildInstance(Object.assign({}, rec, { pk, wallet: wl }));
        let scan;
        try { scan = await scanWalletMiners(addr); } catch (e) { scan = { ok: false, hasMiner: true, error: formatError(e).slice(0, 160), positions: [], activePositions: [] }; }
        applyMinerScanToRecord(addr, scan);
        if (!scan.ok) warn(addr, `[撤仓] 矿机扫描异常(${scan.error || ''})，仍按可撤仓位尝试`);
        const steps = (V9OPS && typeof V9OPS.planMinerWithdraw === 'function') ? V9OPS.planMinerWithdraw(scan) : [];
        if (!steps.length) {
          info(addr, `[撤仓] [${idx + 1}] 未发现可提前撤仓的矿机仓位(${scan.hasMiner ? '矿机释放已结束/无可撤仓位' : '无矿机'})`);
          skipped++; continue;
        }
        info('SYS', `[撤仓] 账号 [${idx + 1}] ${addr}: 发现 ${steps.length} 个可提前撤仓仓位${dry ? ' → 演练(不发交易)' : ' → 开始提前撤仓(带最小输出滑点保护)'}`);
        for (const step of steps) {
          try {
            let contract = null, method = '', args = [], label = '';
            if (step.channel === 'v9-position') {
              const mins = await computeV9WithdrawMins(step.lpAmount);
              contract = new ethers.Contract(CFG.V9_POSITION_VAULT_ADDR, V9_POSITION_VAULT_ABI, inst.wallet);
              method = 'withdrawPosition'; args = [BigInt(step.positionId), mins.minUsdt, mins.minFts];
              label = `[撤仓] V9 矿机仓位#${step.positionId} 提前撤仓 (minUsdt=${mins.minUsdt} minFts=${mins.minFts})`;
            } else if (step.channel === 'fstar-position') {
              const mins = await computeFstarWithdrawMins(step.lpAmount);
              contract = new ethers.Contract(CFG.FSTAR_POSITION_VAULT_ADDR, FSTAR_POSITION_VAULT_ABI, inst.wallet);
              method = 'withdrawPosition'; args = [BigInt(step.positionId), mins.minFtsOut, mins.minFstarOut];
              label = `[撤仓] FStar 矿机仓位#${step.positionId} 提前撤仓 (minFtsOut=${mins.minFtsOut} minFstarOut=${mins.minFstarOut})`;
            } else if (step.contract === 'game-lock') {
              const la = step.contractAddr || CFG.V9_GAME_LOCK_V7_ADDR;
              contract = new ethers.Contract(la, GAME_LOCK_V7_ABI, inst.wallet);
              method = 'withdrawGameLP'; args = [];
              label = `[撤仓] V9 游戏锁仓 LP 提前撤仓 (${la.slice(0, 10)}…)`;
            } else continue;
            if (dry) { info(addr, `[撤仓] (演练) ${label}`); continue; }
            const r = await sendTxResult(inst, { label, contract, method, args });
            if (r.ok) { done++; info(addr, `[撤仓] 成功: ${label}`); }
            else { failed++; warn(addr, `[撤仓] 失败: ${label} (${r.failure || 'unknown'})`); }
          } catch (e) { failed++; warn(addr, `[撤仓] 异常(${step.channel}#${step.positionId || ''}): ${formatError(e).slice(0, 160)}`); }
        }
      }
      // 撤仓后复扫并刷新矿机保护记录(仍有未结束矿机 → 继续严禁删除；已撤完 → 清除保护)
      for (const idx of p.indexes) {
        const addr = ethers.getAddress(String(targets[idx].ADDRESS).toLowerCase());
        try {
          const scan2 = await scanWalletMiners(addr);
          applyMinerScanToRecord(addr, scan2);
          info(addr, `[撤仓] 复扫: ${scan2.hasMiner ? '仍有 ' + scan2.activePositions.length + ' 个矿机仓位 → 继续受保护(释放结束前严禁删除)' : '已无在产矿机(若已无法参加游戏且所有币清零，可安全删除)'}`);
        } catch (e) { }
      }
      ok('SYS', `[撤仓] 结束: 成功 ${done} 笔` + (failed ? `, 失败 ${failed} 笔(对应钱包继续保持矿机保护)` : '') + (skipped ? `, 跳过 ${skipped} 个` : '') + (dry ? ' [演练模式，未发交易]' : ''));
      exitFlush(failed ? 1 : 0); return;
    }
    if (sub === 'sweep') {
      const targets = minerTargetList();
      printTargets(targets);
      const sel = getArg('--select');
      if (!sel) { err('SYS', '[矿机转出] 请用 --select 1,3 或 --select all 选择账号(可多选/全选；转出规则同日终归集: 先代币后 BNB 预留 gas，目标=出资列表账户)'); exitFlush(2); return; }
      const p = parseMinerSelection(sel, targets);
      if (p.error) { err('SYS', '[矿机转出] ' + p.error); exitFlush(2); return; }
      const addrs = p.indexes.map(i => ethers.getAddress(String(targets[i].ADDRESS).toLowerCase()));
      const outS = await sweepAllWallets({ trigger: 'miner-selected', only: addrs });
      exitFlush(outS.ok ? 0 : 1); return;
    }
    err('SYS', '用法: core.js miners scan [--select 1,3|all] [--json] | list | withdraw --select 1,3|all [--dry-run] | sweep --select 1,3|all');
    exitFlush(2);
  } finally { try { logStream && logStream.end(); } catch (e) { } }
}
/** v1.14.0 #1/#2: 代理体检命令(隧道延迟 + 经代理探测出口 IP + 换 IP 接口状态)，供向导/监控使用。 */
async function cmdProxyTest() {
  const cfgIssues = validateCfg();
  if (cfgIssues.length) cfgIssues.forEach(s => warn('SYS', '[代理体检] 配置: ' + s));
  opsInit();
  const out = s => process.stdout.write(String(s) + '\n');
  if (!OPS.pool || !OPS.pool.size) {
    out('未配置 PROXY_POOL → 当前为直连单出口(无代理可体检)。可在向导 [11] 代理管理 或 config.json 的 PROXY_POOL 添加代理。');
    try { logStream && logStream.end(); } catch (e) { }
    exitFlush(0); return;
  }
  let host = 'fatris.fans', port = 443;
  try { const u = new URL(CFG.PERMIT_API_BASE); host = u.hostname; port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80); } catch (e) { }
  const timeoutMs = Math.max(1000, Number(CFG.PROXY_HEALTH_TIMEOUT_MS) || 8000);
  const list = OPS.pool.list();
  const results = await Promise.all(list.map(async p => {
    let t = null, ex = null;
    try { t = await V9OPS.probeProxyTunnel({ proxyUrl: p.url, host, port, timeoutMs }); } catch (e) { t = { ok: false, error: String(e && e.message || e) }; }
    try { ex = await probeExitIpViaProxy(p); } catch (e) { ex = { ok: false, error: String(e && e.message || e) }; }
    if (t && t.ok) OPS.pool.setLatency(p.id, t.latencyMs);
    if (ex && ex.ok) OPS.pool.setExitIp(p.id, ex.ip);
    return { p, tunnel: t, exit: ex };
  }));
  out('代理体检结果(延迟越低越优先；同代理换 IP 接口是否配置不影响切换代理)：');
  for (const r of results) {
    const p = r.p;
    out(`  ${p.label}  类型=${p.type}  地域=${p.region || '-'}  ${p.name ? '名称=' + p.name + '  ' : ''}隧道=${r.tunnel && r.tunnel.ok ? '可用 ' + r.tunnel.latencyMs + 'ms' : '失败(' + String(r.tunnel && r.tunnel.error || '').slice(0, 50) + ')'}  出口IP=${r.exit && r.exit.ok ? r.exit.ip : '未知(' + String(r.exit && r.exit.error || '').slice(0, 40) + ')'}  同代理换IP=${p.rotateUrl ? '已配置' : '未配置'}  状态=${OPS.pool.isUsable(p.id) ? '可用' : (p.banned ? '封禁' : '冷却/满容量')}`);
  }
  const good = results.filter(r => r.tunnel && r.tunnel.ok).length;
  out(`共 ${results.length} 个代理，隧道可用 ${good} 个；延迟已写入代理池，钱包调度将按速度优先(低延迟+容量 C 约束)选择。`);
  try { logStream && logStream.end(); } catch (e) { }
  exitFlush(good > 0 ? 0 : 1);
}

// ================= v1.13.0 (2.txt): 钱包角色 / 资金账户 / 按代理数生成游戏钱包 =================
// 资金账户(funding) = 列表账号(用户添加到 wallets.json 的账号): 只提供资金，严禁直接入场/组矿机/交易
// 游戏钱包(game)   = 脚本生成并添加(ORIGIN=auto-created / MANAGED=true / ROLE=game): 真正参与游戏
function isGameWalletRecord(w) {
  return !!(w && (w.ROLE === 'game' || w.MANAGED === true || w.ORIGIN === 'auto-created'));
}
function walletRoleOf(w) { return isGameWalletRecord(w) ? 'game' : 'funding'; }
function cstDayKey(ms) { try { return new Date(Number(ms) + 8 * 3600 * 1000).toISOString().slice(0, 10); } catch (e) { return ''; } }
function cstHHMM(ms) {
  const d = new Date(Number(ms) + 8 * 3600 * 1000);
  return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
}
function isFundableInstance(i) { return !!(i && i.canPlay === false && !i.quarantined); }
/** 资金账户选择: WALLET_PARENT_ACCOUNT 优先 → 否则选余额最富的资金账户(列表账号)。找不到返回 null。 */
async function pickFunderInstance() {
  const cfgParent = String(CFG.WALLET_PARENT_ACCOUNT || '').trim();
  if (/^0x[a-fA-F0-9]{40}$/.test(cfgParent)) {
    const it = instances.find(i => i && i.address.toLowerCase() === cfgParent.toLowerCase() && !i.quarantined);
    if (it) return it;
  }
  const cands = instances.filter(isFundableInstance);
  let best = null, bestScore = -1n;
  for (const it of cands) {
    try {
      const [usdt, bnb] = await Promise.all([
        mgr.rpc(p => usdtOf(p).balanceOf(it.address), null, it.node).then(v => BigInt(v)),
        mgr.rpc(p => p.getBalance(it.address), null, it.node).then(v => BigInt(v)),
      ]);
      // 粗排: 1 BNB 按 600U 折算(只用于挑出资账户，不用于记账)
      const score = usdt + bnb * 600n;
      if (score > bestScore) { bestScore = score; best = it; }
    } catch (e) { /* 读失败跳过该账户 */ }
  }
  return best;
}
/** 游戏钱包的出资账户: 记录的 FUNDED_BY/SOURCE(创建时的资金账户) → WALLET_PARENT_ACCOUNT → 最富资金账户。 */
async function resolveFunderFor(inst) {
  const a = String((inst && inst.conf && (inst.conf.FUNDED_BY || inst.conf.SOURCE)) || '').trim();
  if (/^0x[a-fA-F0-9]{40}$/.test(a)) {
    const it = instances.find(i => i && i.address.toLowerCase() === a.toLowerCase() && !i.quarantined);
    if (it) return it;
  }
  const cfgParent = String(CFG.WALLET_PARENT_ACCOUNT || '').trim();
  if (/^0x[a-fA-F0-9]{40}$/.test(cfgParent)) {
    const it = instances.find(i => i && i.address.toLowerCase() === cfgParent.toLowerCase() && !i.quarantined);
    if (it) return it;
  }
  return await pickFunderInstance();
}
const topupLastTry = new Map();   // key = addr:asset -> ts (失败节流，避免每个区块重复尝试)
let topupDepth = 0;               // 防重入(资金账户本身不补，但避免嵌套调用)
function topupThrottled(inst, asset, ms = 20000) {
  const k = inst.address.toLowerCase() + ':' + asset;
  const now = Date.now();
  if (now - (topupLastTry.get(k) || 0) < ms) return true;
  topupLastTry.set(k, now);
  if (topupLastTry.size > 2000) { for (const [kk, vv] of topupLastTry) if (now - vv > 300000) topupLastTry.delete(kk); }
  return false;
}
/**
 * 游戏钱包按需从所属资金账户(列表账号)补足: BNB gas / USDT 门票 / FTS 门票。
 * 仅 GAME_WALLET_TOPUP=true 且 inst 是游戏钱包时生效；资金账户(列表账号)永不参与游戏、也不会给自己补钱。
 */
/**
 * v1.14.0: 补足前置检查 —— 钱包有待转出(PENDING_SWEEP)或正在转出时不得转入(避免转入/转出冲突)；
 * 正常转入期间持有该钱包的 'fund' 互斥锁，归集(sweep)遇到会跳过等待。
 */
async function funderTopUp(inst, opts = {}) {
  if (!inst || !inst.canPlay) return false;
  const held = transferLockHeld(inst.address);
  if (held && held.kind !== 'fund') {
    warnOnce(inst.address, `[资金账户] 游戏钱包有待转出/其它资金操作(${held.kind})进行中 → 暂缓补资金(先完成转出再转入，避免转入/转出冲突)`, 60000);
    return false;
  }
  if (inst.conf && (inst.conf.PENDING_SWEEP === true || String(inst.conf.STATUS || '').toLowerCase() === 'pending_sweep')) {
    warnOnce(inst.address, '[资金账户] 游戏钱包标记待转出(PENDING_SWEEP) → 暂缓补资金(先完成转出再转入，避免转入/转出冲突)', 60000);
    return false;
  }
  if (held) return await _funderTopUpUnlocked(inst, opts);
  const r = await withTransferLock(inst.address, 'fund', () => _funderTopUpUnlocked(inst, opts));
  return r && r.busy ? false : r;
}
async function _funderTopUpUnlocked(inst, { usdt = 0n, bnb = 0n, fts = 0n, reason = 'topup' } = {}) {
  if (!CFG.GAME_WALLET_TOPUP || DRY_RUN || topupDepth > 0) return false;
  if (!inst || !inst.canPlay) return false;
  const want = { usdt: BigInt(usdt || 0n), bnb: BigInt(bnb || 0n), fts: BigInt(fts || 0n) };
  const assets = ['bnb', 'usdt', 'fts'].filter(a => want[a] > 0n && !topupThrottled(inst, a));
  if (!assets.length) return false;
  const funder = await resolveFunderFor(inst);
  if (!funder) {
    warnOnce('SYS', `[资金账户] 游戏钱包 ${inst.address} 需要补资金(${reason})，但没有可用的资金账户(列表账号)。请先添加列表账号(WALLET_PARENT_ACCOUNT 可指定出资账户)，或关闭 GAME_WALLET_TOPUP`, 120000);
    return false;
  }
  if (funder.address.toLowerCase() === inst.address.toLowerCase()) return false;
  topupDepth++;
  let any = false;
  try {
    const shortAddr = inst.address.slice(0, 10) + '…';
    // 先补 gas(没有 gas 其它转账也发不出去)，再补代币
    if (assets.includes('bnb') && want.bnb > 0n) {
      try {
        const r = await sendTxResult(funder, { label: `[资金账户] 补 gas ${ethers.formatEther(want.bnb)} BNB → ${shortAddr} (${reason})`, native: true, to: inst.address, value: want.bnb });
        if (r.ok) { any = true; inst.bnbCache = null; info(inst.address, `[资金账户] 已从 ${funder.address} 补 gas ${ethers.formatEther(want.bnb)} BNB (${reason})`); }
        else warnOnce(inst.address, `[资金账户] 补 gas 失败(${r.failure || 'unknown'}): 资金账户 ${funder.address} 余额不足或交易失败`, 60000);
      } catch (e) { warnOnce(inst.address, '[资金账户] 补 gas 异常: ' + formatError(e).slice(0, 140), 60000); }
    }
    if (assets.includes('usdt') && want.usdt > 0n) {
      try {
        const r = await sendTxResult(funder, { label: `[资金账户] 补门票 ${ethers.formatUnits(want.usdt, 18)} USDT → ${shortAddr} (${reason})`, contract: funder.usdt, method: 'transfer', args: [inst.address, want.usdt] });
        if (r.ok) { any = true; info(inst.address, `[资金账户] 已从 ${funder.address} 补 ${ethers.formatUnits(want.usdt, 18)} USDT (${reason})`); }
        else warnOnce(inst.address, `[资金账户] 补 USDT 失败(${r.failure || 'unknown'}): 资金账户 ${funder.address} 余额不足或交易失败`, 60000);
      } catch (e) { warnOnce(inst.address, '[资金账户] 补 USDT 异常: ' + formatError(e).slice(0, 140), 60000); }
    }
    if (assets.includes('fts') && want.fts > 0n) {
      try {
        const r = await sendTxResult(funder, { label: `[资金账户] 补门票 ${ethers.formatUnits(want.fts, 18)} FTS → ${shortAddr} (${reason})`, contract: funder.ftsToken, method: 'transfer', args: [inst.address, want.fts] });
        if (r.ok) { any = true; info(inst.address, `[资金账户] 已从 ${funder.address} 补 ${ethers.formatUnits(want.fts, 18)} FTS (${reason})`); }
        else warnOnce(inst.address, `[资金账户] 补 FTS 失败(${r.failure || 'unknown'}): 资金账户 ${funder.address} 余额不足或交易失败`, 60000);
      } catch (e) { warnOnce(inst.address, '[资金账户] 补 FTS 异常: ' + formatError(e).slice(0, 140), 60000); }
    }
  } finally { topupDepth--; }
  return any;
}

/** 按可用代理数计算目标游戏钱包数: 目标 = 可用代理 P × 每代理钱包数 GAME_WALLETS_PER_PROXY(默认 1)，且不超过 P × 每代理安全容量 C。 */
function desiredGameWalletCount() {
  const hasPool = !!(OPS.pool && OPS.pool.size);
  const P = hasPool ? OPS.pool.usableIds().length : 1;   // 直连 = 单个出口
  const perProxy = Math.max(1, Math.floor(Number(CFG.GAME_WALLETS_PER_PROXY) || 1));
  const cap = Math.max(1, Math.floor(Number(CFG.PROXY_CAPACITY_C) || 6));
  const effectivePerProxy = Math.min(perProxy, cap);
  return { P, perProxy, effectivePerProxy, target: P * effectivePerProxy, direct: !hasPool };
}
function activeGameWallets() {
  return instances.filter(i => i && i.canPlay && !i.quarantined && !i.swept);
}
/**
 * 启动补齐游戏钱包: 列表账号只出资不入场；脚本按【可用代理数】生成并添加游戏钱包(不是固定数值)。
 * 数量 = 可用代理数 × GAME_WALLETS_PER_PROXY(默认 1)，并受资金账户余额约束(不够会明确提醒)。
 */
async function provisionGameWallets(reason = 'startup') {
  if (!CFG.WALLET_AUTO_CREATE || !CFG.WALLET_PROVISION) return { target: 0, created: 0, skipped: 'disabled' };
  if (DRY_RUN) return { target: 0, created: 0, skipped: 'dry-run' };
  const { P, perProxy, target, direct } = desiredGameWalletCount();
  const game = activeGameWallets();
  if (target <= 0) {
    warnOnce('SYS', `[钱包生成] 当前没有可用代理(可用代理 P=0)，不生成新的游戏钱包；已有游戏钱包 ${game.length} 个按容量策略排队/重试`, 120000);
    return { P, target, created: 0 };
  }
  if (game.length > target) {
    warnOnce('SYS', `[资源提醒] 活跃游戏钱包 ${game.length} 个 > 目标 ${target} 个(${direct ? '直连单出口' : '可用代理 P=' + P} × 每代理 ${perProxy} 个): 代理数量相对钱包不足，建议补充代理/VPN 或把多余游戏钱包移出；脚本仍会按每代理安全容量 C=${CFG.PROXY_CAPACITY_C} 排队，不会在同一 IP 超额发证`, 300000);
  }
  let need = Math.max(0, target - game.length);
  if (!need) return { P, target, created: 0 };
  const funder = await pickFunderInstance();
  if (!funder) {
    warn('SYS', `[钱包生成] 目标游戏钱包 ${target} 个(${direct ? '直连单出口' : '可用代理 P=' + P} × 每代理 ${perProxy} 个)，现有 ${game.length} 个 → 还需 ${need} 个；但没有找到资金账户(列表账号)：列表账号只出资不入场，请先在 wallets.json/向导添加列表账号(WALLET_PARENT_ACCOUNT 可指定出资账户)`);
    return { P, target, created: 0, skipped: 'no-funder' };
  }
  // 资金账户余额能负担多少个新钱包(每个: WALLET_FUND_BNB gas + WALLET_FUND_USDT 门票 [+ WALLET_FUND_FTS])
  if (CFG.WALLET_AUTO_FUND) {
    try {
      const [usdtBal, bnbBal] = await Promise.all([
        mgr.rpc(p => usdtOf(p).balanceOf(funder.address), null, funder.node).then(v => BigInt(v)),
        mgr.rpc(p => p.getBalance(funder.address), null, funder.node).then(v => BigInt(v)),
      ]);
      const fundUsdt = ethers.parseUnits(String(CFG.WALLET_FUND_USDT || 0), 18);
      const fundBnb = ethers.parseEther(String(CFG.WALLET_FUND_BNB || 0));
      const txGas = ethers.parseEther('0.0002');    // 每笔下发交易的手续费余量(0.05 gwei 下实际远小于该值)
      let afford = need;
      if (fundUsdt > 0n) afford = Math.min(afford, Number(usdtBal / fundUsdt));
      if (fundBnb > 0n) afford = Math.min(afford, Math.max(0, Number(bnbBal / (fundBnb + txGas))));
      if (afford < need) {
        warn('SYS', `[钱包生成] 资金账户 ${funder.address} 余额只够再生成 ${afford} 个游戏钱包(USDT ${ethers.formatUnits(usdtBal, 18)} / BNB ${ethers.formatEther(bnbBal)}；每个需要 ${CFG.WALLET_FUND_USDT} USDT + ${CFG.WALLET_FUND_BNB} BNB)，目标还需 ${need} 个 → 先按可负担数量生成；请给资金账户补充资金`);
        need = afford;
      }
    } catch (e) { warnOnce('SYS', '[钱包生成] 读取资金账户余额失败，跳过余额约束: ' + formatError(e).slice(0, 120), 60000); }
  }
  if (need <= 0) return { P, target, created: 0, skipped: 'insufficient-funds' };
  info('SYS', `[钱包生成] 按${direct ? '直连单出口' : '代理数'}生成游戏钱包: ${direct ? 'P=1(直连)' : '可用代理 P=' + P} × 每代理 ${perProxy} 个 = 目标 ${target} 个；现有游戏钱包 ${game.length} 个 → 新生成并添加 ${need} 个；资金账户=${funder.address}；列表账号只出资不入场`);
  let created = 0;
  for (let k = 0; k < need; k++) {
    try {
      const inst = await createAndFundWorkingWallet({ reason: `provision-${reason}` });
      if (inst) created++;
    } catch (e) { warn('SYS', `[钱包生成] 第 ${k + 1}/${need} 个游戏钱包生成失败: ${formatError(e)}`); break; }
  }
  if (created) ok('SYS', `[钱包生成] 完成: 新生成并添加 ${created}/${need} 个游戏钱包(全部由资金账户出资；每日归集后次日 ${CFG.GAME_WALLET_FUND_TIME}(UTC+8) 自动重新注资)`);
  reassessCapacity('provision');
  return { P, target, created };
}

// ---- v1.13.0: 钱包↔代理 持久绑定 + 代理↔RPC 同区亲和 ----
function proxyBindingsPath() { return path.join(ROOT, CFG.PROXY_BINDINGS_FILE || 'proxy-bindings.json'); }
function restoreProxyBindings() {
  if (!OPS.affinity) return 0;
  try {
    const f = proxyBindingsPath();
    if (!fs.existsSync(f)) return 0;
    const o = JSON.parse(fs.readFileSync(f, 'utf8'));
    const n = OPS.affinity.restoreBindings(o && o.bindings ? o.bindings : {});
    if (n) info('SYS', `[亲和] 已恢复 ${n} 个 钱包→代理 粘性绑定(${CFG.PROXY_BINDINGS_FILE})；重启后同一钱包仍走同一出口`);
    return n;
  } catch (e) { warnOnce('SYS', `[亲和] 读取 ${CFG.PROXY_BINDINGS_FILE} 失败(忽略，将重新分配): ${formatError(e).slice(0, 100)}`, 60000); return 0; }
}
let bindingsSaveTimer = null;
function scheduleSaveBindings() {
  if (bindingsSaveTimer || !OPS.affinity) return;
  bindingsSaveTimer = setTimeout(() => { bindingsSaveTimer = null; saveProxyBindings(); }, 1000);
  if (typeof bindingsSaveTimer.unref === 'function') bindingsSaveTimer.unref();
}
function saveProxyBindings() {
  if (!OPS.affinity) return;
  try {
    const f = proxyBindingsPath();
    const tmp = f + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), bindings: OPS.affinity.exportBindings() }, null, 2));
    fs.renameSync(tmp, f);
  } catch (e) { warnOnce('SYS', `[亲和] 保存 ${CFG.PROXY_BINDINGS_FILE} 失败: ${formatError(e).slice(0, 100)}`, 60000); }
}
/** 代理↔RPC 同区亲和: 取该代理对应地域的 RPC 节点(避免代理地域与 RPC 地域错配)；没有匹配返回 null(沿用当前节点)。 */
function affinityNodeFor(proxyId) {
  if (!OPS.affinity || !nodePool.enabled) return null;
  try {
    const r = OPS.affinity.rpcFor(proxyId);
    if (!r || !r.url) return null;
    return nodePool.nodes.find(n => n.url === r.url) || null;
  } catch (e) { return null; }
}
function applyProxyAffinity(inst, { bindNew = false } = {}) {
  if (!inst || !OPS.affinity || !OPS.pool || !OPS.pool.size) return null;
  let pid = inst.proxyId || OPS.affinity.proxyOf(inst.address);
  if (!pid && bindNew) pid = OPS.affinity.bindWallet(inst.address);
  if (!pid) return null;
  if (inst.proxyId !== pid) { inst.proxyId = pid; scheduleSaveBindings(); }
  const n = affinityNodeFor(pid);
  if (n && inst.node !== n) {
    bind(inst, n.provider, n);
    info(inst.address, `[亲和] 钱包→代理 ${proxyLabelOf(pid)}; 同区 RPC 节点已绑定: ${String(n.url).replace('https://', '')}`);
  }
  return pid;
}
/** 把钱包迁移到新的干净代理(并同步切换同区 RPC)。返回新 proxyId 或 null。 */
function migrateWalletProxy(inst, fromProxyId) {
  if (!inst || !OPS.affinity || !OPS.pool || !OPS.pool.size) return null;
  const np = OPS.affinity.rebindWallet(inst.address, { exclude: fromProxyId ? [fromProxyId] : [] });
  inst.proxyId = np;
  if (np) { applyProxyAffinity(inst); scheduleSaveBindings(); }
  return np;
}
/** 启动时代理体检: 经每个代理向许可 API 同源主机:端口开 TCP 隧道(CONNECT/SOCKS，不发业务数据)。失败→冷却(不封禁)。 */
async function healthCheckProxies() {
  if (!CFG.PROXY_HEALTHCHECK || !OPS.pool || !OPS.pool.size || typeof V9OPS.probeProxyTunnel !== 'function') return null;
  let host = 'fatris.fans', port = 443;
  try { const u = new URL(CFG.PERMIT_API_BASE); host = u.hostname; port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80); } catch (e) { }
  const list = OPS.pool.list().filter(p => !p.banned);
  const timeoutMs = Math.max(1000, Number(CFG.PROXY_HEALTH_TIMEOUT_MS) || 8000);
  const res = await Promise.all(list.map(async p => {
    let r;
    try { r = await V9OPS.probeProxyTunnel({ proxyUrl: p.url, host, port, timeoutMs }); } catch (e) { r = { ok: false, error: String(e && e.message || e) }; }
    const res = { p, ok: !!(r && r.ok), latencyMs: r && r.latencyMs, error: r && r.error };
    // v1.14.0 #2: 体检延迟写入代理池 → 亲和调度按"速度最快"优先选择低延迟代理(且仍受容量 C 约束)
    if (res.ok && OPS.pool && Number.isFinite(Number(res.latencyMs))) { try { OPS.pool.setLatency(p.id, Number(res.latencyMs)); } catch (e) { } }
    return res;
  }));
  const good = res.filter(x => x.ok), bad = res.filter(x => !x.ok);
  info('SYS', `[代理体检] 经代理 CONNECT ${host}:${port} 隧道探测: 可用 ${good.length}/${res.length} 个代理${good.length ? ' (' + good.map(x => x.p.label + ' ' + x.latencyMs + 'ms').join(', ').slice(0, 200) + ')' : ''}`);
  if (bad.length && good.length === 0) {
    // 全部失败更像是探测目标(host:port)在该网络不可达，而不是代理全都坏了 → 不冷却，按正常流程继续
    warn('SYS', `[代理体检] ${res.length} 个代理隧道探测全部失败(可能探测目标 ${host}:${port} 不可达)；不做冷却，继续按正常流程调度: ${bad.map(x => `${x.p.label}(${String(x.error || '').slice(0, 50)})`).join('; ').slice(0, 240)}`);
  } else if (bad.length) {
    const cool = Math.max(CFG.PROXY_COOLDOWN_MS, 60000);
    for (const x of bad) { try { OPS.pool.markCooldown(x.p.id, cool); } catch (e) { } }
    warn('SYS', `[代理体检] ${bad.length} 个代理隧道失败 → 冷却 ${Math.round(cool / 1000)}s 并暂停使用(不封禁；冷却到期自动恢复): ${bad.map(x => `${x.p.label}(${String(x.error || '').slice(0, 50)})`).join('; ').slice(0, 240)}`);
  }
  OPS.health = { at: Date.now(), host, port, ok: good.length, total: res.length };
  return OPS.health;
}

// ---- 资源提醒: P × C vs W ----
function activeSchedWallets() {
  return instances.filter(i => i && i.canPlay && !i.quarantined && !i.swept);
}
function capacitySnapshot() {
  let proxies;
  if (OPS.pool && OPS.pool.size) {
    const now = Date.now();
    proxies = OPS.pool.list().map(p => ({ usable: OPS.pool.isUsable(p.id, now) }));
  } else {
    proxies = [{ usable: true }];   // 直连: 单个出口
  }
  return V9OPS.evaluateCapacity({
    wallets: activeSchedWallets().length, proxies, capacity: CFG.PROXY_CAPACITY_C,
    policy: CFG.CAPACITY_POLICY, windowDemand: CFG.CAPACITY_WINDOW_DEMAND,
  });
}
function reassessCapacity(reason = 'init') {
  if (!V9OPS || typeof V9OPS.evaluateCapacity !== 'function') return null;
  const ev = capacitySnapshot();
  const changed = ev.message !== OPS.alertLastMsg;
  if (ev.insufficient) {
    if (changed || Date.now() - OPS.alertLastAt > 60000) {
      warn('SYS', `[ALERT][CAPACITY] ${ev.message} (触发: ${reason})`);
      try {
        if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
        fs.appendFileSync(path.join(LOG_DIR, 'alerts.jsonl'), JSON.stringify(Object.assign({ ts: new Date().toISOString(), type: 'capacity', reason }, ev)) + '\n');
      } catch (e) { /* 告警文件写失败不影响主流程 */ }
      OPS.alertLastAt = Date.now();
      OPS.alertLastMsg = ev.message;
    }
  } else {
    if (OPS.alertLastMsg && changed) info('SYS', `[CAPACITY] 资源恢复充足: P=${ev.P} W=${ev.W} C=${ev.C} 承载=${ev.totalCapacity} (触发: ${reason})`);
    OPS.alertLastMsg = ev.message;
  }
  if (CFG.CAPACITY_POLICY === 'throttle') {
    const list = activeSchedWallets();
    const admitted = new Set(list.slice(0, ev.activeLimit).map(i => i.address.toLowerCase()));
    if (OPS.admitted) {
      for (const i of list) {
        const a = i.address.toLowerCase();
        if (!OPS.admitted.has(a) && admitted.has(a)) info(i.address, `[CAPACITY] 排队结束，按代理容量放行 (P=${ev.P} C=${ev.C})`);
      }
    }
    OPS.admitted = admitted;
    for (const i of list) {
      if (!admitted.has(i.address.toLowerCase())) warnOnce(i.address, `[CAPACITY] 代理容量不足: 该钱包排队等待 (P=${ev.P} C=${ev.C} W=${ev.W}; 策略=throttle)，不会在同一 IP 超额发证`, 60000);
    }
  } else {
    OPS.admitted = null;
  }
  return ev;
}

/**
 * 发证闸门: 每代理滑动时间窗令牌计数（C 次/窗口）。返回 { allowed, proxyId, proxyUrl } 或 { allowed:false, reason }。
 * 未配置代理池 → 直接放行（旧行为）。
 */
function permitGate(inst) {
  if (!OPS.pool || !OPS.pool.size) return { allowed: true, proxyId: null, proxyUrl: null };
  const w = inst.address.toLowerCase();
  if (OPS.admitted && !OPS.admitted.has(w)) return { allowed: false, reason: 'throttle-queued' };
  const tried = [];
  let proxyId = OPS.affinity.bindWallet(w, { exclude: tried });
  while (proxyId) {
    if (OPS.pool.tryAcquirePermit(proxyId)) {
      inst.proxyId = proxyId;
      applyProxyAffinity(inst);   // 钱包→代理 粘性绑定(持久化) + 代理↔RPC 同区亲和
      return { allowed: true, proxyId, proxyUrl: OPS.pool.get(proxyId).url };
    }
    tried.push(proxyId);
    proxyId = OPS.affinity.rebindWallet(w, { exclude: tried });
  }
  warnOnce(inst.address, `[代理调度] 可用代理时间窗发证容量已满 (C=${CFG.PROXY_CAPACITY_C}/${Math.round(CFG.PROXY_WINDOW_MS / 1000)}s; 可用代理 ${OPS.pool.usableIds().length}/${OPS.pool.size})，本轮排队等待冷却/轮换，不会在同一 IP 超额发证`, 15000);
  return { allowed: false, reason: 'capacity' };
}

function recordPermitEvidence(inst, ctx) {
  if (!OPS.attributor || !CFG.PROXY_ATTRIBUTION) return;
  const base = { wallet: inst.address, proxyId: ctx.proxyId || inst.proxyId || null, channel: ctx.channel };
  if (!base.proxyId) return;
  if (ctx.ok) {
    OPS.attributor.record(Object.assign(base, { kind: V9OPS.OUTCOME.SUCCESS }));
    if (OPS.pool) OPS.pool.onSuccess(base.proxyId, ctx.latencyMs != null ? { latencyMs: ctx.latencyMs } : {});
    processAttribution();
    return;
  }
  const cls = V9OPS.classifyPermitError(ctx.error);
  OPS.attributor.record(Object.assign(base, { kind: cls.kind, status: cls.status, code: cls.code, detail: String(ctx.error && ctx.error.message || '').slice(0, 200) }));
  if (cls.kind === V9OPS.OUTCOME.BUSINESS) {
    // v1.13.0: 正常业务/竞态/本地校验结果(轮次变化、许可过期/不匹配、房间无效、已入场、会话过期、登录签名竞态…)
    // —— 永远不是封禁证据：不冷却代理、不换代理、不累计钱包证据、不触发换钱包。
    return;
  }
  if (cls.kind === V9OPS.OUTCOME.NGINX_403) {
    if (OPS.pool) OPS.pool.markBanned(base.proxyId, 'nginx403');
    warn('SYS', `[归因] IP 封禁(高置信度): 代理 ${proxyLabelOf(base.proxyId)} 返回 nginx 裸 403 → 标记 banned 并停用；受影响钱包迁移到新代理`);
    migrateWalletProxy(inst, base.proxyId);
    // v1.14.0 #5: IP 被封 → 立即换 IP (同代理 rotateUrl / 切换代理 / VPN；绝不再用被封 IP 发请求)
    handleIpBan(base.proxyId, { reason: 'nginx403' }).catch(e => warn('SYS', `[换IP] 处理异常: ${formatError(e).slice(0, 120)}`));
  } else if (cls.kind === V9OPS.OUTCOME.CAPTCHA_REQUIRED || cls.kind === V9OPS.OUTCOME.CAPTCHA_FAILED) {
    if (OPS.pool) OPS.pool.onCaptcha(base.proxyId);
    warnOnce('SYS', `[归因] ${cls.kind === V9OPS.OUTCOME.CAPTCHA_REQUIRED ? 'CAPTCHA_REQUIRED' : 'CAPTCHA_FAILED'} → IP 级频控信号: 代理 ${proxyLabelOf(base.proxyId)} 冷却 ${Math.round(CFG.PROXY_COOLDOWN_MS / 1000)}s 并轮换; 不判为钱包封禁, 不废弃钱包 (code=${cls.code || '-'})`, 30000);
    migrateWalletProxy(inst, base.proxyId);
  } else if (cls.kind === V9OPS.OUTCOME.RATE_LIMITED) {
    // v1.13.0: 429/限流 → IP 级限频(冷却 + 轮换代理)，绝不当作钱包证据
    const cool = Math.max(CFG.PROXY_COOLDOWN_MS, 60000);
    if (OPS.pool) OPS.pool.markCooldown(base.proxyId, cool);
    warnOnce('SYS', `[归因] RATE_LIMITED(429/限流) → IP 级限频: 代理 ${proxyLabelOf(base.proxyId)} 冷却 ${Math.round(cool / 1000)}s 并轮换; 不判为钱包封禁 (code=${cls.code || '-'})`, 30000);
    migrateWalletProxy(inst, base.proxyId);
  } else if (cls.kind === V9OPS.OUTCOME.NETWORK || cls.kind === V9OPS.OUTCOME.TRANSIENT) {
    if (OPS.pool) OPS.pool.onFailure(base.proxyId, cls.code || cls.kind);
  } else if (cls.kind === V9OPS.OUTCOME.APP_ERROR || cls.kind === V9OPS.OUTCOME.WALLET_REJECTED) {
    // 应用层拒绝 / 明确的"钱包被拒"类 code: 不立即定罪。换一个干净代理复核:
    //   换代理后恢复 → 支持 IP 侧问题(多钱包同代理失败+干净代理恢复)；多个干净代理仍被拒 → 钱包受限证据。
    if (OPS.pool && OPS.affinity) {
      const cur = base.proxyId;
      const np = migrateWalletProxy(inst, cur);
      if (np) warnOnce(inst.address, `[归因] 应用层拒绝(code=${cls.code || cls.status || '-'}) → 换干净代理复核: ${proxyLabelOf(cur)} → ${proxyLabelOf(np)}`, 30000);
      else warnOnce(inst.address, `[归因] 应用层拒绝(code=${cls.code || cls.status || '-'})，暂无其它可用代理可复核(不据此判钱包封禁)`, 30000);
    }
  }
  processAttribution();
}

/** Evaluate attribution rules over collected evidence and apply high-confidence verdicts only. */
function processAttribution() {
  if (!OPS.attributor || !V9OPS || typeof V9OPS.verdictKey !== 'function') return;
  let res;
  try { res = OPS.attributor.evaluate(); } catch (e) { return; }
  for (const v of res.ipBans || []) {
    const key = V9OPS.verdictKey(v);
    if (OPS.appliedVerdicts.has(key)) continue;
    OPS.appliedVerdicts.add(key);
    if (OPS.pool && OPS.pool.get(v.proxyId) && !OPS.pool.get(v.proxyId).banned) OPS.pool.markBanned(v.proxyId, v.reason);
    warn('SYS', `[归因] IP 封禁/限频(高置信度) → 代理 ${proxyLabelOf(v.proxyId)} 标记 banned 并停用; 原因=${v.reason}; 证据=${JSON.stringify(v.evidence)}; 迁移 ${v.wallets.length} 个受影响钱包到新代理`);
    for (const w of v.wallets) {
      const it = instances.find(i => i && i.address.toLowerCase() === w);
      if (it) {
        const np = migrateWalletProxy(it, v.proxyId);
        info(it.address, np ? `[归因] 钱包已迁移到新代理 ${proxyLabelOf(np)}` : '[归因] 暂无可用干净代理，钱包排队等待');
      } else {
        OPS.affinity.releaseWallet(w);
        OPS.affinity.bindWallet(w, { exclude: [v.proxyId] });
      }
    }
    reassessCapacity('proxy-banned');
    // v1.14.0 #5: IP 被封(归因判决) → 立即换 IP: 同代理 rotateUrl 换出口 IP / 切换其它代理 / VPN 重拨
    handleIpBan(v.proxyId, { reason: v.reason }).catch(e => warn('SYS', `[换IP] 处理异常: ${formatError(e).slice(0, 120)}`));
  }
  for (const c of res.captchaCooldowns || []) {
    const key = 'captcha|' + c.proxyId;
    if (OPS.appliedVerdicts.has(key)) continue;
    OPS.appliedVerdicts.add(key);
    if (OPS.pool && OPS.pool.get(c.proxyId) && !OPS.pool.get(c.proxyId).banned) OPS.pool.onCaptcha(c.proxyId);
  }
  for (const c of res.rateLimitCooldowns || []) {
    const key = 'rate_limit|' + c.proxyId;
    if (OPS.appliedVerdicts.has(key)) continue;
    OPS.appliedVerdicts.add(key);
    if (OPS.pool && OPS.pool.get(c.proxyId) && !OPS.pool.get(c.proxyId).banned) OPS.pool.markCooldown(c.proxyId, Math.max(CFG.PROXY_COOLDOWN_MS, 60000));
  }
  for (const v of res.walletBans || []) {
    const key = V9OPS.verdictKey(v);
    if (OPS.appliedVerdicts.has(key)) continue;
    OPS.appliedVerdicts.add(key);
    handleWalletBanVerdict(v).catch(e => warn('SYS', `[归因] 钱包受限处理异常: ${formatError(e)}`));
  }
}

function markWalletRecord(address, patch) {
  try {
    const r = readWalletsPlain();
    if (!r.exists) return false;
    let hit = false;
    for (const w of r.plain.wallets || []) {
      if (String(w.ADDRESS || '').toLowerCase() === String(address || '').toLowerCase()) { Object.assign(w, patch); hit = true; }
    }
    if (hit) writeWalletsPlain(r.plain, { quiet: true });
    return hit;
  } catch (e) { warnOnce('SYS', '更新 wallets.json 记录失败: ' + formatError(e).slice(0, 120), 60000); return false; }
}

async function handleWalletBanVerdict(v) {
  const it = instances.find(i => i && i.address.toLowerCase() === v.wallet);
  warn('SYS', `[归因] 钱包封禁/受限(高置信度) → 钱包 ${v.wallet} 在 ${v.proxies.length} 个干净代理上被拒且其它钱包在同代理正常: 停用/观察旧钱包; 证据=${JSON.stringify(v.evidence)}`);
  if (it) {
    // v1.13.0: 被封禁的钱包只标记为「不可进行游戏」(quarantined)，绝不删除记录/私钥；
    // 标记后立即把该钱包剩余资金(先代币后 BNB，预留 gas)转回它的列表账户(资金账户/归集目标)，
    // 钱包记录保持 STATUS=quarantined，次日不会被重新注资/重新调度。
    it.quarantined = true; it.quarantinedAt = Date.now(); it.quarantineReason = v.reason;
    if (OPS.affinity) OPS.affinity.releaseWallet(v.wallet);
    if (it.conf) { it.conf.STATUS = 'quarantined'; it.conf.QUARANTINE_REASON = v.reason; }
    markWalletRecord(v.wallet, { STATUS: 'quarantined', QUARANTINE_REASON: v.reason, QUARANTINED_AT: new Date().toISOString() });
    info(it.address, '[归因] 旧钱包已停用并标记 quarantined(不可进行游戏；保留私钥与记录、不删除)；把资金转回列表账户');
    try {
      const sr = await sweepAllWallets({ trigger: 'wallet-quarantined', only: [v.wallet], keepStatus: true });
      const rr = sr && Array.isArray(sr.results) ? sr.results[0] : null;
      if (rr && rr.ok) {
        info(it.address, `[归因] 受限钱包资金已转回列表账户 ${rr.target}: ${(rr.swept || []).map(x => x.asset).join(',') || '无余额'}; 钱包保持 quarantined(不可进行游戏)`);
      } else {
        warn('SYS', `[归因] 受限钱包 ${v.wallet} 资金转回未完成(${rr ? rr.status + (rr.error ? ': ' + rr.error : '') : (sr && sr.reason) || 'no-result'})；记录保持 quarantined，将在下次日终归集/手动 core.js sweep 时重试`);
      }
    } catch (e) { warn('SYS', '[归因] 受限钱包资金转回异常: ' + formatError(e)); }
  }
  if (CFG.WALLET_AUTO_CREATE) {
    try {
      // v1.14.0: 优先启用储备账号(实际调用钱包数量保持不变)，储备不足/无资金账户时再直接新建
      let made = null;
      if (CFG.WALLET_RESERVE_COUNT > 0) {
        try { made = await promoteReserveWallet({ reason: 'wallet-banned', replaced: v.wallet }); }
        catch (e) { warn('SYS', '[储备钱包] 启用失败: ' + formatError(e)); }
      }
      if (!made) made = await createAndFundWorkingWallet({ reason: 'wallet-banned', replaced: v.wallet });
      if (!made) warn('SYS', '[归因] 未能启用替代钱包(储备为空且自动创建失败)，请在储备/资金账户补充后重试');
    } catch (e) { warn('SYS', '[新钱包] 自动创建失败: ' + formatError(e)); }
  } else {
    warn('SYS', '[归因] WALLET_AUTO_CREATE=false: 未自动创建新钱包(可在 config.json 开启 WALLET_AUTO_CREATE + WALLET_PARENT_ACCOUNT)');
  }
  reassessCapacity('wallet-quarantined');
}

/**
 * 带代理闸门 + 证据归因的许可申请: 先过 permitGate(每代理滑动窗口容量 C), 再经该代理出口调用 V9 引擎；
 * 成功/失败都记录证据供封禁归因（nginx 403 → IP 封禁；CAPTCHA → IP 冷却；应用层拒绝 → 多代理证据才判钱包）。
 */
async function acquirePermitViaOps(inst, { profile = 'v9', room, expectedRound, tag = '' } = {}) {
  if (!initV9Engine()) return { ok: false, error: new Error('V9/FStar 许可引擎未加载') };
  const gate = permitGate(inst);
  if (!gate.allowed) return { ok: false, queued: true, reason: gate.reason };
  const t0 = Date.now();
  try {
    const proxyObj = gate.proxyId && OPS.pool ? OPS.pool.get(gate.proxyId) : null;
    // v1.13.0: 把代理对象(含 id/label/url)交给 V9 引擎 —— 浏览器(受管 Chrome)与 Node 传输都经同一代理出口；
    // 默认不再允许回退直连(旧版 proxyUrl-only 会在浏览器路径上悄悄跳过代理直接用本机 IP)。
    const raw = await V9ENGINE.acquirePermit({
      profile, address: inst.address, privateKey: inst.pk, room, expectedRound: String(expectedRound),
      proxy: proxyObj ? { id: gate.proxyId, url: proxyObj.url, label: proxyObj.label } : null,
      proxyStrict: CFG.PROXY_STRICT, proxyFallbackDirect: CFG.PROXY_FALLBACK_DIRECT === true,
    });
    recordPermitEvidence(inst, { proxyId: gate.proxyId, channel: profile, ok: true, latencyMs: Date.now() - t0 });
    return { ok: true, permit: raw && raw.permit, signature: raw && raw.signature, proxyId: gate.proxyId };
  } catch (e) {
    recordPermitEvidence(inst, { proxyId: gate.proxyId, channel: profile, ok: false, error: e });
    // v1.14.0 #5: 直连(没有代理池出口)时检测到 IP 被封 → 立即通过本机 VPN/重拨命令换 IP；代理路径由 recordPermitEvidence→handleIpBan 处理
    try {
      if (!gate.proxyId && V9OPS && typeof V9OPS.classifyPermitError === 'function') {
        const cls = V9OPS.classifyPermitError(e);
        if (cls && cls.kind === V9OPS.OUTCOME.NGINX_403) { handleDirectIpBan({ reason: 'nginx403' }).catch(() => { }); }
      }
    } catch (x) { }
    return { ok: false, error: e, proxyId: gate.proxyId };
  }
}

/** 由 wallets.json 记录构造运行时实例（主循环与自动创建的新钱包共用）。 */
function buildInstance(w) {
  // v1.13.0 (2.txt): 钱包角色 —— 列表账号(资金账户)只出资不参与游戏；游戏钱包(脚本生成)才入场
  const role = walletRoleOf(w);
  const st = String(w.STATUS || '').toLowerCase();
  const reserve = isReserveWalletRecord(w);
  // v1.14.0: 官方每日限制标记(只标记当天；到期时间已过则不再生效，由 clearExpiredDailyLimits 清理记录)
  let dailyLimited = null;
  if (w.DAILY_LIMITED === true || st === 'daily_limited' || w.DAILY_LIMITED_UNTIL) {
    const untilMs = Date.parse(String(w.DAILY_LIMITED_UNTIL || '')) || 0;
    const day = String(w.DAILY_LIMITED_DAY || '');
    if ((untilMs && Date.now() < untilMs) || (!untilMs && day && day === cstDayKey(Date.now()))) {
      dailyLimited = { scopes: parseDailyLimitedScopes(w), until: untilMs || nextCstMidnightMs(Date.now()), day, reason: w.DAILY_LIMITED_REASON || null };
    }
  }
  const inst = {
    conf: w, pk: w.pk, address: w.wallet.address, wallet: null, provider: null, queue: null, usdt: null,
    referrer: w.REFERRER,
    role, canPlay: role === 'game' && !reserve, reserve,
    dailyLimited,
    minerActive: w.MINER_ACTIVE === true,
    minerProtectedUntil: Date.parse(w.MINER_UNTIL || '') || 0,
    fundedBy: String(w.FUNDED_BY || w.SOURCE || '').trim() || null,
    // 日终归集后(STATUS=swept/empty)的游戏钱包，在次日重新注资前不参与入场；隔离(quarantined)的钱包重启后也不再入场
    swept: role === 'game' && (st === 'swept' || st === 'empty'),
    quarantined: st === 'quarantined',
    quarantinedAt: st === 'quarantined' ? (Date.parse(w.QUARANTINED_AT || '') || Date.now()) : 0,
    quarantineReason: st === 'quarantined' ? (w.QUARANTINE_REASON || null) : null,
    min: num(w.SNIPE_MIN_COUNT, CFG.SNIPE_MIN_COUNT),
    max: num(w.SNIPE_MAX_COUNT, CFG.SNIPE_MAX_COUNT),
    delayMs: num(w.SNIPE_DELAY_MS, CFG.SNIPE_DELAY_MS),
    mutex: new (class { constructor() { this.q = Promise.resolve(); } async acquire() { let rel; const next = new Promise(r => rel = r); const prev = this.q; this.q = this.q.then(() => next); await prev; return rel; } })(),
    acted: new Set(), fstarActed: new Set(), claimed: new Set(), fstarClaimed: new Set(), nonce: null, busy: false,
    bnbCache: null,
    stats: { sent: 0, failed: 0 }
  };
  const node = mgr.nodeFor(instances.length);
  bind(inst, node ? node.provider : mgr.provider, node);
  return inst;
}

/**
 * 自动创建并添加游戏钱包: 本地生成私钥 → 加密登记 wallets.json(ROLE=game, 记录出资的资金账户 FUNDED_BY/SOURCE) →
 * 由资金账户(列表账号)下发最小运营资金(少量 BNB gas + 必要 USDT 门票 [+ FTS]) → 进入调度。
 * 列表账号只出资；游戏钱包每天打完归集回资金账户，次日由资金账户重新注资。
 */
async function createAndFundWorkingWallet({ reason = 'auto', replaced = null } = {}) {
  if (DRY_RUN) { info('SYS', `[新钱包] DRY-RUN: 跳过创建(${reason})`); return null; }
  const cfgParent = String(CFG.WALLET_PARENT_ACCOUNT || '').trim();
  // v1.13.0 (2.txt): 游戏钱包的资金只能来自资金账户(列表账号)；资金账户本身永不入场
  const funderInst = await pickFunderInstance();
  if (!funderInst) {
    warn('SYS', `[新钱包] 未找到可用的资金账户(列表账号)${/^0x[a-fA-F0-9]{40}$/.test(cfgParent) && cfgParent ? '（WALLET_PARENT_ACCOUNT=' + cfgParent + ' 不在当前钱包列表中）' : ''}，无法创建并下发游戏钱包；请先在 wallets.json/向导添加列表账号`);
    return null;
  }
  const wl = ethers.Wallet.createRandom();
  const rec = {
    PRIVATE_KEY: wl.privateKey.replace(/^0x/, ''), ADDRESS: wl.address, REFERRER: funderInst.referrer || ZERO_ADDR,
    ROLE: 'game', SOURCE: funderInst.address, FUNDED_BY: funderInst.address,
    ORIGIN: 'auto-created', MANAGED: true, ENABLED: true, CREATED_AT: new Date().toISOString(),
    REASON: String(reason).slice(0, 80), STATUS: 'active',
  };
  if (replaced) rec.REPLACED = replaced;
  const r = readWalletsPlain();
  if (r.plain.wallets.some(x => String(x.ADDRESS || '').toLowerCase() === wl.address.toLowerCase())) throw new Error('新钱包地址冲突');
  r.plain.wallets.push(rec);
  writeWalletsPlain(r.plain, { quiet: true });
  OPS.pkByAddr.set(wl.address.toLowerCase(), wl.privateKey);
  ok('SYS', `[新钱包] 已创建并加密登记: ${wl.address} (来源资金账户 ${funderInst.address}; 原因 ${reason}); 私钥不落日志`);
  if (CFG.WALLET_AUTO_FUND) {
    try {
      const fr = await withTransferLock(wl.address, 'fund', () => sendInitialFunds(funderInst, wl.address, { reason }));
      if (fr && fr.busy) warn('SYS', '[新钱包] 该地址正在其它资金操作中，跳过本次下发');
    } catch (e) { warn('SYS', '[新钱包] 下发运营资金异常: ' + formatError(e)); }
  }
  // v1.14.0 #4: 记录注资时间(用于每日转出判定: 第一天未转出 → 第二天空闲补转出)
  rec.LAST_FUNDED_AT = new Date().toISOString();
  rec.FUND_DAY = cstDayKey(Date.now());
  rec.LAST_FUNDED_BY = funderInst.address;
  try { writeWalletsPlain(r.plain, { quiet: true }); } catch (e) { }
  const w = Object.assign({}, rec, { pk: wl.privateKey, wallet: wl });
  const inst = buildInstance(w);
  instances.push(inst);
  const np = OPS.affinity ? OPS.affinity.bindWallet(wl.address) : null;
  inst.proxyId = np;
  applyProxyAffinity(inst);
  startGapFixer(inst);
  claimLoop(inst); if (CFG.FSTAR_ENABLED) fstarClaimLoop(inst); if (CFG.MINER_ENABLED) minerLoop(inst); if (CFG.MINING_CLAIM) miningClaimLoop(inst);
  ok(inst.address, `[新钱包] 已进入调度${np ? ' → 代理 ' + proxyLabelOf(np) : ''}`);
  reassessCapacity('wallet-added');
  return inst;
}

// ---- 日终资金归集 ----
function sweepTokenAddress(token) {
  const t = String(token || '').trim();
  if (/^0x[a-fA-F0-9]{40}$/.test(t)) return t;
  const up = t.toUpperCase();
  if (up === 'USDT') return CFG.USDT_ADDR;
  if (up === 'FTS') return CFG.FSTAR_FTS_ADDR;
  if (up === 'FSTAR') return CFG.FSTAR_TOKEN_ADDR;
  return null;
}
function sweepDustWeiMap() {
  const out = {};
  for (const [k, v] of Object.entries(CFG.SWEEP_DUST || {})) {
    try { out[String(k).toUpperCase()] = (v === null || v === undefined || v === '') ? 0n : ethers.parseUnits(String(v), 18); } catch (e) { /* ignore bad dust value */ }
  }
  if (!out.BNB) out.BNB = ethers.parseUnits('0.0001', 18);
  return out;
}
function isManagedWorkingWallet(w, protectedSet) {
  if (!w || !/^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || ''))) return false;
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(String(w.PRIVATE_KEY || ''))) return false;
  const addr = String(w.ADDRESS).toLowerCase();
  if (protectedSet && protectedSet.has(addr)) return false;
  if (w.ROLE === 'list' || w.ROLE === 'parent' || w.ROLE === 'main' || w.PROTECTED === true) return false;
  if (isReserveWalletRecord(w)) return false;   // v1.14.0: 储备账号(ENABLED=false / STATUS=reserve)不参与任何调用/归集
  // 游戏钱包(脚本生成并添加)都归集；用户添加的列表账号(资金账户)永不归集
  return w.MANAGED === true || w.ORIGIN === 'auto-created' || w.SWEEPABLE === true || w.ROLE === 'game';
}
/** 归集目标: SWEEP_ACCOUNT(全局指定) → 该游戏钱包的出资账户(FUNDED_BY/SOURCE) → WALLET_PARENT_ACCOUNT(母账户) */
function sweepTargetFor(w) {
  const pick = a => { const s = String(a || '').trim(); return /^0x[a-fA-F0-9]{40}$/.test(s) ? ethers.getAddress(s.toLowerCase()) : ''; };
  return pick(CFG.SWEEP_ACCOUNT) || pick(w && (w.FUNDED_BY || w.SOURCE)) || pick(CFG.WALLET_PARENT_ACCOUNT) || '';
}
function makeSweepChain() {
  const erc20 = new ethers.Interface(FSTAR_ERC20_ABI);
  const providerForSend = () => mgr.provider || new ethers.JsonRpcProvider(CFG.HTTP_POOL[0], CFG.CHAIN_ID, PROVIDER_OPTS);
  const sendVia = async ({ pk, to, data, value, gasLimit }) => {
    const wallet = new ethers.Wallet(pk, providerForSend());
    const fee = await buildFeeParams(1);
    // 注意: 用原始 p.send('eth_getTransactionCount') 绕过 ethers v6 的 250ms 同请求缓存(#performCache)，
    // 否则连续多笔归集(USDT→FTS→FSTAR→BNB, 间隔 <250ms)会读到同一个旧 nonce 而报 nonce has already been used。
    const nonce = Number(await mgr.rpc(p => p.send('eth_getTransactionCount', [wallet.address, 'pending'])));
    const tx = await withTimeout(wallet.sendTransaction(Object.assign({ to, data, value, gasLimit, nonce }, fee.tx)), 30000, 'sweep-send');
    return tx.hash;
  };
  const pkOf = (from) => OPS.pkByAddr.get(String(from || '').toLowerCase());
  // 归集链上读全部走原始 p.send：绕过 ethers v6 的 250ms 同请求缓存(#performCache)。
  // 归集交易间隔很短(<250ms)，用 ethers 封装读会拿到发送前的旧余额/旧 nonce，导致
  // "nonce has already been used" 或回执后余额核验读到旧值(state-not-verified) 的假失败。
  const rawCall = async (to, data) => mgr.rpc(p => p.send('eth_call', [{ to, data }, 'latest']));
  return {
    pollMs: 300, receiptTimeoutMs: Math.min(CFG.TX_WAIT_MS, 30000), retryDelayMs: 150,
    async getNativeBalance(addr) { return BigInt(await mgr.rpc(p => p.send('eth_getBalance', [addr, 'latest']))); },
    async getTokenBalance(token, addr) {
      const ta = sweepTokenAddress(token);
      if (!ta) throw new Error('未知代币: ' + token);
      const res = await rawCall(ta, erc20.encodeFunctionData('balanceOf', [addr]));
      return BigInt(erc20.decodeFunctionResult('balanceOf', res)[0]);
    },
    async getGasPrice() { const fee = await buildFeeParams(1); return BigInt(fee.gasPrice); },
    async sendNative({ from, to, value, gasLimit }) {
      const pk = pkOf(from); if (!pk) throw new Error('缺少该钱包私钥');
      return sendVia({ pk, to, data: '0x', value, gasLimit });
    },
    async sendToken({ token, from, to, amount, gasLimit }) {
      const pk = pkOf(from); if (!pk) throw new Error('缺少该钱包私钥');
      const ta = sweepTokenAddress(token); if (!ta) throw new Error('未知代币: ' + token);
      return sendVia({ pk, to: ta, data: erc20.encodeFunctionData('transfer', [to, amount]), value: 0n, gasLimit });
    },
    async getReceipt(hash) { try { const r = await mgr.rpc(p => p.send('eth_getTransactionReceipt', [hash])); return r || null; } catch (e) { return null; } },
    async getTransaction(hash) { try { const t = await mgr.rpc(p => p.send('eth_getTransactionByHash', [hash])); return t || null; } catch (e) { return null; } },
    async waitReceipt(hash) {
      const deadline = Date.now() + Math.min(CFG.TX_WAIT_MS, 30000);
      for (;;) {
        const r = await this.getReceipt(hash);
        if (r) return r;
        if (Date.now() >= deadline) return null;
        await sleep(300);
      }
    },
    async failover(reason) { warnOnce('SYS', `[归集] 换节点重试(原因 ${reason})`, 5000); await mgr.rotate(); },
  };
}

/**
 * v1.13.0 归集前 gas 预补: 游戏钱包还持有代币(USDT/FTS/FSTAR)但 BNB 不够付「代币归集 + 最后 BNB 归集」的 gas 时，
 * 由归集目标(列表账户/资金账户；需在本机钱包列表里有私钥)先补一小笔 BNB —— 只补到 1.5×所需 gas(多出的部分会随 BNB 归集一起回到列表账户)，
 * 避免代币因为没 gas 卡在游戏钱包里转不回列表账户。
 */
async function topUpSweepGas(chain, walletAddr, targetAddr, tokens, bufferPct, dustMap) {
  let gasPrice = 0n;
  try { gasPrice = BigInt(await chain.getGasPrice()); } catch (e) { return { ok: false, reason: 'gasprice' }; }
  if (gasPrice <= 0n) return { ok: false, reason: 'gasprice' };
  const buf = BigInt(bufferPct || 130);
  let tokenCount = 0;
  for (const t of tokens) {
    let bal = 0n;
    try { bal = BigInt(await chain.getTokenBalance(t, walletAddr)); } catch (e) { continue; }
    const dust = dustMap[t] || 0n;
    if (bal > 0n && !(dust > 0n && bal <= dust)) tokenCount++;
  }
  if (!tokenCount) return { ok: true, topped: false };
  let native = 0n;
  try { native = BigInt(await chain.getNativeBalance(walletAddr)); } catch (e) { return { ok: false, reason: 'balance' }; }
  // 预留: 每个代币 65000 gas + 最后原生 BNB 转账 21000 gas，各按 bufferPct 上浮
  const need = ((65000n * BigInt(tokenCount) + 21000n) * gasPrice * buf) / 100n;
  if (native >= need) return { ok: true, topped: false };
  const short = need + need / 2n - native;   // 补到 1.5×need
  if (short <= 0n) return { ok: true, topped: false };
  const tLow = String(targetAddr).toLowerCase();
  const funderInst = instances.find(i => i && i.address.toLowerCase() === tLow);
  if (!funderInst && !OPS.pkByAddr.has(tLow)) {
    warnOnce('SYS', `[归集] ${walletAddr} 有代币但 BNB 不够付归集 gas(差 ${ethers.formatEther(short)} BNB)，归集目标 ${targetAddr} 不在本机钱包列表中，无法预补 gas`, 300000);
    return { ok: false, reason: 'no-funder-key' };
  }
  try {
    if (funderInst) {
      // 运行模式: 走资金账户实例的 nonce 锁/预检/确认流程(与它给游戏钱包下发资金同一套)
      const r = await sendTxResult(funderInst, { label: `[归集] 预补 gas ${ethers.formatEther(short)} BNB → ${walletAddr.slice(0, 10)}… (游戏钱包有代币但缺归集 gas)`, native: true, to: walletAddr, value: short });
      if (!r.ok) throw new Error(r.failure || 'send-failed');
    } else {
      const hash = await chain.sendNative({ from: targetAddr, to: walletAddr, value: short, gasLimit: 21000n });
      const rc = await chain.waitReceipt(hash);
      if (!rc || Number(rc.status) !== 1) throw new Error('预补 gas 交易未成功: ' + hash);
    }
    info('SYS', `[归集] 预补 gas: 列表账户 ${targetAddr} → 游戏钱包 ${walletAddr} ${ethers.formatEther(short)} BNB (钱包有 ${tokenCount} 种代币但 BNB 不够付归集 gas，先补足以保证代币能转回列表账户；多余部分随 BNB 归集回到列表账户)`);
    return { ok: true, topped: true, amount: short };
  } catch (e) {
    warn('SYS', `[归集] 预补 gas 失败(${walletAddr}): ${formatError(e).slice(0, 140)}；仍尝试归集`);
    return { ok: false, reason: 'send-failed' };
  }
}

/**
 * 日终归集: 把脚本创建/轮换出的游戏钱包剩余资产全部转回列表账户（先代币，后 BNB，预留 gas）。
 * v1.13.0: 每个游戏钱包的目标 = SWEEP_ACCOUNT(全局指定) → 它自己的出资账户(FUNDED_BY/SOURCE) → WALLET_PARENT_ACCOUNT。
 *   only: 只归集指定地址(如被封禁的 quarantined 钱包)；keepStatus: 不把记录改成 swept/empty(quarantined 记录始终保留隔离状态)。
 *   归集前若钱包有代币但 BNB 不够付归集 gas，会先由列表账户预补少量 gas，保证代币能转回。
 */
async function sweepAllWallets({ trigger = 'manual', only = null, keepStatus = false } = {}) {
  if (!V9OPS || typeof V9OPS.runWalletSweep !== 'function') { warn('SYS', '[归集] 归集模块未加载，放弃'); return { ok: false, results: [], reason: 'ops-missing' }; }
  let plain;
  try { plain = readWalletsPlain().plain; } catch (e) { warn('SYS', '[归集] 读取 wallets.json 失败: ' + e.message); return { ok: false, results: [], reason: 'wallets-unreadable' }; }
  const all = plain.wallets || [];
  const onlySet = Array.isArray(only) && only.length ? new Set(only.map(a => String(a || '').toLowerCase())) : null;
  const globalTarget = /^0x[a-fA-F0-9]{40}$/.test(String(CFG.SWEEP_ACCOUNT || '').trim()) ? ethers.getAddress(String(CFG.SWEEP_ACCOUNT).trim().toLowerCase()) : '';
  // 受保护账户 = 归集目标 + 母账户 + 白名单 + 所有列表/资金账户(钱包记录里非游戏钱包的都是资金账户，其资产永不被归集)
  const protectedAddrs = [globalTarget, CFG.SWEEP_ACCOUNT, CFG.WALLET_PARENT_ACCOUNT, ...(CFG.SWEEP_WHITELIST || [])].filter(a => /^0x[a-fA-F0-9]{40}$/.test(String(a || '')));
  const protSet = new Set(protectedAddrs.map(a => a.toLowerCase()));
  for (const w of all) if (w && (w.ROLE === 'list' || w.ROLE === 'parent' || w.ROLE === 'main' || w.PROTECTED === true)) protSet.add(String(w.ADDRESS || '').toLowerCase());
  for (const w of all) if (w && !isGameWalletRecord(w) && /^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || ''))) protSet.add(String(w.ADDRESS).toLowerCase());
  const whitelist = (CFG.SWEEP_WHITELIST || []).map(String).filter(Boolean);
  const working = all.filter(w => isManagedWorkingWallet(w, protSet) && (!onlySet || onlySet.has(String(w.ADDRESS || '').toLowerCase())));
  const targets = [...new Set(working.map(w => sweepTargetFor(w)).filter(Boolean))];
  const targetDesc = targets.length === 1 ? targets[0] : (targets.length > 1 ? `各游戏钱包的出资账户(${targets.length} 个)` : (globalTarget || String(CFG.WALLET_PARENT_ACCOUNT || '').trim() || '(未配置)'));
  info('SYS', `[归集] 触发=${trigger} 目标=${targetDesc} 工作钱包=${working.length} 个; 受保护账户(列表/母账户/主账户)=${protSet.size} 个: 其资产永不被归集`);
  if (!working.length) return { ok: true, results: [] };
  if (!targets.length) { warn('SYS', '[归集] 未配置 SWEEP_ACCOUNT / WALLET_PARENT_ACCOUNT，且游戏钱包记录里没有出资账户(FUNDED_BY/SOURCE)，已放弃归集'); return { ok: false, results: [], reason: 'no-target' }; }
  for (const w of all) if (w && /^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || '')) && /^(0x)?[0-9a-fA-F]{64}$/.test(String(w.PRIVATE_KEY || ''))) {
    OPS.pkByAddr.set(String(w.ADDRESS).toLowerCase(), String(w.PRIVATE_KEY).startsWith('0x') ? w.PRIVATE_KEY : '0x' + w.PRIVATE_KEY);
  }
  const chain = makeSweepChain();
  const dust = sweepDustWeiMap();
  const nativeDust = dust.BNB || 0n;
  const results = [];
  const markPendingSweep = (w, err) => {
    if (!w) return;
    w.PENDING_SWEEP = true;
    if (!w.PENDING_SWEEP_SINCE) w.PENDING_SWEEP_SINCE = new Date().toISOString();
    w.SWEEP_FAILED_AT = new Date().toISOString();
    w.SWEEP_LAST_ERROR = String(err || '').slice(0, 200);
    w.PENDING_SWEEP_DAY = cstDayKey(Date.now());
    w.SWEEP_ATTEMPTS = (w.SWEEP_ATTEMPTS || 0) + 1;
  };
  for (const w of working) {
    const addr = ethers.getAddress(String(w.ADDRESS).toLowerCase());
    const rec = all.find(x => String(x.ADDRESS || '').toLowerCase() === addr.toLowerCase());
    // v1.14.0 #4: 转入/转出互斥 — 该钱包正在转入(资金账户补款/注资)或其它资金操作时，暂缓转出，避免转入/转出冲突
    const addrKey = addr.toLowerCase();
    const held = transferLockHeld(addrKey);
    if (held && held.kind !== 'sweep') {
      warnOnce('SYS', `[归集] 钱包 ${addr} 正在转入/其它资金操作(${held.kind}) → 暂缓转出(避免与转入冲突)，待空闲后重试`, 60000);
      markPendingSweep(rec, 'transfer-busy:' + held.kind);
      results.push({ address: addr, ok: false, status: 'transfer-busy', target: sweepTargetFor(w) });
      continue;
    }
    const lockEntry = held ? null : { kind: 'sweep', at: Date.now() };
    if (lockEntry) OPS.transferBusy.set(addrKey, lockEntry);
    try {
      const target = sweepTargetFor(w);
      if (!target) { warn('SYS', `[归集] ${addr} 没有归集目标(未配置 SWEEP_ACCOUNT/WALLET_PARENT_ACCOUNT 且无 FUNDED_BY/SOURCE)，跳过`); markPendingSweep(rec, 'no-target'); results.push({ address: addr, ok: false, status: 'no-target' }); continue; }
      // 每个钱包的归集白名单: 全局白名单(若非空) + 它自己的出资账户(来自 wallets.json 的受保护资金账户)
      const funder = String(w.FUNDED_BY || w.SOURCE || '').trim();
      const wl = (whitelist.length && /^0x[a-fA-F0-9]{40}$/.test(funder) && target.toLowerCase() === funder.toLowerCase() && !whitelist.some(x => String(x).toLowerCase() === funder.toLowerCase())) ? [...whitelist, funder] : whitelist;
      const safety = V9OPS.sweepSafety({ wallet: addr, target, whitelist: wl, protectedAddresses: [...protSet] });
      if (!safety.ok) { warn('SYS', `[归集] 拒绝 ${addr}: ${safety.code} ${safety.message || ''}`); markPendingSweep(rec, safety.code); results.push({ address: addr, ok: false, status: 'refused', reason: safety.code }); continue; }
      if (!OPS.pkByAddr.has(addr.toLowerCase())) { warn('SYS', `[归集] 缺少 ${addr} 的私钥，跳过`); markPendingSweep(rec, 'no-key'); results.push({ address: addr, ok: false, status: 'no-key' }); continue; }
      if (rec) rec.SWEEP_ATTEMPTED_AT = new Date().toISOString();
      // v1.13.0: 归集前 gas 预补 — 钱包还有代币但 BNB 不够付归集 gas 时，先由列表账户补一小笔 gas，保证代币能转回(不留在游戏钱包里)
      try { await topUpSweepGas(chain, addr, target, CFG.SWEEP_TOKENS.map(s => String(s).toUpperCase()), CFG.SWEEP_GAS_RESERVE_PCT, dust); }
      catch (e) { warnOnce('SYS', `[归集] 预补 gas 检查异常: ${formatError(e).slice(0, 120)}`, 60000); }
      let res;
      try {
        res = await V9OPS.runWalletSweep({
          wallet: addr, target, chain,
          tokens: CFG.SWEEP_TOKENS.map(s => String(s).toUpperCase()),
          whitelist: wl, protectedAddresses: [...protSet], dustWei: dust, nativeDustWei: nativeDust,
          bufferPct: CFG.SWEEP_GAS_RESERVE_PCT,
          onEvent: (ev, d) => {
            if (ev === 'swept') info(addr, `[归集] ${d.asset} 已归集 ${d.amount} → ${target} tx=${d.hash}`);
            else if (ev === 'skipped') info(addr, `[归集] 跳过 ${d.asset}: ${d.reason}`);
            else if (ev === 'failed' || ev === 'refused') warn(addr, `[归集] ${d.asset || ''} ${ev}: ${d.error || d.code || ''}`);
            else if (ev === 'send-failed') warn(addr, `[归集] ${d.asset || ''} 发送失败(第 ${d.attempt} 次): ${d.error || ''} → 换节点重试`);
          },
        });
      } catch (e) { res = { ok: false, status: 'failed', error: String(e && e.message || e), swept: [], skipped: [] }; }
      results.push({ address: addr, ok: res.ok, status: res.status, swept: res.swept || [], skipped: res.skipped || [], error: res.error || res.reason || null, target });
      if (res.ok) {
        const inst = instances.find(i => i && i.address.toLowerCase() === addr.toLowerCase());
        // 已隔离(quarantined)的钱包: 资金照常转回列表账户，但记录保持 STATUS=quarantined(不可进行游戏、次日不会被重新注资)
        const quarantined = keepStatus || (rec && String(rec.STATUS || '').toLowerCase() === 'quarantined') || !!(inst && inst.quarantined);
        const sweptAt = new Date().toISOString();
        if (rec) {
          if (!quarantined) rec.STATUS = res.status === 'swept' ? 'swept' : 'empty';
          rec.SWEPT_AT = sweptAt; rec.LAST_SWEEP_AT = sweptAt; rec.SWEEP_DAY = cstDayKey(Date.now());
          rec.SWEEP_TRIGGER = trigger; rec.SWEEP_TARGET = target;
          rec.PENDING_SWEEP = false; rec.SWEEP_ATTEMPTS = 0;
          delete rec.PENDING_SWEEP_SINCE; delete rec.SWEEP_FAILED_AT; delete rec.SWEEP_LAST_ERROR; delete rec.PENDING_SWEEP_DAY; delete rec.SWEEP_LAST_ERROR;
          if (quarantined) rec.QUARANTINE_SWEEP_AT = sweptAt;
          if (!quarantined && (rec.DAILY_LIMITED || String(rec.STATUS || '').toLowerCase() === 'daily_limited' || rec.DAILY_LIMITED_UNTIL)) {
            // 归集后状态为 swept/empty；保留每日限制历史时间，清除当日标记(转出完成后该标记不再影响判定)
            rec.DAILY_LIMIT_LAST_MARK_AT = rec.DAILY_LIMITED_AT || rec.DAILY_LIMIT_LAST_MARK_AT || null;
            rec.DAILY_LIMIT_LAST_REASON = rec.DAILY_LIMITED_REASON || rec.DAILY_LIMIT_LAST_REASON || null;
            if (V9OPS && typeof V9OPS.clearDailyLimitFields === 'function') V9OPS.clearDailyLimitFields(rec);
            else { delete rec.DAILY_LIMITED; delete rec.DAILY_LIMITED_SCOPE; delete rec.DAILY_LIMITED_DAY; delete rec.DAILY_LIMITED_UNTIL; delete rec.DAILY_LIMITED_REASON; delete rec.DAILY_LIMITED_AT; delete rec.DAILY_LIMITED_PREV_STATUS; }
          }
        }
        if (inst) {
          if (quarantined) {
            if (inst.conf) { inst.conf.STATUS = 'quarantined'; inst.conf.SWEPT_AT = sweptAt; }
          } else {
            inst.swept = true;
            inst.dailyLimited = null;
            if (inst.conf) { inst.conf.STATUS = rec ? rec.STATUS : inst.conf.STATUS; inst.conf.SWEPT_AT = sweptAt; inst.conf.SWEEP_DAY = cstDayKey(Date.now()); inst.conf.PENDING_SWEEP = false; }
          }
          if (OPS.affinity) { OPS.affinity.releaseWallet(addr); scheduleSaveBindings(); }
        }
        const desc = `${res.status} 归集 ${(res.swept || []).length} 笔[${(res.swept || []).map(x => x.asset).join(',') || '-'}], 跳过 ${(res.skipped || []).length} 项`;
        if (quarantined) ok(addr, `[归集] 完成: ${desc}; 钱包保持 已隔离(quarantined，不可进行游戏)，资金已转回列表账户 ${target}`);
        else ok(addr, `[归集] 完成: ${desc}; 钱包标记 ${res.status === 'swept' ? '已归集(swept)' : '空(empty)'} 待回收`);
      } else {
        warn(addr, `[归集] 失败: ${res.status} ${res.error || res.reason || ''}`);
        markPendingSweep(rec, res.status + ' ' + (res.error || res.reason || ''));
        warnOnce(addr, `[归集] 已标记待转出(PENDING_SWEEP): ${addr} 本次未转出 → 第二天/空闲时补转出，且完成前暂缓转入(避免转入/转出冲突)`, 120000);
      }
    } finally {
      if (lockEntry && OPS.transferBusy.get(addrKey) === lockEntry) OPS.transferBusy.delete(addrKey);
    }
  }
  try { writeWalletsPlain({ wallets: all }, { quiet: true }); } catch (e) { warn('SYS', '[归集] 更新 wallets.json 失败: ' + e.message); }
  reassessCapacity('wallet-swept');
  const total = results.filter(r => r.ok).reduce((n, r) => n + (r.swept ? r.swept.length : 0), 0);
  ok('SYS', `[归集] 结束(触发=${trigger}): ${results.filter(r => r.ok).length}/${results.length} 个钱包成功, 共 ${total} 笔归集(先代币后 BNB, 已预留 gas)`);
  return { ok: results.every(r => r.ok), results, target: targets.length === 1 ? targets[0] : targets, trigger };
}

/** 归集(swept)→次日重新注资 后: 重新绑定代理出口并持久化 */
function refreshInstanceScheduling(inst) {
  if (!inst) return;
  if (OPS.affinity && OPS.pool && OPS.pool.size) {
    inst.proxyId = OPS.affinity.bindWallet(inst.address);
    applyProxyAffinity(inst);
  }
  scheduleSaveBindings();
}

/**
 * v1.13.0 (2.txt): 次日重新注资 —— 昨日日终归集的游戏钱包(STATUS=swept/empty)在 GAME_WALLET_FUND_TIME(默认 08:50 UTC+8)
 * 由出资的列表账户重新下发 BNB gas + USDT 门票(+ FTS)，随后重新进入调度参与当天游戏。
 * 判定基于记录本身(SWEPT_AT 的 UTC+8 日期 < 今天 且 当前时间 >= 注资时间)：重启/错过整点也不会漏。
 */
async function reactivateSweptGameWallets({ trigger = 'schedule', force = false } = {}) {
  if (DRY_RUN) return { ok: true, reactivated: 0, results: [], remaining: 0 };
  const nowMs = Date.now();
  const todayCst = cstDayKey(nowMs);
  if (!force && cstHHMM(nowMs) < String(CFG.GAME_WALLET_FUND_TIME || '08:50')) return { ok: true, reactivated: 0, remaining: 0, skipped: 'not-yet' };
  let plain;
  try { plain = readWalletsPlain().plain; } catch (e) { warn('SYS', '[回收注资] 读取 wallets.json 失败: ' + e.message); return { ok: false, reactivated: 0, remaining: 1, reason: 'wallets-unreadable' }; }
  const all = plain.wallets || [];
  const pending = all.filter(w => {
    if (!isGameWalletRecord(w) || isReserveWalletRecord(w) || w.PROTECTED === true || w.ROLE === 'list') return false;
    const st = String(w.STATUS || '').toLowerCase();
    if (st !== 'swept' && st !== 'empty') return false;
    const sweptDay = w.SWEPT_AT ? cstDayKey(Date.parse(w.SWEPT_AT)) : '';
    if (sweptDay && sweptDay >= todayCst) return false;   // 今天刚归集 → 明天再注资
    return true;
  });
  if (!pending.length) return { ok: true, reactivated: 0, remaining: 0 };
  info('SYS', `[回收注资] 触发=${trigger}: 昨日已归集的游戏钱包 ${pending.length} 个 → 由资金账户(列表账号)重新注资(BNB gas + USDT 门票${Number(CFG.WALLET_FUND_FTS) > 0 ? ' + FTS' : ''})，重新进入今日调度`);
  const results = [];
  let reactivated = 0;
  for (const w of pending) {
    const addr = ethers.getAddress(String(w.ADDRESS).toLowerCase());
    const inst = instances.find(i => i && i.address.toLowerCase() === addr.toLowerCase());
    if (!inst) { warn('SYS', `[回收注资] ${addr} 不在当前实例列表中，跳过`); results.push({ address: addr, ok: false, reason: 'no-instance' }); continue; }
    if (inst.quarantined) continue;
    // v1.14.0 #4: 转入/转出互斥 — 钱包有待转出(PENDING_SWEEP)或正在转出/其它资金操作时，暂缓注资(先转出，避免矛盾)
    const rHeld = transferLockHeld(addr);
    if (w.PENDING_SWEEP === true || String(w.STATUS || '').toLowerCase() === 'pending_sweep' || (rHeld && rHeld.kind !== 'fund')) {
      warnOnce('SYS', `[回收注资] ${addr} 存在待转出/其它资金操作(${rHeld ? rHeld.kind : 'pending-sweep'}) → 暂缓注资(先完成转出，避免转入/转出冲突)，保持 swept 状态待下次重试`, 120000);
      results.push({ address: addr, ok: false, reason: 'pending-sweep-or-busy' });
      continue;
    }
    if (!CFG.WALLET_AUTO_FUND) {
      // 没有自动下发资金: 仅把钱包状态恢复为 active(资金由用户自己转)
      w.STATUS = 'active'; w.REACTIVATED_AT = new Date().toISOString(); w.LAST_FUNDED_AT = w.REACTIVATED_AT; w.FUND_DAY = cstDayKey(Date.now());
      if (inst.conf) { inst.conf.STATUS = 'active'; inst.conf.FUND_DAY = w.FUND_DAY; }
      inst.swept = false; inst.nonce = null; inst.bnbCache = null;
      refreshInstanceScheduling(inst);
      reactivated++; results.push({ address: addr, ok: true });
      continue;
    }
    let funder = null;
    try { funder = await resolveFunderFor(inst); } catch (e) { funder = null; }
    if (!funder) { warn('SYS', `[回收注资] ${addr} 没有可用资金账户(列表账号)，无法重新注资，保持 swept 状态`); results.push({ address: addr, ok: false, reason: 'no-funder' }); continue; }
    const shortAddr = addr.slice(0, 10) + '…';
    const fundLock = { kind: 'fund', at: Date.now() };
    OPS.transferBusy.set(addr.toLowerCase(), fundLock);
    try {
    let okAll = true;
    // v1.13.0: 重试时先看钱包现有余额 —— 上次部分成功(如 gas 已到、门票失败)时只补缺的那项，不重复下发(多发也只会多一笔转账，资金不会丢)
    const readBal = async fn => { try { return BigInt(await mgr.rpc(fn, null, inst.node)); } catch (e) { return null; } };
    const bnb = ethers.parseEther(String(CFG.WALLET_FUND_BNB));
    if (bnb > 0n) {
      const curBnb = await readBal(p => p.getBalance(addr));
      if (curBnb !== null && curBnb >= bnb) {
        info(addr, `[回收注资] 钱包已有 ${ethers.formatEther(curBnb)} BNB(≥ ${CFG.WALLET_FUND_BNB})，跳过重复下发 gas`);
      } else {
        const r = await sendTxResult(funder, { label: `[回收注资] 重新下发 gas ${CFG.WALLET_FUND_BNB} BNB → ${shortAddr}`, native: true, to: addr, value: bnb });
        if (!r.ok) { okAll = false; warn(addr, `[回收注资] 下发 gas 失败(${r.failure || 'unknown'})，保持 swept 状态，下次重试`); }
      }
    }
    if (okAll) {
      const usdt = ethers.parseUnits(String(CFG.WALLET_FUND_USDT), 18);
      if (usdt > 0n) {
        const curUsdt = await readBal(p => usdtOf(p).balanceOf(addr));
        if (curUsdt !== null && curUsdt >= usdt) {
          info(addr, `[回收注资] 钱包已有 ${ethers.formatUnits(curUsdt, 18)} USDT(≥ ${CFG.WALLET_FUND_USDT})，跳过重复下发门票`);
        } else {
          const r = await sendTxResult(funder, { label: `[回收注资] 重新下发门票 ${CFG.WALLET_FUND_USDT} USDT → ${shortAddr}`, contract: funder.usdt, method: 'transfer', args: [addr, usdt] });
          if (!r.ok) { okAll = false; warn(addr, `[回收注资] 下发 USDT 失败(${r.failure || 'unknown'})，保持 swept 状态，下次重试`); }
        }
      }
    }
    if (okAll) {
      const ftsFund = Number(CFG.WALLET_FUND_FTS) > 0 ? ethers.parseUnits(String(CFG.WALLET_FUND_FTS), 18) : 0n;
      if (ftsFund > 0n) {
        const curFts = await readBal(p => fstarFtsOf(p).balanceOf(addr));
        if (curFts !== null && curFts >= ftsFund) {
          info(addr, `[回收注资] 钱包已有 ${ethers.formatUnits(curFts, 18)} FTS(≥ ${CFG.WALLET_FUND_FTS})，跳过重复下发门票`);
        } else {
          const r = await sendTxResult(funder, { label: `[回收注资] 重新下发门票 ${CFG.WALLET_FUND_FTS} FTS → ${shortAddr}`, contract: funder.ftsToken, method: 'transfer', args: [addr, ftsFund] });
          if (!r.ok) { okAll = false; warn(addr, `[回收注资] 下发 FTS 失败(${r.failure || 'unknown'})，保持 swept 状态，下次重试`); }
        }
      }
    }
    if (!okAll) { results.push({ address: addr, ok: false }); continue; }
    w.STATUS = 'active'; w.REACTIVATED_AT = new Date().toISOString(); w.LAST_FUNDED_AT = w.REACTIVATED_AT; w.FUND_DAY = cstDayKey(Date.now()); w.LAST_FUNDED_BY = funder.address; w.PENDING_SWEEP = false;
    if (inst.conf) { inst.conf.STATUS = 'active'; inst.conf.LAST_FUNDED_BY = funder.address; inst.conf.FUND_DAY = w.FUND_DAY; inst.conf.PENDING_SWEEP = false; }
    inst.swept = false; inst.nonce = null; inst.bnbCache = null; inst.lastTxFailure = null;
    refreshInstanceScheduling(inst);
    reactivated++;
    results.push({ address: addr, ok: true, funder: funder.address });
    ok(addr, `[回收注资] 已由资金账户 ${funder.address} 重新注资(${CFG.WALLET_FUND_USDT} USDT + ${CFG.WALLET_FUND_BNB} BNB${Number(CFG.WALLET_FUND_FTS) > 0 ? ' + ' + CFG.WALLET_FUND_FTS + ' FTS' : ''})，重新进入今日调度`);
    } finally { if (OPS.transferBusy.get(addr.toLowerCase()) === fundLock) OPS.transferBusy.delete(addr.toLowerCase()); }
  }
  if (reactivated) { try { writeWalletsPlain({ wallets: all }, { quiet: true }); } catch (e) { warn('SYS', '[回收注资] 更新 wallets.json 失败: ' + e.message); } }
  reassessCapacity('wallet-reactivated');
  const remaining = pending.length - reactivated;
  if (reactivated) ok('SYS', `[回收注资] 结束(触发=${trigger}): ${reactivated}/${pending.length} 个游戏钱包已重新注资并恢复调度`);
  return { ok: true, reactivated, results, remaining };
}

async function cmdSweep() {
  const cfgIssues = validateCfg();
  if (cfgIssues.length) cfgIssues.forEach(s => warn('SYS', '[归集] 配置: ' + s));
  autoEncryptWallets();
  try {
    const r = readWalletsPlain();
    for (const w of r.plain.wallets || []) {
      if (w && /^0x[a-fA-F0-9]{40}$/.test(String(w.ADDRESS || '')) && /^(0x)?[0-9a-fA-F]{64}$/.test(String(w.PRIVATE_KEY || ''))) {
        OPS.pkByAddr.set(String(w.ADDRESS).toLowerCase(), String(w.PRIVATE_KEY).startsWith('0x') ? w.PRIVATE_KEY : '0x' + w.PRIVATE_KEY);
      }
    }
  } catch (e) { fatal('SYS', '[归集] 读取 wallets.json 失败: ' + e.message); exitFlush(21); return; }
  try { await mgr.pickBest(); } catch (e) { fatal('SYS', '[归集] RPC 初始化失败: ' + formatError(e)); exitFlush(22); return; }
  opsInit();
  await detectEip1559();
  const out = await sweepAllWallets({ trigger: 'manual' });
  try { logStream && logStream.end(); } catch (e) { }
  exitFlush(out.ok ? 0 : 1);
}

function startSweepScheduler() {
  if (MODE !== 'run') return;
  if (CFG.SWEEP_ENABLED) {
    let lastRunDay = '';
    const tick = async () => {
      try {
        const cn = new Date(Date.now() + 8 * 3600 * 1000);
        const hhmm = String(cn.getUTCHours()).padStart(2, '0') + ':' + String(cn.getUTCMinutes()).padStart(2, '0');
        const day = cn.toISOString().slice(0, 10);
        if (hhmm === CFG.SWEEP_TIME && lastRunDay !== day) {
          lastRunDay = day;
          info('SYS', `[归集] 到达每日归集时间 ${CFG.SWEEP_TIME}(UTC+8)，开始日终归集`);
          await sweepAllWallets({ trigger: 'schedule' });
        }
      } catch (e) { warnOnce('SYS', '[归集] 定时器异常: ' + formatError(e), 60000); }
    };
    setInterval(tick, Math.max(1000, CFG.SWEEP_CHECK_MS));
    info('SYS', `[归集] 日终定时归集已开启: 每日 ${CFG.SWEEP_TIME}(UTC+8) → ${CFG.SWEEP_ACCOUNT || '各游戏钱包的出资账户(列表账号)'}（也可随时手动: core.js sweep）`);
  }
  // v1.13.0 (2.txt): 次日重新注资 —— 昨日归集回列表账号的钱，在 GAME_WALLET_FUND_TIME 重新下发给游戏钱包
  if (CFG.SWEEP_ENABLED && CFG.WALLET_AUTO_CREATE && CFG.GAME_WALLET_DAILY_REACTIVATE) {
    let lastFundDay = '';
    const tickFund = async () => {
      try {
        const day = cstDayKey(Date.now());
        if (cstHHMM(Date.now()) < String(CFG.GAME_WALLET_FUND_TIME || '08:50') || lastFundDay === day) return;
        // 注资失败(资金账户余额不足等)时每 10 分钟重试一次，直到成功或当天结束
        if (OPS.fundRetryAt && Date.now() - OPS.fundRetryAt < 600000) return;
        OPS.fundRetryAt = Date.now();
        const r = await reactivateSweptGameWallets({ trigger: 'schedule' });
        if (!r || !r.remaining) lastFundDay = day;
      } catch (e) { warnOnce('SYS', '[回收注资] 定时器异常: ' + formatError(e), 60000); }
    };
    setInterval(tickFund, Math.max(1000, CFG.SWEEP_CHECK_MS));
    info('SYS', `[回收注资] 次日重新注资已开启: 每日 ${CFG.GAME_WALLET_FUND_TIME}(UTC+8) 由资金账户(列表账号)给昨日归集的游戏钱包重新注资 BNB gas + USDT 门票，重新进入当天调度`);
  }
  // ================= v1.14.0 (1.txt): 每日维护定时器 =================
  // #3 每日限制标记到期自动取消(次日 UTC+8 00:00) | #4 隔日未转出 → 空闲补转出 | #3 储备稳定 | #3 安全删除 | #6 矿机扫描
  setTimeout(async () => {
    try { clearExpiredDailyLimits({ trigger: 'startup' }); } catch (e) { }
    try { if (CFG.SWEEP_ENABLED && CFG.SWEEP_IDLE_RETRY) await retryOverdueSweeps({ trigger: 'startup-idle' }); } catch (e) { }
  }, 3000);
  setInterval(() => { try { clearExpiredDailyLimits({ trigger: 'schedule' }); } catch (e) { } }, 30000);
  setInterval(async () => {
    try { if (CFG.SWEEP_ENABLED && CFG.SWEEP_IDLE_RETRY) await retryOverdueSweeps({ trigger: 'idle-tick' }); }
    catch (e) { warnOnce('SYS', '[归集] 隔日补转出定时器异常: ' + formatError(e), 60000); }
  }, Math.max(10000, Number(CFG.SWEEP_RETRY_MS) || 60000));
  if (CFG.WALLET_RESERVE_COUNT > 0) {
    setInterval(() => { ensureReserveWallets('schedule', { quiet: true }).catch(() => { }); }, 300000);
  }
  if (CFG.WALLET_AUTO_DELETE) {
    const tickClean = async () => {
      try { await cleanupSafeWallets({ trigger: 'schedule' }); }
      catch (e) { warnOnce('SYS', '[钱包清理] 定时器异常: ' + formatError(e), 60000); }
    };
    const t0 = setTimeout(tickClean, Math.max(1000, Number(CFG.WALLET_CLEANUP_INITIAL_DELAY_MS) || 60000));
    if (t0 && typeof t0.unref === 'function') t0.unref();
    setInterval(tickClean, Math.max(5000, Number(CFG.WALLET_CLEANUP_MS) || 600000));
  }
  if (CFG.MINER_TRACK) {
    const t1 = setTimeout(() => { runMinerScanAll({ trigger: 'startup' }).catch(() => { }); }, 6000);
    if (t1 && typeof t1.unref === 'function') t1.unref();
    setInterval(() => { runMinerScanAll({ trigger: 'schedule' }).catch(() => { }); }, Math.max(10000, Number(CFG.MINER_SCAN_MS) || 900000));
  }
}

// ---- Gas 统计/告警 ----
function recordTxGas(inst, receipt, label) {
  if (!OPS.gas || !receipt || !V9OPS || typeof V9OPS.evaluateGasAlert !== 'function') return;
  try {
    const gasUsed = BigInt(receipt.gasUsed || 0);
    const price = BigInt(receipt.effectiveGasPrice !== undefined && receipt.effectiveGasPrice !== null ? receipt.effectiveGasPrice : (receipt.gasPrice !== undefined && receipt.gasPrice !== null ? receipt.gasPrice : 0n));
    if (gasUsed <= 0n) return;
    const entry = OPS.gas.record({ address: inst.address, gasUsed, effectiveGasPrice: price });
    saveGasStats();
    const alert = V9OPS.evaluateGasAlert({
      spentTodayWei: entry.walletDay.gasWei, dailyLimitWei: CFG.GAS_DAILY_ALERT_WEI,
      txGasWei: entry.txGasWei, prevAvgTxWei: entry.prevAvgTxWei, spikeFactor: CFG.GAS_SPIKE_FACTOR,
    });
    if (alert.alert) {
      warnOnce(inst.address, `[GAS-ALERT] 异常 gas 消耗(${alert.reasons.join(',')}): 本笔 ${ethers.formatEther(entry.txGasWei)} BNB, 今日该钱包累计 ${ethers.formatEther(entry.walletDay.gasWei)} BNB/${entry.walletDay.txCount} 笔; 日阈值=${CFG.GAS_DAILY_ALERT_WEI > 0n ? ethers.formatEther(CFG.GAS_DAILY_ALERT_WEI) + ' BNB' : '未设'}, 尖峰倍数=${CFG.GAS_SPIKE_FACTOR} | ${label || ''}`, 30000);
    }
  } catch (e) { /* 统计失败不影响业务 */ }
}

// ---- 节点静默失败: 标记/核验/对账 ----
function markNodeSilent(node, kind, detail, label) {
  if (!node) return;
  const id = node.url || node.name || 'node';
  try { if (OPS.silent) OPS.silent.report(id, kind, detail || ''); } catch (e) { }
  try { nodePool.cooldown(node, CFG.SILENT_FAIL_COOLDOWN_MS); } catch (e) { }
  try { markCooldown(id, CFG.SILENT_FAIL_COOLDOWN_MS); } catch (e) { }
  warnOnce('SYS', `[静默失败] 节点 ${String(id).replace('https://', '')} ${kind}: ${String(detail || '').slice(0, 140)} → 记失败/降权并冷却 ${Math.round(CFG.SILENT_FAIL_COOLDOWN_MS / 1000)}s, 切换备用节点 (${label || ''})`, 15000);
}

/** 关键字段读取与第二节点交叉核验（expectedRound/currentRound/todayRounds/enable/余额/allowance/风控等）。 */
function normReadValue(v) {
  if (v === null || v === undefined) return String(v);
  if (typeof v === 'bigint') return 'b:' + v.toString();
  if (typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') return typeof v + ':' + String(v);
  if (Array.isArray(v) || (typeof v === 'object' && typeof v.length === 'number')) return '[' + Array.from(v, normReadValue).join(',') + ']';
  if (typeof v === 'object') { try { return JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? 'b:' + x.toString() : x)); } catch (e) { return String(v); } }
  return String(v);
}
async function readConsensus(fn, label, preferred) {
  let usedNode = null;
  const primary = await mgr.rpc((p, node) => { usedNode = node || null; return fn(p, node); }, label, preferred);
  if (!CFG.SILENT_FAIL_DETECT || !V9OPS || !nodePool.enabled) return primary;
  const healthy = nodePool.nodes.filter(n => n.available && n !== usedNode);
  if (!healthy.length) return primary;
  const other = healthy[(OPS.rr = (OPS.rr + 1) % healthy.length)];
  let second;
  try { second = await mgr.rpc(p => fn(p, other), String(label) + ':crosscheck', other); } catch (e) { return primary; }
  if (normReadValue(primary) === normReadValue(second)) return primary;
  // 不一致: 用区块高度判定谁滞后。v1.13.0: 块高差 ≥2 才算真滞后 ——
  // 旧版只要 hA < hB(哪怕只差 1 块)就判"读取滞后静默失败"，而两次读取+两次高度读取之间存在时间差，
  // 恰好跨块(状态在块边界正常变化)时健康节点也会被误判静默失败并轮换 → 假阳性。
  try {
    const hA = usedNode ? Number(await withTimeout(usedNode.provider.getBlockNumber(), 5000, 'hA')) : NaN;
    const hB = await withTimeout(other.provider.getBlockNumber(), 5000, 'hB').then(Number);
    if (Number.isFinite(hA) && Number.isFinite(hB) && hB - hA >= 2) {
      markNodeSilent(usedNode, V9OPS.SILENT_KINDS.STATE_STALE, `${label} 与第二节点不一致且块高落后(${hA} < ${hB})`, label);
      await mgr.rotate();
      return second;
    }
    if (Number.isFinite(hA) && Number.isFinite(hB) && hA - hB >= 2) {
      markNodeSilent(other, V9OPS.SILENT_KINDS.STATE_STALE, `${label} 与主节点不一致且块高落后(${hB} < ${hA})`, label);
      return primary;
    }
  } catch (e) { /* 高度读不到 → 不归因 */ }
  // 块高相同/相差 1: 可能是状态刚在块边界变化 —— 主节点重读一次最新值再比对，一致则无需归因
  try {
    const again = await mgr.rpc(p => fn(p, usedNode), String(label) + ':recheck', usedNode);
    if (normReadValue(again) === normReadValue(second)) return second;
    if (normReadValue(again) !== normReadValue(primary)) return again;
  } catch (e) { /* 重读失败 → 走下方告知 */ }
  warnOnce('SYS', `[静默失败] ${label} 两节点读取不一致且块高相同，无法归因(不封禁、不采信单边): 主=${normReadValue(primary).slice(0, 60)} 次=${normReadValue(second).slice(0, 60)}`, 30000);
  return primary;
}

/** 发出后核验: 回执状态/块号 + 第二节点视角 + nonce 推进。 */
async function verifyTxOnChain(inst, txHash, receipt, nonce, usedNode) {
  if (!CFG.SILENT_FAIL_DETECT || !V9OPS || typeof V9OPS.verifyReceipt !== 'function') return { ok: true, receipt };
  const v = V9OPS.verifyReceipt(receipt, { expectedStatus: 1, expectTxHash: txHash });
  if (!v.ok) return { ok: false, kind: v.kind, detail: v.detail };
  const others = nodePool.enabled ? nodePool.nodes.filter(n => n.available && n !== usedNode) : [];
  if (others.length) {
    const other = others[(OPS.rr = (OPS.rr + 1) % others.length)];
    try {
      // v1.13.0: 第二节点视角要排除"正常的 1 块延迟"。
      // 旧逻辑: 第二节点回执为 null 且 latest nonce <= nonce → 直接判第二节点静默失败(RECEIPT_MISSING)并轮换；
      // 但刚确认的交易在其它节点晚 1 个块才可见是常态 → 健康节点被误判、被冷却，节点池越用越少。
      // 现在: 回执为 null 时重试(短暂等待)；只有第二节点块高【已越过】该交易所在区块(≥ blk+1)且仍无回执、nonce 未推进，才算证据。
      const blk = Number(receipt && receipt.blockNumber || 0);
      let r2 = null, latest = 0, hB = NaN;
      for (let k = 0; k < 4; k++) {
        // 注意: 用原始 p.send 绕过 ethers v6 的 250ms 同请求缓存(#performCache)，否则刚广播后的 nonce 读可能拿到旧值
        r2 = await mgr.rpc(p => p.send('eth_getTransactionReceipt', [txHash]), 'verify-receipt', other);
        if (r2) break;
        latest = Number(await mgr.rpc(p => p.send('eth_getTransactionCount', [inst.address, 'latest']), 'verify-nonce', other));
        if (latest > Number(nonce)) break;
        try { hB = Number(await mgr.rpc(p => p.send('eth_blockNumber', []), 'verify-height', other)); } catch (e) { hB = NaN; }
        if (Number.isFinite(hB) && blk > 0 && hB >= blk + 1 && k >= 1) break;   // 已越过该块(且重试过一次)仍隐藏 → 判定
        await sleep(350);
      }
      if (r2) {
        const v2 = V9OPS.verifyReceipt(r2, { expectedStatus: 1, expectTxHash: txHash });
        if (!v2.ok) return { ok: false, kind: v2.kind, detail: '第二节点回执异常: ' + v2.detail, node: other };
      } else if (!(latest > Number(nonce))) {
        if (Number.isFinite(hB) && blk > 0 && hB < blk + 1) {
          // 第二节点尚未追到该区块 → 属正常延迟，不归因、不轮换
        } else {
          return { ok: false, kind: V9OPS.SILENT_KINDS.RECEIPT_MISSING, detail: '第二节点已越过交易区块仍无回执且 nonce 未推进', node: other };
        }
      }
    } catch (e) { /* 第二节点读失败: 不据此定罪 */ }
  }
  try {
    const latest = Number(await mgr.rpc(p => p.send('eth_getTransactionCount', [inst.address, 'latest']), 'verify-nonce'));
    if (!(latest > Number(nonce))) return { ok: false, kind: V9OPS.SILENT_KINDS.NONCE_NOT_ADVANCED, detail: `latest nonce=${latest} <= ${nonce}` };
  } catch (e) { /* 读失败 → 不阻断 */ }
  return { ok: true, receipt };
}

/** 超时/可疑后按 txHash + pending/latest nonce 对账（决定 confirmed/reverted/pending/dropped/unknown）。 */
async function reconcileAfterConfirmTimeout(inst, txHash, nonce) {
  try {
    return await V9OPS.reconcilePendingTx({
      txHash, nonce,
      getReceipt: (h) => mgr.rpc(p => p.send('eth_getTransactionReceipt', [h])),
      getTransaction: (h) => mgr.rpc(p => p.send('eth_getTransactionByHash', [h])),
      getLatestNonce: () => mgr.rpc(p => p.send('eth_getTransactionCount', [inst.address, 'latest'])).then(Number),
      getPendingNonce: () => mgr.rpc(p => p.send('eth_getTransactionCount', [inst.address, 'pending'])).then(Number),
    });
  } catch (e) { return { status: 'unknown', detail: String(e && e.message || e) }; }
}

/** 轮换后把 opt.contract 刷新为 inst 上绑定的新合约对象（避免重试仍打已冷却的旧节点）。 */
function refreshOptContract(inst, opt) {
  if (!opt || opt.native || !opt.contract || !opt.contract.target) return opt;
  const t = String(opt.contract.target).toLowerCase();
  for (const k of ['queue', 'usdt', 'fstarQueue', 'ftsToken', 'miner', 'mining', 'legacyMining']) {
    const c = inst[k];
    if (c && c.target && String(c.target).toLowerCase() === t) return Object.assign({}, opt, { contract: c });
  }
  return opt;
}

function bind(inst, provider, node) {
  // 多节点分层: 账号专属节点用于写交易(wallet/contract)；单节点模式退回主节点
  if (node) inst.node = node;
  inst.provider = provider;
  inst.wallet = new ethers.Wallet(inst.pk, provider);
  inst.queue = new ethers.Contract(CFG.QUEUE_ADDR, QUEUE_ABI, inst.wallet);
  inst.usdt = new ethers.Contract(CFG.USDT_ADDR, USDT_ABI, inst.wallet);
  inst.fstarQueue = new ethers.Contract(CFG.FSTAR_QUEUE_ADDR, FSTAR_QUEUE_ABI, inst.wallet);
  inst.ftsToken = new ethers.Contract(CFG.FSTAR_FTS_ADDR, FSTAR_ERC20_ABI, inst.wallet);
  inst.miner = new ethers.Contract(CFG.MINER_QUEUE_ADDR, QUEUE_ABI, inst.wallet);
  inst.mining = new ethers.Contract(CFG.MINING_VAULT_ADDR, MINING_V8_ABI, inst.wallet);
  inst.legacyMining = new ethers.Contract(CFG.LEGACY_MINING_ADDR, MINING_LEGACY_ABI, inst.wallet);
}

// ---------------- 推荐人解析(v1.11.0 对齐官网 uC()) ----------------
// 官网解析顺序: ① V9 队列 referrerOfV2；② 官方绑定 API /api/game-stats/bindings/user/<地址>；
// ③ 调用方给的兜底推荐人。FStar 门户用 referralAdapter.referrerOf 读同一份链上关系，这里作为链上第二来源。
// 之前脚本只读 ①: 在官网用签名绑定过(V2 绑定)、但链上还没写入的账号会被误判成"无推荐人"。
function _nonZeroAddr(r) {
  const s = String(r || '');
  return (/^0x[a-fA-F0-9]{40}$/.test(s) && s.toLowerCase() !== ZERO_ADDR) ? s : '';
}
async function fetchBindingReferrer(addr) {
  try {
    const url = SITE_ORIGIN + '/api/game-stats/bindings/user/' + encodeURIComponent(addr);
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) { } }, 12000);
    try {
      const res = await fetch(url, { signal: ctrl.signal, headers: { accept: 'application/json', 'user-agent': SITE_FETCH_UA, 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8' } });
      if (!res.ok) return '';
      const d = await res.json();
      if (d && d.bound && typeof d.referrer === 'string' && /^0x[a-fA-F0-9]{40}$/.test(d.referrer) && d.referrer.toLowerCase() !== addr.toLowerCase()) return d.referrer;
    } finally { clearTimeout(timer); }
  } catch (e) { }
  return '';
}
async function detectReferrerViaRpc(addr, rpcCall) {
  try { const r = _nonZeroAddr(await rpcCall(p => queueOf(p).referrerOfV2(addr))); if (r) return r; } catch (e) { }
  try { const r = _nonZeroAddr(await rpcCall(p => referralAdapterOf(p).referrerOf(addr))); if (r) return r; } catch (e) { }
  return '';
}
// 链上(V9 referrerOfV2 → FStar referralAdapter) → 官网绑定 API；找不到返回 ''。
async function detectReferrerFor(addr, opts = {}) {
  if (!/^0x[a-fA-F0-9]{40}$/.test(String(addr || ''))) return '';
  let r = '';
  if (typeof opts.rpcCall === 'function') {
    r = await detectReferrerViaRpc(addr, opts.rpcCall);
  } else {
    // 向导/管理命令模式: 临时建轻量 provider 依次尝试前几个节点(与运行期节点池同一份 HTTP_POOL)
    const urls = (CFG.HTTP_POOL || []).slice(0, 4);
    for (const u of urls) {
      let p = null;
      try {
        p = opts.ProviderClass ? new opts.ProviderClass(u, CFG.CHAIN_ID, { staticNetwork: true }) : new ethers.JsonRpcProvider(u, CFG.CHAIN_ID, { staticNetwork: true });
        r = await withTimeout(detectReferrerViaRpc(addr, fn => fn(p)), 9000, 'referrer');
      } catch (e) { r = ''; }
      try { if (p && typeof p.destroy === 'function') p.destroy(); } catch (e) { }
      if (r) break;
    }
  }
  if (r) return r;
  return await fetchBindingReferrer(addr);
}
// 推荐人解析: 配置里没填/填 0 时，自动识别已绑定的推荐人(链上 → 官网绑定 API)
async function resolveReferrer(inst) {
  if (inst.referrer && inst.referrer.toLowerCase() !== ZERO_ADDR) return inst.referrer;
  try {
    const r = await detectReferrerFor(inst.address, { rpcCall: fn => mgr.rpc(fn, '推荐人', inst.node) });
    if (r && r.toLowerCase() !== ZERO_ADDR) {
      inst.referrer = r;
      info(inst.address, `推荐人自动识别成功: ${r}（来自链上/官网绑定关系）`);
      return r;
    }
  } catch (e) {
    warnOnce(inst.address, '推荐人自动识别失败(不影响入场): ' + formatError(e).slice(0, 100), 300000);
  }
  inst.referrer = ZERO_ADDR;
  return ZERO_ADDR;
}
mgr.onRotate(p => {
  // 分层模式: 账号已有专属节点，不随主节点轮换整体改绑(否则分层失效)。
  // 只有账号专属节点被冷却/失效时，才重新分配到当前最健康节点。
  if (nodePool.enabled) {
    for (const i of instances) {
      if (!i.node || !i.node.available) {
        const n = nodePool.pick(null);
        bind(i, n.provider, n);
      }
    }
  } else {
    instances.forEach(i => bind(i, p));
  }
});

// ---------------- WebSocket 可用性 ----------------
function ensureWebSocket() {
  // Node 22+ 自带 WebSocket(undici 实现)，但它只有 addEventListener，没有 .on()，
  // 而 ethers 的 WebSocketProvider 依赖 .on('block') -> 会抛 "provider.websocket.on is not a function"。
  // 所以优先注入 ws 模块(有完整 EventEmitter 接口)，失败才退回内置实现。
  try {
    const wsmod = require('ws');
    const WS = wsmod.WebSocket || wsmod;
    if (WS && WS.prototype && typeof WS.prototype.on === 'function') {
      if (globalThis.WebSocket !== WS) {
        globalThis.WebSocket = WS;
        info('SYS', '已注入 ws 模块作为 WebSocket 实现(兼容 ethers)');
      }
      return true;
    }
  } catch (e) { /* 没有 ws 就继续往下走 */ }
  if (typeof globalThis.WebSocket !== 'undefined') {
    warnOnce('SYS', '当前 WebSocket 实现可能不兼容 ethers(缺少 .on)，建议 npm install ws；已用 HTTP 轮询兜底', 300000);
    return true;
  }
  warn('SYS', 'WebSocket 不可用(缺少 ws)，将使用 HTTP 轮询模式兜底。修复: npm install ws');
  return false;
}

// ---------------- 区块流: WS 优先 + 轮询兜底 ----------------
class BlockStream {
  constructor() {
    this.wsOk = false;
    this.wsIndex = 0;
    this.wsBackoff = 3000;
    // 初始化为"现在"，否则首次 watchdog 检查时会把 Date.now()-0 打印成
    // "已 17 亿秒未收到新块"这种吓人的假告警
    this.lastBlockAt = Date.now();
    this.lastHeight = 0;
    this.wsProvider = null;
    this.stopped = false;
    this.ticking = false;
    this.dupSkipped = 0;
    this.tickCount = 0;
    // 去重改用"区块号"，不再用 800ms 时间窗(BSC 出块已降到 0.75s，时间窗会丢块)
    this.seenBlocks = new Set();
    this.blockRetry = new Map();   // 块号 -> 状态读取失败次数
    this.pendingBlocks = [];      // 上一轮没查完时挂起，查完立刻补跑
    this.isReconnecting = false;  // 防止同时连出多条 WebSocket(幽灵连接)
    this.connecting = false;
    this.wsErrAt = 0;
    this.pollFailStreak = 0;
  }
  start() {
    if (ensureWebSocket()) this.connectWs(); else warn('SYS', 'WS 不可用，直接进入轮询模式');
    this.startPolling();
    this.startWatchdog();
  }
  connectWs() {
    if (this.stopped) return;
    // 幽灵连接防护: 同一时刻只允许一条连接流程在跑。
    // 断线时 open/close/error 可能连续触发，无锁会同时开出四五条 WS 挤爆手机网络。
    if (this.connecting) { this.dupSkipped++; return; }
    const url = CFG.WSS_POOL[this.wsIndex % CFG.WSS_POOL.length];
    if (!url) return;
    this.connecting = true;
    let opened = false;
    let provider = null;
    const guard = setTimeout(() => {
      if (!opened) {
        warn('SYS', `WS 连接超时: ${url} -> 换下一个节点`);
        this.connecting = false;
        try { provider && provider.destroy && provider.destroy(); } catch (e) { }
        this.scheduleReconnect();
      }
    }, 12000);
    try {
      provider = new ethers.WebSocketProvider(url, CFG.CHAIN_ID, { staticNetwork: true });
      this.wsProvider = provider;
      provider.websocket.on('open', () => {
        opened = true; clearTimeout(guard);
        this.connecting = false;
        this.wsOk = true; this.wsBackoff = 3000;
        ok('SYS', `WebSocket 已连接: ${url}`);
      });
      provider.websocket.on('close', () => {
        clearTimeout(guard);
        this.connecting = false;
        this.wsOk = false;
        warnOnce('SYS', 'WebSocket 断开，准备重连', 30000);
        this.scheduleReconnect();
      });
      provider.websocket.on('error', (e) => {
        clearTimeout(guard);
        this.connecting = false;
        const m = (e && (e.message || e.type)) || 'unknown';
        warnOnce('SYS', `WebSocket 错误(${url}): ${m}`, 30000);
      });
      // ethers v6 的 JsonRpcApiProvider 会在内部请求失败时 emit('error')。
      // EventEmitter 上如果没有 'error' 监听者，Node 会直接抛 ERR_UNHANDLED_ERROR，
      // 之前只监听了底层 socket 的 error，provider 层的没监听 -> 变成"未捕获异常"。
      provider.on('error', (e) => {
        this.wsErrAt = Date.now();
        this.wsOk = false;
        warnOnce('SYS', `WS provider 异常(将触发重连): ${(e && (e.shortMessage || e.message)) || e}`, 15000);
        this.scheduleReconnect();
      });
      provider.on('block', (bn) => { this.lastBlockAt = Date.now(); this.lastHeight = bn; this.tick(bn, 'ws'); });
    } catch (e) {
      clearTimeout(guard);
      this.connecting = false;
      err('SYS', `WebSocket 初始化失败: ${formatError(e)}`);
      this.scheduleReconnect();
    }
  }
  scheduleReconnect() {
    if (this.stopped) return;
    // 已经在重连流程中就不再排新的，避免重连风暴
    if (this.isReconnecting) return;
    this.isReconnecting = true;
    this.connecting = false;
    try { this.wsProvider && this.wsProvider.destroy && this.wsProvider.destroy(); } catch (e) { }
    this.wsOk = false;
    this.wsIndex++;
    const wait = Math.min(this.wsBackoff, 30000);
    this.wsBackoff = Math.min(this.wsBackoff * 2, 30000);
    info('SYS', `${Math.round(wait / 1000)} 秒后重连 WebSocket (第 ${this.wsIndex} 次)`);
    setTimeout(() => {
      this.isReconnecting = false;
      this.connectWs();
    }, wait);
  }
  startPolling() {
    const loop = async () => {
      while (!this.stopped) {
        try {
          const h = await mgr.rpc(p => withTimeout(p.getBlockNumber(), 8000, 'poll'));
          this.pollFailStreak = 0;
          // 块号变了就交给 tick，去重在 tick 里按块号做(不再靠时间窗判断)
          if (h > this.lastHeight) {
            this.lastHeight = h;
            this.lastBlockAt = Date.now();
            this.tick(h, 'poll');
          }
        } catch (e) {
          this.pollFailStreak++;
          // 连续失败就换节点并放慢轮询，避免 DNS 掉线时每 1.5s 刷一条错误
          if (this.pollFailStreak >= 2) await mgr.rotate();
          const backoff = Math.min(1000 * this.pollFailStreak, 15000);
          errOnce('SYS', '轮询获取区块失败: ' + formatError(e), 60000);
          await sleep(backoff);
        }
        await sleep(CFG.POLL_INTERVAL_MS);
      }
    };
    loop().catch(e => warnOnce('SYS', '轮询循环异常: ' + formatError(e), 60000));
  }
  startWatchdog() {
    setInterval(() => {
      if (this.stopped) return;
      if (Date.now() - this.lastBlockAt > CFG.WS_STALE_MS) {
        warnOnce('SYS', `已 ${Math.round((Date.now() - this.lastBlockAt) / 1000)}s 未收到新块，轮询兜底中` + (this.wsOk ? '，重置 WS' : ''), 30000);
        if (this.wsOk) { this.scheduleReconnect(); }
      }
    }, 10000);
  }
  // 出块处理: 按"区块号"去重 + 忙时挂起补跑
  // 旧实现用 800ms 时间窗去重，BSC 出块已降到 ~0.75s，会直接丢掉约一半的区块；
  // 而且上一轮没查完时新块被直接丢弃。现在改成：没查过的块号排队，查完立刻补跑。
  tick(height, src) {
    const h = Number(height);
    if (!Number.isFinite(h)) return;
    if (this.seenBlocks.has(h)) { this.dupSkipped++; return; }  // 同一个块只处理一次(WS/轮询双通道去重)
    this.seenBlocks.add(h);
    // 控制缓存体积
    if (this.seenBlocks.size > 500) this.seenBlocks = new Set([...this.seenBlocks].slice(-200));

    this.pendingBlocks.push(h);
    if (this.pendingBlocks.length > 50) this.pendingBlocks.splice(0, this.pendingBlocks.length - 50);

    if (this.ticking) return;  // 正在处理，新块排队等下一轮自动补跑
    this.runQueue().catch(e => warnOnce('SYS', '区块处理队列异常: ' + formatError(e), 30000));
  }

  async runQueue() {
    if (this.ticking) return;
    this.ticking = true;
    try {
      while (this.pendingBlocks.length && !this.stopped) {
        // 关键: 只按"最新块号"处理一次，而不是把排队的每个块都完整查一遍。
        // 旧写法逐块处理，每块要 3 房间 × 2 个串行 RTT(≈1s)，再加账号错峰 await 睡眠，
        // 而 BSC 0.75s 出一块 -> 队列永远追不上，实际退化成 2s 一次的状态轮询，
        // 抢单窗口早就过去了(而且每轮 height 都不同，共享缓存完全不命中)。
        const h = Math.max(...this.pendingBlocks);
        this.pendingBlocks.length = 0;
        this.tickCount++;
        let rooms;
        let fstarRooms = null;
        try {
          [rooms, fstarRooms] = await Promise.all([
            getSharedState(h),
            CFG.FSTAR_ENABLED
              ? getFStarSharedState(h).catch(e => { warnOnce('SYS', '读取 FStar 状态失败(不影响 V9): ' + formatError(e).slice(0, 120), 30000); return null; })
              : Promise.resolve(null)
          ]);
        } catch (e) {
          // 关键: 不能把失败当成"这个块处理过了"。tick 里已经 seenBlocks.add(h)，
          // 如果这里直接 continue，WS 和轮询再送同一个块号都会被去重掉，
          // 这个块的抢单窗口就永久丢了。这里退回 seenBlocks 并重排，最多重试 3 次。
          const tries = (this.blockRetry.get(h) || 0) + 1;
          this.blockRetry.set(h, tries);
          if (this.blockRetry.size > 200) {
            // 按块号淘汰(块号单调递增)。不能按插入顺序删 —— 那可能把还在重试中的块
            // 删掉，计数归零后又白送 3 次机会，极端情况下会无限重试
            for (const k of this.blockRetry.keys()) { if (k < h - 200) this.blockRetry.delete(k); }
          }
          if (tries <= 3 && !this.stopped) {
            this.seenBlocks.delete(h);           // 允许同块号再次进入
            this.pendingBlocks.push(h);
            warnOnce('SYS', `读取区块 ${h} 状态失败(第 ${tries} 次)，稍后重试: ${formatError(e).slice(0, 120)}`, 20000);
            await sleep(300 * tries);
          } else {
            errOnce('SYS', `区块 ${h} 连续 ${tries} 次读取失败，放弃该块: ${formatError(e)}`, 30000);
          }
          continue;
        }
        // 账号错峰用 setTimeout，不要 await sleep —— 否则 10 个账号光"睡觉"就 1.2s，
        // 把出块队列直接堵死
        let idx = 0;
        for (const inst of instances) {
          if (!inst || inst.busy) continue;
          if (!inst.canPlay || inst.quarantined || inst.swept) continue;   // 资金账户(列表账号)/已归集待注资/已隔离：不参与入场
          const delay = Math.min(idx * CFG.ACCOUNT_STAGGER_MS, 300);
          idx++;
          const fire = () => snipeWithState(inst, rooms, fstarRooms).catch(e => err(inst.address, '抢单异常: ' + formatError(e)));
          if (delay > 0) setTimeout(fire, delay); else fire();
        }
      }
    } finally {
      this.ticking = false;
      // 收尾时又来新块则再跑一轮，避免遗漏
      if (this.pendingBlocks.length && !this.stopped) this.runQueue().catch(e => warnOnce('SYS', '区块处理队列异常: ' + formatError(e), 30000));
    }
  }
}

// ---------------- 房间标签 ----------------
// 0=10U 1=50U 2=100U(旧房)；v1.13.0 官网新增 3=10U 主房(200席·4中奖)。若链上票价与预设不符，直接显示真实票价
const ROOM_NAMES = { 0: '10U', 1: '50U', 2: '100U', 3: '10U' };
function roomLabel(room, ticketPrice) {
  const preset = ROOM_NAMES[room];
  if (ticketPrice === null || ticketPrice === undefined) return `房间${room}${preset ? '(' + preset + ')' : ''}`;
  const p = Number(ethers.formatUnits(ticketPrice, 18));
  if (!Number.isFinite(p)) return `房间${room}${preset ? '(' + preset + ')' : ''}`;
  return preset && preset !== String(p) + 'U' ? `房间${room}(链上票价${p}U,预设${preset})` : `房间${room}(${p}U)`;
}

// ---------------- 资金与授权 ----------------
// ---------------- 灵活资金决策(多账号互匀 gas / 凑 USDT) ----------------
// 仅在 CFG.FLEX_ENABLED=true 时生效；关闭(默认)时立即返回，行为与现状完全一致。
// 语义限制: 退款/空投只能由资格地址自己领(claim 退给 msg.sender)，脚本无法代领，
// 因此"匀开/凑单"在这里实现为【从富余账号向本账号做真实链上转账】补 gas 或 USDT，
// 转账本身的 gas 由 donor 承担。默认关闭，不开启不产生任何额外请求或交易。
// FLEX 并发安全: 多账号可能同时向同一 donor 要钱，导致 donor 余额被重复计算而超支。
// 用"预留"表记录正在转账中的金额，pickFlexDonor 计算可用余额时扣掉这部分。
const flexReserved = new Map();   // address(lower) -> BigInt
function flexReserve(addr, wei) { const k = addr.toLowerCase(); flexReserved.set(k, (flexReserved.get(k) || 0n) + wei); }
function flexRelease(addr, wei) { const k = addr.toLowerCase(); const v = (flexReserved.get(k) || 0n) - wei; if (v > 0n) flexReserved.set(k, v); else flexReserved.delete(k); }

// 找 donor: 返回 {inst, slack}。slack 已扣除 keep 保留额、本次缺口、以及正在转账中的预留额。
// 严格判断 slack >= shortWei，避免"选了个余额不够的 donor"导致转账失败还白烧 gas。
async function pickFlexDonor(inst, asset, shortWei) {
  const keep = asset === 'bnb'
    ? ethers.parseEther(String(CFG.FLEX_DONOR_KEEP_BNB))
    : asset === 'fts'
      ? ethers.parseUnits(String(CFG.FLEX_DONOR_KEEP_FTS || 0), 18)
      : ethers.parseUnits(String(CFG.FLEX_DONOR_KEEP_USDT), 18);
  let best = null, bestSlack = 0n;
  for (const d of (typeof instances !== 'undefined' ? instances : [])) {
    if (!d || String(d.address).toLowerCase() === String(inst.address).toLowerCase()) continue;
    try {
      const bal = asset === 'bnb'
        ? await mgr.rpc(p => p.getBalance(d.address), null, d.node)
        : asset === 'fts'
          ? await mgr.rpc(p => ftsTokenOf(p).balanceOf(d.address), null, d.node)
          : await mgr.rpc(p => usdtOf(p).balanceOf(d.address), null, d.node);
      const reserved = flexReserved.get(String(d.address).toLowerCase()) || 0n;
      // 可用 = 余额 - 保留额 - 已预留 - 本次缺口(保证 donor 自己还留得下 keep)
      const slack = bal - keep - reserved;
      // 关键: 必须够本次缺口，否则选了也转不出来
      if (slack >= shortWei && slack > bestSlack) { best = d; bestSlack = slack; }
    } catch (e) { /* 该 donor 读失败，跳过 */ }
  }
  return best ? { inst: best, slack: bestSlack } : null;
}
// 转 BNB: 必须显式带 nonce(和 inst.nonce 体系一致)，否则 ethers 自己读可能撞号
async function flexSendNative(fromInst, to, amtWei) {
  const release = await fromInst.mutex.acquire();
  try {
    const fee = await buildFeeParams(1);
    const nonce = fromInst.nonce !== null
      ? fromInst.nonce
      : await mgr.rpc(p => p.getTransactionCount(fromInst.address, 'pending'));
    const tx = await withTimeout(fromInst.wallet.sendTransaction({ to, value: amtWei, nonce, gasLimit: 21000n, ...fee.tx }), 30000, 'flex-bnb');
    fromInst.nonce = nonce + 1;   // 立刻推进本地 nonce，避免后续交易撞号
    info(fromInst.address, `[灵活决策] 转 BNB 给 ${to} 已广播 ${tx.hash} (nonce=${nonce})`);
    try { await withTimeout(tx.wait(1, CFG.TX_WAIT_MS), CFG.TX_WAIT_MS + 10000, 'flex-bnb-wait'); } catch (e) { }
    return true;
  } catch (e) { warnOnce(fromInst.address, `[灵活决策] 转 BNB 失败: ${formatError(e)}`, 60000); fromInst.nonce = null; return false; }
  finally { release(); }
}
// 节流: 同一账号对同一资产(USDT/BNB) 30 秒内只尝试一次凑钱，避免每轮扫全部 donor + 反复转账。
// 也防止"两个账号互相都缺、互相转来转去"的抖动(转完仍不足时至少等 30s 再试)。
const flexLastTry = new Map();   // key = addr:asset -> ts
function flexThrottled(inst, asset) {
  const k = inst.address + ':' + asset;
  const now = Date.now();
  if (now - (flexLastTry.get(k) || 0) < 30000) return true;
  flexLastTry.set(k, now);
  if (flexLastTry.size > 2000) { const t = now - 300000; for (const [kk, vv] of flexLastTry) if (vv < t) flexLastTry.delete(kk); }
  return false;
}
async function tryFlexTopUp(inst, needUsdtWei, needGasWei, needFtsWei = 0n) {
  if (!CFG.FLEX_ENABLED || DRY_RUN) return;
  const needGas = needGasWei || 0n;
  const needUsdt = needUsdtWei || 0n;
  const needFts = needFtsWei || 0n;
  // 三个方向分别节流: 缺 USDT / 缺 BNB / 缺 FTS 是独立事件
  const allowGas = CFG.FLEX_GAS_POOLING && needGas > 0n && !flexThrottled(inst, 'bnb');
  const allowUsdt = CFG.FLEX_FUND_AGGREGATION && needUsdt > 0n && !flexThrottled(inst, 'usdt');
  const allowFts = CFG.FLEX_FUND_AGGREGATION && needFts > 0n && !flexThrottled(inst, 'fts');
  if (!allowGas && !allowUsdt && !allowFts) return;
  let bnbBal = 0n, usdtBal = 0n, ftsBal = 0n;
  try {
    [bnbBal, usdtBal, ftsBal] = await Promise.all([
      mgr.rpc(p => p.getBalance(inst.address), null, inst.node),
      needUsdt > 0n ? mgr.rpc(p => usdtOf(p).balanceOf(inst.address), null, inst.node) : Promise.resolve(0n),
      needFts > 0n ? mgr.rpc(p => ftsTokenOf(p).balanceOf(inst.address), null, inst.node) : Promise.resolve(0n)
    ]);
  } catch (e) { return; }
  // 1) gas 匀开: 本账号 BNB 不足以发交易 -> 找 BNB 富余的 donor 转入差额
  if (allowGas && bnbBal < needGas) {
    const short = needGas - bnbBal;
    // 转账本身也要 gas: 多要 20% 覆盖 donor 的手续费波动，但不超过 donor 可用额度
    const want = short + short / 5n;
    const donor = await pickFlexDonor(inst, 'bnb', want);
    if (donor) {
      flexReserve(donor.inst.address, want);
      info(inst.address, `[灵活决策] BNB 不足(${ethers.formatEther(bnbBal)})，从 ${donor.inst.address} 匀 ${ethers.formatEther(want)} 作 gas`);
      const okSend = await flexSendNative(donor.inst, inst.address, want);
      flexRelease(donor.inst.address, want);
      if (okSend) {
        // 验证到账: 转完重读，没到账就明确报错(不静默继续)
        try {
          const after = await mgr.rpc(p => p.getBalance(inst.address), null, inst.node);
          if (after <= bnbBal) warnOnce(inst.address, `[灵活决策] BNB 转账后余额未增加(可能还在确认)，本轮继续但下轮会重试`, 60000);
          else inst.bnbCache = { at: Date.now(), v: after };
        } catch (e) { }
      }
    } else warnOnce(inst.address, `[灵活决策] 需匀 ${ethers.formatEther(short)} BNB 但无账号有足够富余(已扣保留额/在途预留)`, 120000);
  }
  // 2) USDT 凑单: 本账号 USDT 单独不够、但存在富余 donor -> 转入差额
  if (allowUsdt && usdtBal < needUsdt) {
    const short = needUsdt - usdtBal;
    const donor = await pickFlexDonor(inst, 'usdt', short);
    if (donor) {
      flexReserve(donor.inst.address, short);
      info(inst.address, `[灵活决策] USDT 不足(${ethers.formatUnits(usdtBal, 18)}U)，从 ${donor.inst.address} 凑 ${ethers.formatUnits(short, 18)}U`);
      const okSend = await sendTx(donor.inst, { label: `[灵活决策] 转 USDT 给 ${inst.address}`, contract: donor.inst.usdt, method: 'transfer', args: [inst.address, short] });
      flexRelease(donor.inst.address, short);
      if (!okSend) warnOnce(inst.address, '[灵活决策] USDT 转账广播失败，本轮可能仍不足，下轮重试', 60000);
    } else warnOnce(inst.address, '[灵活决策] 需凑 USDT 但无单账号富余可匀出(或均不足)', 120000);
  }
  // 3) v1.11.0 FTS 凑单(子币 FStar 门票): 打子币缺 FTS 时同样从富余账号转入差额
  if (allowFts && ftsBal < needFts) {
    const short = needFts - ftsBal;
    const donor = await pickFlexDonor(inst, 'fts', short);
    if (donor) {
      flexReserve(donor.inst.address, short);
      info(inst.address, `[灵活决策] FTS 不足(${ethers.formatUnits(ftsBal, 18)})，从 ${donor.inst.address} 凑 ${ethers.formatUnits(short, 18)} FTS`);
      const okSend = await sendTx(donor.inst, { label: `[灵活决策] 转 FTS 给 ${inst.address}`, contract: donor.inst.ftsToken, method: 'transfer', args: [inst.address, short] });
      flexRelease(donor.inst.address, short);
      if (!okSend) warnOnce(inst.address, '[灵活决策] FTS 转账广播失败，本轮可能仍不足，下轮重试', 60000);
    } else warnOnce(inst.address, '[灵活决策] 需凑 FTS 但无单账号富余可匀出(或均不足)', 120000);
  }
}

// v1.7.1: 授权额度计算（纯函数，便于回归测试）。
// 返回 { target: BigInt, note: string }；余额不足一轮票价时返回 null，避免发起无意义授权。
// 硬规则: 0 不再等于"全部余额"；额度同时受场数上限与 U 数上限约束；绝不 MaxUint256。
function computeApproveTarget(ticketPrice, bal, cfg, parseUnits) {
  const note = [];
  const maxRounds = Math.min(20, Math.max(1, Math.floor(Number(cfg.APPROVE_MAX_ROUNDS) || 3)));
  const maxUsdRaw = Number(cfg.APPROVE_MAX_USD);
  const maxUsd = Number.isFinite(maxUsdRaw) && maxUsdRaw > 0 && maxUsdRaw < 1e21 ? maxUsdRaw : 100;
  const capByUsd = parseUnits(String(maxUsd), 18);
  const capByRounds = ticketPrice * BigInt(maxRounds);
  // 按模式分别设上限：按场数最多 maxRounds 场，按 U 数最多 maxUsd U。
  let target, cap;
  if (cfg.APPROVE_USD === null || cfg.APPROVE_USD === undefined) {
    cap = capByRounds;
    const want = Math.max(1, Math.floor(Number(cfg.APPROVE_ROUNDS) || 1));
    const rounds = Math.min(maxRounds, want);
    if (rounds !== want) note.push(`授权场数已收敛到上限 ${maxRounds} 场`);
    target = ticketPrice * BigInt(rounds);
  } else if (Number(cfg.APPROVE_USD) === 0) {
    // v1.7.0 把 0 解释成"全部余额"，与项目自己的安全承诺冲突；1.7.1 起一律回落到一轮票价。
    cap = ticketPrice;
    note.push('APPROVE_USD=0（全部余额）已废弃，按 1 场票价授权');
    target = ticketPrice;
  } else {
    cap = capByUsd;
    try { target = parseUnits(String(cfg.APPROVE_USD), 18); }
    catch (e) { note.push('APPROVE_USD 解析失败，按 1 场票价授权'); target = ticketPrice; }
  }
  if (!(target > 0n)) { target = ticketPrice; }
  if (target > cap) { note.push(`授权额已压到上限 ${maxUsd}U / ${maxRounds} 场`); target = cap; }
  if (bal < ticketPrice) return null;          // 余额不够入场：不发注定无意义的 approve
  if (target > bal) target = bal;
  if (!(target > 0n)) return null;
  return { target, note: note.join('；') };
}

// v1.11.0: 授权计划(纯函数，便于测试)。
//   infinite(默认): MaxUint256 无限授权 —— 一次授权尽可能多、长期有效
//   webpage       : 跟随官网页面 —— V9 授权恰好 1 场票价；FStar 官网默认档位(FSTAR_APPROVE_WEB_ROUNDS=10 场)票价
//   rounds / usd  : 旧版有限额度（兼容保留，受 APPROVE_MAX_* 上限约束）
const MAX_UINT256 = (1n << 256n) - 1n;
function computeApprovePlan(opts) {
  const cfg = (opts && opts.cfg) || {};
  const ticket = BigInt(opts.ticketPrice);
  const mode = String(opts.mode || 'infinite').toLowerCase();
  if (mode === 'infinite') return { target: MAX_UINT256, infinite: true, note: '无限授权 MaxUint256(一次授权长期可用)' };
  if (mode === 'webpage') {
    if (opts.isFstar) {
      const rounds = Math.max(1, Math.floor(Number(cfg.FSTAR_APPROVE_WEB_ROUNDS) || 10));
      return { target: ticket * BigInt(rounds), infinite: false, note: `按官网页面默认档位: ${rounds} 场票价` };
    }
    return { target: ticket, infinite: false, note: '按官网页面: 恰好 1 场票价' };
  }
  const legacy = computeApproveTarget(ticket, BigInt(opts.bal), cfg, opts.parseUnits);
  if (!legacy) return null;
  return { target: legacy.target, infinite: false, note: legacy.note };
}
function approveLabelFor(label, target) {
  return target === MAX_UINT256 ? `${label} 授权 无限(MaxUint256)` : `${label} 授权 ${ethers.formatUnits(target, 18)}`;
}
// 统一入场授权(V9 的 USDT 与 FStar 的 FTS 共用):
//   1) 默认发无限授权；若代币/合约明确拒绝(预检 revert 等硬拒绝)，自动回落到官网页面金额重试；
//   2) 若代币要求"非零授权先清零才能改额度"(类以太坊 USDT)，预检失败且当前授权>0 时先 approve(0) 再重试。
async function approveEntryAllowance(inst, opts) {
  const { tag, label, tokenContract, spender, ticketPrice, bal, need } = opts;
  let allowance = BigInt(opts.allowance || 0n);
  const mode = String(CFG.APPROVE_MODE || 'infinite').toLowerCase();
  const chain = mode === 'infinite' ? ['infinite', 'webpage'] : [mode];
  for (let i = 0; i < chain.length; i++) {
    const m = chain[i];
    let plan;
    try { plan = computeApprovePlan({ mode: m, ticketPrice, bal, cfg: CFG, isFstar: !!opts.isFstar, parseUnits: ethers.parseUnits }); }
    catch (e) { err(inst.address, `[${tag}] 计算授权额度失败，本轮放弃入场: ${formatError(e)}`); return false; }
    if (!plan) {
      warnOnce(inst.address, `[${tag}] ${label} 余额 ${ethers.formatUnits(bal, 18)} < 本轮票价 ${ethers.formatUnits(need, 18)}，不发起无意义授权，跳过本轮`, 60000);
      return false;
    }
    const target = plan.target;
    info(inst.address, `[${tag}] ${label} 授权不足(当前 ${ethers.formatUnits(allowance, 18)} < 本轮需要 ${ethers.formatUnits(need, 18)})，${plan.note}`);
    const attempt = amt => sendTxResult(inst, {
      label: `[${tag}] ${approveLabelFor(label, amt)}`,
      contract: tokenContract, method: 'approve', args: [spender, amt]
    });
    let r = await attempt(target);
    const hardFail = x => x.failure === 'precheck' || x.failure === 'reverted' || x.failure === 'business-permanent' || x.failure === 'daily-limit';
    if (!r.ok && allowance > 0n && hardFail(r)) {
      info(inst.address, `[${tag}] ${label} 当前授权非零，先清零再授权(兼容需归零的代币)`);
      const z = await attempt(0n);
      if (z.ok) { allowance = 0n; r = await attempt(target); }
    }
    if (r.ok) return true;
    if (m === 'infinite' && i + 1 < chain.length && hardFail(r)) {
      warnOnce(inst.address, `[${tag}] ${label} 无限授权被拒绝(${r.failure})，回落到官网页面金额重试`, 60000);
      continue;
    }
    err(inst.address, `[${tag}] ${label} 授权失败，本轮放弃入场(不会扣款)。具体原因见上方 sendTx 的日志(余额不足 / gas 不够 / revert / 广播失败)`);
    return false;
  }
  return false;
}

async function ensureFunds(inst, ticketPrice, room) {
  const tag = roomLabel(room, ticketPrice);
  // 1) USDT 余额
  let bal = 0n;
  try {
    bal = await readConsensus(p => usdtOf(p).balanceOf(inst.address), 'usdtBalance', inst.node);
  } catch (e) {
    err(inst.address, `[${tag}] 读取 USDT 余额失败: ${formatError(e)}`);
    err(inst.address, `[${tag}] 排查: 检查 USDT 合约地址是否正确(FTS_USDT_ADDR)、该节点是否 ban 了 eth_call、换节点重试`);
    return false;
  }
  if (bal < ticketPrice) {
    // v1.13.0 (2.txt): 游戏钱包缺门票 → 先由所属资金账户(列表账号)按需补足差额(只动列表账号的钱，不动其它游戏钱包)
    if (CFG.GAME_WALLET_TOPUP && inst.canPlay) {
      const short = ticketPrice - bal;
      const topped = await funderTopUp(inst, { usdt: short, reason: `V9 门票 ${tag}` });
      if (topped) { try { bal = await readConsensus(p => usdtOf(p).balanceOf(inst.address), 'usdtBalance', inst.node); } catch (e) { } }
    }
    // 仅"报资金不足"时才触发灵活决策(默认关闭=no-op): 尝试从富余账号凑 USDT，补后重读
    if (bal < ticketPrice && CFG.FLEX_ENABLED) {
      await tryFlexTopUp(inst, ticketPrice, 0n);
      try { bal = await readConsensus(p => usdtOf(p).balanceOf(inst.address), 'usdtBalance', inst.node); } catch (e) { }
    }
    if (bal < ticketPrice) {
      errOnce(inst.address, `[${tag}] USDT 余额不足: 本轮需要 ${ethers.formatUnits(ticketPrice, 18)}，钱包当前 ${ethers.formatUnits(bal, 18)} -> 跳过本轮，不会发交易(已节流，60s 内不重复打印)`);
      return false;
    }
  }
  // 2) BNB gas 检查（60s 缓存: BNB 只用于付 gas，变化极慢，没必要每个块都查）
  try {
    const nowTs = Date.now();
    if (!inst.bnbCache || nowTs - inst.bnbCache.at > 60000) {
      inst.bnbCache = { at: nowTs, v: await mgr.rpc(p => p.getBalance(inst.address), null, inst.node) };
    }
    const gasNeed = ethers.parseEther(String(CFG.MIN_BNB_GAS));
    if (inst.bnbCache.v < gasNeed) {
      // v1.13.0: 游戏钱包 gas 不足 → 先由所属资金账户(列表账号)补差额(+20% 转账余量)
      if (CFG.GAME_WALLET_TOPUP && inst.canPlay) {
        const shortB = gasNeed - inst.bnbCache.v;
        const wantB = shortB + shortB / 5n;
        const topped = await funderTopUp(inst, { bnb: wantB, reason: `gas ${tag}` });
        if (topped) inst.bnbCache = { at: Date.now(), v: await mgr.rpc(p => p.getBalance(inst.address), null, inst.node) };
      }
      // 仅 BNB(gas) 不足时才触发灵活决策(默认关闭=no-op): 从富余账号匀一笔，补后重读
      if (inst.bnbCache.v < gasNeed && CFG.FLEX_ENABLED) {
        await tryFlexTopUp(inst, 0n, gasNeed);
        inst.bnbCache = { at: Date.now(), v: await mgr.rpc(p => p.getBalance(inst.address), null, inst.node) };
      }
    }
    const bnb = inst.bnbCache.v;
    if (bnb < gasNeed) {
      warnOnce(inst.address, `[${tag}] BNB 余额偏低(gas): ${ethers.formatEther(bnb)} BNB，建议保留 > ${CFG.MIN_BNB_GAS}，否则交易发不出去`);
    }
  } catch (e) { /* 非致命 */ }

  // 3) 授权：必须以 USDT 合约为准（原版误用 QUEUE 合约，导致抢单静默失败）
  let allowance = 0n;
  try {
    allowance = await readConsensus(p => usdtOf(p).allowance(inst.address, CFG.QUEUE_ADDR), 'usdtAllowance', inst.node);
  } catch (e) {
    err(inst.address, `[${tag}] 读取 USDT 授权额度失败: ${formatError(e)}`);
    err(inst.address, `[${tag}] 排查: 确认 USDT 合约支持 allowance(view)；若该节点异常请换节点`);
    return false;
  }
  // v1.11.0: 统一授权策略(默认无限授权 MaxUint256，被拒回落官网单场票价)
  const need = ticketPrice;
  if (allowance >= need) return true;
  return approveEntryAllowance(inst, {
    tag, label: 'USDT', tokenContract: inst.usdt, spender: CFG.QUEUE_ADDR,
    ticketPrice, bal, need, allowance, isFstar: false
  });
}

// ---------------- 手续费策略: 运行时探测，不硬编码 ----------------
// BSC 各节点对 EIP-1559 的支持程度不一(部分节点 baseFee 恒为 0)。
// 这里读最新区块的 baseFeePerGas 判断：>0 走 type 2(可用优先费插队)，否则走 type 0。
let eip1559Cached = null; // null=未探测 / true / false
async function detectEip1559() {
  if (eip1559Cached !== null) return eip1559Cached;
  try {
    const blk = await mgr.rpc(p => withTimeout(p.getBlock('latest'), 8000, 'getBlock'));
    const base = blk && blk.baseFeePerGas !== null && blk.baseFeePerGas !== undefined ? BigInt(blk.baseFeePerGas) : 0n;
    eip1559Cached = base > 0n;
    info('SYS', `手续费模式探测: baseFeePerGas=${base} -> ${eip1559Cached ? 'EIP-1559 (type 2)' : 'Legacy (type 0)'}`);
    return eip1559Cached;
  } catch (e) {
    warn('SYS', `手续费模式探测失败，回退 Legacy: ${formatError(e).slice(0, 120)}`);
    eip1559Cached = false;
    return false;
  }
}
function capGwei(v) {
  const max = ethers.parseUnits(String(CFG.GAS_MAX_GWEI), 'gwei');
  const min = ethers.parseUnits(String(CFG.GAS_MIN_GWEI), 'gwei');
  if (v > max) v = max;
  if (v < min) v = min;
  return v;
}
function scaled(base, attempt) {
  // v1.12.0: 默认不加速(低 gas 为常规档); 仅 GAS_ACCELERATE=true 时重试(attempt>1)加价 30%, 且仍受 GAS_MAX_GWEI 上限约束
  const boost = CFG.GAS_ACCELERATE && attempt > 1 ? 130n : 100n;
  const mult = BigInt(Math.round(CFG.GAS_MULT * 100)) * boost / 100n;
  return capGwei((base * mult) / 100n);
}
async function buildFeeParams(attempt) {
  const forced = CFG.TX_TYPE === '2' ? true : (CFG.TX_TYPE === '0' ? false : await detectEip1559());
  const bump = CFG.GAS_ACCELERATE && attempt > 1 ? 1.3 : 1;

  if (!forced) {
    let gasPrice;
    if (CFG.GAS_FIXED_GWEI) {
      gasPrice = capGwei(ethers.parseUnits(String(CFG.GAS_FIXED_GWEI), 'gwei'));
      if (CFG.GAS_ACCELERATE && attempt > 1) gasPrice = capGwei((gasPrice * 130n) / 100n);
    } else {
      const fd = await mgr.rpc(p => withTimeout(p.getFeeData(), 8000, 'feeData'));
      gasPrice = scaled(fd.gasPrice || fd.maxFeePerGas || ethers.parseUnits('1', 'gwei'), attempt);
    }
    return { type: 0, gasPrice, tx: { type: 0, gasPrice }, desc: `${ethers.formatUnits(gasPrice, 'gwei')}gwei` };
  }

  const fd = await mgr.rpc(p => withTimeout(p.getFeeData(), 8000, 'feeData'));
  let baseFee = fd.lastBaseFeePerGas || 0n;
  if (!baseFee) {
    try {
      const blk = await mgr.rpc(p => withTimeout(p.getBlock('latest'), 8000, 'getBlock'));
      baseFee = blk && blk.baseFeePerGas ? BigInt(blk.baseFeePerGas) : 0n;
    } catch (e) { }
  }
  const prioMax = ethers.parseUnits(String(CFG.PRIORITY_MAX_GWEI), 'gwei');
  let maxPriorityFeePerGas = (fd.maxPriorityFeePerGas || ethers.parseUnits('0.5', 'gwei'));
  const prio = (maxPriorityFeePerGas * BigInt(Math.round(bump * 100))) / 100n;
  maxPriorityFeePerGas = prio > prioMax ? prioMax : prio;
  // maxFee = base*2 + prio，再乘上浮系数；同时保证不低于 legacy 报价，避免被判定低价
  let maxFeePerGas = (baseFee * 2n + maxPriorityFeePerGas);
  maxFeePerGas = scaled(maxFeePerGas || ethers.parseUnits('1', 'gwei'), attempt);
  if (CFG.GAS_FIXED_GWEI) {
    const g = capGwei(ethers.parseUnits(String(CFG.GAS_FIXED_GWEI), 'gwei'));
    maxFeePerGas = g; maxPriorityFeePerGas = g > prioMax ? prioMax : g;
  }
  return {
    type: 2,
    gasPrice: maxFeePerGas, // 仅用于日志/展示
    tx: { type: 2, maxFeePerGas, maxPriorityFeePerGas },
    desc: `maxFee=${ethers.formatUnits(maxFeePerGas, 'gwei')} prio=${ethers.formatUnits(maxPriorityFeePerGas, 'gwei')}gwei`
  };
}

// ---------------- 后台确认 ----------------
// 广播后不等 receipt，确认过程放后台，成功/失败单独打日志并回调。
// 失败时通过 onFailed 把"已领取"标记撤掉，下一轮会重试，不会漏退款。
function confirmTxInBackground(inst, tx, opt, nonce) {
  (async () => {
    try {
      const receipt = await withTimeout(tx.wait(1, CFG.TX_WAIT_MS), CFG.TX_WAIT_MS + 10000, 'wait');
      if (receipt && receipt.status === 1) {
        ok(inst.address, `${opt.label} 已确认! hash=${tx.hash} gasUsed=${receipt.gasUsed} block=${receipt.blockNumber}`);
        recordTxGas(inst, receipt, opt.label);
        if (opt.onConfirmed) { try { opt.onConfirmed(); } catch (e) { } }
      } else {
        inst.stats.failed++;
        err(inst.address, `${opt.label} 上链失败(status=0): ${tx.hash} -> 可能 revert，请到区块浏览器查看`);
        if (opt.onFailed) { try { opt.onFailed(); } catch (e) { } }
      }
    } catch (e) {
      // 超时 != 失败: 交易可能还在 mempool。这里必须做"同 nonce 加价重播"，
      // 否则一旦这笔被公共节点丢弃，nonce 就永久断档 —— 该账号后续所有交易
      // 都会排在它后面卡死，直到进程重启(drainPending 只在启动时跑一次)。
      const reb = await rebroadcastSameNonce(inst, tx, nonce);
      if (reb) {
        warnOnce(inst.address, `${opt.label} 确认超时，已按同 nonce(${nonce}) 加价重播: ${reb}`, 30000);
        // 关键: 重播也要盯最终结果。旧逻辑直接 return，若重播交易最终 revert，
        // claimed 会一直挂着、这笔到游戏结束都不再领(漏领的第二个来源)。
        try {
          const rep = await withTimeout(inst.provider.waitForTransaction(reb, 1, CFG.TX_WAIT_MS), CFG.TX_WAIT_MS + 10000, 'replay-wait');
          if (rep && rep.status === 1) {
            recordTxGas(inst, rep, opt.label);
            if (opt.onConfirmed) { try { opt.onConfirmed(); } catch (x) { } }
          } else {
            inst.stats.failed++;
            warnOnce(inst.address, `${opt.label} 重播交易上链失败(status=0): ${reb}`, 30000);
            if (opt.onFailed) { try { opt.onFailed(); } catch (x) { } }
          }
        } catch (x) {
          // 重播仍查不到结果: 交给 nonce 巡检 + 下轮预检重判，不臆断成功/失败
          warnOnce(inst.address, `${opt.label} 重播确认仍超时: ${reb} -> 交下轮重扫`, 60000);
        }
        return;
      }
      inst.stats.failed++;
      warnOnce(inst.address, `${opt.label} 确认超时: ${tx.hash} -> 已交给 nonce 巡检，稍后会自动补交易填坑`, 30000);
      if (opt.onFailed) { try { opt.onFailed(); } catch (e) { } }
    } finally {
      // noWait 领取在途计数归零(与 sendTx 广播成功时的 +1 配对)，供 isBusyForRestart 判断
      inst.unconfirmed = Math.max(0, (inst.unconfirmed || 1) - 1);
    }
  })().catch(() => { });
}

// 用完全相同的 nonce + 更高 gas 重播原交易（内容不变，只换手续费）
async function rebroadcastSameNonce(inst, tx, nonce) {
  if (DRY_RUN) return null;
  // 广播必须和 sendTx / gapFixer 共用同一把 nonce 锁，
  // 否则三者可能同时用同一个 nonce 发交易，互相覆盖
  const release = await inst.mutex.acquire();
  try {
    const fee = await buildFeeParams(2);   // attempt=2 -> 1.3 倍加价
    const rep = await withTimeout(inst.wallet.sendTransaction({
      to: tx.to,
      data: tx.data,
      value: tx.value || 0n,
      nonce,
      gasLimit: tx.gasLimit || undefined,
      ...fee.tx
    }), 30000, 'rebroadcast');
    return rep.hash;
  } catch (e) {
    warnOnce(inst.address, `同 nonce(${nonce}) 重播失败: ${formatError(e)}`, 60000);
    return null;
  } finally {
    release();
  }
}

// ---------------- nonce 断档自愈 ----------------
// 定时对比 latest / pending: 只要"有在途交易"且 latest 长时间不推进，就在缺失的
// nonce 上补一笔 0 值自转。它既能替换掉被 mempool 丢弃的那笔，也能把 nonce 空洞填平，
// 让账号不会因为一笔丢包就静默死亡。
function startGapFixer(inst) {
  if (DRY_RUN || SELFTEST) return;
  let lastLatest = -1;
  let sameSince = Date.now();
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const latest = Number(await mgr.rpc(p => p.getTransactionCount(inst.address, 'latest')));
      const pending = Number(await mgr.rpc(p => p.getTransactionCount(inst.address, 'pending')));
      if (latest !== lastLatest) { lastLatest = latest; sameSince = Date.now(); return; }
      if (pending <= latest) return;                            // 没有在途交易，健康
      if (Date.now() - sameSince < CFG.GAP_STUCK_MS) return;    // 还没卡够久
      const stuck = Math.round((Date.now() - sameSince) / 1000);
      warn(inst.address, `nonce 疑似卡住: latest=${latest} pending=${pending} 已 ${stuck}s 未推进 -> 在 nonce=${latest} 补一笔 0 值自转填坑`);
      // 和 sendTx / 重播共用 nonce 锁，避免三方同时用同一 nonce 广播
      const release = await inst.mutex.acquire();
      try {
        const fee = await buildFeeParams(2);
        const tx = await withTimeout(inst.wallet.sendTransaction({
          to: inst.address, value: 0n, nonce: latest, gasLimit: 21000n, ...fee.tx
        }), 30000, 'gapfill');
        ok(inst.address, `填坑交易已广播: ${tx.hash} (nonce=${latest})`);
        inst.nonce = null;      // 让后续交易重新读 pending，避免继续用错号
      } finally {
        release();
      }
      sameSince = Date.now();
    } catch (e) {
      warnOnce(inst.address, `nonce 巡检失败: ${formatError(e)}`, 60000);
    } finally {
      busy = false;
    }
  }, CFG.GAP_CHECK_MS);
}

// ---------------- 统一交易发送 ----------------
// v1.10.0: 永久性业务拒绝(同一轮次内不会再成功) —— 已入场/已满/官方每日上限/已领过/不在轮次/非中奖者等。
// 命中后 snipeWithState 不再删除 acted 标记：避免已入场的轮次每个区块都重新申请一次许可(POST /permit)
// 并反复发注定 revert 的 estimateGas。许可本身的问题(过期/round 变化/签名)不在此列，仍允许下一块重试。
const PERMANENT_TX_REVERT_RE = /already joined|already in queue|already entered|already joined round|full|capacity|daily round limit|already claimed|not in round|not refunding|not winner|window|permit used|permit already used|already used|已经|已满/i;
// v1.11.0: 拆成 sendTxInner(纯发送逻辑) + sendTxResult(返回 {ok,failure} 快照) + sendTx(布尔兼容包装)。
// 返回快照避免 V9/FStar 并行入场时共享的 inst.lastTxFailure 被另一路 sendTx 覆盖的竞态。
async function sendTxResult(inst, opt) {
  const release = await inst.mutex.acquire();
  inst.inflight = (inst.inflight || 0) + 1;
  inst.lastTxFailure = null;
  try {
    const ok = await sendTxInner(inst, opt);
    return { ok: !!ok, failure: ok ? null : (inst.lastTxFailure || null) };
  } finally {
    inst.inflight = Math.max(0, (inst.inflight || 1) - 1);
    release();
  }
}
async function sendTx(inst, opt) { return (await sendTxResult(inst, opt)).ok; }
async function sendTxInner(inst, opt) {
  {
    // 跨 attempt 保留的 nonce: 第一次读出来就锁定。
    // 不锁的话: attempt 1 广播超时(交易其实可能已进 mempool)后 inst.nonce 仍是 null，
    // attempt 2 会重新读 pending 拿到 N+1，结果是"并排发两笔"而不是
    // buildFeeParams(2) 想要的"同 nonce 加价替换"，白烧一笔 gas。
    let attemptNonce = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      // v1.12.0: 轮换后 inst.queue/inst.wallet 已重绑到新节点，这里把传入的旧合约对象刷新为新绑定，
      // 否则重试仍会打已冷却/静默失败的旧节点。
      opt = refreshOptContract(inst, opt);   // 刷新为 inst 上重绑后的新合约对象(轮换后不再打旧节点)
      try {
        // ---- 手续费策略: 运行时探测链是否支持 EIP-1559，不硬编码交易类型 ----
        const fee = await buildFeeParams(attempt);
        const gasPrice = fee.gasPrice;
        const targetDesc = opt.native ? '(native)' : String(opt.contract.target);
        const methodName = opt.native ? 'transfer' : opt.method;
        const argsDesc = opt.native ? [opt.to, String(opt.value)] : opt.args.map(String);

        // gasLimit 预估(同时充当 revert 预检)。外部 RPC estimateGas + 安全余量；不依赖返回 403 的 /api/v9-rpc。
        let gasLimit;
        try {
          const est = await withTimeout(
            opt.native
              ? inst.provider.estimateGas({ from: inst.address, to: opt.to, value: opt.value })
              : opt.contract[opt.method].estimateGas(...opt.args, { from: inst.address }),
            12000, 'estimateGas'
          );
          // gasLimit 余量: BSC 正常交易只按 gasUsed 收费，gasLimit 高低不影响正常花费；
          // 但 revert 交易会烧掉整个 gasLimit。所以余量过大会放大 revert 损失。
          // 105% 足够覆盖状态轻微变化，又不会让 revert 多烧 25%。(可配 GAS_LIMIT_BUFFER 调整)
          const buf = Number.isFinite(CFG.GAS_LIMIT_BUFFER) && CFG.GAS_LIMIT_BUFFER >= 100 && CFG.GAS_LIMIT_BUFFER <= 200
            ? BigInt(Math.round(CFG.GAS_LIMIT_BUFFER)) : 105n;
          gasLimit = (est * buf) / 100n;
          // 兜底下限: 太低的 gasLimit 会让正常交易 out-of-gas 反而更亏
          if (gasLimit < est) gasLimit = est;
          if (gasLimit > BigInt(CFG.GAS_LIMIT_CAP)) gasLimit = BigInt(CFG.GAS_LIMIT_CAP);
        } catch (e) {
          // v1.10.0: DRY_RUN 演练不真正发送前置交易(如 USDT 授权)，因此真实链上状态里授权仍为 0，
          // estimateGas 必然因 "insufficient allowance" 等业务原因失败。演练的目的是把流程走完给人看，
          // 这里仍然打印 [DRY-RUN] 将发送并把预检原因附上，而不是把这次演练当成失败跳过。
          if (DRY_RUN && !isNetworkErr(e)) {
            const rv = `${decodeRevert(e) || ''} ${rpcDetail(e)}`.replace(/\s+/g, ' ').trim().slice(0, 140);
            info(inst.address, `[DRY-RUN] 将发送 ${opt.label}: to=${targetDesc} fn=${methodName}(${argsDesc.join(',')}) gas=未估算(演练未发前置交易，预检未通过: ${rv || '未知'}，属正常)`);
            return true;
          }
          // 业务 revert(人数已满/已入场/不在轮次) 很常见，直接放弃这一轮；
          // 但节点抖动导致的 estimateGas 失败不该白白浪费抢单窗口，重试一次
          const c = e.code || '';
          if (attempt === 1 && isNetworkErr(e)) {
            warnOnce(inst.address, `${opt.label} 预检遇到网络问题，换节点重试一次: ${formatError(e).slice(0, 120)}`, 30000);
            await mgr.rotate();
            await sleep(400);
            continue;
          }
          // 业务状态(precheck revert)不是故障: 已入场/已满/今日场次用完/已领取等，降级为提醒
          const rv = `${decodeRevert(e) || ''} ${rpcDetail(e)}`;
          if (PERMANENT_TX_REVERT_RE.test(rv)) {
            inst.lastTxFailure = /daily\s*round\s*limit/i.test(rv) ? 'daily-limit' : 'business-permanent';
            warnOnce(inst.address, `${opt.label} 预检未通过(业务状态，正常): ${formatError(e).slice(0, 140)}`, 60000);
            return false;
          }
          inst.lastTxFailure = 'precheck';
          errOnce(inst.address, `${opt.label} 预检失败(不会上链): ${formatError(e)}`, 15000);
          return false;
        }

        const nonce = attemptNonce !== null
          ? attemptNonce
          : (inst.nonce !== null
              ? inst.nonce
              : await mgr.rpc(p => p.getTransactionCount(inst.address, 'pending')));
        attemptNonce = nonce;   // 锁定，attempt 2 不再重读 pending

        if (DRY_RUN) {
          info(inst.address, `[DRY-RUN] 将发送 ${opt.label}: to=${targetDesc} fn=${methodName}(${argsDesc.join(',')}) nonce=${nonce} gas=${gasLimit} gasPrice=${ethers.formatUnits(gasPrice, 'gwei')}gwei`);
          return true;
        }

        // v1.12.0: 记录本次广播实际使用的节点（静默失败归因/冷却用）
        const usedNode = inst.node || null;
        const tx = await withTimeout(
          opt.native
            ? inst.wallet.sendTransaction(Object.assign({ to: opt.to, value: opt.value, gasLimit, nonce }, fee.tx))
            : opt.contract[opt.method](...opt.args, Object.assign({ gasLimit, nonce }, fee.tx)),
          30000, 'send'
        );
        info(inst.address, `${opt.label} 交易已广播: ${tx.hash} (nonce=${nonce}, gas=${gasLimit}, ${fee.desc}, type=${fee.type})`);
        // 广播成功就立刻推进本地 nonce，保证同一账号后续交易不会撞号
        inst.nonce = nonce + 1;

        if (opt.noWait) {
          // 不等上链: 拿到 hash 就交还控制权(领取退款专用)。
          // 若等 90 秒 receipt，抢单雷达会在这期间完全瞎掉。
          // nonce 锁只在"广播"这一瞬间持有，确认交给后台，不会卡住抢单。
          inst.stats.sent++;
          inst.unconfirmed = (inst.unconfirmed || 0) + 1;   // 在途计数，confirm 终态归零(见 isBusyForRestart)
          confirmTxInBackground(inst, tx, opt, nonce);
          return true;
        }

        let receipt;
        try {
          receipt = await withTimeout(tx.wait(1, CFG.TX_WAIT_MS), CFG.TX_WAIT_MS + 10000, 'wait');
        } catch (e) {
          // v1.12.0 静默失败核验: 确认超时 ≠ 失败。先按 txHash / pending+latest nonce 对账链上真实状态：
          //   confirmed → 换节点核验成功(不重发)；reverted → 失败；pending → 在途不重发；
          //   dropped(节点返回 hash 但链上无回执且 nonce 未推进) → 标记节点静默失败、冷却切换后同 nonce 重发。
          if (CFG.SILENT_FAIL_DETECT && V9OPS && typeof V9OPS.reconcilePendingTx === 'function') {
            const rec = await reconcileAfterConfirmTimeout(inst, tx.hash, nonce);
            if (rec.status === 'confirmed') {
              markNodeSilent(usedNode, V9OPS.SILENT_KINDS.RECEIPT_MISSING, 'tx.wait 超时但链上已确认(nonce 已推进/回执被节点隐藏)', opt.label);
              await mgr.rotate();   // 先把静默节点冷却并切到备用节点, 再从新节点按 txHash 取回执
              let rr = rec.receipt || null;
              if (!rr) { try { rr = await mgr.rpc(p => p.send('eth_getTransactionReceipt', [tx.hash]), 'verify-receipt'); } catch (x) { rr = null; } }
              inst.stats.sent++;
              ok(inst.address, `${opt.label} 已确认(按 txHash 换节点核验): hash=${tx.hash}${rr ? ' gasUsed=' + rr.gasUsed + ' block=' + rr.blockNumber : ' (回执暂不可得, 以 nonce 推进为准)'}`);
              if (rr) recordTxGas(inst, rr, opt.label);
              return true;
            }
            if (rec.status === 'reverted') {
              inst.nonce = null;
              inst.stats.failed++;
              err(inst.address, `${opt.label} 链上失败(status=0): ${tx.hash} gasUsed=${rec.receipt ? rec.receipt.gasUsed : '?'} -> 可能触发 revert，请到区块浏览器查看`);
              return false;
            }
            if (rec.status === 'dropped') {
              markNodeSilent(usedNode, V9OPS.SILENT_KINDS.RECEIPT_MISSING, `sendRaw 返回 hash 但链上无回执且 nonce 未推进(${rec.detail || ''})`, opt.label);
              await mgr.rotate();
              if (attempt < 2) {
                warn(inst.address, `${opt.label} 节点静默失败(交易被丢弃) → 已按 txHash 核验链上无此交易，用同 nonce=${nonce} 重发到备用节点`);
                continue;
              }
              inst.nonce = null;
              return false;
            }
            if (rec.status === 'pending') {
              warn(inst.address, `${opt.label} 等待确认超时，交易仍在途/pending(${rec.detail || ''}) → 不重发，交给 nonce 巡检`);
              inst.nonce = null;
              return false;
            }
            warn(inst.address, `${opt.label} 等待确认超时，链上状态未知 → 不盲目重发: ${tx.hash}`);
            inst.nonce = null;
            return false;
          }
          // 旧行为(静默失败检测关闭): 这里和 confirmTxInBackground 的 wait 超时策略不同: 那边是"同 nonce 加价重播"，
          // 这边直接放弃、下一轮重读 pending。原因是 sendTx 全程持有 inst.mutex，
          // 而 rebroadcastSameNonce 也要拿同一把锁(不可重入)，在这里调用会死锁。
          // 当前行为能闭环(gapFixer 兜底)，代价是最多多烧一笔 gas。
          warn(inst.address, `${opt.label} 等待确认超时: ${tx.hash} -> 需手动确认，暂时锁定 nonce`);
          inst.nonce = null;
          return false;
        }
        if (receipt && receipt.status === 1) {
          // v1.12.0: 发出后核验 — 回执状态/块号/哈希 + 第二节点视角 + nonce 推进；链上真实生效才算成功
          if (CFG.SILENT_FAIL_DETECT && V9OPS && typeof V9OPS.verifyReceipt === 'function') {
            const vres = await verifyTxOnChain(inst, tx.hash, receipt, nonce, usedNode);
            if (!vres.ok) {
              markNodeSilent(vres.node || usedNode, vres.kind, vres.detail, opt.label);
              await mgr.rotate();
              const rec = await reconcileAfterConfirmTimeout(inst, tx.hash, nonce);
              if (rec.status === 'confirmed') {
                const rr = rec.receipt || receipt;
                inst.stats.sent++;
                ok(inst.address, `${opt.label} 已确认(换节点核验通过): hash=${tx.hash} gasUsed=${rr.gasUsed} block=${rr.blockNumber}`);
                recordTxGas(inst, rr, opt.label);
                return true;
              }
              if (rec.status === 'reverted') {
                inst.nonce = null;
                inst.stats.failed++;
                err(inst.address, `${opt.label} 链上失败(status=0): ${tx.hash} -> 可能触发 revert，请到区块浏览器查看`);
                return false;
              }
              if ((rec.status === 'dropped' || rec.status === 'unknown') && attempt < 2) {
                warn(inst.address, `${opt.label} 核验未通过(${vres.kind}) → 已按 txHash 对账(${rec.status})，用同 nonce=${nonce} 重发到备用节点`);
                continue;
              }
              warn(inst.address, `${opt.label} 核验未通过(${vres.kind})，对账状态=${rec.status} → 不盲目重发: ${tx.hash}`);
              inst.nonce = null;
              return false;
            }
            if (OPS.silent && usedNode) { try { OPS.silent.success(usedNode.url || usedNode.name || 'node'); } catch (x) { } }
          }
          inst.stats.sent++;
          ok(inst.address, `${opt.label} 成功! hash=${tx.hash} gasUsed=${receipt.gasUsed} block=${receipt.blockNumber}`);
          recordTxGas(inst, receipt, opt.label);
          return true;
        }
        inst.nonce = null;
        inst.stats.failed++;
        err(inst.address, `${opt.label} 链上失败(status=0): ${tx.hash} gasUsed=${receipt ? receipt.gasUsed : '?'} -> 可能触发 revert，请到区块浏览器查看`);
        return false;
      } catch (e) {
        const c = e.code || '';
        if (c === 'NONCE_EXPIRED' || /nonce/i.test(e.shortMessage || e.message || '')) {
          warn(inst.address, `${opt.label} nonce 冲突，刷新后重试: ${formatError(e)}`);
          attemptNonce = null;   // 唯一应该重读 nonce 的场景
          inst.nonce = null;
          await sleep(500);
          continue;
        }
        if (c === 'REPLACEMENT_UNDERPRICED') {
          // attemptNonce 保留: 正是要用同一 nonce 加价替换
          warn(inst.address, `${opt.label} gas 过低(replacement underpriced)，加价重试`);
          await sleep(500);
          continue;
        }
        if (c === 'INSUFFICIENT_FUNDS') {
          err(inst.address, `${opt.label} BNB 不足以支付 gas: ${formatError(e)}`);
          inst.nonce = null;
          return false;
        }
        if (c === 'CALL_EXCEPTION') {
          const rv = `${decodeRevert(e) || ''} ${rpcDetail(e)}`;
          if (PERMANENT_TX_REVERT_RE.test(rv)) inst.lastTxFailure = /daily\s*round\s*limit/i.test(rv) ? 'daily-limit' : 'business-permanent';
          else inst.lastTxFailure = 'reverted';
          err(inst.address, `${opt.label} 合约调用失败(revert): ${formatError(e)}`);
          inst.nonce = null;
          return false;
        }
        if (['NETWORK_ERROR', 'SERVER_ERROR', 'TIMEOUT'].includes(c)) {
          // attemptNonce 保留: 第一次很可能已经广播进 mempool 了，
          // attempt 2 应该用同一 nonce 加价替换，而不是再发一笔 N+1
          warn(inst.address, `${opt.label} 网络异常(${c})，切换节点重试(${attempt}/2): ${formatError(e)}`);
          await mgr.rotate();
          await sleep(800);
          continue;
        }
        // ethers 对节点返回的非标准错误统一包成 UNKNOWN_ERROR("could not coalesce error")，
        // 里面可能藏着 "already known"(重复广播) / 429 / ENOTFOUND / revert，必须拆开分别处理。
        const detail = rpcDetail(e);
        if (c === 'UNKNOWN_ERROR' || /could not coalesce/i.test(e.message || '')) {
          if (/already known|known transaction|already imported|already exists|nonce too low/i.test(detail)) {
            ok(inst.address, `${opt.label} 已在内存池/链上(重复广播)，按成功处理`);
            inst.stats.sent++;
            return true;
          }
          if (/insufficient funds|insufficient balance/i.test(detail)) {
            err(inst.address, `${opt.label} BNB 不足以支付 gas: ${detail.slice(0, 160)}`);
            inst.nonce = null;
            return false;
          }
          if (/execution reverted/i.test(detail)) {
            if (PERMANENT_TX_REVERT_RE.test(detail)) inst.lastTxFailure = /daily\s*round\s*limit/i.test(detail) ? 'daily-limit' : 'business-permanent';
            else inst.lastTxFailure = 'reverted';
            err(inst.address, `${opt.label} 合约调用失败(revert): ${detail.slice(0, 160)}`);
            inst.nonce = null;
            return false;
          }
          warn(inst.address, `${opt.label} 节点返回异常，切换节点重试(${attempt}/2): ${detail.slice(0, 160)}`);
          await mgr.rotate();
          await sleep(800);
          continue;
        }
        err(inst.address, `${opt.label} 未分类错误: ${formatError(e)}`);
        inst.nonce = null;
        return false;
      }
    }
    return false;
  }
}

// ---------------- 共享只读合约 ----------------
// v1.8.6: 按 provider 缓存只读合约。mgr.rpc 的回调必须使用"被节点池选中的那个
// provider"发请求 —— 旧实现里 readQueue/inst.queue 固化绑定在主节点/账号节点上，
// 回调拿到 p 却不用，导致: ①共享读全部打向主节点，多节点分摊失效；②闸门记在
// 被选中节点头上、请求却落在别的节点，每节点并发保护形同虚设。
// contractFor 让"闸门、重试、冷却、实际请求"四者始终指向同一个节点。
// 写交易(sendTx)不走这里，仍用账号钱包绑定的合约(账号专属节点)，保持原设计。
const __roContracts = new WeakMap();
function contractFor(p, addr, abi) {
  let m = __roContracts.get(p);
  if (!m) { m = new Map(); __roContracts.set(p, m); }
  let c = m.get(addr);
  if (!c) { c = new ethers.Contract(addr, abi, p); m.set(addr, c); }
  return c;
}
const queueOf = p => contractFor(p, CFG.QUEUE_ADDR, QUEUE_ABI);
const usdtOf = p => contractFor(p, CFG.USDT_ADDR, USDT_ABI);
const ftsTokenOf = p => contractFor(p, CFG.FSTAR_FTS_ADDR, FSTAR_ERC20_ABI);
const riskOf = p => contractFor(p, CFG.RISK_CONTROL_ADDR, V9_RISK_ABI);
const fstarQueueOf = p => contractFor(p, CFG.FSTAR_QUEUE_ADDR, FSTAR_QUEUE_ABI);
const referralAdapterOf = p => contractFor(p, FSTAR_REFERRAL_ADAPTER_ADDR, REFERRAL_ADAPTER_ABI);
const fstarFtsOf = p => contractFor(p, CFG.FSTAR_FTS_ADDR, FSTAR_ERC20_ABI);
const fstarRiskOf = p => contractFor(p, CFG.FSTAR_RISK_CONTROL_ADDR, FSTAR_RISK_ABI);
// selftest 的合约对象也必须跟随主节点轮换重建，否则会一直打已失效的旧节点(实测超时主因)。
let selftestQueue = null, selftestUsdt = null;
function bindSelftest(p) {
  try {
    selftestQueue = new ethers.Contract(CFG.QUEUE_ADDR, QUEUE_ABI, p);
    selftestUsdt = new ethers.Contract(CFG.USDT_ADDR, USDT_ABI, p);
  } catch (e) { }
}
mgr.onRotate(bindSelftest);

// ---------------- 出块共享状态缓存 ----------------
// 同一个区块内，所有房间/所有账号共用一份查询结果 -> 请求量从 O(账号数×房间×3) 降到 O(房间×3)
const sharedCache = { height: -1, at: 0, rooms: null };
// 票价/容量/开关这类配置几乎不变，缓存 60s；否则每个块都要为每个房间多打一次 RPC
const roomCfgCache = new Map();
async function getRoomCfg(room, fresh = false) {
  const c = roomCfgCache.get(room);
  if (!fresh && c && Date.now() - c.at < 60000) return c.cfg;
  const cfg = await readConsensus(p => queueOf(p).roomConfigs(room), 'roomConfigs').catch(() => null);
  if (cfg) roomCfgCache.set(room, { at: Date.now(), cfg });
  return cfg || (c ? c.cfg : null);   // fresh 刷新失败时退回旧缓存(仅用于只读字段)
}
// v1.10.0: 官方 V9 每日场次上限（与官网前端同一公式，日界按 UTC+8）：
//   dailyRoundLimit > 0 && todayRoundsDay === floor((nowSec + 8*3600) / 86400) && todayRounds >= dailyRoundLimit
// 达到上限后再入场必然被合约 revert "daily round limit"，提前跳过可省下一次许可申请和一笔注定失败的 gas。
function v9DailyLimitReached(cfg, nowSec = Math.floor(Date.now() / 1000)) {
  if (!cfg) return false;
  const limit = Number(cfg.dailyRoundLimit) || 0;
  if (limit <= 0) return false;
  const day = Math.floor((nowSec + 8 * 3600) / 86400);
  return Number(cfg.todayRoundsDay) === day && Number(cfg.todayRounds) >= limit;
}
// v1.13.0 官网对齐: 用链上 roomCount() 自动纳入全部房间。
// 2026-12-23 官方把 V9 主房切到 Room 3 (10U·200席)，Room 0/2 停用；旧版默认 ROOMS=[0,1,2] 会永远看不到
// 正在开场的 Room 3 → 表现为"脚本完全识别不到入场信息"。官网大厅本身按 roomCount() 遍历所有房间，
// 这里采用同样口径：ROOMS = 用户配置 ∪ [0..roomCount-1]。
async function alignRoomsWithChain(tag = 'startup') {
  if (!CFG.ROOMS_AUTO) return null;
  try {
    const rc = Number(await readConsensus(p => queueOf(p).roomCount(), 'roomCount'));
    if (!Number.isInteger(rc) || rc <= 0) return null;
    const n = Math.min(rc, CFG.ROOM_COUNT_MAX);
    const added = [];
    for (let r = 0; r < n; r++) if (!CFG.ROOMS.includes(r)) { CFG.ROOMS.push(r); added.push(r); }
    CFG.ROOMS.sort((a, b) => a - b);
    if (added.length) {
      info('SYS', `[官网对齐] 链上 roomCount()=${rc} → 自动纳入房间 ${added.join(',')}；当前参与房间=[${CFG.ROOMS.join(',')}] (官网大厅同样按 roomCount 遍历全部房间)`);
    } else if (tag === 'startup') {
      info('SYS', `[官网对齐] 链上 roomCount()=${rc} → 参与房间=[${CFG.ROOMS.join(',')}]`);
    }
    // 顺带把各房间的当前状态(启用/票价/今日场次)打一行摘要，便于一眼确认"看得到官方正在开的房"
    if (tag === 'startup' || added.length) try {
      const rows = await Promise.all(CFG.ROOMS.slice(0, n).map(async room => {
        try {
          const c = await readConsensus(p => queueOf(p).roomConfigs(room), 'roomConfigs');
          const price = Number(ethers.formatUnits(c.ticketPrice, 18));
          const enable = c.enabled !== false;
          const lim = Number(c.dailyRoundLimit) || 0;
          const used = Number(c.todayRounds) || 0;
          const today = Math.floor((Math.floor(Date.now() / 1000) + 8 * 3600) / 86400) === Number(c.todayRoundsDay);
          const remain = lim > 0 ? Math.max(0, lim - (today ? used : 0)) : '∞';
          return `房间${room}(${price}U ${enable ? '开放' : '停用'} 今日${today ? used : 0}/${lim || '∞'} 剩${remain})`;
        } catch (e) { return `房间${room}(读取失败)`; }
      }));
      if (rows.length) info('SYS', `[官网对齐] 房间状态: ${rows.join(' | ')}`);
    } catch (e) { /* 摘要失败不影响主流程 */ }
    return { roomCount: rc, added };
  } catch (e) {
    warnOnce('SYS', `[官网对齐] 读取 roomCount() 失败(不影响运行): ${formatError(e).slice(0, 120)}`, 300000);
    return null;
  }
}

async function getSharedState(height) {
  if (sharedCache.rooms && sharedCache.height === height && Date.now() - sharedCache.at < 3000) return sharedCache.rooms;
  // 房间之间并行查(串行 3 房间 = 6 个 RTT，BSC 0.75s 出块根本来不及)
  const pairs = await Promise.all(CFG.ROOMS.map(async room => {
    try {
      // v1.9.0: V9 入场许可绑定 expectedRound(room)，不再是 currentRound。
      // roundInfo(expectedRound) 才是本轮入场人数/状态/开始时间；expected=0 说明尚无开放轮次。
      const rId = Number(await readConsensus(p => queueOf(p).expectedRound(room), 'expectedRound'));
      if (rId === 0) return null;
      const [info2, cfg0] = await Promise.all([
        readConsensus(p => queueOf(p).roundInfo(room, rId), 'roundInfo').catch(() => null),
        getRoomCfg(room)
      ]);
      if (!info2) {
        warnOnce('SYS', `房间${room} expectedRound=${rId} 的 roundInfo 返回空，本轮跳过该房间`, 30000);
        return null;
      }
      const count = Number(info2.count);
      // 进入抢位区间后，roomConfigs 里 todayRounds/dailyRoundLimit 是动态字段：
      // 不能拿 60s 的旧缓存做 "今日是否已满" 的判断。窗口内最多每 3 秒刷新一次配置。
      let cfg = cfg0;
      if (count >= CFG.SNIPE_MIN_COUNT && count < CFG.SNIPE_MAX_COUNT) {
        const c = roomCfgCache.get(room);
        if (!c || Date.now() - c.at > 3000) cfg = (await getRoomCfg(room, true)) || cfg0;
      }
      const nowSec = Math.floor(Date.now() / 1000);
      return [room, {
        rId,
        count,
        state: Number(info2.state),
        startTime: Number(info2.startTime),
        enabled: cfg ? cfg.enabled !== false : true,
        ticketPrice: cfg ? cfg.ticketPrice : null,
        dailyLimit: cfg ? Number(cfg.dailyRoundLimit) || 0 : 0,
        todayRounds: cfg ? Number(cfg.todayRounds) || 0 : 0,
        todayRoundsDay: cfg ? Number(cfg.todayRoundsDay) || 0 : 0,
        dailyLimitReached: v9DailyLimitReached(cfg, nowSec)
      }];
    } catch (e) {
      warnOnce('SYS', `读取房间${room} 状态失败: ${formatError(e).slice(0, 140)}`, 30000);
      return null;
    }
  }));
  const rooms = {};
  for (const p of pairs) if (p) rooms[p[0]] = p[1];
  // 一个房间都没读出来就别写缓存，否则接下来 3 秒会一直返回"空状态"
  if (Object.keys(rooms).length) {
    sharedCache.height = height; sharedCache.at = Date.now(); sharedCache.rooms = rooms;
  }
  return rooms;
}

// ---------------- v1.9.0: V9/FStar 风控熔断 ----------------
// 官方风控的 circuitTripped()=true 时禁止新入场。读取失败时按“已熔断”处理(fail-closed)，
// 宁可错过一轮也不绕过官方风控。缓存 4 秒，避免每个账号每个房间重复读。
const __riskCache = {
  v9: { at: 0, tripped: null },
  fstar: { at: 0, tripped: null }
};
async function isCircuitTripped(star = 'v9') {
  const key = star === 'fstar' ? 'fstar' : 'v9';
  const c = __riskCache[key];
  if (c.at && Date.now() - c.at < 4000) return c.tripped;
  try {
    const tripped = Boolean(await readConsensus(p => (key === 'fstar' ? fstarRiskOf(p) : riskOf(p)).circuitTripped(), 'circuitTripped'));
    c.at = Date.now(); c.tripped = tripped;
    if (tripped) warnOnce('SYS', `${key === 'fstar' ? 'FStar' : 'V9'} 风控熔断(circuitTripped=true)，暂停新入场并等待官方恢复`, 60000);
    return tripped;
  } catch (e) {
    c.at = Date.now(); c.tripped = true;
    warnOnce('SYS', `${key === 'fstar' ? 'FStar' : 'V9'} 风控状态读取失败，按熔断处理(不入场): ${formatError(e).slice(0, 140)}`, 60000);
    return true;
  }
}

// ---------------- v1.9.0: FStar（FTS STAR 星辰计划）入场状态 ----------------
// 与 V9 的 getSharedState 分开缓存：FStar 有自己的 expectedRound/getRoundInfo/roomConfigs。
const FSTAR_ROOM_NAMES = { 0: '微光启星厅', 1: '星辉初耀厅', 2: '流星聚能厅', 3: '炽星熔炉厅', 4: '曜金恒星厅', 5: '永恒天星殿' };
const fstarSharedCache = { height: -1, at: 0, rooms: null };
// v1.14.0: FStar 官方每日场次状态(用于"达到官方每日限制 → 钱包标记仅当天")
const fstarRuntimeState = { at: 0, exhausted: false, allExhausted: false, exhaustedRooms: 0, activeRooms: 0 };
const fstarRoomCfgCache = new Map();
function fstarRoomLabel(room, ticketFts) {
  const nm = FSTAR_ROOM_NAMES[room] ? `${FSTAR_ROOM_NAMES[room]}` : `房间${room}`;
  if (ticketFts === null || ticketFts === undefined) return `FStar·${nm}`;
  const fts = Number(ethers.formatUnits(ticketFts, 18));
  return `FStar·${nm}(${Number.isFinite(fts) ? fts : '?'} FTS)`;
}
async function getFStarRoomCfg(room) {
  const c = fstarRoomCfgCache.get(room);
  if (c && Date.now() - c.at < 60000) return c.cfg;
  try {
    const cfg = await readConsensus(p => fstarQueueOf(p).roomConfigs(room), 'fstarRoomConfigs');
    if (cfg) { fstarRoomCfgCache.set(room, { at: Date.now(), cfg }); return cfg; }
  } catch (e) { /* room not configured / RPC jitter: 下面按不可用跳过 */ }
  return null;
}
async function getFStarSharedState(height) {
  if (fstarSharedCache.rooms && fstarSharedCache.height === height && Date.now() - fstarSharedCache.at < 3000) return fstarSharedCache.rooms;
  let exhaustedRooms = 0, activeRooms = 0;
  const pairs = await Promise.all(CFG.FSTAR_ROOMS.map(async room => {
    try {
      const [expectedRaw, remainingRaw] = await Promise.all([
        readConsensus(p => fstarQueueOf(p).expectedRound(room), 'fstarExpectedRound'),
        mgr.rpc(p => fstarQueueOf(p).roundsRemainingToday(room)).catch(() => null)
      ]);
      const expected = Number(expectedRaw);
      if (!(expected > 0)) return null;
      // 官方每日 3 个波次；今日额度用完时直接跳过，避免每块重复读必然 revert 的 getRoundInfo。
      if (remainingRaw !== null && Number(remainingRaw) <= 0) { exhaustedRooms++; return null; }
      const [info, cfg, remaining2] = await Promise.all([
        readConsensus(p => fstarQueueOf(p).getRoundInfo(room, expected), 'fstarRoundInfo').catch(() => null),
        getFStarRoomCfg(room),
        Promise.resolve(remainingRaw)
      ]);
      if (!info || !cfg) return null;
      if (cfg.enabled === false) return null;
      activeRooms++;
      return [room, {
        rId: expected,
        count: Number(info.entryCount),
        state: Number(info.state),
        startTime: Number(info.startTime),
        enabled: true,
        ticketFts: cfg.ticketFts,
        maxCapacity: Number(cfg.maxCapacity),
        remaining: remaining2 === null ? null : Number(remaining2),
        cfg
      }];
    } catch (e) {
      warnOnce('SYS', `读取 FStar 房间${room} 状态失败: ${formatError(e).slice(0, 140)}`, 30000);
      return null;
    }
  }));
  const rooms = {};
  for (const pair of pairs) if (pair) rooms[pair[0]] = pair[1];
  fstarRuntimeState.at = Date.now();
  fstarRuntimeState.exhaustedRooms = exhaustedRooms;
  fstarRuntimeState.activeRooms = activeRooms;
  fstarRuntimeState.exhausted = exhaustedRooms > 0 && activeRooms === 0;
  fstarRuntimeState.allExhausted = exhaustedRooms > 0 && activeRooms === 0;
  if (Object.keys(rooms).length) {
    fstarSharedCache.height = height; fstarSharedCache.at = Date.now(); fstarSharedCache.rooms = rooms;
  }
  return rooms;
}

// ---------------- 启动排水: 解决重启后 nonce 脏数据 ----------------
// 崩溃/重启后内存中维护的 nonce 丢失，若上一笔交易还在 mempool，
// RPC 的 pending nonce 可能尚未更新 -> 直接发会 nonce too low 或覆盖前一笔。
// 这里在启动(或重启)后先等 pending == latest，确认没有在途交易再开始。
async function drainPending(inst) {
  const t0 = Date.now();
  try {
    let latest = Number(await mgr.rpc(p => p.getTransactionCount(inst.address, 'latest')));
    let pending = Number(await mgr.rpc(p => p.getTransactionCount(inst.address, 'pending')));
    if (pending <= latest) { inst.nonce = pending; return; }
    warn(inst.address, `检测到 ${pending - latest} 笔在途交易，等待其确认后再开始(最多 ${Math.round(CFG.STARTUP_DRAIN_MS / 1000)}s)...`);
    while (Date.now() - t0 < CFG.STARTUP_DRAIN_MS) {
      await sleep(2000);
      latest = Number(await mgr.rpc(p => p.getTransactionCount(inst.address, 'latest')));
      pending = Number(await mgr.rpc(p => p.getTransactionCount(inst.address, 'pending')));
      if (pending <= latest) {
        inst.nonce = pending;
        ok(inst.address, `在途交易已清空，起始 nonce=${pending}`);
        return;
      }
    }
    warn(inst.address, `排水超时，仍有 ${pending - latest} 笔在途；改用 pending nonce=${pending} 并继续(失败会自动重试)`);
    inst.nonce = pending;
  } catch (e) {
    warn(inst.address, `排水检查失败，按运行时获取 nonce 处理: ${formatError(e).slice(0, 140)}`);
    inst.nonce = null;
  }
}

// ---------------- 每日场次限制 ----------------
// 计数持久化到 entry-counter.json，按本地日期切天，重启不清零。
// 全局 DAILY_ENTRY_LIMIT 限制所有账号总和；账号 conf.DAILY_ENTRY_LIMIT 单独限制该账号(0=不额外限制)。
const ENTRY_COUNTER_FILE = path.join(ROOT, 'entry-counter.json');
// v1.14.0: 日界统一为 UTC+8(与官方 dailyRoundLimit 的 todayRoundsDay 一致)，并记录时间戳用于每日限制追踪。
// 保持函数自包含(不依赖外部常量)，单测按函数名抽取时可独立运行。
function todayKey() {
  const d = new Date(Date.now() + 8 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}
function readEntryCounter() {
  const today = todayKey();
  try {
    const o = JSON.parse(fs.readFileSync(ENTRY_COUNTER_FILE, 'utf8'));
    if (o && o.date === today && typeof o.total === 'number' && o.accounts && typeof o.accounts === 'object') return o;
  } catch (e) { /* 文件不存在/损坏 -> 从零开始 */ }
  return { date: today, total: 0, accounts: {} };
}
function writeEntryCounter(c) {
  const tmp = ENTRY_COUNTER_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(c));
    fs.renameSync(tmp, ENTRY_COUNTER_FILE);
  } catch (e) {
    // 写失败不能影响抢单，但不能让计数丢失导致超限 -> 至少在内存里记住
    warnOnce('SYS', '每日场次计数写入失败: ' + formatError(e).slice(0, 100), 60000);
    try { fs.unlinkSync(tmp); } catch (e2) { }
  }
}
// v1.11.0 每日场次语义: 数值 0 就是 0 场(不允许入场)；"不限"必须通过 *_ENABLED=false 关闭限制。
// 每账号(wallets.json): DAILY_ENTRY_LIMIT_ENABLED = undefined 跟随全局 / false 该账号不限 / true 用 DAILY_ENTRY_LIMIT(0 合法)
// 兼容旧 wallets.json: 只有 DAILY_ENTRY_LIMIT>0 且没写 ENABLED 时，视为该账号独立上限。
// 返回 {allowed, reason, used, limit}；限制关闭时直接放行，零开销。
function checkEntryLimit(inst) {
  const gOn = CFG.DAILY_ENTRY_LIMIT_ENABLED === true;
  const global = gOn ? Math.max(0, Math.floor(Number(CFG.DAILY_ENTRY_LIMIT) || 0)) : 0;
  const conf = (inst && inst.conf) || {};
  let aOn = false, acct = 0;
  if (conf.DAILY_ENTRY_LIMIT_ENABLED !== undefined && conf.DAILY_ENTRY_LIMIT_ENABLED !== null) {
    aOn = conf.DAILY_ENTRY_LIMIT_ENABLED === true;
    if (aOn) acct = Math.max(0, Math.floor(Number(conf.DAILY_ENTRY_LIMIT) || 0));
  } else if (conf.DAILY_ENTRY_LIMIT !== undefined && conf.DAILY_ENTRY_LIMIT !== null && conf.DAILY_ENTRY_LIMIT !== '' && Number(conf.DAILY_ENTRY_LIMIT) > 0) {
    aOn = true; acct = Math.max(0, Math.floor(Number(conf.DAILY_ENTRY_LIMIT)));
  }
  if (!gOn && !aOn) return { allowed: true, global: 0, acct: 0 };
  const c = readEntryCounter();
  const aUsed = inst ? (c.accounts[inst.address] || 0) : 0;
  if (gOn && c.total >= global) {
    return { allowed: false, reason: global === 0 ? '全局每日场次限制为 0 场(不允许入场；要不限请关闭每日场次限制)' : `全局每日 ${global} 场已用完(今日 ${c.total})`, used: c.total, limit: global };
  }
  if (aOn && aUsed >= acct) {
    return { allowed: false, reason: acct === 0 ? '本账号每日场次限制为 0 场(不允许入场；要跟随全局请清除账号限制)' : `本账号每日 ${acct} 场已用完(今日 ${aUsed})`, used: aUsed, limit: acct };
  }
  return { allowed: true, global, acct, used: c.total, aUsed };
}
// 入场成功后调用(确认 status=1)；写入失败也不阻断，仅告警。
function recordEntry(inst) {
  if (DRY_RUN) return null;   // 演练不上链，不计入真实场次
  const c = readEntryCounter();
  c.total = (c.total || 0) + 1;
  const nowIso = new Date().toISOString();
  c.updatedAt = nowIso; c.lastEntryAt = nowIso;
  c.accountsAt = c.accountsAt || {};
  c.accounts = c.accounts || {};
  if (inst && inst.address) { c.accounts[inst.address] = (c.accounts[inst.address] || 0) + 1; c.accountsAt[inst.address] = nowIso; }
  c.entries = Array.isArray(c.entries) ? c.entries : [];
  c.entries.push({ at: nowIso, day: todayKey(), address: inst && inst.address ? inst.address : null, scope: 'v9' });
  if (c.entries.length > 500) c.entries = c.entries.slice(-200);
  writeEntryCounter(c);
  return c;
}

// v1.9.0: FStar 每日场次是独立计数（不占母币 V9 的 DAILY_ENTRY_LIMIT，也不受其限制）。
// 0 = 不额外限制（FStar 链上每日放场额度、每地址每轮 1 席、官方熔断始终有效）。
const FSTAR_COUNTER_FILE = path.join(ROOT, 'fstar-entry-counter.json');
function readFStarEntryCounter() {
  const today = todayKey();
  try {
    const o = JSON.parse(fs.readFileSync(FSTAR_COUNTER_FILE, 'utf8'));
    if (o && o.date === today && typeof o.total === 'number' && o.accounts && typeof o.accounts === 'object') return o;
  } catch (e) { /* 不存在/损坏 -> 从零开始 */ }
  return { date: today, total: 0, accounts: {} };
}
function writeFStarEntryCounter(c) {
  const tmp = FSTAR_COUNTER_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(c));
    fs.renameSync(tmp, FSTAR_COUNTER_FILE);
  } catch (e) {
    warnOnce('SYS', 'FStar 每日场次计数写入失败: ' + formatError(e).slice(0, 100), 60000);
    try { fs.unlinkSync(tmp); } catch (e2) { }
  }
}
// v1.11.0: FSTAR_DAILY_ENTRY_LIMIT_ENABLED=false 才是不限；开启时数值 0 就是 0 场(不允许入场)。
function checkFStarEntryLimit(inst) {
  if (CFG.FSTAR_DAILY_ENTRY_LIMIT_ENABLED !== true) return { allowed: true, limit: 0 };
  const limit = Math.max(0, Math.floor(Number(CFG.FSTAR_DAILY_ENTRY_LIMIT) || 0));
  const c = readFStarEntryCounter();
  if (c.total >= limit) return { allowed: false, reason: limit === 0 ? 'FStar 每日场次限制为 0 场(不允许入场；要不限请关闭限制)' : `FStar 每日 ${limit} 场已用完(今日 ${c.total})`, used: c.total, limit };
  return { allowed: true, used: c.total, limit };
}
function recordFStarEntry(inst) {
  if (DRY_RUN) return null;
  const c = readFStarEntryCounter();
  c.total = (c.total || 0) + 1;
  const nowIso = new Date().toISOString();
  c.updatedAt = nowIso; c.lastEntryAt = nowIso;
  c.accountsAt = c.accountsAt || {};
  if (inst && inst.address) { c.accounts[inst.address] = (c.accounts[inst.address] || 0) + 1; c.accountsAt[inst.address] = nowIso; }
  c.entries = Array.isArray(c.entries) ? c.entries : [];
  c.entries.push({ at: nowIso, day: todayKey(), address: inst && inst.address ? inst.address : null, scope: 'fstar' });
  if (c.entries.length > 500) c.entries = c.entries.slice(-200);
  writeFStarEntryCounter(c);
  return c;
}

// ---------------- 抢单 ----------------
async function getExpectedRound(inst, room) {
  try {
    const r = BigInt(await readConsensus(p => queueOf(p).expectedRound(room), 'expectedRound', inst.node));
    if (r <= 0n) {
      warnOnce(inst.address, `[房间${room}] expectedRound=0（本轮尚未开放），跳过`, 60000);
      return null;
    }
    return r;
  } catch (e) {
    warnOnce(inst.address, `[房间${room}] 读取 V9 expectedRound 失败，跳过: ${formatError(e).slice(0, 140)}`, 30000);
    return null;
  }
}
// V9 母币分支(独立函数: 由 snipeWithState 与 FStar 分支并行执行)
async function snipeV9WithState(inst, rooms) {
  for (const room of CFG.ROOMS) {
    const st = rooms[room];
    if (!st) continue;
    const count = st.count;
    if (st.state !== 0) continue;                    // 0=进行中
    if (count < inst.min || count >= inst.max) continue;

    const now = Math.floor(Date.now() / 1000);
    if (now < st.startTime + inst.delayMs / 1000) continue;

    const key = `${room}:${st.rId}`;
    if (inst.acted.has(key)) continue;
    if (!st.enabled) { warnOnce(inst.address, `${roomLabel(room, st.ticketPrice)} 已停用，跳过`, 300000); continue; }
    // v1.14.0 #3: 钱包被标记"达到官方每日限制"(仅标记当天，次日 UTC+8 自动取消)期间跳过入场，第二天自动恢复
    if (isWalletDailyLimited(inst, 'v9')) {
      warnOnce(inst.address, `[${roomLabel(room, st.ticketPrice)}] 跳过入场: 钱包每日限制标记中(V9 官方每日限制, 至 ${inst.dailyLimited ? new Date(inst.dailyLimited.until).toISOString() : '次日'} UTC+8 自动取消)`, 300000);
      continue;
    }
    // v1.10.0: 官方 V9 每日场次上限已满(UTC+8 日界)：不再申请许可，也不发必然 revert 的交易
    if (st.dailyLimitReached) {
      warnOnce(inst.address, `[${roomLabel(room, st.ticketPrice)}] V9 官方每日场次已用完(${st.todayRounds}/${st.dailyLimit})，跳过本轮，次日(UTC+8)自动重置`, 300000);
      // v1.14.0 #3: 达到官方每日限制 → 钱包标记为不可用(只标记一天，第二天 UTC+8 00:00 自动取消)
      markWalletDailyLimited(inst, { scope: 'v9', reason: `V9 官方每日场次已用完(${st.todayRounds}/${st.dailyLimit})` });
      continue;
    }
    // 注意不能用 !st.ticketPrice 判断: 0n 在 JS 里是 falsy，票价真为 0 时会被误判成"读不到票价"
    if (st.ticketPrice === null || st.ticketPrice === undefined) {
      errOnce(inst.address, `[房间${room}] 读不到票价(roomConfigs 返回空)，跳过本轮。排查: 该房间是否已在链上配置`, 300000);
      continue;
    }
    const tag = roomLabel(room, st.ticketPrice);

    // v1.9.0: 官方 V9 风控熔断期间不发起新入场（读取失败按熔断处理）。
    if (await isCircuitTripped('v9')) continue;

    // v1.11.0: 每日场次限制提前到资金/授权之前检查 —— 达到上限(含 0 场)时不再白白发授权交易，零交易跳过。
    const lim = checkEntryLimit(inst);
    if (!lim.allowed) {
      warnOnce(inst.address, `[${tag}] 跳过入场: ${lim.reason}`, 300000);
      continue;
    }

    if (!(await ensureFunds(inst, st.ticketPrice, room))) { continue; }

    // v1.9.0: V9 入场必须先取得官方一次性许可。许可绑定 expectedRound(room)；
    // 任何失败都只跳过本轮，不提交不带许可的旧 enterQueue 交易。
    const expRound = await getExpectedRound(inst, room);
    if (expRound === null) continue;
    let v9permit = null;
    // v1.12.0: 代理容量闸门 + 经代理出口 + 证据归因（未配置代理池时 = 旧行为直连）
    const pr = await acquirePermitViaOps(inst, { profile: 'v9', room, expectedRound: expRound.toString(), tag });
    if (pr.queued) continue;   // 代理容量已满 → 本轮排队等待冷却/轮换（不会在同一 IP 超额发证）
    if (!pr.ok) {
      if (V9OPS && typeof V9OPS.isDailyLimitError === 'function' && V9OPS.isDailyLimitError(pr.error)) {
        markWalletDailyLimited(inst, { scope: 'v9', reason: 'V9 许可接口返回官方每日限制: ' + formatError(pr.error).slice(0, 120) });
        warnOnce(inst.address, `[${tag}] V9 官方每日限制(许可接口) → 钱包标记每日限制(仅标记一天，次日 UTC+8 自动取消)`, 300000);
        continue;
      }
      warnOnce(inst.address, `[${tag}] V9 许可申请失败，本轮跳过(未发交易): ${formatError(pr.error).slice(0, 200)}`, 30000);
      continue;
    }
    v9permit = pr;
    if (!v9permit || !v9permit.permit || !v9permit.signature) {
      warnOnce(inst.address, `[${tag}] V9 许可响应不完整，本轮跳过`, 30000);
      continue;
    }
    inst.acted.add(key);
    const txRes = await sendTxResult(inst, {
      label: `[${tag}] V9 许可入场(当前 ${count} 人, 轮次 ${expRound})`,
      contract: inst.queue,
      method: 'enterQueueWithPermit',
      args: [
        room,
        inst.referrer,
        [v9permit.permit.player, v9permit.permit.room, BigInt(v9permit.permit.round), BigInt(v9permit.permit.expiry), BigInt(v9permit.permit.nonce)],
        v9permit.signature
      ]
    });
    if (txRes.ok) recordEntry(inst);       // 确认上链成功才计场次
    else if (txRes.failure === 'daily-limit') {
      // v1.14.0 #3: 链上 revert "daily round limit" → 官方每日限制 → 钱包标记仅当天
      markWalletDailyLimited(inst, { scope: 'v9', reason: `V9 链上 revert: daily round limit (${tag})` });
      info(inst.address, `[${tag}] V9 入场被链上每日限制拒绝(daily round limit) → 钱包标记每日限制(仅标记一天，次日 UTC+8 自动取消)`);
    } else if (txRes.failure === 'business-permanent') {
      // v1.10.0: 链上业务规则明确拒绝(已入场/已满/每日上限等) —— 保留 acted，本轮不再重复申请许可
      info(inst.address, `[${tag}] V9 入场被链上业务规则拒绝，本轮不再重试(不重复申请许可)`);
    } else inst.acted.delete(key);     // 其他失败(许可/网络/超时)允许下一块重试
  }
}
async function snipeWithState(inst, rooms, fstarRooms = null) {
  // v1.13.0 (2.txt): 只有游戏钱包参与入场；资金账户(列表账号)只出资，严禁直接用于游戏。
  // 日终已归集(swept)/被隔离(quarantined)的钱包在重新注资前也不入场。
  if (!inst || inst.busy || !inst.canPlay || inst.quarantined || inst.swept) return;
  inst.busy = true;
  try {
    // v1.11.0: 子母币同时开场时【并行处理】，不再先跑完 V9 再跑 FStar。
    // 许可申请/浏览器页面请求等网络等待两路同时进行；真正发交易时由 inst.mutex 串行，nonce 仍安全。
    const runV9 = (async () => {
      if (!rooms) return;
      try { await snipeV9WithState(inst, rooms); }
      catch (e) {
        err(inst.address, '抢单流程异常: ' + formatError(e));
        err(inst.address, '抢单流程排查: 若持续报错，先用 --selftest 检查合约地址/ABI/余额/授权');
      }
    })();
    // v1.9.0: 子币 FStar（星辰计划）在同一账号/同一脚本/同一受管浏览器中联动入场。
    // 它使用自己的房间、FTS 门票、FStar 许可 API 与 FStar 风控；失败不阻塞母币 V9。
    const runFstar = (async () => {
      if (!(CFG.FSTAR_ENABLED && fstarRooms)) return;
      try { await snipeFStarWithState(inst, fstarRooms); }
      catch (e) { err(inst.address, 'FStar 抢场异常(不影响 V9): ' + formatError(e)); }
    })();
    await Promise.all([runV9, runFstar]);
  } finally {
    inst.busy = false;
    if (inst.acted.size > 300) inst.acted = new Set([...inst.acted].slice(-100));
    if (inst.fstarActed && inst.fstarActed.size > 300) inst.fstarActed = new Set([...inst.fstarActed].slice(-100));
  }
}

// ---------------- v1.9.0: FStar（FTS STAR 星辰计划）入场 ----------------
// 官方流程（2026-12-19 从 /fstar/ bundle 核对）：
//   /api/fstar-permit challenge → personal_sign → session(24h) → permit(403 CAPTCHA_REQUIRED/FAILED)
//   → 校验 expectedRound(room) → FStar lotteryQueue.enterQueueWithPermit(room, permitTuple, signature)
// 门票是用母币 FTS 支付，需先把**恰好本轮票价**的 FTS 授权给 FStar 队列；FStar 无 referrer 参数。
async function ensureFStarFunds(inst, ticketFts, room) {
  const tag = fstarRoomLabel(room, ticketFts);
  let bal = 0n;
  try {
    bal = BigInt(await readConsensus(p => fstarFtsOf(p).balanceOf(inst.address), 'ftsBalance', inst.node));
  } catch (e) {
    warnOnce(inst.address, `[${tag}] 读取 FTS(母币门票)余额失败: ${formatError(e).slice(0, 140)}`, 60000);
    return false;
  }
  if (bal < ticketFts) {
    // v1.13.0 (2.txt): 游戏钱包缺 FTS 门票 → 先由所属资金账户(列表账号)按需补足差额
    if (CFG.GAME_WALLET_TOPUP && inst.canPlay) {
      const short = ticketFts - bal;
      const topped = await funderTopUp(inst, { fts: short, reason: `FStar 门票 ${tag}` });
      if (topped) { try { bal = BigInt(await readConsensus(p => fstarFtsOf(p).balanceOf(inst.address), 'ftsBalance', inst.node)); } catch (e) { } }
    }
    // v1.11.0: 灵活资金决策覆盖子币 FTS 流转 —— 打 FStar 缺 FTS 时同样从富余账号凑
    if (bal < ticketFts && CFG.FLEX_ENABLED) {
      await tryFlexTopUp(inst, 0n, 0n, ticketFts);
      try { bal = BigInt(await readConsensus(p => fstarFtsOf(p).balanceOf(inst.address), 'ftsBalance', inst.node)); } catch (e) { }
    }
    if (bal < ticketFts) {
      warnOnce(inst.address, `[${tag}] FTS 余额不足: 本轮需要 ${ethers.formatUnits(ticketFts, 18)} FTS，当前 ${ethers.formatUnits(bal, 18)} -> 跳过 FStar 本轮（不影响 V9 母币）`, 300000);
      return false;
    }
  }
  // BNB gas 只用于发交易；沿用 V9 的 60s 缓存。不足时同样走灵活决策匀 gas。
  try {
    if (!inst.bnbCache || Date.now() - inst.bnbCache.at > 60000) {
      inst.bnbCache = { at: Date.now(), v: await mgr.rpc(p => p.getBalance(inst.address), null, inst.node) };
    }
    const gasNeed = ethers.parseEther(String(CFG.MIN_BNB_GAS));
    if (inst.bnbCache.v < gasNeed) {
      if (CFG.GAME_WALLET_TOPUP && inst.canPlay) {
        const shortB = gasNeed - inst.bnbCache.v;
        const wantB = shortB + shortB / 5n;
        const topped = await funderTopUp(inst, { bnb: wantB, reason: `gas ${tag}` });
        if (topped) inst.bnbCache = { at: Date.now(), v: await mgr.rpc(p => p.getBalance(inst.address), null, inst.node) };
      }
      if (inst.bnbCache.v < gasNeed && CFG.FLEX_ENABLED) {
        await tryFlexTopUp(inst, 0n, gasNeed, 0n);
        inst.bnbCache = { at: Date.now(), v: await mgr.rpc(p => p.getBalance(inst.address), null, inst.node) };
      }
    }
    if (inst.bnbCache.v < gasNeed) warnOnce(inst.address, `[${tag}] BNB 余额偏低(gas): ${ethers.formatEther(inst.bnbCache.v)} BNB（建议 > ${CFG.MIN_BNB_GAS}）`, 300000);
  } catch (e) { /* 非致命 */ }
  let allowance = 0n;
  try {
    allowance = BigInt(await readConsensus(p => fstarFtsOf(p).allowance(inst.address, CFG.FSTAR_QUEUE_ADDR), 'ftsAllowance', inst.node));
  } catch (e) {
    warnOnce(inst.address, `[${tag}] 读取 FTS 授权失败: ${formatError(e).slice(0, 140)}`, 60000);
    return false;
  }
  if (allowance >= ticketFts) return true;
  // v1.11.0: 与 V9 统一授权策略 —— 默认无限授权 MaxUint256；被拒回落官网页面默认档位(10 场票价)
  const ok = await approveEntryAllowance(inst, {
    tag, label: 'FTS', tokenContract: inst.ftsToken, spender: CFG.FSTAR_QUEUE_ADDR,
    ticketPrice: ticketFts, bal, need: ticketFts, allowance, isFstar: true
  });
  if (!ok) warnOnce(inst.address, `[${tag}] FTS 授权失败，本轮跳过 FStar（不影响 V9）`, 60000);
  return ok;
}

async function snipeFStarWithState(inst, rooms) {
  if (!inst || !CFG.FSTAR_ENABLED || !rooms) return;
  if (!inst.fstarActed) inst.fstarActed = new Set();
  // v1.14.0 #3: 钱包处于 FStar 官方每日限制标记中(仅标记当天，次日 UTC+8 自动取消) → 今日不再尝试
  if (isWalletDailyLimited(inst, 'fstar')) {
    warnOnce(inst.address, `[FStar] 跳过 FStar 入场: 钱包每日限制标记中(FStar 官方每日限制, 至 ${inst.dailyLimited ? new Date(inst.dailyLimited.until).toISOString() : '次日'} UTC+8 自动取消)`, 300000);
    return;
  }
  // 官方每日场次已用完(所有启用房间 roundsRemainingToday=0) → 钱包标记每日限制，仅标记一天
  if (!Object.keys(rooms).length && fstarRuntimeState.allExhausted && Date.now() - fstarRuntimeState.at < 15000) {
    markWalletDailyLimited(inst, { scope: 'fstar', reason: 'FStar 官方每日场次已用完(roundsRemainingToday=0)' });
    warnOnce(inst.address, '[FStar] 官方每日场次已用完(roundsRemainingToday=0) → 钱包标记每日限制(仅标记一天，次日 UTC+8 自动取消)', 300000);
    return;
  }
  for (const room of CFG.FSTAR_ROOMS) {
    const st = rooms[room];
    if (!st) continue;
    if (st.state !== 0) continue;                         // 0=开放入场
    if (st.maxCapacity && st.count >= st.maxCapacity) continue;
    if (st.count < inst.min || st.count >= inst.max) continue;   // 与 V9 共用抢位区间
    const now = Math.floor(Date.now() / 1000);
    if (now < st.startTime + inst.delayMs / 1000) continue;      // 与 V9 共用延迟设置
    const key = `${room}:${st.rId}`;
    if (inst.fstarActed.has(key)) continue;
    if (st.ticketFts === null || st.ticketFts === undefined) continue;
    const ticketFts = BigInt(st.ticketFts);
    if (ticketFts <= 0n) continue;
    const tag = fstarRoomLabel(room, ticketFts);

    if (await isCircuitTripped('fstar')) continue;
    const lim = checkFStarEntryLimit(inst);
    if (!lim.allowed) {
      warnOnce(inst.address, `[${tag}] 跳过 FStar 入场: ${lim.reason}`, 300000);
      continue;
    }
    // 每轮每地址 1 席：开奖前先链上确认未参加过本轮，避免把普通 revert 当故障刷屏。
    try {
      const joined = await mgr.rpc(p => fstarQueueOf(p).getUserRoundStatus(room, st.rId, inst.address), null, inst.node);
      if (joined && joined.joined) { inst.fstarActed.add(key); continue; }
    } catch (e) {
      warnOnce(inst.address, `[${tag}] 读取 FStar 本轮参与状态失败，本轮跳过: ${formatError(e).slice(0, 140)}`, 60000);
      continue;
    }

    if (!(await ensureFStarFunds(inst, ticketFts, room))) continue;

    let permit = null;
    // v1.12.0: 代理容量闸门 + 经代理出口 + 证据归因（与 V9 共用同一代理池/容量计数）
    const fpr = await acquirePermitViaOps(inst, { profile: 'fstar', room, expectedRound: String(st.rId), tag });
    if (fpr.queued) continue;
    if (!fpr.ok) {
      if (V9OPS && typeof V9OPS.isDailyLimitError === 'function' && V9OPS.isDailyLimitError(fpr.error)) {
        markWalletDailyLimited(inst, { scope: 'fstar', reason: 'FStar 许可接口返回官方每日限制: ' + formatError(fpr.error).slice(0, 120) });
        warnOnce(inst.address, `[${tag}] FStar 官方每日限制(许可接口) → 钱包标记每日限制(仅标记一天，次日 UTC+8 自动取消)`, 300000);
        continue;
      }
      warnOnce(inst.address, `[${tag}] FStar 许可申请失败，本轮跳过(未发交易): ${formatError(fpr.error).slice(0, 200)}`, 30000);
      continue;
    }
    permit = fpr;
    if (!permit || !permit.permit || !permit.signature) {
      warnOnce(inst.address, `[${tag}] FStar 许可响应不完整，本轮跳过`, 30000);
      continue;
    }
    inst.fstarActed.add(key);
    // FStar 的 enterQueueWithPermit 没有 referrer 参数；签名许可绑 player/room/round/expiry/nonce。
    const txRes = await sendTxResult(inst, {
      label: `[${tag}] FStar 许可入场(当前 ${st.count} 人, 轮次 ${st.rId})`,
      contract: inst.fstarQueue,
      method: 'enterQueueWithPermit',
      args: [
        room,
        [permit.permit.player, permit.permit.room, BigInt(permit.permit.round), BigInt(permit.permit.expiry), BigInt(permit.permit.nonce)],
        permit.signature
      ]
    });
    if (txRes.ok) recordFStarEntry(inst);
    else if (txRes.failure === 'daily-limit') {
      markWalletDailyLimited(inst, { scope: 'fstar', reason: `FStar 链上 revert: daily round limit (${tag})` });
      info(inst.address, `[${tag}] FStar 入场被链上每日限制拒绝(daily round limit) → 钱包标记每日限制(仅标记一天，次日 UTC+8 自动取消)`);
    } else if (txRes.failure === 'business-permanent') {
      info(inst.address, `[${tag}] FStar 入场被链上业务规则拒绝，本轮不再重试(不重复申请许可)`);
    } else inst.fstarActed.delete(key);
  }
}

// ---------------- 领取返利 ----------------
// roundInfo 全局缓存: 已结算轮次的信息永远不变，同一个 (房间,轮次) 只查一次。
// 多账号共享这份缓存，请求量从 O(账号 × 房间 × 轮次) 降到 O(房间 × 轮次)。
const roundInfoCache = new Map();
async function getRoundInfo(inst, room, r) {
  const key = `${room}:${r}`;
  const hit = roundInfoCache.get(key);
  // 已结算(state!=0) -> 永久复用；进行中 -> 10 秒内复用
  if (hit && (hit.settled || Date.now() - hit.at < 10000)) return hit;
  const info2 = await mgr.rpc(p => queueOf(p).roundInfo(room, r), null, inst && inst.node);
  const state = Number(info2.state);
  const rec = {
    at: Date.now(),
    count: Number(info2.count),
    state,
    winners: (info2.winners || []).map(w => String(w).toLowerCase()),
    settled: state !== 0
  };
  roundInfoCache.set(key, rec);
  if (roundInfoCache.size > 3000) {
    [...roundInfoCache.keys()].slice(0, 1000).forEach(k => roundInfoCache.delete(k));
  }
  return rec;
}

// 领取失败退避: 同一 (房间,轮次) 反复 revert 时，避免每 20 秒重发一笔交易白烧 gas。
// 连续失败次数越多，冷却越久(指数退避，封顶 30 分钟)。成功/业务终态会清除。
const claimFail = new Map();   // key = address:room:round -> {n, until}
function claimCooling(inst, ck) {
  const k = inst.address + ':' + ck;
  const v = claimFail.get(k);
  return v && v.until > Date.now();
}
function claimMarkFail(inst, ck) {
  const k = inst.address + ':' + ck;
  const v = claimFail.get(k) || { n: 0, until: 0 };
  v.n++;
  // 1次=30s, 2次=2min, 3次=8min... 封顶30min
  v.until = Date.now() + Math.min(30 * 60000, 30000 * Math.pow(4, v.n - 1));
  claimFail.set(k, v);
  if (claimFail.size > 3000) { const now = Date.now(); for (const [kk, vv] of claimFail) if (vv.until < now) claimFail.delete(kk); }
}
function claimClearFail(inst, ck) { claimFail.delete(inst.address + ':' + ck); }

async function claimLoop(inst) {
  while (true) {
    try {
      for (const room of CFG.ROOMS) {
        let rId = NaN;
        try {
          rId = Number(await mgr.rpc(p => queueOf(p).currentRound(room), null, inst.node));
        } catch (e) {
          // 读当前轮次失败(多半是 DNS/网络抖动)不能让整个领取流程中断，
          // 否则一个房间失败会把其他房间该领的钱也一起拖没。
          if (isNetworkErr(e)) warnOnce(inst.address, `[房间${room}] 读取当前轮次失败(网络)，本轮跳过稍后重试: ${formatError(e).slice(0, 120)}`, 60000);
          else err(inst.address, `[房间${room}] 读取当前轮次失败: ${formatError(e)}`);
          continue;
        }
        // v1.8.6: 轮次编号从 1 开始(currentRound=0 = 还没开过任何轮)。
        // 旧写法 rId=0 时仍会扫 round 0，roundInfo(room,0) 必然 revert，
        // 每 20 秒白打一次 RPC 还刷一条错误日志。
        if (!Number.isFinite(rId) || rId <= 0) continue;
        const start = Math.max(1, rId - CFG.CLAIM_LOOKBACK);
        // 重要: 不再用 state === 2 过滤。进行中(state 0)的轮次同样可能允许退款，
        // 只按 "本轮有人(count>0) 且 我不是中奖者" 粗筛，能不能领一律交给
        // staticCall 预检决定 —— 这样才不会漏掉任何一笔退款。
        // 注意用 <= : 当前轮次(rId)也要扫。
        let netErrs = 0;
        for (let r = start; r <= rId; r++) {
          const ck = `${room}:${r}`;
          // 已处理过的轮次直接跳过，连 roundInfo 都不查 —— 这是省掉绝大部分请求的关键
          if (inst.claimed.has(ck)) continue;
          // 连续 revert 的轮次在冷却期内跳过，避免每 20 秒重发交易白烧 gas
          if (claimCooling(inst, ck)) continue;
          let rec;
          try { rec = await getRoundInfo(inst, room, r); }
          catch (e) {
            // 网络断了就别硬扫剩下的几十轮了，换节点、本轮房间直接跳过
            if (isNetworkErr(e)) {
              netErrs++;
              if (netErrs >= 2) { warnOnce(inst.address, `[房间${room}] 连续读取轮次失败(网络)，本轮跳过`, 60000); break; }
            }
            continue;
          }
          netErrs = 0;
          if (rec.count <= 0) continue;         // 空轮次，无人可退
          const isWinner = rec.winners.includes(inst.address.toLowerCase());

          // 中奖者: v8 的奖励是"矿机额度"(claimWin)，不再是退款。
          // 注意: 中奖与否由 Chainlink VRF 随机决定，客户端无法干预，只能决定领不领。
          if (isWinner) {
            if (!CFG.CLAIM_WIN) {
              if (rec.state !== 0) inst.claimed.add(ck);
              continue;
            }
            // v1.11.0: minFtsOut 不再固定 0 —— 与官网一致取 max(协议下限 winClaimFloorFts, USDT→FTS 报价×(1-滑点))
            let cfgRoom = null;
            try { cfgRoom = await getRoomCfg(room); } catch (e) { }
            const minFtsOut = await computeV9ClaimWinMinOut(inst, room, cfgRoom && cfgRoom.ticketPrice ? BigInt(cfgRoom.ticketPrice) : 0n);
            let canWin = true;
            try {
              await mgr.rpc(p => queueOf(p).claimWin.staticCall(room, r, minFtsOut, { from: inst.address }), null, inst.node);
            } catch (e) {
              canWin = false;
              const hardFail = e.code === 'CALL_EXCEPTION' || decodeRevert(e) !== null;
              // 仅当 revert 明确是终态(already claimed / 不在本轮 / 非中奖者)才永久跳过；
              // 窗口未开、资金不足、未知原因一律保留，等条件恢复后重试(否则钱到位也永远不领)。
              if (hardFail && rec.state !== 0 && isTerminalClaimSkipReason(e)) inst.claimed.add(ck);
              else if (hardFail) warnOnce(inst.address, `[房间${room}] 轮次${r} 中奖暂不可领(窗口/资金/未知)，保留稍后重试: ${formatError(e).slice(0, 120)}`, 120000);
              else warnOnce(inst.address, `[房间${room}] 轮次${r} 中奖预检遇到网络问题，稍后重试: ${formatError(e).slice(0, 120)}`, 60000);
            }
            if (!canWin) continue;
            const okWin = await sendTx(inst, {
              label: `[房间${room}] 领取中奖额度 轮次${r}(minFts=${minFtsOut})`,
              contract: inst.queue,
              method: 'claimWin',
              args: [room, r, minFtsOut],
              noWait: true,
              onFailed: () => { inst.claimed.delete(ck); claimMarkFail(inst, ck); }
            });
            if (okWin) { inst.claimed.add(ck); claimClearFail(inst, ck); }
            continue;
          }

          // 预检: 不报错就说明可领。报错(Queue: not in round / claimed 等)静默跳过
          let claimable = true;
          let method = 'claimRefundAndAirdrop';
          try {
            await mgr.rpc(p => queueOf(p).claimRefundAndAirdrop.staticCall(room, r, { from: inst.address }), null, inst.node);
          } catch (e) {
            const hardFail = e.code === 'CALL_EXCEPTION' || decodeRevert(e) !== null;
            if (!hardFail) {
              claimable = false;
              warnOnce(inst.address, `[房间${room}] 轮次${r} 预检遇到网络问题，稍后重试(不标记已领): ${formatError(e).slice(0, 120)}`, 60000);
            } else if (rec.state !== 0 && isTerminalClaimSkipReason(e)) {
              // v1.8.6: 终态短路。第一个方法的 revert 已是终态(not in round / already claimed /
              // not eligible…)，claimRefundOnly 必然同样失败 —— 旧逻辑仍会再打一次 staticCall，
              // 100 账号首轮扫描风暴里这类注定失败的调用占一半(真实链压测 ≈4000 次冗余请求，
              // 是公共节点限流的直接诱因)。终态判定与下方 claimRefundOnly 分支完全同一套正则，
              // 语义不变: 可恢复 revert(如超时轮的 "not refunding")仍会走 claimRefundOnly。
              claimable = false;
              inst.claimed.add(ck);
            } else {
              // "退款+空投"不可用时，可能是超时全员退款轮次(只能退本金) -> 再试 claimRefundOnly
              try {
                await mgr.rpc(p => queueOf(p).claimRefundOnly.staticCall(room, r, { from: inst.address }), null, inst.node);
                method = 'claimRefundOnly';
              } catch (e2) {
                claimable = false;
                const hard2 = e2.code === 'CALL_EXCEPTION' || decodeRevert(e2) !== null;
                // 只有终态(already claimed / 不在本轮 / 无可退)才永久标记；
                // 资金不足、窗口未开、未知 revert 全部保留，钱到位后重试 —— 修复漏领主因。
                if (hard2 && rec.state !== 0 && isTerminalClaimSkipReason(e2)) inst.claimed.add(ck);
                else if (hard2) warnOnce(inst.address, `[房间${room}] 轮次${r} 退款暂不可领(窗口/资金/未知)，保留稍后重试: ${formatError(e2).slice(0, 120)}`, 120000);
                else warnOnce(inst.address, `[房间${room}] 轮次${r} 退款预检遇到网络问题，稍后重试(不标记已领): ${formatError(e2).slice(0, 120)}`, 60000);
              }
            }
          }
          if (!claimable) continue;

          // 领取不等上链: 广播成功即返回，确认在后台进行。
          // 这样领取不会占用 nonce 锁长达数十秒，抢单雷达始终在线。
          const okTx = await sendTx(inst, {
            label: method === 'claimRefundOnly'
              ? `[房间${room}] 领取退款 轮次${r}(state=${rec.state})`
              : `[房间${room}] 领取返利 轮次${r}(state=${rec.state})`,
            contract: inst.queue,
            method,
            args: [room, r],
            noWait: true,
            // 上链失败撤标记+退避: 撤标记保证不漏领，退避避免连续 revert 每 20 秒白烧 gas
            onFailed: () => { inst.claimed.delete(ck); claimMarkFail(inst, ck); }
          });
          if (okTx) { inst.claimed.add(ck); claimClearFail(inst, ck); }
          else errOnce(inst.address, `[房间${room}] 轮次${r} 预检通过但广播未成功，已保留标记会在下一轮重试(不会漏领)`, 60000);
        }
      }
    } catch (e) {
      if (isNetworkErr(e)) {
        // DNS 掉线/节点全挂: 属于网络层问题，换节点后继续，不要用"合约变了"误导排查
        warnOnce(inst.address, '领取流程遇到网络问题，已换节点，稍后自动重试: ' + formatError(e), 60000);
        await mgr.rotate();
      } else {
        err(inst.address, '领取流程异常: ' + formatError(e));
        errOnce(inst.address, '领取流程排查: currentRound/roundInfo 是否为预期格式; 合约地址或房间号是否变更', 60000);
      }
    }
    if (inst.claimed.size > 500) inst.claimed = new Set([...inst.claimed].slice(-200));
    // 纯定时扫描: 默认 20 秒一轮，随机抖动避免多账号同时打节点
    await sleep(CFG.CLAIM_INTERVAL_MS + Math.random() * 5000);
  }
}

// ---------------- v1.11.0: 领取(母币 V9 + 子币 FStar 统一机制) ----------------
// V9 中奖 claimWin 的 minFtsOut(与官网当前实现一致):
//   max(winClaimFloorFts(room) 协议下限, router.getAmountsOut(ticketPrice,[USDT,FTS]) 报价 × (1 - 滑点))
// 任何一步失败时降级: 只剩协议下限 → 用下限；全失败 → 0(旧行为，至少不阻断领取)。
async function computeV9ClaimWinMinOut(inst, room, ticketPrice) {
  const bps = BigInt(Math.min(5000, Math.max(0, Math.floor(Number(CFG.CLAIM_WIN_SLIPPAGE_BPS) || 300))));
  let floor = 0n, quote = 0n;
  try { floor = BigInt(await mgr.rpc(p => queueOf(p).winClaimFloorFts(room), null, inst.node)); } catch (e) { floor = 0n; }
  try {
    if (ticketPrice > 0n) {
      const router = await mgr.rpc(p => queueOf(p).router(), null, inst.node);
      if (router && String(router).toLowerCase() !== ZERO_ADDR) {
        const amounts = await mgr.rpc(p => contractFor(p, router, ROUTER_ABI).getAmountsOut(ticketPrice, [CFG.USDT_ADDR, CFG.FTS_TOKEN_ADDR]), null, inst.node);
        const out = BigInt((amounts && amounts[amounts.length - 1]) || 0n);
        quote = (out * (10000n - bps)) / 10000n;
      }
    }
  } catch (e) { quote = 0n; }
  if (floor > 0n && quote > 0n) return floor > quote ? floor : quote;
  if (floor > 0n) return floor;
  if (quote > 0n) return quote;
  return 0n;
}
// FStar 中奖 claimWin 的 minFstarBought(与官网实现一致):
//   buybackBps() → ftsIn = ticketFts × buybackBps / 10000 → router.getAmountsOut(ftsIn,[FTS,FSTAR]) × (1 - 滑点)
// 失败时与官网一样回落 1n(最小正值，不阻断领取)。
async function computeFStarClaimMinOut(inst, ticketFts) {
  const bps = BigInt(Math.min(5000, Math.max(0, Math.floor(Number(CFG.CLAIM_WIN_SLIPPAGE_BPS) || 300))));
  try {
    let buyback = 6000n;
    try {
      const b = BigInt(await mgr.rpc(p => fstarQueueOf(p).buybackBps(), null, inst.node));
      if (b > 0n && b <= 10000n) buyback = b;
    } catch (e) { buyback = 6000n; }
    const ftsIn = (BigInt(ticketFts) * buyback) / 10000n;
    if (ftsIn <= 0n) return 1n;
    const router = await mgr.rpc(p => fstarQueueOf(p).router(), null, inst.node);
    if (!router || String(router).toLowerCase() === ZERO_ADDR) return 1n;
    const amounts = await mgr.rpc(p => contractFor(p, router, ROUTER_ABI).getAmountsOut(ftsIn, [CFG.FSTAR_FTS_ADDR, CFG.FSTAR_TOKEN_ADDR]), null, inst.node);
    const out = BigInt((amounts && amounts[amounts.length - 1]) || 0n);
    const min = (out * (10000n - bps)) / 10000n;
    return min > 0n ? min : 1n;
  } catch (e) { return 1n; }
}
// FStar 轮次信息缓存: getRoundInfo → state 0=开放中 1=开奖中 2=已开奖 3=退款中
const fstarRoundInfoCache = new Map();
async function getFStarRoundInfo(inst, room, r) {
  const key = `${room}:${r}`;
  const hit = fstarRoundInfoCache.get(key);
  if (hit && (hit.settled || Date.now() - hit.at < 10000)) return hit;
  const info = await mgr.rpc(p => fstarQueueOf(p).getRoundInfo(room, r), null, inst && inst.node);
  const state = Number(info.state);
  const rec = {
    at: Date.now(), state,
    entryCount: Number(info.entryCount),
    startTime: Number(info.startTime),
    winnerClaimDeadline: Number(info.winnerClaimDeadline),
    winners: (info.winners || []).map(w => String(w).toLowerCase()),
    settled: state !== 0 && state !== 1
  };
  fstarRoundInfoCache.set(key, rec);
  if (fstarRoundInfoCache.size > 3000) [...fstarRoundInfoCache.keys()].slice(0, 1000).forEach(k => fstarRoundInfoCache.delete(k));
  return rec;
}
// FStar 子币自动领取(v1.11.0): 与母币 claimLoop 同一套机制(定时扫描/节流冷却/终态短路/staticCall 预检/广播后后台确认)。
// 按官网前端逻辑:
//   state=2 已开奖 & 中奖 → claimWin(room, roundId, minFstarBought)；state=2 & 未中奖 → claimRefundAndAirdrop(room, roundId)
//   state=3 退款中 → claimRefundOnly(room, roundId)；state=0/1 未结算 → 跳过
//   结合 getUserRoundStatus 判断 joined / isWinner / refundClaimed / winClaimed，避免重复领取。
async function fstarClaimLoop(inst) {
  if (!inst.fstarClaimed) inst.fstarClaimed = new Set();
  while (true) {
    try {
      for (const room of CFG.FSTAR_ROOMS) {
        let latest = NaN;
        try {
          latest = Number(await mgr.rpc(p => fstarQueueOf(p).roundCount(room), null, inst.node));
        } catch (e) {
          try { latest = Number(await mgr.rpc(p => fstarQueueOf(p).expectedRound(room), null, inst.node)); }
          catch (e2) {
            if (isNetworkErr(e2)) warnOnce(inst.address, `[FStar·房间${room}] 读取轮次数失败(网络)，本轮跳过: ${formatError(e2).slice(0, 120)}`, 60000);
            else errOnce(inst.address, `[FStar·房间${room}] 读取轮次数失败: ${formatError(e2)}`, 60000);
            continue;
          }
        }
        if (!Number.isFinite(latest) || latest <= 0) continue;
        // roundCount 等于"下一个轮次号"(= expectedRound)；最新一轮可能尚未创建(getRoundInfo 会 revert，自动跳过)
        const start = Math.max(1, latest - CFG.CLAIM_LOOKBACK);
        let netErrs = 0;
        for (let r = start; r <= latest; r++) {
          const ck = `fstar:${room}:${r}`;
          if (inst.fstarClaimed.has(ck)) continue;
          if (claimCooling(inst, ck)) continue;
          let rec;
          try { rec = await getFStarRoundInfo(inst, room, r); }
          catch (e) {
            // 尚未创建的轮次 getRoundInfo 必然 revert(ARRAY_RANGE_ERROR): 正常，不计网络错误
            const hard = e && (e.code === 'CALL_EXCEPTION' || decodeRevert(e) !== null || /ARRAY_RANGE|revert/i.test(rpcDetail(e)));
            if (!hard) { netErrs++; if (netErrs >= 2) { warnOnce(inst.address, `[FStar·房间${room}] 连续读取轮次失败(网络)，本轮跳过`, 60000); break; } }
            continue;
          }
          netErrs = 0;
          if (rec.state !== 2 && rec.state !== 3) continue;   // 0 开放中 / 1 开奖中: 未结算
          let status;
          try { status = await mgr.rpc(p => fstarQueueOf(p).getUserRoundStatus(room, r, inst.address), null, inst.node); }
          catch (e) { if (isNetworkErr(e)) { netErrs++; if (netErrs >= 2) break; } continue; }
          const joined = Boolean(status && status.joined);
          const isWinner = Boolean(status && status.isWinner);
          const refundClaimed = Boolean(status && status.refundClaimed);
          const winClaimed = Boolean(status && status.winClaimed);
          if (!joined) { inst.fstarClaimed.add(ck); continue; }
          if (rec.state === 2 && isWinner) {
            if (winClaimed) { inst.fstarClaimed.add(ck); continue; }
            if (!CFG.CLAIM_WIN) { inst.fstarClaimed.add(ck); continue; }   // 与 V9 一致: 关闭中奖领取时放弃该奖励
            const nowSec = Math.floor(Date.now() / 1000);
            if (rec.winnerClaimDeadline > 0 && nowSec > rec.winnerClaimDeadline) { inst.fstarClaimed.add(ck); continue; }
            let cfgRoom = null;
            try { cfgRoom = await getFStarRoomCfg(room); } catch (e) { }
            const ticketFts = cfgRoom && cfgRoom.ticketFts ? BigInt(cfgRoom.ticketFts) : 0n;
            const minOut = await computeFStarClaimMinOut(inst, ticketFts);
            let canWin = true;
            try {
              await mgr.rpc(p => fstarQueueOf(p).claimWin.staticCall(room, r, minOut, { from: inst.address }), null, inst.node);
            } catch (e) {
              canWin = false;
              const hardFail = e.code === 'CALL_EXCEPTION' || decodeRevert(e) !== null;
              if (hardFail && isTerminalClaimSkipReason(e)) inst.fstarClaimed.add(ck);
              else if (hardFail) warnOnce(inst.address, `[FStar·房间${room}] 轮次${r} 中奖暂不可领(窗口/资金/未知)，保留稍后重试: ${formatError(e).slice(0, 120)}`, 120000);
              else warnOnce(inst.address, `[FStar·房间${room}] 轮次${r} 中奖预检遇到网络问题，稍后重试: ${formatError(e).slice(0, 120)}`, 60000);
            }
            if (!canWin) continue;
            const okWin = await sendTx(inst, {
              label: `[FStar·房间${room}] 领取中奖奖励 轮次${r}(minOut=${minOut})`,
              contract: inst.fstarQueue, method: 'claimWin', args: [room, r, minOut], noWait: true,
              onFailed: () => { inst.fstarClaimed.delete(ck); claimMarkFail(inst, ck); }
            });
            if (okWin) { inst.fstarClaimed.add(ck); claimClearFail(inst, ck); }
            continue;
          }
          if (refundClaimed) { inst.fstarClaimed.add(ck); continue; }
          let method = rec.state === 3 ? 'claimRefundOnly' : 'claimRefundAndAirdrop';
          let claimable = true;
          try {
            if (method === 'claimRefundOnly') await mgr.rpc(p => fstarQueueOf(p).claimRefundOnly.staticCall(room, r, { from: inst.address }), null, inst.node);
            else await mgr.rpc(p => fstarQueueOf(p).claimRefundAndAirdrop.staticCall(room, r, { from: inst.address }), null, inst.node);
          } catch (e) {
            const hardFail = e.code === 'CALL_EXCEPTION' || decodeRevert(e) !== null;
            if (!hardFail) { claimable = false; warnOnce(inst.address, `[FStar·房间${room}] 轮次${r} 预检遇到网络问题，稍后重试(不标记已领): ${formatError(e).slice(0, 120)}`, 60000); }
            else if (isTerminalClaimSkipReason(e)) { claimable = false; inst.fstarClaimed.add(ck); }
            else if (method === 'claimRefundAndAirdrop') {
              try {
                await mgr.rpc(p => fstarQueueOf(p).claimRefundOnly.staticCall(room, r, { from: inst.address }), null, inst.node);
                method = 'claimRefundOnly';
              } catch (e2) {
                claimable = false;
                const hard2 = e2.code === 'CALL_EXCEPTION' || decodeRevert(e2) !== null;
                if (hard2 && isTerminalClaimSkipReason(e2)) inst.fstarClaimed.add(ck);
                else if (hard2) warnOnce(inst.address, `[FStar·房间${room}] 轮次${r} 退款暂不可领(窗口/资金/未知)，保留稍后重试: ${formatError(e2).slice(0, 120)}`, 120000);
                else warnOnce(inst.address, `[FStar·房间${room}] 轮次${r} 退款预检遇到网络问题，稍后重试(不标记已领): ${formatError(e2).slice(0, 120)}`, 60000);
              }
            } else {
              claimable = false;
              warnOnce(inst.address, `[FStar·房间${room}] 轮次${r} 退款暂不可领(窗口/资金/未知)，保留稍后重试: ${formatError(e).slice(0, 120)}`, 120000);
            }
          }
          if (!claimable) continue;
          // 与母币一致: 广播成功即返回，确认在后台进行；上链失败撤标记+退避
          const okTx = await sendTx(inst, {
            label: method === 'claimRefundOnly'
              ? `[FStar·房间${room}] 领取退款 轮次${r}(state=${rec.state})`
              : `[FStar·房间${room}] 领取返利 轮次${r}(state=${rec.state})`,
            contract: inst.fstarQueue, method, args: [room, r], noWait: true,
            onFailed: () => { inst.fstarClaimed.delete(ck); claimMarkFail(inst, ck); }
          });
          if (okTx) { inst.fstarClaimed.add(ck); claimClearFail(inst, ck); }
          else errOnce(inst.address, `[FStar·房间${room}] 轮次${r} 预检通过但广播未成功，已保留标记会在下一轮重试(不会漏领)`, 60000);
        }
      }
    } catch (e) {
      if (isNetworkErr(e)) { warnOnce(inst.address, 'FStar 领取流程遇到网络问题，稍后自动重试: ' + formatError(e), 60000); await mgr.rotate(); }
      else err(inst.address, 'FStar 领取流程异常: ' + formatError(e));
    }
    if (inst.fstarClaimed.size > 500) inst.fstarClaimed = new Set([...inst.fstarClaimed].slice(-200));
    await sleep(CFG.CLAIM_INTERVAL_MS + Math.random() * 5000);
  }
}

// ---------------- 组矿机(老额度固定100U / 新版按额度) ----------------
// 背景: 新版矿机额度只能靠中奖(VRF 随机)累积，脚本无法操控。
//   old : 老系统 formLP，老额度 >= 阈值后固定支付 MINER_USD(默认 100U)，与额度多少无关
//   new : 新队列 formLP，USDT 腿按当前额度实额支付(额度多少付多少) + 等值 FTS
//   both: 先新版、再老版(老矿机运行中会挡住新机组装)
function minerTargets() {
  const list = [];
  if (CFG.MINER_MODE === 'new' || CFG.MINER_MODE === 'both') {
    list.push({ key: 'new', label: '新版(按额度实付)', addr: CFG.QUEUE_ADDR, fixed: false });
  }
  if (CFG.MINER_MODE === 'old' || CFG.MINER_MODE === 'both') {
    list.push({ key: 'old', label: `老系统(固定${CFG.MINER_USD}U)`, addr: CFG.MINER_QUEUE_ADDR, fixed: true });
  }
  return list;
}

async function minerLoop(inst) {
  if (!CFG.MINER_ENABLED) return;
  const room = CFG.MINER_ROOM;
  const fixedUsd = ethers.parseUnits(String(CFG.MINER_USD), 18);
  const minBnb = ethers.parseEther(String(CFG.MIN_BNB_GAS));
  const targets = minerTargets().map(t => ({
    ...t,
    done: false,
    lastLogAt: 0,
    contract: t.key === 'new' ? inst.queue : inst.miner
  }));
  if (!targets.length) return;

  while (true) {
    for (const t of targets) {
      if (t.done) continue;
      try {
        const [rc, quota] = await Promise.all([
          mgr.rpc(p => contractFor(p, t.addr, QUEUE_ABI).roomConfigs(room), null, inst.node),
          mgr.rpc(p => contractFor(p, t.addr, QUEUE_ABI).pendingQuotaUsd(inst.address), null, inst.node)
        ]);
        const threshold = BigInt(rc.quotaThreshold);
        if (BigInt(quota) < threshold) {
          if (Date.now() - t.lastLogAt > 1800000) {
            t.lastLogAt = Date.now();
            info(inst.address, `[矿机/${t.label}] 额度 ${ethers.formatUnits(quota, 18)}U / 需要 ${ethers.formatUnits(threshold, 18)}U，还差 ${ethers.formatUnits(threshold - quota, 18)}U，暂不组机`);
          }
          continue;
        }
        // 老系统固定 MINER_USD；新版按当前额度实额支付
        const pay = t.fixed ? fixedUsd : BigInt(quota);
        let [usdtBal, allowance, bnb] = await Promise.all([
          mgr.rpc(p => usdtOf(p).balanceOf(inst.address), null, inst.node),
          mgr.rpc(p => usdtOf(p).allowance(inst.address, t.addr), null, inst.node),
          mgr.rpc(p => p.getBalance(inst.address), null, inst.node)
        ]);
        // 仅资金不足时才触发灵活决策(默认关闭=no-op): 凑 USDT / 匀 BNB，补后重读
        if ((usdtBal < pay || bnb < minBnb) && CFG.FLEX_ENABLED) {
          await tryFlexTopUp(inst, usdtBal < pay ? pay : 0n, bnb < minBnb ? minBnb : 0n);
          [usdtBal, allowance, bnb] = await Promise.all([
            mgr.rpc(p => usdtOf(p).balanceOf(inst.address), null, inst.node),
            mgr.rpc(p => usdtOf(p).allowance(inst.address, t.addr), null, inst.node),
            mgr.rpc(p => p.getBalance(inst.address), null, inst.node)
          ]);
        }
        if (usdtBal < pay) {
          warnOnce(inst.address, `[矿机/${t.label}] USDT 不足: 需要 ${ethers.formatUnits(pay, 18)}U，当前 ${ethers.formatUnits(usdtBal, 18)}U，跳过`, 600000);
          continue;
        }
        if (bnb < minBnb) {
          warnOnce(inst.address, `[矿机/${t.label}] BNB 不足以付 gas(${ethers.formatEther(bnb)} < ${CFG.MIN_BNB_GAS})，跳过`, 600000);
          continue;
        }
        if (allowance < pay) {
          info(inst.address, `[矿机/${t.label}] 授权不足(${ethers.formatUnits(allowance, 18)}U)，先授权 ${ethers.formatUnits(pay, 18)} USDT`);
          const okApprove = await sendTx(inst, {
            label: `[矿机/${t.label}] USDT 授权 ${ethers.formatUnits(pay, 18)}`,
            contract: inst.usdt,
            method: 'approve',
            args: [t.addr, pay]
          });
          if (!okApprove) {
            err(inst.address, `[矿机/${t.label}] 授权失败，稍后重试`);
            continue;
          }
        }
        info(inst.address, `[矿机/${t.label}] 额度 ${ethers.formatUnits(quota, 18)}U 已达标，发起 formLP(房间${room}, 另付 ${ethers.formatUnits(pay, 18)}U + 等值 FTS)`);
        const okTx = await sendTx(inst, {
          label: `[矿机/${t.label}] formLP(房间${room}, ${ethers.formatUnits(pay, 18)}U)`,
          contract: t.contract,
          method: 'formLP',
          args: [room],
          noWait: true
        });
        if (okTx) {
          t.done = true;
          ok(inst.address, `[矿机/${t.label}] 组机交易已广播，矿机开始 100 天释放；需要再组请重启脚本`);
        }
      } catch (e) {
        errOnce(inst.address, `[矿机/${t.label}] 流程异常: ` + formatError(e), 120000);
      }
    }
    await sleep(CFG.MINER_CHECK_MS + Math.random() * 8000);
  }
}

async function readMiningPending(inst, v) {
  try {
    return BigInt(await mgr.rpc(p => contractFor(p, v.addr, v.abi)[v.fn](inst.address), null, inst.node));
  } catch (e) {
    // 没矿机时老版合约会直接 revert(无 revert data)，属正常状态，按 0 处理
    if (e.code === 'CALL_EXCEPTION' || decodeRevert(e) !== null) return 0n;
    throw e;
  }
}

// ---------------- 矿机产出领取 ----------------
// 原则: 只要 pending > 0 就立刻领，绝不等"释放完/攒到最后一块"再领。
// 规则随时可能调整、私钥可能丢、gas 可能涨——早领早落袋。
async function miningClaimLoop(inst) {
  if (!CFG.MINING_CLAIM) return;
  // v1.8.6: 存地址+ABI 而不是固化的合约对象，读取时绑定到节点池选中的 provider，
  // 换节点/冷却切换后请求真正落到健康节点(写交易 claim 仍走账号钱包)。
  const vaults = [
    { key: 'v8', label: '新版矿机', addr: CFG.MINING_VAULT_ADDR, abi: MINING_V8_ABI, fn: 'pendingOf', w: inst.mining },
    { key: 'legacy', label: '老版矿机', addr: CFG.LEGACY_MINING_ADDR, abi: MINING_LEGACY_ABI, fn: 'pendingReward', w: inst.legacyMining }
  ];
  const lastAt = { v8: 0, legacy: 0 };
  const minBnb = ethers.parseEther(String(CFG.MIN_BNB_GAS));
  while (true) {
    for (const v of vaults) {
      try {
        const pending = await readMiningPending(inst, v);
        if (BigInt(pending) <= 0n) continue;
        const now = Date.now();
        // 同一笔产出 90 秒内不重复提交(交易未上链时 pendingOf 仍是旧值)
        if (now - lastAt[v.key] < 90000) continue;
        const bnb = await mgr.rpc(p => p.getBalance(inst.address), null, inst.node);
        if (bnb < minBnb) {
          warnOnce(inst.address, `[${v.label}] 可领 ${ethers.formatUnits(pending, 18)} FTS，但 BNB 不足付 gas，跳过`, 600000);
          continue;
        }
        info(inst.address, `[${v.label}] 检测到可领取 ${ethers.formatUnits(pending, 18)} FTS，立即领取`);
        const okTx = await sendTx(inst, {
          label: `[${v.label}] 领取矿机产出 ${ethers.formatUnits(pending, 18)} FTS`,
          contract: v.w,
          method: 'claim',
          args: [],
          noWait: true
        });
        if (okTx) lastAt[v.key] = now;
      } catch (e) {
        errOnce(inst.address, `[${v.label}] 领取产出失败: ` + formatError(e), 120000);
      }
    }
    await sleep(CFG.MINING_CLAIM_MS + Math.random() * 6000);
  }
}

// ---------------- 运行期自动更新(空闲窗口) ----------------
// v1.7.1: 启动即检测一次，之后每 UPDATE_CHECK_MS 查一次；发现新版先记下来，
// 等到"没有轮次接近满员 / 没有交易在途 / 没有结算中"的空闲窗口，
// 才替换脚本并 exit 90，由外壳脚本原地重启。
// 超过 UPDATE_MAX_DEFER_MS 仍等不到空闲窗口时只告警，绝不强制打断抢单。
let updatePendingTag = null;
let updatePendingSince = 0;
let updateBusy = false;

function runUpdateCli(args) {
  return new Promise(resolve => {
    execFile(process.execPath, [path.join(__dirname, 'update.js'), ...args], {
      cwd: __dirname,
      timeout: 45000,
      windowsHide: true
    }, (err, stdout) => resolve(String(stdout || '').trim()));
  });
}

function isBusyForRestart() {
  // unconfirmed>0: 有 noWait 领取已广播但后台确认未完成，此时重启会中断确认(虽可重扫自愈，但多烧 gas)，保守不重启
  if (instances.some(i => (i.inflight || 0) > 0 || i.busy || (i.unconfirmed || 0) > 0)) return true;
  const rooms = sharedCache.rooms;
  if (!rooms) return true;                       // 状态还没读到，保守不重启
  // v1.7.1: 抢位窗口内也视为忙(人数已进入可入场区间)，结算/开轮中同样不重启
  const need = Math.max(1, CFG.SNIPE_MIN_COUNT - CFG.UPDATE_IDLE_MARGIN);
  for (const k of Object.keys(rooms)) {
    const st = rooms[k];
    if (!st.enabled) continue;
    if (st.state !== 0) return true;                                // 结算/开轮中
    if (st.count >= need) return true;                              // 快满员或已在抢位区间
  }
  return false;
}

async function tryApplyUpdate(asset, force) {
  // v1.7.1: 无论是否超时都先问 isBusyForRestart —— 旧版 force=true 会跳过忙碌判断，
  // 在"正在抢单/有交易在途"时强制替换并 exit 90，与"不会打断抢单"的承诺冲突。
  if (isBusyForRestart()) {
    warnOnce('SYS', force
      ? `新版 v${updatePendingTag} 已推迟超过 ${Math.round(CFG.UPDATE_MAX_DEFER_MS / 3600000)} 小时仍等不到空闲窗口；不会强制打断抢单，可择机手动执行 --update`
      : `有新版本 v${updatePendingTag}，当前正在抢单/有交易在途，暂缓更新`, 300000);
    return false;
  }
  info('SYS', `进入空闲窗口，开始更新到 v${updatePendingTag} ...`);
  const out = await runUpdateCli(['--apply', '--current=' + APP_VERSION, '--asset=' + asset]);
  if (/UPDATED\s+(\S+)/.test(out)) {
    ok('SYS', `已更新到 v${RegExp.$1}，准备原地重启...`);
    await sleep(500);
    process.exit(90);
  }
  err('SYS', '自动更新失败: ' + (out || '无输出'));
  return false;
}

async function updateLoop() {
  const asset = process.platform === 'win32' ? 'autofts.ps1' : 'autofts.sh';
  // 启动即检测一次(用户要求): 立刻知道有没有新版本，不用等一个周期。
  // 注意只是"检测+标记"，真正应用仍等空闲窗口(tryApplyUpdate 忙则返回)，不会打断抢单。
  info('SYS', '启动自动检测更新...');
  while (true) {
    try {
      if (updatePendingTag) {
        const force = updatePendingSince && Date.now() - updatePendingSince > CFG.UPDATE_MAX_DEFER_MS;
        await tryApplyUpdate(asset, force);       // 忙就返回 false，按 UPDATE_RETRY_MS 再看
        await sleep(CFG.UPDATE_RETRY_MS);
        continue;
      }
      if (!updateBusy) {
        updateBusy = true;
        const out = await runUpdateCli(['--check', '--current=' + APP_VERSION, '--asset=' + asset]);
        updateBusy = false;
        if (/NEWER\s+(\S+)/.test(out)) {
          updatePendingTag = RegExp.$1;
          updatePendingSince = Date.now();
          info('SYS', `发现新版本 v${updatePendingTag}，将等空闲窗口自动更新(不打断抢单)`);
        } else if (/SKIP_RATE_LIMIT/.test(out)) {
          // 公开仓库未认证请求也会撞 403，提示"需要 token"是误导；这里明确是限流并已退避
          warnOnce('SYS', '自动更新检查遇到 GitHub API 限流，已自动退避；公开仓库无需 token', 3600000);
        } else if (/SKIP_AUTH/.test(out)) {
          warnOnce('SYS', '自动更新跳过: 该仓库需要 GitHub 只读 token（仅私有仓库需要）', 3600000);
        } else if (/SKIP_PRIVATE/.test(out)) {
          warnOnce('SYS', '自动更新跳过: 仓库不存在或无权访问', 3600000);
        }
      }
    } catch (e) {
      updateBusy = false;
      warnOnce('SYS', '自动更新检查异常: ' + formatError(e), 1800000);
    }
    await sleep(CFG.UPDATE_CHECK_MS + Math.random() * 60000);
  }
}

// ---------------- 自检 ----------------
let selftestWallets = [];
async function selftest() {
  console.log(C.b + '\n========== FTS 自检报告 ==========' + C.d);
  console.log(`引擎版本: ${VERSION} | node: ${process.version} | ethers: ${ethers.version}`);
  console.log(`WS 可用: ${ensureWebSocket()} | 队列合约: ${CFG.QUEUE_ADDR} | USDT: ${CFG.USDT_ADDR}`);

  console.log('\n--- 1. RPC 节点探测 ---');
  try { await mgr.pickBest(); } catch (e) { fatal('SYS', formatError(e)); exitFlush(1); return; }
  // v1.13.0: 体检测试也按链上 roomCount() 对齐房间清单(否则看不到官方正在开的 Room 3)
  try { await alignRoomsWithChain('selftest'); } catch (e) { }

  console.log('\n--- 2. 合约存在性 ---');
  for (const [name, addr] of [['QUEUE', CFG.QUEUE_ADDR], ['USDT', CFG.USDT_ADDR], ['MINER_QUEUE', CFG.MINER_QUEUE_ADDR]]) {
    const code = await mgr.rpc(p => p.getCode(addr));
    console.log(`  ${name} ${addr}: ${code && code !== '0x' ? '有合约代码 (长度 ' + code.length + ')' : '❌ 无合约代码，地址可能错误'}`);
  }

  console.log('\n--- 3. 合约方法探测 ---');
  const probe = async (label, fn) => {
    // 每次重试都用 mgr.rpc 传入的 provider 重绑合约，让换节点真正生效
    // (原来 fn() 闭包用固化 provider，重试打的都是同一个坏节点)
    try {
      const v = await mgr.rpc(p => { bindSelftest(p); return withTimeout(fn(), 10000, label); });
      console.log(`  ✅ ${label}: ${String(v).slice(0, 120)}`); return v;
    } catch (e) { console.log(`  ❌ ${label}: ${formatError(e)}`); return null; }
  };
  // 用可随节点轮换重建的合约对象：rotate 后 onRotate 会重绑，避免一直打失效节点
  bindSelftest(mgr.provider);
  await probe('QUEUE.currentRound(0)', () => selftestQueue.currentRound(0));
  await probe('QUEUE.roomCount()', () => selftestQueue.roomCount());
  // 逐个房间体检(0=10U 1=50U 2=100U)，房间不存在/未启用要能一眼看出
  const roomOk = {};
  for (const room of CFG.ROOMS) {
    // 注意: probe 返回的是格式化后的字符串，这里另外取一次原始对象用于判断。
    // 读取失败会重试 3 次，避免一次网络抖动被误判成"房间不存在"
    await probe(`QUEUE.roomConfigs(${room})`, () => selftestQueue.roomConfigs(room).then(c =>
      `ticketPrice=${ethers.formatUnits(c.ticketPrice, 18)} max=${c.maxCapacity} winners=${c.winnerCount} enabled=${c.enabled} daily=${c.dailyRoundLimit}/已开${c.todayRounds}`));
    let cfg = null, lastCfgErr = null;
    for (let a = 0; a < 3 && !cfg; a++) {
      // v1.8.6: 走 mgr.rpc + 选中节点的 provider(原来是固化在 selftestQueue 上的直连，
      // 主节点失效时重试 3 次打的还是同一个坏节点)
      try { cfg = await mgr.rpc(p => contractFor(p, CFG.QUEUE_ADDR, QUEUE_ABI).roomConfigs(room)); } catch (e) { lastCfgErr = e; await sleep(600); }
    }
    if (cfg && cfg.ticketPrice !== undefined && cfg.ticketPrice !== null) {
      const enabled = cfg.enabled;
      const price = Number(ethers.formatUnits(cfg.ticketPrice, 18));
      roomOk[room] = enabled;
      const expect = { 0: 10, 1: 50, 2: 100 }[room];
      if (expect && price !== expect) console.log(`  ⚠️ 房间${room} 链上票价 ${price}U 与预设 ${expect}U 不符，以链上为准`);
      if (!enabled) console.log(`  ⚠️ 房间${room} 链上标记为停用(enabled=false)，脚本会自动跳过`);
      await probe(`QUEUE.currentRound(${room})`, () => selftestQueue.currentRound(room));
      const rid = await mgr.rpc(p => contractFor(p, CFG.QUEUE_ADDR, QUEUE_ABI).currentRound(room)).catch(() => null);
      // currentRound 为 0 表示这个房间还没开过任何一轮，此时查 roundInfo(room,0)
      // 会 revert(ARRAY_RANGE_ERROR)，那是正常的，不该报成 ❌
      if (rid !== null && BigInt(rid) > 0n) {
        await probe(`QUEUE.roundInfo(${room}, ${rid})`, () => selftestQueue.roundInfo(room, rid).then(i =>
          `count=${i.count} state=${i.state} start=${i.startTime} deadline=${i.deadline} winners=${i.winners.length}`));
      } else if (rid !== null) {
        console.log(`  ○ 房间${room} 尚无任何轮次(currentRound=0)，跳过 roundInfo 查询`);
      }
      // 每日轮次上限: 用完后再入场必然 revert，提前说清楚，别让人以为是脚本坏了
      const dLimit = Number(cfg.dailyRoundLimit), dUsed = Number(cfg.todayRounds);
      if (dLimit > 0 && dUsed >= dLimit) {
        console.log(`  ⚠️ 房间${room} 今日轮次已用完 (${dUsed}/${dLimit})，现在入场会 revert "Queue: daily round limit"，需等次日重置`);
      }
    } else {
      roomOk[room] = false;
      console.log(`  ⚠️ 房间${room} 读取失败(已重试 3 次): ${lastCfgErr ? formatError(lastCfgErr) : '返回空'}`);
      console.log(`     含义: 该房间可能未在链上配置，或合约不支持 roomConfigs(${room})。脚本会自动跳过，其他房间不受影响`);
    }
  }
  // 队列合约没有 allowance，这是"兼容性探测"，失败才是预期结果，不该报 ❌
  try {
    await mgr.rpc(p => queueOf(p).allowance(CFG.QUEUE_ADDR, CFG.QUEUE_ADDR));
    console.log('  ✅ QUEUE.allowance 可调用(意外: 该合约本不该有 allowance)');
  } catch (e) {
    console.log('  ○ QUEUE.allowance 不可调用(符合预期: 授权额度以 USDT 合约为准)');
  }
  await probe('USDT.decimals', () => selftestUsdt.decimals());
  await probe('USDT.symbol', () => selftestUsdt.symbol());

  console.log('\n--- 4. 账号检查 ---');
  // 复用 main 已经加载好的钱包列表，不再重复 loadWallets()(否则校验失败信息会打印两遍)
  const wallets = selftestWallets;
  if (!wallets.length) { fatal('CFG', 'wallets.json 中没有有效账号'); exitFlush(1); return; }
  // selftest 是"合约+主账号体检"，不是"全账号余额审计"。
  // 全部账号做本地校验(私钥/地址，零RPC)；只有第 1 个账号做链上余额/授权详细检查。
  // 这样 100 账号也能秒级完成，而不是几分钟(每个账号 3+ 次 RPC)。
  const roomCfgs = {};
  for (const room of CFG.ROOMS) {
    if (!roomOk[room]) continue;
    roomCfgs[room] = await mgr.rpc(p => contractFor(p, CFG.QUEUE_ADDR, QUEUE_ABI).roomConfigs(room)).catch(() => null);
  }
  const minBnb = ethers.parseEther(String(CFG.MIN_BNB_GAS));
  console.log(`  （${wallets.length} 个账号：全部做本地校验，仅第 1 个做链上余额体检，避免几百次 RPC 拖慢自检）`);
  const results = await Promise.all(wallets.map(async (w, wi) => {
    const lines = [];
    let ready = true;
    lines.push(`\n  账号 ${w.ADDRESS}`);
    if (w.wallet.address.toLowerCase() !== w.ADDRESS.toLowerCase()) {
      lines.push('   ❌ 私钥与地址不匹配，跳过');
      return { lines, ready: false };
    }
    if (wi > 0) {
      lines.push('   ✅ 本地校验通过（私钥/地址匹配；余额体检见第 1 个账号，运行时逐账号处理）');
      return { lines, ready };
    }
    try {
      const [bnb, usdt, allow] = await Promise.all([
        mgr.rpc(p => p.getBalance(w.ADDRESS)),
        mgr.rpc(p => new ethers.Contract(CFG.USDT_ADDR, USDT_ABI, p).balanceOf(w.ADDRESS)),
        mgr.rpc(p => new ethers.Contract(CFG.USDT_ADDR, USDT_ABI, p).allowance(w.ADDRESS, CFG.QUEUE_ADDR))
      ]);
      lines.push(`   BNB=${ethers.formatEther(bnb)} | USDT=${ethers.formatUnits(usdt, 18)} | 已授权=${ethers.formatUnits(allow, 18)} (单轮授权模式)`);
      if (bnb < minBnb) {
        lines.push(`   ❌ BNB 不足(当前 ${ethers.formatEther(bnb)} < 阈值 ${CFG.MIN_BNB_GAS})，无法支付 gas，所有交易都会失败`);
        ready = false;
      } else if (bnb < minBnb * 3n) {
        lines.push(`   ⚠️ BNB 偏低(当前 ${ethers.formatEther(bnb)}，阈值 ${CFG.MIN_BNB_GAS})，建议多留一点，否则拥堵时可能不够 gas`);
      }
      for (const room of CFG.ROOMS) {
        const cfg = roomCfgs[room];
        if (!cfg) continue;
        const price = cfg.ticketPrice;
        const okBal = usdt >= price;
        lines.push(`   房间${room}(${ethers.formatUnits(price, 18)}U): USDT ${okBal ? '✅ 够' : '❌ 不够(差 ' + ethers.formatUnits(price - usdt, 18) + ')'}` +
          ` | 授权 ${allow >= price ? '✅ 够' : '⚠️ 需先授权 ' + ethers.formatUnits(price, 18)}`);
        if (!okBal) ready = false;
      }
      if (allow === 0n) lines.push('   ⚠️ 授权为 0，首次入场会自动发起"单轮票价"授权交易');
      if (CFG.MINING_CLAIM) {
        try {
          const [pv, pl] = await Promise.all([
            mgr.rpc(p => contractFor(p, CFG.MINING_VAULT_ADDR, MINING_V8_ABI).pendingOf(w.ADDRESS)),
            mgr.rpc(p => contractFor(p, CFG.LEGACY_MINING_ADDR, MINING_LEGACY_ABI).pendingReward(w.ADDRESS)).catch(e => {
              if (e.code === 'CALL_EXCEPTION' || decodeRevert(e) !== null) return 0n;
              throw e;
            })
          ]);
          lines.push(`   矿机产出: 新版可领 ${ethers.formatUnits(pv, 18)} FTS / 老版可领 ${ethers.formatUnits(pl, 18)} FTS` +
            (BigInt(pv) + BigInt(pl) > 0n ? '（>0 会立即领取）' : ''));
        } catch (e) { lines.push('   矿机产出读取失败: ' + formatError(e)); }
      }
      if (CFG.MINER_ENABLED) {
        for (const t of minerTargets()) {
          try {
            const [q, rc] = await Promise.all([
              mgr.rpc(p => contractFor(p, t.addr, QUEUE_ABI).pendingQuotaUsd(w.ADDRESS)),
              mgr.rpc(p => contractFor(p, t.addr, QUEUE_ABI).roomConfigs(CFG.MINER_ROOM))
            ]);
            const canForm = BigInt(q) >= BigInt(rc.quotaThreshold);
            const payDesc = t.fixed ? `固定 ${CFG.MINER_USD}U` : `按额度 ${ethers.formatUnits(q, 18)}U`;
            lines.push(`   矿机组装[${t.label}]: 额度 ${ethers.formatUnits(q, 18)}U / 阈值 ${ethers.formatUnits(rc.quotaThreshold, 18)}U -> ` +
              (canForm ? `✅ 可组机(${payDesc})` : '⏳ 额度不足，暂不可组机'));
          } catch (e) { lines.push(`   矿机组装[${t.label}] 读取失败: ` + formatError(e)); }
        }
      }
    } catch (e) {
      lines.push('   ❌ 账号检查失败: ' + formatError(e));
      ready = false;
    }
    return { lines, ready };
  }));
  let allReady = true;
  for (const r of results) { r.lines.forEach(l => console.log(l)); if (!r.ready) allReady = false; }

  console.log('\n--- 5. 交易预演 (不上链，一分钱不花) ---');
  // 预演只验证"合约能否调通、账号是否满足业务规则"，同一合约对任何账号结果一致，
  // 抽查前 3 个即可；100 账号全跑既慢又白费节点请求。
  const PREVIEW_N = Math.min(3, wallets.length);
  console.log(`  （合约预演是全局性的，抽查前 ${PREVIEW_N} 个账号即可，避免 100 账号逐个预演太慢）`);
  for (const w of wallets.slice(0, PREVIEW_N)) {
    for (const room of CFG.ROOMS) {
      let cfg = null;
      try { cfg = await mgr.rpc(p => new ethers.Contract(CFG.QUEUE_ADDR, QUEUE_ABI, p).roomConfigs(room)); } catch (e) { }
      if (!cfg || !cfg.ticketPrice) {
        console.log(`  ○ ${short(w.ADDRESS)} 房间${room} 未启用/未配置，跳过预演(运行时也会自动跳过)`);
        continue;
      }
      if (cfg.enabled === false) {
        console.log(`  ○ ${short(w.ADDRESS)} 房间${room}(${ethers.formatUnits(cfg.ticketPrice, 18)}U) 链上已停用，跳过预演`);
        continue;
      }
      const tag = roomLabel(room, cfg.ticketPrice);
      // v1.9.0: V9 入场必须携带官方一次性许可，selftest 不申请许可、不发交易，因此不再用
      // 旧的 enterQueue staticCall 做“预演”（在 V9 上它必然以 entry permit required revert，
      // 会把正常配置误报成阻塞项）。这里只读 expectedRound/风控，把许可留给运行时。
      try {
        const exp = BigInt(await mgr.rpc(p => queueOf(p).expectedRound(room)));
        const risk = await isCircuitTripped('v9');
        if (exp <= 0n) console.log(`  ℹ️ ${short(w.ADDRESS)} [${tag}] V9 尚无开放轮次(expectedRound=0)，运行时自动跳过`);
        else if (risk) console.log(`  ℹ️ ${short(w.ADDRESS)} [${tag}] V9 正在风控熔断，运行时不会入场(等待官方恢复)`);
        else {
          const expInfo = await mgr.rpc(p => queueOf(p).roundInfo(room, exp)).catch(() => null);
          const stateDesc = expInfo ? `state=${expInfo.state} count=${expInfo.count}` : '本轮暂未开放/今日已满';
          console.log(`  ℹ️ ${short(w.ADDRESS)} [${tag}] V9 expectedRound=${exp} (${stateDesc})；许可与入场不在此预演，将以运行时官方许可为准`);
        }
      } catch (e) {
        console.log(`  ℹ️ ${short(w.ADDRESS)} [${tag}] V9 预演读取 expectedRound/风控失败(不代表许可失败): ${formatError(e).slice(0, 140)}`);
      }
    }
    for (const room of CFG.ROOMS) {
      if (roomOk[room] === false) continue;
      try {
        const rId = Number(await mgr.rpc(p => queueOf(p).currentRound(room)));
        if (rId <= 0) continue;
        const data = selftestQueue.interface.encodeFunctionData('claimRefundAndAirdrop', [room, rId - 1]);
        await mgr.rpc(p => withTimeout(p.call({ to: CFG.QUEUE_ADDR, from: w.ADDRESS, data }), 10000, 'claim.call'));
        console.log(`  ✅ ${short(w.ADDRESS)} [房间${room}] claimRefundAndAirdrop 预演通过`);
      } catch (e) {
        console.log(`  ℹ️ ${short(w.ADDRESS)} [房间${room}] claim 预演不可用(多为当前无可领轮次，属正常): ${formatError(e).slice(0, 160)}`);
      }
    }
  }

  console.log('\n========== 自检结论 ==========');
  console.log(allReady ? C.g + '✅ 基础只读检查通过，可先执行: ' + LAUNCH + ' --dry-run（V9/FStar 实际入场需运行时申请官方许可、受管浏览器与验证码；--run 会发真实交易）' + C.d : C.y + '⚠️ 存在阻塞项，请根据上方 ❌ 修复后再运行' + C.d);
  exitFlush(allReady ? 0 : 1);
}

// ---------------- 网页自动探测合约地址(v1.11.0: 母币 + 子币 + 市场 + 入场许可方式) ----------------
// 用户只需要设置 GAME_URL(主域名或该域名下任意网页)。探测会从该域名的页面与 JS bundle 中解析:
//   母币 V9: 队列 / 风控 / 入口验证器 / USDT / FTS 代币 / 市场合约 / entry-permit API
//   子币 FStar: 门户 /fstar/、lotteryQueue / FStar 代币 / FTS / 风控 / 验证器 / fstar-permit API
//   入场许可方式: 由 API 路径与 enterQueueWithPermit 的 ABI 签名判定(V9 4 参数含 referrer / FStar 3 参数)
// 所有地址都做链上代码存在性校验，避免抓到假地址；派生 URL 只接受与 GAME_URL 同源的地址。
const WEB_CONTRACT_MAP = {
  QUEUE_ADDR: ['VITE_P2_V9_QUEUE', 'VITE_P2_QUEUE'],
  RISK_CONTROL_ADDR: ['VITE_P2_V9_RISK_CONTROL'],
  ENTRY_VERIFIER_ADDR: ['VITE_P2_V9_ENTRY_VERIFIER'],
  MINER_QUEUE_ADDR: ['VITE_P2_LEGACY_QUEUE', 'VITE_P2_LEGACY_QUEUE_V7'],
  MINING_VAULT_ADDR: ['VITE_P2_MINING'],
  LEGACY_MINING_ADDR: ['VITE_P2_LEGACY_MINING'],
  USDT_ADDR: ['VITE_P2_USDT', 'VITE_USDT_TOKEN', 'VITE_USDT_ADDRESS'],
  FTS_TOKEN_ADDR: ['VITE_P2_TOKEN'],
  MARKET_ADDR: ['VITE_MARKET_ESCROW'],
  // ---- 子币 FStar(官方 /fstar/ 门户 bundle 的 VITE_* 键) ----
  FSTAR_QUEUE_ADDR: ['VITE_LOTTERY_QUEUE'],
  FSTAR_TOKEN_ADDR: ['VITE_FSTAR_TOKEN'],
  FSTAR_FTS_ADDR: ['VITE_FTS_TOKEN'],
  FSTAR_RISK_CONTROL_ADDR: ['VITE_RISK_CONTROL'],
  FSTAR_ENTRY_VERIFIER_ADDR: ['VITE_ENTRY_VERIFIER']
};
// 派生字段(API 路径 / 子币门户): 不是地址，按同源 URL 规则校验。键名来自 bundle 的 VITE_* API 配置。
const WEB_DERIVED_MAP = {
  PERMIT_API_BASE: { keys: ['VITE_ENTRY_PERMIT_API'], literal: '/api/entry-permit', kind: 'api' },
  FSTAR_API_BASE: { keys: ['VITE_FSTAR_PERMIT_API'], literal: '/api/fstar-permit', kind: 'api' },
  FSTAR_GAME_URL: { kind: 'portal', path: '/fstar/' }
};
// 资金相关字段: USDT approve 的 spender、代币合约、老队列、市场合约、FTS 授权 spender(FStar 队列)都直接触达资金。
// 默认禁止网页自动写回 config.json；必须 VITE 映射命中 + 链上校验通过 + 用户显式允许三者同时成立。
// (v1.11.0 运行时自动探测 SITE_DISCOVERY 是另一层: 只内存覆盖，不写 config.json。)
const WEB_FUNDS_KEYS = ['QUEUE_ADDR', 'USDT_ADDR', 'MINER_QUEUE_ADDR', 'MARKET_ADDR', 'FTS_TOKEN_ADDR', 'FSTAR_QUEUE_ADDR', 'FSTAR_FTS_ADDR'];
// ABI 特征 -> 合约字段。VITE 映射缺失/改名时的兜底识别：
// 地址附近(上下文窗口)出现这组函数名，就认定是该类合约。
// v1.7.1: 兜底只用于"提示"，绝不用于写回资金相关字段（见 filterSyncCandidates）。
const ABI_FINGERPRINTS = [
  { field: 'QUEUE_ADDR', need: ['enterQueue', 'roomConfigs'] },
  { field: 'MARKET_ADDR', need: ['nextOrderId', 'fillOrder'] },
  { field: 'MINING_VAULT_ADDR', need: ['pendingOf', 'trancheCount'] },
  { field: 'LEGACY_MINING_ADDR', need: ['pendingReward', 'machineOf'] },
  { field: 'PAIR_ADDR', need: ['getReserves', 'token0'] }
];
// v1.13.0: 站点探测/合约同步统一用普通 Chrome UA(旧版 'FTS-Bot-Contract-Sync' 自我标识为机器人，易被官方风控针对)
const SITE_FETCH_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
async function fetchText(url, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs || 15000);
  try {
    const r = await fetch(url, {
      signal: ctl.signal,
      headers: {
        'User-Agent': SITE_FETCH_UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      }
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.text();
  } finally { clearTimeout(timer); }
}
function absoluteUrl(base, path) {
  try { return new URL(path, base).href; } catch (e) { return null; }
}
// 探测网页返回 {found:{configKey:addr}, all:{VITE_*:addr}, jsUrls}
// 同时抓游戏页和市场页(市场合约 VITE_MARKET_ESCROW 只在市场页 bundle 里)，以及同域的子币门户 /fstar/
// 并发受限的批量抓取: 同一域名下 JS 很多，一次全抓会打爆站点也会拖慢启动
async function fetchMany(urls, limit, timeoutMs) {
  const out = [];
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, urls.length) }, async () => {
    while (true) {
      const idx = i++;
      if (idx >= urls.length) return;
      try { out[idx] = { url: urls[idx], body: await fetchText(urls[idx], timeoutMs || 20000) }; }
      catch (e) { out[idx] = { url: urls[idx], body: null }; }
    }
  });
  await Promise.all(workers);
  return out.filter(x => x && x.body);
}
// 从 HTML 里提取同域链接(页面 + JS)，用于"整个站点都扫一遍"
function extractLinks(html, baseUrl, origin) {
  const pages = [], scripts = [];
  for (const m of html.matchAll(/<a[^>]+href=["']([^"'#]+)["']/gi)) {
    const u = absoluteUrl(baseUrl, m[1]);
    if (u && u.startsWith(origin) && !/\.(png|jpg|jpeg|gif|svg|css|ico|woff2?|ttf|pdf|zip)$/i.test(u)) pages.push(u);
  }
  for (const m of html.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)) {
    const u = absoluteUrl(baseUrl, m[1]);
    if (u && u.startsWith(origin) && /\.js(\?|$)/i.test(u)) scripts.push(u);
  }
  return { pages: [...new Set(pages)], scripts: [...new Set(scripts)] };
}
// 从 JS 正文里提取它 import 的 chunk。
// Vite 产物既可能是 "assets/Xxx-hash.js" 也可能是 "./Xxx-hash.js"，
// 统一按"相对该 JS 自身 URL"解析，再只保留同域结果。
function extractChunks(js, jsUrl, origin) {
  const out = [];
  for (const m of js.matchAll(/["']([^"']+\.js)["']/g)) {
    const raw = m[1];
    if (/^(https?:)?\/\//i.test(raw)) continue;   // 外站绝对地址
    if (/vendor/i.test(raw)) continue;            // 第三方库，无业务地址
    // 路径解析: 以 / 或 assets/ 开头 -> 站根；否则相对当前 JS 所在目录。
    // 不能一律用 jsUrl 解析，否则 assets/X.js 会变成 /assets/assets/X.js(404)。
    let u;
    if (raw.startsWith('/') || raw.startsWith('assets/')) u = absoluteUrl(origin + '/', raw);
    else u = absoluteUrl(jsUrl, raw);
    if (u && u.startsWith(origin)) out.push(u);
  }
  return [...new Set(out)];
}
// 从 bundle 正文里解析: VITE_* 地址映射、API 路径、子币门户路径、入场许可方式(enterQueueWithPermit 参数形态)
function extractViteAddresses(body, found, all) {
  const re = /(VITE_[A-Z0-9_]+)\s*:\s*["'](0x[a-fA-F0-9]{40})["']/g;
  let m;
  while ((m = re.exec(body))) {
    all[m[1]] = m[2];
    for (const [field, keys] of Object.entries(WEB_CONTRACT_MAP)) {
      if (!found[field] && keys.includes(m[1])) found[field] = m[2];
    }
  }
}
function extractDerivedAndPermitInfo(body, jsUrl, origin, acc) {
  // API 路径: 优先 VITE_*_PERMIT_API 配置值，其次 bundle 中直接出现的标准路径字面量
  for (const [field, spec] of Object.entries(WEB_DERIVED_MAP)) {
    if (!spec.keys) continue;
    for (const key of spec.keys) {
      const re = new RegExp(key + "\\s*:\\s*[\"']([^\"']+)[\"']");
      const m = re.exec(body);
      if (m && m[1]) {
        const raw = m[1].trim();
        if (raw.startsWith('/')) acc.apiPaths[field] = raw;
        else {
          try { const u = new URL(raw); if (u.origin === origin) acc.apiPaths[field] = u.pathname; } catch (e) { }
        }
      }
    }
    if (!acc.apiPaths[field] && spec.literal && body.includes('"' + spec.literal + '"')) acc.apiPaths[field] = spec.literal;
  }
  // 子币门户: bundle 位于 /fstar/ 路径下, 或正文出现 VITE_FSTAR_PERMIT_API / VITE_LOTTERY_QUEUE / fstar 门户路径
  try {
    const u = new URL(jsUrl);
    if (/^\/fstar(\/|$)/i.test(u.pathname)) acc.portal = '/fstar/';
  } catch (e) { }
  if (!acc.portal && /"VITE_FSTAR_PERMIT_API"|VITE_LOTTERY_QUEUE|"VITE_FSTAR_TOKEN"/.test(body)) {
    if (acc.fromFstarPage || /\/fstar\//i.test(jsUrl)) acc.portal = '/fstar/';
  }
  // 入场许可方式: 官方 V9 为 4 参数(含 address referrer)、FStar 为 3 参数
  if (/enterQueueWithPermit\s*\(\s*uint8\s+room\s*,\s*address\s+referrer/.test(body)) acc.permit.v9 = 'enterQueueWithPermit(uint8 room, address referrer, permit, bytes signature)';
  if (/enterQueueWithPermit\s*\(\s*uint8\s+room\s*,\s*\(\s*address\s+player/.test(body)) acc.permit.fstar = 'enterQueueWithPermit(uint8 room, permit, bytes signature)';
  if (!acc.permit.legacy && /enterQueue\s*\(\s*uint8\s+room\s*,\s*address\s+referrer\s*\)/.test(body)) acc.permit.legacy = 'enterQueue(uint8 room, address referrer)';
}
// 广域探测: 从用户配置的页面出发(主域名或域名下任意网页)，扫同域页面 + 递归扫 JS chunk，
// 汇总所有 VITE_* 映射；VITE 缺失时用 ABI 特征兜底识别。
// 返回 {found:{configField:addr}, all:{VITE_KEY:addr}, derived:{...}, apiPaths, permitMethods, portal, jsUrls, pagesScanned, viaAbi}
async function probeWebContracts(gameUrl, marketUrl, deep) {
  deep = deep !== false;   // 默认完整扫描；启动时传 false 走轻量(只抓主bundle+一层chunk)
  const startPages0 = [gameUrl, marketUrl].filter(Boolean);
  if (!startPages0.length) throw new Error('未配置游戏/市场网址');
  let origin;
  try { origin = new URL(startPages0[0]).origin; } catch (e) { throw new Error('网址格式错误: ' + startPages0[0]); }
  // 站点任意网页都能作为入口: 统一补全同域的已知入口(游戏页/市场页/子币门户)，去重保序
  // v1.13.0: 轻量模式(启动时)也必须扫子币门户 /fstar/ —— 2026-12-25 官方把 FStar 队列换成了新地址，
  // 只抓主站 bundle 发现不了 VITE_LOTTERY_QUEUE → FStar 会一直打已停用的旧队列(表现为完全没有 FStar 入场)。
  // 主站 /dapp/game 与 /dapp/market 是同一份 SPA 外壳(内容指纹相同，第二个会被去重)，所以轻量模式固定取 [入口页, /fstar/]。
  const startPages = deep
    ? [...new Set([...startPages0.map(u => absoluteUrl(u, u) || u), origin + '/fstar/', origin + '/dapp/game', origin + '/dapp/market'])]
    : [...new Set([absoluteUrl(startPages0[0], startPages0[0]) || startPages0[0], origin + '/fstar/'])];
  const isFstarStart = /\/fstar(\/|$)/i.test(String(gameUrl || '')) || /\/fstar(\/|$)/i.test(String(marketUrl || ''));

  const MAX_PAGES = deep ? 15 : 2, MAX_JS = deep ? 40 : 12;
  const pagesSeen = new Set(), jsSeen = new Set(), jsQueue = [];
  const found = {}, all = {};
  const acc = { apiPaths: {}, permit: {}, portal: isFstarStart ? '/fstar/' : null, fromFstarPage: isFstarStart };
  const addJs = u => { if (u && !jsSeen.has(u) && jsSeen.size + jsQueue.length < MAX_JS) jsQueue.push(u); };

  // 1) 抓起始页 + 同域链接页。SPA 各路由往往返回同一份 HTML，用内容指纹去重避免重复解析。
  const pageQueue = [...startPages];
  const htmlSeen = new Set();
  while (pageQueue.length && pagesSeen.size < MAX_PAGES) {
    const pageUrl = pageQueue.shift();
    if (pagesSeen.has(pageUrl)) continue;
    pagesSeen.add(pageUrl);
    let html;
    try { html = await fetchText(pageUrl, 15000); } catch (e) { continue; }
    if (/\/fstar(\/|$)/i.test(pageUrl)) acc.fromFstarPage = true;
    const fp = html.length + ':' + html.slice(0, 300);
    if (htmlSeen.has(fp)) continue;      // 同一份 SPA 外壳，已解析过
    htmlSeen.add(fp);
    const { pages, scripts } = extractLinks(html, pageUrl, origin);
    // 主 bundle 优先(vendor 太大且无业务地址，跳过)
    scripts.filter(s => !/vendor/i.test(s)).forEach(addJs);
    pages.filter(p => !pagesSeen.has(p)).forEach(p => pageQueue.push(p));
  }

  // 2) 逐层抓 JS，并从 JS 里继续发现 chunk(最多两轮，避免无限递归)
  for (let round = 0; round < 2 && jsQueue.length; round++) {
    const batch = jsQueue.splice(0, jsQueue.length).filter(u => !jsSeen.has(u));
    batch.forEach(u => jsSeen.add(u));
    const bodies = await fetchMany(batch, 10, 25000);
    for (const { url, body } of bodies) {
      extractViteAddresses(body, found, all);
      if (acc.fromFstarPage && !acc.portal) acc.portal = '/fstar/';
      extractDerivedAndPermitInfo(body, url, origin, acc);
      // 继续发现 chunk
      if (round === 0) extractChunks(body, url, origin).filter(u => !jsSeen.has(u)).forEach(addJs);
    }
  }

  // 2b) 从 JS 里提取站内路由(SPA 的导航写在 JS 里，HTML 的 <a> 抓不到)，
  // 再抓这些页面 —— 保证"同域名下任何链接"都覆盖到。
  if (deep && pagesSeen.size < MAX_PAGES) {
    const routeSet = new Set();
    const bodies = await fetchMany([...jsSeen].slice(0, 8), 4, 20000);
    for (const { body } of bodies) {
      for (const m of body.matchAll(/["'`](\/[a-z][a-z0-9/_-]{2,40})["'`]/g)) {
        const p = m[1];
        // 只保留像路由的(排除 assets/静态资源)
        if (/^\/(dapp|dashboard|market|game|claim|ranks|v9|fstar|relief|lp|operator|simulator)/i.test(p) && !/\.(js|css|png|svg|jpg)$/i.test(p)) {
          routeSet.add(p);
        }
      }
    }
    for (const p of routeSet) {
      if (pagesSeen.size >= MAX_PAGES) break;
      const u = absoluteUrl(origin + '/', p);
      if (!u || pagesSeen.has(u)) continue;
      pagesSeen.add(u);
      try {
        const html = await fetchText(u, 12000);
        const { scripts } = extractLinks(html, u, origin);
        scripts.filter(s => !/vendor/i.test(s)).forEach(addJs);
      } catch (e) { }
    }
    // 新发现的 chunk 也抓一遍(补全)
    const extra = jsQueue.splice(0, jsQueue.length).filter(u => !jsSeen.has(u));
    extra.forEach(u => jsSeen.add(u));
    if (extra.length) {
      const more = await fetchMany(extra, 10, 20000);
      for (const { url, body } of more) {
        extractViteAddresses(body, found, all);
        extractDerivedAndPermitInfo(body, url, origin, acc);
      }
    }
  }

  // 3) ABI 特征兜底: 对还没有值的字段，在 JS 里找"地址附近出现特征函数名"的
  const viaAbi = {};
  if (Object.keys(found).length < Object.keys(WEB_CONTRACT_MAP).length) {
    const missing = ABI_FINGERPRINTS.filter(fp => !found[fp.field]);
    if (missing.length) {
      const bodies = await fetchMany([...jsSeen].slice(0, 20), 10, 20000);
      for (const { body } of bodies) {
        for (const fp of missing) {
          if (found[fp.field]) continue;
          const addr = findAddressByFingerprint(body, fp.need);
          if (addr) { found[fp.field] = addr; viaAbi[fp.field] = addr; }
        }
      }
    }
  }
  // 派生字段(只接受同源地址): API 路径 → 绝对 URL；门户 → origin + /fstar/
  const derived = {};
  if (acc.apiPaths.PERMIT_API_BASE) derived.PERMIT_API_BASE = origin + acc.apiPaths.PERMIT_API_BASE;
  if (acc.apiPaths.FSTAR_API_BASE) derived.FSTAR_API_BASE = origin + acc.apiPaths.FSTAR_API_BASE;
  if (acc.portal) derived.FSTAR_GAME_URL = origin + acc.portal;
  const permitMethods = { v9: acc.permit.v9 || null, fstar: acc.permit.fstar || null, legacy: acc.permit.legacy || null };
  return { found, all, derived, apiPaths: acc.apiPaths, permitMethods, portal: acc.portal ? origin + acc.portal : null, origin, jsUrls: [...jsSeen], pagesScanned: pagesSeen.size, viaAbi };
}
// 在 JS 文本里找"上下文含指定函数名"的地址
// v1.7.1: 6000 字符窗口几乎必然命中特征函数名，返回的只是"文本顺序上第一个地址"。
// 收紧到 600 字符，并要求候选唯一；多个候选一律返回 null（宁可不认，不可认错）。
function findAddressByFingerprint(js, needFns) {
  const addrRe = /0x[a-fA-F0-9]{40}/g;
  const hits = [];
  let m;
  while ((m = addrRe.exec(js))) {
    const addr = m[0];
    if (/^0x0{40}$/.test(addr)) continue;
    const ctx = js.slice(Math.max(0, m.index - 600), m.index + 600);
    if (needFns.every(fn => ctx.includes(fn))) hits.push(addr.toLowerCase());
  }
  const uniq = [...new Set(hits)];
  return uniq.length === 1 ? uniq[0] : null;
}
// 校验地址在链上有代码；返回 {key:bool}。
// v1.7.1: 每个 key 都显式写入结果；RPC 失败一律 false（调用方据此拒绝全部写回）。
async function validateContractAddresses(addrs) {
  const out = {};
  await Promise.all(Object.entries(addrs).map(async ([k, a]) => {
    if (!/^0x[a-fA-F0-9]{40}$/.test(a)) { out[k] = false; return; }
    try {
      const code = await mgr.rpc(p => p.getCode(a));
      out[k] = !!(code && code !== '0x');
    } catch (e) { out[k] = false; }
  }));
  return out;
}
// 校验派生 URL(API 基址 / 子币门户): 必须 http(s) 且与 GAME_URL 同源(防网页污染把请求引去外站)。
function validateDerivedUrls(derived, origin) {
  const out = {};
  for (const [k, v] of Object.entries(derived || {})) {
    try {
      const u = new URL(String(v));
      out[k] = (u.protocol === 'https:' || u.protocol === 'http:') && u.origin === origin;
    } catch (e) { out[k] = false; }
  }
  return out;
}

// v1.7.1: 决定哪些网页地址允许写回 config.json（纯函数，可回归测试）。
// 原则: 校验必须显式通过；RPC 不可用(valid 为空)一个都不写；ABI 启发式不碰资金字段；
// 资金字段默认冻结，只有显式配置 WEB_SYNC_ALLOW_FUNDS_KEYS 才放行。
// v1.11.0: 额外支持派生字段(derived/validDerived): 仅接受同源校验通过的 API 基址/子币门户。
function filterSyncCandidates(found, valid, viaAbi, cfg, derived = null, validDerived = null) {
  const accepted = {}, rejected = {};
  const allowFunds = !!(cfg && cfg.WEB_SYNC_ALLOW_FUNDS_KEYS);
  const v = valid || {}, abi = viaAbi || {};
  for (const [k, addr] of Object.entries(found || {})) {
    if (!Object.prototype.hasOwnProperty.call(WEB_CONTRACT_MAP, k)) {
      rejected[k] = '非白名单字段'; continue;
    }
    if (v[k] !== true) { rejected[k] = '链上校验未通过或 RPC 不可用'; continue; }
    if (abi[k]) { rejected[k] = 'ABI 启发式结果不写回'; continue; }
    if (WEB_FUNDS_KEYS.includes(k) && !allowFunds) {
      rejected[k] = '资金相关字段默认冻结(WEB_SYNC_ALLOW_FUNDS_KEYS=false)'; continue;
    }
    accepted[k] = addr;
  }
  const vd = validDerived || {};
  for (const [k, val] of Object.entries(derived || {})) {
    if (!Object.prototype.hasOwnProperty.call(WEB_DERIVED_MAP, k)) { rejected[k] = '非白名单派生字段'; continue; }
    if (vd[k] !== true) { rejected[k] = '站点不同源或 URL 无效'; continue; }
    accepted[k] = val;
  }
  return { accepted, rejected };
}
// 把探测到的地址与派生字段写回 config.json（保留其它配置，只改白名单字段）
function saveWebContracts(found, derived = null) {
  let cfg = {};
  try {
    const raw = fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, '');
    cfg = JSON.parse(raw);
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
  } catch (e) { /* 新文件 */ }
  let changed = 0;
  for (const [k, v] of Object.entries(found || {})) {
    if (!Object.prototype.hasOwnProperty.call(WEB_CONTRACT_MAP, k)) continue;  // v1.7.1: 不写未知键
    if (/^0x[a-fA-F0-9]{40}$/.test(v) && cfg[k] !== v) { cfg[k] = v; changed++; }
  }
  for (const [k, v] of Object.entries(derived || {})) {
    if (!Object.prototype.hasOwnProperty.call(WEB_DERIVED_MAP, k)) continue;
    if (typeof v === 'string' && v && cfg[k] !== v) { cfg[k] = v; changed++; }
  }
  if (changed) {
    const tmp = CONFIG_FILE + '.tmp';
    try {
      fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, CONFIG_FILE);
    } finally { if (fs.existsSync(tmp)) { try { fs.unlinkSync(tmp); } catch (e) { } } }
  }
  return changed;
}
// 完整同步流程: 探测 -> 校验链上代码/同源 URL -> 写回(config)；返回报告(含子母币许可方式)
async function syncWebContracts(apply, deep) {
  info('SYS', `从网页广域探测合约: ${CFG.GAME_URL}`);
  const r = await probeWebContracts(CFG.GAME_URL, CFG.MARKET_URL, deep);
  const keys = Object.keys(r.found);
  if (!keys.length) throw new Error('未从网页解析到任何合约地址(JS 结构可能变化)');
  info('SYS', `扫描 ${r.pagesScanned} 个页面 / ${r.jsUrls.length} 个 JS，找到 ${keys.length} 个合约: ${keys.join(', ')}`);
  if (r.viaAbi && Object.keys(r.viaAbi).length) {
    info('SYS', `其中 ${Object.keys(r.viaAbi).join(', ')} 由 ABI 特征识别(VITE 映射缺失)`);
  }
  // v1.7.1: RPC 不可用 / 校验失败时一个地址都不写回（旧版 valid={} 会让所有地址无条件通过）。
  if (!mgr.provider) {
    try { await mgr.pickBest(); } catch (e) { warn('SYS', 'RPC 不可用，本次不写回任何合约地址: ' + formatError(e).slice(0, 100)); }
  }
  const valid = mgr.provider ? await validateContractAddresses(r.found) : {};
  const validDerived = validateDerivedUrls(r.derived, r.origin);
  const { accepted, rejected } = filterSyncCandidates(r.found, valid, r.viaAbi, CFG, r.derived, validDerived);
  for (const [k, why] of Object.entries(rejected)) {
    warn('SYS', `${k}=${(r.found[k] || (r.derived || {})[k])} 未写回: ${why}`);
  }
  if (!Object.keys(accepted).length) {
    warn('SYS', '没有任何合约地址通过校验，config.json 保持不变（不会因网页污染改授权对象）');
  }
  const accAddr = {}, accDerived = {};
  for (const [k, v] of Object.entries(accepted)) {
    if (Object.prototype.hasOwnProperty.call(WEB_CONTRACT_MAP, k)) accAddr[k] = v; else accDerived[k] = v;
  }
  const changed = apply ? saveWebContracts(accAddr, accDerived) : 0;
  return { found: r.found, accepted, rejected, all: r.all, derived: r.derived, validDerived, apiPaths: r.apiPaths, permitMethods: r.permitMethods, portal: r.portal, origin: r.origin, jsUrls: r.jsUrls, pagesScanned: r.pagesScanned, viaAbi: r.viaAbi, changed };
}
// v1.11.0 运行时站点探测: 从 GAME_URL(主域名或任意页面)直接探测子母币合约、市场合约与入场许可方式，
// 链上校验通过/同源校验通过的字段直接覆盖到内存 CFG(不写 config.json)。探测失败保留内置/配置值。
async function discoverSiteConfig(opts = {}) {
  const r = await probeWebContracts(CFG.GAME_URL, CFG.MARKET_URL, opts.deep !== false);
  const applied = {}, rejected = {};
  let valid = {}, validDerived = {};
  if (opts.applyOverrides !== false && CFG.SITE_DISCOVERY) {
    valid = mgr.provider ? await validateContractAddresses(r.found) : {};
    validDerived = validateDerivedUrls(r.derived, r.origin);
    for (const [k, v] of Object.entries(r.found)) {
      if (!Object.prototype.hasOwnProperty.call(WEB_CONTRACT_MAP, k)) continue;
      if (valid[k] === true) { if (CFG[k] !== v) { CFG[k] = v; applied[k] = v; } }
      else rejected[k] = '链上校验未通过或 RPC 不可用';
    }
    for (const [k, v] of Object.entries(r.derived || {})) {
      if (!Object.prototype.hasOwnProperty.call(WEB_DERIVED_MAP, k)) continue;
      if (validDerived[k] === true) { if (CFG[k] !== v) { CFG[k] = v; applied[k] = v; } }
      else rejected[k] = '站点不同源或 URL 无效';
    }
  }
  return { ...r, applied, rejected };
}

// ---------------- FTS 自动买卖 ----------------
const MARKET_ABI = [
  'function fts() view returns (address)',
  'function usdt() view returns (address)',
  'function pair() view returns (address)',
  'function poolPrice() view returns (uint256)',
  'function nextOrderId() view returns (uint256)',
  'function orders(uint256) view returns (address seller, uint256 ftsAmount, uint256 totalPriceU, uint256 createdAt, uint8 status, uint256 feeBps)',
  'function fillOrder(uint256 orderId)',
  'function createOrder(uint256 ftsAmount, uint256 totalPriceU) returns (uint256)',
  'function cancelOrder(uint256 orderId)'
];
const PAIR_ABI = [
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
  'function token0() view returns (address)',
  'function token1() view returns (address)'
];
// v1.7.1: token0 既不是 FTS 也不是 USDT 时必须拒绝，不能默默用错储备算出错误价格去挂单。
function computeFtsSpotPrice(r0, r1, token0, ftsAddr, usdtAddr, formatUnits) {
  const a = String(token0).toLowerCase();
  const fts = String(ftsAddr).toLowerCase(), usdt = String(usdtAddr).toLowerCase();
  if (a !== fts && a !== usdt) return null;
  const v0 = Number(formatUnits(r0, 18)), v1 = Number(formatUnits(r1, 18));
  if (!(v0 > 0) || !(v1 > 0)) return null;
  const vFts = a === fts ? v0 : v1;
  const vUsdt = a === usdt ? v0 : v1;
  if (!(vFts > 0) || !(vUsdt > 0)) return null;
  return vUsdt / vFts;
}
// 读 FTS 真实价格: 从 DEX pair 储备算 USDT/FTS，不读市场挂单价(用户要求)
async function getFtsSpotPrice(market) {
  const pairAddr = await mgr.rpc(p => market.pair());
  const ftsAddr = await mgr.rpc(p => market.fts());
  const usdtAddr = await mgr.rpc(p => market.usdt());
  const pair = new ethers.Contract(pairAddr, PAIR_ABI, mgr.provider);
  const [res, t0] = await Promise.all([
    mgr.rpc(p => pair.getReserves()),
    mgr.rpc(p => pair.token0())
  ]);
  const r0 = BigInt(res.reserve0 || res[0]);
  const r1 = BigInt(res.reserve1 || res[1]);
  if (r0 <= 0n || r1 <= 0n) return null;
  // v1.7.1: 交给纯函数统一校验 token0 归属与储备有效性
  return computeFtsSpotPrice(r0, r1, t0, ftsAddr, usdtAddr, ethers.formatUnits);
}
// 扫描活跃挂单(status=1)，返回 [{id, seller, ftsAmount, totalPriceU, unitPrice}]，按单价升序
async function scanMarketOrders(market, scanN) {
  const nextId = Number(await mgr.rpc(p => market.nextOrderId()));
  if (!Number.isFinite(nextId) || nextId <= 1) return [];
  const from = Math.max(1, nextId - scanN);
  const ids = Array.from({ length: nextId - from }, (_, i) => from + i);
  // v1.7.1: 多账号时任何一个自有账号的挂单都不能被自己吃掉
  const mine = new Set(instances.map(i => String(i.address || '').toLowerCase()));
  const results = await Promise.all(ids.map(async id => {
    try {
      const o = await mgr.rpc(p => market.orders(id));
      const status = Number(o.status !== undefined ? o.status : o[4]);
      if (status !== 1) return null;                       // 只关心活跃挂单
      const seller = String(o.seller !== undefined ? o.seller : o[0]);
      if (mine.has(seller.toLowerCase())) return null;      // 不吃任何一个自有账号的单
      const ftsAmount = BigInt(o.ftsAmount !== undefined ? o.ftsAmount : o[1]);
      const totalPriceU = BigInt(o.totalPriceU !== undefined ? o.totalPriceU : o[2]);
      if (ftsAmount <= 0n) return null;
      const unitPrice = Number(ethers.formatUnits(totalPriceU, 18)) / Number(ethers.formatUnits(ftsAmount, 18));
      return { id, seller, ftsAmount, totalPriceU, unitPrice };
    } catch (e) { return null; }
  }));
  return results.filter(Boolean).sort((a, b) => a.unitPrice - b.unitPrice);
}
// v1.7.1: 买单"今日已花费"必须跨重启累计，否则重启即清零、上限形同虚设。
function readDailySpent(stateFile, addr, fsMod) {
  try {
    const d = JSON.parse(fsMod.readFileSync(stateFile, 'utf8'));
    const day = new Date().toISOString().slice(0, 10);
    const v = d && d[day] && d[day][String(addr).toLowerCase()];
    return Number(v) > 0 ? Number(v) : 0;
  } catch (e) { return 0; }
}
function writeDailySpent(stateFile, addr, spent, fsMod) {
  try {
    let d = {};
    try { d = JSON.parse(fsMod.readFileSync(stateFile, 'utf8')) || {}; } catch (e) { }
    const day = new Date().toISOString().slice(0, 10);
    if (!d[day] || typeof d[day] !== 'object') d[day] = {};
    d[day][String(addr).toLowerCase()] = spent;
    const days = Object.keys(d).sort();
    while (days.length > 7) delete d[days.shift()];
    fsMod.writeFileSync(stateFile, JSON.stringify(d, null, 2), { mode: 0o600 });
  } catch (e) { /* 状态写不了就退化为进程内计数，不阻断交易 */ }
}
// v1.7.1: 查自己名下仍活跃的挂单，避免同一价位反复 createOrder
async function scanMyActiveOrders(market, addr, scanN) {
  const nextId = Number(await mgr.rpc(p => market.nextOrderId()));
  if (!Number.isFinite(nextId) || nextId <= 1) return [];
  const from = Math.max(1, nextId - scanN);
  const mine = String(addr).toLowerCase();
  const ids = Array.from({ length: nextId - from }, (_, i) => from + i);
  const out = await Promise.all(ids.map(async id => {
    try {
      const o = await mgr.rpc(p => market.orders(id));
      const status = Number(o.status !== undefined ? o.status : o[4]);
      const seller = String(o.seller !== undefined ? o.seller : o[0]);
      return status === 1 && seller.toLowerCase() === mine ? id : null;
    } catch (e) { return null; }
  }));
  return out.filter(x => x !== null);
}
// 买单循环: 单价低于阈值时吃单，总额不超上限
// v1.8.6: market 合约每轮循环重建 —— 旧实现把 Contract 固化在启动时的 wallet 上，
// 节点轮换(onRotate 重绑 inst.wallet)后交易循环仍打失效旧节点，且永不恢复。
async function tradeBuyLoop(inst) {
  let spent = readDailySpent(CFG.TRADE_STATE_FILE, inst.address, fs);
  while (true) {
    const market = new ethers.Contract(CFG.MARKET_ADDR, MARKET_ABI, inst.wallet);
    try {
      if (CFG.TRADE_BUY_MAX_PRICE === null || CFG.TRADE_BUY_MAX_TOTAL === null) {
        warnOnce(inst.address, '买单已开启但未配置阈值(TRADE_BUY_MAX_PRICE/TRADE_BUY_MAX_TOTAL)，跳过', 300000);
        await sleep(CFG.TRADE_CHECK_MS); continue;
      }
      if (spent >= CFG.TRADE_BUY_MAX_TOTAL) {
        warnOnce(inst.address, `买单今日已花费 ${spent.toFixed(2)}U 达到上限 ${CFG.TRADE_BUY_MAX_TOTAL}U，停止`, 300000);
        await sleep(CFG.TRADE_CHECK_MS); continue;
      }
      const orders = await scanMarketOrders(market, CFG.TRADE_BUY_SCAN_N);
      const affordable = orders.filter(o => o.unitPrice <= CFG.TRADE_BUY_MAX_PRICE);
      for (const o of affordable) {
        const cost = Number(ethers.formatUnits(o.totalPriceU, 18));
        if (spent + cost > CFG.TRADE_BUY_MAX_TOTAL) continue;
        // 用 sendTx 走统一的 nonce/gas 管理，避免撞号
        const okTx = await sendTx(inst, {
          label: `[买单] 吃单#${o.id} 单价${o.unitPrice.toFixed(4)}U`,
          contract: market, method: 'fillOrder', args: [o.id]
        });
        if (okTx) {
          spent += cost;
          writeDailySpent(CFG.TRADE_STATE_FILE, inst.address, spent, fs);
          info(inst.address, `[买单] 已吃单#${o.id} 花费 ${cost.toFixed(2)}U，今日累计 ${spent.toFixed(2)}U`);
        }
        if (spent >= CFG.TRADE_BUY_MAX_TOTAL) break;
      }
    } catch (e) {
      warnOnce(inst.address, '买单循环异常: ' + formatError(e).slice(0, 120), 60000);
    }
    await sleep(CFG.TRADE_CHECK_MS);
  }
}
// 卖单循环: 读真实价，满足条件时挂单(createOrder)
async function tradeSellLoop(inst) {
  let listed = 0;
  let lastAt = 0;
  while (true) {
    const market = new ethers.Contract(CFG.MARKET_ADDR, MARKET_ABI, inst.wallet);
    try {
      const spot = await getFtsSpotPrice(market);
      if (!spot) { warnOnce(inst.address, '卖单: 读不到 FTS 真实价格(pair 储备异常)，跳过', 300000); await sleep(CFG.TRADE_CHECK_MS); continue; }
      let shouldSell = false, targetPrice = 0;
      if (CFG.TRADE_SELL_MODE === 'fixed') {
        if (CFG.TRADE_SELL_PRICE !== null && spot >= CFG.TRADE_SELL_PRICE) { shouldSell = true; targetPrice = CFG.TRADE_SELL_PRICE; }
      } else if (CFG.TRADE_SELL_MODE === 'spotminus') {
        // 时价减差值: 只要价差参数有效就挂(挂单价=真实价-差值)
        if (CFG.TRADE_SELL_PRICE !== null && spot > CFG.TRADE_SELL_PRICE) { shouldSell = true; targetPrice = spot - CFG.TRADE_SELL_PRICE; }
      } else {
        warnOnce(inst.address, '卖单模式无效(应设 fixed 或 spotminus)，跳过', 300000);
      }
      // v1.7.1: 三道闸门 —— 累计上限 / 冷却 / 已有活跃挂单，杜绝条件满足时无限重复挂单
      const maxOrders = Math.max(1, Number(CFG.TRADE_SELL_MAX_ORDERS) || 1);
      if (listed >= maxOrders) {
        warnOnce(inst.address, `卖单累计已挂 ${listed} 单达到上限 ${maxOrders}，不再重复挂单`, 300000);
        await sleep(CFG.TRADE_CHECK_MS); continue;
      }
      if (Date.now() - lastAt < (Number(CFG.TRADE_SELL_COOLDOWN_MS) || 300000)) {
        await sleep(CFG.TRADE_CHECK_MS); continue;
      }
      if (shouldSell && targetPrice > 0 && CFG.TRADE_SELL_AMOUNT !== null) {
        const mine = await scanMyActiveOrders(market, inst.address, CFG.TRADE_BUY_SCAN_N);
        if (mine.length) {
          warnOnce(inst.address, `已有 ${mine.length} 个自己的活跃挂单，跳过本次挂单`, 300000);
          await sleep(CFG.TRADE_CHECK_MS); continue;
        }
        const ftsAmount = ethers.parseUnits(String(CFG.TRADE_SELL_AMOUNT), 18);
        const totalPriceU = ethers.parseUnits((targetPrice * CFG.TRADE_SELL_AMOUNT).toFixed(6), 18);
        const okTx = await sendTx(inst, {
          label: `[卖单] 挂 ${CFG.TRADE_SELL_AMOUNT} FTS @${targetPrice.toFixed(4)}U(真实价${spot.toFixed(4)})`,
          contract: market, method: 'createOrder', args: [ftsAmount, totalPriceU]
        });
        if (okTx) { listed++; lastAt = Date.now(); info(inst.address, `[卖单] 已挂单 ${CFG.TRADE_SELL_AMOUNT} FTS @${targetPrice.toFixed(4)}U (累计 ${listed}/${maxOrders})`); }
      }
    } catch (e) {
      warnOnce(inst.address, '卖单循环异常: ' + formatError(e).slice(0, 120), 60000);
    }
    await sleep(CFG.TRADE_CHECK_MS);
  }
}
function startTrading(inst) {
  if (!CFG.TRADE_BUY_ENABLED && !CFG.TRADE_SELL_ENABLED) return;
  const addr = CFG.MARKET_ADDR;
  if (!/^0x[a-fA-F0-9]{40}$/.test(addr || '')) {
    // v1.8.6: --sync-web 命令自 v1.8.2 起已并入 --probe，提示不能再指向不存在的命令
    warn(inst.address, 'FTS 买卖已开启但市场合约地址无效，请先运行 --probe 重新探测，或在 config.json 配置 MARKET_ADDR');
    return;
  }
  if (CFG.TRADE_BUY_ENABLED) { info(inst.address, `买单循环启动(阈值≤${CFG.TRADE_BUY_MAX_PRICE}U, 上限${CFG.TRADE_BUY_MAX_TOTAL}U)`); tradeBuyLoop(inst); }
  if (CFG.TRADE_SELL_ENABLED) { info(inst.address, `卖单循环启动(模式${CFG.TRADE_SELL_MODE}, 阈值${CFG.TRADE_SELL_PRICE})`); tradeSellLoop(inst); }
}

// ---------------- 钱包加载 / 自动加密(v1.11.0: 免密码) ----------------
// 设计要求(v1.11.0):
//   - 加密由脚本自动完成，不再要求用户手动设置 FTS_WALLET_PASSWORD，也没有任何"输入密码"的交互。
//   - 只加密敏感内容: 私钥、钱包地址(wallets.json 整体) 与 GitHub 更新 Token(config.json 的 UPDATE_TOKEN_ENC)。
//   - 自动密钥保存在脚本目录 secret.key (32 随机字节, 0600)；加解密对调用方完全透明。
//   - 兼容旧版 v1 密码加密文件: 若环境里恰好有旧密码 FTS_WALLET_PASSWORD, 读取后自动迁移为 v2 自动加密。
function loadWallets() {
  if (!fs.existsSync(WALLETS_FILE)) {
    fatal('CFG', `找不到 ${WALLETS_FILE}，请先运行配置向导`);
    return [];
  }
  let data;
  try { data = JSON.parse(fs.readFileSync(WALLETS_FILE, 'utf8').replace(/^﻿/, '')); }
  catch (e) { fatal('CFG', `wallets.json 解析失败: ${e.message}`); return []; }
  let plain = data;
  if (data && data.encrypted === true) {
    try { plain = decryptWalletsObject(data); }
    catch (e) { fatal('CFG', '钱包解密失败: ' + e.message); return []; }
  } else {
    warn('CFG', '⚠️ wallets.json 是明文存储，将在启动时自动加密');
  }
  const list = (plain && plain.wallets) || [];
  const out = [];
  for (const c of list) {
    try {
      if (!/^(0x)?[0-9a-fA-F]{64}$/.test(c.PRIVATE_KEY || '')) { fatal('CFG', `私钥格式错误(需64位hex): ${short(c.ADDRESS)}`); continue; }
      const pk = c.PRIVATE_KEY.startsWith('0x') ? c.PRIVATE_KEY : '0x' + c.PRIVATE_KEY;
      const wallet = new ethers.Wallet(pk);
      if (!/^0x[a-fA-F0-9]{40}$/.test(c.ADDRESS || '')) { fatal('CFG', `地址格式错误: ${c.ADDRESS}`); continue; }
      if (wallet.address.toLowerCase() !== c.ADDRESS.toLowerCase()) { fatal('CFG', `私钥与地址不匹配: 配置=${c.ADDRESS} 实际=${wallet.address}`); continue; }
      if (!/^0x[a-fA-F0-9]{40}$/.test(c.REFERRER || '')) { fatal('CFG', `推荐人地址格式错误: ${c.REFERRER}`); continue; }
      out.push({ ...c, pk, wallet });
    } catch (e) {
      fatal('CFG', `账号加载失败: ${formatError(e)}`);
    }
  }
  return out;
}

const CRYPTO = require('crypto');
const WALLET_ENC_VERSION = 1;        // 旧版: 用户密码(scrypt)派生的 AES-256-GCM
const AUTO_ENC_VERSION = 2;          // v1.11.0: secret.key 自动加密(免密码)
const SECRET_KEY_FILE = path.join(ROOT, 'secret.key');
const TOKEN_ENC_PREFIX = 'ftssec1:';

function deriveKey(secret, salt) {
  return CRYPTO.scryptSync(String(secret), salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}
function encryptWalletsFile(plainObj, password) {
  const salt = CRYPTO.randomBytes(16);
  const iv = CRYPTO.randomBytes(12);
  const key = deriveKey(password, salt);
  const cipher = CRYPTO.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(plainObj), 'utf8');
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  key.fill(0); plaintext.fill(0);
  return {
    v: WALLET_ENC_VERSION, encrypted: true,
    salt: salt.toString('hex'), iv: iv.toString('hex'),
    tag: tag.toString('hex'), data: enc.toString('hex')
  };
}
function decryptWalletsFile(obj, password) {
  if (!obj || obj.encrypted !== true) throw new Error('不是加密格式');
  if (obj.v !== WALLET_ENC_VERSION && obj.v !== AUTO_ENC_VERSION) throw new Error('不支持的加密版本: ' + obj.v);
  const salt = Buffer.from(obj.salt, 'hex'), iv = Buffer.from(obj.iv, 'hex');
  const tag = Buffer.from(obj.tag, 'hex'), enc = Buffer.from(obj.data, 'hex');
  const key = deriveKey(password, salt);
  const decipher = CRYPTO.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  let dec;
  try { dec = Buffer.concat([decipher.update(enc), decipher.final()]); }
  catch (e) { key.fill(0); throw new Error('解密失败: 密钥错误或文件被篡改'); }
  key.fill(0);
  const txt = dec.toString('utf8'); dec.fill(0);
  return JSON.parse(txt);
}
function encryptWalletsAuto(plainObj, secret) {
  const salt = CRYPTO.randomBytes(16);
  const iv = CRYPTO.randomBytes(12);
  const key = deriveKey(secret, salt);
  const cipher = CRYPTO.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(plainObj), 'utf8');
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  key.fill(0); plaintext.fill(0);
  return {
    v: AUTO_ENC_VERSION, encrypted: true, auto: true, cipher: 'aes-256-gcm', kdf: 'scrypt(secret.key)',
    salt: salt.toString('hex'), iv: iv.toString('hex'),
    tag: tag.toString('hex'), data: enc.toString('hex')
  };
}
// 旧版密码只从环境变量读(用于一次性迁移 v1 文件)；脚本任何地方都不会向用户索要密码。
function getWalletPassword() {
  return process.env.FTS_WALLET_PASSWORD || null;
}
function readSecretKey() {
  try {
    const raw = fs.readFileSync(SECRET_KEY_FILE, 'utf8').trim();
    if (/^[0-9a-fA-F]{64,}$/.test(raw) && raw.length % 2 === 0) return raw.toLowerCase();
  } catch (e) { }
  return null;
}
function getOrCreateSecretKey() {
  const existing = readSecretKey();
  if (existing) return existing;
  const key = CRYPTO.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(SECRET_KEY_FILE, key + '\n', { mode: 0o600 });
    try { fs.chmodSync(SECRET_KEY_FILE, 0o600); } catch (e) { }
    return key;
  } catch (e) {
    warnOnce('CFG', '无法写入自动加密密钥 secret.key，将退回明文存储: ' + formatError(e).slice(0, 120), 60000);
    return null;
  }
}
function decryptWalletsObject(data) {
  if (!data || data.encrypted !== true) return data;
  if (data.auto === true || data.v === AUTO_ENC_VERSION) {
    const secret = readSecretKey();
    if (!secret) { const e = new Error('缺少自动加密密钥 secret.key，无法解密 wallets.json（请恢复/备份该文件，或用旧版密码重新导入）'); e.code = 'SECRET_KEY_MISSING'; throw e; }
    return decryptWalletsFile(data, secret);
  }
  // 旧版 v1(用户密码): 只读环境变量，不交互索要
  const pwd = getWalletPassword();
  if (!pwd) {
    const e = new Error('wallets.json 是旧版密码加密(v1)。设置一次旧密码环境变量 FTS_WALLET_PASSWORD 后运行脚本即可自动迁移为免密码自动加密(之后不再需要)');
    e.code = 'LEGACY_PASSWORD_REQUIRED';
    throw e;
  }
  return decryptWalletsFile(data, pwd);
}
function readWalletsPlain() {
  if (!fs.existsSync(WALLETS_FILE)) return { exists: false, plain: { wallets: [] }, encrypted: false };
  const data = JSON.parse(fs.readFileSync(WALLETS_FILE, 'utf8').replace(/^﻿/, ''));
  const plain = decryptWalletsObject(data);
  if (!plain || typeof plain !== 'object' || !Array.isArray(plain.wallets)) throw new Error('wallets.json 结构无效(缺少 wallets 数组)');
  return { exists: true, plain, encrypted: data.encrypted === true };
}
// 统一写盘: 只要 secret.key 可用就写成 v2 加密(私钥 + 地址都在密文里)；写前自检解密。
function writeWalletsPlain(plain, opts) {
  opts = opts || {};
  const obj = { wallets: Array.isArray(plain.wallets) ? plain.wallets : [] };
  const secret = getOrCreateSecretKey();
  let out = null, encrypted = false;
  if (secret) {
    try {
      const enc = encryptWalletsAuto(obj, secret);
      const back = decryptWalletsFile(enc, secret);
      if (!back || !Array.isArray(back.wallets) || back.wallets.length !== obj.wallets.length) throw new Error('解密后账号数不符');
      out = enc; encrypted = true;
    } catch (e) { warn('CFG', '钱包加密自检失败，改为明文写入: ' + e.message); out = null; }
  }
  if (!out) out = obj;
  const tmp = WALLETS_FILE + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch (e) { }
    fs.renameSync(tmp, WALLETS_FILE);
    try { fs.chmodSync(WALLETS_FILE, 0o600); } catch (e) { }
  } finally { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e) { } }
  if (!opts.quiet && encrypted) ok('CFG', 'wallets.json 已自动加密保存(私钥、钱包地址；密钥为本目录 secret.key，无需密码)');
  return encrypted;
}
// config.json 里的敏感值(GitHub 更新 Token)用同一把自动密钥加密成字符串。
function encryptConfigSecret(text) {
  const secret = getOrCreateSecretKey();
  if (!secret) return '';
  const salt = CRYPTO.randomBytes(16), iv = CRYPTO.randomBytes(12);
  const key = deriveKey(secret, salt);
  const cipher = CRYPTO.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(Buffer.from(String(text), 'utf8')), cipher.final()]);
  const tag = cipher.getAuthTag(); key.fill(0);
  const env = { v: AUTO_ENC_VERSION, auto: true, salt: salt.toString('hex'), iv: iv.toString('hex'), tag: tag.toString('hex'), data: enc.toString('hex') };
  return TOKEN_ENC_PREFIX + Buffer.from(JSON.stringify(env), 'utf8').toString('base64');
}
function decryptConfigSecret(blob) {
  if (typeof blob !== 'string' || !blob.startsWith(TOKEN_ENC_PREFIX)) return '';
  const secret = readSecretKey();
  if (!secret) return '';
  try {
    const env = JSON.parse(Buffer.from(blob.slice(TOKEN_ENC_PREFIX.length), 'base64').toString('utf8'));
    const key = deriveKey(secret, Buffer.from(env.salt, 'hex'));
    const decipher = CRYPTO.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'hex'));
    decipher.setAuthTag(Buffer.from(env.tag, 'hex'));
    const dec = Buffer.concat([decipher.update(Buffer.from(env.data, 'hex')), decipher.final()]);
    key.fill(0);
    return dec.toString('utf8');
  } catch (e) { return ''; }
}
// 自动加密(v1.11.0): 明文 -> 立即加密；旧版 v1 密码密文 + 环境里有旧密码 -> 迁移为自动加密；v2 -> 无需处理。
function autoEncryptWallets(opts) {
  opts = opts || {};
  const quiet = !!opts.quiet;
  if (!fs.existsSync(WALLETS_FILE)) { if (!quiet) warn('CFG', '找不到 ' + WALLETS_FILE + '，跳过加密'); return false; }
  let obj;
  try { obj = JSON.parse(fs.readFileSync(WALLETS_FILE, 'utf8').replace(/^﻿/, '')); }
  catch (e) { if (!quiet) warn('CFG', 'wallets.json 解析失败，跳过加密: ' + e.message); return false; }
  if (obj && obj.encrypted === true) {
    if (obj.auto === true || obj.v === AUTO_ENC_VERSION) return false;    // 已是自动加密
    const pwd = getWalletPassword();
    if (!pwd) {
      if (!quiet) warnOnce('CFG', 'wallets.json 是旧版密码加密(v1)；设置一次 FTS_WALLET_PASSWORD 运行即可自动迁移为免密码自动加密(之后不再需要)', 60000);
      return false;
    }
    let plain;
    try { plain = decryptWalletsFile(obj, pwd); } catch (e) { warn('CFG', '旧版 wallets.json 解密失败: ' + e.message); return false; }
    try { writeWalletsPlain(plain, { quiet: true }); } catch (e) { warn('CFG', '迁移自动加密失败: ' + formatError(e)); return false; }
    if (!quiet) ok('CFG', '旧版密码加密已迁移为自动加密(secret.key，不再需要 FTS_WALLET_PASSWORD)');
    return true;
  }
  if (!obj || !Array.isArray(obj.wallets) || !obj.wallets.length) { if (!quiet) info('CFG', 'wallets.json 没有账号，跳过加密'); return false; }
  try { writeWalletsPlain(obj, { quiet: true }); } catch (e) { warn('CFG', '自动加密写入失败: ' + formatError(e)); return false; }
  if (!quiet) ok('CFG', `wallets.json 已自动加密(${obj.wallets.length} 个账号: 私钥与钱包地址；密钥为脚本目录 secret.key，无需手动设环境变量)`);
  return true;
}
// 内部命令: 向导保存/启动时调用(自动，不交互)。
function cmdAutoEncrypt() { autoEncryptWallets(); exitFlush(0); }

// ---- v1.14.0: config.json 读写 + 代理管理(wadmin proxy-*) ----
function readConfigObj() {
  try {
    const o = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''));
    return (o && typeof o === 'object' && !Array.isArray(o)) ? o : {};
  } catch (e) { return {}; }
}
function writeConfigObj(cfg) {
  const tmp = CONFIG_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n');
  try { fs.renameSync(tmp, CONFIG_FILE); } finally { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e) { } }
}
function proxyConfigEntries() {
  const cfg = readConfigObj();
  const raw = cfg.PROXY_POOL;
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') { try { const p = JSON.parse(raw); if (Array.isArray(p)) return p; } catch (e) { } return raw.split(',').map(s => s.trim()).filter(Boolean); }
  return [];
}
function proxyEntrySummary(entry) {
  let norm = null;
  try { norm = (V9OPS && typeof V9OPS.normalizeProxyEntry === 'function') ? V9OPS.normalizeProxyEntry(entry) : null; } catch (e) { norm = null; }
  const isObj = entry && typeof entry === 'object';
  if (!norm) {
    const raw = isObj ? String(entry.url || '') : String(entry || '');
    return { valid: false, label: raw.replace(/\/\/[^/@]*@/, '//***@').slice(0, 80), type: isObj ? entry.type || 'unknown' : 'unknown', region: isObj ? entry.region || null : null, name: isObj ? entry.name || null : null, rpcNodes: isObj && Array.isArray(entry.rpcNodes) ? entry.rpcNodes : null, rotateUrl: !!(isObj && entry.rotateUrl), rotateDelayMs: isObj && entry.rotateDelayMs != null ? entry.rotateDelayMs : null, timeoutMs: isObj && entry.timeoutMs != null ? entry.timeoutMs : null, tlsInsecure: !!(isObj && entry.tlsInsecure), sni: isObj && entry.sni ? entry.sni : null };
  }
  if (norm.error) return { valid: false, error: norm.error, label: norm.label, type: norm.type, region: norm.region || null, name: null, rpcNodes: null, rotateUrl: false, rotateDelayMs: null, timeoutMs: null, tlsInsecure: false, sni: null };
  return { valid: true, id: norm.id, label: norm.label, type: norm.type, region: norm.region, name: norm.name, rpcNodes: norm.rpcNodes, rotateUrl: !!norm.rotateUrl, rotateDelayMs: norm.rotateDelayMs, timeoutMs: norm.timeoutMs, tlsInsecure: norm.tlsInsecure, sni: norm.sni, hasCredentials: norm.hasCredentials };
}
function proxyTypeLabel(t) { return t === 'residential' ? '住宅' : (t === 'datacenter' ? '机房' : (t === 'mobile' ? '移动' : '未知')); }

// ---------------- 钱包管理子命令(供向导调用; 统一经这里读写加密的 wallets.json) ----------------
async function cmdWalletAdmin() {
  const sub = String(process.argv[3] || '').toLowerCase();
  const out = s => process.stdout.write(String(s) + '\n');
  const die = (code, msg) => { const e = new Error(msg); e.cliExit = code; throw e; };
  const load = () => { try { return readWalletsPlain(); } catch (e) { die(1, e.message); } };
  const save = plain => { try { writeWalletsPlain(plain, { quiet: true }); } catch (e) { die(1, '写入 wallets.json 失败: ' + e.message); } };
  try {
    if (sub === 'count') { out(load().plain.wallets.length); return; }
    if (sub === 'check') {
      const r = load();
      const n = r.plain.wallets.length;
      if (!n) die(1, 'wallets.json 中没有账号');
      out(`已加载 ${n} 个账号配置`);
      return;
    }
    if (sub === 'list') {
      const r = load();
      out(JSON.stringify(r.plain.wallets.map((w, i) => ({
        index: i, address: w.ADDRESS, referrer: w.REFERRER,
        role: walletRoleOf(w),
        status: w.STATUS || null, fundedBy: w.FUNDED_BY || w.SOURCE || null,
        dailyLimitEnabled: w.DAILY_ENTRY_LIMIT_ENABLED, dailyLimit: w.DAILY_ENTRY_LIMIT,
        enabled: w.ENABLED !== false, reserve: isReserveWalletRecord(w),
        minerActive: w.MINER_ACTIVE === true, minerUntil: w.MINER_UNTIL || null,
        minerLastScanAt: w.MINER_LAST_SCAN_AT || null,
        dailyLimited: w.DAILY_LIMITED === true || String(w.STATUS || '').toLowerCase() === 'daily_limited',
        dailyLimitedUntil: w.DAILY_LIMITED_UNTIL || null,
      }))));
      return;
    }
    if (sub === 'list-text') {
      const r = load();
      const allW = r.plain.wallets || [];
      if (!allW.length) { out('    (还没有账号)'); return; }
      let shown = 0;
      allW.forEach((w, i) => {
        if (isReserveWalletRecord(w)) return;   // v1.14.0: 储备账号(默认 1000 个)不逐条刷屏，下面汇总显示
        shown++;
        let lim;
        if (w.DAILY_ENTRY_LIMIT_ENABLED === true) lim = `${Math.max(0, Math.floor(Number(w.DAILY_ENTRY_LIMIT) || 0))} 场`;
        else if (w.DAILY_ENTRY_LIMIT_ENABLED === false) lim = '不限';
        else if (Number(w.DAILY_ENTRY_LIMIT) > 0) lim = `${Math.floor(Number(w.DAILY_ENTRY_LIMIT))} 场`;
        else lim = '跟随全局';
        const ref = /^0x[a-fA-F0-9]{40}$/.test(String(w.REFERRER || '')) ? w.REFERRER : '未设置';
        const roleTxt = walletRoleOf(w) === 'game' ? '游戏钱包(脚本生成·入场)' : '资金账户·列表账号(只出资不入场)';
        const stRaw = String(w.STATUS || '').toLowerCase();
        let extra = '';
        if (stRaw === 'daily_limited') extra += ` [每日限制标记中: ${w.DAILY_LIMITED_SCOPE || 'v9'}，至 ${w.DAILY_LIMITED_UNTIL || '次日'} UTC+8 自动取消]`;
        if (w.MINER_ACTIVE === true || (Date.parse(String(w.MINER_UNTIL || '')) || 0) > Date.now()) extra += ` [有矿机: 保护至 ${w.MINER_UNTIL || '-'}，严禁删除]`;
        if (stRaw === 'quarantined') extra += ' [已隔离: 不可进行游戏]';
        if (w.PENDING_SWEEP === true) extra += ' [待转出 PENDING_SWEEP]';
        out(`    [${i + 1}] ${w.ADDRESS}   推荐人 ${ref}   每日场次 ${lim}   角色 ${roleTxt}${extra}`);
      });
      const reserves = allW.filter(isReserveWalletRecord);
      if (reserves.length) out(`    [储备钱包] ${reserves.length} 个储备账号(ENABLED=false, STATUS=reserve，暂不调用、不注资；在岗钱包被封/删除时按需启用并保持储备稳定)`);
      if (!shown && !reserves.length) out('    (还没有账号)');
      return;
    }
    if (sub === 'inspect') {
      const idx = Number(process.argv[4]);
      const r = load();
      if (!Number.isInteger(idx) || idx < 0 || idx >= r.plain.wallets.length) die(2, '账号索引无效: ' + process.argv[4]);
      const w = r.plain.wallets[idx];
      const block = minerDeletionBlockReason(w);
      out(JSON.stringify({
        index: idx, address: w.ADDRESS, role: walletRoleOf(w), status: w.STATUS || null,
        reserve: isReserveWalletRecord(w), enabled: w.ENABLED !== false,
        minerActive: w.MINER_ACTIVE === true, minerUntil: w.MINER_UNTIL || null,
        minerLastScanAt: w.MINER_LAST_SCAN_AT || null, minerDeletionBlock: block,
        dailyLimited: w.DAILY_LIMITED === true || String(w.STATUS || '').toLowerCase() === 'daily_limited',
        dailyLimitedUntil: w.DAILY_LIMITED_UNTIL || null,
        pendingSweep: w.PENDING_SWEEP === true, lastFundedAt: w.LAST_FUNDED_AT || null, sweptAt: w.SWEPT_AT || null,
        hasMiner: block !== null || w.MINER_ACTIVE === true,
        protectedAddress: w.PROTECTED === true,
      }));
      return;
    }
    if (sub === 'proxy-list' || sub === 'proxy-list-text') {
      const entries = proxyConfigEntries();
      if (sub === 'proxy-list') {
        out(JSON.stringify(entries.map((e, i) => Object.assign({ index: i + 1 }, proxyEntrySummary(e)))));
        return;
      }
      if (!entries.length) { out('    (未配置代理，直连单出口)'); return; }
      entries.forEach((e, i) => {
        const s = proxyEntrySummary(e);
        if (!s.valid) { out(`    [${i + 1}] ${s.label}  ❌ 无效代理: ${s.error || 'URL 无效'}`); return; }
        out(`    [${i + 1}] ${s.label}  类型=${proxyTypeLabel(s.type)}  地域=${s.region || '未设置'}  ${s.name ? '名称=' + s.name + '  ' : ''}RPC=${s.rpcNodes && s.rpcNodes.length ? s.rpcNodes.join(',') : '按地域自动'}  同代理换IP=${s.rotateUrl ? '已配置' + (s.rotateDelayMs != null ? '(' + s.rotateDelayMs + 'ms)' : '') : '未配置'}  超时=${s.timeoutMs || '默认'}ms${s.tlsInsecure ? '  跳过TLS校验' : ''}${s.sni ? '  SNI=' + s.sni : ''}`);
      });
      return;
    }
    if (sub === 'proxy-add') {
      const rawIn = String(fs.readFileSync(0, 'utf8') || '').trim();
      if (!rawIn) die(4, '没有收到代理配置(请通过标准输入提供 JSON 或每行一个代理)');
      let items = [];
      try {
        const j = JSON.parse(rawIn);
        items = Array.isArray(j) ? j : [j];
      } catch (e) {
        items = rawIn.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => { try { const j = JSON.parse(l); return j; } catch (x) { return l; } });
      }
      const cfg = readConfigObj();
      const cur = proxyConfigEntries();
      let added = 0, updated = 0; const labels = [];
      for (const it of items) {
        const s = proxyEntrySummary(it);
        if (!s.valid) die(4, `代理无效(${s.label}): ${s.error || 'URL 格式不支持(支持 http/https/socks5 等)'}`);
        // 规范化对象: 保留用户字段但统一 URL 字符串; 字符串代理如无附加字段保持字符串
        const entry = (typeof it === 'object' && it !== null) ? Object.assign({}, it) : it;
        const id = s.id;
        const idx = cur.findIndex(x => { const xs = proxyEntrySummary(x); return xs.valid && xs.id === id; });
        if (idx >= 0) { cur[idx] = entry; updated++; } else { cur.push(entry); added++; }
        labels.push(s.label);
      }
      cfg.PROXY_POOL = cur;
      writeConfigObj(cfg);
      out(`已${added ? '添加' : ''}${added && updated ? '/' : ''}${updated ? '更新' : ''} ${added + updated} 个代理: ${labels.join(', ')}；当前 PROXY_POOL 共 ${cur.length} 个代理(凭证不落日志)`);
      return;
    }
    if (sub === 'proxy-del') {
      const idx = Number(process.argv[4]);
      const cfg = readConfigObj();
      const cur = proxyConfigEntries();
      if (!Number.isInteger(idx) || idx < 1 || idx > cur.length) die(2, `代理序号无效: ${process.argv[4]}(可用 1~${cur.length})`);
      const removed = cur.splice(idx - 1, 1)[0];
      cfg.PROXY_POOL = cur;
      writeConfigObj(cfg);
      out(proxyEntrySummary(removed).label || '');
      return;
    }
    if (sub === 'proxy-clear') {
      const cfg = readConfigObj();
      cfg.PROXY_POOL = [];
      writeConfigObj(cfg);
      out('已清空 PROXY_POOL(直连单出口)');
      return;
    }
    if (sub === 'proxy-edit') {
      const idx = Number(process.argv[4]);
      const field = String(process.argv[5] || '').trim();
      const valRaw = process.argv[6];
      const cfg = readConfigObj();
      const cur = proxyConfigEntries();
      if (!Number.isInteger(idx) || idx < 1 || idx > cur.length) die(2, `代理序号无效: ${process.argv[4]}(可用 1~${cur.length})`);
      const old = cur[idx - 1];
      const obj = (typeof old === 'object' && old !== null) ? Object.assign({}, old) : { url: String(old || '') };
      const val = valRaw === undefined ? '' : String(valRaw).trim();
      if (field === 'type') { obj.type = val || 'unknown'; }
      else if (field === 'region') { if (val) obj.region = val.toLowerCase(); else delete obj.region; }
      else if (field === 'name') { if (val) obj.name = val.slice(0, 40); else delete obj.name; }
      else if (field === 'rotateUrl') { if (val) obj.rotateUrl = val; else delete obj.rotateUrl; }
      else if (field === 'rotateDelayMs') { if (val === '' || val === '-') delete obj.rotateDelayMs; else { const n = Number(val); if (!Number.isFinite(n) || n < 0) die(2, 'rotateDelayMs 需为非负数字(毫秒)'); obj.rotateDelayMs = Math.floor(n); } }
      else if (field === 'timeoutMs') { if (val === '' || val === '-') delete obj.timeoutMs; else { const n = Number(val); if (!Number.isFinite(n) || n <= 0) die(2, 'timeoutMs 需为正数(毫秒)'); obj.timeoutMs = Math.floor(n); } }
      else if (field === 'rpcNodes') { const arr = val.split(',').map(s => s.trim()).filter(Boolean); if (arr.length) obj.rpcNodes = arr; else delete obj.rpcNodes; }
      else if (field === 'tlsInsecure') { const b = ['1', 'true', 'yes', 'on'].includes(val.toLowerCase()); if (b) obj.tlsInsecure = true; else delete obj.tlsInsecure; }
      else if (field === 'sni') { if (val) obj.sni = val; else delete obj.sni; }
      else die(2, '不支持的字段: ' + field + ' (可用: type/region/name/rotateUrl/rotateDelayMs/timeoutMs/rpcNodes/tlsInsecure/sni)');
      const s = proxyEntrySummary(obj);
      if (!s.valid) die(4, `修改后代理无效(${s.label}): ${s.error || ''}`);
      cur[idx - 1] = obj;
      cfg.PROXY_POOL = cur;
      writeConfigObj(cfg);
      out(`已更新代理 [${idx}] ${s.label}: ${field}=${field === 'rotateUrl' ? (val ? '已配置(不显示)' : '已清除') : (val || '(空)')}`);
      return;
    }
    if (sub === 'detect-referrer') {
      const addr = String(process.argv[4] || '').trim();
      if (!/^0x[a-fA-F0-9]{40}$/.test(addr)) die(2, '地址格式错误');
      out(await detectReferrerFor(addr));
      return;
    }
    if (sub === 'add') {
      const lines = String(fs.readFileSync(0, 'utf8')).split(/\r?\n/);
      const pkRaw = (lines[0] || '').trim().replace(/^0x/i, '');
      const addr = (lines[1] || '').trim();
      const refRaw = (lines[2] || '').trim();
      if (!/^[0-9a-fA-F]{64}$/.test(pkRaw)) die(4, '私钥格式错误(需64位hex)');
      if (!/^0x[a-fA-F0-9]{40}$/.test(addr)) die(4, '钱包地址格式错误(需0x+40位十六进制)');
      let derived;
      try { derived = new ethers.Wallet('0x' + pkRaw).address; } catch (e) { die(4, '私钥无效: ' + e.message); }
      if (derived.toLowerCase() !== addr.toLowerCase()) die(3, '私钥与地址不匹配(实际 ' + derived + ')，未写入');
      // 统一存 EIP-55 校验和地址；推荐人非法/留空时用零地址(无推荐人)
      const addrNorm = ethers.getAddress(addr.toLowerCase());
      const refNorm = /^0x[a-fA-F0-9]{40}$/.test(refRaw) ? ethers.getAddress(refRaw.toLowerCase()) : ZERO_ADDR;
      const r = load();
      if (r.plain.wallets.some(w => String(w.ADDRESS || '').toLowerCase() === addrNorm.toLowerCase())) die(2, '该地址已在列表中');
      // ROLE=list: 用户添加的列表账号 = 资金账户，只出资不入场(游戏钱包由脚本按代理数生成并添加)
      r.plain.wallets.push({ PRIVATE_KEY: pkRaw, ADDRESS: addrNorm, REFERRER: refNorm, ROLE: 'list' });
      save(r.plain);
      return;
    }
    if (sub === 'del') {
      const idx = Number(process.argv[4]);
      const force = process.argv.includes('--force');
      const r = load();
      if (!Number.isInteger(idx) || idx < 0 || idx >= r.plain.wallets.length) die(2, '账号索引无效: ' + process.argv[4]);
      const target = r.plain.wallets[idx];
      if (target && !force) {
        // v1.14.0 #6: 有矿机的账号在释放结束前严禁删除
        const block = minerDeletionBlockReason(target);
        if (block) die(5, `拒绝删除：该钱包存在矿机保护，${block}；矿机释放结束前严禁删除(可先用 core.js miners withdraw --select 序号 提前撤仓并复核)；(如确认已无矿机可用 --force 强制)`);
        // v1.14.0 #3: 脚本生成的钱包(含储备)必须走 core.js cleanup 链上核验(无任何矿机 + 所有币清零 + 已无法参加游戏)后才可删除
        if (isGameWalletRecord(target)) {
          const st = String(target.STATUS || '').toLowerCase();
          if (isReserveWalletRecord(target)) die(5, `拒绝删除：该地址是储备钱包(ENABLED=false, STATUS=reserve)，由脚本维持储备稳定；如需调整储备请改 WALLET_RESERVE_COUNT；确需强制删除用 --force`);
          die(5, `拒绝删除：脚本生成的游戏钱包(STATUS=${target.STATUS || 'active'})必须用 core.js cleanup 做链上核验安全删除(仅当已无法参加游戏 + 链上无任何矿机 + 所有币清零且转为灰尘)；如确认无误可用 --force 强制`);
        }
      }
      const removed = r.plain.wallets.splice(idx, 1)[0];
      save(r.plain);
      out((removed && removed.ADDRESS) || '');
      return;
    }
    // 清空不需要解密旧文件(旧版密码加密忘记密码时也能重录)
    if (sub === 'clear') {
      const force = process.argv.includes('--force');
      if (!force) {
        let r = null;
        try { r = load(); } catch (e) { r = null; }
        if (r) {
          const guarded = (r.plain.wallets || []).filter(w => minerDeletionBlockReason(w));
          if (guarded.length) die(5, `拒绝清空：列表中有 ${guarded.length} 个钱包存在矿机保护(如 ${guarded[0].ADDRESS} ${minerDeletionBlockReason(guarded[0])})；矿机释放结束前严禁删除(可先撤仓复核；或加 --force 强制)`);
          const generated = (r.plain.wallets || []).filter(w => isGameWalletRecord(w));
          if (generated.length) die(5, `拒绝清空：列表中有 ${generated.length} 个脚本生成的游戏钱包(含在岗/储备)；请用 core.js cleanup 做链上核验安全清理(仅删除无矿机+无币+不可参加游戏的钱包)，或加 --force 强制清空(风险自负)`);
        }
      }
      save({ wallets: [] });
      return;
    }
    if (sub === 'limit') {
      const idx = Number(process.argv[4]);
      const mode = String(process.argv[5] ?? '').trim().toLowerCase();
      const r = load();
      if (!Number.isInteger(idx) || idx < 0 || idx >= r.plain.wallets.length) die(2, '账号索引无效: ' + process.argv[4]);
      const w = r.plain.wallets[idx];
      if (mode === '' || mode === 'keep') { /* 保持不变 */ }
      else if (mode === 'off' || mode === 'unlimited' || mode === 'none') { w.DAILY_ENTRY_LIMIT_ENABLED = false; delete w.DAILY_ENTRY_LIMIT; }
      else if (/^\d{1,9}$/.test(mode)) { w.DAILY_ENTRY_LIMIT_ENABLED = true; w.DAILY_ENTRY_LIMIT = Math.floor(Number(mode)); }
      else die(2, '参数无效(应为数字 / off / keep): ' + mode);
      save(r.plain);
      return;
    }
    if (sub === 'set-update-token') {
      const tok = String(fs.readFileSync(0, 'utf8')).trim();
      let cfg = {};
      try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, '')); } catch (e) { cfg = {}; }
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
      delete cfg.UPDATE_TOKEN;                     // 不再保留明文 Token
      if (tok) {
        const blob = encryptConfigSecret(tok);
        if (!blob) die(1, '无法创建自动加密密钥 secret.key，Token 未保存');
        cfg.UPDATE_TOKEN_ENC = blob;
      } else {
        delete cfg.UPDATE_TOKEN_ENC;
      }
      const tmp = CONFIG_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n');
      try { fs.renameSync(tmp, CONFIG_FILE); } finally { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e) { } }
      return;
    }
    if (sub === 'token-status' || sub === 'get-update-token') {
      let cfg = {};
      try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, '')); } catch (e) { cfg = {}; }
      let tok = '';
      if (cfg.UPDATE_TOKEN_ENC) tok = decryptConfigSecret(cfg.UPDATE_TOKEN_ENC);
      else if (cfg.UPDATE_TOKEN) tok = String(cfg.UPDATE_TOKEN);
      if (sub === 'token-status') out(tok ? 'configured' : '');
      else out(tok);
      return;
    }
    if (sub === 'legacy-snipe-count') {
      const r = load();
      out(r.plain.wallets.filter(w => w.SNIPE_MIN_COUNT !== undefined || w.SNIPE_MAX_COUNT !== undefined || w.SNIPE_DELAY_MS !== undefined).length);
      return;
    }
    if (sub === 'legacy-snipe-clear') {
      const r = load();
      r.plain.wallets.forEach(w => { delete w.SNIPE_MIN_COUNT; delete w.SNIPE_MAX_COUNT; delete w.SNIPE_DELAY_MS; });
      save(r.plain);
      return;
    }
    if (sub === 'encrypt' || sub === 'autoencrypt') { autoEncryptWallets(); return; }
    die(2, '未知子命令: ' + sub);
  } catch (e) {
    if (e && e.cliExit) { console.error(e.message); exitFlush(e.cliExit); }
    else { console.error('钱包管理失败: ' + formatError(e)); exitFlush(1); }
  }
}

// ---------------- v1.9.0: V9/FStar 许可引擎配置 ----------------
let v9Configured = false;
function v9EngineSettings() {
  const v9log = {
    debug: () => {},
    info: (event, msg) => { info('V9', String(msg)); },
    warn: (event, msg) => { warn('SYS', `[V9/FStar] ${String(msg)}`); },
    error: (event, msg) => { err('V9', String(msg)); }
  };
  return {
    root: ROOT,
    version: VERSION,
    gameUrl: CFG.GAME_URL,
    permitApiBase: CFG.PERMIT_API_BASE,
    fstarGameUrl: CFG.FSTAR_GAME_URL,
    fstarApiBase: CFG.FSTAR_API_BASE,
    browserAuto: CFG.BROWSER_AUTO,
    browserAutoInstall: CFG.BROWSER_AUTO_INSTALL,
    browserHeadless: CFG.BROWSER_HEADLESS,
    browserPath: CFG.BROWSER_PATH,
    browserProxy: CFG.BROWSER_PROXY,
    browserEnvVary: CFG.BROWSER_ENV_VARY,
    browserStaggerMs: CFG.BROWSER_STAGGER_MS,
    browserPageTimeoutMs: CFG.BROWSER_PAGE_TIMEOUT_MS,
    browserLaunchTimeoutMs: CFG.BROWSER_LAUNCH_TIMEOUT_MS,
    extensionMode: CFG.EXTENSION_MODE,
    extensionDir: CFG.EXTENSION_DIR,
    // v1.11.0: 验证码只有一个开关；求解器由 v9 引擎自动安装/调用(ddddocr 优先, tesseract.js 兜底)
    captchaAutoSolve: CFG.CAPTCHA_AUTO_SOLVE !== false,
    captchaMaxAttempts: CFG.CAPTCHA_MAX_ATTEMPTS,
    captchaPauseMs: CFG.CAPTCHA_PAUSE_MS,
    captchaBackoffMs: CFG.CAPTCHA_BACKOFF_MS,
    captchaSolverDir: path.join(ROOT, 'captcha-solver'),
    logger: v9log
  };
}
function initV9Engine() {
  if (v9Configured) return true;
  if (!V9ENGINE || typeof V9ENGINE.configure !== 'function' || typeof V9ENGINE.acquirePermit !== 'function') {
    warn('SYS', 'V9/FStar 许可引擎未加载（src/v9.js 缺失或未内嵌）；仍可 --selftest，但入场会被跳过。');
    return false;
  }
  V9ENGINE.configure(v9EngineSettings());
  v9Configured = true;
  return true;
}
let v9ShutdownHooked = false;
function hookV9Shutdown() {
  if (v9ShutdownHooked || !V9ENGINE || typeof V9ENGINE.close !== 'function') return;
  v9ShutdownHooked = true;
  // 正常退出时关闭受管浏览器；异常退出由 V9 模块自己的 exit hook 兜底 kill 子进程。
  process.once('beforeExit', () => { try { V9ENGINE.close(); } catch (e) { } });
}

// ---------------- 主流程 ----------------
async function main() {
  if (MODE === 'autoencrypt' || MODE === 'encrypt') return cmdAutoEncrypt();
  if (MODE === 'sweep') { await cmdSweep(); return; }   // v1.12.0: 手动日终归集（core.js sweep）
  if (MODE === 'cleanup') { await cmdCleanup(); return; } // v1.14.0: 安全清理不可用生成钱包（无矿机+无币+不可参加游戏）
  if (MODE === 'miners') { await cmdMiners(); return; }   // v1.14.0: 矿机扫描/提前撤仓/选择账号转出
  if (MODE === 'proxy-test') { await cmdProxyTest(); return; } // v1.14.0: 代理体检(延迟/出口IP/换IP能力)
  if (MODE === 'wadmin') return cmdWalletAdmin();
  if (MODE === 'sync-web') {
    try {
      const r = await syncWebContracts(true);
      ok('SYS', `网页合约同步完成: 写入 ${r.changed} 项; 抓取 ${r.jsUrls.length} 个 JS`);
      for (const [k, v] of Object.entries(r.accepted)) console.log(`  ${k} = ${v}`);
      if (r.permitMethods && (r.permitMethods.v9 || r.permitMethods.fstar || r.permitMethods.legacy)) {
        console.log(`  入场许可方式: V9=${r.permitMethods.v9 || '未识别'} | FStar=${r.permitMethods.fstar || '未识别'}${r.permitMethods.legacy ? ' | 旧版 enterQueue 仍在 bundle 中' : ''}`);
      }
      if (r.derived && Object.keys(r.derived).length) {
        for (const [k, v] of Object.entries(r.derived)) console.log(`  [探测] ${k} = ${v}`);
      }
      if (r.rejected && Object.keys(r.rejected).length) {
        warn('SYS', `以下字段按安全策略未写回: ${Object.entries(r.rejected).map(([k, v]) => k + '(' + v + ')').join(', ')}`);
      }
      exitFlush(0);
    } catch (e) { fatal('SYS', '网页合约同步失败: ' + formatError(e)); exitFlush(1); }
    return;
  }
  // 配置校验: 有问题就地修正并明确告知，不让它悄悄生效或让引擎崩掉
  const cfgIssues = validateCfg();
  if (cfgIssues.length) {
    warn('SYS', `配置发现 ${cfgIssues.length} 处问题，已按下列方式处理:`);
    cfgIssues.forEach(s => warn('SYS', '  - ' + s));
  }
  // v1.11.0: 钱包/Token 自动加密(免密码, secret.key)；旧版密码加密文件有旧密码环境变量时顺带迁移
  autoEncryptWallets();
  const allLoaded = loadWallets();
  // v1.14.0 #3: 储备账号(ENABLED=false / STATUS=reserve)只登记在 wallets.json，不创建运行时实例/循环/调用
  const reserveLoaded = allLoaded.filter(w => isReserveWalletRecord(w));
  const wallets = allLoaded.filter(w => !isReserveWalletRecord(w));
  if (reserveLoaded.length) info('SYS', `[储备钱包] 已登记储备账号 ${reserveLoaded.length} 个(ENABLED=false, STATUS=reserve；暂不调用、不注资、不创建运行时实例；仅在在岗钱包被封/删除时按需启用并保持储备稳定)`);
  if (!wallets.length) { fatal('SYS', '没有可用账号，退出(错误码 21)'); exitFlush(21); return; }
  for (const w of allLoaded) OPS.pkByAddr.set(w.wallet.address.toLowerCase(), w.pk);
  try { fs.chmodSync(WALLETS_FILE, 0o600); } catch (e) { }

  if (SELFTEST) { selftestWallets = wallets; return selftest(); }

  try { await mgr.pickBest(); }
  catch (e) { fatal('SYS', 'RPC 初始化失败: ' + formatError(e)); exitFlush(22); return; }
  // v1.11.0: 从 GAME_URL(主域名或域名下任意网页)自动探测子母币合约、市场合约与入场许可方式，
  // 链上校验通过/同源的字段直接覆盖到内存 CFG(不写 config.json)；探测失败保留内置/配置值。
  if (CFG.SITE_DISCOVERY) {
    try {
      const d = await withTimeout(discoverSiteConfig({ deep: false }), 45000, 'site-discovery');
      const applied = Object.entries(d.applied || {});
      if (applied.length) info('SYS', `站点自动探测(${CFG.GAME_URL}) 更新 ${applied.length} 项: ${applied.map(([k, v]) => k + '=' + v).join(', ')}`);
      if (d.permitMethods && (d.permitMethods.v9 || d.permitMethods.fstar)) info('SYS', `入场许可方式: V9=${d.permitMethods.v9 || '未识别'} | FStar=${d.permitMethods.fstar || '未识别'}`);
      const rej = Object.keys(d.rejected || {});
      if (rej.length) warnOnce('SYS', `站点探测有 ${rej.length} 项未采用(保留配置/默认值): ${rej.join(', ')}`, 300000);
    } catch (e) {
      warnOnce('SYS', `站点自动探测失败(不影响运行，使用内置/配置地址): ${formatError(e).slice(0, 140)}`, 300000);
    }
  }
  // v1.13.0: 官网对齐 —— 用链上 roomCount() 自动纳入全部房间（官方当前主房 Room 3 / Room 1 等）
  await alignRoomsWithChain('startup');
  // v1.9.0: 初始化 V9/FStar 许可与受管浏览器引擎(使用探测后的 CFG)。configure 不启动浏览器；首次入场时才懒加载。
  const v9Loaded = initV9Engine();
  hookV9Shutdown();
  // v1.12.0: 运维调度层(多代理池/归因/静默失败/Gas 统计) — 未配置 PROXY_POOL 时仅初始化统计与静默失败检测
  opsInit();

  const gasDesc = CFG.GAS_FIXED_GWEI
    ? `固定 ${CFG.GAS_FIXED_GWEI} gwei`
    : `自动 ×${CFG.GAS_MULT} (上限 ${CFG.GAS_MAX_GWEI} gwei)`;
  info('SYS', `FTS 引擎 v${VERSION} 启动 | 模式=${MODE} | 房间=${CFG.ROOMS.join(',')} | 抢位=[${CFG.SNIPE_MIN_COUNT},${CFG.SNIPE_MAX_COUNT}) | 延迟=${CFG.SNIPE_DELAY_MS}ms | 手续费=${gasDesc}`);
  info('SYS', `V9 入场=${v9Loaded ? '许可链(浏览器/CDP 可用时)' : '引擎未加载'} | 许可API=${CFG.PERMIT_API_BASE} | 风控=${CFG.RISK_CONTROL_ADDR}`);
  if (CFG.FSTAR_ENABLED) {
    info('SYS', `FStar 联动=开 | 房间=${CFG.FSTAR_ROOMS.join(',')} | 队列=${CFG.FSTAR_QUEUE_ADDR} | 门票=母币 FTS | 门户=${CFG.FSTAR_GAME_URL} | 许可API=${CFG.FSTAR_API_BASE} | 与 V9 共用浏览器/环境/错峰/验证码/抢位区间/领取/灵活资金`);
  } else {
    info('SYS', 'FStar 联动=关（可在设置 → 子币 / FStar 开启，或手改 config.json 的 FSTAR_ENABLED）');
  }
  info('SYS', `浏览器自动化=${CFG.BROWSER_AUTO ? `开(${CFG.BROWSER_HEADLESS ? '无头' : '有头'})` : '关(Node 最小请求头)'} | 自动安装=${CFG.BROWSER_AUTO_INSTALL ? '开' : '关'} | 扩展=${CFG.EXTENSION_MODE} | 验证码自动识别=${CFG.CAPTCHA_AUTO_SOLVE ? '开' : '关'}(最多${CFG.CAPTCHA_MAX_ATTEMPTS}次/暂停${Math.round(CFG.CAPTCHA_PAUSE_MS / 1000)}s)`);
  // 2026-12-26 真实环境观测: FStar 许可 API 在 Node 最小请求头通道返回 403 CLIENT_FORBIDDEN("请通过官方 DApp 浏览器页面参与")；
  // 受管浏览器页面上下文通道正常签发 → BROWSER_AUTO=false 时 FStar 拿不到许可，必须提醒
  if (CFG.FSTAR_ENABLED && !CFG.BROWSER_AUTO) warn('SYS', '[FStar] 真实环境观测(2026-12-26): FStar 许可 API 要求官方 DApp 浏览器页面上下文；BROWSER_AUTO=false 时 Node 最小请求头通道会得到 403 CLIENT_FORBIDDEN("请通过官方 DApp 浏览器页面参与")，FStar 将无法取得许可 → 请保持 BROWSER_AUTO=true(默认)，或关闭 FSTAR_ENABLED');
  info('SYS', `队列合约=${CFG.QUEUE_ADDR} | 授权模式=${CFG.APPROVE_MODE} | 中奖自动领取=${CFG.CLAIM_WIN ? '开' : '关'} | 组矿机=${CFG.MINER_ENABLED ? `${CFG.MINER_MODE}(固定${CFG.MINER_USD}U/老队列 ${CFG.MINER_QUEUE_ADDR})` : '关'} | 矿机产出领取=${CFG.MINING_CLAIM ? `开(每${Math.round(CFG.MINING_CLAIM_MS / 1000)}s检测)` : '关'}`);
  info('SYS', `每日场次限制: V9=${CFG.DAILY_ENTRY_LIMIT_ENABLED ? `开(${CFG.DAILY_ENTRY_LIMIT} 场)` : '关(不限)'} | FStar=${CFG.FSTAR_DAILY_ENTRY_LIMIT_ENABLED ? `开(${CFG.FSTAR_DAILY_ENTRY_LIMIT} 场)` : '关(不限)'}`);
  info('SYS', `[v1.12.0] 多代理调度=${OPS.pool && OPS.pool.size ? '开(' + OPS.pool.size + ' 个代理, 每代理容量 C=' + CFG.PROXY_CAPACITY_C + ')' : '关(未配置 PROXY_POOL, 直连)'} | 封禁归因=${CFG.PROXY_ATTRIBUTION ? '开' : '关'} | 容量策略=${CFG.CAPACITY_POLICY} | 静默失败检测=${CFG.SILENT_FAIL_DETECT ? '开' : '关'} | Gas 统计=开 | 自动建钱包=${CFG.WALLET_AUTO_CREATE ? '开' : '关'} | 日终归集=${CFG.SWEEP_ENABLED ? '开(' + CFG.SWEEP_TIME + ' UTC+8)' : '关(可手动 core.js sweep)'}`);
  {
    const dw = desiredGameWalletCount();
    info('SYS', `[v1.13.0] 钱包角色: 列表账号(资金账户)=只出资不入场(严禁直接游戏) | 游戏钱包=脚本按代理数生成并添加: ${dw.direct ? '直连 P=1' : '可用代理 P=' + dw.P} × 每代理 ${dw.perProxy} 个 = 目标 ${dw.target} 个 | 自动生成=${CFG.WALLET_AUTO_CREATE && CFG.WALLET_PROVISION ? '开' : '关'} | 资金账户按需补足=${CFG.GAME_WALLET_TOPUP ? '开' : '关'} | 次日重新注资=${CFG.GAME_WALLET_DAILY_REACTIVATE ? CFG.GAME_WALLET_FUND_TIME + ' UTC+8' : '关'}`);
  }
  info('SYS', `[v1.14.0] 每日官方限制标记=${CFG.WALLET_DAILY_LIMIT_MARK ? '开(只标记当天, 次日 UTC+8 自动取消)' : '关'} | 储备钱包=${CFG.WALLET_RESERVE_COUNT} 个(ENABLED=false 暂不调用) | 安全删除=${CFG.WALLET_AUTO_DELETE ? '开(无矿机+无币+不可参加游戏)' : '关'} | 换IP=${CFG.IP_ROTATE_ENABLED ? '开(模式=' + CFG.IP_ROTATE_MODE + (String(CFG.VPN_ROTATE_COMMAND || '').trim() ? ', VPN已配置' : '') + ')' : '关'} | 矿机扫描与保护=${CFG.MINER_TRACK ? '开(释放 ' + CFG.MINER_RELEASE_DAYS + ' 天, 释放结束前严禁删除)' : '关'} | 隔日空闲补转出=${CFG.SWEEP_IDLE_RETRY ? '开' : '关'} | 转入/转出互斥=开`);
  // 网页合约写回(默认关闭 WEB_AUTO_SYNC=false): 开启后也只在链上校验通过且非资金字段时写回 config.json。
  if (CFG.WEB_AUTO_SYNC && MODE === 'run') {
    syncWebContracts(true, false)   // 启动用轻量扫描(不拖带宽)，--probe 开头的网页探测才是完整扫描
      .then(r => { if (r.changed) warn('SYS', `网页检测到 ${r.changed} 个合约地址变化，已写入 config.json，重启后生效`); })
      .catch(e => warnOnce('SYS', '网页合约同步失败(不影响本次运行): ' + formatError(e).slice(0, 120), 300000));
  }
  await detectEip1559();
  let acctIdx = 0;
  for (const w of wallets) {
    // 账号平摊到节点: 节点数=账号数时一对一，多账号轮转。每个账号的读写优先走专属节点。
    const inst = buildInstance(w);
    acctIdx++;
    instances.push(inst);
    ok(inst.address, `账号加载完成${inst.node ? ' → 节点 ' + inst.node.url.replace('https://', '') : ''} | ${inst.canPlay ? '游戏钱包(参与入场)' : '资金账户(列表账号, 只出资不入场)'}${inst.swept ? ' [昨日已归集, 待 ' + CFG.GAME_WALLET_FUND_TIME + '(UTC+8) 重新注资]' : ''}${inst.quarantined ? ' [已隔离, 不入场]' : ''}`);
  }

  // 排水并行做: 串行时 10 个账号最坏要等 5 分钟才能开始抢第一单
  // v1.13.0 (2.txt): 只有游戏钱包需要解析推荐人；资金账户(列表账号)不参与游戏
  await Promise.all(instances.filter(i => i.canPlay).map(i => resolveReferrer(i)));
  await Promise.all(instances.map(i => drainPending(i)));

  // v1.13.0: 启动时代理体检(经每个代理向许可 API 同源主机开隧道，失败只冷却不封禁)
  await healthCheckProxies();
  // v1.13.0: 恢复钱包→代理粘性绑定(重启后同一钱包仍走同一出口) + 代理↔RPC 同区亲和(地域匹配的 RPC 节点)
  if (OPS.affinity && OPS.pool && OPS.pool.size) {
    restoreProxyBindings();
    for (const inst of instances) applyProxyAffinity(inst, { bindNew: inst.canPlay });
    saveProxyBindings();
  }

  // v1.13.0 (2.txt): 昨日日终归集回列表账号的钱 → 到点(默认 08:50 UTC+8)由资金账户重新注资，游戏钱包重新进入今日调度
  try { await reactivateSweptGameWallets({ trigger: 'startup' }); } catch (e) { warn('SYS', '[回收注资] 启动检查异常: ' + formatError(e)); }
  // v1.13.0 (2.txt): 按可用代理数生成并添加游戏钱包(不是固定数值；列表账号只出资不入场；受资金账户余额约束)
  try { await provisionGameWallets('startup'); } catch (e) { warn('SYS', '[钱包生成] 异常: ' + formatError(e)); }
  // v1.14.0 #3: 每日限制标记到期取消(次日 UTC+8) + 维持 1000 个钱包储备(ENABLED=false 暂不调用；保持在岗钱包数量不变)
  try { clearExpiredDailyLimits({ trigger: 'startup' }); } catch (e) { warn('SYS', '[每日限制] 启动清理异常: ' + formatError(e)); }
  try { await ensureReserveWallets('startup'); } catch (e) { warn('SYS', '[储备钱包] 启动检查异常: ' + formatError(e)); }

  // v1.12.0: 启动前资源评估（P×C vs W）—— 按 CAPACITY_POLICY 告警 / 节流 / 阻止启动
  const capStart = reassessCapacity('startup');
  if (capStart && capStart.insufficient && CFG.CAPACITY_POLICY === 'block' && !CFG.CAPACITY_ACK) {
    fatal('SYS', `[CAPACITY] 资源不足，按策略阻止启动 (CAPACITY_POLICY=block)。${capStart.message}。请补充代理或减少钱包后重试；确需继续请设 CAPACITY_ACK=true`);
    try { logStream && logStream.end(); } catch (e) { }
    exitFlush(31);
    return;
  }
  if (OPS.pool && OPS.pool.size) {
    const pv = OPS.pool.snapshot();
    info('SYS', `[代理池] 当前可用 ${pv.usable}/${pv.total} 个代理 (每代理 C=${CFG.PROXY_CAPACITY_C}); 活跃游戏钱包 ${activeSchedWallets().length} 个`);
  }

  let loopIdx = 0;
  for (const inst of instances) {
    startGapFixer(inst);   // nonce 断档自愈
    // v1.8.6: 后台循环按账号错峰启动(间隔 ACCOUNT_STAGGER_MS)。真实链压测发现:
    // 100 账号同时开扫时，首轮领取扫描会瞬间打出数千个 staticCall，把公共节点打出
    // 偶发超时并触发连锁冷却。错峰把启动风暴摊平(100 账号约 12s 内陆续开扫)；
    // 领取窗口是分钟~48小时级，秒级错峰对时效零影响；单账号用户 delay=0 行为不变。
    // v1.13.0 (2.txt): 组矿机(minerLoop)只对游戏钱包启动；资金账户(列表账号)只出资不入场。
    //   领取循环(claimLoop/fstarClaimLoop/miningClaimLoop)对资金账户保留 —— 只领回账号自己的退款/空投，不算参与游戏。
    const loopDelay = loopIdx++ * CFG.ACCOUNT_STAGGER_MS;
    const startLoops = () => {
      claimLoop(inst);
      if (CFG.FSTAR_ENABLED) fstarClaimLoop(inst);   // v1.11.0: 子币自动领取(与母币同一套机制)
      if (inst.canPlay && CFG.MINER_ENABLED) minerLoop(inst);
      if (CFG.MINING_CLAIM) miningClaimLoop(inst);
    };
    if (loopDelay > 0) setTimeout(startLoops, loopDelay); else startLoops();
  }
  // FTS 买卖只用第一个游戏钱包跑，避免多账号重复吃同一笔单/重复挂单；列表账号(资金账户)不参与
  if (CFG.TRADE_BUY_ENABLED || CFG.TRADE_SELL_ENABLED) {
    const tradeInst = instances.find(i => i && i.canPlay) || null;
    if (tradeInst) startTrading(tradeInst);
    else warn('SYS', '[交易] 已开启 FTS 买卖但没有游戏钱包(只有列表账号/资金账户不参与交易)，交易循环未启动');
  }

  const au = userCfg.AUTO_UPDATE;
  const autoUpdateOn = !(au === false || au === 0 || au === '0' || au === 'false' || au === 'off');
  if (MODE === 'run' && autoUpdateOn) updateLoop();   // 仅正式运行：空闲窗口自动更新并重启

  const stream = new BlockStream();
  stream.start();
  // v1.12.0: 日终定时归集（SWEEP_ENABLED=true 时每日 SWEEP_TIME(UTC+8) 触发；手动: core.js sweep）
  startSweepScheduler();
  // v1.13.0: 每 5 分钟复核一次链上 roomCount（官方新增房间时自动纳入，不用改配置/重启）
  const roomAlignTimer = setInterval(() => { alignRoomsWithChain('periodic').catch(() => { }); }, 300000);
  if (roomAlignTimer && typeof roomAlignTimer.unref === 'function') roomAlignTimer.unref();

  // 崩溃自愈测试钩子
  if (process.env.FTS_CRASH_TEST === '1') {
    setTimeout(() => { console.error('[CRASH-TEST] 模拟崩溃退出'); process.exit(99); }, 5000);
  }

  // 状态心跳
  setInterval(() => {
    const s = instances.map(i => `${short(i.address)}(tx${i.stats.sent}/f${i.stats.failed})`).join(' ');
    // 带上块高/已处理块数，方便一眼看出"是不是卡住了"
    const nodeDesc = nodePool.enabled
      ? `节点池=${nodePool.nodes.filter(n => n.available).length}/${nodePool.nodes.length} [${nodePool.stats()}]`
      : `节点=${CFG.HTTP_POOL[mgr.index]}`;
    info('SYS', `心跳 | ${nodeDesc} | WS=${stream.wsOk ? '连接' : '轮询'} | 块高=${stream.lastHeight} 已处理=${stream.tickCount} 去重=${stream.dupSkipped} | ${s}`);
  }, 60000);

  // 未捕获异常: 单次异常继续跑(公共节点抖动很常见)，但短时间连续爆就退出，
  // 交给外壳重启 —— 状态机可能已经被搞坏了，硬撑着跑比重启更危险。
  let crashN = 0, crashAt = Date.now();
  process.on('uncaughtException', e => {
    const now = Date.now();
    if (now - crashAt > 60000) { crashN = 0; crashAt = now; }
    crashN++;
    err('SYS', `未捕获异常(${crashN}/20，进程继续): ` + formatError(e));
    if (crashN >= 20) {
      fatal('SYS', '60 秒内未捕获异常超过 20 次，主动退出让外壳重启');
      try { logStream && logStream.end(); } catch (x) { }
      exitFlush(24);
    }
  });
  process.on('unhandledRejection', e => {
    const d = formatError(e);
    if (isNetworkErr(e)) warnOnce('SYS', '网络类 Promise 拒绝(已忽略，会自动重试): ' + d, 60000);
    else errOnce('SYS', '未处理 Promise 拒绝: ' + d, 60000);
  });
}

main().catch(e => { fatal('SYS', '主流程致命错误: ' + formatError(e)); exitFlush(23); });
'@
$ProbeJs = @'
#!/usr/bin/env node
'use strict';
/**
 * FTS 链上只读探针 (probe) —— 完全不需要私钥/钱包
 *
 * 用途: 在真机上验证"这个合约到底长什么样"，再决定要不要跑交易。
 * 只发 eth_call / eth_getCode 这类只读请求，不会签名、不会广播、不花一分钱。
 *
 * 用法:
 *   node probe.js                          # 用 config.json 或默认地址
 *   node probe.js 0x你的队列合约地址        # 指定要探测的合约
 *   node probe.js <合约> <你的钱包地址>     # 额外查该地址余额/授权(只读, 仍不需要私钥)
 */

// console.log 写管道是异步的，直接 process.exit 可能在 flush 前退出、截断最后几行
// (探测结论/建议的下一步最容易丢)。这里等 stdout 排空再退。
function exitFlush(code) {
  process.exitCode = code;
  try { process.stdout.write('', () => process.exit(code)); }
  catch (e) { process.exit(code); }
}

let ethers;
try { ethers = require('ethers'); }
catch (e) { console.error('缺少 ethers，请先: npm install ethers@6'); process.exit(20); }
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
let userCfg = {};
try { userCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8').replace(/^﻿/, '')); } catch (e) { }

// v1.9.0: 官网主队列已切到 V9；旧 V8 地址 0xe2E7... 仅作历史后代。
const TARGET = process.argv[2] || process.env.FTS_QUEUE_ADDR || userCfg.QUEUE_ADDR || '0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E';
const USDT_ADDR = process.env.FTS_USDT_ADDR || userCfg.USDT_ADDR || '0x55d398326f99059fF775485246999027B3197955';
const WATCH_ADDR = process.argv[3] || process.env.FTS_WATCH_ADDR || '';
const CHAIN_ID = Number(process.env.FTS_CHAIN_ID || userCfg.CHAIN_ID || 56);
const RPCS = (process.env.FTS_HTTP_POOL || (userCfg.HTTP_POOL || [
  // v1.8.6: 与 core.js 默认池保持一致(2026-11-29 真实链基准测试 + 100 账号压测定稿:
  // 三项加严探测 + 并发稳定性 + 并发脆弱筛查 + revert data 完整性)。
  // bsc.drpc.org: 串行OK并发全400, bsc.blockrazor.xyz: 负载下剥离 revert data, 均剔除。
  'https://bsc-dataseed3.bnbchain.org',
  'https://bsc-dataseed4.bnbchain.org',
  'https://bsc-dataseed.bnbchain.org',
  'https://bsc-dataseed1.bnbchain.org',
  'https://bsc-dataseed2.bnbchain.org',
  'https://bsc-dataseed2.defibit.io',
  'https://bsc-dataseed3.defibit.io',
  'https://bsc-dataseed3.ninicoin.io',
  'https://bsc-dataseed2.ninicoin.io',
  'https://bsc-rpc.publicnode.com',
  'https://bsc.publicnode.com',
  'https://rpc-bsc.48.club',
  'https://bsc-mainnet.public.blastapi.io',
  'https://bsc.rpc.blxrbdn.com',
  'https://56.rpc.thirdweb.com'
]).join(',')).split(',').map(s => s.trim()).filter(Boolean);

const G = '\x1b[32m', R = '\x1b[31m', Y = '\x1b[33m', B = '\x1b[36m', D = '\x1b[0m';
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, j) => setTimeout(() => j(Object.assign(new Error('超时'), { code: 'TIMEOUT' })), ms))]);
const errText = e => `${e.code || '?'} ${String(e.shortMessage || e.reason || e.message || e).slice(0, 150)}`;
// 提示文案按平台显示对应的启动命令
const LAUNCH = process.env.FTS_LAUNCHER === 'ps1'
  ? 'powershell -ExecutionPolicy Bypass -File autofts.ps1'
  : (process.env.FTS_LAUNCHER === 'bash'
    ? 'bash autofts.sh'
    : (process.platform === 'win32' ? 'powershell -ExecutionPolicy Bypass -File autofts.ps1' : 'bash autofts.sh'));

// ---------- 函数签名候选 ----------
// 只写函数名+参数类型(不写返回类型)，这样即使猜错返回类型也能探测存在性
const CANDIDATES = {
  currentRound: ['currentRound(uint8)', 'currentRound(uint256)', 'currentRound(uint16)', 'currentRound()', 'currentRound(uint32)'],
  roundInfo: ['roundInfo(uint8,uint256)', 'roundInfo(uint256,uint256)', 'roundInfo(uint256)', 'roundInfo(uint8,uint256,address)', 'roundInfo(uint256,address)'],
  roomConfigs: ['roomConfigs(uint8)', 'roomConfigs(uint256)', 'roomConfigs()', 'roomConfigs(uint8,uint256)'],
  enterQueue: ['enterQueue(uint8,address)', 'enterQueue(uint256,address)', 'enterQueue(address)', 'enterQueue(uint8,address,uint256)', 'enterQueue(uint256)'],
  claimRefundAndAirdrop: ['claimRefundAndAirdrop(uint8,uint256)', 'claimRefundAndAirdrop(uint256,uint256)', 'claimRefundAndAirdrop(uint256)', 'claimRefundAndAirdrop()', 'claimRefundAndAirdrop(uint8,uint256,address)'],
  claimRefundOnly: ['claimRefundOnly(uint8,uint256)', 'claimRefundOnly(uint256,uint256)', 'claimRefundOnly(uint256)'],
  claimWin: ['claimWin(uint8,uint256,uint256)', 'claimWin(uint8,uint256)', 'claimWin(uint256,uint256,uint256)'],
  formLP: ['formLP(uint8)', 'formLP(uint256)'],
  roomCount: ['roomCount()'],
  pendingQuotaUsd: ['pendingQuotaUsd(address)']
};
// 写函数没有返回值，eth_call 通常返回空 -> 只能靠"字节码里有没有这个 selector"判断
const WRITE_FNS = new Set(['enterQueue', 'claimRefundAndAirdrop', 'claimRefundOnly', 'claimWin', 'formLP']);

const nParams = sig => sig.slice(sig.indexOf('(') + 1, -1).split(',').filter(Boolean).length;
const selectorOf = sig => { try { return ethers.FunctionFragment.from(sig).selector; } catch (e) { return null; } };

function fakeArgs(sig) {
  const fr = ethers.FunctionFragment.from(sig);
  return fr.inputs.map(i => {
    const t = i.type;
    if (t.startsWith('uint')) return 1;
    if (t === 'address') return '0x0000000000000000000000000000000000000001';
    if (t === 'bool') return true;
    if (t.startsWith('bytes')) return '0x';
    if (t === 'string') return 'x';
    return 0;
  });
}

// 宽松解码: 不知道返回类型时，按 32 字节切分，逐个给出"最像什么"的解读
function looseDecode(ret) {
  if (!ret || ret === '0x') return [];
  const body = ret.slice(2);
  const words = [];
  for (let i = 0; i + 64 <= body.length; i += 64) words.push('0x' + body.slice(i, i + 64));
  return words.map((w, idx) => {
    const v = BigInt(w);
    const hex = w.slice(2);
    const isAddr = /^0{24}[0-9a-fA-F]{40}$/.test(w);
    let guess;
    if (isAddr) guess = `address ${ethers.getAddress('0x' + hex.slice(24))}`;
    else if (v === 0n) guess = 'uint 0';
    else if (v === 1n) guess = 'uint 1 (也可能是 bool true)';
    else if (v > 1e15) guess = `uint ${v} (若按18位小数 = ${ethers.formatUnits(v, 18)})`;
    else if (v > 1_600_000_000 && v < 2_500_000_000) guess = `uint ${v} (看起来像时间戳 ${new Date(Number(v) * 1000).toLocaleString('zh-CN')})`;
    else guess = `uint ${v}`;
    return `      word[${idx}] ${guess}`;
  });
}

// v1.8.6: 节点连通性升级为三项加严探测(与 core 的选点口径一致):
// getBlockNumber + USDT decimals eth_call + 队列合约 roomCount eth_call。
// 只放行块高、屏蔽合约读取的半残节点(如 meowrpc 对队列合约报
// "The method eth_call is not supported.")旧版能通过这里，--run 却每轮读轮次都失败。
// 注意: roomCount 固定打默认队列合约(而不是命令行指定的 TARGET)——TARGET 可能是
// 任意待验证地址，对它 revert 不代表节点坏了。
const HEALTH_QUEUE_ADDR = process.env.FTS_QUEUE_ADDR || userCfg.QUEUE_ADDR || '0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E';
async function pickRpc() {
  const probeOne = async (u) => {
    const t0 = Date.now();
    let p;
    try {
      p = new ethers.JsonRpcProvider(u, CHAIN_ID, { staticNetwork: true });
      const bn = await withTimeout(p.getBlockNumber(), 8000);
      const cid = await withTimeout(p.getNetwork().then(n => Number(n.chainId)), 8000).catch(() => null);
      const d = await withTimeout(p.call({ to: USDT_ADDR, data: '0x313ce567' }), 8000);
      if (!d || d === '0x') throw new Error('USDT decimals eth_call 返回空');
      const q = await withTimeout(p.call({ to: HEALTH_QUEUE_ADDR, data: '0xdf93a4e3' }), 8000);
      if (!q || q === '0x') throw new Error('队列 roomCount eth_call 返回空');
      // v1.8.6: 并发脆弱筛查(与 core 同口径): 串行正常但并发报错的节点(如 drpc HTTP)
      // 在多账号负载下会持续失败，这里用 4 路并发 getBlockNumber 提前拦下。
      const burst = await Promise.allSettled(Array.from({ length: 4 }, () => withTimeout(p.getBlockNumber(), 8000)));
      const burstFail = burst.filter(x => x.status === 'rejected').length;
      if (burstFail >= 2) throw new Error(`并发脆弱(4 路并发 ${burstFail} 路失败，串行正常)`);
      // v1.8.6: revert data 完整性筛查(与 core 同口径): 负载下剥离 revert data 的节点
      // (如 blockrazor)会让"已领取/未领取"分类失灵, 用必然 revert 的调用验证 data 回传。
      try {
        await withTimeout(p.call({ to: HEALTH_QUEUE_ADDR, data: '0xd526ec6c' + '0'.repeat(64) + '0'.repeat(56) + '3b9ac9ff' }), 8000);
        throw new Error('revert 探测未按预期失败');
      } catch (e2) {
        if (/revert 探测未按预期失败/.test(String(e2.message))) throw e2;
        const hasData = !!(e2.data || (e2.info && e2.info.error && e2.info.error.data));
        const isRevert = e2.code === 'CALL_EXCEPTION' || /revert/i.test(String(e2.shortMessage || e2.message || ''));
        if (isRevert && !hasData) throw new Error('节点剥离 revert data(会破坏领取分类)');
        if (!isRevert) throw e2;
      }
      return { u, ok: true, lat: Date.now() - t0, bn: Number(bn), cid, roomCount: Number(BigInt(q)) };
    } catch (e) {
      return { u, ok: false, lat: Date.now() - t0, err: errText(e) };
    } finally { try { p && p.destroy && p.destroy(); } catch (e) { } }
  };
  // 并行探测(并发5): 死节点的 8s 超时不再线性拖长整个 --probe
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(5, RPCS.length) }, async () => {
    while (i < RPCS.length) { const idx = i++; out[idx] = await probeOne(RPCS[idx]); }
  }));
  return out.filter(Boolean);
}

(async () => {
  console.log(B + '\n================ FTS 链上只读探针 ================' + D);
  console.log(`探测合约: ${TARGET}`);
  console.log(`USDT    : ${USDT_ADDR}`);
  console.log(`链 ID   : ${CHAIN_ID}`);
  console.log('说明    : 全程只读，不签名、不广播、不需要私钥\n');

  // ---------- 1. RPC ----------
  console.log(B + '--- 1. RPC 连通性 ---' + D);
  const rs = await pickRpc();
  let anyOk = false;
  for (const r of rs) {
    if (r.ok) {
      anyOk = true;
      const warn = (r.cid && r.cid !== CHAIN_ID) ? ` ${Y}⚠️ 链ID与目标(${CHAIN_ID})不符${D}` : '';
      console.log(`  ${G}✅${D} ${r.u} 延迟=${r.lat}ms 高度=${r.bn} chainId=${r.cid} roomCount=${r.roomCount}${warn}`);
    } else console.log(`  ${R}❌${D} ${r.u} -> ${r.err}`);
  }
  if (!anyOk) { console.log(R + '\n结论: 没有任何 RPC 可用。检查网络 / 换节点(FTS_HTTP_POOL) / 确认没被防火墙拦。' + D); exitFlush(22); return; }
  const best = rs.filter(r => r.ok).sort((a, b) => a.lat - b.lat)[0];
  const provider = new ethers.JsonRpcProvider(best.u, CHAIN_ID, { staticNetwork: true });
  console.log(`  ${G}主用节点: ${best.u}${D}`);

  // ---------- 2. 合约存在性 ----------
  console.log(B + '\n--- 2. 目标地址上有没有合约 ---' + D);
  const code = await withTimeout(provider.getCode(TARGET), 20000).catch(e => { console.log('  读取字节码失败: ' + errText(e)); return '0x'; });
  const isContract = code && code !== '0x' && code !== '0x0';
  console.log(`  字节码长度: ${(code.length - 2) / 2} 字节`);
  if (!isContract) {
    console.log(R + '  ❌ 该地址上没有合约代码 —— 不是合约地址，脚本里的合约地址很可能是错的！' + D);
    console.log(Y + '  请到项目官方渠道重新核对地址，并确认链一致(BSC / ETH 地址不通用)。' + D);
    exitFlush(1);
    return;
  }
  console.log(`  ${G}✅ 是合约${D}` + ((code.length - 2) / 2 < 500 ? ` ${Y}(代码很短，很可能是代理合约 Proxy)${D}` : ''));

  // ---------- 3. 代理探测 ----------
  console.log(B + '\n--- 3. 代理合约探测 (真合约可能藏在小代码后面) ---' + D);
  const implSet = new Set();
  const SLOTS = ['0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc', '0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3'];
  for (const slot of SLOTS) {
    try {
      const v = await withTimeout(provider.getStorage(TARGET, slot), 20000).catch(() => null);
      if (v && v !== '0x' + '0'.repeat(64)) {
        const a = ethers.getAddress('0x' + v.slice(-40));
        if (a !== ethers.ZeroAddress) { implSet.add(a); console.log(`  槽位 ${slot.slice(0, 14)}... -> 实现合约 ${a}`); }
      }
    } catch (e) { }
  }
  for (const sig of ['implementation()', 'getImplementation()', 'target()', 'masterCopy()']) {
    try {
      const r = await withTimeout(provider.call({ to: TARGET, data: selectorOf(sig) }), 8000);
      if (r && r.length >= 66) {
        const a = ethers.getAddress('0x' + r.slice(-40));
        if (a !== ethers.ZeroAddress) { implSet.add(a); console.log(`  ${sig} -> ${a}`); }
      }
    } catch (e) { }
  }
  const implList = [...implSet];
  console.log(implList.length ? `  ${G}发现 ${implList.length} 个实现合约，一并扫描其字节码${D}` : '  未发现代理结构(按普通合约处理)');

  // ---------- 4. 函数签名探测 ----------
  console.log(B + '\n--- 4. 函数签名探测 (脚本能不能调得动，全看这里) ---' + D);
  const scan = [TARGET, ...implList];
  const bcs = new Map();
  for (const a of scan) { try { bcs.set(a, (await withTimeout(provider.getCode(a), 20000)).toLowerCase()); } catch (e) { bcs.set(a, ''); } }

  const found = {};
  for (const [fn, sigs] of Object.entries(CANDIDATES)) {
    console.log(`\n  ${B}[${fn}]${D}${WRITE_FNS.has(fn) ? ' (写函数: 主要看字节码是否命中)' : ''}`);
    found[fn] = [];
    for (const sig of sigs) {
      const sel = selectorOf(sig);
      if (!sel) continue;
      let inCode = false, where = '';
      for (const [a, bc] of bcs) { if (bc && bc.includes(sel.slice(2).toLowerCase())) { inCode = true; where = a === TARGET ? '主合约' : '实现合约'; break; } }
      let callOk = false, retLen = 0, note = '';
      try {
        const fr = ethers.FunctionFragment.from(sig);
        const enc = fr.inputs.length ? ethers.AbiCoder.defaultAbiCoder().encode(fr.inputs.map(i => i.type), fakeArgs(sig)).slice(2) : '';
        const r = await withTimeout(provider.call({ to: TARGET, data: sel + enc, from: '0x0000000000000000000000000000000000000001' }), 10000);
        retLen = (r.length - 2) / 2;
        callOk = retLen > 0;
        note = callOk ? `调用返回 ${retLen} 字节` : '调用返回空(写函数属正常)';
      } catch (e) { note = '调用失败: ' + errText(e).slice(0, 100); }

      const matched = WRITE_FNS.has(fn) ? inCode : (inCode || callOk);
      if (matched) {
        found[fn].push({ sig, sel, inCode, callOk });
        console.log(`    ${G}✔${D} ${sig}`);
        console.log(`      selector=${sel} | 字节码命中=${inCode ? '是(' + where + ')' : '否'} | ${note}`);
      } else {
        console.log(`    ${R}✘${D} ${sig}  (字节码无 / 调用失败)`);
      }
    }
    if (!found[fn].length) console.log(`    ${R}⚠️ 没找到匹配签名：这个函数可能不叫这个名字，或不在该合约上${D}`);
  }

  // ---------- 5. 读取真实数据 ----------
  console.log(B + '\n--- 5. 读取真实链上数据 ---' + D);
  const readRaw = async (label, sig, args) => {
    const sel = selectorOf(sig);
    const fr = ethers.FunctionFragment.from(sig);
    const enc = args.length ? ethers.AbiCoder.defaultAbiCoder().encode(fr.inputs.map(i => i.type), args).slice(2) : '';
    try {
      const r = await withTimeout(provider.call({ to: TARGET, data: sel + enc }), 10000);
      if (!r || r === '0x') { console.log(`  ${Y}○${D} ${label}: 无返回数据(写函数或该轮次不存在)`); return null; }
      const lines = looseDecode(r);
      console.log(`  ${G}✅${D} ${label} -> ${(r.length - 2) / 2} 字节:`);
      lines.slice(0, 12).forEach(l => console.log(l));
      if (lines.length > 12) console.log(`      ... 还有 ${lines.length - 12} 个字段`);
      return r;
    } catch (e) { console.log(`  ${R}❌${D} ${label}: ${errText(e)}`); return null; }
  };

  const curSig = (found.currentRound[0] && found.currentRound[0].sig) || 'currentRound(uint8)';
  const roomSig = (found.roomConfigs[0] && found.roomConfigs[0].sig) || 'roomConfigs(uint8)';
  const infoSig = (found.roundInfo[0] && found.roundInfo[0].sig) || 'roundInfo(uint8,uint256)';

  const curRaw = await readRaw('currentRound(0)', curSig, nParams(curSig) === 0 ? [] : [0]);
  // 逐个房间查票价(0=10U 1=50U 2=100U)，哪个房间在链上存在、票价多少，一眼看清
  // 候选里还有 roomConfigs(uint8,uint256) 这种 2 参数变体，只传一个参数会抛 ABI 编码错，
  // 和 roundInfo 一样处理: 参数个数对不上就跳过，别让它变成一行看不懂的 ❌
  const roomArgCount = nParams(roomSig);
  if (roomArgCount > 1) {
    console.log(`  ○ roomConfigs 候选(${roomSig})参数过多，跳过`);
  } else {
    for (const room of [0, 1, 2]) {
      await readRaw(`roomConfigs(${room})`, roomSig, roomArgCount === 0 ? [] : [room]);
    }
  }
  let curVal = null;
  if (curRaw) { try { curVal = BigInt('0x' + curRaw.slice(2, 66)); } catch (e) { } }
  // 候选签名里可能有 3 个参数的变体(roundInfo(uint8,uint256,address))，
  // 类型未知没法瞎补参数，参数个数对不上就直接跳过这条候选，别让它抛 ABI 编码错误
  const infoArgCount = nParams(infoSig);
  if (infoArgCount <= 2) {
    const infoArgs = infoArgCount === 0 ? []
      : (infoArgCount === 1 ? [0] : [0, curVal === null ? 1 : curVal]);
    await readRaw(`roundInfo(0, ${curVal === null ? '?' : curVal})`, infoSig, infoArgs);
  } else {
    console.log('  ○ roundInfo 候选参数过多，跳过');
  }

  // ---------- 6. USDT ----------
  console.log(B + '\n--- 6. USDT 合约 ---' + D);
  const uCode = await withTimeout(provider.getCode(USDT_ADDR), 20000).catch(() => '0x');
  console.log(`  USDT 地址有合约: ${uCode && uCode !== '0x' ? G + '是' : R + '否(地址错?)'}${D}`);
  const uRead = new ethers.Contract(USDT_ADDR, ['function decimals() view returns (uint8)', 'function symbol() view returns (string)', 'function balanceOf(address) view returns (uint256)', 'function allowance(address,address) view returns (uint256)'], provider);
  try { console.log(`  symbol=${await withTimeout(uRead.symbol(), 20000)} decimals=${await withTimeout(uRead.decimals(), 20000)}`); }
  catch (e) { console.log(`  ${Y}读取 symbol/decimals 失败(不影响使用): ${errText(e)}${D}`); }

  // ---------- 7. 钱包体检 ----------
  console.log(B + '\n--- 7. 钱包体检 (只读，不需要私钥) ---' + D);
  if (!WATCH_ADDR) {
    console.log(`  ${Y}未提供观察地址。用法: node probe.js <合约地址> <你的钱包地址>${D}`);
    console.log(`  ${Y}余额和授权额度都是链上公开信息，任何人可查，无需私钥。${D}`);
  } else if (!/^0x[a-fA-F0-9]{40}$/.test(WATCH_ADDR)) {
    console.log(`  ${R}地址格式不对: ${WATCH_ADDR}${D}`);
  } else {
    try {
      const bnb = await withTimeout(provider.getBalance(WATCH_ADDR), 20000);
      console.log(`  BNB 余额  : ${ethers.formatEther(bnb)} ${bnb < ethers.parseEther('0.01') ? Y + '(偏少，gas 可能不够)' + D : G + '(够用)' + D}`);
      const usdt = await withTimeout(uRead.balanceOf(WATCH_ADDR), 20000);
      console.log(`  USDT 余额 : ${ethers.formatUnits(usdt, 18)}`);
      const allow = await withTimeout(uRead.allowance(WATCH_ADDR, TARGET), 20000);
      console.log(`  已授权额度: ${ethers.formatUnits(allow, 18)} ${allow === 0n ? Y + '(0，首次入场需先发授权交易)' + D : G + '(已授权)' + D}`);
      // 老系统矿机额度(只有达到房间阈值才能 formLP 组机)
      try {
        const qRead = new ethers.Contract(TARGET, ['function pendingQuotaUsd(address) view returns (uint256)', 'function roomConfigs(uint8 room) view returns (uint256,uint256,uint256,uint256,uint256,bool,uint16,uint16,uint32)'], provider);
        const q = await withTimeout(qRead.pendingQuotaUsd(WATCH_ADDR), 20000);
        const rc = await withTimeout(qRead.roomConfigs(0), 20000);
        console.log(`  矿机额度  : ${ethers.formatUnits(q, 18)}U / 阈值 ${ethers.formatUnits(rc[4], 18)}U`);
      } catch (e) { /* 新队列也可能没有老额度接口，忽略 */ }
    } catch (e) { console.log(`  ${R}读取失败: ${errText(e)}${D}`); }
  }

  // ---------- 结论 ----------
  console.log(B + '\n================ 探测结论 ================' + D);
  const missing = Object.entries(found).filter(([, v]) => !v.length).map(([k]) => k);
  if (missing.length) {
    console.log(R + `❌ 链上找不到这些函数: ${missing.join(', ')}` + D);
    console.log(Y + '   常见原因: 合约地址错了 / 链选错了 / 函数名或参数类型变过 / 合约是代理且实现已更换。' + D);
    console.log(Y + '   处理: 用上面标 ✔ 的签名更新 config.json，或向项目方索取正确地址与 ABI。' + D);
  } else {
    console.log(G + '✅ 脚本用到的函数在链上都找得到，合约地址与 ABI 基本对得上。' + D);
  }
  console.log('\n建议的下一步:');
  console.log('  1) 若上面有 ❌，先修地址/ABI，别急着跑交易');
  console.log('  2) 确认无误后: ' + LAUNCH + ' --init 配置账号');
  console.log('  3) 先跑: ' + LAUNCH + ' --selftest  (只读体检，不花钱)');
  console.log('  4) 再跑: ' + LAUNCH + ' --dry-run   (全流程演练，交易不上链)');
  console.log('  5) 最后: ' + LAUNCH + ' --run       (正式交易)');
  console.log(`\n本次使用节点: ${best.u}`);
  exitFlush(missing.length ? 1 : 0);
})().catch(e => { console.error(R + '探针自身异常: ' + (e.stack || e.message) + D); exitFlush(23); });
'@
$UpdateJs = @'
#!/usr/bin/env node
'use strict';
/**
 * FTS 脚本自更新器（支持私有仓库 / 公开仓库）
 * 用法:
 *   node update.js --check  --current=1.8.0 --asset=autofts.sh [--quiet]
 *   node update.js --apply  --current=1.8.0 --asset=autofts.sh
 *   node update.js --auto   --current=1.8.0 --asset=autofts.sh
 * 配置: config.json 里 UPDATE_REPO / UPDATE_TOKEN；也可用环境变量
 *   FTS_UPDATE_REPO / FTS_UPDATE_TOKEN
 *
 * v1.11.0:
 *   - GitHub 更新 Token 自动加密：config.json 的 UPDATE_TOKEN_ENC（ftssec1:…，scrypt + AES-256-GCM，
 *     密钥为本目录 secret.key）；兼容旧明文 UPDATE_TOKEN 与环境变量 FTS_UPDATE_TOKEN
 *   - 支持 FTS_GITHUB_API_BASE 覆盖 API 基址（自建镜像 / 测试）
 *   - 配套 scripts/update.sh / update.ps1 在缺 Node/npm 时自动安装运行时与依赖
 * v1.10.0:
 *   - 私有仓库实测：github.com/.../releases/download/... 即使带 PAT 也返回 404；
 *     下载改为先试 browser_download_url（公开仓库直链），失败回退 API asset 端点
 *     （asset.url + Accept: application/octet-stream，302 到签名 CDN URL）
 *   - 鉴权头改用 Authorization: Bearer <token>（API 与 asset 端点均接受）
 * v1.7.1:
 *   - cmpVer 正确处理预发布版本号（1.8.0-beta < 1.8.0）
 *   - 403 区分"限流"与"需要 token"，限流后退避而不是每 10 秒刷 API
 *   - 下载改用 browser_download_url，绕开未认证 API asset 端点的 403
 *   - 用 GitHub API 的 digest 交叉校验脚本本体与 SHA256SUMS.txt
 *   - 校验和行精确匹配文件名；Windows 备份保留多份
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = __dirname;
const argv = process.argv.slice(2);
const argOf = k => {
  const p = argv.find(a => a.indexOf('--' + k + '=') === 0);
  return p ? p.slice(k.length + 3) : null;
};
const has = k => argv.includes('--' + k);
const MODE = has('apply') ? 'apply' : (has('auto') ? 'auto' : 'check');
const QUIET = has('quiet') || MODE === 'auto';

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { return null; }
}
const cfg = readJson(path.join(DIR, 'config.json')) || {};
// v1.11.0: GitHub 更新 Token 自动加密存储(config.json 的 UPDATE_TOKEN_ENC, 密钥为本目录 secret.key)。
// 兼容旧的明文 UPDATE_TOKEN 与环境变量 FTS_UPDATE_TOKEN。
function readSecretKey(dir) {
  try {
    const raw = fs.readFileSync(path.join(dir, 'secret.key'), 'utf8').trim();
    if (/^[0-9a-fA-F]{64,}$/.test(raw) && raw.length % 2 === 0) return raw.toLowerCase();
  } catch (e) { }
  return null;
}
function decryptConfigSecret(blob, dir) {
  if (typeof blob !== 'string' || !blob.startsWith('ftssec1:')) return '';
  const secret = readSecretKey(dir);
  if (!secret) return '';
  try {
    const env = JSON.parse(Buffer.from(blob.slice('ftssec1:'.length), 'base64').toString('utf8'));
    const key = crypto.scryptSync(secret, Buffer.from(env.salt, 'hex'), 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'hex'));
    decipher.setAuthTag(Buffer.from(env.tag, 'hex'));
    const dec = Buffer.concat([decipher.update(Buffer.from(env.data, 'hex')), decipher.final()]);
    key.fill(0);
    return dec.toString('utf8');
  } catch (e) { return ''; }
}
function getUpdateToken() {
  if (process.env.FTS_UPDATE_TOKEN) return process.env.FTS_UPDATE_TOKEN;
  const enc = decryptConfigSecret(cfg.UPDATE_TOKEN_ENC, DIR);
  if (enc) return enc;
  if (typeof cfg.UPDATE_TOKEN === 'string' && cfg.UPDATE_TOKEN) return cfg.UPDATE_TOKEN;
  return '';
}
const REPO = process.env.FTS_UPDATE_REPO || cfg.UPDATE_REPO || '0041995/FTS-Queue-Bot';
const TOKEN = getUpdateToken();
// 测试/镜像可覆盖 GitHub API 基址(默认官方)；下载仍使用 API 返回的 asset.url / browser_download_url
const API_BASE = String(process.env.FTS_GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');
const ASSET = argOf('asset') || (process.platform === 'win32' ? 'autofts.ps1' : 'autofts.sh');
const CURRENT = (argOf('current') || '0.0.0').replace(/^v/i, '');
const TARGET = path.join(DIR, ASSET);
const CACHE = path.join(DIR, '.update-cache.json');
const CACHE_MS = 10 * 60 * 1000;          // 10 分钟内不重复请求
const RATE_LIMIT_BACKOFF_MS = 15 * 60 * 1000;

const say = s => { if (!QUIET) console.log(s); };
const out = s => console.log(s);

// 解析 "1.8.0-beta.2" -> {num:[1,8,0], pre:'beta.2'}；无后缀 pre=''。
// 约定: 同为正式版相等；预发布版低于同数字正式版；预发布之间按段比较。
function parseVer(v) {
  const s = String(v || '').replace(/^v/i, '').split('+')[0];
  const i = s.indexOf('-');
  const main = i < 0 ? s : s.slice(0, i);
  const pre = i < 0 ? '' : s.slice(i + 1);
  const parts = main.split('.').map(n => parseInt(n, 10) || 0);
  while (parts.length < 3) parts.push(0);
  return { num: parts.slice(0, 3), pre };
}
function cmpVer(a, b) {
  const pa = parseVer(a), pb = parseVer(b);
  for (let i = 0; i < 3; i++) {
    if (pa.num[i] !== pb.num[i]) return pa.num[i] > pb.num[i] ? 1 : -1;
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;       // 正式版 > 预发布版
  if (!pb.pre) return -1;
  const sa = pa.pre.split('.'), sb = pb.pre.split('.');
  for (let i = 0; i < Math.max(sa.length, sb.length); i++) {
    const x = sa[i] || '', y = sb[i] || '';
    if (x === y) continue;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) return Number(x) > Number(y) ? 1 : -1;
    if (nx) return -1;         // 数字段 < 字母段(符合 semver)
    if (ny) return 1;
    return x > y ? 1 : -1;
  }
  return 0;
}
const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

// v1.7.1: 公开仓库未认证请求撞限流也是 403，必须和"私有仓库需要 token"区分开。
// 抽成纯函数便于回归测试。
function classifyHttpError(status, remain, msg) {
  if (status === 401) return 'AUTH';
  if (status === 429) return 'RATE_LIMIT';   // Too Many Requests 本身就是限流
  if (status !== 403) return 'HTTP';
  const rate = String(remain) === '0' || /rate limit|abuse|secondary/i.test(String(msg || ''));
  return rate ? 'RATE_LIMIT' : 'AUTH';
}

function writeCache(patch) {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(CACHE, 'utf8')) || {}; } catch (e) { }
  c = Object.assign(c, patch, { ts: Date.now() });
  try { fs.writeFileSync(CACHE, JSON.stringify(c), 'utf8'); } catch (e) { }
}

async function api(url, accept) {
  const headers = { 'User-Agent': 'fts-updater', Accept: accept || 'application/vnd.github+json' };
  // v1.10.0: 用 Bearer（GitHub API 与 release asset 端点均接受；undici 跟随即签名 CDN 跳转时也更稳）
  if (TOKEN) headers.Authorization = 'Bearer ' + TOKEN;
  const ac = new AbortController();
  const t = setTimeout(() => { try { ac.abort(); } catch (e) { } }, 20000);
  try {
    return await fetch(url, { headers, redirect: 'follow', signal: ac.signal });
  } finally {
    clearTimeout(t);
  }
}

// sha256sum 格式: "<64位hex>  <文件名>"；只接受文件名完全相等的行。
function expectHash(sumsTxt, name) {
  for (const l of sumsTxt.split(/\r?\n/)) {
    const m = /^([a-fA-F0-9]{64})\s+\*?(\S+)\s*$/.exec(l.trim());
    if (m && m[2] === name) return m[1].toLowerCase();
  }
  return '';
}

(async () => {
  // 缓存: 10 分钟内且缓存版本不比当前新，就不再打 API；限流退避独立判断
  if (MODE !== 'apply') {
    try {
      const c = JSON.parse(fs.readFileSync(CACHE, 'utf8'));
      if (c && c.rateLimitedUntil && Date.now() < c.rateLimitedUntil) {
        out('SKIP_RATE_LIMIT cached');
        return;
      }
      if (c && c.ts && Date.now() - c.ts < CACHE_MS && c.tag && cmpVer(c.tag, CURRENT) <= 0) {
        out('UP_TO_DATE ' + CURRENT);
        return;
      }
    } catch (e) { }
  }

  let rel;
  try {
    const r = await api(`${API_BASE}/repos/${REPO}/releases/latest`);
    if (r.status === 404) { out('SKIP_PRIVATE_OR_NOT_FOUND'); return; }
    if (r.status === 401 || r.status === 403 || r.status === 429) {
      // 公开仓库未认证请求撞上限流也是 403，不能一律提示"需要 token"
      const remain = r.headers.get('x-ratelimit-remaining');
      let msg = '';
      try { msg = String((await r.clone().json()).message || ''); } catch (e) { }
      const kind = classifyHttpError(r.status, remain, msg);
      if (kind === 'RATE_LIMIT') {
        writeCache({ rateLimitedUntil: Date.now() + RATE_LIMIT_BACKOFF_MS });
        out('SKIP_RATE_LIMIT ' + r.status);
      } else {
        out('SKIP_AUTH ' + r.status);
      }
      return;
    }
    if (!r.ok) { out('SKIP_HTTP ' + r.status); return; }
    rel = await r.json();
  } catch (e) {
    out('SKIP_NETWORK');
    return;
  }

  const tag = String(rel.tag_name || '').replace(/^v/i, '');
  if (!tag) { out('SKIP_NO_TAG'); return; }
  writeCache({ tag, rateLimitedUntil: 0 });

  if (cmpVer(tag, CURRENT) <= 0) { out('UP_TO_DATE ' + CURRENT); return; }
  out('NEWER ' + tag);
  say('发现新版本: v' + tag + ' (当前 v' + CURRENT + ')');
  if (rel.body) say(rel.body.split('\n').slice(0, 12).join('\n'));

  if (MODE !== 'apply' && MODE !== 'auto') return;
  await doApply(tag);

  async function doApply(ver) {
    const asset = (rel.assets || []).find(a => a.name === ASSET);
    const sums = (rel.assets || []).find(a => a.name === 'SHA256SUMS.txt');
    if (!asset) { out('ERROR_NO_ASSET ' + ASSET); return; }
    if (!sums) { out('ERROR_NO_SUMS'); return; }

    // v1.7.1: 优先走 browser_download_url（公开仓库的 CDN 直链，不需要 API 鉴权）。
    // v1.10.0: 实测本仓库为私有仓库时，github.com/.../releases/download/... 即使带 PAT 也返回 404；
    // 此时回退到 API asset 端点（asset.url + Accept: application/octet-stream，302 到签名 CDN URL）。
    // 公开仓库走第一跳；私有仓库第一跳 404 后第二跳成功（2026-12-20 对 v1.10.0 Release 实测）。
    const dl = url => api(url, 'application/octet-stream');
    const fetchAsset = async (a) => {
      if (!a) return null;
      try {
        const r1 = await dl(a.browser_download_url || a.url);
        if (r1.ok) return r1;
      } catch (e) { /* fall through to API asset endpoint */ }
      if (a.url && a.url !== a.browser_download_url) {
        try { return await dl(a.url); } catch (e) { /* both attempts failed */ }
      }
      return null;
    };
    say('下载 ' + ASSET + ' ...');
    let buf, sumsBuf;
    try {
      const r1 = await fetchAsset(asset);
      if (!r1) { out('ERROR_DOWNLOAD'); return; }
      if (!r1.ok) { out('ERROR_DOWNLOAD ' + r1.status); return; }
      buf = Buffer.from(await r1.arrayBuffer());
      const r2 = await fetchAsset(sums);
      if (!r2) { out('ERROR_DOWNLOAD_SUMS'); return; }
      if (!r2.ok) { out('ERROR_DOWNLOAD_SUMS ' + r2.status); return; }
      sumsBuf = Buffer.from(await r2.arrayBuffer());
    } catch (e) { out('ERROR_NETWORK'); return; }

    const sumsTxt = sumsBuf.toString('utf8');
    const expect = expectHash(sumsTxt, ASSET);
    const got = sha256(buf);
    if (!expect || expect !== got) { out('ERROR_CHECKSUM'); return; }

    // v1.7.1: 用 GitHub API 独立计算的 digest 再交叉校验一遍。
    // 这仍不是离线签名信任根，但能挡住"只替换校验和文本"这一类的不一致。
    const digestOf = a => String((a && a.digest) || '').replace(/^sha256:/i, '').toLowerCase();
    const assetDigest = digestOf(asset), sumsDigest = digestOf(sums);
    if (assetDigest && assetDigest !== got) { out('ERROR_CHECKSUM'); return; }
    if (sumsDigest && sumsDigest !== sha256(sumsBuf)) { out('ERROR_CHECKSUM'); return; }

    const tmp = TARGET + '.new';
    try {
      fs.writeFileSync(tmp, buf);
      try { fs.chmodSync(tmp, 0o755); } catch (e) { }
      if (process.platform === 'win32') {
        // v1.7.1: 备份带时间戳，保留最近 3 份，不再每次覆盖同一份 .bak
        try {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          fs.copyFileSync(TARGET, TARGET + '.bak.' + stamp);
          const baks = fs.readdirSync(DIR)
            .filter(n => n.startsWith(path.basename(TARGET) + '.bak.'))
            .sort();
          while (baks.length > 3) {
            try { fs.unlinkSync(path.join(DIR, baks.shift())); } catch (e) { }
          }
        } catch (e) { }
        fs.copyFileSync(tmp, TARGET);       // Windows 覆盖已有文件
        fs.unlinkSync(tmp);
      } else {
        fs.renameSync(tmp, TARGET);         // POSIX 原子替换
      }
    } catch (e) {
      out('ERROR_WRITE ' + (e.code || e.message));
      return;
    }
    out('UPDATED ' + ver + ' ' + ASSET);
    say('已更新到 v' + ver + '，下次启动生效');
  }
})().catch(e => { out('ERROR ' + (e && e.message)); });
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

# --update: 原地替换脚本（私有仓库需在向导里设置 GitHub Token，自动加密保存）
if ($Mode -eq 'update') {
    Write-Host ""
    & $Script:NodeExe update.js --apply --current="1.14.0" --asset=autofts.ps1
    exit $LASTEXITCODE
}

# ============================================================
# [3/8] 引导配置页 (v1.11.0 整理: 顶层按类别分组，子菜单只放同类设置)
# ============================================================
# 只放"日常真的要改"的项；节点池、并发、超时等高级参数请直接改 config.json。
# v1.11.0: 账号增删改全部经 node core.js wadmin(自动加密的 wallets.json 也能正常读写)；
#          授权默认无限额度 / 每日场次 0 就是 0 场 / 验证码只有一个开关；
#          网站只填 GAME_URL 自动探测子母币合约与许可方式；GitHub Token 只加密保存。

$Script:WizRooms = '0,1,2,3'; $Script:WizMin = '0'; $Script:WizMax = '220'; $Script:WizDelay = '0'
$Script:WizGasMode = 'fixed'; $Script:WizGasFixed = '0.05'; $Script:WizGasMax = '10'; $Script:WizGasMult = '1.25'
$Script:WizClaim = '20'; $Script:WizBnb = '0.005'
$Script:WizMiner = '0'; $Script:WizMinerUsd = '100'; $Script:WizMinerMode = 'old'; $Script:WizClaimWin = '1'
$Script:WizFlex = '0'
$Script:WizUpdateToken = ''
$Script:WizLegacyUpdateToken = ''
$Script:WizTokenAction = 'keep'      # keep | set | clear
$Script:WizTokenConfigured = '0'
$Script:WizAutoUpdate = '0'   # v1.7.1: 自动更新开关与 token 解绑，默认关
$Script:WizBuyOn = '0'; $Script:WizBuyMaxPrice = ''; $Script:WizBuyMaxTotal = ''
$Script:WizSellOn = '0'; $Script:WizSellMode = 'fixed'; $Script:WizSellPrice = ''; $Script:WizSellAmount = ''
# 授权额度(v1.11.0): infinite(默认, 有无限给无限) / webpage(跟随官网) / rounds / usd
$Script:WizApproveMode = 'infinite'; $Script:WizApproveRounds = '1'; $Script:WizApproveUsd = ''; $Script:WizFstarWebRounds = '10'
$Script:WizWebSync = '0'; $Script:WizWebFunds = '0'
# 每日场次(v1.11.0): '1' 才是开启限制，此时数值 0 就是 0 场；'0' = 关闭限制(不限)
$Script:WizDailyLimitOn = '0'; $Script:WizDailyLimit = '0'
$Script:WizFstarDailyLimitOn = '0'; $Script:WizFstarDailyEntryLimit = '0'
# 浏览器自动化 / 扩展 (布尔在向导内用 '0'/'1'，写入 config.json 统一序列化为 true/false)
$Script:WizBrowserAuto = '1'
$Script:WizBrowserAutoInstall = '1'
$Script:WizBrowserHeadless = '1'
$Script:WizBrowserPath = ''
$Script:WizBrowserProxy = ''
$Script:WizBrowserEnvVary = '1'
$Script:WizBrowserStaggerMs = '1200'
$Script:WizExtensionMode = 'auto'
$Script:WizExtensionDir = ''
# 验证码(v1.11.0): 只有一个开关；求解器由脚本自动安装/调用
$Script:WizCaptchaAuto = '1'
$Script:WizCaptchaMaxAttempts = '3'
$Script:WizCaptchaPauseMs = '300000'
# FStar 子币: 与 V9 同时参与；队列/合约/许可 API 由站点地址自动探测
$Script:WizFstarEnabled = '1'
$Script:WizFstarRooms = '0,1,2'
# 站点(GAME_URL)与自动探测
$Script:WizGameUrl = ''
$Script:WizSiteDiscovery = '1'
# v1.14.0: 代理池 / 换 IP / RPC 地域映射
$Script:WizProxyCapacityC = '6'; $Script:WizProxyWindowMs = '600000'; $Script:WizProxyCooldownMs = '300000'; $Script:WizProxyBanCooldownMs = '3600000'
$Script:WizProxyStrict = '0'; $Script:WizProxyFallbackDirect = '0'; $Script:WizProxyHealthcheck = '1'; $Script:WizProxyHealthTimeoutMs = '8000'
$Script:WizProxyAttribution = '1'; $Script:WizProxyBanMinWallets = '2'; $Script:WizProxyWalletBanProxies = '2'; $Script:WizProxyAttributionWindowMs = '900000'
$Script:WizProxyBindingsFile = 'proxy-bindings.json'; $Script:WizCapacityPolicy = 'warn'; $Script:WizCapacityAck = '0'; $Script:WizRpcRegionMap = '{}'
$Script:WizIpRotateEnabled = '1'; $Script:WizIpRotateMode = 'auto'; $Script:WizIpRotateCheckUrl = 'https://api.ipify.org?format=json'
$Script:WizIpRotateTimeoutMs = '8000'; $Script:WizIpRotateDelayMs = '1500'; $Script:WizIpRotateMinIntervalMs = '30000'; $Script:WizIpRotateMaxAttempts = '2'; $Script:WizIpRotateVerify = '1'
$Script:WizVpnRotateCommand = ''; $Script:WizVpnRotateTimeoutMs = '30000'
# v1.14.0: 钱包守护 / 矿机 / 次日补转出
$Script:WizWalletDailyLimitMark = '1'; $Script:WizWalletDailyLimitTtlMs = '0'; $Script:WizWalletReserveCount = '1000'; $Script:WizWalletReserveRefill = '1'
$Script:WizWalletAutoDelete = '1'; $Script:WizWalletCleanupMs = '600000'; $Script:WizWalletCleanupInitialDelayMs = '60000'
$Script:WizSweepIdleRetry = '1'; $Script:WizSweepRetryMs = '60000'; $Script:WizTransferBusyTimeoutMs = '120000'
$Script:WizMinerTrack = '1'; $Script:WizMinerScanMs = '900000'; $Script:WizMinerScanConcurrency = '4'; $Script:WizMinerReleaseDays = '100'; $Script:WizMinerWithdrawSlippageBps = '200'

function Test-IsNum { param([string]$v) return ($v -match '^[0-9]+([.][0-9]+)?$') }
function Test-IntRange {
    param([string]$v, [int]$Lo, [int]$Hi)
    $n = [long]0
    return ([long]::TryParse("$v", [ref]$n) -and $n -ge $Lo -and $n -le $Hi)
}
function Normalize-WizBool {
    param([string]$v, [string]$Cur)
    if ($v -eq '1') { return '1' }
    if ($v -eq '0') { return '0' }
    return $Cur
}

# 调用 core.js 子命令(经 stdin 传敏感内容，不放进环境变量/命令行参数)
function Invoke-Core {
    param([string[]]$CoreArgs, [string]$StdinText = $null)
    if ($null -ne $StdinText) {
        $out = $StdinText | & $Script:NodeExe 'core.js' @CoreArgs 2>&1
    } else {
        $out = & $Script:NodeExe 'core.js' @CoreArgs 2>&1
    }
    $Script:LastNodeExit = $LASTEXITCODE
    return $out
}

function Load-Wiz {
    if (-not (Test-Path -LiteralPath 'config.json')) { Load-TokenState; return }
    $code = @'
const fs=require("fs");
let c={};
try{c=JSON.parse(fs.readFileSync("config.json","utf8").replace(/^\uFEFF/,""))}catch(e){}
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
const am=String(c.APPROVE_MODE||"").toLowerCase();
if(["infinite","webpage","rounds","usd"].indexOf(am)>=0) console.log("APPROVE_MODE="+am);
else if(c.APPROVE_USD!==undefined&&c.APPROVE_USD!==null) console.log("APPROVE_MODE=usd");
else console.log("APPROVE_MODE=rounds");
put("APPROVE_USD",c.APPROVE_USD);
put("APPROVE_ROUNDS",c.APPROVE_ROUNDS);
put("FSTAR_APPROVE_WEB_ROUNDS",c.FSTAR_APPROVE_WEB_ROUNDS);
console.log("AUTO_UPDATE="+(truthy(c.AUTO_UPDATE)?"1":"0"));
put("DAILY_ENTRY_LIMIT",c.DAILY_ENTRY_LIMIT);
{
  const on=(c.DAILY_ENTRY_LIMIT_ENABLED!==undefined&&c.DAILY_ENTRY_LIMIT_ENABLED!==null&&c.DAILY_ENTRY_LIMIT_ENABLED!=="")
    ? truthy(c.DAILY_ENTRY_LIMIT_ENABLED) : (Number(c.DAILY_ENTRY_LIMIT)>0);
  console.log("DAILY_LIMIT_ON="+(on?"1":"0"));
}
put("FSTAR_DAILY_ENTRY_LIMIT",c.FSTAR_DAILY_ENTRY_LIMIT);
{
  const on=(c.FSTAR_DAILY_ENTRY_LIMIT_ENABLED!==undefined&&c.FSTAR_DAILY_ENTRY_LIMIT_ENABLED!==null&&c.FSTAR_DAILY_ENTRY_LIMIT_ENABLED!=="")
    ? truthy(c.FSTAR_DAILY_ENTRY_LIMIT_ENABLED) : (Number(c.FSTAR_DAILY_ENTRY_LIMIT)>0);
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
if(c.CAPTCHA_AUTO_SOLVE!==undefined&&c.CAPTCHA_AUTO_SOLVE!==null&&c.CAPTCHA_AUTO_SOLVE!=="") console.log("CAPTCHA_AUTO="+(truthy(c.CAPTCHA_AUTO_SOLVE)?"1":"0"));
else console.log("CAPTCHA_AUTO="+(String(c.CAPTCHA_MODE||"").toLowerCase()==="disabled"?"0":"1"));
put("CAPTCHA_MAX_ATTEMPTS",c.CAPTCHA_MAX_ATTEMPTS);
put("CAPTCHA_PAUSE_MS",c.CAPTCHA_PAUSE_MS);
put("FSTAR_ENABLED",c.FSTAR_ENABLED);
put("FSTAR_ROOMS",c.FSTAR_ROOMS);
put("GAME_URL",c.GAME_URL);
console.log("SITE_DISCOVERY="+(c.SITE_DISCOVERY===undefined||c.SITE_DISCOVERY===null||c.SITE_DISCOVERY===""?"1":(truthy(c.SITE_DISCOVERY)?"1":"0")));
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
'@
    $lines = Invoke-NodeJs 'cfg-read' $code
    foreach ($l in $lines) {
        if ("$l" -match '^([A-Z_]+)=(.*)$') {
            $k = $Matches[1]; $v = $Matches[2]
            switch ($k) {
                'ROOMS'             { if ($v -match '^([0-9]|1[0-5])(,([0-9]|1[0-5]))*$') { $Script:WizRooms = $v } }
                'SNIPE_MIN_COUNT'   { if (Test-IsNum $v) { $Script:WizMin = $v } }
                'SNIPE_MAX_COUNT'   { if (Test-IsNum $v) { $Script:WizMax = $v } }
                'SNIPE_DELAY_MS'    { if (Test-IsNum $v) { $Script:WizDelay = $v } }
                'CLAIM_INTERVAL_MS' {
                    # config.json 被手改成非法值时不能把整个向导搞崩
                    try {
                        $Script:WizClaim = [string][int]([double]$v / 1000)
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
                'WEB_SYNC'          { if ($v -eq '1') { $Script:WizWebSync = '1' } else { $Script:WizWebSync = '0' } }
                'WEB_FUNDS'         { if ($v -eq '1') { $Script:WizWebFunds = '1' } else { $Script:WizWebFunds = '0' } }
                'APPROVE_MODE'      { if ($v -in @('infinite','webpage','rounds','usd')) { $Script:WizApproveMode = $v } }
                'APPROVE_ROUNDS'    { if (Test-IsNum $v) { $Script:WizApproveRounds = $v } }
                'APPROVE_USD'       { if (Test-IsNum $v) { $Script:WizApproveUsd = $v } }
                'FSTAR_APPROVE_WEB_ROUNDS' {
                    $n = [long]0
                    if ([long]::TryParse($v, [ref]$n) -and $n -ge 1 -and $n -le 100) { $Script:WizFstarWebRounds = [string]$n }
                }
                'DAILY_LIMIT_ON'    { if ($v -eq '1') { $Script:WizDailyLimitOn = '1' } else { $Script:WizDailyLimitOn = '0' } }
                'DAILY_ENTRY_LIMIT' {
                    $n = [long]0
                    if ([long]::TryParse($v, [ref]$n) -and $n -ge 0) { $Script:WizDailyLimit = [string]$n }
                }
                'FSTAR_DAILY_LIMIT_ON' { if ($v -eq '1') { $Script:WizFstarDailyLimitOn = '1' } else { $Script:WizFstarDailyLimitOn = '0' } }
                'FSTAR_DAILY_ENTRY_LIMIT' {
                    $n = [long]0
                    if ([long]::TryParse($v, [ref]$n) -and $n -ge 0) { $Script:WizFstarDailyEntryLimit = [string]$n }
                }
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
                'CAPTCHA_AUTO'         { if ($v -eq '1') { $Script:WizCaptchaAuto = '1' } else { $Script:WizCaptchaAuto = '0' } }
                'CAPTCHA_MAX_ATTEMPTS' {
                    $n = [long]0
                    if ([long]::TryParse($v, [ref]$n) -and $n -ge 1 -and $n -le 10) { $Script:WizCaptchaMaxAttempts = [string]$n }
                }
                'CAPTCHA_PAUSE_MS'     {
                    $n = [long]0
                    if ([long]::TryParse($v, [ref]$n) -and $n -ge 1000) { $Script:WizCaptchaPauseMs = [string]$n }
                }
                'FSTAR_ENABLED'        { if ($v -in @('true','1','on')) { $Script:WizFstarEnabled = '1' } elseif ($v -in @('false','0','off')) { $Script:WizFstarEnabled = '0' } }
                'FSTAR_ROOMS'          { if ($v -match '^[0-5](,[0-5])*$') { $Script:WizFstarRooms = $v } }
                'GAME_URL'             { $Script:WizGameUrl = $v }
                'SITE_DISCOVERY'       { if ($v -eq '1') { $Script:WizSiteDiscovery = '1' } else { $Script:WizSiteDiscovery = '0' } }
                'PROXY_CAPACITY_C'     { if (Test-IntRange $v 1 100) { $Script:WizProxyCapacityC = $v } }
                'PROXY_WINDOW_MS'      { if (Test-IntRange $v 1000 86400000) { $Script:WizProxyWindowMs = $v } }
                'PROXY_COOLDOWN_MS'    { if (Test-IntRange $v 0 86400000) { $Script:WizProxyCooldownMs = $v } }
                'PROXY_BAN_COOLDOWN_MS' { if (Test-IntRange $v 1000 86400000) { $Script:WizProxyBanCooldownMs = $v } }
                'PROXY_STRICT'         { $Script:WizProxyStrict = Normalize-WizBool $v $Script:WizProxyStrict }
                'PROXY_FALLBACK_DIRECT' { $Script:WizProxyFallbackDirect = Normalize-WizBool $v $Script:WizProxyFallbackDirect }
                'PROXY_HEALTHCHECK'    { $Script:WizProxyHealthcheck = Normalize-WizBool $v $Script:WizProxyHealthcheck }
                'PROXY_HEALTH_TIMEOUT_MS' { if (Test-IntRange $v 500 60000) { $Script:WizProxyHealthTimeoutMs = $v } }
                'PROXY_ATTRIBUTION'    { $Script:WizProxyAttribution = Normalize-WizBool $v $Script:WizProxyAttribution }
                'PROXY_BAN_MIN_WALLETS' { if (Test-IntRange $v 2 100) { $Script:WizProxyBanMinWallets = $v } }
                'PROXY_WALLET_BAN_PROXIES' { if (Test-IntRange $v 2 100) { $Script:WizProxyWalletBanProxies = $v } }
                'PROXY_ATTRIBUTION_WINDOW_MS' { if (Test-IntRange $v 1000 86400000) { $Script:WizProxyAttributionWindowMs = $v } }
                'PROXY_BINDINGS_FILE'  { if ($v.Trim()) { $Script:WizProxyBindingsFile = $v.Trim() } }
                'CAPACITY_POLICY'      { if ($v -in @('warn','throttle','block')) { $Script:WizCapacityPolicy = $v.ToLowerInvariant() } }
                'CAPACITY_ACK'         { $Script:WizCapacityAck = Normalize-WizBool $v $Script:WizCapacityAck }
                'RPC_REGION_MAP'       { if ($v -match '^\{.*\}$') { $Script:WizRpcRegionMap = $v } }
                'IP_ROTATE_ENABLED'    { $Script:WizIpRotateEnabled = Normalize-WizBool $v $Script:WizIpRotateEnabled }
                'IP_ROTATE_MODE'       { if ($v -in @('auto','same','switch','vpn')) { $Script:WizIpRotateMode = $v.ToLowerInvariant() } }
                'IP_ROTATE_CHECK_URL'  { if ($v -match '^https?://') { $Script:WizIpRotateCheckUrl = $v } }
                'IP_ROTATE_TIMEOUT_MS' { if (Test-IntRange $v 500 60000) { $Script:WizIpRotateTimeoutMs = $v } }
                'IP_ROTATE_DELAY_MS'   { if (Test-IntRange $v 0 60000) { $Script:WizIpRotateDelayMs = $v } }
                'IP_ROTATE_MIN_INTERVAL_MS' { if (Test-IntRange $v 0 3600000) { $Script:WizIpRotateMinIntervalMs = $v } }
                'IP_ROTATE_MAX_ATTEMPTS' { if (Test-IntRange $v 1 10) { $Script:WizIpRotateMaxAttempts = $v } }
                'IP_ROTATE_VERIFY'     { $Script:WizIpRotateVerify = Normalize-WizBool $v $Script:WizIpRotateVerify }
                'VPN_ROTATE_COMMAND'   { $Script:WizVpnRotateCommand = $v }
                'VPN_ROTATE_TIMEOUT_MS' { if (Test-IntRange $v 1000 600000) { $Script:WizVpnRotateTimeoutMs = $v } }
                'WALLET_DAILY_LIMIT_MARK' { $Script:WizWalletDailyLimitMark = Normalize-WizBool $v $Script:WizWalletDailyLimitMark }
                'WALLET_DAILY_LIMIT_TTL_MS' { if (Test-IntRange $v 0 86400000) { $Script:WizWalletDailyLimitTtlMs = $v } }
                'WALLET_RESERVE_COUNT' { if (Test-IntRange $v 0 5000) { $Script:WizWalletReserveCount = $v } }
                'WALLET_RESERVE_REFILL' { $Script:WizWalletReserveRefill = Normalize-WizBool $v $Script:WizWalletReserveRefill }
                'WALLET_AUTO_DELETE'   { $Script:WizWalletAutoDelete = Normalize-WizBool $v $Script:WizWalletAutoDelete }
                'WALLET_CLEANUP_MS'    { if (Test-IntRange $v 5000 86400000) { $Script:WizWalletCleanupMs = $v } }
                'WALLET_CLEANUP_INITIAL_DELAY_MS' { if (Test-IntRange $v 0 86400000) { $Script:WizWalletCleanupInitialDelayMs = $v } }
                'SWEEP_IDLE_RETRY'     { $Script:WizSweepIdleRetry = Normalize-WizBool $v $Script:WizSweepIdleRetry }
                'SWEEP_RETRY_MS'       { if (Test-IntRange $v 1000 3600000) { $Script:WizSweepRetryMs = $v } }
                'TRANSFER_BUSY_TIMEOUT_MS' { if (Test-IntRange $v 5000 3600000) { $Script:WizTransferBusyTimeoutMs = $v } }
                'MINER_TRACK'          { $Script:WizMinerTrack = Normalize-WizBool $v $Script:WizMinerTrack }
                'MINER_SCAN_MS'        { if (Test-IntRange $v 10000 86400000) { $Script:WizMinerScanMs = $v } }
                'MINER_SCAN_CONCURRENCY' { if (Test-IntRange $v 1 32) { $Script:WizMinerScanConcurrency = $v } }
                'MINER_RELEASE_DAYS'   { if (Test-IntRange $v 1 365) { $Script:WizMinerReleaseDays = $v } }
                'MINER_WITHDRAW_SLIPPAGE_BPS' { if (Test-IntRange $v 0 5000) { $Script:WizMinerWithdrawSlippageBps = $v } }
            }
        }
    }
    Load-TokenState
}

function Load-TokenState {
    $Script:WizTokenAction = 'keep'
    $Script:WizUpdateToken = ''
    $Script:WizLegacyUpdateToken = ''
    $Script:WizTokenConfigured = '0'
    $out = Invoke-Core @('wadmin','get-update-token')
    $tok = (@($out | ForEach-Object { "$_" }) -join '').Trim()
    if ($Script:LastNodeExit -eq 0 -and $tok) {
        $Script:WizTokenConfigured = '1'
        $Script:WizLegacyUpdateToken = $tok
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
    return ($out -join ' · ')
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
    $tk = '未配置'
    if ($Script:WizTokenAction -eq 'clear') { $tk = '保存后清除' }
    elseif ($Script:WizTokenAction -eq 'set') { $tk = '已输入新 Token（保存时自动加密，不回显）' }
    elseif ($Script:WizTokenConfigured -eq '1') { $tk = '已加密保存（不显示）' }
    return "自动更新=$sw | Token: $tk"
}

function Edit-Update {
    Show-WizHeader
    Write-Host "    ---- 自动更新开关 / GitHub Token ----"
    Write-Host "      公开仓库无需 token；只有私有仓库才需要 GitHub 只读 token。"
    Write-Host "      Token 由脚本用本目录 secret.key 自动加密保存(UPDATE_TOKEN_ENC)，配置里不留明文，界面不显示。"
    Write-Host "      自动更新开启后仍只在空闲窗口替换，不会打断抢单。"
    Write-Host "    当前: $(Get-UpdateText)"
    $Script:WizAutoUpdate = Ask-Bool "启用自动更新?" $Script:WizAutoUpdate
    Write-Host "      Token 操作: 直接回车=保持；输入 - = 清除；粘贴新 Token = 更新(输入不显示)"
    $tok = "$(Read-SecretMenu '    GitHub Token')".Trim()
    if ([string]::IsNullOrWhiteSpace($tok)) { return }
    if ($tok -eq '-') { $Script:WizUpdateToken = ''; $Script:WizTokenAction = 'clear'; Write-Ok "将在保存时清除 Token（不影响自动更新开关）"; return }
    if ($tok -notmatch '^(gh[pousr]_\w+|github_pat_\w+)$') { Write-WarnMsg "看起来不像 GitHub token，仍按输入保存" }
    $Script:WizUpdateToken = $tok; $Script:WizTokenAction = 'set'
    Write-Ok "已记录新 Token（保存配置时自动加密写入，界面不回显）"
}

function Get-FlexText {
    if ($Script:WizFlex -eq '1') { return '开启 (USDT / BNB / FTS 可互匀)' }
    return '关闭'
}

function Edit-Flex {
    Show-WizHeader
    Write-Host "    ---- 灵活资金决策 ----"
    Write-Host "      开启后: 某账号 USDT / BNB / FTS 不足以入场或组机时，"
    Write-Host "      自动从其余富余账号匀 USDT、匀 BNB、转 FTS 完成本次操作(真实链上转账)。"
    Write-Host "      打子币 FStar 需要 FTS 门票：母币账号的富余 FTS 也会被计入并转给不足的账号。"
    Write-Host "      关闭(默认): 各账号独立，不足即跳过，不互相转钱。"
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
    if ($Script:WizDailyLimitOn -ne '1') { return '不限(关闭限制)' }
    if ($Script:WizDailyLimit -eq '0') { return '开启: 每天 0 场(不允许入场)' }
    return "开启: 每天最多 $($Script:WizDailyLimit) 场"
}

function Edit-Daily {
    Show-WizHeader
    Write-Host "    ---- 每日场次限制 (V9 母币) ----"
    Write-Host "      关闭 = 不限场次。开启后输入每天最多入场多少场。"
    Write-Host "      注意: 开启后数值 0 就是 0 场(当天不允许入场)，不是不限；不限请关闭限制。"
    Write-Host "      单账号可在 [1] 账号管理 → [4] 单账号每日场次限制 单独覆盖(off/数字)。"
    Write-Host "      计数按本地日期，存在 entry-counter.json，重启不清零。"
    Write-Host "    当前: $(Get-DailyText)"
    $Script:WizDailyLimitOn = Ask-Bool "开启每日场次限制?" $Script:WizDailyLimitOn
    if ($Script:WizDailyLimitOn -eq '1') {
        $Script:WizDailyLimit = Ask-Int "每天最多入场场次(0 = 当天 0 场，不允许入场)" $Script:WizDailyLimit 0 100000
    }
}

function Get-FstarDailyText {
    if ($Script:WizFstarDailyLimitOn -ne '1') { return '不限(关闭限制)' }
    if ($Script:WizFstarDailyEntryLimit -eq '0') { return '开启: 每天 0 场(不允许入场)' }
    return "开启: 每天最多 $($Script:WizFstarDailyEntryLimit) 场"
}

function Edit-FstarDaily {
    Show-WizHeader
    Write-Host "    ---- FStar 每日场次限制 ----"
    Write-Host "      关闭 = 不限场次(与 V9 分开计数)。开启后输入每天最多入场多少场。"
    Write-Host "      注意: 开启后数值 0 就是 0 场(当天不允许入场)，不是不限；不限请关闭限制。"
    Write-Host "    当前: $(Get-FstarDailyText)"
    $Script:WizFstarDailyLimitOn = Ask-Bool "开启 FStar 每日场次限制?" $Script:WizFstarDailyLimitOn
    if ($Script:WizFstarDailyLimitOn -eq '1') {
        $Script:WizFstarDailyEntryLimit = Ask-Int "FStar 每天最多入场场次(0 = 当天 0 场，不允许入场)" $Script:WizFstarDailyEntryLimit 0 100000
    }
}

function Edit-FstarRooms {
    Show-WizHeader
    Write-Host "    ---- FStar 房间 ----"
    Write-Host "      选择参与 FStar 的房间（可多选，英文逗号分隔；范围 0-5）"
    Write-Host "        0 = 3 FTS    1 = 10 FTS    2 = 30 FTS    3/4/5 暂未开放"
    Write-Host "      当前: $($Script:WizFstarRooms)"
    $v = Read-Menu "    请输入(如 0 或 0,1,2；留空保持)"
    if ([string]::IsNullOrWhiteSpace($v)) { $v = $Script:WizFstarRooms }
    $v = $v -replace '\s', ''
    if ($v -match '^[0-5](,[0-5])*$') { $Script:WizFstarRooms = $v }
    else { Write-WarnMsg "只能填 0~5，用英文逗号分隔，本次修改已放弃"; Start-Sleep -Seconds 1 }
}

# ================================================================
# v1.11.0 整理: 按类别分组的子菜单
# ================================================================
function Edit-Browser {
    while ($true) {
        Show-WizHeader
        Write-Host "    ---- 浏览器自动化 / 扩展 ----"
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
    Show-WizHeader
    Write-Host "    ---- 验证码自动识别 ----"
    Write-Host "      开启(默认): 遇到官方验证码时，由脚本自动安装并调用 OCR 求解器识别"
    Write-Host "                  (ddddocr 优先，tesseract.js 兜底；多轮预处理投票提高准确率)，"
    Write-Host "                  答案只交给官方验证码接口；连续失败达上限暂停该账号冷却，不会无限刷。"
    Write-Host "      关闭: 遇到验证码不识别，直接暂停该账号并提示。"
    Write-Host "      不需要也不支持设置任何命令/脚本/环境变量。"
    Write-Host "    当前: $(Get-CaptchaText)"
    $Script:WizCaptchaAuto = Ask-Bool "开启验证码自动识别?" $Script:WizCaptchaAuto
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
    Write-Host "      游戏网页会换合约。开启后从网页自动读取最新合约地址(含子母币/市场/许可 API)。"
    Write-Host "      默认关闭；资金字段写回需单独确认。启动时的站点自动探测由 [6] 网站地址与探测 控制。"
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

function Get-SiteText {
    $url = $Script:WizGameUrl
    if ([string]::IsNullOrWhiteSpace($url)) { $url = 'https://fatris.fans/dapp/game' }
    return "站点 $url · 自动探测 $(Get-OnOff $Script:WizSiteDiscovery)"
}

function Edit-Site {
    while ($true) {
        Show-WizHeader
        Write-Host "    ---- 网站地址与自动探测 ----"
        Write-Host "      只需填站点主域名或域名下的任意网页(如 https://fatris.fans 或 https://fatris.fans/dapp/game)。"
        Write-Host "      脚本会自动从该站点的页面/JS 探测: V9 母币合约、FStar 子币合约、市场合约、"
        Write-Host "      子母币入场许可 API 与入场许可方式(enterQueueWithPermit 参数)，并做链上代码校验与同源校验。"
        $gu = $Script:WizGameUrl
        if ([string]::IsNullOrWhiteSpace($gu)) { $gu = '默认 https://fatris.fans/dapp/game' }
        Write-Host "      [1] 网站地址 (GAME_URL) : $gu"
        Write-Host "      [2] 启动自动探测        : $(Get-OnOff $Script:WizSiteDiscovery)（关闭=只用内置/已配置地址）"
        Write-Host "      [0] 返回"
        $ch = Read-Menu "    请选择"
        switch ($ch) {
            '1' {
                Write-Host "      留空=恢复官方默认(https://fatris.fans/dapp/game)。"
                $v = "$(Read-Menu '    网站地址')".Trim() -replace '\s', ''
                if ([string]::IsNullOrWhiteSpace($v)) { $Script:WizGameUrl = ''; Write-Ok "已恢复默认站点地址" }
                elseif ($v -match '^https?://[^/]+') { $Script:WizGameUrl = $v.TrimEnd('/'); Write-Ok "已设置网站地址: $($Script:WizGameUrl)" }
                else { Write-WarnMsg "网址必须以 http:// 或 https:// 开头" }
                Start-Sleep -Seconds 1
            }
            '2' { $Script:WizSiteDiscovery = Ask-Bool "启用启动时站点自动探测?" $Script:WizSiteDiscovery }
            '0' { return }
        }
    }
}

function Get-ApproveText {
    switch ($Script:WizApproveMode) {
        'infinite' { return '无限额度优先（有无限给无限，不可用自动回落官网额度）' }
        'webpage'  { return "跟随官网（V9 1 场票价；FStar $($Script:WizFstarWebRounds) 场票价）" }
        'usd'      {
            $u = if ($Script:WizApproveUsd) { $Script:WizApproveUsd } else { '1' }
            return "按 U 数: ${u} U"
        }
        default    { return "按场数: $($Script:WizApproveRounds) 场票价" }
    }
}
function Edit-Approve {
    Show-WizHeader
    Write-Host "    ---- 授权额度 (approve 大小) ----"
    Write-Host "      每轮入场前都会检查授权，不足时自动补授权。这里决定补多少："
    Write-Host "        [1] 无限额度优先 (默认): 能授无限(MaxUint256)就授无限，一次授权长期可用；"
    Write-Host "            若代币/合约拒绝无限授权，自动改用官网页面额度"
    Write-Host "        [2] 跟随官网页面: V9 授权恰好 1 场票价；FStar 授权官网默认档位($($Script:WizFstarWebRounds) 场票价)"
    Write-Host "        [3] 按场数: 授权 = 房间票价 x 场数 (旧版有限额度)"
    Write-Host "        [4] 按 U 数: 固定金额 (旧版有限额度)"
    Write-Host "      approve 不锁资金，减少的是 spender 可划走的上限，不是资金占用。"
    Write-Host "    当前: $(Get-ApproveText)"
    $ch = Read-Menu "    请选择 [1/2/3/4，回车保持]"
    switch ($ch) {
        '1' { $Script:WizApproveMode = 'infinite' }
        '2' { $Script:WizApproveMode = 'webpage' }
        '3' {
            $Script:WizApproveMode = 'rounds'
            $v = Read-Menu "    每次授权多少场的票价 (整数，默认 $($Script:WizApproveRounds))"
            if ($v -match '^\d+$' -and [int]$v -ge 1 -and [int]$v -le 100) { $Script:WizApproveRounds = $v }
            elseif ($v) { Write-WarnMsg "需为 1~100 的整数，保持原值" }
        }
        '4' {
            $Script:WizApproveMode = 'usd'
            $v = Read-Menu "    每次授权多少 U (留空保持，默认 $($Script:WizApproveUsd))"
            if (Test-IsNum $v) { $Script:WizApproveUsd = $v } elseif ($v) { Write-WarnMsg "无效数字，保持原值" }
            if (-not $Script:WizApproveUsd) { $Script:WizApproveUsd = '1' }
        }
        '' { }
        default { Write-WarnMsg "无效选择，保持原值" }
    }
    Start-Sleep -Seconds 1
}

function Get-ClaimWinText {
    if ($Script:WizClaimWin -eq '1') { return '中奖后自动领取矿机额度' }
    return '中奖后不领取(放弃该奖励)'
}

function Get-AccountCount {
    $out = Invoke-Core @('wadmin','count')
    $n = "$(@($out | ForEach-Object { "$_" }) | Select-Object -Last 1)".Trim()
    if ($n -match '^\d+$') { return [int]$n }
    return 0
}

# ---- v1.9.0/v1.11.0 摘要文本 ----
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

function Get-ProxyCount {
    $out = Invoke-Core @('wadmin','proxy-list')
    $json = (@($out | ForEach-Object { "$_" }) -join "`n").Trim()
    try {
        $arr = @($json | ConvertFrom-Json)
        $n = @($arr | Where-Object { $_ -and $_.valid }).Count
        return [string]$n
    } catch { return '0' }
}

function Get-VpnText {
    if ([string]::IsNullOrWhiteSpace($Script:WizVpnRotateCommand)) { return '未配置' }
    return '已配置（隐藏）'
}

function Get-IpRotateModeText {
    switch ($Script:WizIpRotateMode) {
        'same'   { return 'same(仅同代理换IP)' }
        'switch' { return 'switch(仅切换其他代理)' }
        'vpn'    { return 'vpn(仅 VPN/本机重拨)' }
        default  { return 'auto(同代理换IP→切换代理→VPN重拨)' }
    }
}

function Get-IpRotateText {
    return "换IP=$(Get-OnOff $Script:WizIpRotateEnabled) · 模式=$(Get-IpRotateModeText) · 出口校验=$(Get-OnOff $Script:WizIpRotateVerify) · VPN=$(Get-VpnText)"
}

function Get-CapacityPolicyText {
    switch ($Script:WizCapacityPolicy) {
        'throttle' { return 'throttle(放慢排队)' }
        'block'    { return 'block(拒绝新绑定)' }
        default    { return 'warn(只告警继续)' }
    }
}

function Get-RpcMapText {
    $m = "$($Script:WizRpcRegionMap)"
    if ([string]::IsNullOrWhiteSpace($m) -or $m -eq '{}') { return '未设置(按延迟自动)' }
    if ($m.Length -gt 60) { return $m.Substring(0, 57) + '...' }
    return $m
}

function Get-ProxyPoolSettingsText {
    return "C=$($Script:WizProxyCapacityC)/$($Script:WizProxyWindowMs)ms · 冷却=$($Script:WizProxyCooldownMs)ms · 封禁冷却=$($Script:WizProxyBanCooldownMs)ms · 严格=$(Get-OnOff $Script:WizProxyStrict) · 回退直连=$(Get-OnOff $Script:WizProxyFallbackDirect) · 策略=$(Get-CapacityPolicyText)"
}

function Get-GuardText {
    return "储备=$($Script:WizWalletReserveCount)(补足 $(Get-OnOff $Script:WizWalletReserveRefill)) · 每日限制标记=$(Get-OnOff $Script:WizWalletDailyLimitMark) · 安全删除=$(Get-OnOff $Script:WizWalletAutoDelete) · 矿机守护=$(Get-OnOff $Script:WizMinerTrack) · 隔日补转出=$(Get-OnOff $Script:WizSweepIdleRetry)"
}

function Pause-Wiz {
    if (-not [Console]::IsInputRedirected) { $null = Read-Host "    按回车继续..." }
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
    if ($Script:WizCaptchaAuto -eq '1') {
        return "自动识别=开 · 最多 $($Script:WizCaptchaMaxAttempts) 次 · 暂停 $(Get-CaptchaPauseSeconds) 秒（求解器自动安装/调用）"
    }
    return '自动识别=关（遇到验证码暂停该账号并提示）'
}

function Get-FstarText {
    if ($Script:WizFstarEnabled -ne '1') { return '关' }
    return "开 · 房间 $($Script:WizFstarRooms) · $(Get-FstarDailyText)"
}

function Show-WizHeader {
    # 输出被重定向时(比如写日志)不要清屏，否则会刷一堆空行
    if (-not [Console]::IsOutputRedirected) { try { Clear-Host } catch { } }
    Write-Host ""
    Write-Host "  +----------------------------------------------------+" -ForegroundColor DarkCyan
    Write-Host "  |          FTS 自动打金 - 引导配置                   |" -ForegroundColor DarkCyan
    Write-Host "  +----------------------------------------------------+" -ForegroundColor DarkCyan
    Write-Host "    账号数量 : $(Get-AccountCount) 个"
    Write-Host "    站点     : $(Get-SiteText)"
    Write-Host "    参与房间 : V9 $(Get-RoomsText) | FStar $(Get-FstarText)"
    Write-Host "    抢位     : 区间 $($Script:WizMin)~$($Script:WizMax) 人 · 延迟 $($Script:WizDelay) ms · 手续费 $(Get-GasText)"
    Write-Host "    资金     : 授权 $(Get-ApproveText)"
    Write-Host "               每日 V9 $(Get-DailyText) / FStar $(Get-FstarDailyText)"
    Write-Host "               灵活 $(Get-FlexText) · 最低BNB $($Script:WizBnb) · 领取间隔 $($Script:WizClaim) 秒"
    Write-Host "    奖励     : $(Get-ClaimWinText) · 组矿机 $(Get-MinerText)"
    Write-Host "    交易     : 买入 $(Get-BuyText) · 卖出 $(Get-SellText)"
    Write-Host "    自动化   : 浏览器 $(Get-BrowserText)"
    Write-Host "               扩展 $(Get-ExtensionText) · 验证码 $(Get-CaptchaText)"
    Write-Host "    其它     : 网页同步 $(Get-WebText)"
    Write-Host "               自动更新 $(Get-UpdateText)"
    Write-Host "    代理/换IP: 有效代理 $(Get-ProxyCount) 个 · $(Get-IpRotateText)"
    Write-Host "    守护     : $(Get-GuardText)"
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

function Ask-Str {
    param([string]$Prompt, [string]$Default = '')
    $hint = ''
    if ($Default) { $hint = " [$Default]" }
    $v = Read-Menu "    $Prompt$hint"
    if ([string]::IsNullOrWhiteSpace($v)) { return $Default }
    return "$v".Trim()
}

function Read-SecretMenu {
    # 敏感输入(如带账号密码的代理地址/Token): 交互式用 SecureString 不回显；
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
    Write-Host "    ---- V9 参与房间 ----"
    Write-Host "    选择参与的房间(可多选，逗号分隔)"
    Write-Host "      0 = 10U(旧)  1 = 50U  2 = 100U(旧)  3 = 10U 主房(200席)"
    Write-Host "      提示: 默认 ROOMS_AUTO=true 会按链上 roomCount() 自动纳入官方全部房间，这里只是附加清单"
    Write-Host "    当前: $($Script:WizRooms)"
    $v = Read-Menu "    请输入(如 0,1,2,3)"
    if ([string]::IsNullOrWhiteSpace($v)) { $v = $Script:WizRooms }
    $v = $v -replace '\s', ''
    if ($v -notmatch '^([0-9]|1[0-5])(,([0-9]|1[0-5]))*$') { Write-WarnMsg "只能填 0~15 的房间号，用英文逗号分隔"; Start-Sleep -Seconds 1; return }
    $out = @()
    foreach ($i in 0..15) { if (",$v," -like "*,$i,*") { $out += [string]$i } }
    $Script:WizRooms = ($out -join ',')
}

function Edit-Range {
    Show-WizHeader
    Write-Host "    ---- 抢位人数区间 ----"
    Write-Host "    当前轮排队人数落在这个范围内才入场"
    Write-Host "      太小 -> 还没轮到你名额就满了；太大 -> 中签率低"
    $lo = Ask-Int "人数下限" $Script:WizMin 0 9999
    $hi = Ask-Int "人数上限" $Script:WizMax 1 10000
    if ([int]$lo -ge [int]$hi) { Write-WarnMsg "下限必须小于上限，本次修改已放弃"; Start-Sleep -Seconds 1; return }
    $Script:WizMin = $lo; $Script:WizMax = $hi
}

function Edit-Delay {
    Show-WizHeader
    Write-Host "    ---- 抢单延迟 ----"
    Write-Host "    轮次开始后等待多少毫秒再入场"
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
    Write-Host "    ---- 领取间隔 ----"
    Write-Host "    每隔多少秒扫一次可领取的退款/空投/中奖额度(FStar 子币也用这个间隔)"
    Write-Host "      太小浪费节点额度，太大会漏领"
    $Script:WizClaim = Ask-Int "间隔(秒)" $Script:WizClaim 10 3600
}

function Edit-Bnb {
    Show-WizHeader
    Write-Host "    ---- 最低 BNB 余额 ----"
    Write-Host "    低于这个值只提醒，不中断运行"
    $Script:WizBnb = Ask-Dec "最低 BNB" $Script:WizBnb 0 1
}

function Edit-ClaimWin {
    Show-WizHeader
    Write-Host "    ---- 中奖处理 ----"
    Write-Host "      每轮 100 席抽 2 名中奖者，由链上 VRF 随机决定，脚本无法操控中不中奖。"
    Write-Host "      中奖 = 门票自动换成 FTS + 获得等额矿机额度(需在 48 小时内领取)。"
    Write-Host "    当前: $(Get-ClaimWinText)"
    Write-Host "      [1] 中奖后自动领取额度    [2] 中奖后不领取"
    $cw = Read-Menu "    请选择 [1/2]"
    $Script:WizClaimWin = if ($cw -eq '2') { '0' } else { '1' }
}

function Edit-Miner {
    Show-WizHeader
    Write-Host "    ---- 组矿机 ----"
    Write-Host "      老系统保留 formLP 接口: 老额度 >= 房间阈值(通常 100U) 后，固定支付 100 USDT + 等值 FTS 即可组机。"
    Write-Host "      新版额度按额度实额支付。"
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

# ---- 账号管理(全部经 node core.js wadmin；自动加密的 wallets.json 也能正常增删改) ----
function Show-AccountsList {
    $out = Invoke-Core @('wadmin','list-text')
    if ($Script:LastNodeExit -ne 0) {
        foreach ($l in $out) { if ("$l".Trim()) { Write-Host "    $l" -ForegroundColor Yellow } }
        Write-Host "    （旧版密码加密的 wallets.json 需迁移一次: 设一次旧密码环境变量 FTS_WALLET_PASSWORD 启动即可自动改为免密码自动加密；"
        Write-Host "      或直接 [3] 清空全部重录。新版加密全程自动，不需要任何密码）"
        return
    }
    foreach ($l in $out) { Write-Host "$l" }
}

function Add-Account {
    Show-WizHeader
    Write-Host "    ---- 添加账号 ----"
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
        $pk = $pk -replace '\s', ''
        if ($pk -match '^0[xX]') { $pk = $pk.Substring(2) }
        if ($pk -match '^[0-9a-fA-F]{64}$') { break }
        Write-WarnMsg "私钥格式错误(必须是 64 位十六进制)"
    }
    $addr = ''
    while ($true) {
        $addr = "$(Read-Host '    钱包地址 (0x开头)')".Trim() -replace '\s', ''
        if ($pipeMode -and [string]::IsNullOrWhiteSpace($addr)) {
            $eof++
            if ($eof -ge 3) { Write-Die "输入已结束(EOF)，配置向导退出" }
        } else { $eof = 0 }
        if ($addr -match '^0x[a-fA-F0-9]{40}$') { break }
        Write-WarnMsg "地址格式错误"
    }
    $ref = ''
    $zeroRef = '0x0000000000000000000000000000000000000000'
    Write-Host "    推荐人地址: 直接回车 = 自动检测(链上绑定 + 官网绑定记录)；确认没有推荐人可填 $zeroRef"
    while ($true) {
        $ref = "$(Read-Host '    推荐人地址 [自动检测]')".Trim() -replace '\s', ''
        if ($pipeMode -and [string]::IsNullOrWhiteSpace($ref)) {
            $eof++
            if ($eof -ge 3) { Write-Die "输入已结束(EOF)，配置向导退出" }
        } else { $eof = 0 }
        if ([string]::IsNullOrWhiteSpace($ref)) {
            Write-Host "    正在链上/官网查询推荐关系..."
            $out = Invoke-Core @('wadmin','detect-referrer',$addr)
            $auto = ''
            foreach ($l in $out) { if ("$l".Trim() -match '^0x[a-fA-F0-9]{40}$') { $auto = "$($l.Trim())" } }
            if ($auto -and $auto.ToLower() -ne $zeroRef) {
                $ref = $auto
                Write-Ok "已自动识别推荐人: $ref"
            } else {
                Write-WarnMsg "链上和官网绑定记录里都没有该地址的推荐人，将使用零地址（无推荐人）"
                $ref = $zeroRef
            }
            break
        }
        if ($ref -match '^0x[a-fA-F0-9]{40}$') { break }
        Write-WarnMsg "地址格式错误（0x + 40 位十六进制），或直接回车自动检测"
    }

    # 私钥/地址/推荐人经 stdin 传给 core.js wadmin add(不放进环境变量/命令行参数)
    $out = Invoke-Core @('wadmin','add') ($pk + "`n" + $addr + "`n" + $ref)
    if ($Script:LastNodeExit -ne 0) {
        $msg = (@($out | ForEach-Object { "$_".Trim() } | Where-Object { $_ }) -join ' ')
        if (-not $msg) { $msg = "未知错误(退出码 $($Script:LastNodeExit))" }
        Write-WarnMsg "添加失败: $msg"
        Start-Sleep -Seconds 2
        return
    }
    Set-FileAcl 'wallets.json'
    Set-FileAcl 'secret.key'
    Write-Ok "账号 $addr 已添加（已自动加密保存，无需密码）"
    Start-Sleep -Seconds 1
}

function Delete-Account {
    Show-WizHeader
    Write-Host "    ---- 删除单个账号 ----"
    Show-AccountsList
    Write-Host ""
    $idxRaw = "$(Read-Menu '    要删除的账号序号 (如 2；留空取消)')".Trim()
    if (-not $idxRaw) { Write-Host "    已取消"; Start-Sleep -Seconds 1; return }
    if ($idxRaw -notmatch '^[1-9][0-9]*$') { Write-WarnMsg "序号无效"; Start-Sleep -Seconds 1; return }
    $idx = [int]$idxRaw
    $n = Get-AccountCount
    if ($idx -gt $n) { Write-WarnMsg "序号超出范围(共 $n 个账号)"; Start-Sleep -Seconds 1; return }
    $a = Read-Menu "    确认删除第 $idx 个账号? 不可恢复 (y/N)"
    if ($a -match '^[Yy]') {
        $out = Invoke-Core @('wadmin','del',[string]($idx - 1))
        if ($Script:LastNodeExit -eq 0) {
            $addr = (@($out | ForEach-Object { "$_".Trim() } | Where-Object { $_ }) -join ' ')
            Write-Ok "已删除账号: $(if ($addr) { $addr } else { "第 $idx 个" })"
        } else {
            $msg = (@($out | ForEach-Object { "$_".Trim() } | Where-Object { $_ }) -join ' ')
            Write-WarnMsg "删除失败: $(if ($msg) { $msg } else { '未知错误' })"
        }
    } else {
        Write-Host "    已取消"
    }
    Start-Sleep -Seconds 1
}

function Clear-Accounts {
    Show-WizHeader
    Write-Host "    ---- 清空全部账号 ----"
    $a = Read-Menu "    确认清空全部账号? 不可恢复 (y/N)"
    if ($a -match '^[Yy]') {
        $out = Invoke-Core @('wadmin','clear')
        if ($Script:LastNodeExit -eq 0) { Write-Ok "已清空" }
        else {
            $msg = (@($out | ForEach-Object { "$_".Trim() } | Where-Object { $_ }) -join ' ')
            Write-WarnMsg "清空失败: $(if ($msg) { $msg } else { '未知错误' })"
        }
    } else {
        Write-Host "    已取消"
    }
    Start-Sleep -Seconds 1
}

function Set-AccountLimits {
    Show-WizHeader
    Write-Host "    ---- 单账号每日场次限制 ----"
    Write-Host "      为每个账号单独设置每天最多入场多少场(与 V9/FStar 各自全局限制分别生效)。"
    Write-Host "      输入数字 = 开启限制(0 = 当天 0 场，不允许入场)；输入 off = 该账号不限；留空 = 保持不变。"
    Write-Host "      当前全局 V9: $(Get-DailyText)"
    $out = Invoke-Core @('wadmin','list')
    $json = (@($out | ForEach-Object { "$_" }) -join "`n").Trim()
    $arr = @()
    try { $arr = @($json | ConvertFrom-Json) } catch { $arr = @() }
    if ($arr.Count -eq 0) { Write-Host "    (还没有账号，先添加账号)"; Start-Sleep -Seconds 1; return }
    for ($i = 0; $i -lt $arr.Count; $i++) {
        $w = $arr[$i]
        $cur = '跟随全局'
        if ($w.dailyLimitEnabled -eq $true) { $cur = "开启 $($w.dailyLimit) 场" }
        elseif ($w.dailyLimitEnabled -eq $false) { $cur = '不限' }
        elseif ([double]$w.dailyLimit -gt 0) { $cur = "开启 $($w.dailyLimit) 场" }
        $v = "$(Read-Menu "    [$($i + 1)] $($w.address)  每日场次上限 [$cur] (数字=开启; off=不限; 留空=保持)")".Trim()
        if (-not $v) { continue }
        $mode = ''
        if ($v -in @('off','unlimited','none')) { $mode = 'off' }
        elseif ($v -match '^\d{1,6}$') { $mode = $v }
        else { Write-WarnMsg "无效输入(数字 / off)，跳过"; continue }
        $wout = Invoke-Core @('wadmin','limit',[string]$i,$mode)
        if ($Script:LastNodeExit -ne 0) { Write-WarnMsg "写入失败" }
    }
    Write-Ok "单账号场次限制已更新"
    Start-Sleep -Seconds 1
}

function Show-Accounts {
    while ($true) {
        Show-WizHeader
        Write-Host "    ---- 账号管理 ----"
        Show-AccountsList
        Write-Host "    ------------------------------------------------"
        Write-Host "      [1] 添加账号        [2] 删除单个账号"
        Write-Host "      [3] 清空全部重录    [4] 单账号每日场次限制"
        Write-Host "      [0] 返回"
        $ch = Read-Menu "    请选择"
        switch ($ch) {
            '1' { Add-Account }
            '2' { Delete-Account }
            '3' { Clear-Accounts }
            '4' { Set-AccountLimits }
            '0' { return }
        }
    }
}


# ---------------- v1.14.0 [11] 代理管理 ----------------
function Show-ProxyList {
    $out = Invoke-Core @('wadmin','proxy-list-text')
    foreach ($l in $out) { Write-Host "$l" }
}

function Add-Proxy {
    Show-WizHeader
    Write-Host "    ---- 添加代理 ----"
    Write-Host "      支持 http:// https:// socks5:// socks5h://（可带 user:pass@ 凭据，界面不显示、不写日志）"
    Write-Host "      住宅/机房/移动代理均可用；实际钱包数按【有效代理数 × GAME_WALLETS_PER_PROXY】生成，"
    Write-Host "      每代理安全容量由 PROXY_CAPACITY_C 控制，延迟越低越优先，同地域可绑定对应 RPC。"
    while ($true) {
        $url = "$(Read-SecretMenu '    代理 URL (如 http://user:pass@host:port，输入不显示): ')".Trim() -replace '\s',''
        if ($url -match '^[a-zA-Z][a-zA-Z0-9+.-]*://\S+$') { break }
        Write-WarnMsg "代理 URL 格式不支持(需包含 scheme://host:port)"
    }
    $typ = (Ask-Str "代理类型 residential/datacenter/mobile/unknown" "unknown").ToLowerInvariant()
    if ($typ -notin @('residential','datacenter','mobile')) { $typ = 'unknown' }
    $region = ((Ask-Str "地域标记(如 jp/us/hk，留空=自动)" "").ToLowerInvariant() -replace '\s','')
    $name = Ask-Str "名称(仅展示用，可留空)" ""
    $rpc = Ask-Str "绑定 RPC 节点 URL(逗号分隔，留空=按地域自动)" ""
    $timeout = Ask-Str "单请求超时毫秒(留空=默认)" ""
    if ($timeout -and -not (Test-IntRange $timeout 100 3600000)) { Write-WarnMsg "超时毫秒无效，已忽略"; $timeout = '' }
    $tls = Ask-Bool "跳过 TLS 证书校验?(一般选 n)" "0"
    $sni = Ask-Str "TLS SNI(可留空)" ""
    Write-Host "    同代理换 IP 接口: 住宅/移动代理常提供 http://.../rotate 链接，调用一次换一次出口 IP。"
    Write-Host "    （可选；不填也能在 IP 被封时自动切换其他代理。输入不显示）"
    $rot = "$(Read-SecretMenu '    同代理换 IP URL (可选，输入不显示): ')".Trim()
    $rotd = Ask-Str "换 IP 后等待毫秒(留空=默认)" ""
    if ($rotd -and -not (Test-IntRange $rotd 0 600000)) { Write-WarnMsg "等待毫秒无效，已忽略"; $rotd = '' }
    $obj = [ordered]@{ url = $url; type = $typ }
    if ($region) { $obj['region'] = $region }
    if ($name) { $obj['name'] = $name.Substring(0, [Math]::Min(40, $name.Length)) }
    if ($rpc) { $obj['rpcNodes'] = @($rpc -split ',' | ForEach-Object { "$_".Trim() } | Where-Object { $_ }) }
    if ($timeout) { $obj['timeoutMs'] = [int]$timeout }
    if ($tls -eq '1') { $obj['tlsInsecure'] = $true }
    if ($sni) { $obj['sni'] = $sni }
    if ($rot) { $obj['rotateUrl'] = $rot }
    if ($rotd) { $obj['rotateDelayMs'] = [int]$rotd }
    try { $json = $obj | ConvertTo-Json -Compress -Depth 5 } catch { Write-WarnMsg "代理配置构造失败，未写入"; Start-Sleep -Seconds 1; return }
    $out = Invoke-Core @('wadmin','proxy-add') ($json + "`n")
    $msg = (@($out | ForEach-Object { "$_".Trim() } | Where-Object { $_ }) -join ' ')
    if ($Script:LastNodeExit -eq 0) { Write-Ok "$(if ($msg) { $msg } else { '已添加代理' })" }
    else { Write-WarnMsg "添加失败: $(if ($msg) { $msg } else { '未知错误' })" }
    Start-Sleep -Seconds 1
}

function Edit-Proxy {
    Show-WizHeader
    Write-Host "    ---- 编辑代理 ----"
    Show-ProxyList
    $idx = "$(Read-Menu '    要编辑的代理序号(留空取消)')".Trim()
    if (-not $idx) { Write-Host "    已取消"; Start-Sleep -Seconds 1; return }
    if ($idx -notmatch '^[1-9][0-9]*$') { Write-WarnMsg "序号无效"; Start-Sleep -Seconds 1; return }
    Write-Host "      [1] 类型 type (residential/datacenter/mobile/unknown)"
    Write-Host "      [2] 地域 region (留空=清除)"
    Write-Host "      [3] 名称 name (留空=清除)"
    Write-Host "      [4] 同代理换 IP URL rotateUrl (留空保持；- 清除；输入不显示)"
    Write-Host "      [5] 换 IP 后等待毫秒 rotateDelayMs (留空=清除)"
    Write-Host "      [6] 超时毫秒 timeoutMs (留空=清除)"
    Write-Host "      [7] 绑定 RPC 节点 rpcNodes (逗号分隔；留空=清除)"
    Write-Host "      [8] 跳过 TLS 证书校验 tlsInsecure"
    Write-Host "      [9] TLS SNI (留空=清除)"
    Write-Host "      [0] 取消"
    $ch = Read-Menu "    请选择要修改的字段"
    $field = ''; $val = ''
    switch ($ch) {
        '1' { $field = 'type'; $val = "$(Read-Menu '    代理类型 [unknown]')".Trim(); if (-not $val) { $val = 'unknown' } }
        '2' { $field = 'region'; $val = "$(Read-Menu '    地域(留空=清除)')".Trim() }
        '3' { $field = 'name'; $val = "$(Read-Menu '    名称(留空=清除)')".Trim() }
        '4' {
            $field = 'rotateUrl'
            $v = "$(Read-SecretMenu '    新 rotateUrl (输入不显示；留空=保持；输入 - =清除): ')".Trim()
            if ($v -eq '-') { $val = '' }
            elseif (-not $v) { Write-Host "    已保持原值"; Start-Sleep -Seconds 1; return }
            else { $val = $v }
        }
        '5' { $field = 'rotateDelayMs'; $val = "$(Read-Menu '    换 IP 后等待毫秒(留空=清除)')".Trim() }
        '6' { $field = 'timeoutMs'; $val = "$(Read-Menu '    超时毫秒(留空=清除)')".Trim() }
        '7' { $field = 'rpcNodes'; $val = "$(Read-Menu '    RPC 节点 URL(逗号分隔；留空=清除)')".Trim() }
        '8' { $field = 'tlsInsecure'; $b = Ask-Bool "跳过 TLS 证书校验?" "0"; if ($b -eq '1') { $val = 'true' } else { $val = 'false' } }
        '9' { $field = 'sni'; $val = "$(Read-Menu '    TLS SNI(留空=清除)')".Trim() }
        default { return }
    }
    $out = Invoke-Core @('wadmin','proxy-edit',$idx,$field,$val)
    $msg = (@($out | ForEach-Object { "$_".Trim() } | Where-Object { $_ }) -join ' ')
    if ($Script:LastNodeExit -eq 0) { Write-Ok "$(if ($msg) { $msg } else { '已更新代理' })" }
    else { Write-WarnMsg "修改失败: $(if ($msg) { $msg } else { '未知错误' })" }
    Start-Sleep -Seconds 1
}

function Remove-Proxy {
    Show-WizHeader
    Write-Host "    ---- 删除代理 ----"
    Show-ProxyList
    $idx = "$(Read-Menu '    要删除的代理序号(留空取消)')".Trim()
    if (-not $idx) { Write-Host "    已取消"; Start-Sleep -Seconds 1; return }
    $a = Read-Menu "    确认删除第 $idx 个代理? 不可恢复 (y/N)"
    if ($a -notmatch '^[Yy]') { Write-Host "    已取消"; Start-Sleep -Seconds 1; return }
    $out = Invoke-Core @('wadmin','proxy-del',$idx)
    $msg = (@($out | ForEach-Object { "$_".Trim() } | Where-Object { $_ }) -join ' ')
    if ($Script:LastNodeExit -eq 0) { Write-Ok "已删除代理: $(if ($msg) { $msg } else { "第 $idx 个" })" }
    else { Write-WarnMsg "删除失败: $(if ($msg) { $msg } else { '未知错误' })" }
    Start-Sleep -Seconds 1
}

function Clear-ProxyPool {
    Show-WizHeader
    Write-Host "    ---- 清空代理池 ----"
    $a = Read-Menu "    确认清空全部代理? 不可恢复(清空后为直连单出口) (y/N)"
    if ($a -notmatch '^[Yy]') { Write-Host "    已取消"; Start-Sleep -Seconds 1; return }
    $out = Invoke-Core @('wadmin','proxy-clear')
    $msg = (@($out | ForEach-Object { "$_".Trim() } | Where-Object { $_ }) -join ' ')
    if ($Script:LastNodeExit -eq 0) { Write-Ok "$(if ($msg) { $msg } else { '已清空代理池' })" }
    else { Write-WarnMsg "清空失败: $(if ($msg) { $msg } else { '未知错误' })" }
    Start-Sleep -Seconds 1
}

function Invoke-ProxyTest {
    Show-WizHeader
    Write-Host "    ---- 代理体检与出口 IP ----"
    Write-Host "      逐代理测试 HTTPS 隧道连通、延迟与出口 IP（用于速度优先排序；不打印凭据/换IP地址）。"
    Write-Host ""
    & $Script:NodeExe 'core.js' 'proxy-test'
    $rc = $LASTEXITCODE
    if ($rc -ne 0) { Write-WarnMsg "有代理不通或全部不可用(退出码 $rc)，请检查代理 URL/网络/超时设置" }
    else { Write-Ok "代理体检完成" }
    Pause-Wiz
}

function Edit-ProxyPoolSettings {
    Show-WizHeader
    Write-Host "    ---- 代理池与调度设置 ----"
    Write-Host "      钱包数量 = 有效代理数 × 每代理钱包数(默认1)，储备钱包另计；延迟越低越优先调度，"
    Write-Host "      同地域可绑定对应 RPC，达到容量后按策略排队/拒绝，避免把单代理打爆或触发风控。"
    Write-Host "      （逐项修改，每项都有提示。修改后 [0] 返回代理管理）"
    $Script:WizProxyCapacityC = Ask-Int "每代理安全容量 C (1~100，每个时间窗最多同时承载几个钱包)" $Script:WizProxyCapacityC 1 100
    $Script:WizProxyWindowMs = Ask-Int "容量统计时间窗毫秒 (1000~86400000，默认600000=10分钟)" $Script:WizProxyWindowMs 1000 86400000
    $Script:WizProxyCooldownMs = Ask-Int "普通冷却毫秒 (0~86400000，默认300000=5分钟)" $Script:WizProxyCooldownMs 0 86400000
    $Script:WizProxyBanCooldownMs = Ask-Int "代理被封冷却毫秒 (1000~86400000，默认3600000=1小时)" $Script:WizProxyBanCooldownMs 1000 86400000
    Write-Host "      严格模式: 开=没有可用代理时停止/等待，绝不回退直连；关=允许按下面规则处理(默认关)。"
    $Script:WizProxyStrict = Ask-Bool "开启严格代理模式(严禁直连)?" $Script:WizProxyStrict
    Write-Host "      回退直连: 开=代理全部不可用时退回本机直连(会暴露真实 IP，默认关，建议保持关)。"
    $Script:WizProxyFallbackDirect = Ask-Bool "允许代理全部不可用时回退直连?(不建议)" $Script:WizProxyFallbackDirect
    Write-Host "      健康检查: 定期探测代理连通与延迟，用于速度优先调度(默认开)。"
    $Script:WizProxyHealthcheck = Ask-Bool "开启代理健康检查?" $Script:WizProxyHealthcheck
    $Script:WizProxyHealthTimeoutMs = Ask-Int "代理健康检查超时毫秒 (500~60000)" $Script:WizProxyHealthTimeoutMs 500 60000
    Write-Host "      封禁归因: 多钱包共用同一代理时，若达到阈值则整段代理进入封禁冷却(默认开)。"
    $Script:WizProxyAttribution = Ask-Bool "开启 IP/代理封禁归因?" $Script:WizProxyAttribution
    $Script:WizProxyBanMinWallets = Ask-Int "同一代理至少几个钱包异常才判代理被封 (2~100)" $Script:WizProxyBanMinWallets 2 100
    $Script:WizProxyWalletBanProxies = Ask-Int "同一钱包在几个代理异常才判钱包被封 (2~100)" $Script:WizProxyWalletBanProxies 2 100
    $Script:WizProxyAttributionWindowMs = Ask-Int "封禁归因统计窗口毫秒 (1000~86400000)" $Script:WizProxyAttributionWindowMs 1000 86400000
    $bf = (Ask-Str "代理绑定记录文件(相对脚本目录，默认 proxy-bindings.json)" $Script:WizProxyBindingsFile) -replace '\s',''
    if (-not $bf -or $bf -match '\.\.' -or $bf -match '^[/\\]' -or $bf -match '\\') { Write-WarnMsg "文件名无效，保持原值" }
    else { $Script:WizProxyBindingsFile = $bf }
    Write-Host "      容量策略: warn=只告警继续(默认) / throttle=放慢排队 / block=拒绝新绑定。"
    $v = Read-Menu "    容量策略 [1=warn 2=throttle 3=block，回车保持]"
    switch ($v.Trim()) {
        '1' { $Script:WizCapacityPolicy = 'warn' }
        'warn' { $Script:WizCapacityPolicy = 'warn' }
        '2' { $Script:WizCapacityPolicy = 'throttle' }
        'throttle' { $Script:WizCapacityPolicy = 'throttle' }
        '3' { $Script:WizCapacityPolicy = 'block' }
        'block' { $Script:WizCapacityPolicy = 'block' }
        '' { }
        default { Write-WarnMsg "无效选择，保持原值" }
    }
    Write-Host "      容量风险确认: 设为开表示你已了解每代理容量上限与平台风控限制。"
    $Script:WizCapacityAck = Ask-Bool "确认已了解容量/风控风险?" $Script:WizCapacityAck
    Write-Ok "代理池设置已更新(尚未保存)"; Start-Sleep -Seconds 1
}

function Edit-IpRotate {
    Show-WizHeader
    Write-Host "    ---- 换 IP 设置（IP 被封立即换） ----"
    Write-Host "      检测到 IP/出口被封(HTTP 403/429/451 或出口 IP 变化)时立即换 IP："
    Write-Host "      1) 同代理换 IP: 调用代理的 rotateUrl；2) 切换到其他可用代理；3) 执行 VPN 重拨命令；"
    Write-Host "      4) 都不可用则停用该出口并提示。钱包被封同样会触发换 IP/切换出口。"
    $Script:WizIpRotateEnabled = Ask-Bool "开启自动换 IP?" $Script:WizIpRotateEnabled
    Write-Host "      模式: 1 auto=自动按 同代理换IP→切换代理→VPN 顺序 / 2 same=只用同代理换IP / 3 switch=只切换其他代理 / 4 vpn=只执行 VPN 命令"
    $v = Read-Menu "    换 IP 模式 [1/2/3/4，回车保持]"
    switch ($v.Trim()) {
        '1' { $Script:WizIpRotateMode = 'auto' }
        'auto' { $Script:WizIpRotateMode = 'auto' }
        '2' { $Script:WizIpRotateMode = 'same' }
        'same' { $Script:WizIpRotateMode = 'same' }
        '3' { $Script:WizIpRotateMode = 'switch' }
        'switch' { $Script:WizIpRotateMode = 'switch' }
        '4' { $Script:WizIpRotateMode = 'vpn' }
        'vpn' { $Script:WizIpRotateMode = 'vpn' }
        '' { }
        default { Write-WarnMsg "无效选择，保持原值" }
    }
    $u = (Ask-Str "出口 IP 检测 URL" $Script:WizIpRotateCheckUrl) -replace '\s',''
    if ($u -match '^https?://') { $Script:WizIpRotateCheckUrl = $u } else { Write-WarnMsg "URL 需以 http:// 或 https:// 开头，保持原值" }
    $Script:WizIpRotateTimeoutMs = Ask-Int "IP 检测/换 IP 超时毫秒 (500~60000)" $Script:WizIpRotateTimeoutMs 500 60000
    $Script:WizIpRotateDelayMs = Ask-Int "换 IP 后等待毫秒 (0~60000)" $Script:WizIpRotateDelayMs 0 60000
    $Script:WizIpRotateMinIntervalMs = Ask-Int "两次换 IP 最小间隔毫秒 (0~3600000)" $Script:WizIpRotateMinIntervalMs 0 3600000
    $Script:WizIpRotateMaxAttempts = Ask-Int "单次封禁最大换 IP 尝试次数 (1~10)" $Script:WizIpRotateMaxAttempts 1 10
    $Script:WizIpRotateVerify = Ask-Bool "换 IP 后校验出口 IP 确实变化(推荐开)?" $Script:WizIpRotateVerify
    Write-Host "      VPN 重拨命令: 例如路由器/系统 VPN 的断开重连命令；留空=未配置。当前: $(Get-VpnText)"
    Write-Host "      命令可能含密码，输入不显示；留空=保持，输入 - =清除。"
    $vpn = "$(Read-SecretMenu '    VPN 重拨命令 (输入不显示): ')".Trim()
    if ($vpn -eq '-') { $Script:WizVpnRotateCommand = '' }
    elseif ($vpn) { $Script:WizVpnRotateCommand = $vpn }
    $Script:WizVpnRotateTimeoutMs = Ask-Int "VPN 重拨命令超时毫秒 (1000~600000)" $Script:WizVpnRotateTimeoutMs 1000 600000
    Write-Ok "换 IP 设置已更新(尚未保存)"; Start-Sleep -Seconds 1
}

function Edit-RpcRegionMap {
    Show-WizHeader
    Write-Host "    ---- RPC 地域映射（RPC 与代理配合提速） ----"
    Write-Host "      把离代理地域近的 RPC 节点标上地域，调度时同地域代理优先走对应 RPC，降低延迟。"
    Write-Host "      格式: URL=region，多个用英文逗号分隔；例: https://bsc-dataseed.binance.org=jp,https://rpc.ankr.com/bsc=us"
    Write-Host "      当前: $(Get-RpcMapText)"
    Write-Host "      留空=保持不变；输入 - =清空映射（所有 RPC 按实测延迟自动排序）。"
    $v = "$(Read-Menu '    RPC 地域映射')".Trim()
    if (-not $v) { Write-Host "    已保持"; Start-Sleep -Seconds 1; return }
    if ($v -eq '-') { $Script:WizRpcRegionMap = '{}'; Write-Ok "已清空 RPC 地域映射(尚未保存)"; Start-Sleep -Seconds 1; return }
    $map = [ordered]@{}; $ok = $true
    foreach ($part in ($v -split ',')) {
        $s = "$part".Trim(); if (-not $s) { continue }
        $i = $s.IndexOf('=')
        if ($i -le 0) { $ok = $false; break }
        $u = $s.Substring(0, $i).Trim(); $r = $s.Substring($i + 1).Trim().ToLowerInvariant()
        if ($u -notmatch '^https?://\S+$' -or $r -notmatch '^[a-z0-9_-]{1,20}$') { $ok = $false; break }
        $map[$u] = $r
    }
    if (-not $ok -or $map.Count -eq 0) { Write-WarnMsg "格式错误：每个条目需为 http(s)://RPC=region，用英文逗号分隔"; Start-Sleep -Seconds 1; return }
    try { $Script:WizRpcRegionMap = ($map | ConvertTo-Json -Compress) } catch { Write-WarnMsg "映射序列化失败，保持原值"; Start-Sleep -Seconds 1; return }
    Write-Ok "已更新 RPC 地域映射(尚未保存)"; Start-Sleep -Seconds 1
}

function Show-MenuProxy {
    while ($true) {
        Show-WizHeader
        Write-Host "    ---- 代理管理 ----"
        Write-Host "      有效代理: $(Get-ProxyCount) 个 · 换IP: $(Get-IpRotateText)"
        Write-Host "      [1] 查看代理列表     显示类型/地域/绑定RPC/同代理换IP/超时（凭据隐藏）"
        Write-Host "      [2] 添加代理         引导填写 URL、类型、地域、RPC、换IP接口等"
        Write-Host "      [3] 编辑代理         按序号修改单个代理字段"
        Write-Host "      [4] 删除代理         按序号删除"
        Write-Host "      [5] 清空代理池"
        Write-Host "      [6] 代理体检与出口IP 测试连通/延迟/出口IP，结果用于速度优先调度"
        Write-Host "      [7] 代理池设置       $(Get-ProxyPoolSettingsText)"
        Write-Host "      [8] 换 IP 设置       $(Get-IpRotateText)"
        Write-Host "      [9] RPC 地域映射     $(Get-RpcMapText)"
        Write-Host "      [0] 返回"
        $ch = Read-Menu "    请选择"
        switch ($ch) {
            '1' { Show-WizHeader; Write-Host "    ---- 代理列表 ----"; Show-ProxyList; Pause-Wiz }
            '2' { Add-Proxy }
            '3' { Edit-Proxy }
            '4' { Remove-Proxy }
            '5' { Clear-ProxyPool }
            '6' { Invoke-ProxyTest }
            '7' { Edit-ProxyPoolSettings }
            '8' { Edit-IpRotate }
            '9' { Edit-RpcRegionMap }
            '0' { return }
        }
    }
}

# ---------------- v1.14.0 [12] 矿机与钱包守护 ----------------
function Edit-GuardSettings {
    Show-WizHeader
    Write-Host "    ---- 矿机与钱包守护设置 ----"
    Write-Host "      储备钱包: 自动生成并保持固定数量(默认1000)，暂不调用、不注资；在岗钱包被封/删除时按需启用并补足。"
    Write-Host "      每日限制: 达到官方每日限制(不仅是封号)也标记该钱包一天，次日 UTC+8 自动取消。"
    Write-Host "      安全删除: 仅删除【链上确认无矿机、无任何币、已无法参加游戏】的生成钱包；列表/储备/列表资金账户永不删除。"
    Write-Host "      隔日补转出: 当天未转出的钱包次日空闲时补转出，与转入互斥，避免转入后又立刻被转走。"
    $Script:WizWalletDailyLimitMark = Ask-Bool "达到官方每日限制时标记钱包(次日自动取消)?" $Script:WizWalletDailyLimitMark
    $Script:WizWalletDailyLimitTtlMs = Ask-Int "每日限制标记最长有效毫秒 (0=到当天 UTC+8 24:00；最大86400000)" $Script:WizWalletDailyLimitTtlMs 0 86400000
    $Script:WizWalletReserveCount = Ask-Int "储备钱包数量 (0~5000，默认1000；只储备不调用)" $Script:WizWalletReserveCount 0 5000
    $Script:WizWalletReserveRefill = Ask-Bool "储备被消耗后自动补足保持稳定?" $Script:WizWalletReserveRefill
    $Script:WizWalletAutoDelete = Ask-Bool "自动安全清理不可用钱包?" $Script:WizWalletAutoDelete
    $Script:WizWalletCleanupMs = Ask-Int "安全清理周期毫秒 (5000~86400000)" $Script:WizWalletCleanupMs 5000 86400000
    $Script:WizWalletCleanupInitialDelayMs = Ask-Int "启动后首次安全清理延迟毫秒 (0~86400000)" $Script:WizWalletCleanupInitialDelayMs 0 86400000
    $Script:WizSweepIdleRetry = Ask-Bool "隔日未转出在空闲时自动补转出?" $Script:WizSweepIdleRetry
    $Script:WizSweepRetryMs = Ask-Int "补转出重试间隔毫秒 (1000~3600000)" $Script:WizSweepRetryMs 1000 3600000
    $Script:WizTransferBusyTimeoutMs = Ask-Int "转入/转出互斥等待超时毫秒 (5000~3600000)" $Script:WizTransferBusyTimeoutMs 5000 3600000
    $Script:WizMinerTrack = Ask-Bool "开启矿机扫描与保护(子母币矿机都扫描，保护期内严禁删号)?" $Script:WizMinerTrack
    $Script:WizMinerScanMs = Ask-Int "自动矿机扫描间隔毫秒 (10000~86400000)" $Script:WizMinerScanMs 10000 86400000
    $Script:WizMinerScanConcurrency = Ask-Int "矿机扫描并发数 (1~32)" $Script:WizMinerScanConcurrency 1 32
    $Script:WizMinerReleaseDays = Ask-Int "矿机释放保护天数 (1~365，默认100)" $Script:WizMinerReleaseDays 1 365
    $Script:WizMinerWithdrawSlippageBps = Ask-Int "撤仓最小成交滑点容忍 bps (0~5000，默认200=2%)" $Script:WizMinerWithdrawSlippageBps 0 5000
    Write-Ok "矿机与钱包守护设置已更新(尚未保存)"; Start-Sleep -Seconds 1
}

function Invoke-MinersScan {
    Show-WizHeader
    Write-Host "    ---- 扫描全部游戏钱包矿机 ----"
    Write-Host "      同时检查 V9 母币与 FStar 子币的矿机仓位/游戏锁仓/旧版矿机，并写入保护期(结束前严禁删除)。"
    Write-Host ""
    & $Script:NodeExe 'core.js' 'miners' 'scan'
    $rc = $LASTEXITCODE
    if ($rc -ne 0) { Write-WarnMsg "矿机扫描失败(退出码 $rc)" } else { Write-Ok "矿机扫描完成" }
    Pause-Wiz
}

function Invoke-MinersSelect {
    param([string]$Action)
    Show-WizHeader
    if ($Action -eq 'withdraw') {
        Write-Host "    ---- 选择账号提前撤仓 ----"
        Write-Host "      提前撤回所选游戏钱包的矿机仓位（V9/FStar 母币子币矿机/游戏锁仓/旧版矿机）。"
        Write-Host "      撤仓后链上仓位关闭；在矿机释放期结束前该账号仍受保护、严禁删除。"
        Write-Host "      列表账号/资金账户只出资、不参与，不会出现在可选列表里。"
    } else {
        Write-Host "    ---- 选择账号转出 ----"
        Write-Host "      将所选游戏钱包的可用资产转回各自的列表账户(先代币后 BNB，预留 gas)。"
        Write-Host "      转出规则与每日归集一致，且与转入互斥；列表/资金账户永不被转出。"
    }
    Write-Host "      可多选（如 1,3）、全选（all）或留空取消。"
    Write-Host ""
    $listOut = & $Script:NodeExe 'core.js' 'miners' 'list'
    foreach ($l in $listOut) { Write-Host "$l" }
    if ($LASTEXITCODE -ne 0) { Write-WarnMsg "读取账号列表失败"; Start-Sleep -Seconds 2; return }
    Write-Host ""
    $sel = "$(Read-Menu '    请选择账号编号 (如 1,3 或 all；留空取消)')".Trim() -replace '\s',''
    if (-not $sel) { Write-Host "    已取消"; Start-Sleep -Seconds 1; return }
    if ($sel -notmatch '^(all|\*|[0-9]+(,[0-9]+)*)$') { Write-WarnMsg "选择格式无效(例: 1,3 或 all)"; Start-Sleep -Seconds 1; return }
    $margs = @('miners', $Action, '--select', $sel)
    if ($Action -eq 'withdraw') {
        $dry = Ask-Bool "只演练不发送交易(dry-run)?" "0"
        if ($dry -eq '1') { $margs += '--dry-run'; $ok = Ask-Bool "确认执行撤仓演练(不发交易)?" "1" }
        else { $ok = Ask-Bool "确认对所选账号真实发送提前撤仓交易? 不可撤销" "0" }
    } else {
        $ok = Ask-Bool "确认对所选账号执行转出交易? 请先确认没有正在进行的转入" "0"
    }
    if ($ok -ne '1') { Write-Host "    已取消"; Start-Sleep -Seconds 1; return }
    Write-Host "    正在执行，请稍候..."
    $out = & $Script:NodeExe 'core.js' @margs 2>&1
    $rc = $LASTEXITCODE
    foreach ($l in $out) { Write-Host "$l" }
    if ($rc -ne 0) { Write-WarnMsg "执行未完全成功(退出码 $rc)，请查看上方日志" } else { Write-Ok "执行完成" }
    Pause-Wiz
}

function Invoke-CleanupWallets {
    Show-WizHeader
    Write-Host "    ---- 安全清理不可用生成钱包 ----"
    Write-Host "      每个钱包删除前都会链上核实: 无任何矿机仓位(子母币+旧矿机/游戏锁仓)、无任何代币/BNB 余额、"
    Write-Host "      且已无法参加游戏(隔离/受限/失效)；列表资金账户、储备账号、矿机保护期内账号永不删除。"
    Write-Host "      写入日志 alerts.jsonl 留痕。先执行预览(--dry-run)，不会删除任何账号。"
    Write-Host ""
    & $Script:NodeExe 'core.js' 'cleanup' '--dry-run'
    $rc = $LASTEXITCODE
    if ($rc -ne 0) { Write-WarnMsg "预览失败(退出码 $rc)"; Pause-Wiz; return }
    $ok = Ask-Bool "确认执行真实安全清理?(只删除链上核实通过的不可用钱包)" "0"
    if ($ok -ne '1') { Write-Host "    已取消（未删除任何账号）"; Start-Sleep -Seconds 1; return }
    Write-Host "    正在执行安全清理..."
    & $Script:NodeExe 'core.js' 'cleanup'
    $rc = $LASTEXITCODE
    if ($rc -ne 0) { Write-WarnMsg "安全清理未完全成功(退出码 $rc)，请查看上方日志" } else { Write-Ok "安全清理完成" }
    Pause-Wiz
}

function Show-MenuMiners {
    while ($true) {
        Show-WizHeader
        Write-Host "    ---- 矿机与钱包守护 ----"
        Write-Host "      当前: $(Get-GuardText)"
        Write-Host "      说明: 游戏钱包入场；子母币矿机都会扫描，有矿机/保护期内账号严禁删除；可提前撤仓或按账号转出。"
        Write-Host "      [1] 扫描全部游戏钱包矿机   (V9 母币 + FStar 子币，写入保护期)"
        Write-Host "      [2] 选择账号提前撤仓       (可多选/全选，可选择先演练)"
        Write-Host "      [3] 选择账号转出资金       (转回列表账户；与转入互斥)"
        Write-Host "      [4] 安全清理不可用生成钱包 (先预览；链上无矿机/无币/不可参加才删)"
        Write-Host "      [5] 矿机与钱包守护设置     (储备/每日限制/安全删除/补转出/矿机保护)"
        Write-Host "      [0] 返回"
        $ch = Read-Menu "    请选择"
        switch ($ch) {
            '1' { Invoke-MinersScan }
            '2' { Invoke-MinersSelect 'withdraw' }
            '3' { Invoke-MinersSelect 'sweep' }
            '4' { Invoke-CleanupWallets }
            '5' { Edit-GuardSettings }
            '0' { return }
        }
    }
}

function Reset-Defaults {
    Show-WizHeader
    $a = Read-Menu "    恢复全部设置为默认值? (账号与 Token 不受影响) (y/N)"
    if ($a -match '^[Yy]') {
        $Script:WizRooms = '0,1,2,3'; $Script:WizMin = '0'; $Script:WizMax = '220'; $Script:WizDelay = '0'
        $Script:WizGasMode = 'fixed'; $Script:WizGasFixed = '0.05'; $Script:WizGasMax = '10'; $Script:WizGasMult = '1.25'
        $Script:WizClaim = '20'; $Script:WizBnb = '0.005'
        $Script:WizMiner = '0'; $Script:WizMinerUsd = '100'; $Script:WizMinerMode = 'old'; $Script:WizClaimWin = '1'
        $Script:WizFlex = '0'
        $Script:WizBuyOn = '0'; $Script:WizBuyMaxPrice = ''; $Script:WizBuyMaxTotal = ''
        $Script:WizSellOn = '0'; $Script:WizSellMode = 'fixed'; $Script:WizSellPrice = ''; $Script:WizSellAmount = ''
        $Script:WizApproveMode = 'infinite'; $Script:WizApproveRounds = '1'; $Script:WizApproveUsd = ''; $Script:WizFstarWebRounds = '10'
        $Script:WizWebSync = '0'; $Script:WizWebFunds = '0'
        $Script:WizDailyLimitOn = '0'; $Script:WizDailyLimit = '0'
        $Script:WizFstarDailyLimitOn = '0'; $Script:WizFstarDailyEntryLimit = '0'
        $Script:WizBrowserAuto = '1'; $Script:WizBrowserAutoInstall = '1'; $Script:WizBrowserHeadless = '1'
        $Script:WizBrowserPath = ''; $Script:WizBrowserProxy = ''; $Script:WizBrowserEnvVary = '1'; $Script:WizBrowserStaggerMs = '1200'
        $Script:WizExtensionMode = 'auto'; $Script:WizExtensionDir = ''
        $Script:WizCaptchaAuto = '1'; $Script:WizCaptchaMaxAttempts = '3'; $Script:WizCaptchaPauseMs = '300000'
        $Script:WizFstarEnabled = '1'; $Script:WizFstarRooms = '0,1,2'
        $Script:WizGameUrl = ''; $Script:WizSiteDiscovery = '1'
        $Script:WizProxyCapacityC = '6'; $Script:WizProxyWindowMs = '600000'; $Script:WizProxyCooldownMs = '300000'; $Script:WizProxyBanCooldownMs = '3600000'
        $Script:WizProxyStrict = '0'; $Script:WizProxyFallbackDirect = '0'; $Script:WizProxyHealthcheck = '1'; $Script:WizProxyHealthTimeoutMs = '8000'
        $Script:WizProxyAttribution = '1'; $Script:WizProxyBanMinWallets = '2'; $Script:WizProxyWalletBanProxies = '2'; $Script:WizProxyAttributionWindowMs = '900000'
        $Script:WizProxyBindingsFile = 'proxy-bindings.json'; $Script:WizCapacityPolicy = 'warn'; $Script:WizCapacityAck = '0'; $Script:WizRpcRegionMap = '{}'
        $Script:WizIpRotateEnabled = '1'; $Script:WizIpRotateMode = 'auto'; $Script:WizIpRotateCheckUrl = 'https://api.ipify.org?format=json'
        $Script:WizIpRotateTimeoutMs = '8000'; $Script:WizIpRotateDelayMs = '1500'; $Script:WizIpRotateMinIntervalMs = '30000'; $Script:WizIpRotateMaxAttempts = '2'; $Script:WizIpRotateVerify = '1'
        $Script:WizVpnRotateCommand = ''; $Script:WizVpnRotateTimeoutMs = '30000'
        $Script:WizWalletDailyLimitMark = '1'; $Script:WizWalletDailyLimitTtlMs = '0'; $Script:WizWalletReserveCount = '1000'; $Script:WizWalletReserveRefill = '1'
        $Script:WizWalletAutoDelete = '1'; $Script:WizWalletCleanupMs = '600000'; $Script:WizWalletCleanupInitialDelayMs = '60000'
        $Script:WizSweepIdleRetry = '1'; $Script:WizSweepRetryMs = '60000'; $Script:WizTransferBusyTimeoutMs = '120000'
        $Script:WizMinerTrack = '1'; $Script:WizMinerScanMs = '900000'; $Script:WizMinerScanConcurrency = '4'; $Script:WizMinerReleaseDays = '100'; $Script:WizMinerWithdrawSlippageBps = '200'
        $Script:WizTokenAction = 'keep'; $Script:WizUpdateToken = ''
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
    $env:WIZ_FSTAR_WEB_ROUNDS = $Script:WizFstarWebRounds
    $env:WIZ_AUTO_UPDATE = $Script:WizAutoUpdate
    $env:WIZ_WEB_SYNC = $Script:WizWebSync
    $env:WIZ_DAILY_LIMIT_ON = $Script:WizDailyLimitOn
    $env:WIZ_DAILY_LIMIT = $Script:WizDailyLimit
    $env:WIZ_FSTAR_DAILY_LIMIT_ON = $Script:WizFstarDailyLimitOn
    $env:WIZ_FSTAR_DAILY_ENTRY_LIMIT = $Script:WizFstarDailyEntryLimit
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
    $env:WIZ_CAPTCHA_AUTO = $Script:WizCaptchaAuto
    $env:WIZ_CAPTCHA_MAX_ATTEMPTS = $Script:WizCaptchaMaxAttempts
    $env:WIZ_CAPTCHA_PAUSE_MS = $Script:WizCaptchaPauseMs
    $env:WIZ_FSTAR_ENABLED = $Script:WizFstarEnabled
    $env:WIZ_FSTAR_ROOMS = $Script:WizFstarRooms
    $env:WIZ_GAME_URL = $Script:WizGameUrl
    $env:WIZ_SITE_DISCOVERY = $Script:WizSiteDiscovery
    $env:WIZ_PROXY_CAPACITY_C = $Script:WizProxyCapacityC
    $env:WIZ_PROXY_WINDOW_MS = $Script:WizProxyWindowMs
    $env:WIZ_PROXY_COOLDOWN_MS = $Script:WizProxyCooldownMs
    $env:WIZ_PROXY_BAN_COOLDOWN_MS = $Script:WizProxyBanCooldownMs
    $env:WIZ_PROXY_STRICT = $Script:WizProxyStrict
    $env:WIZ_PROXY_FALLBACK_DIRECT = $Script:WizProxyFallbackDirect
    $env:WIZ_PROXY_HEALTHCHECK = $Script:WizProxyHealthcheck
    $env:WIZ_PROXY_HEALTH_TIMEOUT_MS = $Script:WizProxyHealthTimeoutMs
    $env:WIZ_PROXY_ATTRIBUTION = $Script:WizProxyAttribution
    $env:WIZ_PROXY_BAN_MIN_WALLETS = $Script:WizProxyBanMinWallets
    $env:WIZ_PROXY_WALLET_BAN_PROXIES = $Script:WizProxyWalletBanProxies
    $env:WIZ_PROXY_ATTRIBUTION_WINDOW_MS = $Script:WizProxyAttributionWindowMs
    $env:WIZ_PROXY_BINDINGS_FILE = $Script:WizProxyBindingsFile
    $env:WIZ_CAPACITY_POLICY = $Script:WizCapacityPolicy
    $env:WIZ_CAPACITY_ACK = $Script:WizCapacityAck
    $env:WIZ_RPC_REGION_MAP = $Script:WizRpcRegionMap
    $env:WIZ_IP_ROTATE_ENABLED = $Script:WizIpRotateEnabled
    $env:WIZ_IP_ROTATE_MODE = $Script:WizIpRotateMode
    $env:WIZ_IP_ROTATE_CHECK_URL = $Script:WizIpRotateCheckUrl
    $env:WIZ_IP_ROTATE_TIMEOUT_MS = $Script:WizIpRotateTimeoutMs
    $env:WIZ_IP_ROTATE_DELAY_MS = $Script:WizIpRotateDelayMs
    $env:WIZ_IP_ROTATE_MIN_INTERVAL_MS = $Script:WizIpRotateMinIntervalMs
    $env:WIZ_IP_ROTATE_MAX_ATTEMPTS = $Script:WizIpRotateMaxAttempts
    $env:WIZ_IP_ROTATE_VERIFY = $Script:WizIpRotateVerify
    $env:WIZ_VPN_ROTATE_COMMAND = $Script:WizVpnRotateCommand
    $env:WIZ_VPN_ROTATE_TIMEOUT_MS = $Script:WizVpnRotateTimeoutMs
    $env:WIZ_WALLET_DAILY_LIMIT_MARK = $Script:WizWalletDailyLimitMark
    $env:WIZ_WALLET_DAILY_LIMIT_TTL_MS = $Script:WizWalletDailyLimitTtlMs
    $env:WIZ_WALLET_RESERVE_COUNT = $Script:WizWalletReserveCount
    $env:WIZ_WALLET_RESERVE_REFILL = $Script:WizWalletReserveRefill
    $env:WIZ_WALLET_AUTO_DELETE = $Script:WizWalletAutoDelete
    $env:WIZ_WALLET_CLEANUP_MS = $Script:WizWalletCleanupMs
    $env:WIZ_WALLET_CLEANUP_INITIAL_DELAY_MS = $Script:WizWalletCleanupInitialDelayMs
    $env:WIZ_SWEEP_IDLE_RETRY = $Script:WizSweepIdleRetry
    $env:WIZ_SWEEP_RETRY_MS = $Script:WizSweepRetryMs
    $env:WIZ_TRANSFER_BUSY_TIMEOUT_MS = $Script:WizTransferBusyTimeoutMs
    $env:WIZ_MINER_TRACK = $Script:WizMinerTrack
    $env:WIZ_MINER_SCAN_MS = $Script:WizMinerScanMs
    $env:WIZ_MINER_SCAN_CONCURRENCY = $Script:WizMinerScanConcurrency
    $env:WIZ_MINER_RELEASE_DAYS = $Script:WizMinerReleaseDays
    $env:WIZ_MINER_WITHDRAW_SLIPPAGE_BPS = $Script:WizMinerWithdrawSlippageBps

    $code = @'
const fs=require("fs");
let c={};
try{c=JSON.parse(fs.readFileSync("config.json","utf8").replace(/^\uFEFF/,""))}catch(e){}
if(!c||typeof c!=="object"||Array.isArray(c))c={};
const e=process.env;
const wizInt=(v,d,lo,hi)=>{const n=Math.floor(Number(v));if(!Number.isFinite(n))return d;if(n<lo)return lo;if(n>hi)return hi;return n;};
c.ROOMS=String(e.WIZ_ROOMS||"0,1,2,3").split(",").map(s=>Number(s.trim())).filter(n=>!isNaN(n));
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
// v1.7.1: 自动更新开关与 token 解绑 —— 公开仓库没有 token 也照样能检查更新
c.AUTO_UPDATE=String(e.WIZ_AUTO_UPDATE)==="1";
c.WEB_AUTO_SYNC=String(e.WIZ_WEB_SYNC)==="1";
c.WEB_SYNC_ALLOW_FUNDS_KEYS=String(e.WIZ_WEB_FUNDS)==="1";
// FTS 自动买卖: 开关默认关；阈值只在用户填了才写入(不设默认值)
c.TRADE_BUY_ENABLED=String(e.WIZ_BUY_ON)==="1";
if(String(e.WIZ_BUY_MAX_PRICE||"").trim()!=="")c.TRADE_BUY_MAX_PRICE=Number(e.WIZ_BUY_MAX_PRICE);else delete c.TRADE_BUY_MAX_PRICE;
if(String(e.WIZ_BUY_MAX_TOTAL||"").trim()!=="")c.TRADE_BUY_MAX_TOTAL=Number(e.WIZ_BUY_MAX_TOTAL);else delete c.TRADE_BUY_MAX_TOTAL;
c.TRADE_SELL_ENABLED=String(e.WIZ_SELL_ON)==="1";
c.TRADE_SELL_MODE=String(e.WIZ_SELL_MODE||"fixed");
if(String(e.WIZ_SELL_PRICE||"").trim()!=="")c.TRADE_SELL_PRICE=Number(e.WIZ_SELL_PRICE);else delete c.TRADE_SELL_PRICE;
if(String(e.WIZ_SELL_AMOUNT||"").trim()!=="")c.TRADE_SELL_AMOUNT=Number(e.WIZ_SELL_AMOUNT);else delete c.TRADE_SELL_AMOUNT;
// 授权额度 v1.11.0: infinite(默认, 有无限给无限) / webpage(跟随官网) / rounds / usd(旧版有限额度)
const am=["infinite","webpage","rounds","usd"].indexOf(String(e.WIZ_APPROVE_MODE||"").toLowerCase())>=0?String(e.WIZ_APPROVE_MODE).toLowerCase():"infinite";
c.APPROVE_MODE=am;
c.FSTAR_APPROVE_WEB_ROUNDS=wizInt(e.WIZ_FSTAR_WEB_ROUNDS,10,1,100);
if(am==="rounds"){c.APPROVE_ROUNDS=wizInt(e.WIZ_APPROVE_ROUNDS,1,1,100);delete c.APPROVE_USD;}
else if(am==="usd"){
  const u=Number(String(e.WIZ_APPROVE_USD||"1").trim()||1);
  c.APPROVE_USD=(Number.isFinite(u)&&u>0&&u<1e21)?u:1;delete c.APPROVE_ROUNDS;
}else{delete c.APPROVE_USD;delete c.APPROVE_ROUNDS;}
// 每日场次 v1.11.0: ENABLED=false 才是不限；ENABLED=true 时数值 0 合法(就是 0 场)
c.DAILY_ENTRY_LIMIT_ENABLED=String(e.WIZ_DAILY_LIMIT_ON)==="1";
c.DAILY_ENTRY_LIMIT=wizInt(e.WIZ_DAILY_LIMIT,0,0,1000000);
c.FSTAR_DAILY_ENTRY_LIMIT_ENABLED=String(e.WIZ_FSTAR_DAILY_LIMIT_ON)==="1";
c.FSTAR_DAILY_ENTRY_LIMIT=wizInt(e.WIZ_FSTAR_DAILY_ENTRY_LIMIT,0,0,1000000);
// 浏览器 / 扩展
c.BROWSER_AUTO=String(e.WIZ_BROWSER_AUTO)==="1";
c.BROWSER_AUTO_INSTALL=String(e.WIZ_BROWSER_AUTO_INSTALL)==="1";
c.BROWSER_HEADLESS=String(e.WIZ_BROWSER_HEADLESS)==="1";
c.BROWSER_PATH=String(e.WIZ_BROWSER_PATH||"").trim();
c.BROWSER_PROXY=String(e.WIZ_BROWSER_PROXY||"").trim();
c.BROWSER_ENV_VARY=String(e.WIZ_BROWSER_ENV_VARY)==="1";
c.BROWSER_STAGGER_MS=wizInt(e.WIZ_BROWSER_STAGGER_MS,1200,0,30000);
c.EXTENSION_MODE=["auto","on","off"].indexOf(String(e.WIZ_EXTENSION_MODE))>=0?String(e.WIZ_EXTENSION_MODE):"auto";
c.EXTENSION_DIR=String(e.WIZ_EXTENSION_DIR||"").trim();
// 验证码 v1.11.0: 只有一个开关 CAPTCHA_AUTO_SOLVE；清掉旧的手动/命令/外部字段
c.CAPTCHA_AUTO_SOLVE=String(e.WIZ_CAPTCHA_AUTO)==="1";
c.CAPTCHA_MAX_ATTEMPTS=wizInt(e.WIZ_CAPTCHA_MAX_ATTEMPTS,3,1,10);
c.CAPTCHA_PAUSE_MS=wizInt(e.WIZ_CAPTCHA_PAUSE_MS,300000,1000,Number.MAX_SAFE_INTEGER);
for(const k of ["CAPTCHA_MODE","CAPTCHA_COMMAND","CAPTCHA_EXTERNAL_URL","CAPTCHA_EXTERNAL_KEY_ENV","CAPTCHA_MANUAL_TIMEOUT_MS","CAPTCHA_API_KEY"])delete c[k];
// 网站 v1.11.0: 只存 GAME_URL(主域名或域名下任意网页)；市场页跟随同源；子母币合约/许可 API 启动时自动探测
const gameUrl=String(e.WIZ_GAME_URL||"").trim()||"https://fatris.fans/dapp/game";
c.GAME_URL=gameUrl;
let origin="https://fatris.fans";
try{origin=new URL(gameUrl).origin;}catch(x){}
c.MARKET_URL=origin==="https://fatris.fans"?"https://fatris.fans/dapp/market":origin+"/dapp/market";
c.SITE_DISCOVERY=String(e.WIZ_SITE_DISCOVERY)==="1";
// FStar 子币: 只保留开关/房间/每日上限；队列/API/门户由站点自动探测，清掉旧的手填字段
c.FSTAR_ENABLED=String(e.WIZ_FSTAR_ENABLED)==="1";
c.FSTAR_ROOMS=String(e.WIZ_FSTAR_ROOMS||"0,1,2").split(",").map(s=>Number(s.trim())).filter(n=>Number.isInteger(n)&&n>=0&&n<=5);
delete c.FSTAR_QUEUE_ADDR;delete c.FSTAR_API_BASE;delete c.FSTAR_GAME_URL;
// v1.14.0: 代理池 / 换 IP / 钱包守护 / 矿机 / 每日限制标记(不触碰 PROXY_POOL 本身)
const boolEnv=k=>String(e[k])==="1";
c.PROXY_CAPACITY_C=wizInt(e.WIZ_PROXY_CAPACITY_C,6,1,100);
c.PROXY_WINDOW_MS=wizInt(e.WIZ_PROXY_WINDOW_MS,600000,1000,86400000);
c.PROXY_COOLDOWN_MS=wizInt(e.WIZ_PROXY_COOLDOWN_MS,300000,0,86400000);
c.PROXY_BAN_COOLDOWN_MS=wizInt(e.WIZ_PROXY_BAN_COOLDOWN_MS,3600000,1000,86400000);
c.PROXY_STRICT=boolEnv("WIZ_PROXY_STRICT");
c.PROXY_FALLBACK_DIRECT=boolEnv("WIZ_PROXY_FALLBACK_DIRECT");
c.PROXY_HEALTHCHECK=boolEnv("WIZ_PROXY_HEALTHCHECK");
c.PROXY_HEALTH_TIMEOUT_MS=wizInt(e.WIZ_PROXY_HEALTH_TIMEOUT_MS,8000,500,60000);
c.PROXY_ATTRIBUTION=boolEnv("WIZ_PROXY_ATTRIBUTION");
c.PROXY_BAN_MIN_WALLETS=wizInt(e.WIZ_PROXY_BAN_MIN_WALLETS,2,2,100);
c.PROXY_WALLET_BAN_PROXIES=wizInt(e.WIZ_PROXY_WALLET_BAN_PROXIES,2,2,100);
c.PROXY_ATTRIBUTION_WINDOW_MS=wizInt(e.WIZ_PROXY_ATTRIBUTION_WINDOW_MS,900000,1000,86400000);
c.PROXY_BINDINGS_FILE=String(e.WIZ_PROXY_BINDINGS_FILE||"").trim()||"proxy-bindings.json";
const capPolicy=["warn","throttle","block"].indexOf(String(e.WIZ_CAPACITY_POLICY||"").toLowerCase())>=0?String(e.WIZ_CAPACITY_POLICY).toLowerCase():"warn";
c.CAPACITY_POLICY=capPolicy;
c.CAPACITY_ACK=boolEnv("WIZ_CAPACITY_ACK");
try{const m=JSON.parse(String(e.WIZ_RPC_REGION_MAP||"{}"));c.RPC_REGION_MAP=(m&&typeof m==="object"&&!Array.isArray(m))?m:{};}catch(x){c.RPC_REGION_MAP={};}
c.IP_ROTATE_ENABLED=boolEnv("WIZ_IP_ROTATE_ENABLED");
c.IP_ROTATE_MODE=["auto","same","switch","vpn"].indexOf(String(e.WIZ_IP_ROTATE_MODE||"").toLowerCase())>=0?String(e.WIZ_IP_ROTATE_MODE).toLowerCase():"auto";
c.IP_ROTATE_CHECK_URL=String(e.WIZ_IP_ROTATE_CHECK_URL||"").trim()||"https://api.ipify.org?format=json";
c.IP_ROTATE_TIMEOUT_MS=wizInt(e.WIZ_IP_ROTATE_TIMEOUT_MS,8000,500,60000);
c.IP_ROTATE_DELAY_MS=wizInt(e.WIZ_IP_ROTATE_DELAY_MS,1500,0,60000);
c.IP_ROTATE_MIN_INTERVAL_MS=wizInt(e.WIZ_IP_ROTATE_MIN_INTERVAL_MS,30000,0,3600000);
c.IP_ROTATE_MAX_ATTEMPTS=wizInt(e.WIZ_IP_ROTATE_MAX_ATTEMPTS,2,1,10);
c.IP_ROTATE_VERIFY=boolEnv("WIZ_IP_ROTATE_VERIFY");
c.VPN_ROTATE_COMMAND=String(e.WIZ_VPN_ROTATE_COMMAND||"").trim();
c.VPN_ROTATE_TIMEOUT_MS=wizInt(e.WIZ_VPN_ROTATE_TIMEOUT_MS,30000,1000,600000);
c.WALLET_DAILY_LIMIT_MARK=boolEnv("WIZ_WALLET_DAILY_LIMIT_MARK");
c.WALLET_DAILY_LIMIT_TTL_MS=wizInt(e.WIZ_WALLET_DAILY_LIMIT_TTL_MS,0,0,86400000);
c.WALLET_RESERVE_COUNT=wizInt(e.WIZ_WALLET_RESERVE_COUNT,1000,0,5000);
c.WALLET_RESERVE_REFILL=boolEnv("WIZ_WALLET_RESERVE_REFILL");
c.WALLET_AUTO_DELETE=boolEnv("WIZ_WALLET_AUTO_DELETE");
c.WALLET_CLEANUP_MS=wizInt(e.WIZ_WALLET_CLEANUP_MS,600000,5000,86400000);
c.WALLET_CLEANUP_INITIAL_DELAY_MS=wizInt(e.WIZ_WALLET_CLEANUP_INITIAL_DELAY_MS,60000,0,86400000);
c.SWEEP_IDLE_RETRY=boolEnv("WIZ_SWEEP_IDLE_RETRY");
c.SWEEP_RETRY_MS=wizInt(e.WIZ_SWEEP_RETRY_MS,60000,1000,3600000);
c.TRANSFER_BUSY_TIMEOUT_MS=wizInt(e.WIZ_TRANSFER_BUSY_TIMEOUT_MS,120000,5000,3600000);
c.MINER_TRACK=boolEnv("WIZ_MINER_TRACK");
c.MINER_SCAN_MS=wizInt(e.WIZ_MINER_SCAN_MS,900000,10000,86400000);
c.MINER_SCAN_CONCURRENCY=wizInt(e.WIZ_MINER_SCAN_CONCURRENCY,4,1,32);
c.MINER_RELEASE_DAYS=wizInt(e.WIZ_MINER_RELEASE_DAYS,100,1,365);
c.MINER_WITHDRAW_SLIPPAGE_BPS=wizInt(e.WIZ_MINER_WITHDRAW_SLIPPAGE_BPS,200,0,5000);
// Token 不写明文: 保存后经 wadmin set-update-token 用 secret.key 加密为 UPDATE_TOKEN_ENC
delete c.UPDATE_TOKEN;
const tmp="config.json.tmp";
fs.writeFileSync(tmp,JSON.stringify(c,null,2)+"\n");
try { fs.renameSync(tmp,"config.json"); } finally { if (fs.existsSync(tmp)) { try { fs.unlinkSync(tmp); } catch(e){} } }
'@
    $null = Invoke-NodeJs 'cfg-write' $code
    $rc = $Script:LastNodeExit
    foreach ($k in 'WIZ_ROOMS','WIZ_MIN','WIZ_MAX','WIZ_DELAY','WIZ_GAS_MODE','WIZ_GAS_FIXED','WIZ_GAS_MAX','WIZ_GAS_MULT','WIZ_CLAIM','WIZ_BNB','WIZ_MINER','WIZ_MINER_USD','WIZ_MINER_MODE','WIZ_CLAIM_WIN','WIZ_FLEX','WIZ_BUY_ON','WIZ_BUY_MAX_PRICE','WIZ_BUY_MAX_TOTAL','WIZ_SELL_ON','WIZ_SELL_MODE','WIZ_SELL_PRICE','WIZ_SELL_AMOUNT','WIZ_APPROVE_MODE','WIZ_APPROVE_ROUNDS','WIZ_APPROVE_USD','WIZ_FSTAR_WEB_ROUNDS','WIZ_AUTO_UPDATE','WIZ_WEB_SYNC','WIZ_WEB_FUNDS','WIZ_DAILY_LIMIT_ON','WIZ_DAILY_LIMIT','WIZ_FSTAR_DAILY_LIMIT_ON','WIZ_FSTAR_DAILY_ENTRY_LIMIT','WIZ_BROWSER_AUTO','WIZ_BROWSER_AUTO_INSTALL','WIZ_BROWSER_HEADLESS','WIZ_BROWSER_PATH','WIZ_BROWSER_PROXY','WIZ_BROWSER_ENV_VARY','WIZ_BROWSER_STAGGER_MS','WIZ_EXTENSION_MODE','WIZ_EXTENSION_DIR','WIZ_CAPTCHA_AUTO','WIZ_CAPTCHA_MAX_ATTEMPTS','WIZ_CAPTCHA_PAUSE_MS','WIZ_FSTAR_ENABLED','WIZ_FSTAR_ROOMS','WIZ_GAME_URL','WIZ_SITE_DISCOVERY','WIZ_PROXY_CAPACITY_C','WIZ_PROXY_WINDOW_MS','WIZ_PROXY_COOLDOWN_MS','WIZ_PROXY_BAN_COOLDOWN_MS','WIZ_PROXY_STRICT','WIZ_PROXY_FALLBACK_DIRECT','WIZ_PROXY_HEALTHCHECK','WIZ_PROXY_HEALTH_TIMEOUT_MS','WIZ_PROXY_ATTRIBUTION','WIZ_PROXY_BAN_MIN_WALLETS','WIZ_PROXY_WALLET_BAN_PROXIES','WIZ_PROXY_ATTRIBUTION_WINDOW_MS','WIZ_PROXY_BINDINGS_FILE','WIZ_CAPACITY_POLICY','WIZ_CAPACITY_ACK','WIZ_RPC_REGION_MAP','WIZ_IP_ROTATE_ENABLED','WIZ_IP_ROTATE_MODE','WIZ_IP_ROTATE_CHECK_URL','WIZ_IP_ROTATE_TIMEOUT_MS','WIZ_IP_ROTATE_DELAY_MS','WIZ_IP_ROTATE_MIN_INTERVAL_MS','WIZ_IP_ROTATE_MAX_ATTEMPTS','WIZ_IP_ROTATE_VERIFY','WIZ_VPN_ROTATE_COMMAND','WIZ_VPN_ROTATE_TIMEOUT_MS','WIZ_WALLET_DAILY_LIMIT_MARK','WIZ_WALLET_DAILY_LIMIT_TTL_MS','WIZ_WALLET_RESERVE_COUNT','WIZ_WALLET_RESERVE_REFILL','WIZ_WALLET_AUTO_DELETE','WIZ_WALLET_CLEANUP_MS','WIZ_WALLET_CLEANUP_INITIAL_DELAY_MS','WIZ_SWEEP_IDLE_RETRY','WIZ_SWEEP_RETRY_MS','WIZ_TRANSFER_BUSY_TIMEOUT_MS','WIZ_MINER_TRACK','WIZ_MINER_SCAN_MS','WIZ_MINER_SCAN_CONCURRENCY','WIZ_MINER_RELEASE_DAYS','WIZ_MINER_WITHDRAW_SLIPPAGE_BPS') {
        Remove-Item "Env:$k" -ErrorAction SilentlyContinue
    }
    if ($rc -ne 0) { Write-WarnMsg "写入 config.json 失败"; Start-Sleep -Seconds 1; return $false }
    # 注意: node 是写 .tmp 再 rename，Windows 上 rename 保留的是 tmp 的 ACL(目录继承)，
    # 所以每次重写都必须重新收紧一次，否则之前设的 ACL 就白做了
    Set-FileAcl 'config.json'

    # ---- Token 加密保存/清除 (经 wadmin；成功后清掉内存里的明文) ----
    if ($Script:WizTokenAction -eq 'set') {
        $tout = Invoke-Core @('wadmin','set-update-token') $Script:WizUpdateToken
        if ($Script:LastNodeExit -eq 0) {
            $Script:WizTokenConfigured = '1'; $Script:WizLegacyUpdateToken = $Script:WizUpdateToken
            Write-Ok "GitHub Token 已自动加密保存(secret.key，配置里不留明文)"
        } else {
            Write-WarnMsg "Token 加密保存失败(检查 secret.key / 目录权限)，Token 未写入"
        }
        Set-FileAcl 'secret.key'
    } elseif ($Script:WizTokenAction -eq 'clear') {
        $tout = Invoke-Core @('wadmin','set-update-token') ''
        if ($Script:LastNodeExit -eq 0) { $Script:WizTokenConfigured = '0'; $Script:WizLegacyUpdateToken = ''; Write-Ok "已清除 GitHub Token" }
        else { Write-WarnMsg "清除 Token 失败" }
    } elseif ($Script:WizTokenConfigured -eq '1' -and $Script:WizLegacyUpdateToken) {
        # 旧版 config 里是明文 UPDATE_TOKEN(或旧加密值)：重新写一遍，迁移为 UPDATE_TOKEN_ENC
        $tout = Invoke-Core @('wadmin','set-update-token') $Script:WizLegacyUpdateToken
        if ($Script:LastNodeExit -eq 0) { Write-Ok "GitHub Token 已迁移为自动加密保存(不再明文)" }
        else { Write-WarnMsg "GitHub Token 加密迁移失败(检查 secret.key / 目录权限)" }
        Set-FileAcl 'secret.key'
    }
    $Script:WizTokenAction = 'keep'; $Script:WizUpdateToken = ''

    # 老版本会在每个账号里存 SNIPE_MIN/MAX/DELAY，会覆盖全局设置 -> 提示统一(经 wadmin 处理加密文件)
    $ovOut = Invoke-Core @('wadmin','legacy-snipe-count')
    $ov = "$(@($ovOut | ForEach-Object { "$_" }) | Select-Object -Last 1)".Trim()
    if ($ov -match '^\d+$' -and [int]$ov -gt 0) {
        Write-Host ""
        Write-WarnMsg "有 $ov 个账号带独立抢位设置，会覆盖上面的全局值"
        $a = Read-Menu "    改为统一使用全局设置? (Y/n)"
        if ($a -notmatch '^[Nn]') {
            $null = Invoke-Core @('wadmin','legacy-snipe-clear')
            if ($Script:LastNodeExit -eq 0) {
                Set-FileAcl 'wallets.json'
                Write-Ok "已统一为全局设置"
            } else {
                Write-WarnMsg "清除账号独立设置失败"
            }
        } else {
            Write-Host "    保留账号独立设置(全局值对这些账号不生效)"
        }
    }
    return $true
}

# 一键转回: 把脚本新建/托管的游戏钱包剩余资金(先代币后 BNB, 预留 gas)全部转回各自的列表账户(资金账户)；
# 列表账号本身受保护永不被转出；被封禁(quarantined)的游戏钱包资金同样会转回。立即执行 core.js sweep。
function Invoke-SweepBack {
    Write-Host ""
    Write-Host "    ---- 一键转回（新建游戏钱包 → 列表账户）----"
    Write-Host "    把脚本新建/托管的所有游戏钱包的剩余资金(先 USDT/FTS/FSTAR 代币，后 BNB，预留 gas)"
    Write-Host "    全部转回各自的列表账户(资金账户；配置了 SWEEP_ACCOUNT 则转回该账户)。"
    Write-Host "    列表账号本身是受保护账户，永不被转出；被封禁(quarantined)的游戏钱包资金同样会被转回。"
    Write-Host "    说明: 使用已保存的 config.json / wallets.json；若刚在本向导改过设置，请先选 [9] 保存再执行。"
    $yn = Read-Menu "    确认现在执行一键转回? [y/N]"
    if ($yn -notmatch '^([Yy]|是)') { Write-Host "    已取消（未做任何转账）"; return }
    Write-Host "    正在执行归集(可能需要几十秒)..."
    $out = Invoke-Core @('sweep')
    $rc = $Script:LastNodeExit
    foreach ($l in $out) { Write-Host "$l" }
    $txt = ($out | Out-String)
    if ($rc -ne 0) {
        Write-WarnMsg "一键转回未完全成功(退出码 $rc)，请查看上方 [归集] 日志；失败的钱包保持原状态，下次归集/重试会继续"
    } elseif ($txt -match '工作钱包=0 个') {
        Write-WarnMsg "没有可转回的游戏钱包(当前只有列表账号，或游戏钱包已全部归集为空)"
    } else {
        Write-Ok "一键转回完成: 游戏钱包的资金已转回列表账户"
    }
    if (-not [Console]::IsInputRedirected) { $null = Read-Host "    按回车返回菜单..." }
}

function Show-MainMenu {
    Write-Host "  -- 设置分类 ----------------------------------------"
    Write-Host "    [1] 账号管理      查看 / 添加 / 删除账号、单账号场次限制"
    Write-Host "    [2] 入场与房间    V9 房间 / 抢位区间 / 延迟 / 每日场次限制"
    Write-Host "    [3] 子币 FStar    FStar 开关 / 房间 / 每日上限"
    Write-Host "    [4] 资金与授权    授权额度 / 灵活资金 / 最低 BNB"
    Write-Host "    [5] 市场与领取    FTS 自动买卖 / 领取间隔 / 中奖处理 / 组矿机"
    Write-Host "    [6] 网站与自动化  网站地址与探测 / 网页同步 / 浏览器·扩展 / 验证码 / 自动更新·Token"
    Write-Host "    [7] 手续费 / Gas"
    Write-Host "    [8] 恢复默认值"
    Write-Host "    [9] 保存并退出"
    Write-Host "    [10] 一键转回    新建游戏钱包 → 列表账户（立即执行归集: 先代币后 BNB，预留 gas）"
    Write-Host "    [11] 代理管理    代理池增删改查 / 体检与出口IP / 代理与换IP设置 / RPC地域映射"
    Write-Host "    [12] 矿机与钱包守护 矿机扫描·选号撤仓·转出 / 安全清理不可用钱包 / 储备与次日补转出设置"
    Write-Host "    [0] 不保存退出"
    Write-Host "  ----------------------------------------------------"
}

function Show-MenuEntry {
    while ($true) {
        Show-WizHeader
        Write-Host "    ---- 入场与房间 (V9 母币) ----"
        Write-Host "      [1] 参与房间       : $(Get-RoomsText)"
        Write-Host "      [2] 抢位人数区间   : $($Script:WizMin) ~ $($Script:WizMax) 人"
        Write-Host "      [3] 抢单延迟       : $($Script:WizDelay) ms"
        Write-Host "      [4] 每日场次限制   : $(Get-DailyText)"
        Write-Host "      [0] 返回"
        $ch = Read-Menu "    请选择"
        switch ($ch) {
            '1' { Edit-Rooms }
            '2' { Edit-Range }
            '3' { Edit-Delay }
            '4' { Edit-Daily }
            '0' { return }
        }
    }
}

function Show-MenuFstar {
    while ($true) {
        Show-WizHeader
        Write-Host "    ---- 子币 FStar（星辰计划） ----"
        Write-Host "      与 V9 母币同一份脚本同时参与，共用浏览器/环境/验证码/抢位/领取/灵活资金。"
        Write-Host "      子币网站、队列合约与许可 API 由 [6] 网站地址自动探测，不需要也不能手填。"
        Write-Host "      [1] FStar 同时入场 : $(Get-OnOff $Script:WizFstarEnabled)"
        Write-Host "      [2] FStar 房间     : $($Script:WizFstarRooms)（0/1/2: 门票 3/10/30 FTS）"
        Write-Host "      [3] FStar 每日场次 : $(Get-FstarDailyText)"
        Write-Host "      [0] 返回"
        $ch = Read-Menu "    请选择"
        switch ($ch) {
            '1' { $Script:WizFstarEnabled = Ask-Bool "启用 FStar 子币同时入场?" $Script:WizFstarEnabled }
            '2' { Edit-FstarRooms }
            '3' { Edit-FstarDaily }
            '0' { return }
        }
    }
}

function Show-MenuFunds {
    while ($true) {
        Show-WizHeader
        Write-Host "    ---- 资金与授权 ----"
        Write-Host "      [1] 授权额度     : $(Get-ApproveText)"
        Write-Host "      [2] 灵活资金决策 : $(Get-FlexText)"
        Write-Host "      [3] 最低 BNB     : $($Script:WizBnb)"
        Write-Host "      [0] 返回"
        $ch = Read-Menu "    请选择"
        switch ($ch) {
            '1' { Edit-Approve }
            '2' { Edit-Flex }
            '3' { Edit-Bnb }
            '0' { return }
        }
    }
}

function Show-MenuMarket {
    while ($true) {
        Show-WizHeader
        Write-Host "    ---- 市场与领取 ----"
        Write-Host "      [1] FTS 自动买入 : $(Get-BuyText)"
        Write-Host "      [2] FTS 自动卖出 : $(Get-SellText)"
        Write-Host "      [3] 领取间隔     : $($Script:WizClaim) 秒（退款/空投/中奖额度/FStar 领取）"
        Write-Host "      [4] 中奖处理     : $(Get-ClaimWinText)"
        Write-Host "      [5] 组矿机       : $(Get-MinerText)"
        Write-Host "      [0] 返回"
        $ch = Read-Menu "    请选择"
        switch ($ch) {
            '1' { Edit-Buy }
            '2' { Edit-Sell }
            '3' { Edit-Claim }
            '4' { Edit-ClaimWin }
            '5' { Edit-Miner }
            '0' { return }
        }
    }
}

function Show-MenuSite {
    while ($true) {
        Show-WizHeader
        Write-Host "    ---- 网站与自动化 ----"
        Write-Host "      [1] 网站地址与探测 : $(Get-SiteText)"
        Write-Host "      [2] 网页合约同步   : $(Get-WebText)"
        Write-Host "      [3] 浏览器 / 扩展  : $(Get-BrowserText) · 扩展 $(Get-ExtensionText)"
        Write-Host "      [4] 验证码自动识别 : $(Get-CaptchaText)"
        Write-Host "      [5] 自动更新/Token : $(Get-UpdateText)"
        Write-Host "      [0] 返回"
        $ch = Read-Menu "    请选择"
        switch ($ch) {
            '1' { Edit-Site }
            '2' { Edit-WebSync }
            '3' { Edit-Browser }
            '4' { Edit-Captcha }
            '5' { Edit-Update }
            '0' { return }
        }
    }
}

function Invoke-Wizard {
    Load-Wiz
    while ($true) {
        Show-WizHeader
        Show-MainMenu
        $ch = Read-Menu "    请选择"
        switch ($ch) {
            '1' { Show-Accounts }
            '2' { Show-MenuEntry }
            '3' { Show-MenuFstar }
            '4' { Show-MenuFunds }
            '5' { Show-MenuMarket }
            '6' { Show-MenuSite }
            '7' { Edit-Gas }
            '8' { Reset-Defaults }
            '9' { if (Save-Wiz) { return $true } }
            '10' { Invoke-SweepBack }
            '11' { Show-MenuProxy }
            '12' { Show-MenuMiners }
            '0' { Write-Host ""; Write-Host "  已退出，未做任何修改"; return $false }
        }
    }
}



# ---- 进入引导页 ----
if ($DoInit -or $DoWizard -or (-not (Test-Path -LiteralPath 'wallets.json'))) {
    Write-Step "[3/8] 配置向导..."
    if ([Console]::IsInputRedirected -and $env:FTS_ALLOW_PIPE_INIT -ne '1') {
        Write-Die "配置向导需要交互式终端。请在 PowerShell 窗口里直接执行: powershell -ExecutionPolicy Bypass -File autofts.ps1 --init"
    }
    if (Invoke-Wizard) {
        Write-Host ""
        Write-Ok "配置已保存到 config.json（账号在 wallets.json）"
        Write-Host "  当前设置: 房间=$(Get-RoomsText) 抢位=$($Script:WizMin)~$($Script:WizMax) 延迟=$($Script:WizDelay)ms 手续费=$(Get-GasText)"
        # 自动加密: 明文 wallets.json 自动加密(v2, secret.key)；旧版密码加密需设一次 FTS_WALLET_PASSWORD 迁移
        & $Script:NodeExe core.js autoencrypt
        Set-FileAcl 'secret.key'
        Set-FileAcl 'wallets.json'
        Write-Host ""
        Write-Host "下一步建议(按顺序):"
        Write-Host "  powershell -ExecutionPolicy Bypass -File autofts.ps1 --selftest   # 只读体检，一分钱不花"
        Write-Host "  powershell -ExecutionPolicy Bypass -File autofts.ps1 --dry-run    # 全流程演练，交易不上链"
        Write-Host "  powershell -ExecutionPolicy Bypass -File autofts.ps1 --run        # 确认无误后再正式运行"
    }
    exit 0
}

$wcheck = & $Script:NodeExe core.js wadmin check 2>&1
$wrc = $LASTEXITCODE
foreach ($l in $wcheck) { Write-Host "$l" }
if ($wrc -ne 0) { Write-Die "wallets.json 无效/无账号，请执行 --init（旧版密码加密的 wallets.json 可设一次 FTS_WALLET_PASSWORD 启动自动迁移，或在向导里清空重录）" }

# ============================================================
if ($Mode -eq 'sweep') {
    Write-Step "[5/8] 运行日终归集 (模式: sweep)..."
    Write-Host "--------------------------------------------------------"
    & $Script:NodeExe core.js sweep
    exit $LASTEXITCODE
}

if ($Mode -eq 'cleanup') {
    Write-Step "[5/8] 安全清理不可用钱包 (模式: cleanup)..."
    Write-Host "--------------------------------------------------------"
    & $Script:NodeExe core.js cleanup @CleanupArgs
    exit $LASTEXITCODE
}

if ($Mode -eq 'miners') {
    Write-Step "[5/8] 矿机管理 (模式: miners)..."
    Write-Host "--------------------------------------------------------"
    & $Script:NodeExe core.js miners @MinerArgs
    exit $LASTEXITCODE
}

if ($Mode -eq 'proxy-test') {
    Write-Step "[5/8] 代理体检 (模式: proxy-test)..."
    Write-Host "--------------------------------------------------------"
    & $Script:NodeExe core.js proxy-test
    exit $LASTEXITCODE
}

if ($Mode -eq 'selftest') {
    Write-Step "[4/8] 启动准备..."
    Write-Step "[5/8] 运行自检 (模式: selftest)..."
    Write-Host "--------------------------------------------------------"
    & $Script:NodeExe core.js selftest
    exit $LASTEXITCODE
}

Write-Step "[4/8] 启动准备..."
Write-Step "[5/8] 启动引擎 (模式: $Mode)..."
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
