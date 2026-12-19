# 未验证项 / 推断项清单（v1.9.0）

最后更新：2026-12-19。本表把「直接验证过」「只读静态核对」「推断」「未验证」分开，避免把没有执行过的能力当成事实。它适用于原仓库 FTS-Queue-Bot v1.9.0 的 V9 / FStar 入场升级。

状态图例：

- **已验证（只读）**：本环境实际执行了只读 HTTP GET / 链上 `eth_call` / `eth_getCode` 等并留有记录；
- **已验证（本地测试）**：在本机模拟链 / 单元 / 集成测试中实际跑过（不代表真实链，数字以 [TEST-REPORT.md](TEST-REPORT.md) 为准）；
- **静态核对**：从 2026-12-19 线上 bundle / 官方前端代码 / ABI 字面量核对，未对生产接口发 POST；
- **推断**：基于标准或代码结构的合理推导，未实测；
- **未验证**：本环境没有执行，不能当作事实。

## 1. 总览（先看这 10 条）

| # | 结论 / 能力 | 状态 | 说明与影响 |
|---|---|---|---|
| 1 | **真实 live 入场（V9 或 FStar）** | **未验证** | 本次交付**没有发送任何真实入场交易**；只做了链上只读、模拟链与本地流程验证。真实链上可能因许可过期、轮次竞争、名额已满、余额/授权、gas、风控或官方策略而失败。请只用专用小额钱包自行谨慎验证 |
| 2 | **真实许可 API 的 POST 行为（V9 `/api/entry-permit` 与 FStar `/api/fstar-permit`）** | **未验证** | 交付环境没有直接调用生产许可接口的 `challenge` / `session` / `permit` / `captcha/refresh` POST。请求 / 响应结构来自官方 bundle 的静态核对，测试用的是本地 mock；真实错误文案、`expiresAt` 单位、限流、Cookie/CORS、验证码触发阈值都可能与 mock 不同 |
| 3 | **真实 TokenPocket 原生行为** | **未验证（原生）** | 本脚本不使用 TokenPocket 扩展 / App 连接，也不采集真实 TP 的确认延迟、错误文案、换链/换账户 UI；本地钱包用 EIP-191 `personal_sign` 签名挑战消息。详见 [TOKENPOCKET-BASELINE.md](TOKENPOCKET-BASELINE.md) |
| 4 | **真实 Termux 手机** | **未验证** | 仅做了强制平台识别 / 本机受管浏览器（或 Node 降级）的适配路径与测试；没有在真实 Android Termux 设备上跑过 `pkg install -y chromium`、无头 Chromium/CDP 与实际入场。真实 Termux 需自行复核 |
| 5 | **真实图形验证码 / OCR 准确率** | **未验证** | 没有取得真实 `CAPTCHA_REQUIRED` 的图片；`manual` / `local-command` / `external` 只用本地测试替身验证流程。`local-command` 不内置 OCR，需你自备可信识别命令；真实识别准确率取决于该命令；`external` 默认关闭 |
| 6 | **旧 V8 模块在 V9 上的兼容** | **未验证** | 领奖 / 退票 / 组矿机 / FTS 自动买卖 / 灵活资金决策 / 矿机领取等旧代码与设置保留，但依赖 V8 专用地址或 ABI 的路径**没有在 V9 上验证**。本版本只保证 V9 入场与 FStar 入场是本次升级范围；不要把旧模块当作已适配 V9 |
| 7 | **FStar 真实入场 / 领奖 / 矿机 / 分红 / 推荐** | **未验证（真实入场与其余功能）** | FStar 官方门户已上线（`portal-live.json` 为 `live:true`，`launchedAt=2026-12-16T23:11:11+08:00`，2026-12-19 抓取）；地址、API、流程从官方 bundle 静态核对。**没有发送真实 FStar 入场交易，也没有真实 FStar 许可 POST**；FStar 的矿机、分红、claim、推荐绑定等不在脚本自动范围，未实现也未验证 |
| 8 | **自动安装 Chrome for Testing / Termux pkg 安装** | **未验证（真实下载/真机）** | 代码实现了 Windows/Linux x64 自动下载 Chrome for Testing 到 `browser-cache/`、Termux 尝试 `pkg install -y chromium`；单元测试可用本地 fixture 验证解压/URL 选择等（见 TEST-REPORT）。**没有在本次交付里从真实 Google 下载源完成过一次安装**，也没有真实 Termux `pkg` 安装记录 |
| 9 | **扩展在真实浏览器 / 真实页面上的加载与页面桥** | **部分验证（构建/自测）/ 未验证（真实 fatris 页面）** | 扩展已构建出固定 ID 的 ZIP / CRX，`build-extension.mjs --verify` 可校验包结构、签名与 ID；扩展自身模块有测试。**没有在真实 Chrome/Edge + 真实登录态的 fatris.fans 页面上做端到端加载与请求桥验证**；Chrome 137+ 可能忽略 `--load-extension`，失败时你会看到明确降级日志 |
| 10 | **生产环境限流 / 风控节奏** | **未验证** | 官方可能在任意时刻限频、加验证码、调整许可发放或熔断。脚本只做有界重试/退避/暂停，不绕过；真实运行中遇到 `429` / `CAPTCHA_REQUIRED` / `circuitTripped=true` 等以真实响应为准 |

