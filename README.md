# FTS Queue Bot · Fatris 自动排队助手

致 Fatris 官方与所有 FTS Queue Bot 用户的一封道歉信

各位玩家、Fatris 官方团队：

我是 FTS Queue Bot 的作者。今天写下这封信，是想就这个工具在 12 月 21 日之后彻底失效一事，向大家郑重道歉。

FTS Queue Bot 已经无法继续使用了。

这不是一次普通的“版本落后”，而是一次结构性的断裂。Fatris 官方在 12 月 21 日的更新中将队列主键从 VITE_P2_QUEUE 对应的 V8 切换到了 V9，V8 被降级为 LEGACY_QUEUE_V8。这个工具从一开始就是围绕旧队列的合约接口、状态机和交互节奏构建的，队列主键切换意味着底层依赖被连根拔起。我在发现问题后做了所有能做的尝试，包括借助 AI 辅助反复修改、对照 V9 的链上行为重构逻辑，但最终没有产出一个可以稳定运行的版本。AI 在代码生成层面帮了忙，但在“理解一个闭源 dApp 在新队列下的完整行为”这件事上，它没有能力替我跨过去。我承认自己力竭了。

对于 Fatris 官方，我需要单独说一句对不起。这个工具的设计初衷是帮助玩家减少重复操作，但它的存在客观上可能给官方队列带来过非预期的负载或干扰。无论官方是否曾对此表达过关切，我都为可能造成的麻烦致歉。自动化工具与游戏规则之间的边界，本应由我来更谨慎地对待。

对于 使用过这个工具的玩家，我更没有立场为自己辩解。你们信任的是一个“能跑起来”的承诺，而我在承诺无法兑现之后，能做的只有把仓库保持开放。仓库已经公开，代码、提交历史、Issue 和所有尝试过的修复记录都在里面。我知道这不等同于一个可用的工具，但如果有人想了解它是怎么构建的、为什么在 V9 面前失效、或者想沿着某条思路继续往下走，这些材料至少是完整的。我不指望它成为什么“遗产”，它只是一份诚实的记录。

最后，关于这个项目，我不会假装它还有“未来版本”。V9 的接口和行为需要真实环境下的持续验证，而我目前不具备完成这件事的条件。我能做的，是不删除、不隐藏、不把失败包装成“暂停维护”。它失败了，我对此负责。

谢谢你们曾经用过它，也谢谢你们的耐心。

0041995
FTS Queue Bot 作者

> 🎮 **游戏地址：[https://fatris.fans/dapp/game](https://fatris.fans/dapp/game)**
>
> 帮你自动排队、自动领退款和 FTS 空投、自动处理中奖额度的本地小工具。
> 不托管资金、不抽成、不联网上传私钥。
>
> **当前版本：v1.14.0**（多代理设置引导 [11] 代理管理：查看/添加/编辑/删除/清空/体检/代理池设置/换 IP 设置/RPC 地域映射；代理延迟速度优先 + 代理↔RPC 同地域、钱包数按有效代理数生成、时间窗容量 C 约束；官方每日限制标记一天(次日 UTC+8 自动取消) + 1000 个储备钱包账号(不调用/按需启用/自动补足)；安全删除生成钱包（链上确认无矿机/无币/已无法参加游戏）+ `--cleanup`/`--miners`/`--proxy-test`；IP 被封立即同代理换 IP/切换代理/VPN 重拨；V9+FStar 子母币矿机扫描/保护/选择账号提前撤仓/选择账号转出(向导 [12] 矿机与钱包守护)；隔日空闲补转出 + 转入/转出互斥 + 时间记录；默认抢位区间放宽为 0~220。详见 [RELEASE_NOTES.md](RELEASE_NOTES.md) 与 [docs/TEST-REPORT.md](docs/TEST-REPORT.md)）

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Latest Release](https://img.shields.io/github/v/release/0041995/FTS-Queue-Bot)](https://github.com/0041995/FTS-Queue-Bot/releases/latest)

---

## 🆕 v1.14.0 更新（2026-12-26，基于 v1.13.0）

**原地升级**：`--update` 或覆盖 `autofts.sh` / `autofts.ps1`；旧 `config.json` / `wallets.json` 自动兼容；扩展附件名为 `autofts-extension-1.14.0.crx` / `autofts-extension-1.14.0.zip`（固定 ID 不变）。**行为变化请先读**：① 达到官方每日场次限制（不只是封号）也会把该钱包标记为 `daily_limited`，只标记当天，次日 UTC+8 00:00 自动取消；② 默认生成并储备 1000 个储备钱包账号（`WALLET_RESERVE_COUNT=1000`，`ENABLED=false` / `STATUS=reserve`，不调用、不注资、不参与钱包数/出资），在岗钱包被封或删除时按需启用并自动补足；③ 自动安全清理不可用生成钱包默认开启（必须链上确认无任何矿机、无任何币、已无法参加游戏，列表账号/储备账号/矿机保护期内账号永不删除）；④ 代理默认速度优先调度，IP 被封立即换 IP（同代理换 IP → 切换其他代理 → VPN 重拨 → 放弃），`PROXY_FALLBACK_DIRECT` 仍默认 `false`；⑤ 默认抢位人数区间由 30/60 放宽为 **0/220**，尽量不因人数区间错过入场。

> 记号：**已验证** = 本地模拟链 / 单元测试 / 本地回环 mock 实际通过；**推断 / 待验证** = 未在真实环境核对（见 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)）。自动测试不访问真实生产许可接口、不发真实交易、不花真钱。

### 1）多代理设置与用户引导（[11] 代理管理，参照账号管理）

- `--init` 主菜单新增 **[11] 代理管理**（bash 与 PowerShell 两套向导一致）：
  - `[1] 查看代理列表`：展示序号、类型（住宅/机房/移动/未知）、地域、名称、绑定 RPC、同代理换 IP 是否已配置、超时、TLS 设置；**凭据一律隐藏**（只显示 `//***@` 掩码与“已配置”）。
  - `[2] 添加代理`：逐步引导填写代理 URL（`http://`/`https://`/`socks5://`/`socks5h://`，可带 `user:pass@` 凭据，输入不回显）、类型 `residential/datacenter/mobile/unknown`、地域标记（如 `jp/us/hk`）、名称、绑定 RPC 节点、单请求超时、是否跳过 TLS 校验、TLS SNI、同代理换 IP URL（可选，输入不回显）、换 IP 后等待毫秒；保存时通过标准输入 JSON 交给 `wadmin proxy-add`，不进命令行参数、不打印密码/换IP地址。
  - `[3] 编辑代理`：按序号修改类型/地域/名称/rotateUrl/rotateDelayMs/timeoutMs/rpcNodes/tlsInsecure/sni。
  - `[4] 删除代理` / `[5] 清空代理池`：带确认提示。
  - `[6] 代理体检与出口 IP`：调用 `node core.js proxy-test`（等价命令行 `--proxy-test`），逐个测试 HTTPS 隧道连通、延迟与出口 IP；结果写回代理池，延迟越低越优先；不输出凭据或换 IP 地址。
  - `[7] 代理池设置`：引导修改 `PROXY_CAPACITY_C`（每代理安全容量 C，默认 6）、`PROXY_WINDOW_MS`（默认 600000）、`PROXY_COOLDOWN_MS`（默认 300000）、`PROXY_BAN_COOLDOWN_MS`（默认 3600000）、`PROXY_STRICT`（严格模式，默认关）、`PROXY_FALLBACK_DIRECT`（回退直连，默认关；界面明确提示会暴露真实 IP 不建议开）、`PROXY_HEALTHCHECK`、`PROXY_HEALTH_TIMEOUT_MS`、`PROXY_ATTRIBUTION`、`PROXY_BAN_MIN_WALLETS`、`PROXY_WALLET_BAN_PROXIES`、`PROXY_ATTRIBUTION_WINDOW_MS`、`PROXY_BINDINGS_FILE`、`CAPACITY_POLICY`（warn/throttle/block，默认 warn）、`CAPACITY_ACK`。
  - `[8] 换 IP 设置`：`IP_ROTATE_ENABLED`、`IP_ROTATE_MODE`（auto/same/switch/vpn）、`IP_ROTATE_CHECK_URL`、`IP_ROTATE_TIMEOUT_MS`、`IP_ROTATE_DELAY_MS`、`IP_ROTATE_MIN_INTERVAL_MS`、`IP_ROTATE_MAX_ATTEMPTS`、`IP_ROTATE_VERIFY`、`VPN_ROTATE_COMMAND`（输入不回显，摘要只显示“已配置（隐藏）”）与 `VPN_ROTATE_TIMEOUT_MS`。
  - `[9] RPC 地域映射`：输入 `URL=region,URL=region`（如 `https://bsc-dataseed.binance.org=jp,https://rpc.ankr.com/bsc=us`），格式校验后保存为 `RPC_REGION_MAP` JSON；输入 `-` 清空。
- 命令行/账号管理同源子命令：`node core.js wadmin proxy-list` / `proxy-list-text` / `proxy-add`（stdin JSON 或每行一个代理）/ `proxy-edit <idx> <field> <value>` / `proxy-del <idx>` / `proxy-clear`；`wadmin inspect <idx>` 返回矿机保护/每日限制/待转出/时间戳等详情；`wadmin list`/`list-text` 标出储备、每日限制、矿机保护、待转出状态。

### 2）代理与钱包、RPC 配合提速（速度最快且正常参加）

- **延迟优先调度**：`src/v9/ops/affinity.mjs` 的 `AffinityScheduler` 默认 `speedFirst=true`，按代理延迟从低到高排序，再结合同代理容量 C 与冷却约束选择；`healthCheckProxies` 与 `proxy-test` 把实测延迟写回 `ProxyPool`；业务路径与健康检查使用同一份延迟数据。
- **代理 ↔ RPC 同地域**：`RPC_REGION_MAP` 将 RPC 节点标记地域，调度时为代理优先选择同地域 RPC（`rpcFor`）；未配置时按实测延迟自动排序。
- **钱包数按有效代理数生成**：游戏钱包数量 = 有效代理数 × `GAME_WALLETS_PER_PROXY`（默认 1），且受每代理容量 C 约束；储备钱包不计入有效代理/在岗数量。
- **容量与封禁保护**：每个代理在时间窗内最多承载 C 个钱包，超限按 `CAPACITY_POLICY`（warn/throttle/block）处理；多钱包同代理异常可归因到整段代理封禁冷却；`PROXY_STRICT` 开启时无可用代理就等待，绝不静默回退直连。

### 3）每日限制标记（只标一天）+ 1000 个储备钱包

- **官方每日限制也标记**：除封号/受限判断外，V9 与 FStar 入场返回官方每日限制（如 `daily round limit`、`roundsRemainingToday=0`、每日限额/次数用尽等）时，把钱包标为 `STATUS=daily_limited`，写入 `DAILY_LIMITED=true`、`DAILY_LIMITED_SCOPE`（`v9`/`fstar`/`all`）、`DAILY_LIMITED_AT`、`DAILY_LIMITED_UNTIL`（默认到次日 UTC+8 00:00，可用 `WALLET_DAILY_LIMIT_TTL_MS` 调整上限）。只标记当天；启动与周期任务在到期后自动清除标记恢复入场（不会当成封号，不会转出/删除资金）。可通过 `WALLET_DAILY_LIMIT_MARK` 开关。
- **储备 1000 个钱包账号**：`WALLET_RESERVE_COUNT=1000`（向导 [12]→[5] 可改），启动时若不足自动生成并加密写入 `wallets.json`：`ENABLED=false`、`STATUS=reserve`、`RESERVE=true`、`ORIGIN=reserve`、`ROLE=game`；不参与调度/入场/领取/出资/统计，不会被注入资金。在岗游戏钱包被封/隔离/删除时按需把储备提升为 `active` 并补足；`WALLET_RESERVE_REFILL=true` 保持储备数量稳定。实际调用仍只调用原有数量的在岗游戏钱包（按有效代理数生成），储备账号默认不调用。
- `wadmin del`/`wadmin clear` 对生成的钱包默认拒绝（`clear` 还会检查矿机保护），需要显式 `--force` 或先走链上核实的 `core.js cleanup`。

### 4）记录时间、隔日空闲补转出、转入/转出互斥

- 每个钱包记录关键时间：`LAST_FUNDED_AT`（最近转入/注资）、`SWEPT_AT`（最近转出/归集）、`LAST_SWEEP_AT`、`PENDING_SWEEP` 等；`wadmin inspect <idx>` 可查看。
- **隔日补转出**：当天该转出但因繁忙/窗口错过没转出的钱包，次日空闲时由 `sweepAllWallets` 补转出（`SWEEP_IDLE_RETRY=true`，重试间隔 `SWEEP_RETRY_MS`）；失败保留资金并标记 `PENDING_SWEEP=true`，下次空闲重试；可在主循环/启动空闲时触发。
- **转入/转出互斥**：`OPS.transferBusy` 以钱包地址加锁；转入（注资/补 gas/补门票）与转出（归集/补转出/隔离转回）同一钱包互斥，等待上限 `TRANSFER_BUSY_TIMEOUT_MS`，避免“刚转入又被转走”或“转出中途被注资”的矛盾；转出规则与每日归集一致（先代币后 BNB、预留 gas、只转游戏钱包、列表/资金账户永不转出）。

### 5）IP 被封立即换 IP（脚本内判断 + 立即执行）

- **判断**：许可/入场请求出现 IP 级封禁（HTTP 403/429/451、`nginx 403`、出口 IP 变化等）或钱包封禁/受限归因到代理时，触发换 IP；业务失败仍不误判。
- **换 IP 策略**（`IP_ROTATE_MODE`，默认 `auto`）：
  1. `same`：调用当前代理的 `rotateUrl` 同代理换 IP（等待 `rotateDelayMs`/`IP_ROTATE_DELAY_MS`，再经 `IP_ROTATE_CHECK_URL` 验证出口 IP 变化；`IP_ROTATE_VERIFY=false` 可跳过校验）；
  2. `switch`：切换到其他可用代理（优先未封禁/低延迟）；
  3. `vpn`：执行 `VPN_ROTATE_COMMAND` 做本机/VPN 重拨并验证出口 IP 变化（`VPN_ROTATE_TIMEOUT_MS`）；
  4. 都不可用或达到 `IP_ROTATE_MAX_ATTEMPTS` → 停用该出口并告警，不回退真实 IP（除非显式 `PROXY_FALLBACK_DIRECT=true`）；`auto` 按上述顺序自动尝试，受 `IP_ROTATE_MIN_INTERVAL_MS` 最小间隔限制。
- 直连模式（无代理池）下检测到 IP 被封时，若有 `VPN_ROTATE_COMMAND` 则执行 VPN 重拨换本机出口 IP，否则明确告警提示配置代理/rotateUrl/VPN。

### 6）矿机扫描、选择账号提前撤仓、选择账号转出（V9 母币 + FStar 子币）

- **扫描**：`MINER_TRACK=true`（默认）定时（`MINER_SCAN_MS`，并发 `MINER_SCAN_CONCURRENCY`）及手动 `node core.js miners scan` 扫描所有游戏钱包的矿机相关链上状态：V9 `PositionVault`、V9 `gameLockV7` / legacy `gameLockV7`、legacyMining/v8 矿机、FStar `PositionVault` / `miningVault`，以及对应 LP pair 余额/总供应量；写入 `MINER_ACTIVE`、`MINER_UNTIL`（按 `MINER_RELEASE_DAYS=100` 释放期/链上结束时间取较晚者）、`MINER_LAST_SCAN_AT`。
- **保护**：`MINER_ACTIVE=true` 或 `MINER_UNTIL` 未到期（矿机释放结束前）的钱包**严禁删除**：自动清理、`wadmin del`、`wadmin clear` 一律拒绝；`wadmin inspect` 返回 `minerDeletionBlock`。
- **选择账号提前撤仓**：`node core.js miners list` 列出可选游戏钱包（不含列表/储备/已删除/受保护列表账号；已隔离钱包也可选以回收资产），`node core.js miners withdraw --select 1,3` 或 `--select all`（可加 `--dry-run` 演练）。按链上仓位调用撤仓（V9 `withdrawPosition` / 游戏锁仓 `withdrawGameLP` / FStar `withdrawPosition` / 旧矿机撤仓），最小成交额按 `MINER_WITHDRAW_SLIPPAGE_BPS=200`（2%）与 LP 储备/总供应量计算滑点保护；撤仓后重新扫描，仓位关闭则解除保护（但矿机释放期字段仍按链上实际结束时间保护）。该逻辑同时有向导 **[12] 矿机与钱包守护 → [2] 选择账号提前撤仓**（支持多选/全选与演练）。
- **选择账号转出**：`node core.js miners sweep --select 1,3|all` 或向导 **[12]→[3]**，规则同每日归集（转回各自列表账户，先代币后 BNB，预留 gas）；列表账号永不发送转出。

### 7）安全删除钱包（链上完全核实）

- 只有**脚本生成/托管的游戏钱包**才可能被删除；删除前逐项链上核实：① 无任何矿机仓位（V9/FStar 子母币 + 旧矿机/游戏锁仓）；② 无任何该脚本跟踪的代币余额（USDT/FTS/FSTAR 等）且 BNB 余额为 0；③ 已无法参加游戏（`quarantined`/已隔离、失效/受限等不可入场状态）；④ 不在矿机保护期内、不是储备/列表/资金账户。任一不满足即保留并记录原因。
- 自动清理默认开启（`WALLET_AUTO_DELETE=true`，周期 `WALLET_CLEANUP_MS=600000`，启动延迟 `WALLET_CLEANUP_INITIAL_DELAY_MS=60000`）；手动 `node core.js cleanup --dry-run` 先预览，`node core.js cleanup` 执行；向导 **[12]→[4]** 同样先预览再确认。每次删除写 `logs/alerts.jsonl` 留痕（`wallet-deleted`，含地址、原因、时间）；成功删除后必要时补足储备钱包。

### 8）不合理的旧设定修正

- 默认抢位人数区间从 `30~60` 放宽为 **`0~220`**（`SNIPE_MIN_COUNT=0`、`SNIPE_MAX_COUNT=220`；向导默认/恢复默认同步），避免人数区间过滤导致正常场次被错过。
- 代理选择从“仅绑定/顺序”改为延迟优先且保留容量与同地域 RPC 加速；代理失败默认不回退直连；每日限制不再等同封号，只标记一天；每日限制/封号均不会直接丢弃钱包，先安全转出资金并区分可恢复状态。
- `wadmin del`/`clear` 默认增加护栏，防止误删仍有矿机/资金/在用的生成钱包；转出与转入互斥避免资金抖动。

### 9）新命令 / 新配置 / 快捷入口汇总

| 入口 | 说明 |
|---|---|
| `bash autofts.sh --cleanup [--dry-run]` / `powershell -File autofts.ps1 --cleanup` | 安全清理不可用生成钱包（先预览） |
| `--miners scan|list|withdraw --select 1,3|all [--dry-run]|sweep --select ...` | 矿机扫描/列表/提前撤仓/按账号转出 |
| `--proxy-test` | 代理体检（隧道/延迟/出口 IP，不打印凭据） |
| `node core.js wadmin proxy-*` | 代理增删改查（向导 [11] 与 CLI 同源） |
| 向导 `[11] 代理管理` / `[12] 矿机与钱包守护` | 两套脚本（bash / PowerShell）一致；账号管理仍为 `[1]` |
| 测试 | `test/ops-modules.test.mjs` 34 项、`test/ops-sim-e2e.js` S38–S58（含 S52 储备 / S53 每日限制 / S54 补转出 / S55 清理 / S56 矿机 / S57 换IP / S58 代理速度）、`test/sim/modes.js` M1–M15（含 M14/M15 新向导）、`test/run-all.js` 24 套 |

