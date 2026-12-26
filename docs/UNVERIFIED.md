# 未验证项 / 推断项清单（v1.14.0）

最后更新：2026-12-26（Asia/Shanghai）。本表把「直接验证过」「只读静态核对」「推断」「未验证」分开，避免把没有执行过的能力当成事实。它适用于原仓库 FTS-Queue-Bot。

> v1.12.0 的新增未验证项见下面「0. v1.12.0 新增未验证项」；v1.11.0 及更早的清单（V1–V10、#1–#36）保留在后面，仍然有效（与 v1.12.0 变化的部分以本节为准）。

## 0. v1.14.0 新增未验证项（先看这里）

最后更新：2026-12-26（Asia/Shanghai）。v1.14.0 的新功能全部在本地模拟链（`test/sim/mock-chain.js` 扩展了 V9 `PositionVault`/游戏锁仓、FStar `PositionVault`/`miningVault`、旧矿机/legacy lock、LP pair totalSupply、MockIpCheck、MockProxy rotate/IP 检查/延迟、MockPermitApi nginx403First）与单元测试/向导管道测试中验证；**没有在真实 BSC 主网发送任何撤仓/清理/换 IP 写交易，也没有使用真实代理/VPN 做真实换 IP**。以下内容属于推断/待验证。

| 编号 | 项目 | 状态 | 已覆盖内容 | 真实环境建议 |
|---|---|---|---|---|
| V14-1 | 真实链上 `withdrawPosition` / `withdrawGameLP` 参数与最小成交额 | **推断/待验证** | S56 覆盖 V9/FStar PositionVault、gameLockV7、legacy 矿机的撤仓调用、min-out 计算与余额回收；ABI 来自官方合约/已入库 ABI | 用一个小额测试号先在 `--miners list`/`--miners scan` 核对仓位，再 `--miners withdraw --select N --dry-run` 后真实撤仓一笔；若合约参数变化，日志会显示 revert |
| V14-2 | 真实 `PositionVault`/`FStar PositionVault`/旧矿机地址是否持续有效 | **推断/待验证** | 地址默认值全部来自 `config.example.json` 可改；S56 用 mock 验证扫描 | 若官方换合约，从官网 bundle/链上核对后改 `V9_POSITION_VAULT_ADDR`/`FSTAR_POSITION_VAULT_ADDR` 等配置 |
| V14-3 | 真实代理 `rotateUrl`/VPN 重拨换 IP 行为 | **推断/待验证** | S57 用本地 mock 覆盖同代理 rotate（IP 变化/不变）、切换代理、直连+VPN 命令与出口 IP 校验；核心不打印 rotateUrl/VPN 命令 | 配置真实代理/VPN 后用 `--proxy-test` 核对延迟/出口 IP；先测 `IP_ROTATE_DELAY_MS`/`IP_ROTATE_VERIFY`；不同供应商 rotate 后 IP 生效时间不同 |
| V14-4 | 官方每日限制错误码/文案覆盖 | **推断/待验证（部分真实观测）** | S53 覆盖 V9 `todayRounds`/`dailyLimit` 与 FStar `roundsRemainingToday=0`；匹配器包含 `daily round limit`、`daily limit`、`rounds remaining`、`limit reached`、`次数`、`每日` 等 | 真实触发一次每日限制后检查 `wallets.json` 的 `DAILY_LIMITED_SCOPE`/`DAILY_LIMITED_UNTIL` 与 `[每日限制]` 日志；如出现新文案可加入 `isDailyLimitMessage` |
| V14-5 | 真实储备 1000 账号生成耗时与加密文件体积 | **推断/待验证** | S52 用小储备数验证生成、过滤、晋升、补足；纯本地随机钱包 | 启动前确认磁盘与 `wallets.json` 大小（1000 个加密条目远小于 1MB），首次生成在启动时执行一次 |
| V14-6 | 真实安全删除的“已无法参加游戏”判定 | **推断/待验证** | S55 覆盖隔离/禁用/FStar 仓位/余额/矿机保护/链上重扫解除保护与 `alerts.jsonl`；删除前有链上再核实 | 先在真实环境运行 `node core.js cleanup --dry-run`，只删除预览明确列出的生成钱包 |
| V14-7 | 真实链上 `CAN_DELETE` 依赖的代币余额查询覆盖 | **推断/待验证** | 清理检查跟踪的 USDT/FTS/FSTAR 与 BNB 余额；若还有其他未跟踪代币，脚本不会知道 | 对生成钱包保持只由脚本下发/回收 USDT/FTS/FSTAR/BNB；不要向其中转入其他代币 |

## 0. v1.13.0 新增未验证项（先看这里）

最后更新：2026-12-26（Asia/Shanghai，14:0x CST 收尾复测）。v1.13.0 本轮做了**真实只读探测 + 真实许可**（官网 bundle、官方公开配置接口、链上 `eth_call`、发行版 `dist/autofts.sh --selftest` 走真实网络、用发行版同一份 `src/v9.js` + 一次性随机钱包取得真实 V9/FStar 许可：Node 最小请求头通道 V9 成功 / FStar 403 `CLIENT_FORBIDDEN`；受管 Chrome 157 页面上下文 V9 与 FStar 均成功；真实链 `eth_call` 模拟 V9 `enterQueueWithPermit` 返回 `Queue: daily round limit`，与链上今日 22/22 满额一致），**没有发送任何真实链上交易，也没有用真实代理/真实私钥资金钱包发过任何写请求**。v1.12.0 的 W1–W10 仍然有效，其中 W1/W4/W5/W7 的前提因本版变化而更新，见下表。

