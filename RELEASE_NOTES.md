# v1.9.0 — V9 入场许可链接入 + FStar（星辰计划）子币入场 + 受管浏览器 / 验证码兜底

发布日期：2026-12-19。基于 v1.8.6。**这是原仓库的原地升级，不是新项目**：仍然是 `src/core.js` + 新增 `src/v9.js`、`templates/`、`build/build.py`、单个 `autofts.sh` / `autofts.ps1` 管理全部浏览器；旧命令、旧向导 1–17 项、`wallets.json` 格式与加密方式都保留。

## 1. V9 入场许可链（这次升级的主线）

- 入场从 V8 `enterQueue` 升级为官方 V9 许可链：`POST /api/entry-permit/challenge` → 本地钱包 `personal_sign`（EIP-191）→ `POST .../session` → `POST .../permit` → `enterQueueWithPermit(uint8 room, address referrer, (address player, uint8 room, uint256 round, uint256 expiry, uint256 nonce) permit, bytes signature)`。许可由官方接口签发，绑定玩家 / 房间 / 轮次 / 过期时间 / nonce；脚本不伪造、不绕过，也不再提交不带许可的旧 `enterQueue` 交易。
- 默认值更新：V9 队列 `0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E`；entryVerifier `0x1f8D57Ed0887db9f34a82666A97F1Cf950e38942`；风控 `0x360a717f016c6e4D0D2C13B2B0E7F012e9Eb4deb`；许可 API `https://fatris.fans/api/entry-permit`；USDT `0x55d398326f99059fF775485246999027B3197955`。
- 风控：入场前读取 V9 `circuitTripped()`；为 `true` 时暂停新入场；**读取失败也按熔断处理（fail-closed）**；不绕过。读取结果缓存 4 秒。
- 流程接入：原 `snipeWithState` 的入场分支改为「风控 → `ensureFunds` → 每日限制 → 读取 `expectedRound(room)` → `V9ENGINE.acquirePermit('v9')` → `sendTx` 调 `enterQueueWithPermit`」；许可申请失败或响应不完整只跳过本轮，不发旧交易。`--run` 会真实发送入场交易；`--dry-run` 也走真实许可申请（真实 HTTP）但不广播交易；`--selftest` 不申请许可、不启动浏览器。
- 2026-12-19 只读时点快照（**会变化，不是实时状态**）：`roomCount=3`；room0 为 10U 房、`todayRounds=40/40`、`currentRound=839`、`expectedRound=840`、`circuitTripped=false`；room1 / room2 停用。快照当时 room0 当日额度已用完，不能据此认为真实入场成功。线上 `/dapp/game` bundle 抓取时 sha256 `ccf9d549df3741c2007b41277f8bbda482748429b53a8f515d1b4e538efbba23`（`/assets/index-D2JFErV4.js`）。

## 2. FStar / FTS STAR（星辰计划）子币入场

- 官方已上线独立门户 `https://fatris.fans/fstar/`（`portal-live.json`：`{"live":true,"launchedAt":"2026-12-16T23:11:11+08:00"}`，2026-12-19 抓取）；旧 README 的「未公布 / 预留」观察作废。抓取时门户 bundle `/fstar/assets/index-B80kZMwM.js`：1,113,381 字节，sha256 `6b4aaf0cfdb4ca987aeb00c9535fdadd10349d6538fc2eda67c9a00a951bd2ef`。
- 从官方 bundle 提取的默认地址：FStar lotteryQueue `0x2DC7D8b407Da7d54433B0B81E628c5f769D700D1`（`FSTAR_QUEUE_ADDR`）；FStar token `0x18Be8c701892391CBEefaf5eC42f9a0a2126Fc71`；FTS `0xe27023ef180541ce8dce4f507c7914b1f59fd96c`（`FSTAR_FTS_ADDR`）；FTS/FStar pair `0x15aec9d0803be8205585B072E2cE5026730753D8`；FStar entryVerifier `0x3A73A2e9c9aBa9579F49e3B1D600Ed4a2bffbE40`；FStar riskControl `0x464Fd584B5adfCf8D6B65bAA23A4e54DFd98c090`；FStar miningVault `0x1690449c616d6cB66dbcA558553551d020572A4b`；positionVault `0x747988547359E82e1D4F4c1800625f52F1bFa999`；dividendVault `0x238e919685Bc206B1347cc0b51F995FD3FF20BF8`；deploy block `139259173`；RPC 代理 `/api/fstar-rpc`，stats `/api/fstar-stats`。
- FStar 流程：`/api/fstar-permit` 的 `challenge`（`{wallet}`）→ `personal_sign` → `session`（`{wallet,signature}`，24h token）→ `permit`（`{room}`，Bearer；403 `CAPTCHA_REQUIRED` / `CAPTCHA_FAILED` 时 `/captcha/refresh` `{room}`）→ 校验链上 `expectedRound(room)`（不一致重取一次）→ FStar lotteryQueue 的 `enterQueueWithPermit(uint8 room, (player,room,round,expiry,nonce), bytes signature)`（**无 referrer 参数**）。门票用母币 FTS 支付，先把**本轮精确票价**的 FTS 授权给 FStar 队列（不做无限授权）。
- 房间（官方前端 2026-12-19 声明，实际启用 / 每日场次以链上 `roomConfigs` / `roundsRemainingToday` 为准）：0 微光启星厅 3 FTS、1 星辉初耀厅 10 FTS、2 流星聚能厅 30 FTS（各 100 席 / 2 名赢家，每天 09:30 / 15:30 / 20:30 分波次）；3 / 4 / 5 为暂未开放高阶房（50 / 100 / 300 FTS）。
- FStar 链上只读时点快照（2026-12-19 约 20:57，BSC block 约 140261504，**会变化**）：`circuitTripped=false`；FStar token symbol `FStar`/18 位小数，FTS symbol `FTS`/18 位小数；room0 3 FTS、maxCapacity 100、winners 2、enabled、dailyLimit 100、todayRounds 100/100、remaining 0、expectedRound 200；room1 10 FTS、60/60、remaining 0、expectedRound 120；room2 30 FTS、30/30、remaining 0、expectedRound 60；room3–5 enabled=false、expectedRound 0。该时点三个开放房今日场次均已跑满，不发交易是正确的；新轮次需等次日/官方开放。`getRoundInfo(expectedRound)` 在未开轮/今日已满时可能 revert，脚本拿不到数据时只跳过，不视为链故障。
- 设置：`FSTAR_ENABLED=true` 默认开启，与 V9 在同一个单文件脚本、同一个受管浏览器中同时工作；`FSTAR_ROOMS` 默认 `[0,1,2]`（与 V9 的 `ROOMS` 独立）；`FSTAR_DAILY_ENTRY_LIMIT=0`（不额外限制；每日计数写入独立的 `fstar-entry-counter.json`，不占 V9 的 `DAILY_ENTRY_LIMIT`）；`FSTAR_QUEUE_ADDR` / `FSTAR_API_BASE` 为高级项（默认官方值 `https://fatris.fans/api/fstar-permit`）。共用 `BROWSER_*`、`CAPTCHA_*`、`SNIPE_MIN_COUNT/MAX_COUNT/DELAY_MS` 与账号错峰。
- 跳过条件：FTS 不足、FTS 授权失败、FStar 熔断（读取失败也按熔断）、未开场、今日场次用完、房间停用、名额已满、本轮已参加、许可失败 → 只跳过 FStar，不影响 V9 母币。`--dry-run` 不广播交易、不计入每日场次。
- 范围：**只自动处理 FStar 入场**；FStar 的矿机、分红、claim、推荐绑定等不在脚本自动范围，不承诺支持。真实 FStar 入场交易与真实 FStar 许可 POST 未验证。

