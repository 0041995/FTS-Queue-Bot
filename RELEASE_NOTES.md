# v1.14.0 — 多代理引导 / 速度优先与 RPC 同地域 / 每日限制标记一天 + 1000 储备钱包 / 安全删除 / IP 被封立即换 IP / 子母币矿机扫描与选择账号撤仓转出 / 隔日补转出

发布日期：2026-12-26。基于 v1.13.0。**原地升级**：`--update` 或覆盖 `autofts.sh` / `autofts.ps1`；旧 `config.json` / `wallets.json` 自动兼容。扩展附件名为 `autofts-extension-1.14.0.crx` / `autofts-extension-1.14.0.zip`（固定 ID `ngpbbjlfpnheagpianioeohabfhgheld` 不变）。

> **升级必读（行为变化）**
> 1. 达到官方每日场次限制（不只是封号）也会把钱包标记 `STATUS=daily_limited` 一天，次日 UTC+8 00:00 自动取消（`WALLET_DAILY_LIMIT_MARK=true`）。
> 2. 默认生成并保持 1000 个储备钱包账号（`WALLET_RESERVE_COUNT=1000`，`ENABLED=false`/`STATUS=reserve`，不调用、不注资）；在岗钱包被封/删除时按需启用并自动补足。
> 3. 自动安全清理不可用生成钱包默认开启（`WALLET_AUTO_DELETE=true`），必须链上确认无矿机、无任何币、已无法参加游戏；列表/储备/矿机保护期内账号永不删除。
> 4. IP 被封立即换 IP 默认开启（`IP_ROTATE_ENABLED=true`，`IP_ROTATE_MODE=auto`：同代理换 IP → 切换代理 → VPN 重拨 → 放弃并停用出口）；`PROXY_FALLBACK_DIRECT` 仍默认 `false`。
> 5. 默认抢位人数区间由 30/60 放宽为 0/220。
> 6. 矿机扫描（V9 母币 + FStar 子币 + 旧矿机/游戏锁仓）默认开启（`MINER_TRACK=true`），矿机释放保护期默认 100 天（`MINER_RELEASE_DAYS=100`），保护期内严禁删号；可在向导 [12] 或 `--miners` 选择账号提前撤仓/转出。

## 1. 多代理设置与用户引导（[11] 代理管理，参照账号管理）

- 向导主菜单新增 **[11] 代理管理**（bash/PowerShell 一致）：[1] 查看代理列表（类型/地域/名称/绑定 RPC/同代理换 IP/超时/TLS，凭据隐藏）；[2] 添加代理（逐步引导 URL/类型/地域/名称/RPC/超时/跳过TLS/SNI/rotateUrl/rotateDelayMs，URL 与 rotateUrl 输入不回显，通过 stdin JSON 写入）；[3] 编辑代理（按序号改字段）；[4] 删除代理；[5] 清空代理池；[6] 代理体检与出口 IP（`core.js proxy-test`，延迟写回代理池）；[7] 代理池设置（`PROXY_CAPACITY_C`、`PROXY_WINDOW_MS`、`PROXY_COOLDOWN_MS`、`PROXY_BAN_COOLDOWN_MS`、`PROXY_STRICT`、`PROXY_FALLBACK_DIRECT`、`PROXY_HEALTHCHECK`、`PROXY_HEALTH_TIMEOUT_MS`、`PROXY_ATTRIBUTION`、`PROXY_BAN_MIN_WALLETS`、`PROXY_WALLET_BAN_PROXIES`、`PROXY_ATTRIBUTION_WINDOW_MS`、`PROXY_BINDINGS_FILE`、`CAPACITY_POLICY`、`CAPACITY_ACK`，每项带说明）；[8] 换 IP 设置（`IP_ROTATE_*`、`VPN_ROTATE_COMMAND`（输入不回显）、`VPN_ROTATE_TIMEOUT_MS`）；[9] RPC 地域映射（`URL=region,...` 校验后保存 `RPC_REGION_MAP`，`-` 清空）。
- CLI：`node core.js wadmin proxy-list` / `proxy-list-text` / `proxy-add` / `proxy-edit` / `proxy-del` / `proxy-clear`；`wadmin inspect`、`wadmin list`/`list-text` 展示储备、每日限制、矿机保护、待转出与时间记录。

## 2. 代理与钱包、RPC 配合提速