| # | 项目 | 状态 | 证据 / 原因 | 影响与复核方法 |
|---|---|---|---|---|
| X1 | **真实代理（http/https/socks4/4a/5/5h，含认证）经本地中继 + 每代理独立 Chrome 的完整链路** | **未验证（真实代理）** | 协议实现与本地中继用本地回环 mock（HTTP 代理 forward/nginx403/app403/blackhole + 本地 SOCKS5/SOCKS4 mock）验证；Chrome 启动参数/本地中继的浏览器路径仅在真实 Chrome 的直连/本地 mock 页面测试中验证，**没有用真实住宅/机房代理 + 真实 fatris.fans 跑过** | 若真实代理认证方式特殊（如 socks5h 远端解析失败、https 代理证书校验），设 `tlsInsecure:true`/`sni` 或改用 http 代理；用 `[代理体检]`、`[V9/FStar]` 日志与 `getStatus().browsers` 排查 |
| X2 | **真实链上游戏钱包生成 / 资金下发 / 按需补足 / 日终归集 / 次日重新注资** | **未验证（未发真实交易）** | 全部在本地模拟链（S40/S45/S46–S49）与单元测试验证；`sendTxResult` 的原生/ERC20 转账、`WALLET_FUND_BNB` 覆盖 approve+enter+claim 的 gas 是否充足、真实 USDT/FTS 代币 `transfer` 行为未实测 | 先用小额资金账户 + 1 个游戏钱包试跑一天：看 `[钱包生成]`→`[新钱包] 已下发…`→入场→`[归集]`→次日 `[回收注资]` 日志与链上余额 |
| X3 | **官网当前实际房间/日程与本版默认值的一致性（时点数据）** | **已验证（只读，2026-12-26 时点）** | 2026-12-26 只读：V9 roomCount=4、room3 enabled=true（10U/200席/4中奖/dailyLimit 22，当日 22/22 已满）、room1 仅 15:00/20:00；FStar 新队列 room0–2 enabled=true（dailyLimit 20/15/10）；`/api/scheduler-admin/public-config` 显示 09:00/15:00/20:00 的 V9 日程与 09:30/15:30/20:30 的 FStar 日程 | **会变化**。`ROOMS_AUTO` 会按 `roomCount()` 自动纳入房间；每日场次/上限/开房状态运行时从链上 `roomConfigs/roundsRemainingToday/expectedRound` 读取，以链上为准 |
| X4 | **真实链上 FStar 新队列 `enterQueueWithPermit`（3 参数）与本版 ABI 的一致性** | **静态核对 + 只读链上**（新队列 `roomConfigs/expectedRound/roundsRemainingToday/roundScheduleEnforced` 已读；`getRoundInfo(expected)` 在当日满额时 revert `ARRAY_RANGE_ERROR` 属正常） | 新 ABI 来自 2026-12-26 官网 bundle；未发送真实 FStar 入场交易 | 首次开启请 `--dry-run` 或小额观察；`roundsRemainingToday()<=0` 时脚本会跳过（避免必然 revert） |
| X5 | **`PROXY_HEALTHCHECK` 体检目标（许可 API 同源主机:端口 CONNECT）在真实代理上的可用性** | **推断 / 待验证** | 本地回环 + MockProxy（新增 CONNECT 支持）验证；真实代理可能禁止 CONNECT 443 之外端口或需要认证（认证已在代理 URL 里，体检走同一代理 URL） | 全部代理体检失败时脚本不冷却（视为目标不可达）；部分失败则冷却失败者；如供应商限制 CONNECT，可设 `PROXY_HEALTHCHECK=false` |
| X6 | **`proxy-bindings.json` 重启恢复后代理被封/不可用的迁移** | **本地测试（S50 + 单元）** | `restoreBindings` 只恢复仍存在池里的代理 id；不可用的代理在 `bindWallet` 时自动重绑；真实重启时若 `PROXY_POOL` 顺序/凭证变了，id 由 protocol+host+port 计算 → 端口变化会重新分配 | 若希望固定同一出口 IP，保持代理 host:port 不变（轮换代理在供应商侧换 IP 不受影响） |
| X7 | **归因分类调整后的线上表现（BUSINESS/RATE_LIMITED 不判钱包；自动解封）** | **本地测试（ops-modules + S39/S40）** | 真实线上 429/限流/业务错误码的形态未取得新样本；`RATE_LIMIT` 类码表按通用命名推断 | 观察 `[归因]` 日志；若线上 429 用了其它文案未能识别，会落入 APP_ERROR（需要 ≥2 个干净代理证据才判钱包，且会换代理复核） |
| X8 | **FStar 许可 API 要求官方 DApp 浏览器页面上下文** | **已验证（真实生产，2026-12-26 复测）** | Node 最小请求头通道 → 403 `{"error":"CLIENT_FORBIDDEN","message":"请通过官方 DApp 浏览器页面参与"}`；同一份 `src/v9.js` 用受管 Chrome 157（headless）打开真实 `/fstar/` 页面上下文 → 正常取得 FStar 许可（room 0 round 130，约 3.9s）；V9 两条通道都可取得许可（Node 约 2s，浏览器约 5.7s）。`CLIENT_FORBIDDEN` 已归为 `BUSINESS`（不作封禁证据）；`BROWSER_AUTO=false` 且 `FSTAR_ENABLED=true` 时启动告警 | 保持默认 `BROWSER_AUTO=true`（受管浏览器）；只有浏览器不可用/关闭时 FStar 无法取得许可（日志 `[FStar] 许可申请失败 … 请通过官方 DApp 浏览器页面参与`）。经真实代理中继的浏览器页面许可链路仍未在真实代理上测（见 X1） |
| X9 | **真实链上 `enterQueueWithPermit` 通过许可校验之后到扣款/入队这一段** | **未验证（时点限制：今日额度已满）** | 2026-12-26 14:01 CST 真实链上 V9 room 3 `todayRounds=22/22`、FStar room 0–2 `roundsRemainingToday=0`（今日额度都已用完）。用真实 V9 许可 + 随机钱包做只读 `eth_call enterQueueWithPermit(3, referrer, permit, signature)` → revert `Queue: daily round limit`（合约在许可校验之前先检查每日上限）→ 只验证到「真实许可签发 + 4 参数 ABI 被合约识别 + 业务状态 revert 与链上一致」。FStar 今日 `roundsRemainingToday=0`，脚本会直接跳过，不做无谓许可/交易 | 需在有开放轮次（次日 09:00 CST 后）用真实资金钱包小额实测一次：观察入场交易成功与扣款；脚本自身在 `v9DailyLimitReached` / `roundsRemainingToday<=0` 时**零许可零交易**跳过（S25/S27 模拟链覆盖） |
| X10 | **收尾加固项在真实链上的表现：归集前 gas 预补 / quarantined 钱包立即把资金转回列表账户 / 重新注资重试不重复下发 / 向导 [10] 一键转回 / `WALLET_FUND_BNB` 默认 0.005** | **本地测试（模拟链 S40/S51、M12/M13、ops-modules、release-consistency）** | S51 断言资金守恒（列表账户 + 钱包零头 === 初始总额）；S40 断言受限钱包 1000 USDT + BNB 转回列表账户、记录保持 quarantined 不删除；M12/M13 通过发行版向导真实执行 `core.js sweep`；**真实链上未发交易**（归集的固定 gasLimit 65000/21000、预补 gas 的 1.5× 余量仍属推断） | 小额主网试跑一天并核对 `[归集]`、`[归因] 受限钱包资金已转回列表账户`、`[回收注资]` 日志与链上余额；向导 [10] 一键转回可随时手动对账 |

## 0. v1.12.0 新增未验证项（先看这里）