新增配置项（`config.example.json` 已含默认值）：`WALLET_DAILY_LIMIT_MARK/TTL_MS`、`WALLET_RESERVE_COUNT/REFILL`、`WALLET_AUTO_DELETE/CLEANUP_MS/INITIAL_DELAY_MS`、`SWEEP_IDLE_RETRY/RETRY_MS`、`TRANSFER_BUSY_TIMEOUT_MS`、`IP_ROTATE_ENABLED/MODE/CHECK_URL/TIMEOUT_MS/DELAY_MS/MIN_INTERVAL_MS/MAX_ATTEMPTS/VERIFY`、`VPN_ROTATE_COMMAND/TIMEOUT_MS`、`V9_POSITION_VAULT_ADDR`、`V9_GAME_LOCK_V7_ADDR`、`V9_LEGACY_GAME_LOCK_V7_ADDR`、`FSTAR_POSITION_VAULT_ADDR`、`FSTAR_MINING_VAULT_ADDR`、`V9_PAIR_ADDR`、`FSTAR_PAIR_ADDR`、`MINER_TRACK/SCAN_MS/SCAN_CONCURRENCY/RELEASE_DAYS/WITHDRAW_SLIPPAGE_BPS`。

---

## 🆕 v1.13.0 更新（2026-12-26，基于 v1.12.0）

**原地升级**：`--update` 或覆盖 `autofts.sh` / `autofts.ps1`；旧 `config.json` / `wallets.json` 自动兼容；扩展附件名为 `autofts-extension-1.13.0.crx` / `autofts-extension-1.13.0.zip`（固定 ID 不变）。**行为变化请务必阅读**：① 用户添加的列表账号从本版起是**资金账户（只出资、不再直接入场）**，真正入场的是脚本按代理数自动生成并添加的**游戏钱包**；② 日终归集（`SWEEP_ENABLED`）与次日重新注资默认开启；③ `PROXY_FALLBACK_DIRECT` 默认改为 `false`（代理失败不再回退直连）。既有架构保留：许可签发链（challenge → personal_sign → session → permit → enterQueueWithPermit）、节点池 / nonce 管理、验证码回落、安全护栏、三平台脚本与可选 MV3 扩展（固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`）。

> 记号：**已验证** = 本地模拟链 / 单元测试 / 本地回环 mock / 2026-12-26 真实只读探测实际通过；**推断 / 待验证** = 未在真实环境核对（见 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)）。自动测试不访问真实生产许可接口、不发真实交易、不花真钱。

### 1）官网对齐（2026-12-25/26 实测官网 bundle 与链上只读）

- **V9 主房已切到 Room 3（10U · 200 席 · 4 中奖）**：`/api/scheduler-admin/public-config` 与链上 `roomConfigs(3)` 均为 `enabled=true`（Room 0/2 停用，Room 1 仅 15:00/20:00 开）；旧版默认 `ROOMS=[0,1,2]` 永远看不到正在开场的 Room 3 → "无法识别入场"。现在默认 `ROOMS=[0,1,2,3]`（向导默认与可选范围 0–15 同步），并新增 `ROOMS_AUTO=true`：启动与每 5 分钟按链上 `roomCount()` 自动纳入全部房间并打印各房间状态（`[官网对齐] …`）。
- **FStar 已换新队列**：`FSTAR_QUEUE_ADDR` 默认改为 `0xDAaC64BCa20392279530D0f484185ea4E720a744`（官网 `VITE_LOTTERY_QUEUE`）、`FSTAR_ENTRY_VERIFIER_ADDR` 默认 `0x8f20Ad9877E696e6637e64C9c6EE02768472307D`；旧队列 `0x2DC7…` 链上已 `enabled=false` / `roundsRemainingToday=0`（成为 `VITE_LEGACY_LOTTERY_QUEUES`）。站点浅探测现在**同时抓 `/fstar/` 门户**（才能发现 FStar 新队列），FStar ABI 补齐 `roundScheduleEnforced / settleOrRefundTimeout / refundStuckVrf`。
- 站点探测 / 合约同步的 UA 改为普通浏览器 UA（旧版自报 `FTS-Bot-Contract-Sync` 易被风控针对）；官网绑定 API 查询同样带浏览器 UA。

### 2）列表账号只出资不入场；游戏钱包由脚本按代理数生成并添加

- 钱包分两类：**资金账户 = 列表账号**（用户添加进 `wallets.json` 的账号；`wadmin add` 现在写入 `ROLE=list`；没有 `ROLE=game` / `MANAGED` / `ORIGIN=auto-created` 的一律视为资金账户）：**只提供资金，严禁直接入场**（不抢单、不组矿机、不参与 FTS 买卖）；领取循环仍保留（只领回该账号自己的退款/空投，不算游戏）。
- **游戏钱包**（脚本生成：`ROLE=game`、`ORIGIN=auto-created`、`MANAGED=true`，记录出资账户 `FUNDED_BY/SOURCE`）：真正参与 V9 / FStar 入场。
- **按代理数生成（不是固定数值）**：启动时目标 = 可用代理 P × `GAME_WALLETS_PER_PROXY`（默认 1），且不超过 P × 每代理安全容量 C；直连（未配 `PROXY_POOL`）按 P=1 算。`WALLET_AUTO_CREATE=true`、`WALLET_PROVISION=true` 默认开；资金账户余额不足时按可负担数量生成并明确提醒；活跃游戏钱包多于目标时提醒"代理数量不足"。生成后由资金账户下发 `WALLET_FUND_BNB` + `WALLET_FUND_USDT`（+ `WALLET_FUND_FTS`），每个游戏钱包粘性绑定一个代理出口。
- **按需补足**（`GAME_WALLET_TOPUP=true`）：游戏钱包入场前缺 USDT / FTS / BNB gas 时，由它的出资资金账户按差额补足（只动列表账号的钱，不动其它游戏钱包；失败/无资金账户会明确告警）。
- **日终归集回列表账号**（`SWEEP_ENABLED=true` 默认开）：每日 `SWEEP_TIME`（默认 23:55 UTC+8）把每个游戏钱包的 USDT / FTS / FSTAR + 剩余 BNB 转回 `SWEEP_ACCOUNT`；未配置时自动转回它自己的出资列表账号（`FUNDED_BY/SOURCE`，再退回 `WALLET_PARENT_ACCOUNT`）。列表/资金账户永远受保护、永不被归集。
- **归集前 gas 预补（不把钱卡在游戏钱包里）**：归集某个游戏钱包前，若它还有代币但 BNB 不够付「代币归集 + 最后 BNB 归集」的 gas，会先由它的列表账户补一小笔 BNB（补到 1.5× 所需 gas，`[归集] 预补 gas: …`），多余部分随 BNB 归集一起回到列表账户。否则代币转账会因没 gas 失败，钱只能留在游戏钱包里等下次。
- **次日重新注资**（`GAME_WALLET_DAILY_REACTIVATE=true`，`GAME_WALLET_FUND_TIME` 默认 08:50 UTC+8）：昨日已归集（`STATUS=swept/empty`）的游戏钱包到点由资金账户重新下发 BNB gas + USDT 门票（+ FTS），恢复 `STATUS=active` 后重新进入当天调度。判定基于记录里的 `SWEPT_AT` 日期（UTC+8），重启/错过整点也不会漏；注资失败每 10 分钟重试。
- **`--init` 向导 [10] 一键转回**：配置向导主菜单选 `[10] 一键转回` → 确认后立即执行 `node core.js sweep`（等价 `--sweep`），把脚本新建/托管的游戏钱包全部资金（先 USDT/FTS/FSTAR 后 BNB）转回各自的列表账户（`SWEEP_ACCOUNT` 或出资列表账号），显示每笔结果后回到菜单；bash 与 PowerShell 两套向导一致。
- **资金安全（不丢钱）**：下发 / 补足 / 归集 / 重新注资都走回执核验；归集重试前按 txHash 查链上状态（已上链不重发、在途不重发，防双花）；次日重新注资重试时先查钱包现有余额，只补缺的那项（不重复下发）；归集后游戏钱包只留 gas 预留（约 0.000001 BNB 级）或 ≤ `SWEEP_DUST.BNB`（默认 0.0001 BNB）的灰尘，这些零头仍在钱包里，下次归集超过灰尘阈值会一并转回。
- **被封禁钱包 = 标记不可进行游戏（不删除）+ 资金转回列表账户**：钱包受限判决后只把记录标 `STATUS=quarantined`（保留私钥与记录，**绝不删除**；重启后也不入场、次日不会被重新注资），并**立即**把该钱包剩余资金（先代币后 BNB，预留 gas）转回它的列表账户（`[归因] 受限钱包资金已转回列表账户 …`）。若当时归集失败（RPC 抖动等），记录保持 quarantined，之后的日终归集 / `--sweep` / 向导一键转回会继续重试；日终归集遇到 quarantined 钱包照常把资金转回，但**不会**把它的状态改成 `swept/empty`。

### 3）代理 / 网络对抗能力

- **多协议代理**：`http / https / socks4 / socks4a / socks5 / socks5h`（含用户名密码认证、默认端口、`timeoutMs`、`tlsInsecure`、`sni`；对象字段或 URL 查询串均可）。
- **每个代理出口一个独立受管浏览器**：`entry.mjs` 为每个代理起本地中继 `startLocalRelay`（127.0.0.1 无认证 HTTP 代理 → 上游代理认证/隧道）＋ 独立 user-data-dir 的 Chrome（`--proxy-server` 指向本地中继、禁 QUIC、禁 WebRTC 非代理 UDP）；页面、扩展、许可 API 全部走同一出口 IP；账号密码不进 Chrome 命令行 / 日志。
- `PROXY_FALLBACK_DIRECT` 默认改为 **false**：代理失败不再悄悄回退本机公网 IP（旧默认会把所有钱包挤到同一出口，连锁封号）。需要回退时显式设 `true`。
- **启动代理体检**（`PROXY_HEALTHCHECK=true`，`PROXY_HEALTH_TIMEOUT_MS=8000`）：经每个代理 CONNECT 许可 API 同源主机:端口，失败只冷却不封禁（全部失败视为探测目标不可达，不冷却）。
- **钱包→代理绑定持久化**（`PROXY_BINDINGS_FILE=proxy-bindings.json`，只存代理 id，不含凭证）＋ **代理↔RPC 同区亲和**：按 `RPC_REGION_MAP` / 代理 `region` 匹配的同区 RPC 节点绑定到该钱包（`[亲和]` 日志）。
- **归因修正**：`429/限流` → `RATE_LIMITED`（只冷却 + 轮换代理，不判钱包）；轮次变化 / 许可过期或失配 / 房间无效 / 已入场 / 会话过期 / 登录签名竞态等正常业务结果 → `BUSINESS`（**永远不是封禁证据**；旧版会归为 APP_ERROR 误判成"钱包受限"并换钱包）；被 `markBanned` 的代理到达 `PROXY_BAN_COOLDOWN_MS` 后自动解封重试。
- **静默失败误报修复**：`readConsensus` 交叉核验只有块高差 ≥2 才判滞后（1 块差/跨块正常状态变化不再误轮换健康节点）；`verifyTxOnChain` 第二节点回执缺失时先重试、并按"第二节点块高是否已越过交易区块"判定，不再把正常的 1 块延迟当静默失败。
- **FStar 许可必须走浏览器页面上下文**（2026-12-26 真实观测）：Node 最小请求头通道请求 `/api/fstar-permit` 会得到 403 `CLIENT_FORBIDDEN`「请通过官方 DApp 浏览器页面参与」，受管 Chrome 打开官方 `/fstar/` 页面上下文后正常签发；`CLIENT_FORBIDDEN` 已归类为 `BUSINESS`（不是钱包/IP 封禁证据），`BROWSER_AUTO=false` 且开启 FStar 时启动会明确告警（保持默认 `BROWSER_AUTO=true` 即可）。

### 4）v1.13.0 新增 / 变更的配置项（`config.example.json` 已含默认值）

| 配置 | 默认 | 说明 |
|---|---|---|
| `ROOMS` / `ROOMS_AUTO` | `[0,1,2,3]` / `true` | 参与房间；`ROOMS_AUTO=true` 时按链上 `roomCount()` 自动纳入全部房间 |
| `FSTAR_QUEUE_ADDR` / `FSTAR_ENTRY_VERIFIER_ADDR` | `0xDAaC…a744` / `0x8f20…307D` | 官方 FStar 新队列与新验签合约 |
| `PROXY_FALLBACK_DIRECT` | `false` | 代理失败不回退直连 |
| `PROXY_HEALTHCHECK` / `PROXY_HEALTH_TIMEOUT_MS` | `true` / `8000` | 启动时代理隧道体检 |
| `PROXY_BINDINGS_FILE` | `proxy-bindings.json` | 钱包→代理粘性绑定持久化文件 |
| `WALLET_AUTO_CREATE` / `WALLET_PROVISION` | `true` / `true` | 自动生成游戏钱包（按代理数） |
| `GAME_WALLETS_PER_PROXY` | `1` | 每个可用代理对应几个游戏钱包（受每代理容量 C 约束） |
| `GAME_WALLET_TOPUP` | `true` | 游戏钱包缺 USDT/FTS/BNB 时由出资账户按需补足 |
| `GAME_WALLET_DAILY_REACTIVATE` / `GAME_WALLET_FUND_TIME` | `true` / `08:50` | 次日重新注资时间（UTC+8） |
| `WALLET_FUND_FTS` | `0` | 创建/重新注资时额外下发的 FTS 门票额度（不足时仍按需补足） |
| `SWEEP_ENABLED` | `true` | 日终归集默认开启（归集回各游戏钱包的出资列表账号） |
| `WALLET_FUND_BNB` / `WALLET_FUND_USDT` | `0.005` / `10` | 新钱包创建/重新注资下发：BNB gas（默认与 `MIN_BNB_GAS` 对齐，首场前不必再补 gas）与一场门票 USDT |

### 5）v1.13.0 测试（本地回环 + 只读探测，不联网发交易、不花钱）

- 新增模拟链场景 **S46–S51**（`test/ops-sim-e2e.js` 现跑 S38–S51，14 个场景）：S46 列表账号只出资不入场 + 按代理数生成游戏钱包并下发资金；S47 资金账户按需补足门票；S48 归集默认目标 = 出资列表账号；S49 次日重新注资并重新入场；S50 代理体检 + 代理↔RPC 同区亲和 + 绑定持久化；S51 归集安全加固（钱包有代币缺 BNB gas → 列表账户先预补 gas 再全部转回、资金守恒无损失；quarantined 钱包资金转回但记录保持 quarantined 不删除不改 swept）。
- 发行脚本模式测试新增 **M12（bash `--init` 向导 [10] 一键转回）** 与 **M13（PowerShell `--init` 向导 [10] 一键转回）**：管道输入 `10 → y → 0`，验证真实执行 `core.js sweep`、代币与 BNB 回到列表账户、wallets.json 标记 swept。
- 单元测试新增：多协议代理（含 SOCKS4/4a）、本地中继、代理自动解封、绑定恢复、BUSINESS/RATE_LIMITED 归因分类。
- 2026-12-26 真实只读 / 真实许可核对（一次性随机钱包，**不发送交易、不花真钱**）：官网 bundle（V9 `index-B1Ka7tMp.js`、FStar `index-TpKWa63A.js`）、`/api/scheduler-admin/public-config`、链上 `roomCount/roomConfigs/expectedRound/roundsRemainingToday`（V9 与 FStar 新队列；复测时 V9 room 3 今日 22/22 已满、FStar 0–2 今日额度也已用完）；发行版同一份 `src/v9.js`：Node 通道 V9 许可成功（round 142）/ FStar 403 `CLIENT_FORBIDDEN`，受管 Chrome 157 页面上下文 V9（round 142）与 FStar（round 130）许可均成功；真实链 `eth_call` 模拟 V9 `enterQueueWithPermit` → revert `Queue: daily round limit`（与链上今日满额一致，4 参数 ABI 被合约识别）；`dist/autofts.sh --selftest` 走真实网络通过只读检查（exit 1 仅因随机钱包 BNB=0）。**真实链上入场/授权/归集/重新注资交易仍未发送**（无资金钱包；见 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)）。

## 🆕 v1.12.0 更新（2026-12-26，基于 v1.11.0）

**原地升级**：`--update` 或覆盖 `autofts.sh` / `autofts.ps1`；旧 `config.json` / `wallets.json` 自动兼容。**不配置 `PROXY_POOL` 时仍是直连单出口，行为与 v1.11.0 完全一致**；自动建钱包（`WALLET_AUTO_CREATE`）与日终归集（`SWEEP_ENABLED`）默认关闭。既有架构全部保留：许可签发链（challenge → personal_sign → session → permit → enterQueueWithPermit）、许可与链上交易解耦、节点池 / nonce 管理、验证码回落、安全护栏、三平台脚本（Windows / Linux / Termux）与可选 MV3 扩展（固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`）。

> 记号：**已验证** = 本地模拟链 / 单元测试 / 本地回环 mock 实际通过；**推断 / 待验证** = 依据已确认事实基线或公开接口形态推断，未在真实环境核对（见 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)）。全部测试不访问真实生产接口、不发真实交易、不花真钱。

### 1）多代理池与智能调度（`PROXY_POOL`）

- **配置**：`PROXY_POOL` 数组元素可为 `"http://user:pass@host:port"` / `https://…` / `socks5://[user:pass@]host:port`，或对象 `{ "url": "...", "type": "residential"|"datacenter", "region": "sg", "rpcNodes": ["https://..."] }`。未配置（默认 `[]`）= 直连单出口，不启用调度。无效条目忽略并告警；日志里代理只显示脱敏 label（**不含账号密码**）。
- **每代理状态**：可用性 / 延迟(EWMA) / 失败计数 / 冷却(`PROXY_COOLDOWN_MS` 300s) / 封禁(`PROXY_BAN_COOLDOWN_MS` 3600s) / 时间窗发证计数 / 类型 / 地域。
- **每代理安全容量 C**：滑动时间窗 `PROXY_WINDOW_MS`（600s）内每代理最多发 `PROXY_CAPACITY_C`（6）张许可（令牌桶）；用满自动换下一个健康代理；全部用满 → 本轮排队等待（`[代理调度] 可用代理时间窗发证容量已满 … 本轮排队等待冷却/轮换，不会在同一 IP 超额发证`），宁可不入场也不在同一 IP 超额发证。
- **钱包-代理-RPC 亲和**：同一钱包粘在同一代理（按最少绑定 / 剩余容量摊开）；RPC 节点通过 `RPC_REGION_MAP`（节点 URL → 地域）与代理 `region`/`rpcNodes` 匹配：同地域优先，**绝不把某地域代理配到明确不同地域的 RPC**；代理被封后迁移钱包。
- **传输层**：HTTP 代理（http 目标绝对 URI / https 目标 `CONNECT`+TLS）、HTTPS 代理、SOCKS5（RFC 1928/1929，含用户名密码认证），带超时；所有许可 API 请求经代理出口。
- **失败策略**：默认 `PROXY_STRICT=false` + `PROXY_FALLBACK_DIRECT=true` → 代理网络失败告警并降级直连；`PROXY_STRICT=true` → 抛 `PROXY_NETWORK_ERROR` 停止本轮不直连。**推断 / 待验证**：真实代理供应商连通性、HTTPS 代理与带认证 SOCKS5 的真实可用性。

### 2）基于证据的封禁归因（`PROXY_ATTRIBUTION=true`）