- `AffinityScheduler` 默认 `speedFirst=true`：按代理延迟从低到高排序，再受每代理容量 C（时间窗内）与冷却约束；`healthCheckProxies`/`proxy-test` 实测延迟写入 `ProxyPool`，业务路径复用同一延迟数据。
- `RPC_REGION_MAP` 把 RPC 节点标记地域，调度时同地域代理优先走对应 RPC（`rpcFor`）；未配置时按实测延迟排序。
- 游戏钱包数量 = 有效代理数 × `GAME_WALLETS_PER_PROXY`（默认 1），储备钱包不计入；容量超限按 `CAPACITY_POLICY` 处理；`PROXY_STRICT=true` 时无可用代理不静默回退直连。

## 3. 官方每日限制标记一天 + 1000 个储备钱包

- V9/FStar 入场返回官方每日限制（如 `daily round limit`、`roundsRemainingToday=0`、每日次数用尽）时标记钱包：`STATUS=daily_limited`、`DAILY_LIMITED=true`、`DAILY_LIMITED_SCOPE`、`DAILY_LIMITED_AT`、`DAILY_LIMITED_UNTIL`（默认次日 UTC+8 00:00，`WALLET_DAILY_LIMIT_TTL_MS` 可调上限）；**只标记一天**，到期后启动/周期任务自动清除恢复入场；不是封号，不转出/删除资金。`WALLET_DAILY_LIMIT_MARK` 可关闭。
- 储备钱包：`WALLET_RESERVE_COUNT=1000` 默认；启动不足时自动生成并加密写入 `wallets.json`（`ENABLED=false`、`STATUS=reserve`、`RESERVE=true`、`ORIGIN=reserve`、`ROLE=game`），暂不调用、不注资、不参与统计；在岗钱包被封/隔离/删除时按需提升为 `active` 并补足资金，`WALLET_RESERVE_REFILL=true` 自动补足保持储备稳定；实际调用仍只调用原有数量（有效代理数 × 每代理 1 个）的在岗账号。
- `wadmin del`/`wadmin clear` 默认拒绝删除生成钱包/有矿机保护的钱包，需要明确 `--force` 或走 `cleanup` 链上核实路径。

## 4. 时间记录 + 隔日空闲补转出 + 转入/转出互斥

- 钱包记录 `LAST_FUNDED_AT`、`SWEPT_AT`、`LAST_SWEEP_AT`、`PENDING_SWEEP` 等时间/状态，`wadmin inspect` 可查。
- 当天未转出的钱包次日空闲时自动补转出（`SWEEP_IDLE_RETRY=true`，重试间隔 `SWEEP_RETRY_MS`）；失败保留资金并标记 `PENDING_SWEEP=true` 下次重试；转出失败/繁忙不会丢资金。
- `OPS.transferBusy` 对同一钱包的转入（注资/补 gas/补门票）与转出（归集/补转出/隔离转回）互斥，等待上限 `TRANSFER_BUSY_TIMEOUT_MS`，避免转入/转出矛盾；转出规则同每日归集（先代币后 BNB、预留 gas、仅游戏钱包、列表/资金账户永不转出）。

## 5. IP 被封立即换 IP

- IP/出口被封（HTTP 403/429/451、`nginx 403`、出口 IP 变化）或钱包封禁归因到代理时立即换 IP：
  - `same`：调用代理 `rotateUrl` 同代理换 IP（等待 `rotateDelayMs`/`IP_ROTATE_DELAY_MS`，再经 `IP_ROTATE_CHECK_URL` 校验出口 IP 变化；`IP_ROTATE_VERIFY=false` 可跳过）；
  - `switch`：切换到其他可用代理（优先未封禁/低延迟）；
  - `vpn`：执行 `VPN_ROTATE_COMMAND` 重拨本机/VPN 并校验出口 IP（超时 `VPN_ROTATE_TIMEOUT_MS`）；
  - `auto` 按 同代理→切换代理→VPN 顺序尝试，受 `IP_ROTATE_MIN_INTERVAL_MS` 与 `IP_ROTATE_MAX_ATTEMPTS` 限制；都失败则停用出口并告警，默认不回退真实 IP。
- 直连检测到 IP 被封时如有 `VPN_ROTATE_COMMAND` 则重拨换本机出口 IP，否则明确告警。
- `node core.js proxy-test` / `--proxy-test` 测试代理隧道连通、延迟与出口 IP，不打印凭据/换 IP 地址。

## 6. 矿机扫描、保护、选择账号提前撤仓、选择账号转出