| # | 项目 | 状态 | 证据 / 原因 | 影响与复核方法 |
|---|---|---|---|---|
| W1 | **真实代理供应商可用性**（HTTP / HTTPS 代理、SOCKS5 无认证/有认证；住宅 / 机房类型） | **未验证（真实网络）** | 只用本地回环 `MockProxy`（forward / nginx403 / app403 / blackhole）与本地 SOCKS5 服务验证了协议实现（含 RFC 1929 用户名密码认证）、超时与错误分类（`ops-modules.test.mjs`）；真实供应商的连接稳定性、认证方式、限速、并发、IP 质量与归属地未测 | 影响 `PROXY_POOL` 实际效果。复核：在测试机填入真实代理，用 `OPS.requestViaProxy` 对许可 API 发一次只读/无效请求，观察返回与 `[代理池]`/`[代理调度]` 日志 |
| W2 | **fatris 线上“应用层拒绝 / 钱包受限”的真实响应形态** | **推断 / 待验证** | 模拟链的 `403 {"error":"ACCESS_DENIED"}` 与 `403 {"error":"WALLET_REJECTED"}` 是**合成夹具（非 fatris 已验证错误码）**；已确认的只有 `CAPTCHA_REQUIRED` / `CAPTCHA_FAILED`、`CHALLENGE_EXPIRED`、`SESSION_EXPIRED` 与 nginx 裸 403 | 若真实响应是其它状态码/错误码：`classifyPermitError` 通常归为 APP_ERROR（更保守：需 ≥2 个干净代理证据才判钱包）或 NETWORK（不计入钱包证据）——**不会误删钱包**，但可能漏判/迟判；需要线上观察日志 `[归因]` |
| W3 | **钱包受限归因阈值准确性**（`PROXY_WALLET_BAN_PROXIES=2`、`PROXY_BAN_MIN_WALLETS=2`、窗口 900s） | **推断 / 待验证** | 规则逻辑在 `ops-modules.test.mjs` 与 S39/S40 模拟链覆盖；真实环境中“多个钱包同代理被拒”是否必然与 IP 无关、阈值 2 是否足够，没有线上样本。v1.13.0：受限钱包只标 `quarantined`（不可进行游戏、不删除记录）并立即把资金转回列表账户（S40/S51） | 观察 `[归因] 钱包封禁/受限` 日志与 `wallets.json` 的 `STATUS=quarantined` 记录；误判也可在 `wallets.json` 手动把 `STATUS` 改回 `active` 并转回资金后恢复（私钥与记录都保留）。v1.13.0 按 2.txt 要求默认 `WALLET_AUTO_CREATE=true` |
| W4 | **真实链上新钱包自动创建 + 最小运营资金下发** | **未验证（未发真实交易）** | 模拟链 S40/S46（0.01 BNB + 20/10 USDT，新钱包入场）；真实 BSC 上 `ethers.Wallet.createRandom()` 与 `sendTxResult` 原生/ERC20 转账路径未实测 | `WALLET_FUND_BNB` 默认已在 v1.13.0 改为 0.005（与 `MIN_BNB_GAS` 对齐；不足时 `funderTopUp` 仍会按需补 gas），`WALLET_FUND_USDT` 默认 10；复核：小额主网钱包试跑一次并看 `[新钱包]` / `[资金账户]` 日志 |
| W5 | **真实链日终归集（`core.js sweep` / `--sweep` / 定时）** | **未验证（未发真实交易）** | 模拟链 S45 + 单元测试（假链注入失败/丢回执/status 0 重试）；固定 `DEFAULT_TOKEN_GAS_LIMIT=65000` / `DEFAULT_NATIVE_GAS_LIMIT=21000` 与 `SWEEP_GAS_RESERVE_PCT=130` 是否足够属推断 | BSC 拥堵或代币非标准（transfer 更耗 gas）时 gasLimit 可能不足（回退为失败→按 txHash 对账后不重复转账）；复核：先给测试钱包少量余额执行 `--sweep` 看 `[归集]` 日志与余额 |
| W6 | **真实 BSC 公共节点的静默失败形态与交叉核验效果** | **推断 / 待验证** | 用 mock 节点画像（`silentDrop` 返回真实 hash 但丢弃、`silentHiddenReceipt`、`staleState`）验证了检测/冷却/切换/同 nonce 重发；真实节点返回 200 空体、限流 JSON、旧块高、隐藏回执的出现频率与形态未实测 | `readConsensus` 用块高判定滞后；真实链上若两节点块高相同而状态不同则只告警不封禁（不会误伤）。复核：线上观察 `[静默失败]` 日志频率 |
| W7 | **真实 `CAPTCHA_REQUIRED` 经代理出口的冷却/轮换，以及代理失败降级直连的影响** | **推断 / 待验证** | 仅逻辑/单元测试级（`onCaptcha` 冷却、轮换、不判钱包）；`PROXY_FALLBACK_DIRECT=true` 默认会在代理网络失败时直连并告警 | 若直连出口本身已被 IP 频控，回退直连可能触发 CAPTCHA；需要时设 `PROXY_STRICT=true` 停止本轮 |
| W8 | **`--sweep` 与多代理在 Termux / Windows PowerShell 5.1 / Linux 下的实际运行** | **未验证（三平台手工）** | 模板已加 `--sweep` 分支（与 `--selftest` 同构，`bash -n` 通过）；本交付环境为 Windows 11 + Git Bash | 需三平台手动确认；`node core.js sweep` 本身平台无关 |
| W9 | **`GAS_DAILY_ALERT_BNB` / `GAS_SPIKE_FACTOR` 告警阈值合理性** | **推断** | 告警逻辑单测 + S42（阈值 1 wei 触发） | 默认日阈值 0.01 BNB、尖峰 5 倍属保守默认，需按真实 gas 花费调整 |
| W10 | **ethers v6 250ms 请求缓存的全部影响面** | 局部验证 | 已对发出后核验 / 对账 / 归集的 nonce、回执、余额、allowance 改用原始 `provider.send`；其它读（roomConfigs / roundInfo / 余额）仍走 ethers 包装（其读取对 250ms 内陈旧值不敏感或有 `readConsensus` 复核） | 若线上出现“刚发完读到旧值”的其它路径，同样改用原始 `p.send` |

> 说明：`CAPTCHA_REQUIRED` / `CAPTCHA_FAILED`、`CHALLENGE_EXPIRED`、`SESSION_EXPIRED`、nginx 裸 403、链上 revert（如 `QueueV9: permit wallet`、`already joined`）等属于已确认事实基线；v1.12.0 的归因规则只把它们当证据使用，**证据不足不输出任何封禁结论**。

---

# 未验证项 / 推断项清单（v1.11.0 及更早）

最后更新：2026-12-21（Asia/Shanghai）。本表把「直接验证过」「只读静态核对」「推断」「未验证」分开，避免把没有执行过的能力当成事实。它适用于原仓库 FTS-Queue-Bot **v1.11.0**（基于 v1.10.0）以及 v1.10.0 的 V9 / FStar 入场升级。**v1.11.0 本轮没有发送任何真实链上交易，也没有对真实生产接口做新的 POST 探测**（v1.10.0 记录的真实生产许可 POST / 真实受管浏览器结果保留在下方作为历史记录）；v1.11.0 的新功能全部在本地模拟链 / 单元 / 发行脚本模式测试中验证；发布后另对真实私有仓库 Release 做过一次 v1.10.0 → v1.11.0 的真实 `--update` 升级验证（见 V14）。

> v1.11.0 的新增未验证项见下面「0. v1.11.0 新增未验证项」；v1.10.0 的完整清单（#1–#36）保留在后面，其中与 v1.11.0 已变化的部分（验证码策略、授权策略、每日场次语义、FStar 领取范围）以第 0 节为准。

## 0. v1.11.0 新增未验证项（先看这里）