| 证据 | 归因 | 动作 |
|---|---|---|
| 代理返回 **nginx 裸 403**（HTML/空体、无应用层 error code） | **IP 封禁（高置信度）** | 代理 `banned` + 停用；受影响钱包迁移新代理 |
| 同代理 **≥2 个不同钱包失败** 且其中至少一个 **换干净代理后成功** | **IP 封禁/限频**（`multi-wallet-failure+recovery-on-clean-proxy`） | 同上 |
| 同一钱包在 **≥2 个干净代理**（有其它钱包成功且未被判 IP 封禁）被拒、之后无成功记录、其它钱包正常 | **钱包封禁/受限（高置信度）** | 旧钱包标 `quarantined`（不可进行游戏；保留私钥与记录不删除）→ 立即把资金转回列表账户；`WALLET_AUTO_CREATE=true` 时自动建新钱包 |
| `CAPTCHA_REQUIRED` / `CAPTCHA_FAILED` | **IP 级频控信号**（非钱包封禁证据） | 代理冷却 + 轮换；**绝不因验证码废弃钱包** |
| 应用层拒绝（非 CAPTCHA、非 nginx 裸 403） | 证据不足 | 换干净代理复核并记证据；规则凑齐前不判钱包 |
| 网络 / 5xx / 瞬态 | 不归因 | 代理失败计数 +1 |

阈值 `PROXY_BAN_MIN_WALLETS=2`、`PROXY_WALLET_BAN_PROXIES=2`、窗口 `PROXY_ATTRIBUTION_WINDOW_MS=900000`；同一判决不重复执行；证据不足不输出任何封禁结论。**推断 / 待验证**：fatris 线上真实“应用层拒绝 / 钱包受限”的状态码与响应体未公开——模拟链的 `403 {"error":"ACCESS_DENIED"}` 与 `403 {"error":"WALLET_REJECTED"}` 为**合成夹具（非 fatris 已验证错误码）**。

### 3）新钱包自动创建 + 最小运营资金（默认关闭）

- `WALLET_AUTO_CREATE=true` + `WALLET_PARENT_ACCOUNT`（母账户/列表账户，须在已加载钱包中）：钱包受限判决后自动生成新钱包（`ethers.Wallet.createRandom()`，**私钥不落日志**）→ 加密登记 `wallets.json`（`SOURCE/SOURCE 母账户、ORIGIN='auto-created'、MANAGED=true、CREATED_AT、REASON、REPLACED、STATUS='active'`）→ 从母账户下发 **最小运营资金**：`WALLET_FUND_BNB`（v1.13.0 默认 0.005 BNB，与 `MIN_BNB_GAS` 对齐，仅够 gas）+ `WALLET_FUND_USDT`（默认 10 USDT，仅够一场门票）→ 立即进入调度（领取/抢单/nonce 自愈/代理亲和绑定），下一块正常授权 + 许可 + 入场。（v1.12.0 当时旧钱包资产保留不动；v1.13.0 起列表账号=资金账户只出资不入场，受限钱包标 quarantined 后立即把资金转回列表账户，见上方 v1.13.0 章节）
- 日志：`[新钱包] 已创建并加密登记 … 私钥不落日志`、`[新钱包] 已下发最小运营 BNB gas: …`、`[新钱包] 已下发必要门票资金: …`、`[新钱包] 已进入调度 → 代理 …`。

### 4）日终资金归集（`SWEEP_ENABLED` / `core.js sweep` / `--sweep`）

- 目标：`SWEEP_ACCOUNT`（留空用 `WALLET_PARENT_ACCOUNT`）；`SWEEP_WHITELIST` 非空时目标须在白名单内。
- **只归集托管工作钱包**（`MANAGED=true` / `ORIGIN='auto-created'` / `SWEEPABLE=true` 且有私钥）；**主账户 / 列表账户 / 母账户 / 白名单 / `ROLE=list|parent|main` / `PROTECTED=true` 永不被归集**；未标记托管的手动账号默认不动。
- **顺序**：先代币（`SWEEP_TOKENS` 默认 `USDT → FTS → FSTAR`，按精确余额全额 transfer），**后原生 BNB**：`余额 − 21000 × gasPrice × SWEEP_GAS_RESERVE_PCT%(默认 130)`，不把钱包榨干。
- **灰尘跳过**：`SWEEP_DUST`（`USDT 0.0001 / FTS 0.01 / FSTAR 0.01 / BNB 0.0001`）；≤ 阈值、低于 gas 成本、余额不足 gas 预留 → 跳过；无可归集资产 → 标记 `empty`。
- **发送后校验 + 重试**：回执 `status=1` + txHash + 目标余额变化；`maxAttempts=3` 换节点重试，重试前按 txHash 查回执/tx：已上链 → 不再发；在途 → 不重发；查无 → 才重发（防双花）；`status=0` revert 不重发。
- **回写**：`STATUS='swept'|'empty' / SWEPT_AT / SWEPT_TRIGGER / SWEPT_TARGET`；运行时移出活跃调度并释放代理亲和，资源评估随之重算。
- **触发**：`SWEEP_ENABLED=true` 时每日 `SWEEP_TIME`（默认 `23:55` UTC+8）自动执行；手动 `node core.js sweep` / `bash autofts.sh --sweep` / `autofts.ps1 --sweep`。**推断 / 待验证**：真实链归集未发送真实交易；固定 gasLimit（代币 65000 / BNB 21000）与 1.3× gas 预留是否足够属推断。

### 5）节点静默失败检测与切换（`SILENT_FAIL_DETECT=true`）

- **类型**：`empty-result`（200 但 result 为空/`0x`/null）、`malformed-result`、`rate-limit-as-success`（200 限流/error 对象）、`receipt-missing`、`receipt-status-zero`、`nonce-not-advanced`、`state-stale`、`state-mismatch`、`tx-hash-mismatch`。
- **发出后核验**：回执 `status=1` + txHash + 第二节点复核 + 本节点 `latest nonce > 交易 nonce`（原始 `eth_getTransactionCount`，绕过 ethers 250ms 请求缓存）；不通过 → 标记节点静默 + 冷却（`SILENT_FAIL_COOLDOWN_MS` 60s）+ 切换 + 对账。
- **确认超时对账**（`tx.wait` 超时 ≠ 失败）：按 txHash 回执 → `latest/pending` nonce → `eth_getTransactionByHash`：`confirmed`（回执被隐藏但 nonce 已推进）→ 换节点按 txHash 取回执记成功、**绝不重发**；`reverted` → 失败；`dropped`（无回执、nonce 未推进、无此 tx）→ 冷却切换后**用同 nonce 重发到备用节点**；`pending/unknown` → 不重发。
- **读取交叉核验**：`expectedRound / roomConfigs / roundInfo / circuitTripped / 余额与授权` 等关键读主节点 + 第二健康节点复核；不一致时比较块高，落后一方标 `state-stale` 并冷却切换（主节点滞后则 `mgr.rotate()`），采用较新结果；块高相同只告警不封禁。
- 日志：`[静默失败] 节点 … receipt-missing: sendRaw 返回 hash 但链上无回执且 nonce 未推进 …`、`… tx.wait 超时但链上已确认(nonce 已推进/回执被节点隐藏) …`、`已确认(按 txHash 换节点核验)`、`[静默失败] 节点 … state-stale: expectedRound …块高落后 …`、`已切换节点: …`。

### 6）Gas 节省、统计与异常告警

- **默认不加速**：`GAS_ACCELERATE=false` → 重试不加价；仅显式开启时重试加价 30% 且仍受 `GAS_MAX_GWEI` 封顶。
- **动态 / 保守 gasPrice**：`GAS_GWEI=null`（自动）= `min(链上 eth_gasPrice × GAS_MULT, GAS_MAX_GWEI)` 且 ≥ `GAS_MIN_GWEI`；固定 `GAS_GWEI=0.05` 为默认，同样受上下限约束；`GAS_MULT / GAS_MIN_GWEI / GAS_MAX_GWEI` 现可从 `config.json` 或环境变量设置。
- **精确 gasLimit**：只用外部 RPC `estimateGas`（不依赖返回 403 的 `/api/v9-rpc`）：`estimateGas × GAS_LIMIT_BUFFER%(105)` 封顶 `GAS_LIMIT_CAP`(800000)。
- **不重复 approve**：`allowance ≥ 门票` 直接跳过授权；`estimateGas` 预检业务 revert（已入场/已满/每日上限）→ `预检未通过(业务状态，正常)`，**零广播不白烧 gas**。
- **统计 / 告警**：每笔确认成功的交易记入 `gas-stats.json`（`{days:{'YYYY-MM-DD'(UTC+8):{wallets:{addr:{txCount,gasUsed,gasWei}}, totalGasUsed, totalWei}}}`）；日阈值 `GAS_DAILY_ALERT_BNB`（默认 0.01，或 `GAS_DAILY_ALERT_WEI`）与尖峰倍数 `GAS_SPIKE_FACTOR`(5) 触发 `[GAS-ALERT] 异常 gas 消耗(daily-limit-exceeded|spike): …`。

### 7）资源不足提醒与容量策略（P × C vs W）

- `P` = 可用代理数（未配置代理池按直连单出口 P=1）、`C` = `PROXY_CAPACITY_C`(6)、`W` = 活跃钱包数；`P × C < W`（或 `CAPACITY_WINDOW_DEMAND > P × C`）→ 告警：
  `[ALERT][CAPACITY] 资源不足: 可用代理 P=…, 活跃钱包 W=…, 每代理安全容量 C=… -> 承载上限 … < 需求 …; 缺口 N 个发证位(需再补 X 个代理 或 减少 Y 个钱包); …风险说明… (触发: startup|proxy-banned|wallet-quarantined|wallet-swept)`，同时写入 `logs/alerts.jsonl`（含 P/W/C/缺口/建议/策略/动作/消息全文）。
- **策略 `CAPACITY_POLICY`**：`warn`（默认，仅告警继续；调度器仍按 C 排队不超额）/ `throttle`（只放行前 P×C 个钱包，其余排队 `[CAPACITY] 代理容量不足: 该钱包排队等待 (P=… C=… W=…; 策略=throttle)`，容量恢复自动放行）/ `block`（启动资源不足 → `[CAPACITY] 资源不足，按策略阻止启动 (CAPACITY_POLICY=block)` 并 **exit 31**，零交易零许可；`CAPACITY_ACK=true` 可确认继续）。
- 启动 / 代理被封 / 钱包隔离 / 钱包归集时动态重估；资源恢复输出 `[CAPACITY] 资源恢复充足: …`。

### 8）v1.12.0 新增配置项（`config.example.json` 已含默认值）

| 配置 | 默认 | 说明 |
|---|---|---|
| `PROXY_POOL` | `[]` | 代理数组（字符串或 `{url,type,region,rpcNodes}`）；空 = 直连 |
| `PROXY_CAPACITY_C` / `PROXY_WINDOW_MS` | `6` / `600000` | 每代理时间窗安全容量 C 与窗口 |
| `PROXY_COOLDOWN_MS` / `PROXY_BAN_COOLDOWN_MS` | `300000` / `3600000` | 代理冷却 / 封禁冷却 |
| `PROXY_STRICT` / `PROXY_FALLBACK_DIRECT` | `false` / `true` | 代理网络失败：严格停止 / 告警后直连回退 |
| `PROXY_ATTRIBUTION` / `PROXY_BAN_MIN_WALLETS` / `PROXY_WALLET_BAN_PROXIES` / `PROXY_ATTRIBUTION_WINDOW_MS` | `true` / `2` / `2` / `900000` | 封禁归因开关、阈值与窗口 |
| `RPC_REGION_MAP` | `{}` | RPC 节点 URL → 地域（与代理 region/rpcNodes 匹配） |
| `CAPACITY_POLICY` / `CAPACITY_WINDOW_DEMAND` / `CAPACITY_ACK` | `'warn'` / `0` / `false` | 资源不足策略（warn/throttle/block）、窗口需求、block 确认 |
| `WALLET_AUTO_CREATE` / `WALLET_PARENT_ACCOUNT` / `WALLET_AUTO_FUND` / `WALLET_FUND_BNB` / `WALLET_FUND_USDT` | `false` / `''` / `true` / `0.003` / `10` | 自动建钱包与最小运营资金 |
| `SWEEP_ENABLED` / `SWEEP_ACCOUNT` / `SWEEP_WHITELIST` / `SWEEP_TOKENS` / `SWEEP_DUST` / `SWEEP_GAS_RESERVE_PCT` / `SWEEP_TIME` / `SWEEP_CHECK_MS` | `false` / `''` / `[]` / `['USDT','FTS','FSTAR']` / `{...}` / `130` / `'23:55'` / `30000` | 日终归集 |
| `SILENT_FAIL_DETECT` / `SILENT_FAIL_THRESHOLD` / `SILENT_FAIL_COOLDOWN_MS` | `true` / `2` / `60000` | 静默失败检测 / 阈值 / 节点冷却 |
| `GAS_ACCELERATE` / `GAS_DAILY_ALERT_BNB` / `GAS_SPIKE_FACTOR` / `GAS_STATS_FILE` | `false` / `0.01` / `5` / `'gas-stats.json'` | Gas 加速、异常告警与统计文件 |
| `GAS_MULT` / `GAS_MIN_GWEI` / `GAS_MAX_GWEI` | `1.25` / `0.01` / `10` | 动态 gas 系数与上下限（`config.json` 或 env 均可设） |

启动摘要新增：`[v1.12.0] 多代理调度=… | 封禁归因=… | 容量策略=… | 静默失败检测=… | Gas 统计=开 | 自动建钱包=… | 日终归集=…`；`validateCfg` 对全部新字段做边界校验。

### 9）v1.12.0 测试（本地回环，不联网、不花钱）

- `node test/ops-modules.test.mjs`（26 项）：ProxyPool / AffinityScheduler / BanAttributor / evaluateCapacity / 静默失败分类·Tracker·交叉核验·对账 / 归集规划·执行器 / Gas 策略·Ledger·告警 / HTTP 代理·SOCKS5(含认证) 传输 / v9 ops 导出。
- `node test/ops-sim-e2e.js`（S38–S45，8 个场景、92 项断言，约 73 秒）：多代理调度（C=1 时间窗 + 排队 + 粘性）、IP 封禁归因（nginx 403 / 多钱包+恢复）、钱包受限归因 + 自动建钱包下发资金入场、节点静默失败（silentDrop 同 nonce 重发 / silentHiddenReceipt 不重发 / staleState 交叉核验切换）、Gas 节省与告警、资源不足 throttle 告警 + 动态重估、block/warn 策略、日终归集 `core.js sweep`。
- `node test/run-all.js` 扩到 **24 项**（新增 `ops-modules.test.mjs`、`ops-sim-e2e.js`）；模拟链场景扩展为 S1–S45；扩展测试 37/37（版本 1.12.0）。覆盖率：`src/v9/ops/*` 行覆盖 88.1%–100%，扩展 background.js 84.5% / protocol.js 100%（all files 93.9% 行）。
- 详见 [docs/TEST-REPORT.md](docs/TEST-REPORT.md) 与 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)。

### 10）v1.12.0 发行 / CI

- Release 附件新增 `README.md`（随发行版发布并纳入 `SHA256SUMS.txt`，共 12 个附件：`autofts.sh` / `autofts.ps1` / `update.sh` / `update.ps1` / `update.js` / `README.md` / `autofts-extension-1.12.0.crx` / `autofts-extension-1.12.0.zip` / `extension-id.txt` / `extension-id.json` / `extension-public-key.pem` / `SHA256SUMS.txt`）。
- 模板（`autofts.sh` / `autofts.ps1`）新增 `--sweep` 模式（手动日终归集，执行后退出，不进重启循环）。
- 新增根目录 `package.json`（`version=1.12.0`）；发版工作流新增 `校验版本一致（VERSION / package.json / extension manifest.json）` 步骤，回归清单扩为 24 项。
- 扩展版本同步 `1.12.0`（公钥与固定 ID `ngpbbjlfpnheagpianioeohabfhgheld` 不变）。

---

## 🆕 v1.11.0 更新（2026-12-21，基于 v1.10.0）

**原地升级**：`--update` 或覆盖 `autofts.sh` / `autofts.ps1`；`config.json` 旧字段自动兼容（旧验证码模式、旧每日场次数值、旧 `UPDATE_TOKEN` 明文、旧版密码加密的 `wallets.json` 见下）。**不需要手动设置任何密码或验证码命令。**

