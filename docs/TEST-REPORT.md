# 测试报告 v1.14.0

日期：2026-12-26（Asia/Shanghai）。目标版本：v1.14.0（基于 v1.13.0，原仓库原地升级）。环境：Windows 11 开发机，Node v25.2.1，Git Bash（bash 5.x），PowerShell 7（pwsh），Python 3.14，ethers 6.15.0 / ws 8.18.0 / fflate 0.8.2（node_modules）。

> 原则：**所有自动测试都不发送真实链上交易、不访问真实生产许可接口的写路径、不花真钱**。v1.14.0 新功能全部在本地模拟链（mock 链节点 + mock 许可 API + mock HTTP 代理（含 CONNECT / `rotateUrl` / 出口 IP 检查 / 延迟）+ `MockIpCheck`）、单元测试、向导管道测试与构建/发行一致性检查中验证。标 **推断/待验证** 的内容见 [UNVERIFIED.md](UNVERIFIED.md)。旧的 v1.13.0 及更早报告保留在文末。

## 1. 构建与发行产物（v1.14.0）

| 命令 | 结果 | 说明 |
|---|---|---|
| `node --check src/core.js` | **通过** | 语法检查 |
| `node build/build-v9.mjs` | **成功**：`src/v9.js` 274.6kb | 打入新增 `wallet-lifecycle.mjs` / `ip-rotation.mjs` / `miners.mjs`，`__FTSV9.ops` 导出 |
| `node build/build-extension.mjs` | **成功**：v1.14.0，固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`；zip 38,089 B、sha256 `ee036c4e…091d271f`；crx 38,682 B、sha256 `fbeff5f3…49723a2c`；CRX3 自校验通过 | 旧 `autofts-extension-1.13.0.*` 已从 dist 移除；源 `extension/manifest.json` 版本 1.14.0 |
| `node build/build-extension.mjs --verify` | **OK**：v1.14.0、固定 ID、zip/crx 哈希同上、无私钥材料 | 不需要签名私钥 |
| `python build/build.py` | **成功**：`autofts.sh` 960,673 B（sha256 `b3edd36c…cbbd0e`）、`autofts.ps1` 994,741 B（`766f072f…2be71`）、`update.sh`（`8bc4f4c2…a0ba170`，未变）、`update.ps1`（`97ff325f…4ef7a`，未变）、`update.js`（`b3fde3d8…092151`，未变）；`README.md` 134,739 B（`c3030e60…696e38`） | 扩展附件 `autofts-extension-1.14.0.crx`（38,682 B，`fbeff5f3…49723a2c`）/`.zip`（38,089 B，`ee036c4e…091d271f`）、`extension-id.txt/.json`、`extension-public-key.pem`、`SHA256SUMS.txt`（11 项） |
| `bash -n dist/autofts.sh` | **通过** | 内嵌模板语法 |
| PowerShell Parser `dist/autofts.ps1` | **通过** | 0 语法错误 |
| `node --test extension/test/*.test.mjs` | **37/37 通过** | 扩展 background / manifest / protocol / content 断言同步到 v1.14.0 |

## 2. 单元测试与模拟链端到端（v1.14.0）

| 测试 | 结果 | 覆盖 |
|---|---|---|
| `node test/ops-modules.test.mjs` | **34/34 通过** | 含 v1.14 新增：wallet-lifecycle（每日限制只标当天/次日取消、储备、安全删除、隔日转出）、ip-rotation（同代理→切换→VPN→放弃、出口 IP 解析、追踪器）、miners（V9/FStar 仓位归一化、100 天释放保护、撤仓最小输出与计划）、ProxyPool/Affinity（体检延迟入库、速度优先排序、同代理换 IP 解封、同区 RPC）、`__FTSV9.ops` 导出 |
| `node test/ops-sim-e2e.js` | **21/21 场景通过**（S38–S58） | 新增 **S52 储备钱包** 17 项：3 个储备生成/不注资不调用、w1 被拒隔离→提升储备→补足储备→在岗仍 3 个、w1 永不入场；**S53 每日限制标记** 15 项：V9 达到今日上限→`daily_limited` 至次日 UTC+8、零许可请求、`list-text` 标记、重启到期自动清除入场、FStar 同样标记；**S54 时间记录/隔日补转出/互斥** 15 项：昨日已注资未转出+`PENDING_SWEEP` 启动 reactivate 跳过、空闲补转出成功、`wadmin inspect` 时间戳、转出失败保留资金并标 `PENDING_SWEEP`、次日空闲重试成功；**S55 安全清理** 15 项：列表/储备/安全钱包/有余额钱包/FStar 仓位/游戏锁仓，仅删除链上核实安全的钱包并写 `alerts.jsonl`，矿机保护拒删、`wadmin del/clear` 护栏，仓位关闭后重扫可删；**S56 矿机** 20 项：`scan --json` 识别 V9/FStar/旧矿机、非法/空选择校验、`withdraw --dry-run` 零发送、`withdraw --select 1,2` 3 笔撤仓交易且最小额正确、链上仓位关闭、余额回收、重扫解除保护、w3 仍保护拒绝删除、`sweep --select all` 资金守恒转回列表、列表账号零发送；**S57 IP 换 IP** 19 项：同代理 rotate（10.0.0.1→10.0.0.2 解封入场）、rotate 不变→切换代理入场且旧代理保持封禁、直连+VPN 命令+`MockIpCheck`（198.51.100.x 变化入场）、无可用出口放弃且不再请求；**S58 代理管理/速度优先** 23 项：`proxy-add/list/list-text/edit/del/clear`、去重/非法退出码 4、凭据不泄露、延迟 20ms vs 450ms 健康检查写入与业务全部走快代理、`proxy-test` 表格与退出码、黑洞代理失败/未知出口、无凭据泄露 |
| `node test/rate-limits.js` | **7/7 通过** | 并发/间隔/错峰保护；基线桩补充 v1.14 新配置默认键 |
| `node test/run-all.js` | **24/24 套通过** | 见下方回归结果 |
| `node test/release-consistency.js` | **通过** | 版本 1.14.0、源码/模板/发行/文档/示例配置/工作流一致；新增 v1.14 能力标记与默认值断言 |
| `node test/sim/modes.js --only M14` | **10/10 通过** | bash 向导 [11] 添加/编辑代理、代理池 15 项设置、换 IP 10 项设置、RPC 地域映射、[12] 守护 15 项设置落盘；不泄露 `s3cr3t` 与 `ROTATESECRET`；`--help` 列出 `--cleanup/--miners/--proxy-test` 与 12 个模式 |
| `node test/sim/modes.js --only M15` | **9/9 通过** | PowerShell 向导 [11]/[12] 同一套流程与配置落盘、凭据不泄露 |
| `node test/sim/modes.js`（M1–M15） | **116/116 通过**（15 个模式，用时 254s） | 含 M10 24 项、M11 22 项、M12/M13 一键转回、M14 10 项、M15 9 项；v1.11/v1.13 旧向导流程未被破坏 |
| 真实链只读核对（2026-12-26，BSC publicnode，`eth_getCode`/`eth_call`，零交易） | **通过** | V9 `PositionVault` 14,795B、V9 `gameLockV7` 6,059B、legacy `gameLockV7` 3,232B、FStar `PositionVault` 8,325B、FStar `miningVault` 3,316B、V9/FStar LP pair 各 14,981B 均有链上代码；V9 pair `totalSupply()` 可读（`307875442911769377076252`）；证实默认矿机/交易对地址非空合约（真实撤仓仍属 V14-1 待验证，不发交易） |

## 3. 旧场景回归（v1.13.0 基线）

- `test/sim/scenarios.js` 旧场景（S1–S51）在 `BASE_CONFIG` 显式关闭 v1.14 新默认（`WALLET_DAILY_LIMIT_MARK:false`、`WALLET_RESERVE_COUNT:0`、`WALLET_AUTO_DELETE:false`、`MINER_TRACK:false`、`IP_ROTATE_ENABLED:false`、`SWEEP_IDLE_RETRY:false`）后保持原断言语义；S38–S51 在 `ops-sim-e2e.js` 中全数通过；`run-all.js` 的 v9-engine、v9-sim-e2e、alignment-fatris、wallet-crypto、auto-encrypt、daily-limit、safety-guards 等旧套件全部 PASS。
- 关键防回归点：旧 `wallets.json` 无新字段时全部默认兼容；`wadmin del/clear` 护栏对旧手工账号不误伤；每日限制清除只恢复 `daily_limited`，不触碰 `quarantined`；清理保护列表/储备/矿机保护期；速度优先与容量约束并存；`PROXY_FALLBACK_DIRECT` 默认仍 false。

## 4. 安全与凭据检查（v1.14.0）

- 向导 [11] 代理 URL、`rotateUrl`、VPN 重拨命令输入不回显；摘要/列表只显示“已配置（隐藏）/已配置”，`wadmin proxy-list` 使用 `***@` 掩码；M14/M15 断言输出不含测试密码 `s3cr3t` 与换 IP token `ROTATESECRET`。
- `proxy-add` 经 stdin JSON 传入，不进入命令行参数；`VPN_ROTATE_COMMAND`/代理凭据不写日志；`wadmin proxy-edit` 输出对 `rotateUrl` 只打印“已配置(不显示)”。
- `cleanup` 删除前链上核实无矿机/无币/不可参加游戏，写 `logs/alerts.jsonl`；矿机保护/列表/储备/资金账户永不删除。
- 本轮未使用任何真实私钥、真实资金钱包或真实生产许可写接口；不打印/不保存 GitHub Token；`test/e2e/` 为本地证据不入库。

## 5. CI 与 GitHub Release（v1.14.0，2026-12-26）

- 首次 tag 触发的 CI run `51941016212` 在「校验已入库的 1.14.0 扩展产物」失败：原因是 Windows 工作区构建时 `extension/README.md` 等为 CRLF，而 CI checkout 按 `.gitattributes eol=lf` 为 LF，导致 ZIP 条目与 `dist/extension/` 字节不一致。已把 `extension/` 文本源码规范化为 LF 后重新构建 zip/crx（zip 38,089 B / crx 38,682 B），并更新 `dist/SHA256SUMS.txt`、`extension-id.json`、本报告哈希；随后 force-update tag `v1.14.0` 指向修复提交 `93ccea3`（功能提交 `221fa15`）。
- 新 CI run **51941726880**（tag v1.14.0，headSha `93ccea3`）→ **success**（2026-12-26T11:33:49Z 左右开始，2026-12-26T11:37:45Z completed；`node test/run-all.js` 24/24 通过、扩展 verify 通过、sha256sum -c 通过）。
- GitHub Release **v1.14.0** 已发布（published 2026-12-26T11:37:40Z，非 draft / 非 prerelease），**12 个附件**，远端 digest 与本地 `dist/` 逐项一致：
  - `autofts.sh` 960,673 B `sha256:b3edd36c…cbbd0e`
  - `autofts.ps1` 994,741 B `sha256:766f072f…2be71`
  - `README.md` 134,739 B `sha256:c3030e60…696e38`
  - `autofts-extension-1.14.0.crx` 38,682 B `sha256:fbeff5f3…49723a2c`
  - `autofts-extension-1.14.0.zip` 38,089 B `sha256:ee036c4e…091d271f`
  - `update.sh` 10,566 B `sha256:8bc4f4c2…a0ba170`、`update.ps1` 10,853 B `sha256:97ff325f…4ef7a`、`update.js` 13,002 B `sha256:b3fde3d8…092151`
  - `extension-id.txt` 33 B `sha256:928f8f6b…3495`、`extension-id.json` 630 B `sha256:a5b2a913…7d1dd`、`extension-public-key.pem` 451 B `sha256:cae74ee4…4032`、`SHA256SUMS.txt` 908 B `sha256:95c3f863…30b6`

## 6. 未验证/推断项

见 [UNVERIFIED.md](UNVERIFIED.md) 的 v1.14.0 新增 V14-1 ~ V14-7（真实链上撤仓 ABI/合约地址是否变化、真实代理 rotateUrl/VPN 换 IP 生效时间、官方每日限制新错误文案、1000 储备首次生成耗时/文件体积、真实清理预览等）。

---

# 历史测试报告：v1.13.0

日期：2026-12-26（Asia/Shanghai）。目标版本：v1.13.0（基于 v1.12.0，原仓库原地升级）。环境：Windows 11 开发机，Node v25.2.1，Git Bash（bash 5.x），Python 3.14，ethers 6.15.0 / ws 8.18.0 / fflate 0.8.2（node_modules）。

> 原则：**所有自动测试都不发送真实链上交易、不访问真实生产许可接口的写路径、不花真钱**。v1.13.0 本轮额外做了**真实只读探测**（官网 HTML/JS bundle、官方公开配置接口、链上 `eth_call`、以及用一次性随机钱包经 Node 最小请求头走通 V9 `/api/entry-permit` 的 challenge → session → permit；全程不上链、不涉及任何真实资金钱包私钥、不打印私钥/凭证）。新功能全部在本地模拟链（mock 链节点 + mock 许可 API + mock HTTP 代理（含 CONNECT））、单元测试与构建/发行一致性检查中验证。标 **推断/待验证** 的内容见 [UNVERIFIED.md](UNVERIFIED.md)。

## 1. 最终命令与结果

| 命令 | 最终结果 | 说明 |
|---|---|---|
| `node build/build-v9.mjs` | **成功**：`src/v9.js` 251,772 B（245.9 KiB；esbuild，CJS，external ethers/ws，fflate 已打包） | 新增 `src/v9/ops/proxy-relay.mjs`；`entry.mjs` 每代理独立浏览器/本地中继/抗泄漏参数；收尾追加：`attribution.mjs` 把真实观测的 `CLIENT_FORBIDDEN` 归为 `BUSINESS` |
| `node build/build-extension.mjs` | **成功**：v1.13.0，固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`；zip 38,089 B、sha256 `e15651f7fe342acede7bdb1f7ffaa883a9cb88296875f38d737726281b1455b6`；crx 38,682 B、sha256 `34d66618bb4033495cd7f6387ddbf95b4629cf07a549769813948b75cb47ecd4`；CRX3 自校验通过 | 公钥/固定 ID 不变（签名私钥 `build/extension-key.pem` 仅本地，不入库）；旧 `autofts-extension-1.12.0.*` 已从 dist 移除 |
| `python build/build.py` | **成功**：`autofts.sh` 773,151 B（sha256 `4e87cde17a83460898fbab2fb3f0fb50e1e88549fbe877b2429da3552187da65`）、`autofts.ps1` 802,655 B（`03ead281771ad8996130c9aec12ca09fc8ceda5713f0982208cd90dfef7ac258`）、`update.sh`（`8bc4f4c2…a0ba170`，未变）、`update.ps1`（`97ff325f…4ef7a`，未变）、`update.js`（`b3fde3d8…092151`，未变）；`README.md` 120,535 B（sha256 `2c12621831ab46440257801d3499a702571c0bce54f57af919b3389e49e057d7`） | 扩展附件 `autofts-extension-1.13.0.crx`（38,682 B，`34d66618…b47ecd4`）/`.zip`（38,089 B，`e15651f7…1455b6`）、`extension-id.txt/.json`、`extension-public-key.pem`、`SHA256SUMS.txt`（11 项） |
| `cd dist && sha256sum -c SHA256SUMS.txt` | **11/11 OK** | 与上表哈希逐项一致 |
| `node build/build-extension.mjs --verify` | **OK**：v1.13.0、固定 ID、zip/crx 哈希同上、无私钥材料 | 不需要签名私钥 |
| `bash -n dist/autofts.sh`、`node --check src/core.js src/v9.js src/update.js dist/update.js` | **全部 OK** | 模板 ROOMS 默认/范围与向导已更新 |
| `node test/run-all.js` | **24/24 项全部 PASS**（exit 0） | 统一回归入口（CI 同款） |
| `node --test test/ops-modules.test.mjs` | **29/29 通过**（约 2.5 秒） | 新增 SOCKS4/本地中继/代理体检/自动解封/绑定恢复/归因新分类等 3 组（+3 项）与断言 |
| `node --test extension/test/*.test.mjs` | **37/37 通过** | background / manifest / protocol（版本号 1.13.0） |
| `node --test test/v9-engine.test.mjs` | **13/13 通过** | 许可链/验证码/受管浏览器/安装器（含 v9 包 ops 导出：`startLocalRelay` / `probeProxyTunnel` / `socks4Connect`） |
| `node test/sim/scenarios.js` | **51 个场景（S1–S51）全部通过：426 项断言**（342s） | 旧 50 个场景回归（S40 改为断言受限钱包资金立即转回列表账户）+ 新增 S51 |
| `node test/ops-sim-e2e.js` | **14/14 场景通过（98s），141 项断言** | S38–S51 |
| `node test/v9-sim-e2e.js` | **8/8 场景通过（49s）** | S23–S30（FStar 场景改用官方新队列地址夹具） |
| `node test/alignment-fatris.js` | **111 项通过** | 更新为 2026-12-26 官网事实：Room 3、FStar 新队列/新验签、新 ABI、`/fstar/` 浅探测、`ROOMS_AUTO` |
| `node test/update-mock.js` / `node test/node-and-install.js` | 27 项 / 78 项通过 | 更新器 / 节点与安装（错峰循环断言随重构更新） |
| `node test/sim/modes.js --only M10/M11/M12/M13` | **24 / 22 / 6 / 6 项全通过** | 向导管道测试（bash + PowerShell）；M12/M13 为新增「[10] 一键转回」向导内真实执行 `core.js sweep` |
| 其余单项回归（sendtx-nonce / approve-guard / claims-flex / semaphore-concurrency×2 / rate-limits / node-pool / wallet-crypto / auto-encrypt / web-sync / trade / daily-limit / safety-guards / update-vercmp / dep-install / perf-guards） | **全部通过** | 见 `test/run-all.js` |

## 2. 真实只读探测（2026-12-26，不发送任何链上交易）

| 项目 | 结果 | 证据 |
|---|---|---|
| V9 官网 bundle | `/dapp/v9` HTML 引用主包 `/assets/index-B1Ka7tMp.js`（479,578 B，sha256 `a6075b71…`，Last-Modified 2026-12-25 13:28:47 GMT）；旧包 `index-HV2jUYsh.js` 仍可取 | 新包相对旧包新增 `VITE_P2_V9_VOUCHER_VAULT=0x1AFfB987763F3aF40D7353D765375ef5f4aBFbd9`；`VITE_P2_HIDDEN_ROOMS` 为空串；V9 `VITE_P2_QUEUE`/`VITE_P2_V9_QUEUE` 仍为 `0xABD0…Ec4E` |
| FStar 官网 bundle | `/fstar/` 主包 `index-TpKWa63A.js`（183,354 B；另见 `index-BH9G9hzL.js`，VITE 配置相同） | `VITE_LOTTERY_QUEUE=0xDAaC64BCa20392279530D0f484185ea4E720a744`；`VITE_LEGACY_LOTTERY_QUEUES=0x2DC7…,0x5203…`；`VITE_ENTRY_VERIFIER=0x8f20Ad9877E696e6637e64C9c6EE02768472307D`；`VITE_FSTAR_PERMIT_API=/api/fstar-permit`；新 ABI `roundScheduleEnforced` / `effectiveDailyRoundLimit` / `roundsRemainingToday` / `settleOrRefundTimeout` / `refundStuckVrf` |
| `/api/scheduler-admin/public-config` | 返回日程：V9 09:00/15:00/20:00（Room 3 主房 22 场限额、Room 1 仅 15:00/20:00），FStar 09:30/15:30/20:30 | 与官网前端声明一致 |
| 链上只读（BSC 公共节点 `eth_call`，block 约 141,520,128–141,522,564） | V9 `roomCount=4`；room3：ticket 10U、cap 200、winners 4、**enabled=true**、dailyLimit 22、todayRounds 22、todayRoundsDay=20813(当日)、expectedRound 142、roundInfo(142) state 0 count 0；room0/2 enabled=false；room1 enabled=false（15:00/20:00 才开）；`circuitTripped=false`。FStar 新队列 `0xDAaC…`：room0–2 enabled=true、dailyLimit 20/15/10、todayRounds 20/15/10、roundsRemainingToday 0/0/0、roundScheduleEnforced=true；旧队列 `0x2DC7…` room0–2 enabled=false、todayRounds 停在 100/60/30（day 20810）、roundsRemainingToday=0 → 旧队列完全不可用 | 时点数据，会变化；运行时由脚本重新读取 |
| V9 许可 API（Node 最小请求头，一次性随机钱包，**不上链**） | `POST /api/entry-permit/challenge` → 200 `{wallet,message,expiresAt}`；`/session`（personal_sign）→ 200 `{token,expiresAt}`；`/permit {room:3}` → 200 `{permit:{player,room:3,round:"142",expiry,nonce:"0"},signature,signer}`；room 0 → round "1315"，room 1 → round "1"；room 999 → 400 `BAD_ROOM` | 与 2026-12-20 记录一致；确认当前网络下 Node 最小请求头路径可用 |
| 站点浅探测（用最终 core.js 的 `probeWebContracts` 实跑） | `pagesScanned=2 js=12`（4.0s）：发现 `FSTAR_QUEUE_ADDR=0xDAaC…a744`、`FSTAR_ENTRY_VERIFIER_ADDR=0x8f20…307D` 及 V9 全部地址；`derived`: `PERMIT_API_BASE` / `FSTAR_API_BASE` / `FSTAR_GAME_URL`；`permitMethods`: v9 4 参数 / fstar 3 参数 / legacy | 探针脚本在 `research-20261226/`（仓库外） |

## 3. 模拟链端到端（v1.13.0 新增 S46–S51）

全部本地回环：mock 链节点 + mock 许可 API + mock HTTP 代理（`MockProxy` 新增 CONNECT 支持，用于本地中继/代理体检路径）。v1.13.0 起仿真账号 `addWallets` 标记 `ROLE:'game'`（脚本生成的游戏钱包），列表账号/资金账户由场景用 `rawWallets` 显式构造；`BASE_CONFIG` 显式关闭 `SWEEP_ENABLED` / `PROXY_HEALTHCHECK` 以隔离旧场景。

| 场景 | 断言 | 覆盖要点（全部通过） |
|---|---|---|
| S46 钱包角色 + 按代理数生成 | 12 | 仅 1 个列表账号（`ROLE:list`，100 USDT/1 BNB）+ 2 个代理：启动摘要 `[v1.13.0] 钱包角色: … 可用代理 P=2 × 每代理 1 个 = 目标 2 个`；列表账号加载为 `资金账户(列表账号, 只出资不入场)`；`[钱包生成] 按代理数生成游戏钱包: 可用代理 P=2 × 每代理 1 个 = 目标 2 个；现有游戏钱包 0 个 → 新生成并添加 2 个` + 完成 2/2；2 个游戏钱包各经一个代理入场（2 笔、2 个不同发送者、分别走 2 个代理）；列表账号从未入场、只发起 4 笔下发转账（BNB/USDT 各 2）；列表账号 USDT 100−2×10=80；`wadmin list`：2 个 `role=game`（`fundedBy`=列表账号）+ 1 个 `funding`；入场地址正是生成的 2 个 |
| S47 资金账户按需补足 | 5 | 游戏钱包 0 USDT + 0.02 BNB，列表账号 100 USDT：`[资金账户] 已从 <列表账号> 补 10.0 USDT` → 链上列表账号→USDT→游戏钱包 `transfer(10 U)` → 游戏钱包入场成功；列表账号从未入场/从未授权 |
| S48 归集默认目标 = 出资列表账号 | 7 | 未配 `SWEEP_ACCOUNT`/`WALLET_PARENT_ACCOUNT`，游戏钱包 `FUNDED_BY/SOURCE=列表账号`：`[归集] 触发=manual 目标=<列表账号> 工作钱包=1 个`；12 USDT / 5 FTS / 3 FSTAR 全额转回列表账号、游戏钱包代币清零；BNB 剩余也归集（列表账号 +0.049~0.05，钱包只剩 <1e-5 BNB 零头）；4 笔发送都来自游戏钱包；`wadmin list` 显示 `status=swept` |
| S49 次日重新注资 | 8 | 昨日 `STATUS=swept`（`SWEPT_AT`=昨天）的游戏钱包 + `GAME_WALLET_FUND_TIME=00:00`：启动加载标记 `[昨日已归集, 待重新注资]` → `[回收注资] 触发=startup: 昨日已归集的游戏钱包 1 个` → 重新下发 0.01 BNB + 10 USDT → `已由资金账户 … 重新注资(10 USDT + 0.01 BNB)，重新进入今日调度`；资金账户 50→40 USDT / BNB≈0.99；游戏钱包重新入场成功；记录恢复 `status=active` 且未重复生成新钱包 |
| S50 代理体检 + 同区亲和 + 绑定持久化 | 7 | 1 死代理（blackhole，不响应 CONNECT）+ 1 健康代理（jp）+ 2 节点（us/jp）：`[代理体检] 经代理 CONNECT 127.0.0.1:端口 隧道探测: 可用 1/2 个代理` → `1 个代理隧道失败 → 冷却 …s 并暂停使用(不封禁；冷却到期自动恢复)`；`[亲和] 钱包→代理 http://…; 同区 RPC 节点已绑定: <jp 节点>`；2 个钱包全部经健康代理入场（健康代理转发 ≥4）；死代理只收到 1 次体检 CONNECT、零业务流量；`proxy-bindings.json` 持久化了 2 个钱包→同一健康代理 |
| S51 归集安全加固（收尾追加） | 9 | 列表账号(5 BNB) + wA(游戏钱包: 25 USDT/10 FTS/仅 1e9 wei BNB，不够付归集 gas) + wB(已隔离 `STATUS=quarantined`: 7 USDT/0.02 BNB)，`core.js sweep`：`[归集] 预补 gas: 列表账户 <list> → 游戏钱包 <wA> 0.0000… BNB` → 代币全部转回(列表 32 USDT / 10 FTS)、wA 预补后剩余低于灰尘阈值留在钱包、wB BNB 只剩 gas 预留零头；**资金守恒**：列表账户 BNB + wA + wB 零头 === 初始 5 + 0.02 + 1e9 wei；日志「钱包保持 已隔离(quarantined，不可进行游戏)，资金已转回列表账户」；`wadmin list`：wA `swept`、wB 仍 `quarantined`（未删除、未改 swept）；列表账户只发过 1 笔预补 gas 交易 |

## 4. 单元测试新增（`test/ops-modules.test.mjs`，共 29 项）

- **ProxyPool v1.13.0**：`markBanned` 后到达 `banCooldownMs` 自动解封（不再永久拉黑）；`socks4a://` + 默认端口 1080 + `timeoutMs/tlsInsecure/sni`（URL 查询串或对象字段）；http/https 默认端口 80/443；`parseProxyEndpoint` 带认证 SOCKS5。
- **Affinity v1.13.0**：`exportBindings`/`restoreBindings`（只恢复池内存在的代理；重启后同一钱包仍走同一出口；导出内容不含代理 URL/凭证）/`forceBind`。
- **代理传输 v1.13.0**：SOCKS4（userid）；本地中继 `startLocalRelay`（明文 absolute-form 转发 → 上游代理 → echo；CONNECT 隧道 → 上游 CONNECT 代理；上游认证以 `Proxy-Authorization: Basic` 发出、不进 Chrome 命令行）；`probeProxyTunnel` 健康 / 上游拒绝（403）/ 目标端口不可达。
- 归因分类新增：`RATE_LIMITED`（429/限流）、`BUSINESS`（`BAD_ROOM` / `PERMIT_ROUND_MISMATCH` / `ALREADY_JOINED` / `SESSION_EXPIRED` 等，**不累计任何钱包证据、不构成 IP 封禁**；`rateLimitCooldowns` 输出 `cooldown_proxy` 动作）、`WALLET_REJECTED`。 收尾追加：`CLIENT_FORBIDDEN`（2026-12-26 真实观测：FStar 许可 API 在 Node 最小请求头通道 403「请通过官方 DApp 浏览器页面参与」）同样归 `BUSINESS`。

## 5. 回归与兼容性说明

- **旧场景适配（不改变断言语义）**：`sim/scenarios.js` 的 `addWallets` 写 `ROLE:'game'`（v1.12.0 时代所有账号都直接入场；v1.13.0 起等价于"脚本生成的游戏钱包"）；S8d/S33/S40 的原始 `rawWallets` 记录加 `ROLE:'game'`；`BASE_CONFIG` 显式 `SWEEP_ENABLED:false, PROXY_HEALTHCHECK:false`；S45 的受保护账户计数 2→3（非游戏钱包 w2 现按资金账户受保护）；`sim/mock-chain.js` 的 FStar 队列地址改为官方新队列并把旧队列保留为 `FSTAR_QUEUE_LEGACY`；`MockProxy` 增加 CONNECT 支持；`modes.js` 写 `ROLE:'game'`。
- **`rate-limits.js`**：未改测试文件；`validateCfg` 对 `ROOM_COUNT_MAX` 缺失（单测桩/旧配置）与 `GAME_WALLET_FUND_TIME` 缺失做了缺省兜底（不再产生伪 "problems"）。
- **`node-and-install.js`**：错峰启动断言随 loop 重构（`setTimeout(startLoops, loopDelay)` + `startLoops` 内 `claimLoop(inst)`）更新。
- **默认行为变化**（详见 RELEASE_NOTES/MIGRATION）：默认 `ROOMS=[0,1,2,3]`、`ROOMS_AUTO=true`、`PROXY_FALLBACK_DIRECT=false`、`WALLET_AUTO_CREATE=true`、`WALLET_PROVISION=true`、`SWEEP_ENABLED=true`、`GAME_WALLET_DAILY_REACTIVATE=true`；`PROXY_HEALTHCHECK=true`。

## 6. 未验证项摘要（详见 [UNVERIFIED.md](UNVERIFIED.md)）

- 真实代理（http/https/socks4/4a/5/5h，含认证）经本地中继 + 每代理独立 Chrome 打开真实 fatris.fans 的完整链路（协议/中继只用本地回环 mock 验证）；
- 真实链上的游戏钱包生成 / 资金下发 / 按需补足 / 日终归集 / 次日重新注资（本轮未发真实交易）；
- fatris 线上真实"钱包受限"的状态码/响应体与阈值、真实 CAPTCHA 触发阈值；
- 真实 BSC 节点的静默失败形态（修复后只会减少误报，判定更保守）；
- 真实 Termux / Windows PowerShell 5.1 / Linux 下 `--sweep`、`ROOMS_AUTO`、代理体检的运行；
- 官网房间/日程/队列地址为 2026-12-26 时点只读快照，会随官方更新变化（`ROOMS_AUTO` 与链上读取为运行时兜底）。

## 7. 发布后验证

- **已提交并推送**：commit `e4b7077`（`main` → `origin/main`，`c070147..e4b7077`）；tag `v1.13.0` 已推送，触发工作流 `Build & Release` run **51910128642** → **success**（2026-12-26 06:36:27Z → 06:39:28Z；CI 内 `node test/run-all.js` 24/24 通过）。
- **GitHub Release v1.13.0 已发布**（published 2026-12-26T06:39:24Z，非 draft / 非 prerelease），**12 个附件**，digest 与本地 `dist/` 逐项一致：`autofts.sh` 773,151 B `sha256:4e87cde1…`、`autofts.ps1` 802,655 B `sha256:03ead281…`、`README.md` 120,535 B `sha256:2c126218…`、`autofts-extension-1.13.0.crx` 38,682 B `sha256:34d66618…`、`autofts-extension-1.13.0.zip` 38,089 B `sha256:e15651f7…`、`update.sh/.ps1/.js`、`extension-id.txt/.json`、`extension-public-key.pem`、`SHA256SUMS.txt`。

---


## 8. 收尾加固与真实复测（2026-12-26 同日追加，仍为 v1.13.0 同一次发布）

### 8.1 代码 / 模板 / 文档改动
- **被封禁钱包 = 标记不可进行游戏（不删除）+ 资金转回列表账户**：`handleWalletBanVerdict` 只写 `STATUS=quarantined`（保留私钥/记录；重启不入场；次日不重新注资），随后 `sweepAllWallets({ trigger:'wallet-quarantined', only:[wallet], keepStatus:true })` 立即把该钱包资金转回列表账户；`sweepAllWallets` 新增 `only` / `keepStatus`，日终归集遇到 quarantined 钱包照常转资金但保持 `quarantined`（`QUARANTINE_SWEEP_AT`）。
- **归集前 gas 预补**（`topUpSweepGas`）：钱包有代币但 BNB 不够付归集 gas → 列表账户补到 1.5× 所需（运行模式走资金账户实例 `sendTxResult`，CLI 模式走归集链适配器），多余部分随 BNB 归集回列表账户。
- **次日重新注资不重复下发**：`reactivateSweptGameWallets` 重试前先读钱包 BNB/USDT/FTS 余额，已有足够则跳过该资产（`跳过重复下发 …`）。
- **`WALLET_FUND_BNB` 默认 0.003 → 0.005**（与 `MIN_BNB_GAS` 对齐），`config.example.json` / `release-consistency.js` 同步。
- **`--init` 向导 [10] 一键转回**：`templates/autofts.sh.tpl`（`wiz_sweep_back`）/ `templates/autofts.ps1.tpl`（`Invoke-SweepBack`）主菜单新增 `[10] 一键转回`，确认后立即执行 `node core.js sweep` 并显示结果（bash / PowerShell 一致；使用已保存的 config.json / wallets.json）。
- **`CLIENT_FORBIDDEN` → `BUSINESS`**（`src/v9/ops/attribution.mjs`）：2026-12-26 真实复测发现 FStar 许可 API 要求官方 DApp 浏览器页面上下文；`BROWSER_AUTO=false` 且 `FSTAR_ENABLED=true` 时启动告警。

### 8.2 新增 / 更新测试
- `test/sim/scenarios.js`：S40 断言更新（受限钱包 1000 USDT + BNB 立即转回列表账户、记录保留 quarantined、不删除）；新增 **S51** 归集安全加固（9 项断言）。全量 **S1–S51：426 项断言全通过（342s）**。
- `test/ops-sim-e2e.js`：SCENARIOS 扩为 S38–S51 → **14/14 场景、141 项断言（98s）**。
- `test/sim/modes.js`：新增 **M12**（bash 管道 `--init` → `10` → `y` → `0`）与 **M13**（PowerShell 同流程），各 6 项断言：向导内真实执行 `core.js sweep`，12 USDT / 2 FTS / 剩余 BNB 回到列表账户、`wallets.json` 标记 swept；M10（24 项）/ M11（22 项）回归通过。
- `test/ops-modules.test.mjs`：新增 `CLIENT_FORBIDDEN`（错误 + 响应体两种入口）→ `BUSINESS` 断言（29/29 通过）。
- `test/release-consistency.js`：新增收尾加固 / 一键转回模板 / `CLIENT_FORBIDDEN` / `WALLET_FUND_BNB=0.005` / README 关键词检查（全部通过）。
- `node test/run-all.js`：**24/24 全部 PASS**；`alignment-fatris.js` 111 项、`node-and-install.js` 78 项、`update-mock.js` 27 项、`v9-engine.test.mjs` 13 项、扩展 37/37 通过。

### 8.3 真实复测（2026-12-26 14:01–14:10 CST，一次性随机钱包，**不发送交易、不花真钱**）
| 项目 | 结果 |
|---|---|
| 链上只读（BSC block 141,548,841） | V9 `roomCount=4`、room 3 `enabled=true` 10U/200 席/4 中奖、`dailyRoundLimit=22 todayRounds=22 todayRoundsDay=20813`（今日已打满）、`expectedRound=142`（roundInfo state 0 count 0）、`circuitTripped=false`；FStar 新队列 room 0/1/2 `enabled=true`、daily 20/15/10 且 `roundsRemainingToday=0`（今日已用完）、`expectedRound=130/105/70`、`roundScheduleEnforced=true`、`circuitTripped=false` |
| 发行版 `dist/autofts.sh --selftest`（真实网络） | exit 1（仅因随机钱包 BNB=0）；RPC 6/15 节点可用、合约代码/方法探测通过、明确输出「房间3 今日轮次已用完 (22/22)，现在入场会 revert "Queue: daily round limit"，需等次日重置」 |
| 发行版同一份 `src/v9.js` — Node 最小请求头通道 | V9 许可 OK（room 3 round 142，约 2s）；FStar 403 `CLIENT_FORBIDDEN`「请通过官方 DApp 浏览器页面参与」 |
| 发行版同一份 `src/v9.js` — 受管 Chrome 157（headless，真实 `/dapp/game` + `/fstar/` 页面上下文） | V9 许可 OK（round 142，约 5.7s，环境画像 zh-TW）；FStar 许可 OK（room 0 round 130，约 3.9s，环境画像 vi-VN） |
| 真实链只读 `eth_call` 模拟 `enterQueueWithPermit(3, referrer, permit, signature)`（真实 V9 许可 + 随机钱包） | revert `Queue: daily round limit` —— 与链上 `todayRounds=22/22` 一致，4 参数 ABI 被合约识别；因每日上限检查在许可校验之前，未走到许可校验/扣款（列入 UNVERIFIED X9） |
| 结论 | 入场链路中「真实许可签发（V9/FStar）+ 合约调用编码 + 链上业务状态判断」均已真实验证；**真实链上入场交易（扣款/入队）与归集/注资等写交易仍未发送**（无资金钱包，且今日额度已满），见 [UNVERIFIED.md](UNVERIFIED.md) X2/X9/X10 |

# 历史：测试报告 v1.12.0（以下为 v1.12.0 发布时的原始报告，数字/哈希为当时值，保留对照）

日期：2026-12-26（Asia/Shanghai）。目标版本：v1.12.0（基于 v1.11.0，原仓库原地升级）。环境：Windows 11 开发机，Node v25.2.1，Git Bash（bash 5.x），Python 3.14，ethers 6.15.0 / ws 8.18.0 / fflate 0.8.2（node_modules）。

> 原则：所有自动测试都不发送真实链上交易、不访问真实生产接口、不花真钱；v1.12.0 本轮没有做任何真实网络 / 真实链上探测。新功能全部在本地模拟链（mock 链节点 + mock 许可 API + **mock HTTP 代理**）、单元测试与构建/发行一致性检查中验证。标 **推断/待验证** 的内容见 [UNVERIFIED.md](UNVERIFIED.md)。

## 1. 最终命令与结果

| 命令 | 最终结果 | 说明 |
|---|---|---|
| `node build/build-v9.mjs` | **成功**：`src/v9.js` 225.7 KB（esbuild，CJS，external ethers/ws，fflate 已打包） | 由 `src/v9/**` 重新生成（新增 `src/v9/ops/*` 8 个模块 + `entry.mjs` 代理传输/经代理许可） |
| `node build/build-extension.mjs` | **成功**：v1.12.0，固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`；zip 38,088 B、sha256 `7eb3124affa461ac9ed4202e44fb78a137eca498f87cc7d01c643f29287f482d`；crx 38,681 B、sha256 `1b0d79ae6d26b88b176c604e81659f7311e5315f41d2bfc89459ede6f3e9b2f1`；CRX3 自校验通过 | 公钥/固定 ID 不变（签名私钥 `build/extension-key.pem` 仅本地，不入库） |
| `python build/build.py` | **成功**：`autofts.sh` 694,663 B（sha256 `24bd484d5fe21b9fd2500dbb009fb87f4f91717132a80576d6666b8483f09269`）、`autofts.ps1` 722,931 B（`5b6972b4d87135797963e095128a9bea6743f533d1e03a0dfb33ddbdb980a9ab`）、`update.sh`（`8bc4f4c2901aa2f7fcd147e5465b2c925cddb9b61bf10c67aec681898a0ba170`）、`update.ps1`（`97ff325fb1093a9321ac67ec2283e5b4ba477f65774afeef84ab73e48554ef7a`）、`update.js`（`b3fde3d8e0ac7cfef423cdce9799e4a61c22f766f4e8e609f95a6ec5a3092151`） | 另有扩展附件 `autofts-extension-1.12.0.crx/.zip`、`extension-id.txt/.json`、`extension-public-key.pem` 与随发行版发布的 `README.md`、`SHA256SUMS.txt`（Release 共 12 个附件：11 个文件 + 校验和） |
| `cd dist && sha256sum -c SHA256SUMS.txt` | **11/11 OK**（含 `README.md`，sha256 `49a08c5c1d761c2d14ea2bd9e1ea9b631dc8b62b5c296639819de1f17d64eca7`） | 与上表哈希逐项一致 |
| `node build/build-extension.mjs --verify` | **OK**：v1.12.0、固定 ID、zip/crx 哈希同上 | 不需要签名私钥 |
| `bash -n dist/autofts.sh`、`node --check src/core.js src/v9.js src/update.js dist/update.js` | **全部 OK** | 模板新增 `--sweep` 模式 |
| `node test/run-all.js` | **24/24 项全部 PASS**（exit 0） | 24 项统一回归入口（CI 同款）：22 项旧回归 + 新增 `ops-modules.test.mjs`、`ops-sim-e2e.js` |
| `node --test test/ops-modules.test.mjs` | **26/26 通过**（约 0.5 秒） | 见第 2 节 |
| `node --test extension/test/*.test.mjs` | **37/37 通过** | background / manifest / protocol（版本号 1.12.0） |
| `node test/ops-sim-e2e.js` | **8/8 场景通过（73 秒），92 项断言** | S38–S45（见第 3 节），远小于 5 分钟门禁 |
| `node test/v9-sim-e2e.js` | **8/8 场景通过（S23–S30）** | 许可链接管/验证码回归（未受 v1.12.0 改动影响） |
| `node test/sim/scenarios.js` | **45 个场景（S1–S45）全部通过** | 旧 37 个场景回归 + 新增 S38–S45 |
| `node --test --experimental-test-coverage test/ops-modules.test.mjs` | **ops 模块行覆盖 88.1%–100%** | 见第 4 节（≥70% 目标） |
| `node --test --experimental-test-coverage extension/test/*.test.mjs` | **扩展 all files 93.9% 行 / 88.4% 分支 / 95.2% 函数** | background.js 84.5%、protocol.js 100%（≥80% 目标） |

## 2. 单元 / 集成测试（`test/*.js` 除模拟链外）

| 文件 | 结果 | 说明 |
|---|---|---|
| `sendtx-nonce.js` | 通过 | nonce 断档 / 加价替换（桩补 `V9OPS/OPS/refreshOptContract/verifyTxOnChain/markNodeSilent/reconcileAfterConfirmTimeout/recordTxGas`，`SILENT_FAIL_DETECT:false` 保持原语义） |
| `approve-guard.js` | 通过（47 个 ✅） | 授权模式边界；`ensureFunds` 现经 `readConsensus` 读余额/授权（桩补 `readConsensus`） |
| `claims-flex.js` | 通过（36 项） | 领取健壮性 / 灵活资金 / `confirmTxInBackground`（桩补 `recordTxGas`、`readConsensus`） |
| `semaphore-concurrency.js 8/16` | 通过 | 并发闸门 |
| `rate-limits.js` | 通过 | `validateCfg` 并发/间隔保护；基线 CFG 补 v1.12.0 新字段默认值 |
| `node-pool.js` | 通过 | 多节点分层/限流冷却 |
| `node-and-install.js` | 通过（78 项） | 节点池/依赖安装；共享状态读改为 `readConsensus(p => …)` 的断言适配 |
| `alignment-fatris.js` | 通过（105 项） | 与官网对齐；acquirePermit 断言改为“经 `acquirePermitViaOps`（代理闸门+归因）调用 `V9ENGINE.acquirePermit`” |
| `wallet-crypto.js` / `auto-encrypt.js` | 通过 | 钱包加密 / 免密码自动加密 |
| `web-sync.js` / `trade.js` / `daily-limit.js` | 通过 | 网页/站点探测、买卖、每日场次 |
| `safety-guards.js` / `perf-guards.js` | 通过 | 安全护栏 / 性能护栏 |
| `update-vercmp.js` / `update-mock.js` / `dep-install.js` | 通过 | 更新器相关 |
| `release-consistency.js` | 通过 | 版本 / 产物 / 文档 / 配置默认值 / 工作流一致性（已加入 v1.12.0 检查） |
| `v9-engine.test.mjs` | 通过（13/13） | 许可链/验证码/受管浏览器/安装器（含 v9 包 ops 导出） |
| `ops-modules.test.mjs`（新增） | **26/26 通过** | 见下 |
| `v9-sim-e2e.js` / `ops-sim-e2e.js` | 通过 | 见第 3 节 |

`test/ops-modules.test.mjs` 覆盖（node:test，本地回环，无外网）：
- **ProxyPool**：条目解析（字符串/对象/错误格式不抛）/脱敏 label 不含凭证/每代理时间窗令牌计数 C 与滑动窗口恢复/CAPTCHA → 冷却（非封禁）/失败阈值冷却/封禁与解封/快照脱敏；
- **AffinityScheduler**：粘性绑定/均匀摊开/容量不足返回 null（排队）/RPC 地域与延迟匹配——不跨地域错配、已封代理无 RPC；
- **归因**：`classifyPermitOutcome` / `classifyPermitError` 分类（nginx 裸 403、应用层 403、CAPTCHA、5xx、网络）；`BanAttributor` 规则（nginx 403 → IP；多钱包同代理失败+干净代理恢复 → IP；同钱包多干净代理被拒且其它钱包正常 → 钱包受限；CAPTCHA 只产生 IP 冷却、永不进钱包封禁证据；证据不足无判决）；
- **容量**：`evaluateCapacity`（P×W×C、gap、策略 warn/throttle/block、windowDemand、severity、message）。
- **静默失败**：`classifyRpcOutcome`（空/畸形/限流当成功/缺 result）、`SilentFailureTracker`（阈值/冷却/成功清零）、`crossCheckRead`（一致/不一致/主节点错误/第二节点错误不归因）、`verifyReceipt`/`verifyTransaction`（status 0、hash 不符）、`reconcilePendingTx`（confirmed/reverted/pending/dropped/unknown）、`PendingTxRegistry`；
- **归集**：`sweepSafety`（WALLET_INVALID/TARGET_INVALID/SELF_TARGET/PROTECTED_SOURCE/TARGET_NOT_WHITELISTED）、`planNativeStep`（gas 预留 130%、dust、insufficient-for-gas-reserve）、`planWalletSweep`（先代币后 BNB、below-gas-cost 跳过）、`runWalletSweep`（假链注入：成功后状态校验失败不重发、发送异常重试、回执缺失对账、status 0 不重发、超限失败）；
- **Gas**：`computeLegacyGasPrice`（默认不加速/仅 attempt>1 且 accelerate 才加价/上下限夹紧）、`computeEip1559Fees`、`computeGasLimit`（105% 封顶 800000）、`evaluateGasAlert`（daily-limit-exceeded / spike）、`dayKeyCn`、`GasLedger`（record/prevAvg/walletDay/dayTotals/toJSON/load）；
- **代理传输**：真实本地 HTTP 代理回环（绝对 URI 转发，含 403 透传）、SOCKS5 回环（无认证 + 用户名/密码认证 RFC1929）、`parseProxyEndpoint` 非法 URL 抛 `PROXY_URL_INVALID`；
- **v9 包导出**：`src/v9.js` 的 `globalThis.__FTSV9.ops` 暴露全部 ops 模块（core.js 经此调用）。

## 3. 模拟链端到端（v1.12.0 新增 S38–S45）

全部本地回环：mock 链节点 + mock 许可 API（`/api/entry-permit`、`/api/fstar-permit`）+ mock HTTP 代理（`MockProxy`：forward / nginx403 / app403 / blackhole）。新增节点画像：`silentDrop`（返回**真实 txHash** 但从不广播）、`silentHiddenReceipt`（交易已上链但该节点隐藏回执/tx）、`staleState`（块高与 `expectedRound` 滞后 5 块）；许可 API `rejectWallet`（对指定钱包 `/permit` 返回 `403 {"error":"WALLET_REJECTED"}`，**合成夹具，非 fatris 已验证错误码**）。

| 场景 | 断言 | 覆盖要点（全部通过） |
|---|---|---|
| S38 多代理调度 | 8 | 2 代理 × C=1 × 5s 窗口：两钱包各走一代理（3 请求/钱包，均经代理转发，API 请求数 = 两代理转发数之和）；第二轮窗口内两钱包排队（`[代理调度] 可用代理时间窗发证容量已满`）、零新增许可/交易；窗口滑过后第二轮 2 钱包入场；请求仍走原粘性代理；无未捕获异常 |
| S39 IP 封禁归因 | 15 | **A**：nginx 裸 403 → `[归因] IP 封禁(高置信度)` + 判决（`原因=nginx403`）+ 钱包迁移新代理 → 2 钱包均入场；被封代理 0 转发、停用后不再收到请求。**B**：3 钱包/2 代理（2:1 分布）→ busy 代理切 `app403` → 第 2 轮 `[归因] 应用层拒绝(code=ACCESS_DENIED) → 换干净代理复核` → 多钱包失败+干净代理恢复 → IP 封禁判决（`multi-wallet-failure+recovery-on-clean-proxy`）+ 迁移 → 3 钱包经干净代理入场；**未出现任何钱包封禁误判** |
| S40 钱包受限 + 自动建钱包 | 13 | `rejectWallet` w0 + 母账户（`ROLE:list`、不抢单）：`[归因] 应用层拒绝(code=WALLET_REJECTED) → 换干净代理复核` → `[归因] 钱包封禁/受限(高置信度) → … 在 2 个干净代理上被拒且其它钱包在同代理正常` → 旧钱包 `quarantined`（资产保留）→ `[新钱包] 已创建并加密登记` → 母账户下发 0.01 BNB + 20 USDT → 新钱包进入调度并完成入场（USDT 20−10=10、BNB 0.01 精确到账）；w1/w2 入场、w0 从未入场；母账户仅扣 20 USDT；`wadmin list` 5 条 |
| S41 节点静默失败 | 18 | **A** silentDrop：`receipt-missing: sendRaw 返回 hash 但链上无回执且 nonce 未推进` → `节点静默失败(交易被丢弃) → 已按 txHash 核验链上无此交易，用同 nonce=0 重发到备用节点` → 备用节点入场成功，链上仅 1 笔、n1 记 1 次 silentDropped。**B** silentHiddenReceipt：`tx.wait 超时但链上已确认(nonce 已推进/回执被节点隐藏)` → `已确认(按 txHash 换节点核验)` → 链上仅 1 笔、无重发日志。**C** staleState：`state-stale: expectedRound 与第二节点不一致且块高落后` → 落后节点降权（主节点滞后则 `已切换节点`）→ 按正确 `expectedRound=1` 获得许可入场，链上仅 1 笔 |
| S42 Gas 节省 | 8 | allowance 已足够 → 零 approve；`GAS_GWEI:null + GAS_MULT 1.25 + GAS_MAX_GWEI 0.5`，链上 1 gwei → 实际 gasPrice = 0.5 gwei（封顶）；`gas-stats.json` 落盘且含该钱包 gasWei>0；`FTS_GAS_DAILY_ALERT_WEI=1` → `[GAS-ALERT] 异常 gas 消耗(daily-limit-exceeded)`；第 2 轮预置已入场 → `预检未通过(业务状态，正常)`、零新增 send |
| S43 资源不足提醒（throttle） | 9 | 1 代理 × C=1 × W=2：启动即 `[ALERT][CAPACITY] 资源不足: 可用代理 P=1, 活跃钱包 W=2, 每代理安全容量 C=1 -> 承载上限 1 < 需求 2; 缺口 1 个发证位(需再补 1 个代理 或 减少 1 个钱包); 已按策略自动排队节流` + `[CAPACITY] 代理容量不足: 该钱包排队等待 (P=1 C=1 W=2; 策略=throttle)`；仅被放行钱包入场（许可=1、交易=1）；`logs/alerts.jsonl` 首条 `type=capacity, P=1, W=2, C=1, gapSlots=1, action=throttle`；窗口滑过后代理返回 nginx 403 → IP 封禁 → 动态重估 `P=0` 再次告警（`触发: proxy-banned`） |
| S44 资源不足策略 | 8 | **block**：`CAPACITY_POLICY=block` → exit 31、日志含 `按策略阻止启动 (CAPACITY_POLICY=block)` 与 `CAPACITY_ACK=true`、零交易零许可请求。**warn**：告警（含“继续运行将导致排队/冷却/CAPTCHA 风险上升”）但继续 → 首钱包入场 → 第二钱包排队（许可=1、交易=1）→ 窗口滑过后第二钱包入场（许可=2、交易=2） |
| S45 日终归集 `core.js sweep` | 13 | 5 钱包（母账户 `ROLE:list` 5 BNB/1000 USDT；w1 托管 0.05 BNB+30 USDT+100 FTS+50 FSTAR；w2 非托管 0.02 BNB；w3 托管灰尘 1e9 wei BNB+0.001 FTS；w4 托管但在白名单 0.03 BNB+7 USDT）：`工作钱包=2 个; 受保护账户=2 个`；发送顺序 `USDT,FTS,FSTAR,BNB` 共 4 笔且全部来自 w1；代币按精确余额全额；母账户收到 1030 USDT/100 FTS/50 FSTAR；BNB 增量在 (0.045, 0.05)（= 0.05 − 21000×0.05gwei×130%）；w1 仅剩 1.365e12 wei 预留零头（>0 且 <1e-5 BNB）；w3：`跳过 FTS: dust` + `完成: empty 归集 0 笔[-], 跳过 4 项`；w2/w4 分文未动；母账户/受保护账户从未发起交易；`结束(触发=manual): 2/2 个钱包成功, 共 4 笔归集`；`wadmin count` 仍为 5（wallets.json 可读）；无未捕获异常 |

> 稳定性：S38–S45 单独重复运行多次均通过（S39 连续 5 次、S40 连续 3 次、S45 连续 4 次）。说明：mock 链只在有交易或测试调用 `world.advance()` 时出块；需要“失败后下一块重试”的场景（S39a/S39b/S40）由测试的 `pumpBlocks` 每 400ms 推进一个块（模拟真实链持续出块）。

## 4. 覆盖率

`node --test --experimental-test-coverage test/ops-modules.test.mjs`：

| 文件 | 行覆盖 | 分支 | 函数 |
|---|---|---|---|
| `src/v9/ops/affinity.mjs` | 91.30% | 75.64% | 79.17% |
| `src/v9/ops/attribution.mjs` | 98.77% | 77.12% | 97.06% |
| `src/v9/ops/capacity.mjs` | 100.00% | 87.80% | 100.00% |
| `src/v9/ops/gas-policy.mjs` | 98.78% | 61.64% | 83.33% |
| `src/v9/ops/index.mjs` | 100.00% | 100.00% | 100.00% |
| `src/v9/ops/proxy-pool.mjs` | 93.86% | 70.18% | 82.35% |
| `src/v9/ops/proxy-transport.mjs` | 88.05% | 65.00% | 73.81% |
| `src/v9/ops/silent-failure.mjs` | 92.33% | 75.13% | 80.00% |
| `src/v9/ops/sweep.mjs` | 88.62% | 67.16% | 100.00% |

`node --test --experimental-test-coverage extension/test/background.test.mjs extension/test/manifest.test.mjs extension/test/protocol.test.mjs`：

| 文件 | 行覆盖 | 分支 | 函数 |
|---|---|---|---|
| `extension/background.js` | 84.47% | 72.58% | 90.00% |
| `extension/src/protocol.js` | 100.00% | 98.92% | 100.00% |
| **all files** | **93.87%** | **88.39%** | **95.24%** |

结论：调度/许可/验证码/隔离/多代理/静默失败相关的 `src/v9/ops/*` 行覆盖 88.1%–100%（目标 ≥70%）；扩展 ≥80% 目标达成（93.9%）。说明：`src/v9/ops/*` 的覆盖由 `ops-modules.test.mjs` 单独度量；`entry.mjs`、`permit/client.mjs`、`captcha/*` 由既有 `test/v9-engine.test.mjs`（13 项）+ V9 模拟链端到端（S23–S30）覆盖回归；`src/core.js`（单文件主引擎）没有独立覆盖率工具度量，由 45 个模拟链场景 + 24 项回归测试行为验证。

## 5. 回归与兼容性说明

- **默认行为不变**：未配置 `PROXY_POOL` 时不启用代理调度（`permitGate` 恒放行、`acquirePermit` 直连 Node 传输）；旧 37 个模拟链场景与 22 项旧回归全部通过（除下述仅补桩/适配断言的测试文件外未改断言）。
- **旧测试文件改动（仅桩/断言适配，不改变被测语义）**：`approve-guard.js`、`claims-flex.js` 增加 `readConsensus` / `recordTxGas` 桩；`rate-limits.js` 基线 CFG 补新字段默认值；`alignment-fatris.js` acquirePermit 断言改为“经 `acquirePermitViaOps` 调用 `V9ENGINE.acquirePermit`”；`sendtx-nonce.js` 桩补新标识符并关闭 `SILENT_FAIL_DETECT`；`node-and-install.js` 共享读断言接受 `readConsensus`；`sim/scenarios.js` S34 改为等待两条 `成功` 日志（发出后核验使成功日志晚于广播）；`sim/mock-chain.js` 扩展（MockProxy、silentDrop 返回真实 hash、silentHiddenReceipt、staleState、rejectWallet）。
- **ethers v6 250ms 请求缓存**：发出后核验/对账/归集的 nonce、回执、余额、allowance 读取全部改用原始 `provider.send(...)`，避免读到缓存旧值造成误判（S34 与 S45 调试中确认）。
- **`GAS_MULT / GAS_MIN_GWEI / GAS_MAX_GWEI`**：除环境变量外也读取 `config.json`（此前仅环境变量）。

## 6. 未验证项摘要（详见 [UNVERIFIED.md](UNVERIFIED.md)）

- 真实代理供应商（HTTP/HTTPS/SOCKS5、住宅/机房、带认证）的可用性与真实出口 IP；
- fatris 线上真实“应用层拒绝 / 钱包受限”的状态码与响应体（`ACCESS_DENIED` / `WALLET_REJECTED` 为合成夹具）；钱包受限归因阈值的真实误判/漏判率；
- 真实链上的新钱包自动创建 + 资金下发、日终归集（未发真实交易；gasLimit 固定值与 1.3× 预留是否足够属推断）；
- 真实 BSC 公共节点的静默失败形态（空结果/丢交易/隐藏回执/状态滞后）与交叉核验效果；
- 真实 `CAPTCHA_REQUIRED` 经代理出口的触发与冷却表现；真实 Termux / Windows PowerShell 5.1 / Linux 下 `--sweep` 与多代理运行。

## 7. 发布后验证（GitHub Actions / Release）

- 提交：`c4748f0`（main）+ tag `v1.12.0` 已推送至 `https://github.com/0041995/FTS-Queue-Bot`。
- 工作流 **Build & Release** run `51828734162`（event: push tag `v1.12.0`，ubuntu-latest）：**completed / success**（2026-12-25T18:26 UTC 完成，即 2026-12-26 02:26 UTC+8）。CI 内执行的步骤包括：VERSION 与 tag 一致、**VERSION / package.json / extension manifest.json 版本一致**、`node build/build-extension.mjs --verify`、`python3 build/build.py`、`bash -n dist/autofts.sh`、PowerShell 语法解析、内嵌引擎语法检查、`node test/run-all.js`（24 项）、`sha256sum -c SHA256SUMS.txt`。
- GitHub **Release `v1.12.0`** 已发布（draft=false, prerelease=false，2026-12-25T18:26:40Z），正文为 `RELEASE_NOTES.md`，附件 **12 个**（大小与 digest 前缀与本地 dist 一致）：

| 附件 | 大小 (B) | sha256 前缀 |
|---|---|---|
| autofts.sh | 694,663 | `24bd484d5fe21b9f` |
| autofts.ps1 | 722,931 | `5b6972b4d8713579` |
| update.sh | 10,566 | `8bc4f4c2901aa2f7` |
| update.ps1 | 10,853 | `97ff325fb1093a93` |
| update.js | 13,002 | `b3fde3d8e0ac7cfe` |
| README.md | 107,563 | `49a08c5c1d761c2d` |
| autofts-extension-1.12.0.crx | 38,681 | `1b0d79ae6d26b88b` |
| autofts-extension-1.12.0.zip | 38,088 | `7eb3124affa461ac` |
| extension-id.txt | 33 | `928f8f6b31264775` |
| extension-id.json | 630 | `a681055caf7acc22` |
| extension-public-key.pem | 451 | `cae74ee4df7449b7` |
| SHA256SUMS.txt | 908 | `c8fda34a066edaff` |