| # | 项目 | 状态 | 证据 / 原因 | 影响与复核方法 |
|---|---|---|---|---|
| V1 | **真实图形验证码上的 ddddocr / tesseract.js 识别准确率** | **未验证（真实样本）** | 本交付过程没有触发/取得真实 `CAPTCHA_REQUIRED` 图片；自动求解链路的“调用 / 重试 / 暂停 / 答案不落日志 / 临时文件清理”用自绘 `solver.cjs` 验证（S29/S30），求解器准备/复用/兜底安装逻辑用注入桩单元测试验证（`v9-engine.test.mjs`），**没有在真实 captcha 上跑过 ddddocr 或 tesseract.js 的识别率** | 真实首次触发时以官方返回为准；识别失败会按 `CAPTCHA_MAX_ATTEMPTS` 有界重试后暂停该账号 `CAPTCHA_PAUSE_MS`，不绕过验证码。若识别率不理想可在 `captcha-solver/` 查看自动安装的求解器日志 |
| V2 | 验证码求解器自动安装（pip 装 ddddocr 到 `captcha-solver/pydeps`、npm 装 tesseract.js 到 `captcha-solver/`） | 本地测试（注入桩）+ 未在真实网络/干净旧系统上完整跑过 | 本机已有 python/node，安装路径由单元测试用桩验证；国内镜像列表 tsinghua/aliyun pypi、npmmirror/huaweicloud/tencent npm | 首次真实触发验证码时会现场安装（约 1–3 分钟）；失败（无 python 且 npm 安装失败）会记 `CAPTCHA_SOLVER_UNAVAILABLE` 并按失败处理；请确保磁盘与网络可用 |
| V3 | **真实链上 FStar 自动领取（claimRefundAndAirdrop / claimWin / claimRefundOnly）** | **未验证（未发送真实交易）** | 遵守“测试不发真实交易”；模拟链实现 `getUserRoundStatus / getRoundInfo / claim*` 与 `claimWin` 最小输出校验，S32 验证分派、防重复、超时退款、未结算不领；真实合约语义/额度/窗口未在链上实测 | 首次开启请用专用小额钱包观察日志与链上结果；`CLAIM_WIN` / `CLAIM_INTERVAL_MS` 可控制节奏 |
| V4 | V9 / FStar `claimWin` 最小输出与官网一致（`winClaimFloorFts`、`router().getAmountsOut`、`buybackBps`） | 模拟链 + 单元测试（S2、S31、S32）+ 只读 ABI 推断 | 最小输出公式从官网 bundle 的调用逻辑核对并写入模拟链；真实 Router / pair 储备报价、`buybackBps` 返回值未在真实链上调用核对 | 报价失败会回落（V9 用 floor 或 0，FStar 用 1）不阻断领取；真实滑点默认 3%（`CLAIM_WIN_SLIPPAGE_BPS=300`） |
| V5 | **无限授权优先 / 被拒回落官网页面金额 / 先归零再重试** | 模拟链 + 单元测试（`approve-guard.js`、S1/S7/S27） | 代码逻辑与模拟链的拒绝注入验证；真实 USDT / FTS 代币与队列合约是否接受 `MaxUint256` 未在真实链上验证（绝大多数 ERC20 接受，但未实测） | 被拒绝时会自动回落官网页面金额（V9 1 场、FStar 10 场）并打印日志；真实首次入库前建议 `--dry-run` 或小额观察 |
| V6 | **同一钱包多浏览器同时登录的登录竞态重试** | 模拟许可 API（生产同款“新挑战覆盖旧挑战”语义）+ 真实生产实测语义（v1.10.0 记录） | 生产实测旧挑战被新挑战覆盖 → 旧签名 `/session` 401 `BAD_LOGIN_SIGNATURE/CHALLENGE_EXPIRED`（v1.10.0 探针记录）；v1.11.0 的换新挑战重试 / `SESSION_EXPIRED` 重认证 / 进程内串行在 S34/S35 与 `v9-engine.test.mjs` 验证；真实多浏览器并发场景未做压测 | 最多重试 4 次（指数退避 + 抖动）；仍失败则本块跳过、下一块继续；不会无限重放 |
| V7 | **V9 与 FStar 并行入场** | 模拟链（S34：`peakConcurrentPermits>=2`） | 同账号发交易仍由 nonce 互斥串行；真实链并发下的 nonce / gas / 许可 API 限流未实测 | 两通道互不阻塞；若官方限流会按既有退避/暂停处理 |
| V8 | **站点自动探测 `SITE_DISCOVERY`（真实 fatris.fans 页面 + 实时 bundle）** | 本地测试（`web-sync.js`、`node-and-install.js`、模拟场景）+ 未在真实官网复测 | v1.10.0 时点真实 bundle 出现过相同的 `VITE_*` 键与 `enterQueueWithPermit` 字面量；v1.11.0 新增解析 FStar 键/许可方式/门户/SPA 路由，只用本地夹具与仿站验证；探测到的地址只做链上 `getCode` 校验（不校验合约语义）后覆盖内存配置 | 探测失败/被拒绝会保留内置或 `config.json` 值并打印原因；`sync-web` 可查看探测到的字段与许可方式；若官网大改结构导致探测有误，请以 `--probe` 输出与官网为准，必要时设 `SITE_DISCOVERY=false` 或在 `config.json` 显式覆盖 |
| V9 | **免密码自动加密（`secret.key` + `wallets.json` v2 + `UPDATE_TOKEN_ENC`）与旧版 v1 迁移** | 本地测试（S21、S37、`auto-encrypt.js`、`wallet-crypto.js`、`update-mock.js`、M10/M11） | 用同格式夹具验证 v1（密码）→ v2（secret.key）迁移、无密码提示、`ftssec1:` Token 加密/解密；**没有真实旧版 v1 密码钱包文件样本** | 旧版 v1 用户：设一次 `FTS_WALLET_PASSWORD` 运行即迁移，之后不再需要；**务必备份 `secret.key`**（丢失后只能 `wadmin clear` 重录） |
| V10 | **旧系统 / 缺 npm 时自动安装 Node 与依赖（主脚本 + update.sh/ps1）** | 本地测试（`node-and-install.js` 78 项、`update-mock.js` 27 项、M10/M11 管道向导）+ 未在真实干净旧系统 / 真机实测 | 代码路径：Termux `pkg`、Linux 包管理器、官方 Node 二进制到 `runtime/node`、Windows winget / Node zip；下载源 npmmirror / 清华 / nodejs.org 未在本轮真实网络复测（v1.10.0 实测过 Chrome for Testing 下载，不是 Node 下载） | 自动安装失败时会给出明确错误与手动安装提示；需要本机有 `curl/wget/tar`（或 Windows 的 `Expand-Archive`）；真实 Termux 仍需真机复核 |
| V11 | **PowerShell 版新向导与 `wadmin` 调用** | 本地测试（M11 在 pwsh 7.7.1 上管道跑通 22 项；`update-mock.js` 用 pwsh 跑 `update.ps1`；PowerShell 5.1 仅 Parser 语法校验 errors=0） | Windows 11 自带的是 PowerShell 5.1，本机另有 pwsh 7；**5.1 交互终端下的向导与编码/中文显示未实测** | 若 5.1 下出现异常，可改用 `autofts.sh`（Git Bash/WSL）或安装 PowerShell 7 |
| V12 | **`wadmin` 子命令（add/del/clear/limit/detect-referrer/set-update-token…）与“添加账号写入失败 / 推荐人检测异常”修复** | 本地测试（S36、S37、M10、M11） | 覆盖重复地址 exit 2、私钥地址不匹配 exit 3、格式错误 exit 4、EIP-55 规范化、推荐人三级解析（V9 链上 → FStar adapter → 官网绑定 API）；`1.txt` 里的具体账号没有在真实链上/真实绑定 API 复测 | 若仍异常，向导会显示 node 给出的具体原因；`node core.js wadmin detect-referrer <地址>` 可单独查看解析结果 |
| V13 | **灵活资金 FTS 凑单（`FLEX_DONOR_KEEP_FTS` / `ftsToken.transfer`）** | 模拟链（S33）+ `claims-flex.js` | 模拟链验证 B 账号转 3 FTS 给 A 并完成 FStar 入场；真实 FTS 代币 `transfer` 与 FStar 入场扣款未在真实链上验证 | 默认关闭；转出保留额可按需调大（默认 0） |
| V14 | **v1.10.0 旧脚本用自身 `--update` 升级到 v1.11.0（私有仓库）** | **已验证（真实私有仓库 Release，2026-12-21 发布后）** + mock 端到端 | 发布后实测：v1.10.0 的 `autofts.sh`（`git show v1.10.0:dist/autofts.sh`，sha256 `6e848b1b…6dc8`）在临时目录 + `config.json` 明文 `UPDATE_TOKEN` 执行 `bash autofts.sh --update` → 内嵌旧更新器从真实 v1.11.0 Release 下载并替换，输出 `UPDATED 1.11.0 autofts.sh`，落盘 561,295 B、sha256 `4d184af1…e148` 与 `dist/autofts.sh` 一致（首次执行因网络慢 >150 秒被中止，重试 52 秒成功）；v1.11.0 的 `update.js --apply --current=1.10.0 --asset=autofts.ps1` → `UPDATED 1.11.0 autofts.ps1`（`df782288…b112`），`--check --current=1.11.0` → `UP_TO_DATE 1.11.0`；Token 未打印/未落库 | 旧脚本（≤ v1.9.0，内嵌旧更新器）仍需手动覆盖一次；真实下载偶尔慢（可重试）；`update-mock.js` 27 项覆盖 Token 解密/下载回退/校验和/pwsh |
| V15 | **设置向导重排（7 大分类）在人机交互终端下的体验** | 自动化管道测试 M10（bash 24 项）/ M11（pwsh 22 项） | 管道输入覆盖了菜单导航与各项保存；真实终端里方向/清屏/滚动等交互未人工逐项点验 | 若有菜单显示问题可反馈；配置项全部可用 `config.json` 手工编辑 |
| V16 | **`docs/RELEASE_NOTES.md` / README 中未验证描述之外的真实运行效果**（如真实官方的响应码变化、限流/风控、真实浏览器扩展加载在 v1.11.0 的复测） | 未验证 | v1.11.0 未重复 v1.10.0 的真实受管浏览器 / 扩展加载测试（代码未改浏览器/扩展部分，仅版本号与客户端登录重试日志变化） | 见下方 v1.10.0 清单 #23–#25、#34 |