- **FStar 子币自动领取**：与 V9 母币同一套领取机制（定时扫描 / 节流冷却 / staticCall 预检 / 终态短路 / 广播后后台确认）：`state=2` 未中奖 `claimRefundAndAirdrop`、`state=2` 中奖 `claimWin(room, round, minFstarBought)`、`state=3` 超时 `claimRefundOnly`；结合 `getUserRoundStatus`（joined / isWinner / refundClaimed / winClaimed）与 `getRoundInfo` 的 `winnerClaimDeadline`，未参与、未结算、中奖窗口已过、已领过都不会重复发交易。
- **claimWin 最小输出与官网一致**：V9 `minFtsOut = max(winClaimFloorFts(room), router().getAmountsOut(票价,[USDT,FTS]) × (1−CLAIM_WIN_SLIPPAGE_BPS))`；FStar `minFstarBought = buybackBps() → router().getAmountsOut(ftsIn,[FTS,FSTAR]) × (1−滑点)`（失败回落 `1`）。滑点默认 300 bps（3%），任何一步报价失败都不会阻断领取。
- **每日场次 0 = 0 场**：`DAILY_ENTRY_LIMIT_ENABLED=true` 时 `DAILY_ENTRY_LIMIT=0` 就是当天 0 场（不允许入场）；**“不限”必须关闭开关**（`ENABLED=false`）。FStar 同语义（`FSTAR_DAILY_ENTRY_LIMIT_ENABLED` / `FSTAR_DAILY_ENTRY_LIMIT`）。旧配置里只有 `DAILY_ENTRY_LIMIT>0` 时仍按“开启该场数”兼容。限制检查已提前到资金/授权之前：达到上限（含 0 场）时**零交易**跳过，不再白发授权。每账号可在 `wallets.json` 里单独覆盖（向导：账号管理 → 单账号每日场次限制；`0` = 该账号 0 场，`off` = 不限）。
- **账号管理可删除单个账号**：向导 `[1] 账号管理` 支持 查看 / 添加 / **删除单个账号** / 清空全部重录 / 单账号每日场次限制。所有账号增删改都经 `node core.js wadmin …` 读写（自动解密/加密 `wallets.json`），失败时直接显示 node 给出的具体原因（重复地址 exit 2 / 私钥地址不匹配 exit 3 / 格式错误 exit 4），不再只有笼统的“写入失败”；写入时统一保存 EIP-55 校验和地址。
- **免密码自动加密**：脚本自动生成/使用本目录 `secret.key`（32 字节随机，0600），自动加密 `wallets.json`（v2：AES-256-GCM + scrypt，私钥与钱包地址都在密文里）以及 `config.json` 里的 GitHub 更新 Token（`UPDATE_TOKEN_ENC: "ftssec1:…"`，界面不回显、配置不留明文）。**全程没有输入密码的交互**，也不再需要 `FTS_WALLET_PASSWORD`。旧版 v1 密码加密文件：设一次旧密码环境变量 `FTS_WALLET_PASSWORD` 启动即自动迁移为免密码自动加密（之后不再需要）；忘记旧密码可在向导里“清空全部重录”（`wadmin clear` 不需要解密旧文件）。
- **验证码只剩一个开关**：`CAPTCHA_AUTO_SOLVE`（默认开）。开启后遇到官方 `CAPTCHA_REQUIRED` 时由脚本自动准备并调用 OCR 求解器：优先 **ddddocr**（Python，自动找 python / 用系统包管理器装 python3-pip，国内 pip 镜像装到 `captcha-solver/pydeps`，含灰度/二值化/反色多轮投票），Python 不可用则兜底 **tesseract.js**（npm 国内镜像装到 `captcha-solver/`）；已安装的直接复用。没有也不支持任何用户配置的命令/外部 URL/人工答案文件。关闭则遇到验证码直接有界暂停该账号。答案只提交给官方接口，不写入日志，临时图片用完即删；连续失败达 `CAPTCHA_MAX_ATTEMPTS` 暂停 `CAPTCHA_PAUSE_MS`。
- **FStar 与 V9 全面统一**：设置向导里 V9 与 FStar 共用同一套 授权/灵活资金/每日场次/验证码/浏览器/网站设置；FStar 站点、队列、代币、风控、许可 API 不再需要手填——只需设置站点主域名或域名下任意页面（`GAME_URL`），启动/`--probe` 时自动从页面/JS 探测 V9 母币合约、FStar 子币合约、市场合约、许可 API 路径与 `enterQueueWithPermit` 许可方式（做链上 `getCode` 校验与同源校验；探测失败保留内置/配置值）。向导会清除旧的 `FSTAR_QUEUE_ADDR` / `FSTAR_API_BASE` / `FSTAR_GAME_URL` 手填字段（高级用户仍可在 `config.json` 里覆盖）。FStar 与 V9 同时开场时**并行**申请许可与入场（同账号发交易仍由 nonce 互斥串行），不再先跑完 V9 再跑 FStar。
- **灵活资金决策覆盖 FTS**：打 FStar 缺 FTS 门票时，可从富余账号转入差额（`FLEX_DECISION` + `FLEX_FUND_AGGREGATION`，保留额 `FLEX_DONOR_KEEP_FTS`，默认 0），与 USDT / BNB 的匀钱并列且各自独立节流。
- **授权额度：无限优先，被拒回落官网页面金额**：默认 `APPROVE_MODE=infinite` —— 能授无限（`MaxUint256`）就一次授满；若代币/合约明确拒绝无限授权，自动回落到官网页面金额（V9 = 恰好 1 场票价；FStar = 官网默认档位 10 场票价，`FSTAR_APPROVE_WEB_ROUNDS`）；若当前授权非零且预检失败，会先 `approve(0)` 再重试（兼容需归零的代币）。旧版 `rounds` / `usd` 有限额度模式保留（受 `APPROVE_MAX_ROUNDS=3` / `APPROVE_MAX_USD=100` 上限约束）。
- **同一钱包多浏览器同时登录不再导致脚本认证失败**：生产实测同一钱包新 `/challenge` 会使旧挑战失效（旧签名 `/session` → 401 `BAD_LOGIN_SIGNATURE` / `CHALLENGE_EXPIRED`）。登录现在对这类可重试错误换**全新挑战**有限重试（默认最多 4 次，指数退避+抖动，`permit_login_retry` 日志）；`SESSION_EXPIRED` 自动清会话、重新挑战登录并仅重试一次；同一账号同一通道的并发许可申请在本进程内串行化。
- **设置向导重排**：顶层按 7 大分类：`[1] 账号管理`、`[2] 入场与房间`、`[3] 子币 FStar`、`[4] 资金与授权`、`[5] 市场与领取`、`[6] 网站与自动化`、`[7] 手续费/Gas`、`[8] 恢复默认值`、`[9] 保存并退出`；顶部摘要分组显示。GitHub Token 只显示“已加密保存（不显示）”，输入不回显。
- **旧系统 / 缺 npm 自动装依赖**：主脚本与 `scripts/update.sh` / `scripts/update.ps1` 都会在 Node 无法运行、版本过低（<18）或 npm 缺失时自动修复：Termux 走 `pkg`；Linux 依次刷新 apt/dnf/yum/pacman/apk/zypper 并安装 nodejs/npm；仍不可用时从 npmmirror / 清华 / nodejs.org 下载官方 Node 二进制到 `runtime/node`（Windows：winget 或 Node zip 到 `runtime\node`）。之后照常安装 `ethers@6.15.0` / `ws@8.18.0`。
- **修复两个线上问题**：
  - **添加账号写入失败**：v1.10.0 向导的内联脚本直接读 `wallets.json`，遇到加密文件（旧版密码加密或自动加密）就会 “写入失败”。现在统一经 `node core.js wadmin add/del/clear/limit`（自动解密/加密、原子写入、校验和规范化），并回显具体错误。
  - **推荐人检测异常**：旧脚本只读 V9 队列 `referrerOfV2`，在官网用签名绑定过但链上尚未写入的账号会被误判为“无推荐人”。现在与官网前端一致：`V9 referrerOfV2` → FStar `referralAdapter.referrerOf` → 官网绑定 API `GET /api/game-stats/bindings/user/<地址>`（`bound:true` 才采用），向导添加账号空推荐人时同样按此顺序自动检测。
- **测试**：本地模拟链场景扩展为 S1–S37（新增 FStar 自动领取、claimWin 最小输出、灵活资金 FTS、并行入场、登录竞态/会话过期、推荐人三级识别、`wadmin` 账户管理/加密存储等）；新增 `test/update-mock.js`（mock GitHub API 下 update.js / update.sh / update.ps1 的 Token 解密与下载回退）；发行脚本模式测试 M1–M11（新增 bash 与 PowerShell 管道向导全流程）；`node test/run-all.js` 共 22 项。详见 [docs/TEST-REPORT.md](docs/TEST-REPORT.md)。
- **仍未验证（不要当成通过）**：真实图形验证码上的 ddddocr / tesseract.js 识别准确率（本交付过程没有拿到真实验证码样本，只用自定义 `solver.cjs` 验证了自动调用/重试/暂停链路）；真实链上 live 入场与领取交易（遵守“测试不发真实交易”）；真实 Termux 设备、Windows PowerShell 5.1 交互终端下的向导与升级；旧版密码加密 `wallets.json` 的真实旧文件（用同格式夹具验证）；真实官网页面上的 `SITE_DISCOVERY` 全链路（用本地仿站与单元测试验证）。详见 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)。

---

## 🛠 v1.10.0 重要修复与实测（2026-12-20，基于 v1.9.0）

**v1.10.0 修复了 v1.9.0 里一个会让真实 V9 live 入场永远发不出去的关键 bug，并把模拟链升级到 V9/FStar、对真实生产许可接口完成了只读之外的直接验证。**

- **关键修复：V9 `enterQueueWithPermit` 是 4 参数（含 `address referrer`）**。v1.9.0 的 `QUEUE_ABI` 误抄了 FStar 的 3 参数签名；ethers 编码 4 个实参会直接抛错（被 catch 成“预检失败(不会上链)”）。已按官网当前 bundle（`/assets/index-BPuZa_S7.js`，sha256 `16566f9b19ea2d2f2c5919f5802c77c8c48b0b39ed3349448629370da489f790`）修正为 `enterQueueWithPermit(uint8 room, address referrer, (address player, uint8 room, uint256 round, uint256 expiry, uint256 nonce) permit, bytes signature)`（selector `0xb4772649`）；FStar 队列保持 3 参数（selector `0xbc588157`），两者不再混用。**真实链只读核验**：向 V9 队列 `0xABD0…Ec4E` 用 4 参数编码发 `eth_call` 返回业务 revert `QueueV9: permit round`（说明 selector/编码被合约识别），3 参数 selector 返回 `missing revert data`。**未发送任何真实交易。**
- **V9 官方每日场次上限**：与官网前端同一公式（UTC+8 日界）：`dailyRoundLimit>0 && todayRoundsDay===floor((nowSec+8*3600)/86400) && todayRounds>=dailyRoundLimit` → 直接跳过本轮，不申请许可、不发交易；`todayRoundsDay` 为昨天（跨日）时不误判。进入抢位区间后会刷新 `roomConfigs` 动态字段（≤3 秒），不再用 60 秒旧缓存判断“今日是否已满”。
- **不再重复申请许可**：链上明确业务拒绝（已入场 / 已满 / 每日上限 / 已领过等）会保留本轮“已处理”标记，后续区块不会每块都 `POST /permit`；许可/网络/超时类失败仍按原逻辑下一块重试。
- **`--dry-run` 演练修复**：演练不真正发前置 USDT 授权，原先 `estimateGas` 会因 allowance=0 失败而看不到 `[DRY-RUN] 将发送 … V9 许可入场`；现在照常打印演练行（附预检原因）并走完真实许可链（**会真实调用许可 API，但不上链**）。
- **扩展目录优先 `dist/extension`**：带公钥 `key` 的构建产物得到固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`；源码目录 `extension/`（故意无 key）只作兜底。
- **真实环境实测（2026-12-20，详见 [docs/TEST-REPORT.md](docs/TEST-REPORT.md)）**：
  - 真实生产许可 POST（一次性随机钱包，只做 `challenge → personal_sign → session → permit`，不上链）：V9 与 FStar 均返回 200 与预期的 `permit/signature`；重放登录签名 → 401 `CHALLENGE_EXPIRED`；坏 token → 401 `SESSION_EXPIRED`；`room=999` → 400 `BAD_ROOM`；未过期前重复 `/permit` 返回同一张许可。
  - 真实 Chrome for Testing：由脚本安装器从 Google 官方元数据下载 win64 159.0.8154.112（208.3 MB zip，约 16 秒）并解压启动成功；真实受管浏览器（无头 CFT）打开真实 `https://fatris.fans/dapp/game` 与 `https://fatris.fans/fstar/` 页面上下文，成功取得真实 V9 许可（round 940）与 FStar 许可（round 240）；同一浏览器加载 `dist/extension` 成功，ID = 固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`。
  - 本轮抓取：`/dapp/game` 当前 bundle `/assets/index-BPuZa_S7.js`（sha256 `16566f9b…f790`）、`/fstar/` 当前 bundle `/fstar/assets/index-DOLPdBPg.js`（sha256 `23afc4f5cfa020fce61f424a74817016cc72d3adfca008a2d8bf46cedd41a54f`），合约地址、ABI 与 v1.9.0 一致；只读：V9 `circuitTripped=false`、room0 `expectedRound` 915→940 推进、票 10U；FStar `circuitTripped=false`、room0 门票 3 FTS、当日 100/100 已满。
- **模拟链升级到 V9 / FStar**：`test/sim/mock-chain.js` 主队列切到 V9 地址并实现 `expectedRound / roundInfo / roomConfigs / enterQueueWithPermit（4 参数、链上验签、一次性 nonce、room/round/player/expiry、容量、每日上限、风控）/ referrerOfV2 / 领取`，新增 FStar 队列（3 参数、FTS 精确授权）、FTS 代币、V9/FStar 风控合约与 `MockPermitApi`（与生产探测一致的 `challenge/session/permit/captcha refresh`、一次性挑战、会话过期、验证码）。旧场景 S1–S22 适配 V9，新增 S23–S30 八个端到端场景（V9 许可链与最小请求头、业务终态不重复申请、官方每日上限与跨日、风控 fail-closed、FStar 端到端、双星互不阻塞、验证码人工兜底通过、验证码错误达上限暂停），并用 `node test/v9-sim-e2e.js` 接入 `node test/run-all.js`（**21 项**）。
- **`--update` 自更新器修复（私有仓库下载）**：旧更新器下载私有仓库 Release 资产走 `browser_download_url` 会 404（实测）；v1.10.0 改为失败后回退 API asset 端点（`Accept: application/octet-stream`，302 到签名 CDN）并改用 `Bearer` 鉴权，已对真实 Release 实测下载 `autofts.sh` / `autofts.ps1` 并校验 SHA256 与 digest。**旧脚本（≤ v1.9.0）内嵌的是旧更新器，在私有仓库上会 `ERROR_DOWNLOAD 404`——从 v1.8.6 / v1.9.0 升级到 v1.10.0 请手动下载 Release 脚本覆盖一次**；v1.10.0 起 `--update` 自动升级可用。
- **仍未验证（不要当成通过）**：真实链上 live 入场交易（V9 与 FStar 都没有发送；本交付环境没有可用的资金钱包，也遵守“测试不发真实交易”）、真实 Termux 设备、真实 TokenPocket 原生行为、真实触发到的图形验证码 / OCR 准确率。详见 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)。

---

## 📢 v1.9.0 已适配 V9 入场（2026-12-19 更新，请完整阅读）

**v1.9.0 已支持 V9 入场。** v1.8.6 公告里“当前脚本对 V9 零覆盖 / 不要手动把地址改成 V9 / 等下个版本”的提示**到此作废**：脚本默认队列已切换到 V9，入场改为 `enterQueueWithPermit` 许可链，旧 V8 地址不再作为入场默认。

### 现在的 V9 入场流程

`POST /api/entry-permit/challenge` → 本地钱包 `personal_sign`（EIP-191）→ `POST /api/entry-permit/session` → `POST /api/entry-permit/permit` → `enterQueueWithPermit(room, referrer, permit, signature)`。

| 项目 | 当前值（2026-12-19 只读核对） |
|---|---|
| V9 队列 `QUEUE_ADDR` 默认 | `0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E` |
| 入场许可验证器 entryVerifier | `0x1f8D57Ed0887db9f34a82666A97F1Cf950e38942` |
| 风控合约 `RISK_CONTROL_ADDR` | `0x360a717f016c6e4D0D2C13B2B0E7F012e9Eb4deb`（`circuitTripped()`） |
| 许可 API `PERMIT_API_BASE` 默认 | `https://fatris.fans/api/entry-permit` |
| USDT（BSC 56） | `0x55d398326f99059fF775485246999027B3197955` |
| 线上 `/dapp/game` bundle | `/assets/index-D2JFErV4.js`，sha256 `ccf9d549df3741c2007b41277f8bbda482748429b53a8f515d1b4e538efbba23` |

许可绑定 `player / room / round / expiry / nonce`，是官方签发的链上可验证凭证；过期、轮次推进或官方策略变化都会让它失效，脚本会按官方接口重新申请（有界，不会无限重放）。接口要求验证码时进入验证码流程（v1.9.0 当时为 [19] 人工兜底；**v1.11.0 起改为单开关 `CAPTCHA_AUTO_SOLVE` 自动 OCR 识别**，见顶部 v1.11.0 章节与下文“验证码自动识别”章节）。**脚本不伪造、不绕过许可、风控或验证码。**

### 2026-12-19 只读快照（时点数据，会变化）

- 链上 `eth_call`：`roomCount=3`；room0 为 10U 房，`todayRounds=40/40`、`currentRound=839`、`expectedRound=840`、`circuitTripped=false`；room1（50U）/ room2（100U）停用。
- 抓取时 `/dapp/game` 的 bundle 为 `/assets/index-D2JFErV4.js`，sha256 `ccf9d549df3741c2007b41277f8bbda482748429b53a8f515d1b4e538efbba23`。
- **以上只是某个只读回归时刻的快照，不是实时状态。** 当时 room0 当日额度已 40/40，所以那份快照下真实入场会被链上每日额度挡住；下一轮/次日以运行时读取为准。
- （v1.9.0 交付时状态）本轮交付**没有发送任何真实交易**，也没有调用真实许可 API 的登录/许可 POST；已在真实链执行的只有只读调用。**v1.10.0 已于 2026-12-20 实测真实生产许可 POST 与真实受管浏览器页面许可（仍无真实链上交易）**，见上节与 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)。

### 旧功能与 V8 模块的边界

- 本次升级的重点是**入场**。领奖 / 退票 / 组矿机 / 交易等旧模块代码仍在、默认仍按原配置运行，但其中依赖 V8 专用地址或 ABI 的路径**没有在 V9 上验证**，不能理解为“已适配 V9”。涉及这些模块前请先只读确认；本次不承诺它们在 V9 上有效。
- 旧 `config.json` 与 `wallets.json` 可以沿用；`wallets.json` 的格式与加密方式不变。**但若旧 `config.json` 里显式保存了旧 `QUEUE_ADDR`（V8 地址），脚本不会自动覆盖它**：请删除该字段（回落到 V9 默认）或改为上面的 V9 地址。完整迁移步骤见 [docs/MIGRATION.md](docs/MIGRATION.md)。
- 浏览器、验证码与 FStar 设置的默认值、菜单与降级行为见下文“设置项说明”和 `--init` 的 [18]～[20]。

### FStar / FTS STAR 子生态：已上线，v1.9.0 已接入入场（2026-12-19 只读核对）

**FStar / FTS STAR（“星辰计划”）已经上线，不再是预留。** 官方独立门户是 `https://fatris.fans/fstar/`（不是旧的 `/dapp/v9/fstar`）；`/fstar/portal-live.json` 返回 `{"live":true,"launchedAt":"2026-12-16T23:11:11+08:00"}`（2026-12-19 抓取）。抓取时门户 bundle 为 `/fstar/assets/index-B80kZMwM.js`，1,113,381 字节，sha256 `6b4aaf0cfdb4ca987aeb00c9535fdadd10349d6538fc2eda67c9a00a951bd2ef`（时点值，之后会随官网更新变化）。

从官方 bundle 提取的 FStar 链上地址与入口（2026-12-19）：

| 项目 | 地址 / 值 |
|---|---|
| FStar lotteryQueue（`FSTAR_QUEUE_ADDR` 默认） | `0x2DC7D8b407Da7d54433B0B81E628c5f769D700D1` |
| FStar token | `0x18Be8c701892391CBEefaf5eC42f9a0a2126Fc71` |
| FTS（母币，FStar 门票用） | `0xe27023ef180541ce8dce4f507c7914b1f59fd96c` |
| FTS / FStar pair | `0x15aec9d0803be8205585B072E2cE5026730753D8` |
| FStar entryVerifier | `0x3A73A2e9c9aBa9579F49e3B1D600Ed4a2bffbE40` |
| FStar riskControl | `0x464Fd584B5adfCf8D6B65bAA23A4e54DFd98c090` |
| FStar miningVault | `0x1690449c616d6cB66dbcA558553551d020572A4b` |
| positionVault | `0x747988547359E82e1D4F4c1800625f52F1bFa999` |
| dividendVault | `0x238e919685Bc206B1347cc0b51F995FD3FF20BF8` |
| deploy block | `139259173` |
| RPC 代理 / 统计 | `/api/fstar-rpc` / `/api/fstar-stats` |

**FStar 入场流程（从官方 bundle 的 `h8` / `va` 核对）**：`POST /api/fstar-permit/challenge`（`{wallet}`）→ 本地钱包 `personal_sign` → `POST .../session`（`{wallet,signature}`，返回 24h token）→ `POST .../permit`（`{room}`，Bearer）→ 读链上 `expectedRound(room)`（若 `permit.round` 不一致重取一次）→ 调用 FStar lotteryQueue 的 `enterQueueWithPermit(uint8 room,(address player,uint8 room,uint256 round,uint256 expiry,uint256 nonce) permit,bytes signature)`。许可申请可能返回 `403 CAPTCHA_REQUIRED / CAPTCHA_FAILED`，此时刷新 `/captcha/refresh`（`POST {room}`；官方 UI 最多 2 轮），脚本使用同一套验证码兜底。**FStar 门票用 FTS（母币）支付，需先 `approve` FTS 给 FStar 队列；FStar 的 `enterQueueWithPermit` 没有 referrer 参数，不要与 V9 带 referrer 的入场混淆。** `FSTAR_API_BASE` 默认为 `https://fatris.fans/api/fstar-permit`。