- 扫描 V9 `PositionVault`、V9 `gameLockV7`/legacy `gameLockV7`、legacyMining/v8 矿机、FStar `PositionVault`/`miningVault` 及对应 LP pair；写入 `MINER_ACTIVE`、`MINER_UNTIL`（`MINER_RELEASE_DAYS=100`）、`MINER_LAST_SCAN_AT`。默认定时 `MINER_SCAN_MS`，并发 `MINER_SCAN_CONCURRENCY`。
- 有矿机或释放保护期未结束的钱包严禁删除（自动清理、`wadmin del`/`clear` 拒绝；`wadmin inspect` 返回 `minerDeletionBlock`）。
- `node core.js miners list` 列出可选游戏钱包（含已隔离钱包用于回收资产；排除列表/储备/已删除/受保护账户）；`miners withdraw --select 1,3|all [--dry-run]` 提前撤仓（V9/FStar `withdrawPosition`、游戏锁仓 `withdrawGameLP`、旧矿机撤仓；最小成交额按 `MINER_WITHDRAW_SLIPPAGE_BPS=200` 与 LP 储备/总供应量计算保护），撤仓后重扫，仓位关闭即解除保护（矿机释放结束前仍按链上结束时间保护）；`miners sweep --select 1,3|all` 按每日归集规则转回列表账户。
- 向导 **[12] 矿机与钱包守护**：[1] 扫描全部游戏钱包矿机；[2] 选择账号提前撤仓（多选/全选、可演练）；[3] 选择账号转出；[4] 安全清理不可用生成钱包（先预览再确认）；[5] 矿机与钱包守护设置（`WALLET_DAILY_LIMIT_MARK/TTL_MS`、`WALLET_RESERVE_COUNT/REFILL`、`WALLET_AUTO_DELETE/CLEANUP_MS/INITIAL_DELAY_MS`、`SWEEP_IDLE_RETRY/RETRY_MS`、`TRANSFER_BUSY_TIMEOUT_MS`、`MINER_TRACK/SCAN_MS/SCAN_CONCURRENCY/RELEASE_DAYS/WITHDRAW_SLIPPAGE_BPS`）。

## 7. 安全删除不可用生成钱包

- 删除前逐项链上核实：① 无任何矿机仓位/游戏锁仓；② 无任何跟踪代币余额且 BNB=0；③ 已无法参加游戏（`quarantined`/失效/受限等）；④ 非列表/储备/资金账户且不在矿机保护期。任一不满足保留并记录原因。
- 自动清理默认开启（`WALLET_AUTO_DELETE=true`，周期 `WALLET_CLEANUP_MS=600000`，启动延迟 `WALLET_CLEANUP_INITIAL_DELAY_MS=60000`）；`node core.js cleanup --dry-run` 预览、`node core.js cleanup` 执行；向导 [12]→[4] 同效；每次删除写 `logs/alerts.jsonl`（`wallet-deleted`）；删除后必要时补足储备。

## 8. 命令、默认值修正与测试

- 新增命令：`--cleanup [--dry-run]`、`--miners scan|list|withdraw|sweep ...`、`--proxy-test`（sh/ps1 参数解析与分发均已接入）。
- 不合理旧设定修正：默认 `SNIPE_MIN_COUNT=0` / `SNIPE_MAX_COUNT=220`（向导默认/恢复默认同步）；代理速度优先且不回退直连；每日限制只标记一天；删除/清空加安全护栏；转入/转出互斥。
- 测试（全部本地回环/模拟链，不发真实交易）：
  - `test/ops-modules.test.mjs` 34 项通过（含 wallet-lifecycle / ip-rotation / miners / ProxyPool、Affinity v1.14 单测）。
  - `test/sim/scenarios.js` 新增 S52–S58（储备生成与补足、每日限制标记与次日清除、隔日补转出与互斥、安全清理、矿机扫描/撤仓/转出、IP 换 IP、代理管理与速度优先）全部通过；旧场景回归通过。
  - `test/sim/modes.js` 新增 M14/M15（bash/PowerShell [11]/[12] 向导 + 凭据不泄露 + 配置落盘）通过；旧 M1–M13 回归通过。
  - `node test/run-all.js` 24 套通过；构建产物 `dist/autofts.sh` / `dist/autofts.ps1` / 扩展 1.14.0 与 `SHA256SUMS.txt` 一致；`release-consistency.js` 通过。

---

# v1.13.0 — 官网对齐（V9 主房 Room 3 + FStar 新队列）+ 列表账号只出资不入场 / 游戏钱包按代理数生成 + 多协议代理与每代理独立浏览器 + 归因/静默失败误报修复