## 1. 总览（v1.10.0 的 10 条，保留历史）

> 以下 #1–#36 为 v1.10.0（2026-12-20）的清单；其中涉及验证码策略（#5、#21、#22）、授权策略（#16）、每日场次语义（#36）、FStar 范围（#7：v1.11.0 起含自动领取）的描述已被 v1.11.0 更新，阅读时以第 0 节与 [RELEASE_NOTES.md](../RELEASE_NOTES.md) 为准。

状态图例：

- **已验证（真实生产，非上链）**：2026-12-20 本环境直接调用了真实生产接口（一次性随机钱包的许可 API POST，或真实受管浏览器打开真实 fatris.fans 页面取得许可），**没有发送任何链上交易**；
- **已验证（只读）**：本环境实际执行了只读 HTTP GET / 链上 `eth_call` / `eth_getCode` 等并留有记录；
- **已验证（本地测试）**：在本机模拟链 / 单元 / 集成测试中实际跑过（不代表真实链，数字以 [TEST-REPORT.md](TEST-REPORT.md) 为准）；
- **静态核对**：从 2026-12-19/20 线上 bundle / 官方前端代码 / ABI 字面量核对；
- **推断**：基于标准或代码结构的合理推导，未实测；
- **未验证**：本环境没有执行，不能当作事实。

## 2. 总览（v1.10.0，先看这 10 条）

| # | 结论 / 能力 | 状态 | 说明与影响 |
|---|---|---|---|
| 1 | **真实 live 链上入场交易（V9 或 FStar）** | **未验证（未发送）** | 本次交付**没有发送任何真实入场交易**；入场链条的其它环节（ABI 编码、真实许可 POST、真实受管浏览器页面许可、模拟链上许可合约验签与一次性 nonce）已分别验证。真实链上可能因许可过期、轮次竞争、名额已满、余额/授权、gas、风控、每日额度或官方策略而失败。请只用专用小额钱包按 `--probe → --selftest → --dry-run → --run` 谨慎验证 |
| 2 | **真实许可 API 的 POST 行为（V9 `/api/entry-permit` 与 FStar `/api/fstar-permit`）** | **已验证（真实生产，非上链；2026-12-20）** | 用一次性随机钱包直连生产接口：`/challenge {wallet}` → 200 `{wallet, message, expiresAt}`；`/session {wallet, signature}`（本地 EIP-191 `personal_sign`）→ 200 `{token, expiresAt}`；`/permit {room:0}` Bearer → 200 `{permit:{player,room,round,expiry,nonce}, signature, signer}`。重放同一登录签名 → 401 `CHALLENGE_EXPIRED`；坏 token → 401 `SESSION_EXPIRED`；`room:999` → 400 `BAD_ROOM`；未过期前重复 `/permit` 返回同一张许可。V9 与 FStar 两套接口均如此。**未触发真实 `CAPTCHA_REQUIRED`**（见 #5）；`/captcha/refresh` 的真实生产响应未取样（只在本地 mock 与官方 bundle 核对） |
| 3 | **真实 TokenPocket 原生行为** | **未验证（原生）** | 本脚本不使用 TokenPocket 扩展 / App 连接，也不采集真实 TP 的确认延迟、错误文案、换链/换账户 UI；本地钱包用 EIP-191 `personal_sign` 签名挑战消息（该签名已被真实生产 `/session` 接受，见 #2）。详见 [TOKENPOCKET-BASELINE.md](TOKENPOCKET-BASELINE.md) |
| 4 | **真实 Termux 手机** | **未验证** | 仅做了强制平台识别 / 本机受管浏览器（或 Node 降级）的适配路径与测试；没有在真实 Android Termux 设备上跑过 `pkg install -y chromium`、无头 Chromium/CDP 与实际入场。真实 Termux 需自行复核 |
| 5 | **真实图形验证码 / OCR 准确率** | **未验证** | 没有取得真实 `CAPTCHA_REQUIRED` 的图片（本次真实许可 POST 没有触发验证码，也无法确认生产触发阈值）；`manual` / `local-command` / `external` 只用本地测试替身与模拟许可 API（S29/S30、`v9-engine.test.mjs`）验证流程。`local-command` 不内置 OCR，需你自备可信识别命令；`external` 默认关闭 |
| 6 | **旧 V8 模块在 V9 上的兼容** | **未验证** | 领奖 / 退票 / 组矿机 / FTS 自动买卖 / 灵活资金决策 / 矿机领取等旧代码与设置保留，但依赖 V8 专用地址或 ABI 的路径**没有在 V9 上验证**。本版本只保证 V9 入场与 FStar 入场是本次升级范围；不要把旧模块当作已适配 V9 |
| 7 | **FStar 真实入场 / 领奖 / 矿机 / 分红 / 推荐** | **部分验证（许可 POST 真实已测）/ 未验证（链上入场与其余功能）** | FStar 官方门户已上线；地址、API、流程从官方 bundle 核对，2026-12-20 bundle `/fstar/assets/index-DOLPdBPg.js`（sha256 `23afc4f5…a54f`）复核未变。真实 FStar 许可 POST 已实测（见 #2），**没有发送真实 FStar 入场交易**；FStar 的矿机、分红、claim、推荐绑定等不在脚本自动范围，未实现也未验证 |
| 8 | **自动安装 Chrome for Testing / Termux pkg 安装** | **部分验证（Windows x64 真实下载/解压/启动）/ 未验证（Linux 真实下载、Termux 真机）** | 2026-12-20 由脚本安装器从 Google 官方元数据真实下载 win64 `159.0.8154.112`（208.3 MB zip，约 16.4 秒）、解压并成功启动无头实例。Linux x64 同源代码路径未在真实网络复测；Termux `pkg install -y chromium` 没有真机记录 |
| 9 | **扩展在真实浏览器 / 真实页面上的加载** | **已验证（真实 CFT 浏览器 + 真实 fatris 页面，`dist/extension` 固定 ID；2026-12-20）** | 受管无头 Chrome for Testing 加载 `dist/extension`（`EXTENSION_MODE=auto`）：`extension.id = ngpbbjlfpnheagpianioeohabfhgheld`、`loaded=true`、`degraded=false`；同一浏览器在真实 `/dapp/game` 与 `/fstar/` 页面上下文成功取得真实许可。未验证：品牌 Chrome 137+ 是否会忽略 `--load-extension`（可改用 Edge / Chromium / Chrome for Testing）；扩展桥 vs 页面 fetch 两条路径在真实官网各自被走到的比例未单独统计 |
| 10 | **生产环境限流 / 风控节奏** | **未验证** | 官方可能在任意时刻限频、加验证码、调整许可发放或熔断。脚本只做有界重试/退避/暂停，不绕过；真实运行中遇到 `429` / `CAPTCHA_REQUIRED` / `circuitTripped=true` 等以真实响应为准 |

