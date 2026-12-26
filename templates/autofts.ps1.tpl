#Requires -Version 5.1
<#
    FTS 多账号自动打金脚本 - Windows 版 v@@VERSION@@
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
$env:FTS_APP_VERSION = '@@VERSION@@'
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

# --update: 原地替换脚本（私有仓库需在向导里设置 GitHub Token，自动加密保存）
if ($Mode -eq 'update') {
    Write-Host ""
    & $Script:NodeExe update.js --apply --current="@@VERSION@@" --asset=autofts.ps1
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