## 3. 受管浏览器自动化与环境差异化

- 新源码（原仓库新增）：`src/v9/entry.mjs`、`src/v9/browser/*`（安装器 / 启动器 / 页面 / CDP）、`src/v9/environment/profiles.mjs`、`src/v9/network/proxy.mjs` 等，经 `build/build-v9.mjs` 打包为 `src/v9.js` 并在 `build/build.py` 中先于 `core.js` 内嵌。运行时仍是**一个系统脚本管理全部浏览器**，不是新 CLI / 新管理面板 / 独立服务。
- 默认 `BROWSER_AUTO=true`：优先 `BROWSER_PATH` 或系统 Chrome / Edge / Chromium → `browser-cache/` 缓存 →（找不到且 `BROWSER_AUTO_INSTALL=true`）Windows / Linux x64 自动下载 Chrome for Testing 到脚本目录 `browser-cache/` 并解压；Termux 尝试 `pkg install -y chromium`。`fflate` 已打包进 `src/v9.js`，运行时不需要新 npm 依赖。
- 失败降级：自动安装 / 启动 / 页面初始化失败，或 `BROWSER_AUTO=false` 时，明确告警并降级为 **Node 最小请求头**继续核心流程（不绕过官方校验）；`BROWSER_AUTO=false` 即完全不使用浏览器。浏览器失败后会停用受管浏览器 5 分钟再重试。
- `BROWSER_HEADLESS=true` 默认无头（Termux 恒无头）。`BROWSER_PROXY` 只作用于受管浏览器（`--proxy-server`）；失败时告警、停用浏览器并走 Node 最小请求头直连。**没有单独的代理 strict 配置项**，不需要设置未实现的键。
- `BROWSER_ENV_VARY=true`：按账号（seed = `autofts-v9:<address>`）确定性生成自洽环境画像（UA 与真实浏览器主版本/OS 绑定，语言、时区、视口、DPR、触摸、硬件、WebGL 相互自洽；同一账号可复现）。`BROWSER_STAGGER_MS=1200` 按 `通道|地址|房间|轮次` 确定性错峰 0～该值毫秒。Canvas 未做人工噪声，同一实际浏览器构建共享真实 UA。
- 高级项：`BROWSER_PAGE_TIMEOUT_MS=20000`、`BROWSER_LAUNCH_TIMEOUT_MS=45000`。

## 4. 可选 MV3 扩展

- 新增 `extension/` 源码（页面状态感知 + 白名单同源页面上下文请求）与 `build/build-extension.mjs`；产物在 `dist/extension/`、`dist/autofts-extension-1.9.0.zip`、`dist/autofts-extension-1.9.0.crx`、`dist/extension-id.{txt,json}`、`dist/extension-public-key.pem`。固定扩展 ID `ngpbbjlfpnheagpianioeohabfhgheld`；签名私钥 `build/extension-key.pem` 仅本地、不入库。
- `EXTENSION_MODE=auto`（默认）：尝试加载扩展，扩展文件缺失 / manifest 无效 / 浏览器未加载时**明确降级为 CDP-only**；`on`：要求加载成功，失败会告警并停用本进程受管浏览器后降级为 Node 最小请求头，不假装成功；`off`：禁用。`EXTENSION_DIR` 可指定扩展目录。**Termux 无论配置如何强制禁用**。
- 扩展不持私钥、不签名、不广播、不管理代理 / profile；页面上下文请求由真实浏览器自然产生 `Origin` / `Referer` / `User-Agent` / `Sec-Fetch-*`，只显式设置 `content-type: application/json` 与必要的 `authorization: Bearer ...`。
- 构建：`node build/build-extension.mjs`（需要本地签名私钥与本机 `fflate@0.8.2`）；校验：`node build/build-extension.mjs --verify`（不需要私钥）。

## 5. 验证码有界兜底

- `CAPTCHA_MODE=manual`（默认）：TTY 下把临时图片写到 `logs/captcha/` 并交互提示输入（`r` 换图、`q` 取消）；**无 TTY 时**把临时图片路径和答案文件路径写进告警（`logs/captcha-answer-<通道>-<地址前 6 位>.txt`，如 `captcha-answer-v9-a1b2c3.txt`），轮询最多 180 秒（`CAPTCHA_MANUAL_TIMEOUT_MS`），超时 / 取消则暂停该账号 `CAPTCHA_PAUSE_MS`，不卡死。答案文件读取后即删，临时图片用完删除，答案不写日志 / 状态。
- `local-command`：`CAPTCHA_COMMAND` 的临时图片路径作为参数传入，stdout 最后一行作为答案；不内置 OCR，需你自备可信识别命令。
- `external`：仅当 `CAPTCHA_MODE=external` **且** `CAPTCHA_EXTERNAL_URL` 为 http(s) 时启用（高级项，默认关闭）；可经 `CAPTCHA_EXTERNAL_KEY_ENV`（默认 `FTS_CAPTCHA_API_KEY`）提供 Bearer key。
- `disabled`：立即暂停该账号。`CAPTCHA_MAX_ATTEMPTS=3`（1–10）、`CAPTCHA_PAUSE_MS=300000`、`CAPTCHA_BACKOFF_MS=1500`（退避指数增长、封顶 15 秒）；达到上限暂停该账号而不无限重试，不影响其他账号 / 另一通道。
- 验证码按「通道 + 账号」隔离（FStar 的刷新请求体带 `{room}`，V9 为空对象）；只通过官方接口提交答案与刷新，不绕过。

## 6. 向导、配置与迁移