## 3. 逐项细节（v1.10.0 历史）

| # | 项目 | 状态 | 证据 / 原因 | 影响与复核方法 |
|---|---|---|---|---|
| 11 | 线上 `/dapp/game` bundle 的 V9 地址、`enterQueueWithPermit` ABI（4 参数）、`/api/entry-permit` 子路径 | 静态核对（2026-12-19/20）+ 真实生产 POST（2026-12-20） | 线上 bundle 2026-12-19 `/assets/index-D2JFErV4.js`（sha256 `ccf9d549…ba23`）→ 2026-12-20 `/assets/index-BPuZa_S7.js`（689,822 B，sha256 `16566f9b19ea2d2f2c5919f5802c77c8c48b0b39ed3349448629370da489f790`）：ABI 含 `enterQueueWithPermit(uint8 room, address referrer, (address player, uint8 room, uint256 round, uint256 expiry, uint256 nonce) permit, bytes signature)`，调用 `args:[room, referrer, permitObj, signature]`；地址未变 | v1.10.0 修复了 v1.9.0 的 3 参数 ABI 错误（见 TEST-REPORT 1.2）。bundle 会随官网更新；若地址/API 变化，以最新官网与 `--probe` 只读核对为准。`/api/entry-permit` 的 challenge/session/permit 响应形状已由 #2 实测 |
| 12 | V9 链上只读快照：`roomCount=3`、room0 10U、`circuitTripped=false`、`expectedRound` 随轮次推进 | 已验证（只读，**时点快照**） | 2026-12-20 约 09:07–09:40 CST 多次 `eth_call`：V9 `circuitTripped=false`；room0 `ticketPrice=10U`、`todayRounds=16/40`（09:07）→ 推进中 `expectedRound=915→931→940`；room1/2 停用。2026-12-19 快照为 `todayRounds=40/40`、`expectedRound=840` | **不是实时状态**。运行时由脚本重新读取 `roomConfigs / expectedRound / roundInfo / circuitTripped`，以链上为准。v1.10.0 已按官网公式在 `todayRounds>=dailyRoundLimit` 且日期为今日（UTC+8）时跳过（模拟链 S25 验证） |
| 13 | V9/FStar 入场许可签名：`challenge → personal_sign → session → permit` 的消息格式与本地签名是否被生产接受 | **已验证（真实生产，非上链）** | 2026-12-20 一次性随机钱包：V9 消息 `FTS V9.1 许可登录\n钱包：0x…\nNonce：…\n只验证钱包登录，不授权代币、不发起交易。`、FStar 消息 `FStar 入场许可登录…`；本地 EIP-191 `personal_sign` 的登录签名被真实 `/session` 接受并返回 token；`/permit` 返回官方签名的许可（`signer` 为 0x86De… / 0x70F2…，时点值） | 生产是否有时钟容差 / 不同错误码细节未穷举；响应体 `error` 解析未知码原样保留，不假定固定 HTTP 状态 |
| 14 | `/challenge` 响应、`/session` 的 `expiresAt` 单位、`/permit` 响应结构、错误码 | **已验证（真实生产，非上链）** + 本地契约 | V9：challenge 200 `{wallet, message, expiresAt}`（ms）；session 200 `{token, expiresAt}`（ms，约 now+24h）；permit 200 `{permit:{player,room,round,expiry,nonce}, signature, signer}`；重复 `/permit` 返回同一张未过期许可。FStar：同一形状（`expiresAt` 单位由引擎归一化，模拟链用秒级测试）。错误：重放登录签名 401 `CHALLENGE_EXPIRED`；坏 token 401 `SESSION_EXPIRED`；`room:999` 400 `BAD_ROOM`；FStar 坏 token/坏房间同上 | 更多错误码（如 `CAPTCHA_FAILED` 的真实响应形状、`INVALID_SIGNATURE`）只在本地/mock/官方 bundle 核对；真实首次遇到时以响应为准，脚本会保留未知码并停止该次申请 |
| 15 | V9 `permit.round == expectedRound(room)`、过期/重放校验、`SESSION_EXPIRED` 重认证一次、`CHALLENGE_EXPIRED` 终止 | 已验证（本地契约/模拟链 + 真实生产返回的 `round` 值） | 模拟链与许可客户端测试（见 TEST-REPORT）；真实 `/permit` 返回的 `round` 与当时链上 `expectedRound` 一致（V9 930/931/940、FStar 200/240）；重放被生产拒绝（#14） | 生产端时钟容差 / 不同错误码未实测；脚本按响应体 `error` 解析 |
| 16 | 真实链上 USDT 授权对象、金额与 allowance 行为（V9） | 静态核对（queue approve 存在）+ 推断 + 模拟链 | 官方 bundle 有 USDT `approve(queue, amount)` 与 allowance 检查；脚本用自己的授权上限配置（`APPROVE_*`）；模拟链 V9 合约检查 allowance 并扣款 | 真实授权金额策略与前端不一定逐字一致；本次未发真实授权。真实入场前请核对 allowance / 授权上限，谨慎从小额开始 |
| 17 | FStar 官方地址、`/fstar/` 门户、`/api/fstar-permit` 子路径、`enterQueueWithPermit(room, permit, signature)`（无 referrer） | 静态核对（2026-12-19/20）+ 真实生产许可 POST（2026-12-20） | 官方门户 `/fstar/`、`portal-live.json` 为 `live:true`；2026-12-20 bundle `/fstar/assets/index-DOLPdBPg.js`（1,113,824 B，sha256 `23afc4f5cfa020fce61f424a74817016cc72d3adfca008a2d8bf46cedd41a54f`）仍为 3 参数、无 referrer，地址未变；真实 `/api/fstar-permit` POST 成功（#2） | 真实 FStar 入场交易未验证；其余见 #7 |
| 18 | FStar 房间与时间表：0 微光启星厅 3 FTS、1 星辉初耀厅 10 FTS、2 流星聚能厅 30 FTS，各 100 席 / 2 赢家；09:30 / 15:30 / 20:30 分波次；3/4/5 未开放高阶房 | 静态核对（官方前端声明，2026-12-19） | 官方前端声明；链上实际启用、`roomConfigs`、`roundsRemainingToday` 以运行时读取为准 | 实际启用/每日场次可能变化；FStar 链上只读核对的具体数值以 TEST-REPORT 记录为准 |
| 19 | FStar 链上只读状态（房间启用、今日场次、expectedRound、`circuitTripped`、token symbol/decimals） | 已验证（只读，**时点快照**） | 2026-12-19 约 20:57（BSC block 约 140261504）：room0 3 FTS、maxCapacity 100、dailyLimit 100、todayRounds 100/100、remaining 0、expectedRound 200；room1 60/60、room2 30/30；room3–5 enabled=false。2026-12-20 复核：`circuitTripped=false`、room0 门票 3 FTS、当日 100/100 已满、`expectedRound=240`（期间推进过） | **时点数据，会变化**；`getRoundInfo(expectedRound)` 在未开轮/今日已满时可能 revert，脚本拿不到本轮数据只跳过，不视为链故障。实际入场以链上最新 `roomConfigs / roundsRemainingToday / expectedRound / circuitTripped` 为准 |
| 20 | FStar 门票用 FTS 支付、先 `approve` FTS 给 FStar 队列 | 静态核对（官方 bundle）+ 推断 + 模拟链 S27 | 官方 bundle 中 FStar 入场前有 FTS approve 流程；`FSTAR_FTS_ADDR` 默认 `0xe27023ef180541ce8dce4f507c7914b1f59fd96c`；模拟链验证“恰好本轮票价”授权、余额扣减与 FTS 不足跳过（S27/S28） | 真实授权/扣款未实测；FTS 不足或授权失败时 FStar 跳过，不影响 V9 |
| 21 | 真实图形验证码的样式、字符集、有效期、错误答案是否换图、刷新次数 | 未验证 | 真实许可 POST 未触发 `CAPTCHA_REQUIRED`；仅本地 mock / 自绘图片验证流程（含 S29 人工答案文件通过、S30 连续错误达上限暂停） | 真实首次触发后在 TTY 人工输入或按答案文件提示处理；`local-command` 需要你自备可信识别器；`external` 默认关闭且可能涉及第三方/合规风险 |
| 22 | 验证码策略实现：`manual`（TTY 交互 / 无 TTY 答案文件等待 180 秒）、`local-command`（图片路径参数 + stdout 最后一行）、`external`（显式 URL）、`disabled`；最多尝试 / 退避 / 暂停 | 本地测试（`v9-engine.test.mjs` + 模拟链 S29/S30）+ 真实生产 `/permit` 未要求验证码 | 代码与测试替身；`entry.mjs` 实际行为 | 无 TTY 时等待上限 180 秒（`CAPTCHA_MANUAL_TIMEOUT_MS`），超时暂停该账号 `CAPTCHA_PAUSE_MS`，不是立即暂停；答案读取后删除，不写日志/状态（S29 断言日志不含答案）。真实答案校验由官方接口决定 |
| 23 | 浏览器自动处理：`BROWSER_PATH` / 系统 Chrome·Edge·Chromium → `browser-cache/` → Chrome for Testing 下载（Windows/Linux x64）；Termux `pkg install -y chromium` | **已验证（真实下载/解压/启动，Windows x64 + 真实 CFT）**；Linux/Termux 未在真实网络/真机复测 | 2026-12-20 脚本安装器从 `googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json` 取 win64 `159.0.8154.112`，下载 208.3 MB zip（约 16.4 秒）至 `browser-cache/`，解压得 `chrome-win64/chrome.exe` 并成功无头启动；另有安装器单元测试（ZIP 防穿越 / 元数据 / 显式路径解析） | Linux x64 同源路径未真实下载；Termux `pkg` 未在真机运行；`BROWSER_AUTO_INSTALL=false` 或失败时降级 Node 最小请求头；其它平台/架构需 `BROWSER_PATH` |
| 24 | 受管浏览器 / CDP 页面上下文、同源许可请求、环境画像应用 | **已验证（真实 CFT 浏览器 + 真实 fatris.fans 页面 + 真实生产许可；2026-12-20）** + 本地测试 | 无头 CFT 打开真实 `https://fatris.fans/dapp/game` 与 `https://fatris.fans/fstar/`，按账号环境画像（`ru-RU/Europe/Moscow`、`1536×738` 等）经页面上下文取得真实 V9 许可（round 940，累计约 7.1 秒）与 FStar 许可（round 240，累计约 11.3 秒）；`test/v9-engine.test.mjs` 用本地 mock 页面上下文覆盖 V9+FStar | 未验证真实登录态页面脚本交互（本脚本只走页面 fetch 许可 API，不操作用户登录）；页面请求失败时告警、停用受管浏览器并降级 Node 最小请求头 |
| 25 | 扩展在真实 Chrome / Edge 自动加载、固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`、CRX 签名 | **已验证（真实 CFT 浏览器 + 真实 fatris 页面，`dist/extension`；2026-12-20）** + 构建/校验 | 受管无头 CFT（159.0.8154.112）以 `EXTENSION_MODE=auto` 加载 `dist/extension`：`extension.id = ngpbbjlfpnheagpianioeohabfhgheld`、`loaded=true`、`degraded=false`；`node build/build-extension.mjs --verify` OK（v1.10.0，zip 38,087 B、crx 38,680 B）；扩展自身测试 37/37 | 品牌 Chrome 137+ 可能忽略 `--load-extension`（可改用 Edge / Chromium / Chrome for Testing 或受控策略）；`extension/` 源码目录无 `key`，加载后 ID 为路径派生，因此 v1.10.0 起优先 `dist/extension`；失败会明确降级，不绕过浏览器策略 |
| 26 | 多实例环境差异化（UA/语言/时区/视口/DPR/触摸/硬件/WebGL）与 `BROWSER_STAGGER_MS` 错峰 | 本地测试 + 真实浏览器环境画像应用（实际以 `ru-RU/Europe/Moscow` 上下文完成许可） / 未验证真实反作弊效果 | 按账号确定性 seed 生成自洽画像；同一实际浏览器构建共享真实 UA，不跨 OS/版本伪造；Canvas 未做人工噪声 | 这些差异是为了行为自然，不保证能规避平台策略；真实风控效果未验证。若账号被限流/要求验证码，按提示暂停处理，不绕过 |
| 27 | 真实 TokenPocket 的 EIP-1193 行为（`personal_sign` 参数顺序、确认弹窗、错误码、换链/换账户） | 未验证（原生） | 本环境无 TP App/扩展；本次真实许可 POST 用的本地钱包 EIP-191 签名（生产接受），但不等于 TP 原生 | 详见 [TOKENPOCKET-BASELINE.md](TOKENPOCKET-BASELINE.md) |
| 28 | 旧 V8 模块在 V9 链上的行为（领奖 / 退票 / 组矿机 / 矿机领取 / FTS 自动买卖 / 灵活资金决策） | 未验证（V9 兼容性） | 旧代码与旧测试仍在；旧测试针对 V8 语义，模拟链对 V9 合约实现了同名领取/组机路径仅供端到端回归，不代表真实 V9 合约语义 | 默认值未改；如果开启这些模块，先用只读方式确认链上 getter/合约地址有效；本次不承诺其在 V9 上成功 |
| 29 | 旧 V8 队列地址 / ABI 的领取与退款在 V9 队列上可用 | 未验证（真实链） | V9 队列保留部分同名函数（如 `claimRefundAndAirdrop`、`claimWin` 等按 ABI 列入），但官方可能更改语义 / 参数 / 额度 | README 已明确不声称旧模块在 V9 已验证；不要用其处理重要资金 |
| 30 | V9 / FStar `circuitTripped` 熔断与读取失败的处理 | 代码审查 + 本地测试（S26 等）+ 真实只读（=false） | `isCircuitTripped()`：`true` 暂停新入场；**读取失败也按已熔断（fail-closed）**；V9 与 FStar 分开；模拟链 S26 验证 true / 读取失败均零交易零许可请求、恢复后入场 | 真实链上熔断事件未触发；官方可能在任意时刻熔断，脚本只等待恢复，不绕过 |
| 31 | V9 / FStar 用同一个系统脚本、同一受管浏览器进程、按通道 + 账号隔离页面上下文 | 实现事实 + 真实浏览器（同一 CFT 进程依次取得 V9 与 FStar 许可） | `src/core.js` 集成 `src/v9.js`；`entry.mjs` 按 `profile|wallet` 建账号；共享浏览器 handle；2026-12-20 真实 CFT 同一会话取得两通道许可 | 对真实多账号并发下的内存/稳定性未做长时间压测；旧 100 账号真实链压测不等于 V9 浏览器压测 |
| 32 | 自动安装依赖（ethers / ws）与浏览器（Chrome for Testing）的供应链 | 未做完整审计 | 旧依赖固定 `ethers@6.15.0` / `ws@8.18.0`（`--ignore-scripts`，装完校验版本）；Chrome for Testing 来自 Google 官方元数据指定的 URL（2026-12-20 实际下载成功）；扩展构建额外需要 `fflate@0.8.2`（打包进 `src/v9.js`，运行时不需要） | 未运行 `npm audit`/SBOM；发布前可自行审计 |
| 33 | FStar 房间名、高阶房（3/4/5）与奖金/额度规则 | 静态核对（官方前端声明）/ 未验证 | 官方前端声明：3/4/5 暂未开放，50/100/300 FTS 高阶房；本次只验证入场范围 | 脚本只用链上 `roomConfigs` / `roundsRemainingToday` 判断是否参与，不会因房间名变化而修改链上规则 |
| 34 | 网络环境 / GitHub 更新（含私有仓库 Release 下载） / npm 镜像 | **更新器：已验证（真实私有仓库 Release，2026-12-20）**；npm 镜像沿用旧版验证 | 实测旧更新器走 `browser_download_url` 在本私有仓库上返回 404；v1.10.0 的 `src/update.js` 改用 `Bearer` 并失败回退 API asset 端点（`Accept: application/octet-stream` → 302 签名 URL），对真实 Release v1.10.0 成功下载 `autofts.sh` / `autofts.ps1` 并通过 SHA256SUMS + GitHub digest 双重校验；v1.10.0 外壳 `--update` → `UP_TO_DATE 1.10.0`。**旧脚本（≤ v1.9.0）内嵌旧更新器，在私有仓库上仍会 `ERROR_DOWNLOAD 404`，需手动覆盖一次脚本** | 公开仓库的 `browser_download_url` 直链路径未在本次真实复测（逻辑保留为第一跳）；`FTS_UPDATE_TOKEN` / `UPDATE_TOKEN` 需有 `repo` 读权限；npm 镜像以旧版验证为准 |
| 35 | V9 `enterQueueWithPermit` 4 参数 ABI 与真实合约的匹配 | **静态核对（2026-12-20 bundle）+ 只读链上 revert + 模拟链端到端** | 官网 bundle ABI 与调用为 4 参数（selector `0xb4772649`）；对真实 V9 队列用 4 参数编码 `eth_call` 返回业务 revert `QueueV9: permit round`（进入许可校验），3 参数 selector 返回 `missing revert data`（#11）；模拟链 S23 等以 4 参数编码实际发送并验签成功 | 真实链上**成功**入场仍需资金钱包实测；本次仅证明编码/selector 被合约识别并走到许可校验，不代表许可有效或资金足够 |
| 36 | V9 官方每日场次上限（UTC+8 日界）与跨日 | 静态核对（官网前端公式）+ 模拟链 S25 + 真实只读 | 官网前端：`dailyRoundLimit>0 && todayRoundsDay===floor((nowSec+8*3600)/86400) && todayRounds>=dailyRoundLimit`；模拟链 S25 验证当日满额零交易零许可请求、跨日不误判；真实链只读 room0 `todayRounds` 低于上限 | 真实满额时刻未遇到；若官方公式调整，以当时官网/链上为准 |

## 4. 停止条件与本版本处理

| 可能触发停止的情况 | 本版本的处理 |
|---|---|
| 无法只读核对新接口 / 许可链 | V9 与 FStar 地址/ABI/API 已用 2026-12-19/20 官方 bundle 静态核对，并完成真实生产许可 POST（不上链）与真实受管浏览器页面许可验证；真实链上入场交易明确列为未验证。若线上 bundle 变化导致 `--probe`/只读核对不一致，以最新官网为准，不硬跑 |
| 模拟链 / 本地测试失败且无法定位 | 见 TEST-REPORT；v1.11.0 的模拟链 S1–S37（285 项）、V9/FStar 门禁 S23–S30、发行脚本模式 M1–M11（85 项）与 `run-all` 22 项均通过（v1.10.0 历史：S1–S30、M1–M9、21 项）；失败时脚本不发送真实交易 |
| 真实 Termux 无头 Chromium/CDP 不可用 | 本机仅做平台适配路径；真机不可用时会告警并降级 Node 最小请求头（仍可能完成许可，但能力有限）；需真机复核 |
| 扩展自动加载需要超出浏览器支持机制 | 不绕过浏览器策略；`auto` 明确降级 CDP-only，`on` 失败告警并停用受管浏览器并降级 Node 最小请求头，不假装成功；Termux 强制禁用；已在 Chrome for Testing 验证可加载固定 ID 扩展 |
| 测试需要真实链发送交易 | 所有自动测试都不发真实交易；真实链仅只读（另加真实生产许可 POST，属于链下登录/许可，不上链）。真实入场由用户显式 `--run` 触发 |
| 验证码兜底需要绕过风控 | 不绕过官方接口校验；只提供人工 / 本地命令 / 外部求解（显式 opt-in）与有界暂停；本次真实许可 POST 未触发验证码，未做任何绕过尝试 |
| FStar 官方未公布 / 风险过高 | 官方已上线并公布地址/接口；脚本仍只自动处理入场，真实链上入场交易未验证；不承诺 FStar 其它玩法 |