**FStar 房间（官方前端声明，2026-12-19 抓取，实际启用/每日场次以链上 `roomConfigs` / `roundsRemainingToday` 为准）**：房间 0「微光启星厅」3 FTS、房间 1「星辉初耀厅」10 FTS、房间 2「流星聚能厅」30 FTS，各 100 席 / 2 名赢家，每天 09:30 / 15:30 / 20:30 分波次；房间 3 / 4 / 5（50 / 100 / 300 FTS）为暂未开放的高阶房。

**FStar 链上只读快照（2026-12-19 约 20:57，BSC block 约 140261504；时点数据，会变化）**：`risk.circuitTripped=false`；FStar token symbol `FStar`、decimals 18；FTS symbol `FTS`、decimals 18。room0：ticket 3 FTS、maxCapacity 100、winners 2、enabled=true、dailyLimit 100、todayRounds 100、roundsRemainingToday 0、expectedRound 200；room1：10 FTS、daily 60/60、remaining 0、expectedRound 120；room2：30 FTS、daily 30/30、remaining 0、expectedRound 60；room3–5：enabled=false、expectedRound 0（50 / 100 / 300 FTS）。**该时点三个开放房今日场次均已跑满**，因此没有发送交易是正确的做法；FStar 每日新轮次需等次日 / 官方开放。另注意：`getRoundInfo(expectedRound)` 在尚未开轮 / 今日已满时可能 revert，脚本拿不到本轮数据时只跳过，不视为链故障。

**v1.9.0 的脚本实现**：`FSTAR_ENABLED=true` 默认开启，与 V9 **在同一个单文件脚本、同一个受管浏览器里同时工作**（共用 `BROWSER_*`、`CAPTCHA_*`、`SNIPE_MIN_COUNT / SNIPE_MAX_COUNT / SNIPE_DELAY_MS` 等设置，FStar 使用自己的 `FSTAR_ROOMS`，默认 `[0,1,2]`）。启用不代表一定入场成功：FTS 不足、FStar 熔断、未开场、已满等情况会自动跳过，**不影响 V9 母币流程**。FStar 的本地上限 `FSTAR_DAILY_ENTRY_LIMIT` 默认 `0`（不额外限制），本地每日计数单独保存，不占 V9 的 `DAILY_ENTRY_LIMIT`；链上 FStar 自己的每日额度、熔断与轮次限制仍严格生效。`FSTAR_QUEUE_ADDR` 与 `FSTAR_API_BASE` 是高级项，默认就是上面的官方值。

**范围与未验证项**：本脚本对 FStar **只自动处理入场**；FStar 的矿机、分红、claim、推荐绑定等不在自动范围内，本文不承诺这些功能。**没有发送过真实 FStar 入场交易**（v1.10.0 已实测真实 FStar 许可 POST，见上节）；FStar 的链上只读事实、地址与房间信息均为 2026-12-19 的时点快照，真实入场以运行时链上与官方接口状态为准（见 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)）。请以官方门户 `https://fatris.fans/fstar/` 与本文列出的地址为准，不要使用来源不明的“FStar 地址/接口”。

### 推荐人关系（仍然成立）

**推荐人关系在首次入场时绑定，链上无解绑 / 变更接口，永久不可变**。添加账号时请确认推荐人地址正确。

### 对脚本使用者的总体建议

- 直接使用 v1.9.0 默认的 V9 队列与许可 API；不要按旧公告手动把队列改回 V8。
- 首次使用先 `--probe → --init → --selftest → --dry-run → --run` 走一遍。受管浏览器在首次缺失时会自动下载（Windows/Linux，约 150–200 MB），请留出时间；下载失败会明确告警并降级，不会静默卡住。
- V9 合约地址、字节码选择器审计、FStar 观察记录持续更新在独立档案仓库：[FTS-V9-Contracts](https://github.com/0041995/FTS-V9-Contracts)。

> **免责声明（V9 相关补充）**：入场许可、验证码、风控熔断、队列换血、子生态上线都是**项目方的链上/链下策略权限**，可在任何时候变更、收紧或扩大；本脚本按官方公开接口与链上规则运行，不预测、无权干预，也不会通过任何技术手段绕过许可、验证码或熔断。若因官方启用上述机制导致入场失败、暂停或产生额外 gas 消耗，属于链上游戏的固有风险，与本脚本无关。**真实 live 链上入场交易（V9/FStar）尚未执行**；真实许可 POST 与真实 Chrome for Testing 页面许可已于 v1.10.0 实测；真实 TokenPocket、真实 Termux 与真实触发的验证码仍未验证，详见 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)。

---

## v1.9.0 更新要点

> 历史章节：以下为 v1.9.0（2026-12-19）发布时的内容；v1.10.0 / v1.11.0 的变化以顶部 v1.11.0 章与 v1.10.0 章为准（例如：验证码已是单开关自动识别、向导已重排为 7 大分类、FStar 已自动领取、授权默认无限优先、扩展附件名为 `autofts-extension-1.12.0.*`）。

这一版是**V9 入场升级 + FStar 入场接入**：在不改变原仓库形态的前提下，把入场从 V8 的 `enterQueue` 升级为 V9 的 `enterQueueWithPermit` 许可入场，并接入已上线的 FStar / FTS STAR 子币入场；同时新增受管浏览器自动化、可选扩展、验证码兜底。**原向导 1–17 项、`wallets.json` 格式与加密方式、`--probe / --init / --selftest / --dry-run / --run / --update / --install / --help` 命令和旧模块都保留**；`--run` 仍会发送真实入场交易。

- **V9 许可链入场**：`challenge → personal_sign（EIP-191）→ session → permit → enterQueueWithPermit`。默认队列 `0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E`，许可验证器 entryVerifier `0x1f8D57Ed0887db9f34a82666A97F1Cf950e38942`，风控合约 `0x360a717f016c6e4D0D2C13B2B0E7F012e9Eb4deb`，permit API 默认 `https://fatris.fans/api/entry-permit`。许可由官方接口签发、绑定 `player / room / round / expiry / nonce`；脚本不伪造、不绕过，也不把旧 V8 地址当作入场默认。
- **受管浏览器自动化（新增）**：`BROWSER_AUTO=true` 时优先使用 `BROWSER_PATH` 或系统 Chrome / Edge / Chromium；找不到浏览器且 `BROWSER_AUTO_INSTALL=true` 时，Windows / Linux（x64）自动下载 Chrome for Testing 到脚本目录 `browser-cache/` 并解压，Termux 尝试 `pkg install -y chromium`。安装失败或 `BROWSER_AUTO=false` 时**告警并降级为 Node 最小请求头**继续核心流程；`BROWSER_AUTO=false` 即完全不使用浏览器。`BROWSER_HEADLESS=true` 默认无头；`BROWSER_PROXY` 只作用于受管浏览器，可选，代理失败默认降级直连并告警。
- **按账号确定性的环境差异化**：`BROWSER_ENV_VARY=true` 时按账号稳定生成 UA、语言、时区、视口、DPR、触摸、硬件与 WebGL 画像（同一账号每次一致、字段之间自洽），`BROWSER_STAGGER_MS=1200` 控制多账号启动错峰。
- **可选 MV3 扩展**：源码在 `extension/`，构建产物为 `dist/autofts-extension-1.12.0.zip` / `.crx` 与 `dist/extension/`（固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`）。`EXTENSION_MODE=auto` 自动尝试加载，没有扩展文件或加载失败时**明确降级为 CDP-only**；`on` 要求加载成功，加载失败会告警/记录、停用本进程受管浏览器并降级 Node 最小请求头（不假装成功）；`off` 禁用。`EXTENSION_DIR` 可指定解压目录；Termux 强制禁用。扩展不持私钥、不签名、不广播，只提供页面状态线索与白名单同源页面上下文请求，请求头由浏览器自然产生（只显式设置 `content-type` / `authorization`）。
- **验证码兜底（不会卡死）**：`CAPTCHA_MODE=manual`（默认）在 TTY 下把图片写到临时文件并按提示输入；无 TTY 时把图片写盘并把答案文件路径打到告警（`logs/captcha-answer-<通道>-<地址前 6 位>.txt`，写 `r` 换图、`q` 取消），最多等待 180 秒，超时/取消则暂停该账号而不是卡死。`local-command` 调用 `CAPTCHA_COMMAND`（临时图片路径作为参数，stdout 最后一行作为答案）；`external` 需 `CAPTCHA_MODE=external` 且配置 `CAPTCHA_EXTERNAL_URL`（高级项，默认关闭）；`disabled` 立即暂停。`CAPTCHA_MAX_ATTEMPTS=3`、`CAPTCHA_PAUSE_MS=300000`、`CAPTCHA_BACKOFF_MS=1500` 控制尝试与退避；答案读取后即删，不写入日志或状态文件。
- **FStar / FTS STAR 子币入场（已上线，同一脚本同时支持）**：官方独立门户 `https://fatris.fans/fstar/` 已上线（`portal-live.json` 为 `live:true`，`launchedAt=2026-12-16T23:11:11+08:00`）。FStar 入场走 `/api/fstar-permit` 的 `challenge → personal_sign → session → permit`，再调用 FStar lotteryQueue 的 `enterQueueWithPermit(room, permit, signature)`（**无 referrer 参数**，与 V9 不同）；门票用 FTS 支付，先 `approve` FTS 给 FStar 队列。`FSTAR_ENABLED=true` 默认开启，与 V9 共用同一个受管浏览器与 `BROWSER_*` / `CAPTCHA_*` 设置，FStar 使用自己的 `FSTAR_ROOMS`（默认 `0,1,2`）；`FSTAR_DAILY_ENTRY_LIMIT=0` 表示不额外限制本地次数，计数与 V9 的 `DAILY_ENTRY_LIMIT` 分开。FTS 不足、FStar 熔断、未开场、已满会自动跳过，不影响 V9 母币。`FSTAR_QUEUE_ADDR` / `FSTAR_API_BASE` 默认官方地址与接口；**FStar 只自动处理入场**，其矿机 / 分红 / claim / 推荐绑定等不在自动范围。
- **向导只追加、不改旧流程**：原 1–17 项、流程、文案风格保持原样；菜单末尾追加 **[18] 浏览器自动化**、**[19] 验证码兜底**、**[20] 子币 / FStar（星辰计划）**。全部新增设置与默认值见“设置项说明”。
- **结构仍是原仓库**：源码为 `src/core.js` + 新增的 `src/v9.js`（V9 / FStar 许可入场、浏览器与验证码引擎，构建时内嵌进单个脚本），经 `templates/` 与 `build/build.py` 生成 `dist/` 里的 `autofts.sh`、`autofts.ps1`、`update.sh`、`update.ps1`、`update.js` 与 `SHA256SUMS.txt`；运行时仍是**一个系统脚本管理全部浏览器**，没有新 CLI、没有新管理面板、没有新仓库。另新增 `extension/` 与 `build/build-extension.mjs` 作为可选扩展产物（`dist/autofts-extension-1.10.0.zip` / `.crx`、`dist/extension/`、扩展 ID/公钥文件；扩展附件齐全时 `build.py` 会把它们一并列入 `SHA256SUMS.txt`，`dist/extension/**` 解压目录不在校验清单内）。
- **迁移提醒**：旧 `config.json` / `wallets.json` 可沿用；若旧配置显式存有旧 V8 `QUEUE_ADDR`，脚本**不会自动覆盖**，请删除该字段或改成 V9 地址。领奖 / 退票 / 组矿机 / 交易等旧模块仍在，但依赖 V8 专用地址或 ABI 的路径**未在 V9 上验证**。详见 [docs/MIGRATION.md](docs/MIGRATION.md)。
- **测试与文档**：新增 [docs/REUSE-MATRIX.md](docs/REUSE-MATRIX.md)、[docs/MIGRATION.md](docs/MIGRATION.md)、[docs/TEST-REPORT.md](docs/TEST-REPORT.md)、[docs/UNVERIFIED.md](docs/UNVERIFIED.md)、[docs/TOKENPOCKET-BASELINE.md](docs/TOKENPOCKET-BASELINE.md)。最终验证（2026-12-19 最终构建后，lead）：`node test/run-all.js` **20/20 PASS**、`node --test test/v9-engine.test.mjs` **6/6 PASS**、`node build/build-extension.mjs --verify` **OK**、`dist/SHA256SUMS.txt` 10/10 条匹配（详细命令/结果见 TEST-REPORT）；**真实 live V9/FStar 入场、真实许可 POST、真实 TokenPocket、真实 Termux 与真实验证码均未验证**。

---

## v1.8.6 更新要点