## 2. 逐项细节

| # | 项目 | 状态 | 证据 / 原因 | 影响与复核方法 |
|---|---|---|---|---|
| 11 | 线上 `/dapp/game` bundle 的 V9 地址、`enterQueueWithPermit` ABI、`/api/entry-permit` 子路径 | 静态核对（2026-12-19） | 线上 bundle `/assets/index-D2JFErV4.js`，sha256 `ccf9d549df3741c2007b41277f8bbda482748429b53a8f515d1b4e538efbba23`；`--probe` / 只读核对记录 | bundle 会随官网更新；若地址/API 变化，以最新官网与只读核对为准。需要真实 POST 才能确认生产响应/HTTP 状态/错误文案 |
| 12 | V9 链上只读快照：`roomCount=3`、room0 10U、`todayRounds=40/40`、`currentRound=839`、`expectedRound=840`、`circuitTripped=false`、room1/2 停用 | 已验证（只读，**时点快照**） | 2026-12-19 `eth_call` 只读核对 | **不是实时状态**。快照当时 room0 当日额度已用完，真实入场会被每日额度挡住；运行时由脚本重新读取 `roomConfigs / expectedRound / roundInfo / circuitTripped`，以链上为准 |
| 13 | V9 入场许可签名：`challenge → personal_sign → session → permit` 的消息格式与签名 | 静态核对（官方 bundle）+ 本地替身 | 官方 bundle 中登录签名调用连接器 `personal_sign`；本地钱包用 EIP-191 `personal_sign` 签挑战消息，mock 服务端验收 | 真实生产后端是否接受本地签名、消息是否有额外规范，只能靠一次显式授权的最小真实请求验证；本次未做。若签名不匹配，`/session` 应报错，脚本停止该次申请 |
| 14 | V9 `/challenge` 响应仅 `{message}`、`/session` 的 `expiresAt` 单位、`/permit` 响应结构（`{permit:{...},signature}`） | 静态核对 / 推断 | 官方前端代码使用方式；本地 mock 契约 | 生产字段不同时客户端会报错并停止（如 `SESSION_RESPONSE_INVALID`）；可做一次真实 dry-run 观察脱敏日志（会真实申请许可，但不上链） |
| 15 | V9 `permit.round == expectedRound(room)`、过期/重放校验、`SESSION_EXPIRED` 重认证一次、`CHALLENGE_EXPIRED` 终止 | 已验证（本地契约/模拟链） | 模拟链与许可客户端测试（见 TEST-REPORT）；静态核对官方前端对 `permit.round` 的校验 | 生产端是否存在时钟容差 / 不同错误码未实测；脚本按响应体 `error` 解析，未知码原样保留，不假定固定 HTTP 状态 |
| 16 | 真实链上 USDT 授权对象、金额与 allowance 行为（V9） | 静态核对（queue approve 存在）+ 推断 | 官方 bundle 有 USDT `approve(queue, amount)` 与 allowance 检查；脚本用自己的授权上限配置（`APPROVE_*`） | 真实授权金额策略与前端不一定逐字一致；本次未发真实授权。真实入场前请核对 allowance / 授权上限，谨慎从小额开始 |
| 17 | FStar 官方地址、`/fstar/` 门户、`/api/fstar-permit` 子路径、`enterQueueWithPermit(room, permit, signature)`（无 referrer） | 静态核对（2026-12-19） | 官方门户 `/fstar/`、`portal-live.json` 返回 `{"live":true,"launchedAt":"2026-12-16T23:11:11+08:00"}`；bundle `/fstar/assets/index-B80kZMwM.js`（1,113,381 字节，sha256 `6b4aaf0cfdb4ca987aeb00c9535fdadd10349d6538fc2eda67c9a00a951bd2ef`） | 地址与房间规则来自该时点 bundle；之后可能变化。真实 FStar 许可 POST 与入场交易未验证 |
| 18 | FStar 房间与时间表：0 微光启星厅 3 FTS、1 星辉初耀厅 10 FTS、2 流星聚能厅 30 FTS，各 100 席 / 2 赢家；09:30 / 15:30 / 20:30 分波次；3/4/5 未开放高阶房 | 静态核对（官方前端声明，2026-12-19） | 官方前端声明；链上实际启用、`roomConfigs`、`roundsRemainingToday` 以运行时读取为准 | 实际启用/每日场次可能变化；FStar 链上只读核对的具体数值以 TEST-REPORT 记录为准 |
| 19 | FStar 链上只读状态（房间启用、今日场次、expectedRound、`circuitTripped`、token symbol/decimals） | 已验证（只读，**时点快照**） | 2026-12-19 约 20:57（BSC block 约 140261504）：risk `circuitTripped=false`；FStar symbol/decimals `FStar`/18，FTS `FTS`/18；room0 3 FTS、maxCapacity 100、winners 2、enabled、dailyLimit 100、todayRounds 100/100、remaining 0、expectedRound 200；room1 10 FTS、60/60、remaining 0、expectedRound 120；room2 30 FTS、30/30、remaining 0、expectedRound 60；room3–5 enabled=false、expectedRound 0（50/100/300 FTS）。详见 TEST-REPORT 3.2 | **时点数据，会变化**；该时点三个开放房今日场次均已跑满，所以不发交易；新轮次等次日/官方开放。`getRoundInfo(expectedRound)` 在未开轮/今日已满时可能 revert，脚本拿不到本轮数据只跳过，不视为链故障。实际入场以链上最新 `roomConfigs / roundsRemainingToday / expectedRound / circuitTripped` 为准 |
| 20 | FStar 门票用 FTS 支付、先 `approve` FTS 给 FStar 队列 | 静态核对（官方 bundle）+ 推断 | 官方 bundle 中 FStar 入场前有 FTS approve 流程；`FSTAR_FTS_ADDR` 默认 `0xe27023ef180541ce8dce4f507c7914b1f59fd96c` | 真实授权/扣款未实测；FTS 不足或授权失败时 FStar 跳过，不影响 V9 |
| 21 | 真实图形验证码的样式、字符集、有效期、错误答案是否换图、刷新次数 | 未验证 | 未取得真实 `CAPTCHA_REQUIRED` 响应；仅本地 mock / 自绘图片验证流程 | 真实首次触发后在 TTY 人工输入或按答案文件提示处理；`local-command` 需要你自备可信识别器；`external` 默认关闭且可能涉及第三方/合规风险 |
| 22 | 验证码策略实现：`manual`（TTY 交互 / 无 TTY 答案文件等待 180 秒）、`local-command`（图片路径参数 + stdout 最后一行）、`external`（显式 URL）、`disabled`；最多尝试 / 退避 / 暂停 | 本地测试（具体用例数与结果见 TEST-REPORT） | 代码与测试替身；`entry.mjs` 实际行为 | 无 TTY 时等待上限 180 秒（`CAPTCHA_MANUAL_TIMEOUT_MS`），超时暂停该账号 `CAPTCHA_PAUSE_MS`，不是立即暂停；答案读取后删除，不写日志/状态。真实答案校验由官方接口决定 |
| 23 | 浏览器自动处理：`BROWSER_PATH` / 系统 Chrome·Edge·Chromium → `browser-cache/` → Chrome for Testing 下载（Windows/Linux x64）；Termux `pkg install -y chromium` | 本地测试（安装器逻辑：ZIP 防穿越 / 元数据 / 显式路径解析，文档代理复跑 6/6 见 TEST-REPORT）+ **未验证真实下载 / 真机** | 安装器代码与本地单元测试；本次没有从真实 Google 源完成安装，也没有真实 Termux `pkg` 安装记录 | 需真实网络/平台复核；`BROWSER_AUTO_INSTALL=false` 或失败时降级 Node 最小请求头；其它平台/架构需 `BROWSER_PATH` |
| 24 | 受管浏览器 / CDP 页面上下文、同源许可请求、环境画像应用（扩展关闭档） | 已验证（本地测试，真实系统浏览器 + 本地 mock 服务）+ **未验证真实 fatris.fans 登录态页面** | `test/v9-engine.test.mjs`：同一进程/同一浏览器分别完成 V9 与 FStar 页面上下文许可，页面请求带自洽非 Headless UA（文档代理复跑通过）；真实 fatris.fans 登录态与页面脚本未做端到端自动化 | 真实官网页面可能不同；失败时脚本告警、停用受管浏览器并降级 Node 最小请求头。扩展页面桥的真实加载见 #25 |
| 25 | 扩展在真实 Chrome / Edge 自动加载、固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`、CRX 签名 | 构建/校验（文档代理实际运行 `--verify` OK，见 TEST-REPORT）；**真实浏览器加载未验证** | `node build/build-extension.mjs --verify` 校验 ZIP/CRX/ID 通过；没有在真实浏览器 profile 上验证自动加载与页面桥请求 | 品牌 Chrome 137+ 可能忽略 `--load-extension`；可用 Edge/Chromium/Chrome for Testing 或受控策略；失败会明确降级，不绕过浏览器策略 |
| 26 | 多实例环境差异化（UA/语言/时区/视口/DPR/触摸/硬件/WebGL）与 `BROWSER_STAGGER_MS` 错峰 | 本地测试（如已覆盖，见 TEST-REPORT）/ 未验证真实反作弊效果 | 按账号确定性 seed 生成自洽画像；同一实际浏览器构建共享真实 UA，不跨 OS/版本伪造；Canvas 未做人工噪声 | 这些差异是为了行为自然，不保证能规避平台策略；真实风控效果未验证。若账号被限流/要求验证码，按提示暂停处理，不绕过 |
| 27 | 真实 TokenPocket 的 EIP-1193 行为（`personal_sign` 参数顺序、确认弹窗、错误码、换链/换账户） | 未验证（原生） | 本环境无 TP App/扩展；本脚本直接用本地钱包签名，不通过 TP 发送交易 | 详见 [TOKENPOCKET-BASELINE.md](TOKENPOCKET-BASELINE.md)；任何 TP 替身测试都不等于原生 TP |
| 28 | 旧 V8 模块在 V9 链上的行为（领奖 / 退票 / 组矿机 / 矿机领取 / FTS 自动买卖 / 灵活资金决策） | 未验证（V9 兼容性） | 旧代码与旧测试仍在；旧测试针对 V8 语义，不能证明 V9 兼容 | 默认值未改；如果开启这些模块，先用只读方式确认链上 getter/合约地址有效；本次不承诺其在 V9 上成功 |
| 29 | 旧 V8 队列地址 / ABI 的领取与退款在 V9 队列上可用 | 未验证 | V9 队列保留部分同名函数（如 `claimRefundAndAirdrop`、`claimWin` 等按 ABI 列入），但官方可能更改语义 / 参数 / 额度 | README 已明确不声称旧模块在 V9 已验证；不要用其处理重要资金 |
| 30 | V9 / FStar `circuitTripped` 熔断与读取失败的处理 | 代码审查 + 本地测试（如已覆盖） | `isCircuitTripped()`：`true` 暂停新入场；**读取失败也按已熔断（fail-closed）**；V9 与 FStar 分开 | 真实链上熔断事件未触发；官方可能在任意时刻熔断，脚本只等待恢复，不绕过 |
| 31 | V9 / FStar 用同一个系统脚本、同一受管浏览器进程、按通道 + 账号隔离页面上下文 | 实现事实（最终以代码为准） | `src/core.js` 集成 `src/v9.js`；`entry.mjs` 按 `profile|wallet` 建账号；共享浏览器 handle | 对真实多账号并发下的内存/稳定性未做长时间压测；旧 100 账号真实链压测不等于 V9 浏览器压测 |
| 32 | 自动安装依赖（ethers / ws）与浏览器（Chrome for Testing）的供应链 | 未做完整审计 | 旧依赖固定 `ethers@6.15.0` / `ws@8.18.0`（`--ignore-scripts`，装完校验版本）；Chrome for Testing 来自 Google 官方元数据指定的 URL；扩展构建额外需要 `fflate@0.8.2`（仅构建期） | 未运行 `npm audit`/SBOM；`fflate` 打包进 `src/v9.js`，运行时不需要。发布前可自行审计 |
| 33 | FStar 房间名、高阶房（3/4/5）与奖金/额度规则 | 静态核对（官方前端声明）/ 未验证 | 官方前端声明：3/4/5 暂未开放，50/100/300 FTS 高阶房；本次只验证入场范围 | 脚本只用链上 `roomConfigs` / `roundsRemainingToday` 判断是否参与，不会因房间名变化而修改链上规则 |
| 34 | 网络环境 / GitHub 更新 / npm 镜像 | 沿用旧版验证 | 旧版能力；v1.9.0 没改更新器与镜像逻辑（除 `scripts/update.ps1` 换行修复） | 以旧版验证与运行时为准 |

## 3. 停止条件与本版本处理

| 可能触发停止的情况 | 本版本的处理 |
|---|---|
| 无法只读核对新接口 / 许可链 | V9 与 FStar 地址/API 已用官方 bundle 做静态核对；真实 POST 明确列为未验证。若线上 bundle 变化导致 `--probe`/只读核对不一致，以最新官网为准，不硬跑 |
| 模拟链 / 本地测试失败且无法定位 | 见 TEST-REPORT 最终结果；失败时脚本不发送真实交易 |
| 真实 Termux 无头 Chromium/CDP 不可用 | 本机仅做平台适配路径；真机不可用时会告警并降级 Node 最小请求头（仍可能完成许可，但能力有限）；需真机复核 |
| 扩展自动加载需要超出浏览器支持机制 | 不绕过浏览器策略；`auto` 明确降级 CDP-only，`on` 失败告警并停用受管浏览器并降级 Node 最小请求头，不假装成功；Termux 强制禁用 |
| 测试需要真实链发送交易 | 所有自动测试都不发真实交易；真实链仅只读。真实入场由用户显式 `--run` 触发 |
| 验证码兜底需要绕过风控 | 不绕过官方接口校验；只提供人工 / 本地命令 / 外部求解（显式 opt-in）与有界暂停 |
| FStar 官方未公布 / 风险过高 | 实际情况：官方已上线并公布地址/接口（2026-12-19 核对）；脚本仍只自动处理入场，真实入场未验证；不承诺 FStar 其它玩法 |
