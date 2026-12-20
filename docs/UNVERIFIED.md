# 未验证项 / 推断项清单（v1.10.0）

最后更新：2026-12-20（Asia/Shanghai）。本表把「直接验证过」「只读静态核对」「推断」「未验证」分开，避免把没有执行过的能力当成事实。它适用于原仓库 FTS-Queue-Bot v1.10.0（v1.9.0 的修复版）的 V9 / FStar 入场升级。

状态图例：

- **已验证（真实生产，非上链）**：2026-12-20 本环境直接调用了真实生产接口（一次性随机钱包的许可 API POST，或真实受管浏览器打开真实 fatris.fans 页面取得许可），**没有发送任何链上交易**；
- **已验证（只读）**：本环境实际执行了只读 HTTP GET / 链上 `eth_call` / `eth_getCode` 等并留有记录；
- **已验证（本地测试）**：在本机模拟链 / 单元 / 集成测试中实际跑过（不代表真实链，数字以 [TEST-REPORT.md](TEST-REPORT.md) 为准）；
- **静态核对**：从 2026-12-19/20 线上 bundle / 官方前端代码 / ABI 字面量核对；
- **推断**：基于标准或代码结构的合理推导，未实测；
- **未验证**：本环境没有执行，不能当作事实。

## 1. 总览（先看这 10 条）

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

## 2. 逐项细节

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

## 3. 停止条件与本版本处理

| 可能触发停止的情况 | 本版本的处理 |
|---|---|
| 无法只读核对新接口 / 许可链 | V9 与 FStar 地址/ABI/API 已用 2026-12-19/20 官方 bundle 静态核对，并完成真实生产许可 POST（不上链）与真实受管浏览器页面许可验证；真实链上入场交易明确列为未验证。若线上 bundle 变化导致 `--probe`/只读核对不一致，以最新官网为准，不硬跑 |
| 模拟链 / 本地测试失败且无法定位 | 见 TEST-REPORT；v1.10.0 的模拟链 S1–S30、V9/FStar 门禁 S23–S30、发行脚本模式 M1–M9 与 `run-all` 21 项均通过；失败时脚本不发送真实交易 |
| 真实 Termux 无头 Chromium/CDP 不可用 | 本机仅做平台适配路径；真机不可用时会告警并降级 Node 最小请求头（仍可能完成许可，但能力有限）；需真机复核 |
| 扩展自动加载需要超出浏览器支持机制 | 不绕过浏览器策略；`auto` 明确降级 CDP-only，`on` 失败告警并停用受管浏览器并降级 Node 最小请求头，不假装成功；Termux 强制禁用；已在 Chrome for Testing 验证可加载固定 ID 扩展 |
| 测试需要真实链发送交易 | 所有自动测试都不发真实交易；真实链仅只读（另加真实生产许可 POST，属于链下登录/许可，不上链）。真实入场由用户显式 `--run` 触发 |
| 验证码兜底需要绕过风控 | 不绕过官方接口校验；只提供人工 / 本地命令 / 外部求解（显式 opt-in）与有界暂停；本次真实许可 POST 未触发验证码，未做任何绕过尝试 |
| FStar 官方未公布 / 风险过高 | 官方已上线并公布地址/接口；脚本仍只自动处理入场，真实链上入场交易未验证；不承诺 FStar 其它玩法 |