这一版是**对齐修复**：把脚本与 [fatris.fans](https://fatris.fans/dapp/game) 线上前端 bundle 里的合约地址、ABI 逐项核对，并修复多节点分层的实际生效性。**没有改动任何抢单/领取/授权/轮询时序与关键数据**（`POLL_INTERVAL_MS` 仍 1500ms、`TRADE_BUY_SCAN_N` 仍 200、`currentRound` 仍实时读链）。

- **推荐人自动识别修好了**：链上和官网 ABI 都有 `referrerOfV2(address)`，但脚本 `QUEUE_ABI` 一直漏写它，导致「回车自动识别已绑定推荐人」从未生效（每次都静默回落到零地址）。已补上并链上核验。
- **市场合约地址内置**：`MARKET_ADDR` 默认值对齐官网 MarketPage 的 `VITE_MARKET_ESCROW`（`0xC9D3812e…8075`），并已链上核验 `fts()/usdt()/pair()` 与官网一致、`orders(uint256)` 六字段 getter 可读。FTS 自动买卖不再需要先跑网页探测才有地址。
- **多节点分层真正生效**：旧实现里 `mgr.rpc` 回调忽略节点池选中的 provider，共享读全部打向主节点、闸门却记在别的节点头上——「每节点独立并发闸门」形同虚设。现在所有只读调用都绑定到被选中节点（`contractFor(p,…)` 按 provider 缓存合约），账号级读取优先走账号专属节点；买卖循环每轮重建合约对象，节点轮换后不再打失效旧节点。
- **节点池按 2026-11-29 真实链基准测试重排为 15 个**（9 官方 + 6 公共）：入池要过四重实测——三项加严探测（块高 + USDT decimals + 队列 `roomCount()` eth_call）、并发 4~20 压测看拐点、4 路并发脆弱筛查、revert data 完整性筛查。官方 dataseed 系全部并发 20 无拐点（p95 200~350ms，重新入池承担 fast 档，慢网络由 5s 探测超时自动筛除）；新增 blxrbdn / thirdweb / defibit×2 / ninicoin×2。**真实链实测揪出两类新故障形态并加入启动探测自动拦截**：`bsc.drpc.org` HTTP 串行全过、并发 ≥2 却 100% 返回 400（剔除 HTTP，WSS 保留）；`bsc.blockrazor.xyz` 负载下剥离 revert data、会破坏领取终态/瞬态分类（剔除）。另剔除已失联的 sentio 与仍然半残的 meowrpc。`probe.js` 默认清单与 core 同步并采用同样的加严探测。
- **真实链压测催生的稳定性修复**：①禁用 ethers 请求合批——官方 dataseed 对批量 eth_call 限流、thirdweb 对批量请求体 413，合批是纯负收益（引擎自有闸门+间隔限流）；②网络错误识别的裸 "429" 加词边界——错误详情里的地址/哈希十六进制串巧合含 "429" 会把业务 revert 误判成节点故障（实测 50/420 次误判）；③节点冷却分级（网络抖动 5s 起指数升级、成功即清零，能力型故障维持 5 分钟）+ 后台循环按账号错峰启动——修复前 100 账号首轮领取风暴能把节点池打到 4/15 连锁塌方，修复后全程 ≥11/15、零 429；④领取预检终态短路——已领取/未参与轮次不再多发一次注定失败的 `claimRefundOnly` 预检，首轮扫描请求量减半（超时轮回落 `claimRefundOnly` 的原语义不变）。
- **领取循环不再空扫轮次 0**：链上轮次从 1 开始，旧写法 `rId≤20` 时每 20 秒对 `roundInfo(room,0)` 白打一次必 revert 的请求。
- 修正失效提示：`--sync-web` 命令自 v1.8.2 已并入 `--probe`，相关文案同步更新；向导推荐人探测的兜底节点从慢到不可用的 `1rpc.io`（实测 eth_call 14.6s）换成 `bsc-dataseed3.bnbchain.org` / `rpc-bsc.48.club`。
- 新增 `test/alignment-fatris.js`（官网对齐回归），并更新 `node-and-install` / `node-pool` / `perf-guards` / `claims-flex` / `approve-guard` / `release-consistency` 与新结构同步。

---

## v1.8.0 更新要点（历史）

**这一版没有动任何抢单、领取、授权、轮询的时序与关键数据**，`POLL_INTERVAL_MS` 仍是 1500ms、`TRADE_BUY_SCAN_N` 仍是 200、`currentRound` 仍实时读链、启动器仍每次重写引擎文件。改动只落在「日志落盘、告警节流表、超时定时器、节点选择」这四处不改变业务结果的地方。

- `withTimeout()` 清理落败分支的超时定时器：1000 次快速调用从 1000 个活跃 Timeout 句柄降到 0。
- `errSeen` 加 2000 条容量上限与 5 分钟 TTL，消除长期挂机的内存单调增长（只影响重复告警是否打印）。
- `NodePool.pick()` 由 `filter+slice+sort` 改线性扫描：200 组随机负载对比，选节点结果与 v1.7.1 **逐项一致**，零临时分配。
- `fts-*.log` 按 20MB 滚动，避免长期挂机写满磁盘。
- 新增 `test/perf-guards.js`，并修正「默认并发=8」的注释笔误（代码默认 12）。

> 早期草稿里试过的「WS 健康时把轮询降到 30s」「`currentRound` 加 2s 缓存」「买单扫描窗口 200→60」「启动器跳过写盘」「nonce / 领取巡检并行化」**全部回退**：这些会抬高入场延迟、可能造成轮次判断滞后或漏掉领取，与「不能漏场次、不能延迟过大」的要求冲突。详见 [RELEASE_NOTES.md](RELEASE_NOTES.md)。

---

## v1.7.1 更新要点（历史）

这是一次**安全修补**，没有新增玩法。如果你从 v1.7.0 升级，最重要的一句话：**两个自动入口现在默认关闭**，需要你显式决定要不要打开。

- 网页合约同步不再能改写授权对象：RPC 不可用或校验失败时一个地址都不写回；资金相关字段默认冻结；`WEB_AUTO_SYNC` 默认 `false`。
- 取消「填 0 授权全部余额」的旧行为：填 0 回落为 1 场票价；按场数模式最多 3 场、按 U 数模式最多 100 U。
- 自动更新超时后**不再强制打断抢单**；开关与 GitHub token 解绑，公开仓库无需 token。
- FTS 自动买卖修掉重复挂单、每日上限重启清零、多账号吃自己单、错误现货价四个 bug。
- 依赖固定版本并禁止安装脚本、移除第三方 npm 镜像回退、Windows 不再自动装 Node；添加账号时即时校验私钥与地址是否匹配。
- 版本号、README、`RELEASE_NOTES.md`、示例配置、构建产物、Release 附件全部对齐到 1.7.1。

完整逐条说明与「已知限制」见 [RELEASE_NOTES.md](RELEASE_NOTES.md)。

---

## 先看这 30 秒

Fatris 是 BSC 上的排队抽奖游戏：房间分 **10U / 50U / 100U**，每轮 **100 个席位、2 个中奖名额**，没中奖的人可以领回本金 + 一份等值 FTS 空投。

官方每天按时间表放场次（北京时间 00:00 首场、09:30 起加场、15:00 起放满 90 场），席位满了就进不去；奖励也要自己一笔笔去点领取。

**这个小工具就干三件事：**

1. 到点自动入场（按你设的房间和人数区间；v1.9.0 起走 V9 许可入场，自动处理受管浏览器与验证码兜底）
2. 定时把所有能领的退款 / 空投 / 中奖额度领回来
3. 额度够了自动帮你组矿机（可选）

**它不干的事：**不提高中奖率、不预测开奖、不保证赚钱，也不绕过官方的入场许可、风险控制、每日额度或验证码。

---

## 2026-11 改版必读（v1.1.0 起，V8 时期历史说明）

> v1.9.0 说明：本节记录 2026-11 的 V8 队列改版。2026-12 起官网主队列已切到 V9（`0xABD0BB…Ec4E`），**默认入场已改为 V9 许可入场**；下文关于队列地址、矿机/额度规则的描述仅作历史参考，旧功能在 V9 上的兼容性见上文“旧功能与 V8 模块的边界”。

游戏这次换了新合约，旧版脚本已经**完全失效**（会一直入场失败）。v1.1.0 已适配，同时把新规则做进来了：

- **队列已换新**：新合约 `0xe2E751…96bF`，旧的 `0x88E6…301` 已停用
- **中奖奖品变了**：不再是 U，而是**等额"矿机额度"**；门票会自动换成 FTS（75% 进矿池 / 15% 股东分红 / 10% 运营），额度要在 **48 小时内领取**，过期作废
- **中奖完全随机**：每轮由 Chainlink VRF 链上抽 2 人，**没有任何办法操控中不中奖**；脚本只能决定"中了之后领不领"
- **矿机额度可累积**：额度不会清零，攒到房间阈值（10U 房 100U）就能组矿机
- **组矿机有两种额度**：老系统额度按**固定 100U**（不管你额度是 120 还是 300）；新版额度按**额度实额**支付
- **额度只能老→新**：链上没有"新版额度转回老系统"的接口，所以新版额度做不到固定 100U

> 老系统已停止新排队。没有历史老额度的账号，只能用新版额度按实额组机。

---

## 它具体帮你做什么

| 你平时要做的 | 它替你做 |
|---|---|
| 盯时间表、抢席位 | 7×24 守着，出块就判断，人数落在区间才入场（v1.9.0 起按 V9 许可链入场） |
| 手动完成 V9 入场许可 | 自动 `challenge → personal_sign → session → permit → enterQueueWithPermit`，许可绑定房间/轮次/玩家，过期或轮次变化会重新申请 |
| 手动装浏览器、过验证码 | 自动选择/安装受管 Chromium 并按账号做环境差异化；验证码默认自动识别（OCR 求解器自动安装/调用，单开关 `CAPTCHA_AUTO_SOLVE`），有最多尝试、退避与暂停，不会卡死 |
| 一轮轮点"领取退款 / 空投" | 每 20 秒扫描一次，能领就领（V9 与 FStar 子币都自动领：返利+空投 / 中奖 / 超时退款）；余额/gas/网络失败的会重试到窗口结束 |
| 中奖后 48 小时内去领额度 | 自动 `claimWin`，不会让奖励过期（可关） |
| 矿机每天释放一点 FTS，要手动点领取 | 每 45 秒查一次，**只要可领就立刻领**，绝不等释放完 |
| 额度够了去组 LP 激活矿机 | 自动查额度、授权、`formLP`（可选，老/新/两者） |
| 多个号来回切钱包 | 一个配置管多个账号，各自独立跑 |
| 某个号 USDT / BNB 差一点就够入场 | 可选"灵活资金决策"：只在报资金不足时，从富余账号匀一点过去（默认关，`--init` 里开） |
| 节点卡了、交易掉了 | 自动换节点、自动重试、自动补 nonce、崩溃自动重启 |

**一句话：它不改变结果，只保证你不漏场、不漏领、不在无效交易上白烧 gas。**

> 上表除“V9 入场许可 / 浏览器 / 验证码”外的条目（领取、矿机、组机、灵活资金、FTS 买卖）是 v1.8.x 延续的旧模块，本次未逐一在 V9 上验证；其中依赖 V8 专用地址/ABI 的路径不能当作 V9 已支持。

---

## 三步开始

### 第 1 步｜下载

到 [Releases](https://github.com/0041995/FTS-Queue-Bot/releases/latest) 下载最新版：

| 系统 | 文件 |
|---|---|
| Windows | `autofts.ps1` |
| Linux / macOS / Termux | `autofts.sh` |
| 可选扩展（浏览器页面上下文辅助） | `autofts-extension-1.12.0.zip` / `autofts-extension-1.12.0.crx`（源码在仓库 `extension/`；不装扩展也能运行） |

放进一个**空文件夹**。需要 **Node.js 18+ 与 npm**：v1.11.0 起主脚本与更新脚本会在缺失、无法运行或版本过低时**自动安装/修复**（Termux `pkg`；Linux 走系统包管理器并更新软件源，仍不行则从国内镜像下载官方 Node 到 `runtime/node`；Windows 走 winget 或 Node zip 到 `runtime\node`），无需手动装。手动安装仍可用 `winget install OpenJS.NodeJS.LTS` 或系统包管理器。

首次运行会固定安装 `ethers@6.15.0` / `ws@8.18.0`（带 `--ignore-scripts --save-exact`，装完校验版本），默认依次尝试三个国内公开镜像（npmmirror → 华为云 → 腾讯云），都不可用可用 `FTS_NPM_REGISTRIES` 自定义。`--install` 可单独安装/修复依赖。

**浏览器不用你手动装**：v1.9.0 的 V9 入场首次运行时会自动寻找 `BROWSER_PATH` 或系统 Chrome / Edge / Chromium；找不到且 `BROWSER_AUTO_INSTALL=true`（默认）时，Windows / Linux（x64）自动下载 Chrome for Testing 到脚本目录 `browser-cache/` 并解压（约 150–200 MB），Termux 尝试 `pkg install -y chromium`。下载或启动失败、或 `BROWSER_AUTO=false` 时会告警并降级为 Node 最小请求头继续核心流程（`BROWSER_AUTO=false` 即完全不使用浏览器）。不想自动下载时可提前设 `BROWSER_PATH` 指向已有的 Chromium/Chrome/Edge，或把 `BROWSER_AUTO_INSTALL` 设为 `false`。

### 第 2 步｜配置

```powershell
# Windows
powershell -ExecutionPolicy Bypass -File .\autofts.ps1 --init
```

```bash
# Linux / macOS / Termux
bash autofts.sh --init
```

按提示操作。v1.11.0 的向导顶层按类别分组（`[1] 账号管理` / `[2] 入场与房间` / `[3] 子币 FStar` / `[4] 资金与授权` / `[5] 市场与领取` / `[6] 网站与自动化` / `[7] 手续费/Gas`）。**改设置随时再跑 `--init`**（`--settings` 已合并进来）。

`[1] 账号管理 → [1] 添加账号`：私钥输入不回显，写入前即时校验「私钥是否对应该地址」，不匹配直接拒绝（exit 3）；重复地址拒绝（exit 2）；地址统一按 EIP-55 校验和保存。推荐人留空会按 **V9 `referrerOfV2` → FStar `referralAdapter.referrerOf` → 官网绑定 API** 自动检测，查不到才用零地址。`[2] 删除单个账号` 可只删指定序号；`[4] 单账号每日场次限制` 可按账号设置 `0`（0 场）或 `off`（不限）。账号写入 `wallets.json` 时**自动加密**（本目录 `secret.key`，全程无密码）。

v1.9.0 的旧编号（1–17 项 + [18] 浏览器 / [19] 验证码 / [20] FStar）在 v1.11.0 已重排：浏览器/扩展、验证码、自动更新·Token 在 `[6] 网站与自动化`，FStar 在 `[3]`；不改也能跑（全部新设置有默认值，完整默认值见下文“设置项说明”）。

### 第 3 步｜先看再跑

```
--probe      先探测网页合约(含站点自动探测)，再链上只读勘探：验证合约地址/函数（不需要私钥，不花钱）
--init       配置向导（分组菜单：账号/入场/FStar/资金/市场/网站自动化/Gas），配完退出；改设置也用它
--selftest   只读体检：节点、合约、余额、授权、交易预演
--dry-run    全流程演练：交易不上链
--sweep      日终归集（手动）：把托管工作钱包剩余资产先代币后 BNB（预留 gas）转回归集目标账户，完成后退出
--run        正式运行（V9/FStar 入场会申请许可、按需启动受管浏览器/验证码自动识别；交易真实上链）
--update     手动一键更新（自动装好 Node/npm，解密加密保存的 Token）
--install    仅安装/修复依赖(自动切换国内镜像)，装完退出
--help       查看帮助
```

一共 9 个命令（v1.12.0 新增 `--sweep`）。停止运行直接 **Ctrl+C**。第一次请按 `--probe → --init → --selftest → --dry-run → --run` 走一遍。

> 验证码默认自动识别（`CAPTCHA_AUTO_SOLVE=true`），不需要交互终端：首次遇到官方验证码时脚本会自动准备求解器（ddddocr 优先，tesseract.js 兜底，约需联网安装一次）。`--dry-run` 不上链；真实入场前请确认链上 `todayRounds / dailyRoundLimit / currentRound / expectedRound / circuitTripped` 等时点状态。

---

## 自动更新

**默认关闭**（`AUTO_UPDATE: false`）。要用的话在 `--init` → `[6] 网站与自动化 → [5] 自动更新/Token` 里显式打开，或手改 `config.json`。打开后：

- **启动时立即检测一次**，之后每 20 分钟检查一次（`UPDATE_CHECK_MS` 可调）
- 发现新版先记下来，只在**空闲窗口**下载、校验、原地替换，然后自动重启
- 空闲 = 没有轮次接近满员 / 不在抢位区间 / 没有交易在途 / 不在结算开轮中
- 连续等不到空闲窗口超过 2 小时也**只提示你手动 `--update`，不会强制打断抢单**
- 失败重试间隔 `UPDATE_RETRY_MS`（默认 60 秒）；遇到 GitHub API 限流会退避 15 分钟，不会每 10 秒刷一次 API

**公开仓库不需要 token**。只有私有仓库才需要 GitHub 只读 token。v1.11.0 起在 `--init` → `[6] 网站与自动化 → [5] 自动更新/Token` 里粘贴（输入不回显），保存时由脚本用本目录 `secret.key` 自动加密为 `config.json` 的 `UPDATE_TOKEN_ENC`（`ftssec1:…`，AES-256-GCM）。旧版明文 `UPDATE_TOKEN` 在下次向导保存时自动迁移为加密，更新器仍兼容读取旧明文与环境变量 `FTS_UPDATE_TOKEN`（优先级最高）。

```json
{
  "AUTO_UPDATE": true,
  "UPDATE_REPO": "0041995/FTS-Queue-Bot",
  "UPDATE_TOKEN_ENC": "ftssec1:（自动加密保存，不含明文）"
}
```

⚠️ `secret.key` 与 `wallets.json` 同等重要：能同时拿到 `config.json` 和 `secret.key` 的人才能解出 token；请勿把它们提交到 Git、同步网盘或发给他人。`scripts/update.sh` / `scripts/update.ps1` 也使用同一份 `secret.key` 解密 token。

> 更新只替换 `autofts.sh` / `autofts.ps1` 本身，`wallets.json`、`config.json`、`logs/`、`browser-cache/`、`extension/` 都不会动；下载失败或校验不通过时**不会覆盖**，旧版继续可用。

> Windows 用户请用 `autofts.ps1`：它会自动收紧钱包文件权限；Git Bash 里跑 `.sh` 版没有这层保护。

**校验链的边界（请看清）**：`SHA256SUMS.txt` 与脚本来自**同一个 GitHub Release**，没有离线签名或固定公钥作为独立信任根。v1.7.1 增加了用 Release API 的 `digest` 对脚本本体和校验和文件做交叉校验，但能发布 Release 的人理论上仍可同时替换两者。最稳妥的做法是自己 `python3 build/build.py` 重建后 `sha256sum -c SHA256SUMS.txt` 比对，或干脆保持 `AUTO_UPDATE: false` 手动更新。

---

## 网页合约同步

游戏前端把合约地址写在 `VITE_P2_*` 等映射里。本工具可以从网页探测，但 v1.7.1 起**默认只用 `config.json` 里你自己核对过的固定地址**（v1.11.0 新增的站点自动探测只把链上校验通过的地址应用到本次运行的内存配置，不写回文件）：

| 设置 | 默认 | 说明 |
|---|---|---|
| `SITE_DISCOVERY` | `true` | v1.11.0：启动/`--probe` 从 `GAME_URL` 同域探测 V9/FStar 合约、市场合约、许可 API 与许可方式；链上 `getCode` 校验通过才在内存生效，失败保留内置/配置值。设 `false` 完全关闭 |
| `GAME_URL` | `https://fatris.fans/dapp/game` | 站点主域名或域名下任意页面（如 `https://fatris.fans`、`.../fstar/`）；`MARKET_URL`、`PERMIT_API_BASE`、`FSTAR_API_BASE`、`FSTAR_GAME_URL` 默认同源派生 |
| `WEB_AUTO_SYNC` | `false` | 是否在启动后台自动探测并写回 `config.json`。默认关 |
| `WEB_SYNC_ALLOW_FUNDS_KEYS` | `false` | 是否允许网页同步改写资金相关字段（`QUEUE_ADDR` / `USDT_ADDR` / `MINER_QUEUE_ADDR` / `MARKET_ADDR` / `FTS_TOKEN_ADDR` / `FSTAR_QUEUE_ADDR` / `FSTAR_FTS_ADDR`）。默认冻结 |

`--probe` 开头的网页探测会打印每个地址、每个被拒绝字段及原因。安全规则：

1. 链上校验必须**显式通过**；RPC 不可用 / 节点报错 / `getCode` 为空，**一个地址都不写回**
2. 只有 `VITE_*` 字面量映射命中、且字段在白名单里才可能写回
3. ABI 函数特征识别只作为**提示**，绝不用于写回（它是极宽松的文本启发式，容易认错地址）
4. 资金相关字段默认冻结，需显式 `WEB_SYNC_ALLOW_FUNDS_KEYS: true`

> 旧版在 RPC 掉线时会把网页上任意地址无条件写进 `config.json`，下一次启动就把它当成 USDT `approve` 的 spender —— 这是 v1.7.1 重点堵住的链路。

**扫描范围是「有上限的抽样」，不是全站全量**：完整扫描最多 15 个页面 / 40 个 JS、chunk 只递归 2 轮；启动时若开启自动同步，走轻量扫描最多 8 个 JS。页面链接来自 HTML 的 `<a href>`，SPA 路由按白名单前缀提取，VITE 映射只认字面量正则；压缩后变成变量引用或 `import.meta.env` 就抓不到。`FTS_ADDR` / `PAIR_ADDR` 是 v1.7.0 里两个永远没人读的死键，v1.7.1 已移除（现货价本来就从市场合约的 `fts()` / `pair()` / `usdt()` 读取）。

> v1.9.0 说明：官网 `VITE_P2_QUEUE` 现在就是 V9 队列，脚本默认 `QUEUE_ADDR` 也已是 V9 队列；v1.8.6 公告里“手动开同步会被改写成 V9、而脚本不懂 V9 会 revert”的风险不再成立。同步仍是可选的、默认全关；旧 V8 公告中“下个版本会把同步白名单改成显式区分 V8/V9 键”未单独实现，是否改由官方键值仍以白名单规则为准。**最稳妥的仍是保持 `WEB_AUTO_SYNC=false`、只使用你核对过的固定地址。**

---

## 设置项说明（都能在向导里点，不用改代码）

| 设置 | 默认 | 说明 |
|---|---|---|
| 参与房间 | 10U / 50U / 100U | 可多选；房间没开放会自动跳过 |
| 抢位区间 | 30 ~ 60 人 | 当前轮人数在这个区间才入场，避免挤不进或中签率太低 |
| 抢单延迟 | 0 ms | 开轮后等多久再入场 |
| 手续费 / Gas | 固定 0.05 gwei | 也可改成"跟链上价 + 上限保护" |
| 领取间隔 | 20 秒 | 多久扫一次可领取的轮次 |
| 最低 BNB | 0.005 | 低于这个值只提醒，不中断 |
| **多账号并发** | 多节点分层 | 账号自动平摊到 15 个优质节点并行跑，可稳定支持 100 个账号 |
| **中奖处理** | 自动领取 | 中奖后 48 小时内自动领额度；也可以选"不领取"（放弃该奖励） |
| **组矿机** | 关 | 开启后选模式：只用老额度 / 只用新版额度 / 两者都组 |
| **老系统固定支付** | 100 USDT | 仅老系统模式用；额度再高也只扣这个数 |
| **FTS 自动买入** | 关 | 监控市场挂单，单价≤你设的值时自动吃单；每日累计花费落盘，重启不清零 |
| **FTS 自动卖出** | 关 | 读 DEX 池真实价，达条件挂单；有冷却、累计上限、已有挂单检查，不会无限重复挂 |
| **授权额度** | 无限额度优先（`APPROVE_MODE=infinite`） | 每轮检查授权、不足自动补。默认 `infinite`：授 `MaxUint256` 无限额度，一次授权长期可用；若代币/合约拒绝无限授权，自动回落官网页面金额（V9 恰好 1 场票价；FStar 官网默认档位 10 场票价）。也可选 `webpage`（跟随官网页面）、`rounds`（票价×场数，最多 3 场）、`usd`（固定金额，最多 100 U） |
| **每日场次限制（V9）** | 关（不限） | 开启后输入每天最多入场场次；**开启后数值 0 就是 0 场（当天不允许入场），不是不限**；“不限”请关闭限制。达上限时在授权之前就跳过（零交易）。单账号可在 `[1] 账号管理 → [4]` 覆盖 |
| **FStar 每日场次限制** | 关（不限） | 与 V9 分开计数（`fstar-entry-counter.json`）；同样“开启后 0 = 0 场” |
| **灵活资金决策** | 关 | 开启后某账号 USDT / BNB / **FTS** 不足时，从富余账号匀 USDT、匀 BNB、转 FTS（真实链上转账）；`FLEX_DONOR_KEEP_USDT=20` / `KEEP_BNB=0.01` / `KEEP_FTS=0` |
| **验证码自动识别** | 开（`CAPTCHA_AUTO_SOLVE=true`） | 唯一开关；开启后自动安装/调用 OCR 求解器（ddddocr 优先，tesseract.js 兜底），关闭则遇到验证码直接暂停该账号 |
| **网站地址与探测** | `GAME_URL=https://fatris.fans/dapp/game`，`SITE_DISCOVERY=true` | 填主域名或域名下任意页面即可；启动/`--probe` 自动探测 V9/FStar 合约、市场合约与许可 API 及许可方式（链上校验+同源校验） |

> 上表 `组矿机 / 老系统固定支付 / FTS 自动买卖 / 中奖处理 / 领取间隔` 等是 v1.8.x 延续的旧模块与旧设置；v1.9.0 只重点升级入场，**依赖 V8 专用地址或 ABI 的模块没有在 V9 上验证**，不要把它们当作 V9 已支持。`QUEUE_ADDR` 的默认值已是 V9 队列 `0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E`；旧 `config.json` 若显式写了 V8 `QUEUE_ADDR`，脚本**不会自动覆盖**（详见 [docs/MIGRATION.md](docs/MIGRATION.md)）。

### v1.9.0 新增：浏览器自动化（`--init` → `[18]`）

| 设置 | 默认 | 说明 |
|---|---|---|
| `BROWSER_AUTO` | `true` | 是否使用受管浏览器完成 V9 入场。`false` = 完全不使用浏览器，直接用 Node 最小请求头 |
| `BROWSER_AUTO_INSTALL` | `true` | 找不到 `BROWSER_PATH` / 系统 Chrome / Edge / Chromium 时自动安装受管 Chromium：Windows / Linux（x64）下载 Chrome for Testing 到脚本目录 `browser-cache/` 并解压（约 150–200 MB）；Termux 尝试 `pkg install -y chromium`。关闭则只告警并降级 |
| `BROWSER_HEADLESS` | `true` | 受管浏览器无头运行（Termux 恒为无头） |
| `BROWSER_PATH` | `""` | 指定 Chrome / Chromium / Edge 可执行文件；留空则自动寻找系统浏览器、`browser-cache/` 缓存，再按 `BROWSER_AUTO_INSTALL` 决定是否自动安装 |
| `BROWSER_PROXY` | `""` | 可选代理地址，**只作用于受管浏览器**（Node 降级路径不经过它）。失败默认降级直连并告警；本版没有单独的代理严格模式开关 |
| `BROWSER_ENV_VARY` | `true` | 按账号确定性生成自洽的环境画像（UA / 语言 / 时区 / 视口 / DPR / 触摸 / 硬件 / WebGL）；同一账号每次一致。关则使用浏览器默认 |
| `BROWSER_STAGGER_MS` | `1200` | 每个账号入场前按「地址 / 房间 / 轮次」确定性错峰 0～该值毫秒（0 = 关闭） |
| `EXTENSION_MODE` | `"auto"` | 可选 MV3 扩展：`auto` 尝试加载，扩展文件缺失或加载失败时**明确降级 CDP-only**；`on` 要求加载成功（失败告警并停用本进程受管浏览器，不假装加载成功）；`off` 禁用。Termux 无论配置如何强制禁用 |
| `EXTENSION_DIR` | `""` | 扩展目录；留空依次查找脚本目录 `extension/`、`dist/extension/` 等默认位置。Release 若未附带解压后的 `extension/`，可解压 ZIP 后用此项指定 |

> 浏览器自动安装仅支持 Windows / Linux x64 的 Chrome for Testing；其它平台/架构请设置 `BROWSER_PATH` 使用系统浏览器，或让脚本降级。所有浏览器安装文件只落在脚本目录的 `browser-cache/`，不写系统目录；不想自动下载可在首次运行前设 `BROWSER_AUTO_INSTALL=false`。

### v1.11.0：验证码自动识别（`--init` → `[6] 网站与自动化 → [4] 验证码自动识别`）

| 设置 | 默认 | 说明 |
|---|---|---|
| `CAPTCHA_AUTO_SOLVE` | `true` | **唯一开关**。开启：遇到官方 `CAPTCHA_REQUIRED` 时脚本自动准备并调用 OCR 求解器——`captcha-solver/solver.py`（ddddocr；自动找 python3、缺失时用系统包管理器装 python3-pip，国内 pip 镜像安装到 `captcha-solver/pydeps`）+ `captcha-solver/solver.cjs`（tesseract.js 兜底；npm 国内镜像）。关闭：不识别、不提交答案，遇到验证码直接有界暂停该账号 |
| `CAPTCHA_MAX_ATTEMPTS` | `3` | 最大尝试次数（1–10）；达到后暂停该账号 `CAPTCHA_PAUSE_MS`，不无限重试 |
| `CAPTCHA_PAUSE_MS` | `300000` | 暂停时长（毫秒，至少 1000；默认 5 分钟）；暂停窗口内该账号不提交答案，其他账号/母币不受影响 |
| `CAPTCHA_BACKOFF_MS` | `1500` | 高级项（手改 `config.json`）：失败指数退避基数，封顶 15000ms |

> v1.11.0 已移除 `CAPTCHA_MODE` / `CAPTCHA_COMMAND` / `CAPTCHA_EXTERNAL_URL` / `CAPTCHA_EXTERNAL_KEY_ENV` / `CAPTCHA_MANUAL_TIMEOUT_MS`：**不再支持**用户自配命令、外部求解地址或人工答案文件，向导保存时会自动清除这些旧字段（旧 `CAPTCHA_MODE=disabled` 迁移为关闭，其余旧模式迁移为开启）。验证码答案不写入日志或状态文件；临时图片（`captcha-solver/tmp/`）用完即删。脚本只通过官方接口提交答案并遵循其刷新语义，不绕过验证码。高级用法：可在 `captcha-solver/solver.cjs` 放置自定义识别脚本（`node solver.cjs <图片>`，stdout 最后一行作为答案），引擎会优先复用。**真实图形验证码上的 OCR 准确率尚未实测**（见 docs/UNVERIFIED.md）。

### 子币 / FStar（星辰计划，`--init` → `[3] 子币 FStar`）

> FStar 官方门户 `https://fatris.fans/fstar/` 已上线。v1.11.0 起 FStar 与 V9 在设置、许可、验证码、灵活资金、每日场次、领取机制上完全统一，FStar 站点/合约/许可 API 由站点自动探测，不再手填。FStar 使用自己的 `FSTAR_ROOMS`（不共用 V9 的 `ROOMS`），共用 `BROWSER_*`、`CAPTCHA_*`、灵活资金与人数区间/延迟等设置；V9 与 FStar 同时开场时**并行**处理。

| 设置 | 默认 | 说明 |
|---|---|---|
| `FSTAR_ENABLED` | `true` | 是否启用 FStar 入场；默认开。与 V9 同时运行；FTS 不足、FStar 熔断、未开场、已满会自动跳过，不影响 V9 母币 |
| `FSTAR_ROOMS` | `[0, 1, 2]` | FStar 参与房间（与 V9 的 `ROOMS` 独立）：0 微光启星厅 3 FTS、1 星辉初耀厅 10 FTS、2 流星聚能厅 30 FTS；未开放/已满自动跳过 |
| `FSTAR_DAILY_ENTRY_LIMIT_ENABLED` | `false` | FStar 本地每日入场限制开关；`false` = 不限 |
| `FSTAR_DAILY_ENTRY_LIMIT` | `0` | 开关为 `true` 时每天最多入场场次（所有账号合计）：**0 = 0 场，不允许入场**。FStar 每日计数单独保存在 `fstar-entry-counter.json`，不占 V9 的 `DAILY_ENTRY_LIMIT`；链上 FStar 自己的每日额度与熔断仍严格生效 |
| `FSTAR_QUEUE_ADDR` / `FSTAR_TOKEN_ADDR` / `FSTAR_FTS_ADDR` / `FSTAR_RISK_CONTROL_ADDR` / `FSTAR_ENTRY_VERIFIER_ADDR` | 官方值（见 `config.example.json`） | 高级项：内置默认值与官网一致，启动时还会由站点自动探测覆盖（链上校验通过才采用）。通常无需设置；向导保存时会清除旧的手填字段 |
| `FSTAR_API_BASE` / `FSTAR_GAME_URL` | 由 `GAME_URL` 同源派生（官方站点为 `https://fatris.fans/api/fstar-permit`、`/fstar/`） | 高级项：许可 API 基地址（子路径 `/challenge`、`/session`、`/permit`、`/captcha/refresh`）与门户页；可被站点自动探测更新 |

> FStar 入场无 referrer 参数，签名与许可由同一个本地钱包完成；门票用 FTS（`0xe27023ef180541ce8dce4f507c7914b1f59fd96c`）支付，首次 `approve` 默认无限授权（`MaxUint256`），被拒时回落官网默认档位（10 场票价）。**v1.11.0 起 FStar 自动领取与 V9 同一套机制**：`claimRefundAndAirdrop`（未中奖返利+空投）、`claimWin(room, round, minFstarBought)`（中奖，`buybackBps` → 路由报价 × 97%）、`claimRefundOnly`（超时退款）；未参与/未结算/已领/窗口过期均跳过。FStar 推荐关系读取 `referralAdapter.referrerOf`（与 V9 `referrerOfV2` 同一份链上关系）。真实 live FStar 入场与领取交易仍未验证，见 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)。

### 高级项（不在向导里，手改 `config.json`）

| 设置 | 默认 | 说明 |
|---|---|---|
| `PERMIT_API_BASE` | `https://fatris.fans/api/entry-permit` | V9 入场许可 API 基地址（无尾斜杠；子路径 `/challenge`、`/session`、`/permit`、`/captcha/refresh`） |
| `RISK_CONTROL_ADDR` | `0x360a717f016c6e4D0D2C13B2B0E7F012e9Eb4deb` | V9 风控合约；用于读取 `circuitTripped()` |
| `ENTRY_VERIFIER_ADDR` | `0x1f8D57Ed0887db9f34a82666A97F1Cf950e38942` | V9 入场许可验证器（只读核对/记录用） |
| `CLAIM_WIN_SLIPPAGE_BPS` | `300` | claimWin 最小输出滑点（基点，0–5000）；用于 V9 `minFtsOut` 与 FStar `minFstarBought` 的路由报价折减 |
| `FLEX_DONOR_KEEP_FTS` | `0` | 灵活资金决策从 donor 转 FTS 时给 donor 保留的最少 FTS |
| `FSTAR_APPROVE_WEB_ROUNDS` | `10` | 授权模式为 `webpage`（或无限授权被拒回落）时 FStar 授权的场数（官网默认档位 10 场） |
| `APPROVE_MAX_ROUNDS` / `APPROVE_MAX_USD` | `3` / `100` | 仅旧版 `rounds` / `usd` 授权模式的硬上限 |
| `CAPTCHA_BACKOFF_MS` | `1500` | 验证码失败退避基数（毫秒），封顶 15000 |
| `BROWSER_PAGE_TIMEOUT_MS` | `20000` | 受管浏览器打开游戏页并等待目标源提交的超时（毫秒） |
| `BROWSER_LAUNCH_TIMEOUT_MS` | `45000` | 受管浏览器启动并连上 CDP 的超时（毫秒） |
| `FSTAR_FTS_ADDR` | `0xe27023ef180541ce8dce4f507c7914b1f59fd96c` | FStar 门票用的 FTS（母币）合约；用于余额、授权与 `approve` |
| `FSTAR_RISK_CONTROL_ADDR` | `0x464Fd584B5adfCf8D6B65bAA23A4e54DFd98c090` | FStar 风控合约；用于读取 `circuitTripped()` |
| `FSTAR_ENTRY_VERIFIER_ADDR` | `0x3A73A2e9c9aBa9579F49e3B1D600Ed4a2bffbE40` | FStar 入场许可验证器（只读核对/记录用） |
| `FSTAR_GAME_URL` | `https://fatris.fans/fstar/` | FStar 官方门户页面地址（浏览器页面上下文导航用） |

---

## 矿机到底怎么来的（玩家版）

> v1.9.0 说明：本节是 v1.8.x 的 V8 时期规则说明，保留作历史参考；矿机 / 组机 / 领奖模块的 **V9 链上兼容未验证**，本次升级重点为入场。

1. **只有中奖才有新额度**。每中一次，额度 += 该房间票价（10 / 50 / 100U）。
2. **额度不清零、可累积**。攒到房间阈值（10U 房是 100U）就能组机。
3. **组机要再付一笔 USDT + 等值 FTS**，组成 LP 锁进游戏，矿机按 **100 天**慢慢释放。
4. **老系统是"固定 100U"**：只要你老额度 ≥ 100U，组机就只扣 100U，额度是 120 还是 300 都一样。
5. **新版是"按额度实额"**：额度 120U 就扣 120U。想省钱就让额度刚好停在 100 再组。
6. **提前撤仓**会退回 USDT 本金腿，但剩余未释放的额度作废。

> **产出领取**：脚本默认每 45 秒检查一次新版/老版矿机的可领 FTS，只要 `pending > 0` 就立即领取，**不会攒到最后一块**（`MINING_CLAIM` / `MINING_CLAIM_MS` 可调）。

---

## 影响与边界（请一定看清）

- ❗ **中奖率固定 2%**（100 席抽 2 人），脚本不改变、也无法预测
- ❗ **每轮 V9 入场都要真实支付 USDT + BNB gas；FStar 入场要用 FTS 付门票并付 BNB gas**，会花钱，请只用亏得起的资金
- ❗ **V9 / FStar 入场需要官方许可**：许可由官方接口签发，可能被拒绝、过期、限流或要求验证码；`circuitTripped=true` 时脚本暂停新入场（风控状态读取失败也按熔断处理，宁可不入场）；脚本不绕过许可、验证码或熔断
- ❗ **FStar 与 V9 同时开启会各自占用对应资金与额度**：V9 用 USDT，FStar 用 FTS；两者自动化互不阻塞，但某一个失败/跳过不代表另一个也会成功
- ❗ **不保证盈利**：退款比例、空投数量、矿机规则、FStar 奖励规则都由项目方合约决定，可能随时调整
- ✅ **脚本能做的**：按规则自动完成许可申请与入场、自动跳过未开放/已满/熔断/余额不足的轮次，尽量不漏掉脚本可见的场次与奖励；官方接口拒绝、网络与链上状态导致的失败不在保证范围内

请自行确认所在地区法规和 [Fatris 官方规则](https://fatris.fans/dapp/game) 是否允许自动化工具。本项目与官方无任何关联。

---

## 适合谁

**适合**：已经在玩、有多个号、经常漏领、想把脚本挂在电脑/服务器/Termux 长期跑的人。

**不适合**：找"稳赚/必中"工具的人、想放主钱包或大额资金的人、所在地区不允许的人。

---

## 安全与隐私

- **私钥不出本机**：只存在运行目录的 `wallets.json`，不上传、不回传。Windows 版自动收紧文件权限。V9 / FStar 许可流程只把**钱包地址、官方挑战消息的 `personal_sign` 签名与房间号**发给 `fatris.fans` 官方许可接口（与官网前端一致），不会上传私钥或 `wallets.json`。
- **自动加密存储（v1.11.0，无需密码）**：脚本首次需要写 `wallets.json` 时自动生成 `secret.key`（32 字节随机，权限 0600），把 `wallets.json` 整体加密为 AES-256-GCM 密文（scrypt 派生密钥，私钥与钱包地址都在密文里），GitHub 更新 Token 加密为 `config.json` 的 `UPDATE_TOKEN_ENC`。加解密对你是透明的，**没有任何输入密码的交互**，也不需要 `FTS_WALLET_PASSWORD`。⚠️ `secret.key` 是解密钥匙：请像保护 `wallets.json` 一样保护它（不要提交 Git、不要发聊天工具）。旧版 v1 密码加密文件可设一次 `FTS_WALLET_PASSWORD` 自动迁移为自动加密；忘记旧密码可在向导里清空全部重录。JS 字符串不可变，明文无法可靠清零，真正的保护来自文件权限与加密。
- **授权：无限优先，被拒回落**：默认 `APPROVE_MODE=infinite`，对 USDT（V9）与 FTS（FStar）默认授权 `MaxUint256`（“有无限授权就尽量一次授满”）；若代币/合约拒绝无限授权，自动回落官网页面金额（V9 恰好 1 场票价，FStar 10 场票价）。旧版 `rounds` / `usd` 模式保留，按场数最多 3 场、按 U 数最多 100 U，并已废弃“填 0 = 全部余额”。`approve` 不会锁定你的资金；注意无限授权意味着 spender 在授权范围内可划走该代币，直到你撤销授权。`--selftest` / `--probe` 只读。
- **只读模式可验证**：`--probe` / `--selftest` 不需要私钥、不花一分钱；`--selftest` 不申请许可、不启动浏览器。`--dry-run` 会真实请求许可与验证码（真实 HTTP）但不广播交易。
- **完全开源**：代码在 `src/`，产物由 `build/build.py` 生成，`dist/` 也随仓库入库，可自行构建比对。
- **外联域名（可枚举）**：BSC RPC / WSS 节点、`fatris.fans`（站点自动探测与网页合约探测、`/api/entry-permit` 与 `/api/fstar-permit` 许可接口、验证码刷新、`/api/game-stats/bindings/user/<地址>` 推荐关系查询、`/fstar/` 与 `/dapp/game` 页面）、`googlechromelabs.github.io` 与 `storage.googleapis.com`（仅自动安装 Chrome for Testing 时获取版本元数据与下载浏览器）、Termux 的 `pkg` 软件源与 Linux 系统包管理器软件源（仅在 Node/npm 缺失或过旧、或 Termux 自动装 Chromium 时）、`api.github.com` 与 `github.com`（检查更新、下载附件）、`registry.npmmirror.com` / `mirrors.huaweicloud.com` / `mirrors.cloud.tencent.com`（安装 npm 依赖，三个国内镜像）、`pypi.tuna.tsinghua.edu.cn` / `mirrors.aliyun.com` / `pypi.org`（仅自动安装验证码求解器 ddddocr 时）、`npmmirror.com` / `mirrors.tuna.tsinghua.edu.cn` / `nodejs.org`（仅自动下载 Node.js 运行时或 tesseract.js 训练数据时）。若显式配置 `BROWSER_PROXY`，受管浏览器会走该代理。**没有后台服务，也没有把私钥或 `wallets.json` 主动外传的代码**；但「只跟 BSC 节点和游戏合约通信」是不准确的旧说法。
- **受管浏览器、扩展与验证码**：浏览器缓存/隔离 profile 只在本机脚本目录（`browser-cache/`、`browser-profiles/`）；可选扩展不持私钥、不签名、不广播，页面上下文请求头由浏览器自然产生。验证码自动识别求解器与临时图片只在 `captcha-solver/`（临时图片用完即删），**答案不写入日志或状态**，只通过官方接口提交。浏览器/扩展失败只降级为 Node 最小请求头，不会绕过官方许可或验证码校验。
- **转账能力（默认关）**：`FLEX_DECISION` 开启后会转 BNB / USDT / **FTS** 给自有账号，`startGapFixer()` 会发 0 值自转，FTS 买卖会 `fillOrder` / `createOrder`。所以「完全没有转账能力」是不准确的旧说法 —— 这些路径默认关闭，且只面向你自己的账号。
- **依赖供应链**：`ethers` / `ws` 固定精确版本、带 `--ignore-scripts`，装完校验版本。**只用国内公开镜像**（npmmirror → 华为云 → 腾讯云，依次自动切换），官方源已禁用；可用环境变量 `FTS_NPM_REGISTRIES` 自定义镜像列表。npm 自身会校验 registry 返回的包完整性，但没有随仓库附带 lockfile，这是已知边界。

⚠️ `wallets.json` **就是你的私钥**。别同步网盘、别发聊天工具、别提交 Git，务必用专门的小号钱包。

> v1.11.0 加密用法（无需任何密码）：
> ```
> bash autofts.sh --run    # 首次运行自动生成 secret.key，并把 wallets.json 自动加密为 v2 密文
> ```
> 备份/迁移时请同时保留 `wallets.json` 与 `secret.key`（同在脚本目录）。只有 `wallets.json` 没有 `secret.key` 无法解密；此时可用向导清空重录账号。旧版 v1 密码加密文件只迁移一次：`FTS_WALLET_PASSWORD=旧密码 bash autofts.sh --run`。

---

## 常见问题

**Q：能操控"不中奖"吗？**
不能。每轮由 Chainlink VRF 链上随机抽 2 人，客户端没有任何可影响的输入。唯一能做的是中奖后选择领不领额度（不领则 48 小时后作废，但门票钱也不会退，不建议）。

**Q：新版额度能转回老系统做固定 100U 吗？**
不能。桥接是单向的（`migrateOldQuota` 老→新），合约里没有任何新→老接口。

**Q：中奖了但没在 48 小时内领会怎样？**
奖励作废，额度不补。脚本默认会自动领取；如果你手动关了，记得自己盯着。

**Q：推荐人地址怎么填？**
直接回车即可。v1.11.0 与官网前端同序自动识别：① V9 队列 `referrerOfV2`；② FStar 推荐适配器 `referralAdapter.referrerOf`；③ 官网绑定 API `GET /api/game-stats/bindings/user/<地址>`（`bound:true` 才采用）。查不到才自动用零地址（无推荐人），不影响入场。FStar 入场没有 referrer 参数。**推荐人关系首次入场时绑定，链上不可更改**，请确认地址正确。运行时用节点池，向导/`wadmin detect-referrer` 用 `config.json` 的 `HTTP_POOL` 前几个节点。

**Q：从旧版本升级到 v1.11.0，旧的 `config.json` 和 `wallets.json` 还能用吗？**
能，且不需要手动迁移密码。`wallets.json` 可以直接沿用：明文会在首次运行时自动加密为 v2（`secret.key` 自动生成）；旧版 v1 密码加密文件设一次旧密码环境变量 `FTS_WALLET_PASSWORD` 启动即自动迁移为免密码自动加密（忘记旧密码可在向导里清空重录）。旧 `config.json` 的设置继续有效，新字段缺席时用默认值；旧 `CAPTCHA_MODE` / `CAPTCHA_COMMAND` / `CAPTCHA_EXTERNAL_*` 迁移为唯一开关 `CAPTCHA_AUTO_SOLVE`（`disabled` → 关，其余 → 开）并在向导保存时清除；旧 `DAILY_ENTRY_LIMIT>0` 仍视为开启该场数；旧明文 `UPDATE_TOKEN` 在向导保存时自动迁移为 `UPDATE_TOKEN_ENC`。**唯一需要注意**：如果旧 `config.json` 显式写了旧 V8 的 `QUEUE_ADDR`，脚本不会自动覆盖——请删掉该字段或改成 V9 默认 `0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E`。详见 [docs/MIGRATION.md](docs/MIGRATION.md)。

**Q：v1.11.0 会动我的钱包或自动转账吗？**
不会新增对外转账。入场/领取会在链上按需做 USDT（V9）与 FTS（FStar）授权并发送入场/领取交易；默认无限授权（`MaxUint256`，被拒回落官网页面金额），所以 spender 在授权范围内可划走对应代币，介意可在 `config.json` 把 `APPROVE_MODE` 改为 `webpage`。`FLEX_DECISION` 等跨账号转账仍默认关闭，开启后也只在你自己的账号之间转 BNB / USDT / FTS。`wallets.json` 仍是你本地私钥的唯一存放处，v1.11.0 起自动加密（`secret.key`）。

**Q：需要自己装浏览器吗？**
通常不用。默认 `BROWSER_AUTO=true`、`BROWSER_AUTO_INSTALL=true`：先找 `BROWSER_PATH` / 系统 Chrome·Edge·Chromium，找不到才在 Windows / Linux x64 下载 Chrome for Testing 到 `browser-cache/`（约 150–200 MB），Termux 尝试 `pkg install -y chromium`。下载/启动失败或 `BROWSER_AUTO=false` 会告警并改用 Node 最小请求头（不绕过官方校验）。想用现有浏览器就设 `BROWSER_PATH`；不想自动下载就设 `BROWSER_AUTO_INSTALL=false`。

**Q：遇到验证码怎么办？**
默认 `CAPTCHA_AUTO_SOLVE=true`：脚本会自动准备并调用 OCR 求解器（`captcha-solver/` 下：ddddocr 优先，tesseract.js 兜底，首次可能需要联网安装），识别答案后自动提交给官方验证码接口；最多尝试 `CAPTCHA_MAX_ATTEMPTS`（默认 3）次，仍失败则暂停该账号 `CAPTCHA_PAUSE_MS`（默认 5 分钟），暂停期内不再请求许可 API，到期自动恢复；答案不写入日志或状态，临时图片用完即删。关掉这个唯一开关（`CAPTCHA_AUTO_SOLVE=false`）后，遇到验证码不识别、不提交，直接有界暂停该账号。不再支持自配命令、外部求解或人工答案文件。

**Q：旧的领奖 / 退票 / 组矿机 / FTS 买卖在 V9 上还能用吗？**
v1.11.0 已把 V9 母币领取（`claimRefundAndAirdrop` / `claimRefundOnly` / `claimWin` 含 `minFtsOut`）与 FStar 子币自动领取纳入同一套机制并用本地模拟链端到端验证（S2–S5、S17、S22、S31、S32）。组矿机（老系统 `formLP` 固定 100U）与 FTS 买卖逻辑保留原样；它们与 V9/FStar 真实链上交易的兼容性仍**未经真实主网交易验证**，请先用只读模式（`--selftest` / `--dry-run`）确认，不要用它们处理重要资金。

**Q：FStar（星辰计划）是什么？脚本怎么参与？**
FStar 是 2026-12-16 已上线的 Fatris 子币玩法，官方门户 `https://fatris.fans/fstar/`。`FSTAR_ENABLED=true`（默认）时与 V9 在同一个脚本、同一个受管浏览器里同时运行：按 `FSTAR_ROOMS`（默认 0 / 1 / 2）自动走 `/api/fstar-permit` 许可并调用 FStar lotteryQueue 的 `enterQueueWithPermit(room, permit, signature)`，门票用 FTS 支付（先 `approve` FTS 给 FStar 队列，默认无限授权）。v1.11.0 起 FStar 与 V9 统一：同样的授权策略、灵活资金（可从富余账号转 FTS）、验证码自动识别、每日场次语义（`FSTAR_DAILY_ENTRY_LIMIT_ENABLED` 关闭才是不限，开启时 0 = 0 场）、每日计数独立（`fstar-entry-counter.json`），并新增**子币自动领取**（返利/空投、中奖 `claimWin`、超时退款）。FStar 的站点/队列/API 由 `GAME_URL` 自动探测，不再手填；V9 与 FStar 同时开场时并行处理。FTS 不足、FStar 熔断、未开场、已满会自动跳过，不影响 V9 母币。真实 FStar 入场/领取交易仍未在主网验证。

**Q：V9 和 FStar 同时开会不会互相拖累？**
不会因为一个失败就把另一个停掉：两者分开缓存链上房间 / 轮次状态、分开队列与许可 API，并且**并行**申请许可与入场（同一账号写交易仍由 nonce 互斥串行，不会撞号）；FStar 本地每日计数单独保存（不占 V9 的 `DAILY_ENTRY_LIMIT`）。同一个受管浏览器进程里按「通道 + 账号」隔离页面上下文；验证码按通道 + 账号暂停；FStar 风控熔断只暂停 FStar 新入场，V9 风控也不影响 FStar。它们共用 `BROWSER_*` / `CAPTCHA_*`、灵活资金与启动错峰。

**Q：最近官网 / 合约地址又变了怎么办？**
v1.11.0 起推荐只需在向导 `[6] 网站与自动化 → [1] 网站地址与探测` 填站点主域名或域名下任意页面（默认 `https://fatris.fans/dapp/game`）。启动/`--probe` 时脚本会从该站点的页面与 JS 自动探测 V9 母币合约、FStar 子币合约、市场合约、许可 API 路径与 `enterQueueWithPermit` 许可方式，做链上 `getCode` 校验与同源校验后应用到本次运行（探测失败保留内置/配置值）；`WEB_AUTO_SYNC` 仍默认关闭，不会擅自改写 `config.json` 的资金字段。也可继续用 `config.json` 里的 `QUEUE_ADDR` / `PERMIT_API_BASE` / `FSTAR_*` 等覆盖默认值。遇到 `--probe` / `--selftest` 报合约或接口不匹配，先对照官网与 [FTS-V9-Contracts](https://github.com/0041995/FTS-V9-Contracts) 核对，不要盲改。

**Q：真的能赚钱吗？**
它保证"不漏领"，不保证"一定赚"。收益取决于你中奖的运气和 FTS 的价格。

**Q：会不会把我钱包里的钱转走？**
脚本里**没有把资金转到外部地址的能力**：入场、领取、授权、组机都只跟游戏合约交互。但「完全没有转账能力」不准确 —— 默认关闭的灵活资金决策会在你自己的账号之间转 BNB / USDT / FTS，nonce 自愈会发 0 值自转，FTS 买卖会对市场合约下单。另外默认无限授权（`MaxUint256`）意味着官方队列 spender 在授权范围内可划走对应代币，介意请改为 `APPROVE_MODE=webpage`。真正的风险是 `wallets.json` + `secret.key` 一起泄露，机器安全靠你自己；请用专用小号、只放小额资金。

**Q：示例配置里 `ROOMS` 为什么只有 `[0]`？**
示例配置有意只启用房间 0，避免复制配置后意外在 3 个房间同时入场（代码默认值是 `[0,1,2]`，向导「恢复默认」也是 `"0,1,2"`）。房间数直接决定状态读取与入场请求量，按实际参与的房间配置最省资源。

**Q：多开账号会冲突吗？**
不会，每个账号独立计数、独立领取。脚本用**多节点分层**：账号自动平摊到 15 个优质 BSC 节点（9 个官方 + 6 个公共，2026-11-29 真实链基准测试通过才入池），每个节点有独立并发闸门，某节点忙不过来或被限流时，请求自动落到其它节点并行处理。**v1.8.6 起闸门与实际请求严格一致**：每次读请求真正发往被选中（并记账）的那个节点，账号级读取优先走账号专属节点。**100 账号真实链压测**（`test/real/stress-real.js`）：零 429、零崩溃、内存峰值 ~155MB、selftest 14s 完成。

闸门值也是实测定的：官方节点并发 16 是延迟拐点、取 14；公共节点并发 14 是拐点、取 12——都是取拐点前一位留余量，不是拍脑袋。账号数没有硬上限，想加更多就在向导里继续添加。进阶用户可在 `config.json` 里调 `NODE_TIER_CONCURRENCY`（`{"fast":14,"slow":12}`）、`RPC_MIN_SPACING_MS`（≥20ms）、`ACCOUNT_STAGGER_MS`（≥50ms），或设 `NODE_POOL_ENABLED: false` 退回单节点模式。

**Q：能长期挂着吗？**
可以，服务器 / Termux / 家用电脑都行，自带崩溃重启。安卓记得关电池优化。

---

## 免责声明

本项目是第三方自动化工具，与 [Fatris](https://fatris.fans/dapp/game) 官方无关。链上游戏有资金风险，规则与收益由合约决定，使用本工具产生的一切后果由使用者自行承担。请遵守当地法规与平台规则，理性参与。

v1.9.0 新增的 V9 / FStar 许可、验证码、风控熔断均由项目方控制，可能随时调整、限流或拒绝；自动化、多账号、多环境与验证码自动识别可能违反游戏条款或当地法律，请自行确认。脚本不绕过许可、风控、每日额度或验证码；真实入场是否成功、是否盈利均不作保证。FStar 支持自动入场与领取（返利/空投、中奖奖励、超时退款），其矿机、分红、推荐绑定等不在本工具自动范围。

## 许可证

MIT，见 [LICENSE](LICENSE)。

---

## 给开发者

源码在 `src/`：`src/core.js` 是旧核心（已接入 V9 / FStar 入场、风控、每日计数与 `src/v9.js` 桥接），`src/v9.js` 是 V9 / FStar 许可、受管浏览器与验证码引擎的构建产物（由 `src/v9/**` 经 `build/build-v9.mjs` 打包，入库）；`build/build.py` 把 `src/core.js`、`src/v9.js`、`src/probe.js`、`src/update.js` 注入两个模板，生成 `dist/` 里的单文件脚本与 `SHA256SUMS.txt`；仓库里的 `0041995/FTS-Queue-Bot` 是唯一官方仓库。

```bash
# 开发/测试依赖（运行时只有 ethers / ws；fflate 用于新增测试与扩展构建）
npm install ethers@6.15.0 ws@8.18.0 fflate@0.8.2 --no-audit --no-fund --ignore-scripts --no-save

# 仅维护者：改了 src/v9/** 后重新打包内嵌引擎（esbuild 只在此时需要）
npm install esbuild@0.25.12 --no-audit --no-fund --ignore-scripts --no-save
node build/build-v9.mjs             # 生成 src/v9.js（入库）；普通 build.py / Release 用户不需要 esbuild

python3 build/build.py              # 产物在 dist/，同时生成 SHA256SUMS.txt（会内嵌 src/v9.js；含扩展附件）
cd dist && sha256sum -c SHA256SUMS.txt
bash -n dist/autofts.sh
node --check src/core.js && node --check src/v9.js && node --check src/probe.js && node --check src/update.js

# 可选 MV3 扩展（固定 ID ngpbbjlfpnheagpianioeohabfhgheld）
node build/build-extension.mjs --verify   # 校验已有 dist 扩展产物，不需要签名私钥
node build/build-extension.mjs            # 重新构建 ZIP/CRX；需本地 build/extension-key.pem（不入库）与 fflate

# 新增 V9 / FStar 测试（最终文件名/命令以仓库与 docs/TEST-REPORT.md 为准）
node --test test/v9-engine.test.mjs       # 许可链、验证码、受管浏览器、安装器

# 旧单元回归（v1.8.6 起保留）
node test/sendtx-nonce.js           # nonce 重发回归测试
node test/approve-guard.js          # 授权额度边界（需 ethers）
node test/claims-flex.js            # 领取健壮性 / 灵活资金决策（需 ethers）
node test/semaphore-concurrency.js  # 并发闸门不顶穿
node test/rate-limits.js            # 并发/吞吐参数保护
node test/node-pool.js              # 多节点分层/溢出
node test/node-and-install.js       # 节点池清单/探测加严/依赖安装无交互
node test/alignment-fatris.js       # 与 fatris.fans 官网合约/ABI 对齐回归
node test/wallet-crypto.js          # 钱包加密（v1/v2 AES-GCM + secret.key 自动加密 + ftssec1 Token）
node test/auto-encrypt.js           # 免密码自动加密 / 旧版 v1 迁移
node test/web-sync.js               # 网页合约探测 / 站点自动探测（双币/市场/许可方式）
node test/trade.js                  # FTS 自动买卖逻辑
node test/daily-limit.js            # 每日场次限制（0 = 0 场 / 开关关闭 = 不限 / 账号级）
node test/safety-guards.js          # 授权上限 / 同步白名单 / 现货价 / ABI 兜底
node test/update-vercmp.js          # 版本比较 / 校验和 / 限流分类
node test/update-mock.js            # 更新器 + update.sh/ps1 端到端（mock GitHub API：Token 解密/下载回退/校验替换）
node test/dep-install.js            # 依赖安装镜像切换
node test/release-consistency.js    # 版本号与发行产物一致性
node test/perf-guards.js            # v1.8.0 资源占用护栏（定时器/节流表/节点选择等价性）

# 模拟链端到端测试（本地仿真 BSC 节点 + 仿真官网 + mock 许可 API/mock GitHub，不联网、不花钱）
node test/sim/scenarios.js          # 37 个运行场景：S1–S22（基础链路）+ S23–S30（V9/FStar 许可链/验证码）+ S31–S37（v1.11.0 新功能）
node test/sim/scenarios.js --v9     # 只跑 V9/FStar 许可链端到端场景 S23–S30
node test/v9-sim-e2e.js             # V9/FStar 许可链端到端门禁（run-all 项，本地 mock 链 + mock 许可 API）
node test/sim/modes.js              # 发行脚本 11 个模式（M1–M11：含 bash 与 PowerShell 管道 --init 向导全流程）
npm test                            # 一键跑全部单元测试（等价 test/run-all.js，共 22 项）

# 真实链测试（只读、不需要私钥、不花钱；需要外网可达 BSC 节点）
node test/real/bench.js             # 节点并发-延迟曲线 / 429 触发点 / 出块间隔 / revert 文本核对
node test/real/stress-real.js       # 100 账号 × 真实主网 selftest/dry-run/run 压测
```

> v1.12.0 的最终测试清单、通过数字与未验证项见 [docs/TEST-REPORT.md](docs/TEST-REPORT.md) 与 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)。`fflate` 仅测试/扩展构建需要，运行时不需要。

关键配置：`GAME_URL` / `SITE_DISCOVERY`（站点自动探测，默认开）、`QUEUE_ADDR`（V9 队列默认 `0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E`；旧 config 显式旧值不会被自动覆盖）、`PERMIT_API_BASE`、`RISK_CONTROL_ADDR`、`APPROVE_MODE`（默认 `infinite`）、`MINER_MODE`（old/new/both）、`MINER_USD`、`CLAIM_WIN`、`CLAIM_WIN_SLIPPAGE_BPS`、`DAILY_ENTRY_LIMIT_ENABLED` / `DAILY_ENTRY_LIMIT`、`FSTAR_DAILY_ENTRY_LIMIT_ENABLED` / `FSTAR_DAILY_ENTRY_LIMIT`、`FLEX_DECISION`（灵活资金决策，默认 false，支持 USDT/BNB/FTS）、`WEB_AUTO_SYNC`（默认 false）/ `WEB_SYNC_ALLOW_FUNDS_KEYS`（默认 false）、`TRADE_BUY_ENABLED` / `TRADE_SELL_ENABLED`（默认 false）、`AUTO_UPDATE`（默认 false），以及 `BROWSER_*` / `EXTENSION_*` / `CAPTCHA_AUTO_SOLVE` / `CAPTCHA_MAX_ATTEMPTS` / `CAPTCHA_PAUSE_MS` / `FSTAR_*`（默认值见上文设置表）。完整字段见 `config.example.json`。

**换合约不用改代码**：游戏网页会把合约地址写在 `VITE_P2_*` 映射里。脚本会做**有上限的抽样扫描**——从配置的页面出发，抓同域页面链接、递归 2 轮 JS chunk，解析字面量 `VITE_*` 映射；VITE 键缺失时还会用 ABI 函数特征做**提示性**识别（v1.7.1 起该结果不写回配置）。校验链上代码存在后，只有非资金字段且显式允许时才写回 `config.json`。

- 启动时后台**轻量扫描**（最多 8 个 JS，且默认不自动同步）
- `--probe` 开头的网页探测走**完整扫描**（最多 15 页 / 40 个 JS）
- **v1.11.0 站点自动探测（`SITE_DISCOVERY=true`，默认开）**：启动/`--probe` 从 `GAME_URL`（主域名或任意页面）出发，同域探测 `/dapp/game`、`/dapp/market`、`/fstar/` 等页面与 JS，识别 V9 母币合约、FStar 子币合约、市场合约、许可证 API 路径与 `enterQueueWithPermit` 参数形式，并做链上 `getCode` 校验与同源校验后**只应用到本次运行的内存配置**（不改写 `config.json`）；探测失败保留内置/配置值。查到的地址会出现在启动日志“站点自动探测(…) 更新 N 项”。链上/网页都不可信或被污染时，可在 `config.json` 设 `SITE_DISCOVERY: false` 只用固定配置。

> 说明：v1.11.0 起 FStar 官方门户 `/fstar/` 也在站点自动探测范围内；`WEB_AUTO_SYNC` 仍默认关闭，不要开 `WEB_SYNC_ALLOW_FUNDS_KEYS` 让网页同步改写 `config.json` 的资金字段。

**自动更新**：默认关闭；开启后引擎启动即检测一次新版本，之后每 20 分钟检查，发现后只在空闲窗口应用，超时也**不会**强制打断抢单。发布由维护者打 `v*` tag 触发，Release 正文取自 `RELEASE_NOTES.md`。`scripts/update.sh` / `scripts/update.ps1` 与主脚本同样支持自动安装 Node/npm、解密 `UPDATE_TOKEN_ENC` 与私有仓库 `asset.url` 下载回退。