- 原 `--init` 的 1–17 项、编号、流程与文案风格不变；**菜单末尾追加** `[18] 浏览器自动化`、`[19] 验证码兜底`、`[20] 子币 / FStar（星辰计划）`。新设置默认值：`BROWSER_AUTO=true`、`BROWSER_AUTO_INSTALL=true`、`BROWSER_HEADLESS=true`、`BROWSER_PATH=""`、`BROWSER_PROXY=""`、`BROWSER_ENV_VARY=true`、`BROWSER_STAGGER_MS=1200`、`EXTENSION_MODE="auto"`、`EXTENSION_DIR=""`、`CAPTCHA_MODE="manual"`、`CAPTCHA_MAX_ATTEMPTS=3`、`CAPTCHA_PAUSE_MS=300000`、`CAPTCHA_COMMAND=""`；FStar：`FSTAR_ENABLED=true`、`FSTAR_ROOMS=[0,1,2]`、`FSTAR_DAILY_ENTRY_LIMIT=0`（所有账号合计的本地每日总上限，0=不额外限制）、`FSTAR_QUEUE_ADDR=0x2DC7…D700D1`、`FSTAR_API_BASE="https://fatris.fans/api/fstar-permit"`；高级项 `PERMIT_API_BASE`、`RISK_CONTROL_ADDR`、`ENTRY_VERIFIER_ADDR`、`CAPTCHA_BACKOFF_MS`、`CAPTCHA_EXTERNAL_URL`、`CAPTCHA_EXTERNAL_KEY_ENV`、`CAPTCHA_MANUAL_TIMEOUT_MS`、`BROWSER_PAGE_TIMEOUT_MS`、`BROWSER_LAUNCH_TIMEOUT_MS`、`FSTAR_FTS_ADDR`、`FSTAR_RISK_CONTROL_ADDR`、`FSTAR_ENTRY_VERIFIER_ADDR`、`FSTAR_GAME_URL`。`config.example.json` 保留 v1.8.6 全部 45 个旧字段并追加 24 个新字段（`FSTAR_FTS_ADDR`、`FSTAR_RISK_CONTROL_ADDR` 也在示例中）。
- **旧 `config.json` 里如果显式写了旧 V8 `QUEUE_ADDR`，不会被自动覆盖**：删除该字段或改成 V9 地址（环境变量 `FTS_QUEUE_ADDR` 同理）。`wallets.json` 格式 / 加密方式不变。旧 V8 地址不再是入场默认。
- 旧的 `CHILD_*` 预留键取消（FStar 已上线）；v1.8.6 的观察「FStar 合约/接口未公布」作废。
- 旧 V8 模块（领奖 / 退票 / 组矿机 / 矿机领取 / FTS 自动买卖 / 灵活资金决策）保留原样，**未在 V9 上验证**，不声称 V9 兼容；旧 `MINER_*` / `MARKET_ADDR` 等默认值未改。
- 升级步骤与清单见 [docs/MIGRATION.md](docs/MIGRATION.md)；新增的 `browser-cache/`、`browser-profiles/` 由运行时在脚本目录生成，`--update` 不动它们，也不随 Release 分发。

## 7. 构建与发行

- 源码：`src/core.js`（旧核心，已接入 V9/FStar 入场）、`src/v9.js`（构建入库，由 `src/v9/**` 打包）、`src/v9/**`（新增源码）、`src/probe.js`、`src/update.js`、`templates/`、`build/build.py`、`build/build-v9.mjs`、`build/build-extension.mjs`、`extension/`。
- `python build/build.py` 仍生成 `dist/autofts.sh`、`dist/autofts.ps1`、`dist/update.sh`、`dist/update.ps1`、`dist/update.js`、`dist/SHA256SUMS.txt`；`src/v9.js` 会被先内嵌进两个系统脚本。`SHA256SUMS.txt` 现在汇总旧 5 个产物 + `dist/` 中齐全的扩展附件（`autofts-extension-1.9.0.crx` / `.zip`、`extension-id.txt` / `.json`、`extension-public-key.pem`；解压目录 `dist/extension/**` 不在清单）。生成后请用 `sha256sum -c SHA256SUMS.txt` 与 `bash -n dist/autofts.sh` 校验。
- 扩展产物：`dist/autofts-extension-1.9.0.zip` / `.crx`、`dist/extension/`、`dist/extension-id.txt` / `.json`、`dist/extension-public-key.pem`（固定 ID 如上）。扩展重新构建需本地签名私钥；只校验已有产物用 `node build/build-extension.mjs --verify`。
- 维护者仅需在修改 `src/v9/**` 后运行 `node build/build-v9.mjs`（esbuild 0.25.12）；普通用户和 `build/build.py` 都不需要 esbuild。

## 8. 测试与文档（最终结果已回填）