发布日期：2026-12-26。基于 v1.12.0。**原地升级**：`--update` 或覆盖 `autofts.sh` / `autofts.ps1` 即可；旧 `config.json` / `wallets.json` 自动兼容。

> **升级必读（行为变化）**
> 1. 用户添加的**列表账号**从本版起是**资金账户（只出资、不再直接入场）**；真正入场的是脚本按可用代理数自动生成并添加的**游戏钱包**。
> 2. **日终归集**（`SWEEP_ENABLED`）与**次日重新注资**默认开启：每天 23:55（UTC+8）把游戏钱包的 USDT/FTS/FSTAR + 剩余 BNB 转回列表账号；次日 08:50（UTC+8）由列表账号重新下发 BNB gas + USDT 门票。
> 3. `PROXY_FALLBACK_DIRECT` 默认改为 `false`：代理失败不再回退直连（旧默认会把所有钱包挤到同一出口 IP）。
> 4. `WALLET_AUTO_CREATE` 默认改为 `true`：没有游戏钱包时会从资金账户（列表账号）生成并下发资金。

> 记号约定：**已验证** = 本地模拟链 / 单元测试 / 本地回环 mock / 2026-12-26 真实只读探测实际运行通过；**推断/待验证** = 未在真实环境核对（详见 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)）。自动测试不访问真实生产许可接口、不发真实交易、不花真钱。

## 1. 官网对齐（2026-12-25/26 实测）

### 1.1 V9 主房 Room 3（"无法识别入场信息"的根因）

- **事实**：`/api/scheduler-admin/public-config` 与链上只读（BSC block 约 141,52x,xxx）一致显示：2026-12-23 20:00 起官方把 V9 主房切到 **Room 3（10U · 200 席 · 4 中奖）**，`enabled=true`、`dailyRoundLimit=22`、`todayRounds=22`（当日已打满）；Room 0/2 `enabled=false`，Room 1（50U）仅在 15:00/20:00 开放 2 场；`VITE_P2_HIDDEN_ROOMS` 已从 `"3"` 变为空串。
- **旧版问题**：默认 `ROOMS=[0,1,2]` 永远只看 0/1/2 号房 → 看不到正在开场的 Room 3，表现为"无法识别入场等任何信息"。
- **修复**：
  - 默认 `ROOMS=[0,1,2,3]`（`src/core.js`、向导 sh/ps1 默认值与校验 0–15 同步）；
  - 新增 `ROOMS_AUTO=true`（默认开）：启动时与每 5 分钟按链上 `roomCount()` 自动把 `0..roomCount-1` 纳入参与房间，并打印一行各房间状态 `[官网对齐] 房间状态: 房间0(10U 停用 今日0/∞ 剩∞) | … | 房间3(10U 开放 今日22/22 剩0)`。

### 1.2 FStar 新队列（旧队列已停用）

- **事实**（2026-12-26 抓取官网 `/fstar/` bundle `index-TpKWa63A.js`、`index-BH9G9hzL.js` 与链上只读）：
  - `VITE_LOTTERY_QUEUE = 0xDAaC64BCa20392279530D0f484185ea4E720a744`（新队列；room 0–2 enabled=true，dailyLimit 20/15/10，`roundScheduleEnforced=true`）
  - `VITE_ENTRY_VERIFIER = 0x8f20Ad9877E696e6637e64C9c6EE02768472307D`
  - 旧队列 `0x2DC7D8b407Da7d54433B0B81E628c5f769D700D1` 成为 `VITE_LEGACY_LOTTERY_QUEUES`：链上 room 0–2 已 `enabled=false`、`roundsRemainingToday=0`、`expectedRound` 停在旧数字 → 旧地址完全打不了。
- **修复**：
  - `FSTAR_QUEUE_ADDR` 默认改为新队列，`FSTAR_ENTRY_VERIFIER_ADDR` 默认改为新验签合约（`config.example.json` 同步）；
  - 站点浅探测（`probeWebContracts` / `discoverSiteConfig`）现在同时抓 `origin + '/fstar/'` 门户（`MAX_PAGES=2`、`MAX_JS=12` 浅探测即可发现 FStar 配置与派生 `FSTAR_API_BASE / FSTAR_GAME_URL`），此前只扫主 bundle → `FSTAR_QUEUE_ADDR` 一直是旧地址；
  - `FSTAR_QUEUE_ABI` 补齐官网新 ABI：`roundScheduleEnforced(uint8)`、`settleOrRefundTimeout(uint8)`、`refundStuckVrf(uint8)`。

### 1.3 其他对齐

- 站点探测 / 合约同步 `fetchText` 的 UA 从自报的 `FTS-Bot-Contract-Sync` 改为普通 Chrome UA（带 `Accept/Accept-Language`）；官网绑定 API 查询同样带浏览器 UA。
- 只读核对（2026-12-26 14:0x CST 复测，发行版内嵌的同一份 `src/v9.js`，一次性随机钱包，不发交易）：
  - **Node 最小请求头通道**：V9 `/api/entry-permit` challenge → personal_sign → session → permit 正常（room 3 → round 142）；**FStar `/api/fstar-permit` 返回 403 `CLIENT_FORBIDDEN`「请通过官方 DApp 浏览器页面参与」**。
  - **受管浏览器页面上下文通道（真实 Chrome 157 headless，直接打开官方 `/dapp/game` 与 `/fstar/`）**：V9 许可（round 142，约 5.7s）与 FStar 许可（round 130，约 3.9s）**均正常签发**。
  - 结论：V9 两条通道都能拿许可；**FStar 许可必须走浏览器页面上下文**（默认 `BROWSER_AUTO=true` 即走浏览器）。`CLIENT_FORBIDDEN` 已归类为 `BUSINESS`（不是钱包/IP 封禁证据），并在 `BROWSER_AUTO=false` 且 `FSTAR_ENABLED=true` 时启动告警。**未发送任何真实链上交易。**

## 2. 列表账号只出资不入场；游戏钱包按代理数生成并添加（需求 2.txt）

- **钱包角色**（`isGameWalletRecord` / `walletRoleOf`）：
  - **资金账户 = 列表账号**：用户添加到 `wallets.json` 的账号（`wadmin add` 现在写入 `ROLE: 'list'`）；没有 `ROLE=game` / `MANAGED=true` / `ORIGIN=auto-created` 的一律按资金账户处理。**严禁直接入场**：不参与抢单、不组矿机（`minerLoop` 仅游戏钱包）、不参与 FTS 买卖；领取循环（`claimLoop / fstarClaimLoop / miningClaimLoop`）仍对资金账户保留——只领回该账号自己的退款/空投，不算参与游戏。
  - **游戏钱包**：脚本生成并添加（`ROLE:'game'`、`ORIGIN:'auto-created'`、`MANAGED:true`、`FUNDED_BY`/`SOURCE`=出资的资金账户）。只有游戏钱包进入 `snipeWithState` / `BlockStream` 入场调度。
- **生成数量按代理/VPN 数量算**（`desiredGameWalletCount` / `provisionGameWallets`，不是固定数值）：
  - 目标 = 可用代理数 `P` × `GAME_WALLETS_PER_PROXY`（默认 1），且不超过 `P` × 每代理安全容量 `C`（`PROXY_CAPACITY_C`，默认 6）；直连（未配 `PROXY_POOL`）按 `P=1` 计算。
  - 启动时补齐缺失的游戏钱包（`WALLET_AUTO_CREATE=true` 且 `WALLET_PROVISION=true`，默认都开）；昨日已归集、等待今日重新注资的游戏钱包也计入"已有"，重启不会重复生成。
  - 资金账户余额约束：按可负担的（`WALLET_FUND_USDT` + `WALLET_FUND_BNB`）数量生成，不够时明确告警；活跃游戏钱包多于目标时提醒"代理数量相对钱包不足"。
  - 每个新游戏钱包：本地生成私钥 → 加密登记 `wallets.json` → 由资金账户下发 `WALLET_FUND_BNB` + `WALLET_FUND_USDT`（+ `WALLET_FUND_FTS`）→ 粘性绑定一个代理出口 → 进入调度。