- 最终验证（lead，2026-12-19 约 21:37 最终构建后；详见 [docs/TEST-REPORT.md](docs/TEST-REPORT.md)）：`node test/run-all.js` **20/20 项全部 PASS**（含旧 19 项 + 新增 `v9-engine.test.mjs`、`release-consistency`）；`node --test test/v9-engine.test.mjs` **6 tests / 6 pass / 0 fail / 0 skipped**（约 3.6 秒，含真实系统受管浏览器完成 V9 + FStar 页面上下文许可）；`node build/build-v9.mjs`、`python build/build.py` 成功；`node build/build-extension.mjs --verify` **OK**（v1.9.0、固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`、zip 38,084 B、crx 38,677 B）；扩展自身测试 37/37（ext-migrate 报告）；`node --check src/core.js src/v9.js`、PowerShell Parser errors=0、Git Bash `bash -n dist/autofts.sh` 均通过；最终 `dist/SHA256SUMS.txt` 10/10 条经文档代理 21:39:45 重算匹配。
- **未运行 / 未验证（不要当成通过）**：`test/sim/*` 旧模拟链、`test/real/bench.js` / `stress-real.js` 旧基准、真实 live V9/FStar 入场、真实许可 POST、真实 Termux 设备、真实 TokenPocket、真实 Chrome for Testing 网络下载、真实浏览器加载扩展、真实验证码 / OCR。旧 V8 模块（领奖 / 退票 / 组矿机 / FTS 买卖等）未在 V9 上验证。
- 新增文档：[docs/REUSE-MATRIX.md](docs/REUSE-MATRIX.md)、[docs/MIGRATION.md](docs/MIGRATION.md)、[docs/TEST-REPORT.md](docs/TEST-REPORT.md)、[docs/UNVERIFIED.md](docs/UNVERIFIED.md)、[docs/TOKENPOCKET-BASELINE.md](docs/TOKENPOCKET-BASELINE.md)。
- 文档代理实际完成的文档层校验：`config.example.json` JSON 可解析、原 45 个字段无缺失；FStar `/fstar/portal-live.json` 与 `/fstar/assets/index-B80kZMwM.js` 实际 GET 复核（见 TEST-REPORT 第 4 节）。这不等于代码/live 测试通过。

## 9. 已知限制（务必读 docs/UNVERIFIED.md）

- **没有发送真实 live 入场交易**（V9、FStar 都没有）；**没有直接调用真实 V9/FStar 许可 POST**；真实链只做了只读核对（若运行了的话）。
- 真实 TokenPocket 原生行为未采集（本脚本不通过 TP 签名）；真实 Termux 设备未验证；真实验证码图片 / OCR 未验证；Chrome for Testing 真实网络下载与真实官网页面上的扩展加载未验证。
- V9 只读快照与 FStar 官方 bundle 地址 / 房间信息均为 2026-12-19 时点值；官网与官方接口可能随时更新、限流、加验证码或熔断。
- 旧 V8 模块在 V9 上未验证；FStar 仅自动入场，不承诺矿机 / 分红 / claim / 推荐等其它功能。

---

# v1.8.6 — 与 fatris.fans 线上合约全面对齐 + 多节点分层真正生效

基于 v1.8.5。这一版把脚本与官网（fatris.fans）前端 bundle 里的合约地址、ABI、市场逻辑逐项核对并修复不一致，同时修复多节点分层池"闸门记账节点 ≠ 实际请求节点"的结构性问题。**没有改动任何抢单/领取/授权/轮询时序与关键数据**（`POLL_INTERVAL_MS` 仍 1500ms、`TRADE_BUY_SCAN_N` 仍 200、`currentRound` 仍实时读链、启动器仍每次重写引擎文件）。

## 1. 官网对齐核验（2026-11-28/29，双通道：官网 JS bundle + 链上 eth_call）

| 项目 | 官网值 | 脚本值 | 结论 |
|---|---|---|---|
| 队列合约 | `VITE_P2_QUEUE = 0xe2E751cF…96bF` | 相同 | ✅ 一致 |
| USDT | `VITE_P2_USDT = 0x55d39832…7955` | 相同 | ✅ 一致 |
| 老队列(组矿机) | `VITE_P2_LEGACY_QUEUE = 0x94DbcCFC…277d` | 相同 | ✅ 一致 |
| 新版矿机金库 | `VITE_P2_MINING = 0xeC388916…9EC5` | 相同 | ✅ 一致 |
| 老版矿机金库 | `VITE_P2_LEGACY_MINING = 0xa710e7e8…d868` | 相同 | ✅ 一致 |
| 市场合约 | `VITE_MARKET_ESCROW = 0xC9D3812e…8075`（MarketPage 懒加载 chunk） | **旧版默认为空** | ⚠️ 已内置为默认值 |
| `roomCount()` | 4（房间 0/1/2 + 隐藏房 3，`VITE_P2_HIDDEN_ROOMS="3"`） | 链上实测 4 | ✅ 脚本默认只跑 0~2，正确排除隐藏房 |
| 房间参数 | 10U 新手房 / 50U 普通房 / 100U，各 100 席 2 中奖 | `ROOM_NAMES` 相同 | ✅ 一致（链上实测票价 10/50/100） |
| `orders(uint256)` | 六字段 `(seller, ftsAmount, totalPriceU, createdAt, status, feeBps)` | 相同 | ✅ 一致（链上实测可读，nextOrderId=750） |
| 挂单扫描 | 官网扫最近 200 单、只取 status=1 | `TRADE_BUY_SCAN_N=200`、status=1 | ✅ 一致 |
| `claimWin` 滑点 | 官网写交易传 `minFtsOut=0` | 相同 | ✅ 一致 |
| 市场 `fts()/usdt()/pair()` | `VITE_P2_TOKEN/USDT/PAIR` | 链上实测相同 | ✅ 一致 |
| **`referrerOfV2(address)`** | **官网 ABI 有、链上可调** | **旧版 QUEUE_ABI 漏写** | ❌ **Bug，已修** |

## 2. 修复明细

1. **补回 `referrerOfV2` ABI**（功能性 bug）：`resolveReferrer()` 调 `inst.queue.referrerOfV2(…)`，但 `QUEUE_ABI` 里没有这个函数，ethers 直接抛 "not a function" 被 catch 吞掉——README 承诺的"推荐人自动识别"**从未生效过**，所有账号都静默回落到零地址。已补上 `function referrerOfV2(address) view returns (address)` 并链上核验（随机地址返回零地址、不 revert）。
2. **`MARKET_ADDR` 内置已核验默认值** `0xC9D3812ed8860c9A9B282626C52E1f93Db1F8075`：旧版默认空串，不跑网页探测则 FTS 买卖模块直接拒绝启动。该地址来自官网 MarketPage 的 `VITE_MARKET_ESCROW`，且链上核验 `fts()/usdt()/pair()` 与官网 `VITE_P2_*` 完全一致。买卖仍默认关闭（`TRADE_BUY_ENABLED/TRADE_SELL_ENABLED=false`），安全边界不变；`WEB_SYNC_ALLOW_FUNDS_KEYS=false` 时网页同步依然不能改写它。
3. **多节点分层"闸门与请求不一致"修复**（结构性 bug）：旧实现里所有 `mgr.rpc(p => …)` 回调都忽略节点池选中的 provider `p`，用固化绑定在主节点（`readQueue`）或账号节点（`inst.queue/inst.usdt`）上的合约对象发请求。后果：①出块共享读（currentRound/roundInfo/roomConfigs）全部打向主节点，"请求分散到 N 个节点"不成立；②闸门名额记在被选中的节点头上、流量却落在别的节点，**每节点并发保护形同虚设**，主节点可能承受所有节点闸门之和的并发。现在新增 `contractFor(p, addr, abi)`（WeakMap 按 provider 缓存合约），所有只读调用（共享状态、领取预检/staticCall、余额/授权、矿机额度、矿机产出、selftest、灵活资金决策）都真正落到被选中节点；账号级读取传 `preferred=inst.node` 保持"账号专属节点优先、满了溢出"的原设计。写交易（sendTx/wallet）仍走账号专属节点，不变。
   **连带修复**：`rotate()` 现在也把探测结果同步进节点池（`syncPool()`，与 `pickBest` 共用）——旧实现只有启动时的 `pickBest` 做同步，运行期换节点后，启动时被剔除的节点即使恢复也永远不会复活，坏节点也不进池层冷却。模拟链故障注入实测：半残节点恢复后能被复活并承接流量。
4. **买卖循环合约跟随节点轮换**：`startTrading` 旧版把 market Contract 固化在启动时的 `inst.wallet` 上，节点轮换（onRotate 重绑 wallet）后交易循环仍打失效旧节点且永不恢复。现在 `tradeBuyLoop/tradeSellLoop` 每轮循环用当前 `inst.wallet` 重建合约。
5. **领取循环不再空扫轮次 0**：链上轮次从 1 开始（`currentRound=0` 表示还没开过轮），旧写法 `start=Math.max(0, rId-20)` 在 `rId≤20` 时每 20 秒对 `roundInfo(room,0)` 白打一次必 revert 的 RPC。改为 `rId<=0` 直接跳过、`start=Math.max(1, …)`。
6. **节点池按真实链基准测试重排（15 个：9 官方 + 6 公共）**：每个候选过四重实测——①三项加严探测（`getBlockNumber` + USDT decimals + 队列 `roomCount()` eth_call）；②并发 4~20 压测看 p95 拐点与错误率（`test/real/bench.js`，真实 BSC 主网）；③4 路并发脆弱筛查；④revert data 完整性筛查。
   - 官方 dataseed 系全部并发 20 无拐点（p95 200~350ms），重新入池承担 fast 档（v1.8.4 剔除它们是因当时实测 8~13s 超时；不同网络/时期差异大，现由 5s 探测超时 + 运行期分级冷却自动适配当地网络）。新增 defibit×2 / ninicoin×2 官方社区镜像（并发 8~14 全过）、blxrbdn、thirdweb。
   - **剔除 `bsc.drpc.org`（HTTP）**：真实链实测发现"串行全过、并发 ≥2 时 100% 返回 400 Bad Request"的并发脆弱形态——三项串行探测拦不住它，进池后会在多账号负载下持续报错。其 WSS 正常，保留在 WSS_POOL。**启动探测同步新增"4 路并发脆弱筛查"**，今后同类节点会被自动拦下。
   - **剔除 `bsc.blockrazor.xyz`**：100 账号真实链压测发现它在负载下会把合约 revert 的 data 剥掉（420 次采样中 50 次 "missing revert data"）——引擎靠 revert 文本区分"终态/瞬态"领取分类，data 被剥会把"已领取"当网络故障无限重试、或把可领的误标永久跳过。**启动探测同步新增"revert data 完整性筛查"**（发一笔必然业务 revert 的调用验证 data 回传）。
   - 剔除：`bsc.rpc.sentio.xyz`（连接失败）、`bsc-dataseed1.defibit.io` / `bsc-dataseed1.ninicoin.io`（getBlockNumber 即超时）、`1rpc.io/bnb`（eth_call 14.6s）。meowrpc 维持剔除（队列 eth_call 半残复现）。
   - 实测拐点：48.club=16、thirdweb=14、其余 ≥20 或未触顶 → slow 档闸门 12、fast 档 14 维持"拐点前一位留余量"原则，数值不变但这次有了当天真实数据支撑。
   - 429 触发点实测：publicnode / blastapi 在可持续速率下零 429 → `RPC_MIN_SPACING_MS=40` 维持。
   - 出块间隔实测：客户端见块 p50≈0.6s、链上 timestamp p50≈1s → `POLL_INTERVAL_MS=1500` 最多落后 1~2 块，维持不变（与 v1.8.0 的结论一致）。
   - WSS 池复测：publicnode×2 + drpc 握手 + `eth_subscribe(newHeads)` 全部正常，维持不变。
7. **probe.js 与 core 对齐**：默认节点清单同步为同一份；连通性检查从"只看块高"升级为同样的三项加严探测（旧版会放行 meowrpc 这类半残节点，`--probe` 说节点好、`--run` 却读不了轮次）；探测改并发 5，死节点 8s 超时不再线性拖长；roomCount 固定打默认队列合约（命令行自定义 TARGET 时不误判节点好坏）。
8. **失效文案修正**：`startTrading` 提示的 `--sync-web` 命令自 v1.8.2 已并入 `--probe`；向导推荐人探测的兜底节点 `1rpc.io`（实测 14.6s，超过 12s 单次超时，兜底形同虚设）换成 `bsc.drpc.org` / `rpc-bsc.48.club`。
9. **selftest 残留的固化直连改走节点池**：roomConfigs 三次重试、currentRound 复读、roomCfgs 预读、矿机产出/组机额度检查，原来都固化在 `selftestQueue`/`mgr.provider` 上直连主节点，现已统一经 `mgr.rpc + contractFor` 走健康节点（v1.8.4 只修了 probe() 那一处，这次修完剩余的）。
10. **429 限流识别补上 ethers v6 实际错误形态**：ethers v6 会把节点限流包成 `UNKNOWN_ERROR("could not coalesce error")`（原始文案嵌在 message 里），旧 `isRateLimited` 只认 `SERVER_ERROR`，导致 429 专用路径（30s 冷却 + `stats429` 计数 + 明确日志）从未触发，全靠通用网络错误路径（300s 冷却）兜底。已补识别；UNKNOWN_ERROR 分支只认明确限流文案（`too many requests` / `rate limit`），不认裸 "429" 和 "exceed"，避免把业务 revert（如 `transfer amount exceeds balance`）误判成限流。模拟链实测：限流日志、30s 冷却、切换、业务恢复全部按设计发生。另实测确认：HTTP 状态码 429 会被 ethers 内部静默重试直到核心超时，走 `TIMEOUT→isNetworkErr` 冷却路径，同样能自愈。
11. **节点冷却改分级（100 账号真实链压测发现的连锁塌方问题）**：旧逻辑把网络类错误（TIMEOUT/连接重置）一次性冷却 5 分钟。压测首轮领取扫描风暴（100 账号 × 回看 20 轮 × 2 次 staticCall ≈ 数千次真实 eth_call）会把偶发变慢的健康节点成批打入 5 分钟冷却，实测节点池从 15/16 塌到 **4/16**，剩余节点被压垮形成连锁。现在：能力型故障（`eth_call is not supported`）是确定性的，维持 5 分钟；网络类抖动从 5s 起按**连续**失败次数指数升级（5s→10s→…→300s 封顶），任一次成功即清零计数。真死节点仍会被 rotate 探测失败 + `syncPool` 标记 300s，不会漏杀。
12. **后台循环按账号错峰启动**：100 账号同时开扫是上述风暴的源头。现在 `claimLoop` / `minerLoop` / `miningClaimLoop` 按账号序号 × `ACCOUNT_STAGGER_MS`（默认 120ms）错峰启动，100 账号约 12s 内陆续开扫；领取窗口是分钟~48 小时级，秒级错峰对时效零影响；单账号用户 delay=0，行为与旧版完全一致。
13. **禁用 ethers 请求合批（`batchMaxCount: 1`）**：100 账号压测在真实链上抓到两类**批量请求专属故障**——①官方 dataseed 对批量 eth_call 直接限流（`-32005 "method eth_call in batch triggered rate limit"`，被 ethers 包成 BAD_DATA，单次压测 140 次）；②thirdweb 对批量请求体返回 `413 Payload Too Large`（70 次）。引擎自有"每节点闸门 + 40ms 最小间隔"限流体系，不需要 ethers 合批；关闭后每个请求独立走闸门，节点负载可预测，两类故障归零。
14. **`isNetworkErr`/`isRateLimited` 的裸 "429" 匹配加词边界（`\b429\b`）**：错误详情里嵌着交易 calldata、随机地址、哈希等十六进制串，裸 `/429/` 会把 `0x…a429b…` 这种纯巧合子串当成 HTTP 429——真实链压测实证：地址恰好含 "429" 的账号，其**业务 revert** 被误判为网络故障，触发无辜节点冷却切换（50/420 次采样误判）。加词边界后十六进制串不再误命中，真实的 "server response 429" 仍能识别。
15. **`isRateLimited` 覆盖 BAD_DATA 批量限流形态**：dataseed 的批量限流以 `BAD_DATA("missing response for request")` 外层 + 嵌套 `-32005 rate limit` 内层出现，旧识别完全漏掉；现在 BAD_DATA/UNKNOWN_ERROR 的嵌套文案命中 `rate limit` / `too many requests` 时也走 429 专用路径（30s 冷却 + 计数 + 切换）。
16. **领取预检终态短路（压测数据驱动的效率优化，语义不变）**：旧逻辑对每个不可领轮次都连打 `claimRefundAndAirdrop` + `claimRefundOnly` 两次 staticCall——但第一次 revert 已是终态（`not in round` / `already claimed` / `not eligible`）时，第二次注定同样失败。100 账号首轮扫描里这类冗余调用占一半（≈4200 次真实请求），是公共节点限流的直接诱因。现在终态直接标记跳过第二次；**可恢复 revert（如超时轮的 `not refunding`）仍照旧回落到 `claimRefundOnly`**，终态/瞬态判定用的是与原有分支完全相同的正则，模拟链 S3/S5/S22 场景回归全部通过。

## 3. 测试

- 新增 `test/alignment-fatris.js`：官网对齐回归（合约地址/ABI/房间常量/市场默认值/节点池口径）。
- `test/node-and-install.js` 重写节点池断言（失效清单/可用清单/容量≥10/全 https），新增 4c 节"闸门与请求一致"断言组、并发脆弱筛查与分级冷却断言。
- `test/node-pool.js` 增加 defibit/ninicoin 快档、blockrazor 慢档断言。
- `test/perf-guards.js`、`test/claims-flex.js`、`test/approve-guard.js` 桩随 provider 直通重构同步升级，断言意图不变（currentRound 仍必须实时读链、灵活资金决策语义不变、授权边界不变）。
- 全量 19 个单元测试文件通过；`python3 build/build.py` 重建 dist 并校验 SHA256SUMS。
- **模拟链端到端**（`test/sim/`，本地仿真 BSC + 仿真官网，零联网零成本）：21 个运行场景 89 项断言全过（入场/中奖/超时退款/瞬态与终态 revert/灵活凑单/授权上限/每日限制/半残节点/429/矿机/组机/买卖闸门/多账号分摊/块风暴/nonce 断档自愈/WS 断线重连/全节点宕机/钱包加密）；发行脚本 9 个模式 39 项断言全过（--help/--init/--install/--probe/--selftest/--dry-run/--run/--update/崩溃自愈）。
- **真实链基准**（`test/real/bench.js`，只读）：15+ 候选节点并发 4~20 延迟曲线、429 触发点、45s 出块间隔采样、真实合约 revert 文本 vs 脚本分类正则逐项核对（`Queue: not in round` / `Queue: not winner` 命中终态正则，`referrerOfV2` 真实链返回零地址验证 ABI 修复）。
- **100 账号真实链压测**（`test/real/stress-real.js`，只读负载零交易）：selftest / dry-run / run 三模式各跑一轮，结果见下表。

### 100 账号 × 真实 BSC 主网压测结果（2026-11-29，只读负载，零交易零资金）

| 指标 | 修复前 | 修复后（最终版） |
|---|---|---|
| selftest 100 账号 | 14.6s 完成，本地校验 100/100 | 同左（exit 1 = 空钱包被正确拦截） |
| 账号加载(含 100× 真实 `referrerOfV2`) | 3.7s，识别零失败 | 同左 |
| dry-run 60s / run 150s | 存活，但节点池 15/16 → **4/16** 连锁塌方 | 全程存活，池健康最低 ≥11/15 |
| 429/限流事件 | 36 次（且旧版识别不到批量限流形态） | **0 次** |
| 冷却切换 | 29~36 次（含业务 revert 误判） | **1~2 次**（偶发抖动，秒级自愈） |
| 内存 RSS(100 账号) | 峰值 155MB | 峰值 154MB，长稳无增长 |
| 首轮领取扫描风暴 | ≈8400 次 eth_call | ≈4200 次（终态短路减半），revert 分类全部正确 |
| WebSocket | 真实 WSS 连接成功并推块 | 同左 |

> 压测直接催生了第 11~15 条修复与"终态短路"优化（分级冷却、错峰启动、禁用合批、`\b429\b` 词边界、BAD_DATA 限流识别）；每一项都可在 `test/real/stress-real.js` 里复跑验证（`node test/real/stress-real.js`，只读、不需要私钥、不花钱）。

## 4. 升级注意

- `config.json` 无需改动。显式配置过 `MARKET_ADDR` 的用户不受影响（配置优先于默认值）；想禁用买卖模块保持两个 TRADE 开关为 false 即可（默认就是关）。
- 节点池变化只影响默认值；用 `HTTP_POOL`/`FTS_HTTP_POOL` 自定义过节点的用户维持自己的配置。
- 升级后仍建议按 `--probe → --init → --selftest → --dry-run → --run` 走一遍。

---

# v1.8.5 — 修复半残节点 eth_call 不支持导致的读轮次失败

基于 v1.8.4。修复"房间读取当前轮次失败: missing revert data | The method eth_call is not supported."

**诊断**：不是没有轮次，是节点 `bsc.meowrpc.com` 的半残行为——读 USDT decimals 能过，读队列合约却明确返回 "The method eth_call is not supported."。它被选中后，每轮读轮次都失败。

1. **剔除 meowrpc**：从默认节点池移除（探测/实测均证实其队列 eth_call 不可用）。
2. **探测加严**：节点探测除了读 USDT decimals，再读队列合约 `roomCount()`（selector `0xdf93a4e3`，正常返回 4）。只读 USDT 能过但读队列失败的半残节点，在探测阶段就被筛掉。
3. **运行时自动冷却换节点**：新增 `isNodeCallUnsupported()`，把 "eth_call is not supported" 识别为节点故障（不是业务 revert）。`mgr.rpc` 遇到这类错误会**冷却该节点 5 分钟并立即切换重试**，不再一直打废节点刷 CALL_EXCEPTION。
4. 顺带把网络类错误（`isNetworkErr`）也纳入同样的冷却切换路径。

**验证**：新增测试覆盖（37 项），18 个测试文件全过。实测 `--run` 60 秒：5/5 节点健康，`eth_call is not supported` **0 次**，读轮次失败 **0 次**。

---

# v1.8.4 — 修复 selftest 节点超时 / 依赖安装无交互

基于 v1.8.3。修复你遇到的 selftest 卡在"合约存在性"后 TIMEOUT 退出：

1. **剔除失效节点**：官方 dataseed 系列 eth_call 实测 8~13s 超时，全部从默认池移除；换成 6 个实测正常节点（blastapi / meowrpc / publicnode×2 / 48club / sentio）。兜底节点也改掉。
2. **探测短超时**：新增 `PROBE_TIMEOUT_MS`（默认 5s），探测节点用短超时，坏节点快速淘汰；正式 RPC 仍用 12s。
3. **rotate 并行探测**：原来串行逐个等 12s，现在一次并行探测所有候选取最快可用。
4. **修复 selftest 真正的 bug**：selftest 的合约对象固化在旧 provider 上，切换节点后仍打失效节点。现在每次重试都重绑到当前 provider，换节点真正生效。
5. **依赖安装无交互**：`--install` 加 `CI=1` + `npm_config_yes=true` + `--yes`，杜绝 y/n 提示卡住自动化（stdin 关闭也能装成功）。

**货币价格说明**：买卖挂单/吃单走市场合约 `createOrder`/`fillOrder`；查币价不走市场挂单价，而是通过 `market.pair()` 拿 DEX 交易对地址、读 `getReserves()` 储备算真实 USDT/FTS 价。逻辑未改，保持正确。

新增 `test/node-and-install.js`（32 项），18 个测试文件全过。实测 selftest 23 秒完成、零超时告警。

---

# v1.8.3 — 依赖安装完全自动化 / 国内多镜像 / 新增 --install

> 基于 v1.8.2：
> 1. **完全自动化的依赖安装**：不再只是检测提醒，缺失即自动安装；`ethers`/`ws` 固定版本、禁安装脚本、装完校验。
> 2. **只用国内公开镜像**（实测三个全部可用）：npmmirror → 华为云 → 腾讯云，依次自动切换；**官方源禁用**。可用 `FTS_NPM_REGISTRIES` 覆盖。
> 3. **新增 `--install` 参数**：仅安装/修复依赖，装完退出，不做链上操作、不需要钱包。命令共 8 个。
> 4. 新增 `test/dep-install.js`（18 项），共 17 个测试文件全过。

---

# v1.8.2 — 命令精简为 7 个 / 探测并入 probe / 加密可选自动化

> 基于 v1.8.1：
> 1. **命令精简为 7 个**：`--settings` 合并进 `--init`（改设置重跑 `--init`）；删除 `--encrypt` 和 `--stop`（停止用 Ctrl+C）。保留 `--probe`/`--init`/`--selftest`/`--dry-run`/`--run`/`--update`/`--help`。
> 2. **`--probe` 开头先探测网页合约**（sync-web），再链上只读探测；失败不阻断。
> 3. **加密可选+自动**：设了 `FTS_WALLET_PASSWORD` 时，`--init` 保存账号后、以及运行 `--selftest`/`--dry-run`/`--run` 前自动加密；没设则保持明文不阻断。密码只从环境变量读。
> 4. 新增 `test/auto-encrypt.js`（4 项），共 16 项测试全过。

---

# v1.8.1 — 修复加密启动 / 网页同步可配 / 每日场次限制

> 基于 v1.8.0，三项改动：
> 1. **修复**：加密 `wallets.json` 后，`--selftest`/`--run` 等官方入口会报"wallets.json 无效或为空"而退出。外壳校验遇到 `encrypted:true` 现在跳过，交由引擎解密后再校验（sh/ps1 都修）。
> 2. **网页合约同步开关**：`WEB_AUTO_SYNC` / `WEB_SYNC_ALLOW_FUNDS_KEYS` 不再被向导强制写死为 false，init 新增 [16] 可配置。开启资金字段写回后，网页换队列/USDT/市场合约能自动更新。默认仍关闭。
> 3. **每日场次限制**：init 新增 [17] 全局上限（默认 0=关闭），账号管理 [3] 可为单账号单独设。计数按本地日期、写入 `entry-counter.json`，重启不清零；入场成功后计数，dry-run 不计。
>
> 新增 `test/daily-limit.js`（11 项），共 14 项测试全通过。

---

# v1.8.0 — 零行为变化的资源占用优化

> **本版的约束：优化不得让脚本变不稳定，不得漏掉场次 / 领取，不得抬高入场延迟；关键数据严格按 v1.7.1 原样。**
> 因此本版只保留「不改变任何链上请求时序、不改变任何判定结果」的四处资源占用改动，其余早期性能优化方案**全部放弃**。
> 基于 v1.7.1 tag（`37ee59f`）逐字节基线重建，可用 `git diff v1.7.1 v1.8.0` 逐行核对。

---

## 0. 关键数据对照表（左列全部与 v1.7.1 一致，未改）

| 项目 | v1.7.1 | v1.8.0 | 为什么不动 |
|---|---|---|---|
| HTTP 轮询间隔 `POLL_INTERVAL_MS` | **1500ms** | **1500ms** | 改成 30s 心跳会在 WS 假连接 / 丢块时抬高入场延迟，可能漏掉抢位窗口与场次 |
| WS stale 判据 `WS_STALE_MS` | 45000ms | 45000ms | 原样 |
| `currentRound` 读取 | 每次实时读链 | 每次实时读链 | 加 2s 缓存会让领取轮次判断滞后，可能错过领取窗口 |
| `TRADE_BUY_SCAN_N` | **200** | **200** | 缩到 60 会漏掉较早挂出的低价单 |
| 买单扫描 | 每轮实时全表扫 | 每轮实时全表扫 | 加 8s 结果缓存会基于过期挂单做决策 |
| 卖单 `scanMyActiveOrders` | 独立扫描 | 独立扫描 | 复用买单扫描会漏掉自有挂单，破坏 v1.7.1 的「不重复挂单」闸门 |
| nonce 自愈巡检 | 串行 latest/pending | 串行 | 并行化改动请求时序，牵涉 nonce 正确性 |
| 矿机产出领取巡检 | 串行逐金库 | 串行 | 用户明确要求「不能漏掉领取」，不动 |
| 启动器写引擎文件 | **每次启动重写** | **每次启动重写** | 原版「每次重写」是发行包与运行时文件一致的保障，跳过写盘会让被篡改/损坏的文件一直留着 |
| 网页合约探测 JS 下载 | 各阶段各自 fetch | 各阶段各自 fetch | 不动资金相关字段的识别链路 |
| 并发默认值 `RPC_MAX_CONCURRENT` | 12 | 12 | 原样（仅修正注释笔误） |
| 授权 / 抢位 / 资金字段冻结 / 自动更新开关 | 全部 v1.7.1 逻辑 | 全部 v1.7.1 逻辑 | 一行未改 |

**结论：抢单、领取、授权、轮询、更新这五条主链路，本版与 v1.7.1 逐字节等价。**

---

## 1. 本版实际改动（四项，均不改变业务结果）

### 1.1 `withTimeout()` 清理超时定时器
`Promise.race` 不会取消落败分支：RPC 正常返回后，那个 12s 的超时 `setTimeout` 仍会挂到到点，高频调用下累积大量「已完成但仍待触发」的 Timeout 句柄。现在用 `finally { clearTimeout(timer) }` 清理。

- 正常 resolve 的返回值、超时时的抛错时机与 `code: 'TIMEOUT'` 错误对象**完全一致**；
- 本地实测：1000 次立即 resolve 的调用，活跃 Timeout 句柄 **1000 → 0**；
- 同仓库 `fetchText()` 与 `update.js` 的 `api()` 本来就是这么写的，这里只是补齐。

### 1.2 `errSeen` 加容量上限与 TTL
`errOnce` / `warnOnce` 的节流 key 归一化只替换十进制数字，tx.hash 这类长十六进制串会不断产生新 key，`errSeen` 是 v1.7.1 里唯一没有上限的 Map，长期挂机内存单调增长。现在：

- 长十六进制串整体归一化为 `HEX`（顺序在十进制归一化之前，避免 hash 被先切碎）；
- 容量上限 2000、TTL 5 分钟淘汰；
- 节流 key 仍带 `addr`，不会把不同账号的告警合并。

**只影响「同一条告警是否重复打印」，不参与任何交易 / 领取 / 入场判定。**

### 1.3 `NodePool.pick()` 线性化
原先每次 RPC 都 `filter` + `slice` + `sort`（两份临时数组 + O(n log n)）。改为一次线性扫描找 `(load, latency)` 最小者，零临时分配。

- 新增回归测试用 **200 组随机负载 / 延迟 / 冷却状态**与旧 `sort` 实现对比，选节点结果**逐项一致**；
- 节点池、分层并发闸门、冷却判定、重试逻辑全部原样。

### 1.4 `fts-*.log` 按大小滚动
外壳对 `console-*.log` 有 20MB 滚动，但引擎自己写的 `fts-YYYYMMDD.log` 只有按天分文件、无大小上限。现在按 `FTS_LOG_MAX_MB`（默认 20）切到 `fts-YYYYMMDD.N.log` 序号文件。用「切新文件」而非 rename，避开 `stream.end()` 异步与同名重建的竞态。`console.log` 保留（外壳 `tail -f` 依赖它做实时展示）。

### 1.5 纯文档 / 测试
- 修正注释「默认并发=8」的笔误（代码默认 12，8 是单测注入的边界值）；
- README 新增 `ROOMS` 示例值为何是 `[0]` 的 FAQ（**不改示例值**：改成 `[0,1,2]` 会让复制配置的人多跑两个房间、多花资金）；
- 新增 `test/perf-guards.js`；CI 回归测试从 13 项增至 14 项；
- `VERSION` / README / RELEASE_NOTES / `core.js` 回落版本 / 发行产物 / SHA256SUMS 全部对齐 1.8.0。

---

## 2. 主动放弃的优化（及放弃原因）

| 方案 | 放弃原因 |
|---|---|
| WS 健康时 HTTP 轮询降为 30s 心跳 | **会抬高入场延迟**；WS 连着但不推块、或丢块时，1.5s 轮询是最后的兜底。省下的请求不值得拿漏场次冒险 |
| `currentRound` 复用共享状态 / 2s 短缓存 | 领取轮次判断可能滞后，命中「不能漏掉领取」 |
| 买单扫描窗口 200→60 + 8s 结果缓存 | 属于关键数据变更，且可能基于过期挂单决策 |
| Multicall 聚合 `orders(id)` | 需引入未经核验的外部聚合合约地址，新增信任根；且要验证公共节点响应体上限 |
| 事件驱动维护活跃挂单集合 | 新状态机 + 重启后重建，需实盘压测 |
| 三个后台巡检合并成全局单例协程 | 改变请求时序，牵涉 nonce 自愈正确性 |
| `Semaphore.acquire()` 把最小间隔改成提交时刻节流 | 这是防 429 的保护，改动必须压测确认不触发限流 |
| 启动器 `.new` + `cmp` 跳过写盘 | 破坏「每次启动重写引擎文件」的一致性保障；且 Node 24 下 `--check xxx.new` 会报 `ERR_UNKNOWN_FILE_EXTENSION`，是实测踩过的坑 |
| 两次 BOM 清理合并成一次 node 冷启动 | 收益极小，且属于启动链改动，一并放弃 |
| Windows 启动链同等优化 | PowerShell 5.1/7 兼容层语法不同，沙盒无 pwsh 可做等价验证 |

---

## 3. 升级注意

- **`config.json` 无需任何改动**，新增字段为零；所有默认值与 v1.7.1 相同。
- 唯一新增可选环境变量是 `FTS_LOG_MAX_MB`（日志滚动阈值，默认 20），不设也完全一样。
- `fts-*.log` 可能出现 `.1` / `.2` 后缀的滚动文件，外壳 7 天清理的 glob `fts-*.log` 仍能覆盖。
- 升级后仍建议按 `--probe → --init → --selftest → --dry-run → --run` 走一遍。

---

## 4. 验证方式

```bash
python3 build/build.py                 # 重建 dist/ 并生成 SHA256SUMS.txt
cd dist && sha256sum -c SHA256SUMS.txt
bash -n dist/autofts.sh
node --check src/core.js && node --check src/probe.js && node --check src/update.js && node --check dist/update.js
node test/perf-guards.js               # 定时器 / 节流表 / 节点选择等价性 / 关键数据未被改动
node test/release-consistency.js       # 版本、产物、校验和一致性
# 其余 12 项 v1.7.1 原有回归测试全部原样保留并通过
```

另外可直接核对稳定性基线：

```bash
git diff v1.7.1 v1.8.0 -- src/core.js     # 应只有 4 处资源改动 + 版本/注释
git diff v1.7.1 v1.8.0 -- config.example.json templates/   # 应为空
```

---

## 5. 已知限制（继承 v1.7.1，仍然成立）

- `SHA256SUMS.txt` 与脚本仍来自**同一个 GitHub Release**，没有离线签名或固定公钥作为独立信任根；API `digest` 交叉校验只是多一层一致性检查。能发布 Release 的人理论上仍可同时替换两者。最稳妥的做法是自行 `python3 build/build.py` 重建并比对。
- 公共 RPC 返回的状态没有多节点交叉验证，被篡改/滞后的节点数据仍可能影响入场判断。
- 未实盘连接 BSC 验证合约；本版本的所有测试都是本地桩测试，不涉及链上资金，也未做 24 小时真实多账号压测。
- 这是链上资金游戏，中奖由 Chainlink VRF 决定，脚本不保证盈利；请只用亏得起的小额资金与专用小号。