- **资金账户按需补足**（`GAME_WALLET_TOPUP=true`，`funderTopUp`）：游戏钱包入场前缺 USDT / FTS / BNB gas 时，由它的出资资金账户按差额补足（只在 `ensureFunds` / `ensureFStarFunds` 发现不足时触发；只动列表账号的钱，不动其它游戏钱包；失败 / 找不到资金账户明确告警）。
- **日终归集回列表账号**（`sweepAllWallets` 改造）：`SWEEP_ENABLED` 默认改为 `true`；每个游戏钱包的归集目标 = `SWEEP_ACCOUNT`（若配置）→ 它自己的出资账户 `FUNDED_BY/SOURCE` → `WALLET_PARENT_ACCOUNT`。所有非游戏钱包（列表/资金账户）与白名单/母账户一并列入受保护集合，**永不被归集**；"托管工作钱包"判定纳入 `ROLE=game`。
- **次日重新注资**（`reactivateSweptGameWallets` + `startSweepScheduler` 的第二定时器）：昨日 `STATUS=swept/empty` 的游戏钱包在 `GAME_WALLET_FUND_TIME`（默认 `08:50` UTC+8）由出资资金账户重新下发 BNB gas + USDT 门票（+ FTS），恢复 `STATUS=active`、`REACTIVATED_AT`，重新进入当天调度。判定基于记录里的 `SWEPT_AT`（UTC+8 日期 < 今天），重启/错过整点也会补上；注资失败每 10 分钟重试；今天刚归集的钱包不会当天再注资。
- 日志：`[钱包角色]` 启动摘要、`[钱包生成] …`、`[资金账户] …`、`[回收注资] …`、`[归集] …`、`[资源提醒] …`。
- **被封禁钱包 = 标记不可进行游戏（不删除）+ 资金转回列表账户**（`handleWalletBanVerdict`）：钱包受限判决后只把记录标 `STATUS=quarantined`（保留私钥与记录、**绝不删除**；重启后不入场；`reactivateSweptGameWallets` 只挑 `swept/empty` → 次日不会重新注资），并立即 `sweepAllWallets({ trigger:'wallet-quarantined', only:[钱包], keepStatus:true })` 把该钱包剩余资金（先代币后 BNB，预留 gas）转回它的列表账户（`[归因] 受限钱包资金已转回列表账户 …`）。若当时归集失败，记录仍保持 quarantined，之后的日终归集 / `--sweep` / 向导一键转回继续重试；日终归集碰到 quarantined 钱包照常转资金，但**保持 STATUS=quarantined**（不会改成 swept/empty，`QUARANTINE_SWEEP_AT` 记录最近一次转回时间）。
- **归集前 gas 预补**（`topUpSweepGas`）：归集某钱包前若它仍持有代币但 BNB 不足付「代币归集 + 最后 BNB 归集」gas，先由它的列表账户补到 1.5× 所需 gas（`[归集] 预补 gas: 列表账户 … → 游戏钱包 … BNB`），避免代币因没 gas 转不回；多余部分随 BNB 归集一起回列表账户。
- **`--init` 向导 [10] 一键转回**（bash `wiz_sweep_back` / PowerShell `Invoke-SweepBack`）：确认后立即执行 `node core.js sweep` 并显示结果；把脚本新建/托管的游戏钱包全部资金转回各自列表账户（`SWEEP_ACCOUNT` 或出资列表账号）。
- **资金安全 / 不丢钱**：创建→下发→游戏→归集→次日重新注资全链路每笔交易都回执核验；归集重试先按 txHash 对账（已上链/在途不重发，防双花）；次日重新注资重试前先读钱包现有余额，只补缺的资产（`跳过重复下发 …`，不重复转账）；`WALLET_FUND_BNB` 默认改为 `0.005`（与 `MIN_BNB_GAS` 对齐，新钱包首场前不必再补一笔 gas）；归集后钱包只留 gas 预留（约 0.000001 BNB 级）或 ≤ `SWEEP_DUST.BNB`（0.0001 BNB）的灰尘，零头仍在钱包里、下次超过阈值一并转回。模拟链 S51 断言资金守恒（列表账户 + 钱包零头 === 初始总额）。

## 3. 多协议代理、每代理独立受管浏览器与网络对抗

- **多协议代理**（`proxy-transport.mjs` / `network/proxy.mjs`）：支持 `http / https / socks4 / socks4a / socks5 / socks5h`；默认端口（http 80 / https 443 / socks 1080）；`parseProxyEndpoint` 接受 URL 字符串或对象（`url/proxy/server`、`username`、`password`、`timeoutMs/timeout`、`tlsInsecure/insecure`、`sni`），URL 查询串同义参数也接受；SOCKS 代理支持用户名密码（RFC 1929）/SOCKS4 userid。
- **每个代理出口一个独立受管浏览器**（`entry.mjs` 重构）：每个代理起一个本地中继 `startLocalRelay`（`ops/proxy-relay.mjs`：127.0.0.1 随机端口、无认证 HTTP 代理，向上游代理做 Basic / RFC1929 / SOCKS4 认证或 CONNECT 隧道），并启动独立 `user-data-dir` 的 Chrome：`--proxy-server` 指向本地中继、`--force-webrtc-ip-handling-policy=disable_non_proxied_udp`、`--disable-quic`；页面加载、扩展、许可 API 全部经同一出口 IP。账号密码不进 Chrome 命令行与日志（日志只用脱敏 label）。代理中继启动失败 → 该代理浏览器 60s 内不再尝试，**不静默回退直连**。
- **`PROXY_FALLBACK_DIRECT` 默认 `false`**：代理失败不再悄悄用本机 IP 发许可（`entry.mjs` 的 `createProxiedTransport` 默认 `fallbackDirect=false`，`acquirePermitViaOps` 传 `proxy: { id, url, label }` 对象）。
- **启动代理体检**（`healthCheckProxies`，`PROXY_HEALTHCHECK=true`、`PROXY_HEALTH_TIMEOUT_MS=8000`）：经每个代理向许可 API 同源主机:端口开 TCP 隧道（`probeProxyTunnel`）；失败只冷却 `max(PROXY_COOLDOWN_MS, 60s)` 不封禁；全部失败视为探测目标不可达，不冷却。
- **钱包→代理粘性绑定持久化**（`PROXY_BINDINGS_FILE=proxy-bindings.json`、`restoreProxyBindings/saveProxyBindings`，只存代理 id 不含凭证）：重启后同一钱包仍走同一出口；归因迁移/新钱包/归集释放/重新注资都会更新。
- **代理↔RPC 同区亲和**（`affinityNodeFor/applyProxyAffinity`）：`AffinityScheduler.rpcFor(proxyId)` 选同区节点并要求绑定到该钱包实例（`bind(inst, node.provider, node)`），绑定变化打 `[亲和]` 日志；使"钱包↔代理 IP"与"代理 IP↔RPC"保持地域一致。
- **归因修正**（`attribution.mjs` / `recordPermitEvidence`）：
  - `429 / 限流` → 新 `OUTCOME.RATE_LIMITED`（只冷却代理 + 轮换，不判钱包）；
  - 轮次变化/许可过期或失配/房间无效/已入场/日程限制/会话过期/登录签名竞态/本地校验失败等 → 新 `OUTCOME.BUSINESS`（**永远不是封禁证据**、不冷却代理、不换代理；旧版归为 APP_ERROR → 多代理后误判"钱包受限"并换钱包）；
  - `CLIENT_FORBIDDEN`（2026-12-26 真实观测：FStar 许可 API 在 Node 最小请求头通道返回 403「请通过官方 DApp 浏览器页面参与」；浏览器页面上下文正常）→ `BUSINESS`：属客户端通道要求，**不是**钱包/IP 封禁证据；`BROWSER_AUTO=false` 且开启 FStar 时启动明确告警；
  - `WALLET_REJECTED` 与 `APP_ERROR` 同流程（先换干净代理复核，证据足够才判钱包受限）；
  - `ProxyPool._maybeUnban`：`markBanned` 的代理到达 `PROXY_BAN_COOLDOWN_MS` 后自动解封（住宅/轮换代理出口 IP 可能已变），不再永久拉黑。
- **静默失败误报修复**：
  - `readConsensus` 交叉核验只有块高差 ≥2 才判 `state-stale`；块高相同/差 1 时先重读主节点最新值再比对，避免把正常的块边界状态变化误判为节点滞后并轮换健康节点。
  - `verifyTxOnChain` 第二节点回执为 null 时先重试（短暂等待），只有第二节点块高已越过该交易区块（≥ blk+1）且仍无回执、nonce 未推进，才记 `receipt-missing`；不再把正常的 1 块延迟当静默失败。

## 4. 测试与验证（本地回环 + 只读探测）

- 单元测试（`test/ops-modules.test.mjs`）：新增 BUSINESS / RATE_LIMITED / WALLET_REJECTED 分类与"业务错误不累计钱包证据"断言；代理池自动解封、绑定恢复、多协议（SOCKS4/4a、本地中继）测试。
- 模拟链端到端（`test/sim/scenarios.js` / `test/ops-sim-e2e.js`，现跑 S38–S51，14 个场景）：新增
  - **S46** 列表账号只出资不入场 + 按代理数生成 2 个游戏钱包并下发资金、分别经 2 个代理入场；
  - **S47** 游戏钱包缺 USDT → 出资列表账号按需补足 → 入场；
  - **S48** 未配置 `SWEEP_ACCOUNT` 时归集目标自动取游戏钱包的出资列表账号；
  - **S49** 昨日 `swept` 的游戏钱包启动时按 `GAME_WALLET_FUND_TIME` 重新注资 → 恢复调度入场；
  - **S50** 代理体检（死代理冷却、健康代理承接全部流量）+ 代理↔RPC 同区亲和 + `proxy-bindings.json` 持久化；
  - **S51** 归集安全加固：`(A)` 游戏钱包有代币但缺 BNB gas → 列表账户先预补 gas → 代币 + BNB 全部转回、资金守恒无损失；`(B)` 已隔离（quarantined）钱包资金转回列表账户但记录保持 `quarantined`（不删除、不改 swept）；
  - **S40** 更新为：钱包受限 → 旧钱包标 quarantined（不删除）→ **立即把 1000 USDT + BNB 转回列表账户** → 自动建新钱包下发 0.01 BNB + 20 USDT → 入场。
- 发行脚本模式测试（`test/sim/modes.js`）新增 **M12**（bash `--init` → `[10]` → `y` → `0`）与 **M13**（PowerShell 同流程）：验证向导内真实执行 `core.js sweep`、12 USDT + 2 FTS + 剩余 BNB 回到列表账户、`wallets.json` 标记 `swept`。
- 现有 S1–S45 全部回归通过（`MockProxy` 增加 CONNECT 支持用于体检/中继路径）；`alignment-fatris.js` 更新为 2026-12-26 官网事实（Room 3、FStar 新队列/新验签、新 ABI、`/fstar/` 浅探测）；`release-consistency.js` 更新为 v1.13.0 默认值与能力标记。
- 真实只读 / 真实许可（2026-12-26 复测，一次性随机钱包，不发交易不花钱）：
  - 链上（block 141,548,841）：V9 `roomCount=4`、room 3 `enabled=true` 10U/200 席/4 中奖、`dailyRoundLimit=22 todayRounds=22 todayRoundsDay=20813`（**今日已打满**）、`expectedRound=142`（state 0 count 0）、`circuitTripped=false`；FStar 新队列 room 0/1/2 `enabled=true`、daily 20/15/10 且今日均已用完（`roundsRemainingToday=0`）、`expectedRound=130/105/70`、`roundScheduleEnforced=true`、`circuitTripped=false`；
  - 发行版 `dist/autofts.sh --selftest`（真实网络、发行包内嵌 core.js v1.13.0）：RPC 池 6/15 节点可用、合约代码/方法探测全部通过、正确输出「房间3 今日轮次已用完 (22/22)，现在入场会 revert "Queue: daily round limit"」；exit 1 仅因一次性随机钱包 BNB=0（预期）；
  - 发行版同一份 `src/v9.js` 真实许可：Node 通道 V9 成功 / FStar `CLIENT_FORBIDDEN`；受管 Chrome 157 页面上下文 V9（round 142）与 FStar（round 130）均成功；
  - 真实链 `eth_call` 模拟 V9 `enterQueueWithPermit(3, referrer, permit, signature)`（真实许可 + 随机钱包，只读）：revert `Queue: daily round limit` —— 与链上 `todayRounds=22/22` 一致，4 参数 ABI 被合约正确识别。
  - **真实链上入场 / 授权 / 归集 / 重新注资 / 代付转账仍未发送真实交易**（无资金钱包；见 UNVERIFIED.md）。

## 5. 未验证 / 推断项（摘要）

- 真实代理供应商（多协议、认证、稳定性、IP 质量）与真实受管浏览器经本地中继走代理打开 fatris.fans 的完整链路未在真实代理上测过（中继/隧道协议在本地回环验证）。
- 真实链上的游戏钱包生成 / 资金下发 / 按需补足 / 日终归集 / 次日重新注资（本版只做模拟链与单元验证，未发真实交易）。
- 真实链上 `enterQueueWithPermit` 通过许可校验后到扣款/入队这一段：今日 V9 room 3 已达每日 22 场上限（合约在许可校验之前先 revert `daily round limit`），FStar 今日额度也已用完，因此本轮只验证到「真实许可签发 + 合约识别 ABI + 业务状态 revert 一致」，未能实际执行到许可校验/扣款；需在有开放轮次时用真实资金钱包小额实测。
- FStar 许可 API 需浏览器页面上下文（真实 Chrome 已通过）；真实带代理中继的浏览器页面许可链路未在真实代理上测。
- fatris 线上"钱包受限"的真实响应形态与阈值、真实 CAPTCHA 触发阈值未变（见 UNVERIFIED.md）。
- 完整清单见 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)，测试明细见 [docs/TEST-REPORT.md](docs/TEST-REPORT.md)，升级迁移见 [docs/MIGRATION.md](docs/MIGRATION.md)。
